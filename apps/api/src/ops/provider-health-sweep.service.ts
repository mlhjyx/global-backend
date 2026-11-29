/**
 * Wave 4 I5：外部供应商余额与 402/429/熔断巡检服务（ProviderHealthSweepService）。
 *
 * - 只读、有界 5 秒探针，自动跳过已停用/未配置源；
 * - 汇总数据库近 24 小时 402/429/5xx/circuit_open 遥测与制裁名单源（sanctions_source）状态；
 * - 进程内每小时非阻塞周期巡检（unref 定时器 + OnModuleDestroy 完整释放），支持内存及可选 Redis 缓存；
 * - 所有对外字段与日志严格脱敏，绝不泄露 API Key 或个人 PII，所有金额统一换算人民币（¥）。
 */

import { Inject, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { resolveCnyPerUsd } from '../common/cny-currency';
import { PrismaService } from '../prisma/prisma.service';
import {
  createProviderHealthCacheFromEnv,
  type ProviderHealthCacheStore,
} from './provider-health-cache';
import {
  attachFailoverHints,
  buildProviderHealthSummary,
  emptyTelemetry24h,
  evaluateProviderItem,
  evaluateSanctionsSourceItem,
  mergeTelemetry,
  parseDataProviderCircuit,
  type SanctionsSourceRow,
} from './provider-health-evaluator';
import {
  executeProviderHealthProbe,
  resolveNewApiModelsUrl,
  type ProviderProbeFetch,
  type ProviderProbeResult,
} from './provider-health-probes';
import {
  MONITORED_PROVIDER_CATALOG,
  type ProviderDescriptor,
  type ProviderHealthSnapshot,
  type ProviderTelemetry24h,
} from './provider-health.types';

export const DEFAULT_SWEEP_INTERVAL_MS = 60 * 60 * 1_000;
export const DEFAULT_CACHE_TTL_SECONDS = 3_600;
const INITIAL_SWEEP_DELAY_MS = 15_000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/iu;
const OPS_SENTINEL_WORKSPACE = '00000000-0000-4000-8000-000000000000';

export class ProviderHealthInputError extends Error {}

interface DataProviderDbRow {
  readonly key: string;
  readonly class: string;
  readonly status: string;
  readonly costPerCallCents: number;
  readonly config: unknown;
}

export const PROVIDER_HEALTH_SWEEP_DEPS = Symbol('PROVIDER_HEALTH_SWEEP_DEPS');

export interface ProviderHealthSweepDeps {
  readonly env?: NodeJS.ProcessEnv;
  readonly fetchImpl?: ProviderProbeFetch;
  readonly cache?: ProviderHealthCacheStore;
  readonly now?: () => Date;
  readonly argv?: readonly string[];
}

function isSweepSchedulerEnabled(env: NodeJS.ProcessEnv, argv: readonly string[]): boolean {
  if (argv.includes('--export-openapi')) return false;
  return !/^(0|false|off|no)$/iu.test((env.PROVIDER_HEALTH_SWEEP_ENABLED ?? 'true').trim());
}

function resolveSweepIntervalMs(env: NodeJS.ProcessEnv): number {
  const parsed = Number.parseInt(env.PROVIDER_HEALTH_SWEEP_INTERVAL_MS ?? '', 10);
  return Number.isInteger(parsed) && parsed >= 30_000 && parsed <= 24 * 60 * 60 * 1_000
    ? parsed
    : DEFAULT_SWEEP_INTERVAL_MS;
}

/**
 * 将 tool_budget_operation.result_schema 映射至搜索/抓取供应商键。
 * 邮箱查找/验证类尝试已由 contact_enrichment_attempt 与 contact_point_verification_event
 * 权威聚合，此处刻意跳过以避免重复计数。
 */
export function mapResultSchemaToProviderKey(schema: string | null): string | null {
  if (!schema) return null;
  const s = schema.toLowerCase();
  if (s.startsWith('crawl4ai-')) return 'crawl4ai';
  if (s.startsWith('serper-') || s.startsWith('social-search-serper')) return 'serper';
  if (s.startsWith('exa-') || s.startsWith('social-search-exa')) return 'exa';
  if (s.startsWith('brave-')) return 'brave';
  return null;
}

function isProviderConfigured(descriptor: ProviderDescriptor, env: NodeJS.ProcessEnv): boolean {
  if (descriptor.key === 'new_api') {
    return Boolean(env.MODEL_GATEWAY_KEY?.trim() && resolveNewApiModelsUrl(env));
  }
  if (descriptor.key === 'crawl4ai') {
    return Boolean((env.CRAWLER_URL?.trim() || env.CRAWL4AI_URL?.trim() || 'http://localhost:11235'));
  }
  if (!descriptor.envVar) return true;
  return Boolean(env[descriptor.envVar]?.trim());
}

function cacheKeyFor(workspaceId: string | null): string {
  return `ops:provider-health:v1:${workspaceId ?? 'platform'}`;
}

@Injectable()
export class ProviderHealthSweepService implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ProviderHealthSweepService.name);
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: ProviderProbeFetch;
  private readonly cache: ProviderHealthCacheStore;
  private readonly now: () => Date;
  private readonly argv: readonly string[];
  private readonly inFlight = new Map<string, Promise<ProviderHealthSnapshot>>();
  private initialTimer?: NodeJS.Timeout;
  private intervalTimer?: NodeJS.Timeout;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() @Inject(PROVIDER_HEALTH_SWEEP_DEPS) deps?: ProviderHealthSweepDeps,
  ) {
    this.env = deps?.env ?? process.env;
    this.fetchImpl = deps?.fetchImpl ?? fetch;
    this.cache = deps?.cache ?? createProviderHealthCacheFromEnv(this.env);
    this.now = deps?.now ?? (() => new Date());
    this.argv = deps?.argv ?? process.argv;
  }

  onModuleInit(): void {
    if (!isSweepSchedulerEnabled(this.env, this.argv)) return;
    const intervalMs = resolveSweepIntervalMs(this.env);
    this.initialTimer = setTimeout(() => {
      void this.refreshSnapshot().catch((err) => {
        this.logger.warn(`initial provider health sweep failed: ${err instanceof Error ? err.message.slice(0, 120) : 'unknown'}`);
      });
    }, INITIAL_SWEEP_DELAY_MS);
    this.initialTimer.unref?.();
    this.intervalTimer = setInterval(() => {
      void this.refreshSnapshot().catch((err) => {
        this.logger.warn(`periodic provider health sweep failed: ${err instanceof Error ? err.message.slice(0, 120) : 'unknown'}`);
      });
    }, intervalMs);
    this.intervalTimer.unref?.();
  }

  async onModuleDestroy(): Promise<void> {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = undefined;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
    }
    await this.cache.close?.().catch(() => undefined);
  }

  /** 返回缓存快照；缓存未命中时立即执行一次有界巡检。 */
  async getSnapshot(options: { workspaceId?: string } = {}): Promise<ProviderHealthSnapshot> {
    const workspaceId = this.normalizeOptionalWorkspaceId(options.workspaceId);
    const key = cacheKeyFor(workspaceId);
    const cached = await this.cache.get(key);
    if (cached) {
      return { ...cached, fromCache: true };
    }
    return this.refreshSnapshot({ workspaceId: workspaceId ?? undefined });
  }

  /** 触发一次立即巡检（并发请求自动去重合并）并刷新缓存。 */
  async refreshSnapshot(options: { workspaceId?: string } = {}): Promise<ProviderHealthSnapshot> {
    const workspaceId = this.normalizeOptionalWorkspaceId(options.workspaceId);
    const key = cacheKeyFor(workspaceId);
    const existing = this.inFlight.get(key);
    if (existing) return existing;

    const promise = this.executeSweep(workspaceId)
      .then(async (snapshot) => {
        await this.cache.set(key, snapshot, snapshot.cacheTtlSeconds);
        return snapshot;
      })
      .finally(() => {
        this.inFlight.delete(key);
      });
    this.inFlight.set(key, promise);
    return promise;
  }

  private normalizeOptionalWorkspaceId(raw: string | undefined): string | null {
    if (raw === undefined || raw === null) return null;
    const trimmed = raw.trim();
    if (!trimmed) return null;
    if (!UUID_RE.test(trimmed)) {
      throw new ProviderHealthInputError('workspaceId 必须是合法 UUID');
    }
    return trimmed.toLowerCase() === OPS_SENTINEL_WORKSPACE ? null : trimmed;
  }

  private async executeSweep(workspaceId: string | null): Promise<ProviderHealthSnapshot> {
    const now = this.now();
    const checkedAt = now.toISOString();
    const fxRateCnyPerUsd = resolveCnyPerUsd(this.env);
    const cacheTtlSeconds = Math.round(resolveSweepIntervalMs(this.env) / 1_000);

    const [dbProviders, sanctionsRows, telemetryByProvider] = await Promise.all([
      this.loadDataProviders(),
      this.loadSanctionsSources(),
      this.loadTelemetry24h(workspaceId, now),
    ]);

    const dbProviderMap = new Map(dbProviders.map((row) => [row.key, row]));
    const descriptorsByKey = new Map(MONITORED_PROVIDER_CATALOG.map((d) => [d.key, d]));

    const rawItems = await Promise.all(
      MONITORED_PROVIDER_CATALOG.map(async (descriptor) => {
        const dbRow = dbProviderMap.get(descriptor.key);
        const configured = isProviderConfigured(descriptor, this.env);
        const enabled = descriptor.infraAlwaysEnabled
          ? true
          : dbRow
            ? dbRow.status === 'ENABLED'
            : descriptor.enableWhenConfiguredWithoutDbRow
              ? configured
              : false;
        const circuit = parseDataProviderCircuit(dbRow?.config);
        const rawTelemetry = telemetryByProvider.get(descriptor.key) ?? emptyTelemetry24h();
        const circuitOpenedWithin24h =
          circuit.status === 'OPEN' &&
          circuit.openedAt !== null &&
          now.getTime() - Date.parse(circuit.openedAt) <= 24 * 60 * 60 * 1_000;
        const telemetry24h =
          circuitOpenedWithin24h && rawTelemetry.circuitOpenCount === 0
            ? { ...rawTelemetry, circuitOpenCount: 1 }
            : rawTelemetry;
        const unitCostMicrousd =
          dbRow && dbRow.costPerCallCents > 0
            ? dbRow.costPerCallCents * 10_000
            : descriptor.defaultUnitCostMicrousd;

        let probe: ProviderProbeResult | null = null;
        if (enabled && configured && descriptor.supportsLiveProbe) {
          probe = await executeProviderHealthProbe({
            providerKey: descriptor.key,
            env: this.env,
            fetchImpl: this.fetchImpl,
          });
        }
        return evaluateProviderItem({
          descriptor,
          enabled,
          configured,
          unitCostMicrousd,
          circuit,
          telemetry24h,
          probe,
          fxRateCnyPerUsd,
          checkedAt,
        });
      }),
    );

    const providers = attachFailoverHints(rawItems, descriptorsByKey);
    const sanctions = sanctionsRows.map((row) => evaluateSanctionsSourceItem(row, now));
    const summary = buildProviderHealthSummary(providers, sanctions);

    return {
      checkedAt,
      fromCache: false,
      cacheTtlSeconds,
      telemetryScope: workspaceId ? 'workspace' : 'platform_circuit_only',
      workspaceId,
      fxRateCnyPerUsd,
      summary,
      providers,
      sanctions,
    };
  }

  private async loadDataProviders(): Promise<DataProviderDbRow[]> {
    try {
      const rows = await this.prisma.dataProvider.findMany({
        select: { key: true, class: true, status: true, costPerCallCents: true, config: true },
        orderBy: { key: 'asc' },
      });
      return rows;
    } catch (error) {
      this.logger.warn(
        `load data_provider failed: ${error instanceof Error ? error.message.slice(0, 120) : 'unknown'}`,
      );
      return [];
    }
  }

  private async loadSanctionsSources(): Promise<SanctionsSourceRow[]> {
    try {
      const rows = await this.prisma.sanctionsSource.findMany({
        select: {
          key: true,
          label: true,
          status: true,
          publishDate: true,
          recordCount: true,
          lastRefreshedAt: true,
          lastFetchStatus: true,
        },
        orderBy: { key: 'asc' },
      });
      return rows;
    } catch (error) {
      this.logger.warn(
        `load sanctions_source failed: ${error instanceof Error ? error.message.slice(0, 120) : 'unknown'}`,
      );
      return [];
    }
  }

  private async loadTelemetry24h(
    workspaceId: string | null,
    now: Date,
  ): Promise<Map<string, ProviderTelemetry24h>> {
    const map = new Map<string, ProviderTelemetry24h>();
    if (!workspaceId) return map;
    const since = new Date(now.getTime() - 24 * 60 * 60 * 1_000);
    const add = (key: string, delta: Partial<ProviderTelemetry24h>) => {
      map.set(key, mergeTelemetry(map.get(key) ?? emptyTelemetry24h(), delta));
    };

    try {
      await this.prisma.withWorkspace(workspaceId, async (tx) => {
        const [enrichRows, verifyRows, aiTraceRows, toolOpRows] = await Promise.all([
          tx.$queryRaw<
            Array<{
              provider_key: string;
              http_402: number;
              http_429: number;
              http_5xx: number;
              circuit_open: number;
              total_errors: number;
              total_calls: number;
            }>
          >(Prisma.sql`
            SELECT
              provider_key,
              COUNT(*) FILTER (WHERE COALESCE(error_code, '') ~* '(402|quota|insufficient_credit|payment)')::int AS http_402,
              COUNT(*) FILTER (WHERE COALESCE(error_code, '') ~* '(429|rate_limit)')::int AS http_429,
              COUNT(*) FILTER (WHERE COALESCE(error_code, '') ~* '(5xx|http_50|internal_error)')::int AS http_5xx,
              COUNT(*) FILTER (WHERE error_code = 'circuit_open' OR outcome = 'skipped_circuit')::int AS circuit_open,
              COUNT(*) FILTER (WHERE outcome = 'error')::int AS total_errors,
              COUNT(*)::int AS total_calls
            FROM contact_enrichment_attempt
            WHERE workspace_id = ${workspaceId}::uuid
              AND attempted_at >= ${since}::timestamptz
            GROUP BY provider_key
          `),
          tx.$queryRaw<
            Array<{
              provider_key: string;
              http_402: number;
              http_429: number;
              http_5xx: number;
              circuit_open: number;
              total_errors: number;
              total_calls: number;
            }>
          >(Prisma.sql`
            SELECT
              provider_key,
              COUNT(*) FILTER (WHERE COALESCE(detail, '') ~* '(402|quota|insufficient_credit)')::int AS http_402,
              COUNT(*) FILTER (WHERE COALESCE(detail, '') ~* '(429|rate_limit)')::int AS http_429,
              COUNT(*) FILTER (WHERE COALESCE(detail, '') ~* '(http_5[0-9]{2}|5xx|502|503|504)')::int AS http_5xx,
              COUNT(*) FILTER (WHERE COALESCE(detail, '') ~* 'circuit_open')::int AS circuit_open,
              COUNT(*) FILTER (WHERE verdict = 'error')::int AS total_errors,
              COUNT(*)::int AS total_calls
            FROM contact_point_verification_event
            WHERE workspace_id = ${workspaceId}::uuid
              AND created_at >= ${since}::timestamptz
            GROUP BY provider_key
          `),
          tx.$queryRaw<
            Array<{
              http_402: number;
              http_429: number;
              http_5xx: number;
              total_errors: number;
              total_calls: number;
            }>
          >(Prisma.sql`
            SELECT
              COUNT(*) FILTER (WHERE status = 'ERROR' AND COALESCE(error_message, '') ~* '(402|quota|insufficient)')::int AS http_402,
              COUNT(*) FILTER (WHERE status = 'ERROR' AND COALESCE(error_message, '') ~* '(429|rate.?limit)')::int AS http_429,
              COUNT(*) FILTER (WHERE status = 'ERROR' AND COALESCE(error_message, '') ~* '(50[0-9]|5xx|bad gateway|service unavailable)')::int AS http_5xx,
              COUNT(*) FILTER (WHERE status = 'ERROR')::int AS total_errors,
              COUNT(*)::int AS total_calls
            FROM ai_trace
            WHERE workspace_id = ${workspaceId}::uuid
              AND created_at >= ${since}::timestamptz
          `),
          tx.$queryRaw<
            Array<{
              result_schema: string | null;
              http_402: number;
              http_429: number;
              http_5xx: number;
              total_errors: number;
              total_calls: number;
            }>
          >(Prisma.sql`
            SELECT
              result_schema,
              COUNT(*) FILTER (WHERE expected_http_status = 402)::int AS http_402,
              COUNT(*) FILTER (WHERE expected_http_status = 429)::int AS http_429,
              COUNT(*) FILTER (WHERE expected_http_status >= 500)::int AS http_5xx,
              COUNT(*) FILTER (
                WHERE status = 'RESULT_UNKNOWN'
                  OR expected_http_status >= 400
                  OR expected_http_ok = false
              )::int AS total_errors,
              COUNT(*)::int AS total_calls
            FROM tool_budget_operation
            WHERE scope_key = ${workspaceId}
              AND created_at >= ${since}::timestamptz
            GROUP BY result_schema
          `),
        ]);

        for (const r of enrichRows) {
          add(r.provider_key, {
            http402Count: r.http_402,
            http429Count: r.http_429,
            http5xxCount: r.http_5xx,
            circuitOpenCount: r.circuit_open,
            totalErrors: r.total_errors,
            totalCalls: r.total_calls,
          });
        }
        for (const r of verifyRows) {
          add(r.provider_key, {
            http402Count: r.http_402,
            http429Count: r.http_429,
            http5xxCount: r.http_5xx,
            circuitOpenCount: r.circuit_open,
            totalErrors: r.total_errors,
            totalCalls: r.total_calls,
          });
        }
        const aiRow = aiTraceRows[0];
        if (aiRow && aiRow.total_calls > 0) {
          add('new_api', {
            http402Count: aiRow.http_402,
            http429Count: aiRow.http_429,
            http5xxCount: aiRow.http_5xx,
            totalErrors: aiRow.total_errors,
            totalCalls: aiRow.total_calls,
          });
        }
        for (const r of toolOpRows) {
          const providerKey = mapResultSchemaToProviderKey(r.result_schema);
          if (!providerKey) continue;
          add(providerKey, {
            http402Count: r.http_402,
            http429Count: r.http_429,
            http5xxCount: r.http_5xx,
            totalErrors: r.total_errors,
            totalCalls: r.total_calls,
          });
        }
      });
    } catch (error) {
      this.logger.warn(
        `load 24h provider telemetry failed: ${error instanceof Error ? error.message.slice(0, 120) : 'unknown'}`,
      );
    }

    return map;
  }
}
