/**
 * ch01 PR-03 + R01（A06/A07）：度量聚合运行器——按目标 UTC 日计算核心指标，
 * 写 metric_observation（append-only，computation_hash 幂等）并刷新日/周 rollup。
 *
 * 容错与口径边界：
 *  - 单指标 SQL/口径失败被隔离记录（含 metricId、错误码、最近成功 window_end / computed_at），
 *    不阻断同批其他健康指标，也不为失败指标写入当天假值或刷新其旧周桶时间戳；
 *  - 空分母（denominator <= 0 或比率/密度缺分母）保留 value=null、不冒充 0 入库，显式记入 noDenominator[]；
 *  - 日/周 rollup 统一按 UTC（AT TIME ZONE 'UTC'）归桶，避免受 PostgreSQL 会话时区影响。
 */
import { Prisma, PrismaClient } from "@prisma/client";
import {
  METRIC_QUERIES,
  MetricCiMethod,
  MetricQueryDefinition,
  MetricQueryRow,
  MetricWindowMode,
} from "./metric-queries";
import {
  MetricObservationInput,
  MetricValueKind,
  bootstrapRatioInterval,
  buildObservation,
  stratumKeyOf,
  weekStartOf,
  wilsonInterval,
} from "./rollup";

// 指标字典 §1.7。零分母抽样仍由 bootstrapRatioInterval 跳过。
const BOOTSTRAP_DRAWS = 1_000;
const DAY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface MeasurementRunInput {
  day: string;
}

export interface MeasurementRunOptions {
  /** Override query list (for isolated verification / fault injection). */
  queries?: readonly MetricQueryDefinition[];
  /**
   * When true (default), throws MeasurementRollupError after persisting healthy metrics
   * whenever one or more metrics failed, so CLI/Temporal runs never look green on failure.
   */
  throwOnFailure?: boolean;
}

export interface MetricRunFailure {
  metricId: string;
  metricVersion: number;
  errorCode: string | null;
  errorMessage: string;
  failedAt: string;
  lastSuccessWindowEnd: string | null;
  lastSuccessComputedAt: string | null;
}

export interface MetricNoDenominatorEntry {
  metricId: string;
  metricVersion: number;
  stratum: Record<string, unknown>;
  stratumKey: string;
  numerator: number;
  denominator: number | null;
  reason: "NO_DENOMINATOR";
}

export interface MetricRunItemResult {
  metricId: string;
  metricVersion: number;
  windowMode: MetricWindowMode;
  status: "SUCCEEDED" | "SKIPPED" | "NO_DENOMINATOR" | "FAILED";
  rowsRead: number;
  observationsBuilt: number;
  noDenominatorCount: number;
  reason?: string;
  errorCode?: string | null;
  errorMessage?: string;
  lastSuccessWindowEnd?: string | null;
  lastSuccessComputedAt?: string | null;
}

export interface MeasurementRunResult {
  day: string;
  status: "SUCCEEDED" | "PARTIAL_FAILURE" | "FAILED";
  observationsBuilt: number;
  observationsInserted: number;
  rollupDailyRows: number;
  rollupWeeklyRows: number;
  skipped: { metricId: string; reason: string }[];
  noDenominator: MetricNoDenominatorEntry[];
  emailDiagnostics: { workspace: string; unverified: number | null; reason: string | null }[];
  failed: MetricRunFailure[];
  metricResults: MetricRunItemResult[];
  computedAt: string;
}

export class MeasurementRollupError extends Error {
  readonly result: MeasurementRunResult;
  readonly failed: MetricRunFailure[];

  constructor(message: string, result: MeasurementRunResult) {
    super(message);
    this.name = "MeasurementRollupError";
    this.result = result;
    this.failed = result.failed;
  }
}

/** Parse `YYYY-MM-DD` into the UTC day window used by every snapshot/rolling/cumulative query. */
export function parseMeasurementDay(day: string): { dayStart: Date; dayEnd: Date } {
  if (!DAY_PATTERN.test(day)) {
    throw new Error(`MEASUREMENT_DAY_INVALID: expected YYYY-MM-DD, got ${day}`);
  }
  const dayStart = new Date(`${day}T00:00:00.000Z`);
  if (Number.isNaN(dayStart.getTime()) || !dayStart.toISOString().startsWith(day)) {
    throw new Error(`MEASUREMENT_DAY_INVALID: ${day}`);
  }
  const dayEnd = new Date(dayStart.getTime() + DAY_MS - 1);
  return { dayStart, dayEnd };
}

function stratumWorkspaceId(stratum: Record<string, unknown>): string | null {
  const value = stratum.workspace_id;
  return typeof value === "string" && value !== "ALL" ? value : null;
}

function toFiniteNumber(value: unknown): number | null {
  if (typeof value === "number" && Number.isFinite(value)) return value;
  if (typeof value === "bigint") return Number(value);
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = Number(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

function extractErrorCode(error: unknown): string | null {
  if (!error || typeof error !== "object") return null;
  const candidate = error as { code?: unknown; meta?: { code?: unknown } };
  // Prisma wraps raw-query SQLSTATE in P2010. Prefer the database code for diagnosis.
  if (candidate.meta && typeof candidate.meta.code === "string" && candidate.meta.code !== "") {
    return candidate.meta.code;
  }
  return typeof candidate.code === "string" && candidate.code !== "" ? candidate.code : null;
}

function toIsoTimestamp(value: unknown): string | null {
  if (value instanceof Date && !Number.isNaN(value.getTime())) return value.toISOString();
  if (typeof value === "string" && value.trim() !== "") {
    const parsed = new Date(value);
    return Number.isNaN(parsed.getTime()) ? value : parsed.toISOString();
  }
  return null;
}

/** Build observations for one metric from its raw count rows. */
export function buildMetricObservations(
  metric: {
    metricId: string;
    metricVersion: number;
    ciMethod: MetricCiMethod;
    valueKind?: MetricValueKind;
    scale?: number;
  },
  rows: MetricQueryRow[],
  window: { start: Date; end: Date },
  seed: string,
): MetricObservationInput[] {
  const valueKind =
    metric.valueKind ?? (metric.ciMethod === "bootstrap" ? "ratio_of_counts" : "proportion");
  const scale = metric.scale ?? (valueKind === "density" ? 1000 : 1);
  return rows.map((row) => {
    const denominator = toFiniteNumber(row.denominator);
    const numerator = toFiniteNumber(row.numerator) ?? 0;
    const stratumKey = stratumKeyOf(row.stratum);
    const ci =
      metric.ciMethod === "none"
        ? null
        : metric.ciMethod === "bootstrap"
          ? bootstrapRatioInterval(
              numerator,
              denominator ?? 0,
              `${seed}:${stratumKey}`,
              BOOTSTRAP_DRAWS,
              scale,
            )
          : denominator !== null
            ? wilsonInterval(numerator, denominator)
            : null;
    return buildObservation({
      metricId: metric.metricId,
      metricVersion: metric.metricVersion,
      workspaceId: stratumWorkspaceId(row.stratum),
      stratum: row.stratum,
      windowStart: window.start,
      windowEnd: window.end,
      numerator,
      denominator,
      ci,
      valueKind,
      scale,
    });
  });
}

async function queryLastSuccess(
  db: PrismaClient,
  metricId: string,
  metricVersion: number,
  dayEnd: Date,
): Promise<{ lastSuccessWindowEnd: string | null; lastSuccessComputedAt: string | null }> {
  try {
    const rows = await db.$queryRaw<
      { last_window_end: Date | string | null; last_computed_at: Date | string | null }[]
    >`
      SELECT "window_end" AS last_window_end, "computed_at" AS last_computed_at
      FROM "metric_observation"
      WHERE "metric_id" = ${metricId} AND "metric_version" = ${metricVersion}
        AND "window_end" <= ${dayEnd}
      ORDER BY "window_end" DESC, "computed_at" DESC LIMIT 1`;
    const row = rows[0];
    return {
      lastSuccessWindowEnd: toIsoTimestamp(row?.last_window_end),
      lastSuccessComputedAt: toIsoTimestamp(row?.last_computed_at),
    };
  } catch {
    return { lastSuccessWindowEnd: null, lastSuccessComputedAt: null };
  }
}

async function insertObservation(
  db: PrismaClient,
  observation: MetricObservationInput,
): Promise<number> {
  if (observation.value === null || observation.status === "NO_DENOMINATOR") {
    return 0;
  }
  return db.$executeRaw`
    INSERT INTO "metric_observation"
      ("workspace_id", "metric_id", "metric_version", "stratum", "stratum_key",
       "window_start", "window_end", "numerator", "denominator", "value",
       "ci_low", "ci_high", "sample_n", "computation_hash")
    VALUES (
      ${observation.workspaceId}::uuid, ${observation.metricId}, ${observation.metricVersion},
      ${JSON.stringify(observation.stratum)}::jsonb, ${observation.stratumKey},
      ${observation.windowStart}::timestamptz, ${observation.windowEnd}::timestamptz,
      ${observation.numerator}, ${observation.denominator}, ${observation.value},
      ${observation.ciLow}, ${observation.ciHigh}, ${observation.sampleN},
      ${observation.computationHash}
    )
    ON CONFLICT ON CONSTRAINT "metric_observation_identity_key" DO NOTHING`;
}

/**
 * Refresh the daily or weekly rollup from the latest observation per stratum
 * that ends inside the target UTC bucket. Idempotent (upsert on the primary key).
 * When `metricIds` is provided, only those metrics are refreshed so failed or paused
 * metrics retain their prior refreshed_at without pretending today succeeded.
 */
export async function refreshRollup(
  db: PrismaClient,
  granularity: "day" | "week",
  dayStart: Date,
  dayEnd: Date,
  metricIds?: readonly string[],
  versions?: readonly number[],
): Promise<number> {
  if (metricIds !== undefined && metricIds.length === 0) {
    return 0;
  }
  // Recomputing this week's current definition must not refresh a retired one.
  if (versions && versions.length !== metricIds?.length) {
    throw new Error("MEASUREMENT_VERSION_COUNT_MISMATCH");
  }
  const metricFilter = metricIds && versions
    ? Prisma.sql`AND ("metric_id", "metric_version") IN (
        SELECT * FROM unnest(${[...metricIds]}::text[], ${[...versions]}::int[])
      )`
    : metricIds
      ? Prisma.sql`AND "metric_id" = ANY(${[...metricIds]}::text[])`
      : Prisma.empty;
  if (granularity === "day") {
    return db.$executeRaw`
      /* rollup:daily */
      INSERT INTO "metric_rollup_daily"
        ("day", "metric_id", "metric_version", "stratum", "stratum_key",
         "numerator", "denominator", "value", "ci_low", "ci_high", "sample_n")
      SELECT date_trunc('day', latest."window_end" AT TIME ZONE 'UTC')::date, latest."metric_id",
             latest."metric_version", latest."stratum", latest."stratum_key",
             latest."numerator", latest."denominator", latest."value",
             latest."ci_low", latest."ci_high", latest."sample_n"
      FROM (
        SELECT DISTINCT ON ("metric_id", "metric_version", "stratum_key")
          "window_end", "metric_id", "metric_version", "stratum", "stratum_key",
          "numerator", "denominator", "value", "ci_low", "ci_high", "sample_n"
        FROM "metric_observation"
        WHERE "window_end" <= ${dayEnd}::timestamptz
          ${metricFilter}
        ORDER BY "metric_id", "metric_version", "stratum_key", "window_end" DESC,
                 "computed_at" DESC
      ) latest
      WHERE date_trunc('day', latest."window_end" AT TIME ZONE 'UTC')::date
          = date_trunc('day', ${dayStart}::timestamptz AT TIME ZONE 'UTC')::date
      ON CONFLICT ("day", "metric_id", "metric_version", "stratum_key") DO UPDATE SET
        "numerator" = EXCLUDED."numerator",
        "denominator" = EXCLUDED."denominator",
        "value" = EXCLUDED."value",
        "ci_low" = EXCLUDED."ci_low",
        "ci_high" = EXCLUDED."ci_high",
        "sample_n" = EXCLUDED."sample_n",
        "refreshed_at" = now()`;
  }
  const weekEnd = new Date(weekStartOf(dayStart).getTime() + 7 * DAY_MS - 1);
  return db.$executeRaw`
    /* rollup:weekly */
    INSERT INTO "metric_rollup_weekly"
      ("week", "metric_id", "metric_version", "stratum", "stratum_key",
       "numerator", "denominator", "value", "ci_low", "ci_high", "sample_n")
    SELECT date_trunc('week', latest."window_end" AT TIME ZONE 'UTC')::date, latest."metric_id",
           latest."metric_version", latest."stratum", latest."stratum_key",
           latest."numerator", latest."denominator", latest."value",
           latest."ci_low", latest."ci_high", latest."sample_n"
    FROM (
      SELECT DISTINCT ON ("metric_id", "metric_version", "stratum_key")
        "window_end", "metric_id", "metric_version", "stratum", "stratum_key",
        "numerator", "denominator", "value", "ci_low", "ci_high", "sample_n"
      FROM "metric_observation"
      WHERE "window_end" <= ${weekEnd}::timestamptz
        ${metricFilter}
      ORDER BY "metric_id", "metric_version", "stratum_key", "window_end" DESC,
               "computed_at" DESC
    ) latest
    WHERE date_trunc('week', latest."window_end" AT TIME ZONE 'UTC')::date
        = date_trunc('week', ${dayStart}::timestamptz AT TIME ZONE 'UTC')::date
    ON CONFLICT ("week", "metric_id", "metric_version", "stratum_key") DO UPDATE SET
      "numerator" = EXCLUDED."numerator",
      "denominator" = EXCLUDED."denominator",
      "value" = EXCLUDED."value",
      "ci_low" = EXCLUDED."ci_low",
      "ci_high" = EXCLUDED."ci_high",
      "sample_n" = EXCLUDED."sample_n",
      "refreshed_at" = now()`;
}

function windowForMetric(
  metric: Pick<MetricQueryDefinition, "windowMode" | "rollingDays">,
  dayStart: Date,
  dayEnd: Date,
): { start: Date; end: Date } {
  if (metric.windowMode === "rolling") {
    return {
      start: new Date(dayStart.getTime() - ((metric.rollingDays ?? 7) - 1) * DAY_MS),
      end: dayEnd,
    };
  }
  if (metric.windowMode === "cumulative") {
    return { start: new Date(0), end: dayEnd };
  }
  return { start: dayStart, end: dayEnd };
}

/** Run the daily measurement rollup for one UTC day. */
export async function runMeasurementRollup(
  db: PrismaClient,
  input: MeasurementRunInput,
  options: MeasurementRunOptions = {},
): Promise<MeasurementRunResult> {
  const { dayStart, dayEnd } = parseMeasurementDay(input.day);
  const queries = options.queries ?? METRIC_QUERIES;
  const skipped: { metricId: string; reason: string }[] = [];
  const noDenominator: MetricNoDenominatorEntry[] = [];
  const failed: MetricRunFailure[] = [];
  const metricResults: MetricRunItemResult[] = [];
  const emailDiagnostics: MeasurementRunResult["emailDiagnostics"] = [];
  const measurableObservations: MetricObservationInput[] = [];

  for (const metric of queries) {
    if (metric.skipReason) {
      skipped.push({ metricId: metric.metricId, reason: metric.skipReason });
      metricResults.push({
        metricId: metric.metricId,
        metricVersion: metric.metricVersion,
        windowMode: metric.windowMode,
        status: "SKIPPED",
        rowsRead: 0,
        observationsBuilt: 0,
        noDenominatorCount: 0,
        reason: metric.skipReason,
      });
      continue;
    }
    const window = windowForMetric(metric, dayStart, dayEnd);
    try {
      const rows = await db.$queryRaw<MetricQueryRow[]>(
        metric.buildSql(dayStart, dayEnd),
      );
      if (metric.metricId === "T2-002") {
        for (const row of rows) {
          emailDiagnostics.push({
            workspace: String(row.stratum.workspace_id),
            unverified: row.unverified ?? null,
            reason: row.reason ?? null,
          });
        }
      }
      // Incomplete scopes are diagnostics only. Never turn their null counts into observations.
      const eligible = rows.filter((row) => !row.reason);
      if (eligible.length === 0 && /^T2-00[234]$/.test(metric.metricId)) {
        const reason = rows.find((row) => row.stratum.workspace_id === "ALL")?.reason ?? "NO_ADJUDICATED_VERDICTS";
        skipped.push({ metricId: metric.metricId, reason });
        metricResults.push({
          metricId: metric.metricId, metricVersion: metric.metricVersion, windowMode: metric.windowMode,
          status: "SKIPPED", rowsRead: rows.length, observationsBuilt: 0, noDenominatorCount: 0, reason,
        });
        continue;
      }
      const built = buildMetricObservations(
        metric,
        eligible,
        window,
        `${input.day}:${metric.metricId}`,
      );
      const measured = built.filter(
        (observation) => observation.status === "MEASURED" && observation.value !== null,
      );
      const empty = built.filter(
        (observation) => observation.status === "NO_DENOMINATOR" || observation.value === null,
      );
      for (const observation of empty) {
        noDenominator.push({
          metricId: observation.metricId,
          metricVersion: observation.metricVersion,
          stratum: observation.stratum,
          stratumKey: observation.stratumKey,
          numerator: observation.numerator,
          denominator: observation.denominator,
          reason: "NO_DENOMINATOR",
        });
      }
      measurableObservations.push(...measured);
      if (measured.length > 0) {
        metricResults.push({
          metricId: metric.metricId,
          metricVersion: metric.metricVersion,
          windowMode: metric.windowMode,
          status: "SUCCEEDED",
          rowsRead: rows.length,
          observationsBuilt: measured.length,
          noDenominatorCount: empty.length,
        });
      } else {
        metricResults.push({
          metricId: metric.metricId,
          metricVersion: metric.metricVersion,
          windowMode: metric.windowMode,
          status: "NO_DENOMINATOR",
          rowsRead: rows.length,
          observationsBuilt: 0,
          noDenominatorCount: empty.length,
          reason: "NO_DENOMINATOR",
        });
      }
    } catch (error) {
      const failedAt = new Date().toISOString();
      const errorCode = extractErrorCode(error);
      const errorMessage = error instanceof Error ? error.message : String(error);
      const lastSuccess = await queryLastSuccess(db, metric.metricId, metric.metricVersion, dayEnd);
      failed.push({
        metricId: metric.metricId,
        metricVersion: metric.metricVersion,
        errorCode,
        errorMessage,
        failedAt,
        lastSuccessWindowEnd: lastSuccess.lastSuccessWindowEnd,
        lastSuccessComputedAt: lastSuccess.lastSuccessComputedAt,
      });
      metricResults.push({
        metricId: metric.metricId,
        metricVersion: metric.metricVersion,
        windowMode: metric.windowMode,
        status: "FAILED",
        rowsRead: 0,
        observationsBuilt: 0,
        noDenominatorCount: 0,
        errorCode,
        errorMessage,
        lastSuccessWindowEnd: lastSuccess.lastSuccessWindowEnd,
        lastSuccessComputedAt: lastSuccess.lastSuccessComputedAt,
      });
    }
  }

  let observationsInserted = 0;
  for (const observation of measurableObservations) {
    observationsInserted += await insertObservation(db, observation);
  }
  const succeeded = metricResults.filter((item) => item.status === "SUCCEEDED");
  const ids = succeeded.map((item) => item.metricId);
  const versions = succeeded.map((item) => item.metricVersion);
  const rollupDailyRows =
    succeeded.length > 0
      ? await refreshRollup(db, "day", dayStart, dayEnd, ids, versions)
      : 0;
  const rollupWeeklyRows =
    succeeded.length > 0
      ? await refreshRollup(db, "week", dayStart, dayEnd, ids, versions)
      : 0;

  const status: MeasurementRunResult["status"] =
    failed.length === 0
      ? "SUCCEEDED"
      : succeeded.length > 0
        ? "PARTIAL_FAILURE"
        : "FAILED";

  const result: MeasurementRunResult = {
    day: input.day,
    status,
    observationsBuilt: measurableObservations.length,
    observationsInserted,
    rollupDailyRows,
    rollupWeeklyRows,
    skipped,
    emailDiagnostics,
    noDenominator,
    failed,
    metricResults,
    computedAt: new Date().toISOString(),
  };

  if (failed.length > 0 && (options.throwOnFailure ?? true)) {
    const details = failed
      .map(
        (item) =>
          `${item.metricId}@v${item.metricVersion}` +
          `[${item.errorCode ?? "ERR"}]: ${item.errorMessage}` +
          ` (lastSuccessWindowEnd=${item.lastSuccessWindowEnd ?? "none"}, lastSuccessComputedAt=${item.lastSuccessComputedAt ?? "none"})`,
      )
      .join("; ");
    throw new MeasurementRollupError(
      `MEASUREMENT_ROLLUP_${status} (${input.day}): ${details}`,
      result,
    );
  }

  return result;
}
