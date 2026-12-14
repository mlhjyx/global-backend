import {
  Prisma,
  type CompanyProfile,
  type UnderstandingStageKind,
  type UnderstandingStageState,
} from '@prisma/client';
import { siteAuthority } from '../adapters/site-links';
import { classifySellerWebsiteChannel } from './seller-source-allowlist';

export type UnderstandingState = 'not_started' | 'queued' | 'running' | 'ready' | 'failed';
export type UnderstandingDeepAnalysisState = 'not_started' | 'running' | 'ready' | 'failed';
export type CompanyUnderstandingDeepState = 'running' | 'ready' | 'failed' | null;

/**
 * 后台深度阶段看门狗上限推导（与设计 §2.2 / §4.2 超时配置对齐）：
 * - 深度抽取批处理活动 scheduleToCloseTimeout = 270s（含 210s 单次执行 + 最多 2 次尝试与 5s 退避）
 * - 深度入库活动 dbActs = 60s × 最多 3 次尝试 = 180s
 * - 单租户 4 并发活动槽下的排队与退避余量 = 90s
 * 最坏情况合计：270s + 180s + 90s = 540s（9 分钟），避免正常慢请求提前误判超时并引发重复计费。
 * 可通过环境变量 UNDERSTANDING_DEEP_WATCHDOG_MS（范围 60s..30m）覆盖。
 */
export const DEEP_EXTRACTION_SCHEDULE_TO_CLOSE_MS = 270_000;
export const DEEP_PERSIST_ACTIVITY_TIMEOUT_MS = 60_000;
export const DEEP_PERSIST_MAX_ATTEMPTS = 3;
export const DEEP_STAGE_QUEUE_MARGIN_MS = 90_000;
export const DEFAULT_DEEP_UNDERSTANDING_WATCHDOG_MS =
  DEEP_EXTRACTION_SCHEDULE_TO_CLOSE_MS +
  DEEP_PERSIST_ACTIVITY_TIMEOUT_MS * DEEP_PERSIST_MAX_ATTEMPTS +
  DEEP_STAGE_QUEUE_MARGIN_MS;
export const DEEP_UNDERSTANDING_WATCHDOG_MS = DEFAULT_DEEP_UNDERSTANDING_WATCHDOG_MS;

const MIN_DEEP_WATCHDOG_MS = 60_000;
const MAX_DEEP_WATCHDOG_MS = 30 * 60 * 1000;

export function resolveDeepUnderstandingWatchdogMs(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env.UNDERSTANDING_DEEP_WATCHDOG_MS?.trim();
  if (!raw) return DEFAULT_DEEP_UNDERSTANDING_WATCHDOG_MS;
  const parsed = Number(raw);
  if (!Number.isFinite(parsed)) return DEFAULT_DEEP_UNDERSTANDING_WATCHDOG_MS;
  return Math.min(MAX_DEEP_WATCHDOG_MS, Math.max(MIN_DEEP_WATCHDOG_MS, Math.trunc(parsed)));
}

/**
 * 卖家官网两段式建档开关（默认关闭，待 SaaS 页面上线后由主控开启）。
 * 仅在 Activity 内读取并作为结果记入 Temporal 历史，确保工作流重放确定性。
 */
export function isUnderstandingTwoStageEnabled(
  env: NodeJS.ProcessEnv = process.env,
): boolean {
  const raw = env.UNDERSTANDING_TWO_STAGE_ENABLED?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on' || raw === 'yes';
}

export const SUPERSEDED_OFFERINGS_MAX_ITEMS = 32;
export const SUPERSEDED_OFFERING_EVIDENCE_MAX_CHARS = 240;
export const DEEP_UNDERSTANDING_SUPERSEDED_METHOD = 'superseded_by_deep_understanding';
export const FAST_WEBSITE_SOURCE_PREFIX = 'fast:';
export const DEEP_WEBSITE_SOURCE_PREFIX = 'deep:';
export const FAST_OFFERING_SOURCE = 'understanding_fast';
export const DEEP_OFFERING_SOURCE = 'understanding';

export interface DeepUnderstandingDelta {
  claimsAdded: number;
  claimsUpdated: number;
  claimsSuperseded: number;
  offeringsAdded: number;
  offeringsUpdated: number;
  offeringsRemoved: number;
}

export interface SupersededOfferingSnapshot {
  name: string;
  sourceUrl: string | null;
  evidence: string | null;
  reason: 'not_in_deep_final' | 'unselected_removed';
}

export interface DeepAnalysisProjection {
  state: UnderstandingDeepAnalysisState;
  startedAt: string | null;
  completedAt: string | null;
  partialPages: number;
  failure: { stage: string; code: string } | null;
  delta: DeepUnderstandingDelta | null;
}

export interface DeepStageRunRow {
  id: string;
  workspaceId: string;
  companyId: string;
  commandId: string;
  website: string;
  stage: UnderstandingStageKind;
  state: UnderstandingStageState;
  errorCode: string | null;
  partialPages: number;
  delta: Prisma.JsonValue | null;
  supersededOfferings: Prisma.JsonValue | null;
  startedAt: Date;
  finishedAt: Date | null;
}

export interface LatestDeepStageRun {
  row: DeepStageRunRow;
  effectiveState: UnderstandingStageState;
  staleTimedOut: boolean;
  failure: { stage: string; code: string } | null;
}

/** 官网主机与端口使用站内链接的归属规则；无法解析返回 null。 */
export function websiteAuthority(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    return siteAuthority(new URL(raw));
  } catch {
    return null;
  }
}

/** 溯源 URL 与当前官网同站才收；没有溯源（注册引导事实）保留。 */
export function belongsToSite(sourceUrl: string | null | undefined, authority: string | null): boolean {
  if (!authority) return true;
  if (!sourceUrl) return true;
  return websiteAuthority(sourceUrl) === authority;
}

/** 规范化官网 URL 用于比较是否更换了网址。 */
export function normalizeWebsiteUrl(raw: string | null | undefined): string | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    const parsed = new URL(trimmed);
    const pathname = parsed.pathname.replace(/\/+$/u, '') || '/';
    return `${parsed.protocol.toLowerCase()}//${parsed.host.toLowerCase()}${pathname}${parsed.search}`;
  } catch {
    return trimmed;
  }
}

/** 阶段运行记录是否属于企业当前官网（换站后隔离旧站状态；1688/阿里国际站按店铺完整路径区分）。 */
export function matchesStageRunWebsite(
  runWebsite: string,
  companyWebsite: string | null | undefined,
): boolean {
  if (!companyWebsite) return false;
  const channel = classifySellerWebsiteChannel(companyWebsite);
  if (channel === 'alibaba_1688' || channel === 'alibaba_intl') {
    return normalizeWebsiteUrl(runWebsite) === normalizeWebsiteUrl(companyWebsite);
  }
  const currentAuthority = websiteAuthority(companyWebsite);
  const runAuthority = websiteAuthority(runWebsite);
  if (!currentAuthority || !runAuthority) {
    return normalizeWebsiteUrl(runWebsite) === normalizeWebsiteUrl(companyWebsite);
  }
  return runAuthority === currentAuthority;
}

export function parseUnderstandingFailure(
  lastError: string | null | undefined,
): { stage: string; code: string } | null {
  if (!lastError) return null;
  const index = lastError.indexOf(':');
  return index <= 0
    ? { stage: lastError, code: 'UNKNOWN' }
    : { stage: lastError.slice(0, index), code: lastError.slice(index + 1) };
}

export function parseDeepUnderstandingDelta(raw: unknown): DeepUnderstandingDelta | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const obj = raw as Record<string, unknown>;
  const keys: ReadonlyArray<keyof DeepUnderstandingDelta> = [
    'claimsAdded',
    'claimsUpdated',
    'claimsSuperseded',
    'offeringsAdded',
    'offeringsUpdated',
    'offeringsRemoved',
  ];
  for (const key of keys) {
    if (typeof obj[key] !== 'number' || !Number.isFinite(obj[key])) return null;
  }
  return {
    claimsAdded: obj.claimsAdded as number,
    claimsUpdated: obj.claimsUpdated as number,
    claimsSuperseded: obj.claimsSuperseded as number,
    offeringsAdded: obj.offeringsAdded as number,
    offeringsUpdated: obj.offeringsUpdated as number,
    offeringsRemoved: obj.offeringsRemoved as number,
  };
}

export function parseSupersededOfferings(raw: unknown): SupersededOfferingSnapshot[] {
  if (!Array.isArray(raw)) return [];
  const out: SupersededOfferingSnapshot[] = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const obj = item as Record<string, unknown>;
    if (typeof obj.name !== 'string') continue;
    if (obj.reason !== 'not_in_deep_final' && obj.reason !== 'unselected_removed') continue;
    out.push({
      name: obj.name,
      sourceUrl: typeof obj.sourceUrl === 'string' ? obj.sourceUrl : null,
      evidence: typeof obj.evidence === 'string' ? obj.evidence : null,
      reason: obj.reason,
    });
  }
  return out;
}

export function truncateSupersededOfferingEvidence(evidence: string | null | undefined): string | null {
  if (typeof evidence !== 'string') return null;
  const trimmed = evidence.trim();
  if (!trimmed) return null;
  return trimmed.length > SUPERSEDED_OFFERING_EVIDENCE_MAX_CHARS
    ? trimmed.slice(0, SUPERSEDED_OFFERING_EVIDENCE_MAX_CHARS)
    : trimmed;
}

export function sanitizeSupersededOfferings(
  items: readonly SupersededOfferingSnapshot[],
): SupersededOfferingSnapshot[] {
  return items.slice(0, SUPERSEDED_OFFERINGS_MAX_ITEMS).map((item) => ({
    name: item.name,
    sourceUrl: item.sourceUrl ?? null,
    evidence: truncateSupersededOfferingEvidence(item.evidence),
    reason: item.reason,
  }));
}

export function projectDeepStageRun(
  row: DeepStageRunRow,
  nowMs = Date.now(),
  watchdogMs = resolveDeepUnderstandingWatchdogMs(),
): LatestDeepStageRun {
  if (row.state === 'running' && nowMs - row.startedAt.getTime() > watchdogMs) {
    return {
      row,
      effectiveState: 'failed',
      staleTimedOut: true,
      failure: { stage: 'deep', code: 'STALE_TIMEOUT' },
    };
  }
  if (row.state === 'failed') {
    return {
      row,
      effectiveState: 'failed',
      staleTimedOut: false,
      failure: parseUnderstandingFailure(row.errorCode) ?? { stage: 'deep', code: 'UNKNOWN' },
    };
  }
  return {
    row,
    effectiveState: row.state,
    staleTimedOut: false,
    failure: null,
  };
}

export function toDeepAnalysisProjection(
  latest: LatestDeepStageRun | null,
): DeepAnalysisProjection {
  if (!latest || latest.effectiveState === 'cancelled') {
    return {
      state: 'not_started',
      startedAt: null,
      completedAt: null,
      partialPages: 0,
      failure: null,
      delta: null,
    };
  }
  if (latest.effectiveState === 'running') {
    return {
      state: 'running',
      startedAt: latest.row.startedAt.toISOString(),
      completedAt: null,
      partialPages: latest.row.partialPages,
      failure: null,
      delta: null,
    };
  }
  if (latest.effectiveState === 'completed') {
    return {
      state: 'ready',
      startedAt: latest.row.startedAt.toISOString(),
      completedAt: latest.row.finishedAt ? latest.row.finishedAt.toISOString() : null,
      partialPages: latest.row.partialPages,
      failure: null,
      delta: parseDeepUnderstandingDelta(latest.row.delta),
    };
  }
  return {
    state: 'failed',
    startedAt: latest.row.startedAt.toISOString(),
    completedAt: latest.staleTimedOut
      ? null
      : (latest.row.finishedAt ? latest.row.finishedAt.toISOString() : null),
    partialPages: latest.row.partialPages,
    failure: latest.failure,
    delta: null,
  };
}

export function toCompanyDeepState(
  latest: LatestDeepStageRun | null,
): CompanyUnderstandingDeepState {
  if (!latest || latest.effectiveState === 'cancelled') return null;
  if (latest.effectiveState === 'running') return 'running';
  if (latest.effectiveState === 'completed') return 'ready';
  return 'failed';
}

export async function lockCompanyProfile(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM public.company_profile
    WHERE id = ${companyId}::uuid AND workspace_id = ${workspaceId}::uuid FOR UPDATE
  `;
}

export async function readUnderstandingState(
  tx: Prisma.TransactionClient,
  company: Pick<CompanyProfile, 'id' | 'workspaceId' | 'status' | 'website' | 'understandingFailedAt'>,
): Promise<UnderstandingState> {
  if (company.status === 'ENRICHING') return 'running';
  if (company.status === 'REVIEW' || company.status === 'ACTIVE') return 'ready';
  if (company.understandingFailedAt) return 'failed';
  if (company.status !== 'DRAFT' || !company.website) return 'not_started';

  // 已发布的命令也代表已受理，首个工作流活动可能尚未写入 ENRICHING。
  const [{ accepted }] = await tx.$queryRaw<[{ accepted: boolean }]>`
    SELECT EXISTS (
      SELECT 1 FROM public.outbox_event
      WHERE workspace_id = ${company.workspaceId}::uuid
        AND aggregate_type = 'CompanyProfile'
        AND aggregate_id = ${company.id}
        AND event_type = 'CompanyProfileCreated'
    ) AS accepted
  `;
  return accepted ? 'queued' : 'not_started';
}

/** 按企业读取当前同站最新一条 deep 阶段运行记录（含看门狗超时折算）。 */
export async function readLatestDeepStageRun(
  tx: Prisma.TransactionClient,
  company: Pick<CompanyProfile, 'id' | 'workspaceId' | 'website'>,
  nowMs = Date.now(),
  watchdogMs = resolveDeepUnderstandingWatchdogMs(),
): Promise<LatestDeepStageRun | null> {
  if (!company.website) return null;
  const row = await tx.understandingStageRun.findFirst({
    where: {
      workspaceId: company.workspaceId,
      companyId: company.id,
      stage: 'deep',
    },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
  });
  if (!row || !matchesStageRunWebsite(row.website, company.website)) return null;
  return projectDeepStageRun(row, nowMs, watchdogMs);
}

/** 批量读取当前页全部企业的最新同站 deep 阶段折算状态（单条 DISTINCT ON 查询，避免 N+1）。 */
export async function readLatestDeepStageStateByCompanies(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companies: readonly Pick<CompanyProfile, 'id' | 'website'>[],
  nowMs = Date.now(),
  watchdogMs = resolveDeepUnderstandingWatchdogMs(),
): Promise<Map<string, CompanyUnderstandingDeepState>> {
  const result = new Map<string, CompanyUnderstandingDeepState>();
  if (companies.length === 0) return result;
  const websiteById = new Map<string, string | null>();
  const companyIds: string[] = [];
  for (const company of companies) {
    result.set(company.id, null);
    websiteById.set(company.id, company.website);
    if (company.website) companyIds.push(company.id);
  }
  if (companyIds.length === 0) return result;

  const rows = await tx.$queryRaw<
    Array<{
      id: string;
      workspaceId: string;
      companyId: string;
      commandId: string;
      website: string;
      stage: UnderstandingStageKind;
      state: UnderstandingStageState;
      errorCode: string | null;
      partialPages: number;
      startedAt: Date;
      finishedAt: Date | null;
    }>
  >`
    SELECT DISTINCT ON (r."company_id")
      r."id"::text AS "id",
      r."workspace_id"::text AS "workspaceId",
      r."company_id"::text AS "companyId",
      r."command_id"::text AS "commandId",
      r."website",
      r."stage"::text AS "stage",
      r."state"::text AS "state",
      r."error_code" AS "errorCode",
      r."partial_pages" AS "partialPages",
      r."started_at" AS "startedAt",
      r."finished_at" AS "finishedAt"
    FROM public."understanding_stage_run" r
    WHERE r."workspace_id" = ${workspaceId}::uuid
      AND r."company_id" = ANY(${companyIds}::uuid[])
      AND r."stage" = 'deep'::public."understanding_stage_kind"
    ORDER BY r."company_id", r."started_at" DESC, r."id" DESC
  `;

  for (const row of rows) {
    const companyWebsite = websiteById.get(row.companyId);
    if (!matchesStageRunWebsite(row.website, companyWebsite)) continue;
    const projected = projectDeepStageRun(
      { ...row, delta: null, supersededOfferings: null },
      nowMs,
      watchdogMs,
    );
    result.set(row.companyId, toCompanyDeepState(projected));
  }
  return result;
}

/** 写点：启动或重试阶段时幂等写入 running 状态行。 */
export async function upsertUnderstandingStageRunStarted(
  tx: Prisma.TransactionClient,
  input: {
    workspaceId: string;
    companyId: string;
    commandId: string;
    website: string;
    stage: UnderstandingStageKind;
    startedAt?: Date;
  },
) {
  const startedAt = input.startedAt ?? new Date();
  return tx.understandingStageRun.upsert({
    where: {
      companyId_commandId_stage: {
        companyId: input.companyId,
        commandId: input.commandId,
        stage: input.stage,
      },
    },
    create: {
      workspaceId: input.workspaceId,
      companyId: input.companyId,
      commandId: input.commandId,
      website: input.website,
      stage: input.stage,
      state: 'running',
      errorCode: null,
      partialPages: 0,
      delta: Prisma.DbNull,
      supersededOfferings: Prisma.DbNull,
      startedAt,
      finishedAt: null,
    },
    update: {
      website: input.website,
      state: 'running',
      errorCode: null,
      partialPages: 0,
      delta: Prisma.DbNull,
      supersededOfferings: Prisma.DbNull,
      startedAt,
      finishedAt: null,
    },
  });
}

/** 写点：首屏或后台阶段完成时落库 completed、partialPages、delta 与被移除产品快照。 */
export async function markUnderstandingStageCompleted(
  tx: Prisma.TransactionClient,
  input: {
    workspaceId: string;
    companyId: string;
    commandId: string;
    website: string;
    stage: UnderstandingStageKind;
    partialPages?: number;
    delta?: DeepUnderstandingDelta | null;
    supersededOfferings?: readonly SupersededOfferingSnapshot[] | null;
    finishedAt?: Date;
  },
) {
  const finishedAt = input.finishedAt ?? new Date();
  const partialPages = Math.max(0, Math.trunc(input.partialPages ?? 0));
  const deltaValue = input.delta
    ? (input.delta as unknown as Prisma.InputJsonValue)
    : Prisma.DbNull;
  const supersededValue = input.supersededOfferings
    ? (sanitizeSupersededOfferings(input.supersededOfferings) as unknown as Prisma.InputJsonValue)
    : Prisma.DbNull;

  return tx.understandingStageRun.upsert({
    where: {
      companyId_commandId_stage: {
        companyId: input.companyId,
        commandId: input.commandId,
        stage: input.stage,
      },
    },
    create: {
      workspaceId: input.workspaceId,
      companyId: input.companyId,
      commandId: input.commandId,
      website: input.website,
      stage: input.stage,
      state: 'completed',
      errorCode: null,
      partialPages,
      delta: deltaValue,
      supersededOfferings: supersededValue,
      startedAt: finishedAt,
      finishedAt,
    },
    update: {
      website: input.website,
      state: 'completed',
      errorCode: null,
      partialPages,
      delta: deltaValue,
      supersededOfferings: supersededValue,
      finishedAt,
    },
  });
}

/** 写点：首屏或后台阶段失败/取消时落库 failed/cancelled（首屏失败同时取消同命令残留 deep 行）。 */
export async function markUnderstandingStageFailedOrCancelled(
  tx: Prisma.TransactionClient,
  input: {
    workspaceId: string;
    companyId: string;
    commandId: string;
    website: string;
    stage: UnderstandingStageKind;
    cancelled: boolean;
    errorCode?: string | null;
    finishedAt?: Date;
  },
) {
  const finishedAt = input.finishedAt ?? new Date();
  const state: UnderstandingStageState = input.cancelled ? 'cancelled' : 'failed';
  const errorCode = input.errorCode ? input.errorCode.slice(0, 120) : null;

  const updated = await tx.understandingStageRun.upsert({
    where: {
      companyId_commandId_stage: {
        companyId: input.companyId,
        commandId: input.commandId,
        stage: input.stage,
      },
    },
    create: {
      workspaceId: input.workspaceId,
      companyId: input.companyId,
      commandId: input.commandId,
      website: input.website,
      stage: input.stage,
      state,
      errorCode,
      startedAt: finishedAt,
      finishedAt,
    },
    update: {
      website: input.website,
      state,
      errorCode,
      finishedAt,
    },
  });

  if (input.stage === 'fast') {
    await tx.understandingStageRun.updateMany({
      where: {
        workspaceId: input.workspaceId,
        companyId: input.companyId,
        commandId: input.commandId,
        stage: 'deep',
        state: 'running',
      },
      data: {
        state: 'cancelled',
        finishedAt,
      },
    });
  }

  return updated;
}

/** 写点：换网址或超时重试时，将企业所有在途 running 阶段置为 cancelled 并返回需取消的旧 commandId。 */
export async function cancelRunningUnderstandingStageRuns(
  tx: Prisma.TransactionClient,
  input: {
    workspaceId: string;
    companyId: string;
    stage?: UnderstandingStageKind;
    finishedAt?: Date;
  },
): Promise<{ cancelledCount: number; cancelledCommandIds: string[] }> {
  const finishedAt = input.finishedAt ?? new Date();
  const where: Prisma.UnderstandingStageRunWhereInput = {
    workspaceId: input.workspaceId,
    companyId: input.companyId,
    state: 'running',
    ...(input.stage ? { stage: input.stage } : {}),
  };
  const running = await tx.understandingStageRun.findMany({
    where,
    select: { commandId: true },
  });
  if (running.length === 0) {
    return { cancelledCount: 0, cancelledCommandIds: [] };
  }
  const cancelledCommandIds = [...new Set(running.map((row) => row.commandId))];
  const { count } = await tx.understandingStageRun.updateMany({
    where,
    data: {
      state: 'cancelled',
      finishedAt,
    },
  });
  return { cancelledCount: count, cancelledCommandIds };
}
