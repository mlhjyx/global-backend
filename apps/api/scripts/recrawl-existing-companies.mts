/**
 * 存量公司与联系人全量断点重抓运维 CLI。
 *
 * 设计红线：
 *  - 默认 `--dry-run` 为严格只读预检：零外部网络调用、零 LLM 调用、零写库（禁联预检走只读通道，不改写旧属性/version、不修复禁联状态、不拿租户/单实例 PG 锁）、零断点文件写入；必须显式传 `--execute` 才实际执行与写库；
 *  - 默认显式免费公开来源与免费工具白名单（绝不依赖 data_provider 表的 ENABLED 状态），自动排除所有付费找人/找邮/商业搜索源；
 *    要启用付费源必须同时传 `--allow-paid-sources` 且在 `--sources` 中显式写出具体付费源名（仅解锁对应工具），并在日志中突出记录；
 *  - 所有租户读写一律经 `PrismaService.withWorkspace`（`app_user` + `FORCE RLS`）；
 *  - 跨工作空间仅复用严格零 PII 的客观企业画像，联系人/禁联/四态初值/DC1 溯源均在各自工作空间内独立完成；
 *  - 按调用实际用量和付费工具回执记账。
 *  - 支持 JSONL 断点账本（0600，无 PII，默认落宿主机运维状态目录）、暂停文件与 SIGINT/SIGTERM 两段式优雅/强停、
 *    直连库单实例 PG advisory lock（拒收 PgBouncer 6432 并校验双次 `pg_backend_pid()`）、全局 Redis 限流与滑动窗口异常率自动停机；
 *  - 汇总输出后按顺序关闭模型网关（排空异步 trace 写入）、broker（释放 HTTP 连接池与 S3 客户端）、Redis 限流客户端及 Prisma（app/ops）并自然退出；若 10 秒后仍有未关闭句柄则打印告警并按 `process.exitCode` 兜底退出。
 *
 * 示例：
 *   cd apps/api
 *   node --import tsx scripts/recrawl-existing-companies.mts --workspace-id <uuid> --dry-run
 *   # 传入预演的 inputDigest 可锁定原目标。续跑请沿用同一 batchId 与筛选参数。
 *   node --import tsx scripts/recrawl-existing-companies.mts --workspace-id <uuid> --input-digest <sha256> --batch-id <batch> --concurrency 2 --checkpoint-file /global/local-config/state/recrawl-canary.jsonl --execute
 */
import 'dotenv/config';
process.umask(0o077);
import { accessSync, constants as fsConstants, existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { destroyAllPublicHttpPools } from '../src/adapters/public-http-pool';
import { assertPiiKeyConfigured } from '../src/compliance/pii-crypto';
import {
  CompanyRecrawlService,
  type CompanyRecrawlServiceDeps,
} from '../src/discovery/recrawl/company-recrawl.service';
import { resolveRecrawlLockDatabaseUrl } from '../src/discovery/recrawl/recrawl-checkpoint';
import {
  DEFAULT_RECRAWL_ANOMALY_FAILURE_RATE,
  DEFAULT_RECRAWL_ANOMALY_WINDOW_SIZE,
  DEFAULT_RECRAWL_CONCURRENCY,
  FREE_RECRAWL_SOURCE_KEYS,
  MAX_RECRAWL_CONCURRENCY,
  resolveRecrawlSources,
  recrawlLeadFilter,
  type RecrawlTargetCompany,
} from '../src/discovery/recrawl/recrawl-types';
import { destroySharedGenericOperationArtifactStores } from '../src/durable-results/artifact/generic-operation-artifact.runtime';
import {
  closeDefaultWebOriginSharedCache,
  isWebOriginDueForBlockedRetry,
  readCompanyWebOrigins,
} from '../src/discovery/web-origin';
import { createWorkspaceBudgetStore } from '../src/execution-budget/legacy-execution-budget-mode';
import {
  closeRedisRateLimitRuntime,
  rateLimitStoreFromEnvironment,
} from '../src/execution-limits/rate-limit-runtime';
import { AiTraceSink } from '../src/model-gateway/ai-trace.sink';
import type { ModelGateway } from '../src/model-gateway/model-gateway';
import { ModelProviderRegistry } from '../src/model-gateway/model-provider.registry';
import { buildGatewayProvider } from '../src/model-gateway/model-providers.config';
import { ModelRouter } from '../src/model-gateway/model-router';
import { RouterModelGateway } from '../src/model-gateway/router-model-gateway';
import { PrismaService } from '../src/prisma/prisma.service';
import {
  buildToolBroker,
  sourcePolicyReaderFrom,
} from '../src/tools/tool-broker.factory';
import type { ExecutionBroker } from '../src/tools/tool-contract';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export interface RecrawlCliArgs {
  readonly dryRun: boolean;
  readonly companyIdsFile: string | null;
  readonly workspaceIds: readonly string[];
  readonly excludeWorkspaceIds: readonly string[];
  /** 按 Lead.fitVerdict 筛选买家公司（如 match,weak）。 */
  readonly fitVerdicts: readonly string[];
  /** 按 Lead.queue 筛选买家公司（如 recommended,needs_review）。 */
  readonly queues: readonly string[];
  /** 便捷开关：仅重抓合格/待复核买家（fitVerdict IN ('match','weak') AND queue IN ('recommended','needs_review')；排除 sanctions_hold/suppressed/rejected/未判/mismatch）。 */
  readonly buyerOnly: boolean;
  readonly sources: readonly string[];
  readonly allowPaidSources: boolean;
  readonly concurrency: number;
  readonly maxCompanies: number | null;
  readonly anomalyWindowSize: number;
  readonly anomalyFailureRateThreshold: number;
  readonly checkpointFile: string;
  readonly pauseFile: string | null;
  readonly force: boolean;
  readonly retryDueBlocked: boolean;
  readonly includeChinesePeers: boolean;
  readonly json: boolean;
  readonly batchId: string | null;
  readonly inputDigest?: string;
}

export function resolveDefaultRecrawlCheckpointPath(
  env: NodeJS.ProcessEnv = process.env,
): string {
  const stateDir = env.RECRAWL_STATE_DIR?.trim();
  if (stateDir) {
    return join(stateDir, 'recrawl-existing-companies.checkpoint.jsonl');
  }
  const opsRoot = '/global/local-config';
  if (existsSync(opsRoot)) {
    try {
      accessSync(opsRoot, fsConstants.W_OK);
      return join(opsRoot, 'state', 'recrawl-existing-companies.checkpoint.jsonl');
    } catch {
      // Fall back to system tmpdir when /global/local-config is mounted read-only.
    }
  }
  return join(tmpdir(), 'recrawl-existing-companies.checkpoint.jsonl');
}

function readFlagValues(argv: readonly string[], name: string): string[] {
  const out: string[] = [];
  const prefix = `--${name}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === `--${name}`) {
      const next = argv[i + 1];
      if (!next?.trim() || next.startsWith('--')) {
        throw new Error(`--${name} requires a value`);
      }
      out.push(next);
      i += 1;
    } else if (arg.startsWith(prefix)) {
      const value = arg.slice(prefix.length).trim();
      if (!value) throw new Error(`--${name} requires a value`);
      out.push(value);
    }
  }
  return out;
}

function splitCsvValues(values: readonly string[]): string[] {
  if (values.some(v => v.split(',').some(item => !item.trim()))) throw new Error('Empty list item');
  return values
    .flatMap((v) => v.split(','))
    .map((s) => s.trim())
    .filter(Boolean);
}

export function parseRecrawlCliArgs(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): RecrawlCliArgs {
  if (argv.some(arg => /^--max-(?:paid-)?cost-usd(?:=|$)/u.test(arg))) {
    throw new Error('The recrawl USD cap flags have been retired. Use --max-companies to scope the batch.');
  }

  const flags = new Set(['execute', 'dry-run', 'allow-paid-sources', 'force', 'retry-due-blocked',
    'include-cn-peers', 'buyer-only', 'json']);
  const options = new Set(['fit-verdicts', 'queues', 'company-ids-file', 'workspace-id', 'exclude-workspace-ids',
    'sources', 'concurrency', 'max-companies', 'anomaly-window', 'anomaly-threshold', 'checkpoint-file',
    'pause-file', 'batch-id', 'input-digest']);
  const seen = new Set<string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;
    const name = arg.slice(2).split('=')[0]!;
    if (arg.startsWith('--') && options.has(name)) {
      if (seen.has(name) && !['workspace-id', 'exclude-workspace-ids', 'fit-verdicts', 'queues', 'sources'].includes(name)) {
        throw new Error(`Repeated --${name}`);
      }
      seen.add(name);
      if (!arg.includes('=')) i++;
    } else if (!arg.startsWith('--') || !flags.has(arg.slice(2))) {
      throw new Error('Unknown recrawl argument');
    }
  }
  const execute = argv.includes('--execute');
  const explicitDryRun = argv.includes('--dry-run');
  if (execute && explicitDryRun) {
    throw new Error('--dry-run and --execute are mutually exclusive');
  }
  const dryRun = !execute;
  const allowPaidSources = argv.includes('--allow-paid-sources');
  const force = argv.includes('--force');
  const retryDueBlocked = argv.includes('--retry-due-blocked');
  const includeChinesePeers = argv.includes('--include-cn-peers');
  const buyerOnly = argv.includes('--buyer-only');
  const json = argv.includes('--json');

  const ALLOWED_FIT_VERDICTS = new Set(['match', 'weak', 'mismatch']);
  const ALLOWED_QUEUES = new Set([
    'recommended',
    'needs_review',
    'rejected',
    'suppressed',
    'sanctions_hold',
  ]);
  const fitVerdicts = splitCsvValues(readFlagValues(argv, 'fit-verdicts')).map((v) => v.toLowerCase());
  for (const v of fitVerdicts) {
    if (!ALLOWED_FIT_VERDICTS.has(v)) {
      throw new Error(`Invalid --fit-verdicts value: ${v} (allowed: match, weak, mismatch)`);
    }
  }
  const queues = splitCsvValues(readFlagValues(argv, 'queues')).map((q) => q.toLowerCase());
  for (const q of queues) {
    if (!ALLOWED_QUEUES.has(q)) {
      throw new Error(
        `Invalid --queues value: ${q} (allowed: recommended, needs_review, rejected, suppressed, sanctions_hold)`,
      );
    }
  }

  const companyIdsFiles = readFlagValues(argv, 'company-ids-file');
  const companyIdsFile = companyIdsFiles.at(-1) ?? null;

  const workspaceIds = splitCsvValues(readFlagValues(argv, 'workspace-id')).map(id => id.toLowerCase());
  for (const id of workspaceIds) {
    if (!UUID_RE.test(id)) throw new Error(`Invalid --workspace-id UUID: ${id}`);
  }
  const excludeWorkspaceIds = splitCsvValues(readFlagValues(argv, 'exclude-workspace-ids')).map(id => id.toLowerCase());
  for (const id of excludeWorkspaceIds) {
    if (!UUID_RE.test(id)) throw new Error(`Invalid --exclude-workspace-ids UUID: ${id}`);
  }

  const rawSources = splitCsvValues(readFlagValues(argv, 'sources'));
  const sources = resolveRecrawlSources(
    rawSources.length > 0 ? rawSources : allowPaidSources ? undefined : FREE_RECRAWL_SOURCE_KEYS,
    allowPaidSources,
  );

  const rawConc = readFlagValues(argv, 'concurrency').at(-1);
  const concurrency =
    rawConc !== undefined ? Number(rawConc) : DEFAULT_RECRAWL_CONCURRENCY;
  if (
    !Number.isInteger(concurrency) ||
    concurrency < 1 ||
    concurrency > MAX_RECRAWL_CONCURRENCY
  ) {
    throw new Error(`--concurrency must be an integer in 1..${MAX_RECRAWL_CONCURRENCY}`);
  }

  const rawMaxCompanies = readFlagValues(argv, 'max-companies').at(-1);
  const maxCompanies =
    rawMaxCompanies !== undefined ? Number(rawMaxCompanies) : null;
  if (maxCompanies !== null && (!Number.isSafeInteger(maxCompanies) || maxCompanies < 1)) {
    throw new Error('--max-companies must be a positive integer');
  }

  const rawAnomalyWindow = readFlagValues(argv, 'anomaly-window').at(-1);
  const anomalyWindowSize =
    rawAnomalyWindow !== undefined
      ? Number(rawAnomalyWindow)
      : DEFAULT_RECRAWL_ANOMALY_WINDOW_SIZE;
  if (!Number.isInteger(anomalyWindowSize) || anomalyWindowSize < 1) {
    throw new Error('--anomaly-window must be a positive integer');
  }

  const rawAnomalyRate = readFlagValues(argv, 'anomaly-threshold').at(-1);
  const anomalyFailureRateThreshold =
    rawAnomalyRate !== undefined
      ? Number(rawAnomalyRate)
      : DEFAULT_RECRAWL_ANOMALY_FAILURE_RATE;
  if (
    !Number.isFinite(anomalyFailureRateThreshold) ||
    anomalyFailureRateThreshold <= 0 ||
    anomalyFailureRateThreshold > 1
  ) {
    throw new Error('--anomaly-threshold must be a number in (0, 1]');
  }

  const checkpointFile =
    readFlagValues(argv, 'checkpoint-file').at(-1) ??
    resolveDefaultRecrawlCheckpointPath(env);
  const pauseFile = readFlagValues(argv, 'pause-file').at(-1) ?? `${checkpointFile}.pause`;
  const batchId = readFlagValues(argv, 'batch-id').at(-1)?.trim() ?? null;
  const inputDigest = readFlagValues(argv, 'input-digest').at(-1)?.trim().toLowerCase();
  if (inputDigest !== undefined && !/^[0-9a-f]{64}$/u.test(inputDigest)) {
    throw new Error('Invalid --input-digest SHA-256');
  }

  return {
    dryRun,
    companyIdsFile,
    workspaceIds,
    excludeWorkspaceIds,
    fitVerdicts,
    queues,
    buyerOnly,
    sources,
    allowPaidSources,
    concurrency,
    maxCompanies,
    anomalyWindowSize,
    anomalyFailureRateThreshold,
    checkpointFile,
    pauseFile,
    force,
    retryDueBlocked,
    includeChinesePeers,
    json,
    batchId,
    inputDigest,
  };
}

export function loadCompanyIdSpecFromFile(filePath: string): {
  readonly scoped: ReadonlyArray<{ readonly workspaceId: string; readonly companyId: string }>;
  readonly bareIds: readonly string[];
} {
  const raw = readFileSync(filePath, 'utf8').trim();
  if (!raw) return { scoped: [], bareIds: [] };
  let items: string[] = [];
  if (raw.startsWith('[')) {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      throw new Error('--company-ids-file JSON must be an array');
    }
    items = parsed.map((entry) => {
      if (typeof entry === 'string' && entry.trim()) return entry.trim();
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        const rec = entry as Record<string, unknown>;
        const company = rec.companyId ?? rec.id;
        if (typeof company === 'string' && UUID_RE.test(company.trim()) &&
            !(rec.id !== undefined && rec.companyId !== undefined && rec.id !== rec.companyId)) {
          if (!('workspaceId' in rec)) return company.trim();
          if (typeof rec.workspaceId === 'string' && UUID_RE.test(rec.workspaceId.trim())) {
            return `${rec.workspaceId.trim()}:${company.trim()}`;
          }
        }
      }
      throw new Error('Invalid --company-ids-file entry');
    });
  } else {
    items = raw
      .replace(/#.*$/gmu, '')
      .split(/[\r\n,]+/u)
      .map((line) => line.trim())
      .filter(Boolean);
  }

  const scoped: Array<{ readonly workspaceId: string; readonly companyId: string }> = [];
  const bareIds: string[] = [];
  for (const token of items.map(item => item.toLowerCase())) {
    if (token.includes(':')) {
      const [wsId, compId] = token.split(':').map((s) => s.trim());
      if (token.split(':').length !== 2 || !wsId || !compId || !UUID_RE.test(wsId) || !UUID_RE.test(compId)) {
        throw new Error('Invalid workspaceId:companyId entry in --company-ids-file');
      }
      scoped.push({ workspaceId: wsId, companyId: compId });
    } else {
      if (!UUID_RE.test(token)) {
        throw new Error('Invalid company UUID in --company-ids-file');
      }
      bareIds.push(token);
    }
  }
  return { scoped, bareIds };
}

async function resolveTargets(
  args: RecrawlCliArgs,
  appPrisma: PrismaService,
  opsPrisma: PrismaClient | null,
): Promise<RecrawlTargetCompany[]> {
  const fileSpec = args.companyIdsFile === null ? null : loadCompanyIdSpecFromFile(args.companyIdsFile);
  const excludeSet = new Set(args.excludeWorkspaceIds);
  const workspaces = new Set(args.workspaceIds);
  const ids = new Map<string, Set<string>>();
  const rows: RecrawlTargetCompany[] = [];
  if (fileSpec) {
    if (fileSpec.bareIds.length && workspaces.size !== 1) {
      throw new Error('Bare company IDs require exactly one explicit --workspace-id');
    }
    const add = (workspaceId: string, companyId: string) => {
      if (excludeSet.has(workspaceId) || (workspaces.size && !workspaces.has(workspaceId))) return;
      const set = ids.get(workspaceId) ?? new Set<string>();
      set.add(companyId);
      ids.set(workspaceId, set);
    };
    for (const item of fileSpec.scoped) add(item.workspaceId, item.companyId);
    for (const id of fileSpec.bareIds) add(args.workspaceIds[0]!, id);
    if (!ids.size) return [];
  } else if (!workspaces.size) {
    if (!opsPrisma) throw new Error('DATABASE_URL required for workspace enumeration');
    // Only workspace IDs cross the ops connection. Resolve every target through tenant RLS below.
    const found = await opsPrisma.canonicalCompany.findMany({
      distinct: ['workspaceId'],
      select: { workspaceId: true },
    });
    for (const row of found) workspaces.add(row.workspaceId);
  }

  const leadFilter = recrawlLeadFilter(args);

  const nowMs = Date.now();
  for (const workspaceId of fileSpec ? ids.keys() : workspaces) {
    if (excludeSet.has(workspaceId)) continue;
    const selected = ids.get(workspaceId);
    const found = await appPrisma.withWorkspace(workspaceId, (tx) =>
      tx.canonicalCompany.findMany({
        where: {
          workspaceId,
          status: { not: 'SUPPRESSED' },
          ...(selected ? { id: { in: [...selected] } } : {}),
          ...leadFilter,
        },
        select: {
          id: true, workspaceId: true, domain: true, country: true,
          // Company alone does not identify this order. Only freeze an unambiguous scoped lead.
          ...(leadFilter ? { leads: {
            where: leadFilter.leads.some, select: { id: true, icpId: true }, take: 2,
          } } : {}),
          ...(args.retryDueBlocked ? { attributes: true } : {}),
        },
      }),
    );
    for (const row of found) {
      if (row.workspaceId !== workspaceId || (selected && !selected.has(row.id))) continue;
      if (args.retryDueBlocked && !isWebOriginDueForBlockedRetry(
        readCompanyWebOrigins((row as { attributes?: unknown }).attributes)?.primary, nowMs,
      )) continue;
      const leads = (row as { leads?: Array<{ id: string; icpId: string }> }).leads;
      const lead = leads?.length === 1 ? leads[0] : undefined;
      rows.push({ workspaceId, companyId: row.id, domain: row.domain, country: row.country,
        ...(lead ? { leadId: lead.id, icpId: lead.icpId } : {}) });
    }
  }
  // Apply the cap only to unique, eligible companies, in a deterministic order independent of file order.
  rows.sort((a, b) => (a.domain ?? '').localeCompare(b.domain ?? '') ||
    a.workspaceId.localeCompare(b.workspaceId) || a.companyId.localeCompare(b.companyId));
  return args.maxCompanies !== null ? rows.slice(0, args.maxCompanies) : rows;
}

const DEFAULT_CLOSE_STEP_TIMEOUT_MS = 3_000;
const DEFAULT_FORCE_EXIT_TIMEOUT_MS = 10_000;

export interface RecrawlCliOverrides {
  readonly broker?: ExecutionBroker;
  readonly gateway?: ModelGateway;
  readonly createProviders?: CompanyRecrawlServiceDeps['createProviders'];
}

async function closeWithTimeout(
  label: string,
  closeFn: () => Promise<void> | void,
  timeoutMs = DEFAULT_CLOSE_STEP_TIMEOUT_MS,
): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve()
        .then(() => closeFn())
        .catch((err) => {
          console.warn(
            `[recrawl] failed to close ${label}: ${err instanceof Error ? err.message : String(err)}`,
          );
        }),
      new Promise<void>((resolve) => {
        timer = setTimeout(() => {
          console.warn(`[recrawl] closing ${label} timed out after ${timeoutMs}ms`);
          resolve();
        }, Math.max(100, timeoutMs));
        timer.unref();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Arms an unref'd fallback timer after all known resources have been closed.
 * When all handles are properly released, Node exits naturally before this fires;
 * if an unknown handle keeps the event loop alive past `timeoutMs`, logs active
 * resource types and exits with the already-set `process.exitCode`.
 */
export function armForceExitFallback(
  timeoutMs = DEFAULT_FORCE_EXIT_TIMEOUT_MS,
): NodeJS.Timeout {
  const timer = setTimeout(() => {
    const activeResources =
      typeof process.getActiveResourcesInfo === 'function'
        ? process.getActiveResourcesInfo()
        : [];
    console.error(
      `[recrawl] 仍有未关闭的句柄，${timeoutMs}ms 后强制退出 (activeResources=${JSON.stringify(activeResources)})`,
    );
    process.exit(typeof process.exitCode === 'number' ? process.exitCode : 0);
  }, Math.max(100, timeoutMs));
  timer.unref();
  return timer;
}

export async function runRecrawlCli(
  argv: readonly string[] = process.argv.slice(2),
  overrides?: RecrawlCliOverrides,
): Promise<void> {
  const args = parseRecrawlCliArgs(argv);
  const appPrisma = new PrismaService();
  let opsPrisma: PrismaClient | null = null;
  let gateway: ModelGateway | null = null;
  let broker: ExecutionBroker | null = null;

  try {
    // Prisma connects lazily. An invalid/empty file never needs a database or a scan.
    if (args.companyIdsFile === null && !args.workspaceIds.length && process.env.DATABASE_URL?.trim()) {
      opsPrisma = new PrismaClient({ datasourceUrl: process.env.DATABASE_URL });
    }
    const targets = await resolveTargets(args, appPrisma, opsPrisma);
    if (!args.dryRun && targets.length) assertPiiKeyConfigured();
    const budgetStore = createWorkspaceBudgetStore();
    if (overrides?.gateway) {
      gateway = overrides.gateway;
    } else {
      const providerRegistry = new ModelProviderRegistry();
      const gatewayProvider = buildGatewayProvider();
      if (gatewayProvider) providerRegistry.register(gatewayProvider);
      gateway = new RouterModelGateway(
        new ModelRouter(providerRegistry),
        new AiTraceSink(appPrisma),
        budgetStore,
      );
    }
    broker =
      overrides?.broker ??
      buildToolBroker({
        prisma: appPrisma,
        budgetStore,
        limiter: rateLimitStoreFromEnvironment(),
        sourcePolicyReader: sourcePolicyReaderFrom(appPrisma),
      });

    const service = new CompanyRecrawlService({
      appPrisma,
      gateway,
      broker,
      budgetStore,
      ...(overrides?.createProviders ? { createProviders: overrides.createProviders } : {}),
      attachProcessSignals: true,
      onCompanySettled: (res, done, total) => {
        if (
          !args.json &&
          (done % 20 === 0 || done === total || res.status === 'failed' || res.status === 'incomplete' || res.status === 'needs_reconciliation')
        ) {
          console.log(
            `[recrawl] ${done}/${total} status=${res.status}` +
              ` fields=${res.fieldsBackfilled.length}` +
              ` contacts=+${res.contactsCreated}/~${res.contactsMerged}` +
              ` channels=${res.channelsWritten}` +
              ` rawRej=${res.rawRejected}(sql=${res.rawSqlValidationRejected})` +
              (res.skipReason ? ` skip=${res.skipReason}` : '') +
              (res.errorCode ? ` err=${res.errorCode}` : ''),
          );
        }
      },
    });

    const summary = await service.run(targets, {
      batchId: args.batchId ?? undefined,
      expectedInputDigest: args.inputDigest,
      leadScope: { fitVerdicts: args.fitVerdicts, queues: args.queues, buyerOnly: args.buyerOnly },
      dryRun: args.dryRun,
      sources: args.sources,
      allowPaidSources: args.allowPaidSources,
      concurrency: args.concurrency,
      anomalyWindowSize: args.anomalyWindowSize,
      anomalyFailureRateThreshold: args.anomalyFailureRateThreshold,
      checkpointFile: args.checkpointFile,
      pauseFile: args.pauseFile,
      force: args.force,
      retryDueBlocked: args.retryDueBlocked,
      includeChinesePeers: args.includeChinesePeers,
      lockDatabaseUrl: resolveRecrawlLockDatabaseUrl(null, process.env),
    });

    if (args.json) {
      console.log(JSON.stringify(summary, null, 2));
    } else {
      console.log('\nRECRAWL_SUMMARY ' + JSON.stringify(summary));
    }

    if (summary.stopReason === 'already_running') {
      process.exitCode = 2;
    } else if (
      summary.stopReason === 'incomplete' ||
      summary.stopReason === 'infra_unavailable' ||
      summary.stopReason === 'anomaly_rate_exceeded'
    ) {
      process.exitCode = 3;
    }
  } finally {
    // Shut down resources in reverse dependency order so in-flight async traces
    // finish before Prisma disconnects and all sockets/pools are released cleanly:
    // 1) Model gateway (flushes pending AiTraceSink DB writes);
    // 2) Tool broker + shared HTTP/S3 pools;
    // 3) Process-wide Redis rate-limit client (releases ref'd ioredis TCP socket);
    // 4) Prisma clients (appPrisma, then opsPrisma).
    if (gateway?.close) {
      await closeWithTimeout('model gateway', () => gateway!.close!());
    }
    if (broker?.close) {
      await closeWithTimeout('tool broker', () => broker!.close!());
    }
    destroyAllPublicHttpPools();
    destroySharedGenericOperationArtifactStores();
    await closeWithTimeout('redis rate-limit runtime', () => closeRedisRateLimitRuntime());
    await closeWithTimeout('web-origin shared cache', () => closeDefaultWebOriginSharedCache());
    await closeWithTimeout('appPrisma', () => appPrisma.$disconnect());
    if (opsPrisma) {
      await closeWithTimeout('opsPrisma', () => opsPrisma!.$disconnect());
    }
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  runRecrawlCli(process.argv.slice(2))
    .catch((error) => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    })
    .finally(() => {
      armForceExitFallback();
    });
}
