/**
 * 联系方式全覆盖 PR-1：存量离线幂等回填运维 CLI（零外网请求）。
 *
 * 运行方式与安全红线（B3）：
 *  - 在宿主机上基于 `main` 的独立 checkout 中运行（先 `pnpm install --frozen-lockfile && pnpm --filter @global/db generate`），
 *    **不进运行中容器**（生产运行时镜像只打包 `apps/api/dist` 与生产依赖，不含 `scripts/*.mts` 和 `tsx`）；
 *  - 严禁读取 `.env` 文件（不引入 dotenv）；所需环境变量（`APP_DATABASE_URL`、`PII_KEYRING_JSON`，
 *    可选 `PII_ENCRYPTION_KEY`；仅在省略 `--workspace-id` 枚举全量工作空间时额外注入 `DATABASE_URL`）
 *    由宿主机启动器从运行中的 `global-worker` 容器内存读取后直接注入子进程 `env`，不打印、不落盘
 *    （与存量重抓金丝雀做法一致）；
 *  - 严禁打印任何环境变量、连接串、密钥或明文 PII（邮箱/完整电话/人名）；输出仅含聚合计数与脱敏样本；
 *  - 默认 `--dry-run` 只读预检（写入为 0），必须显式传 `--execute` 才落库；
 *  - 所有租户数据读写一律经 `PrismaService.withWorkspace`（`app_user` + `FORCE RLS` + `piiExtension`）；
 *  - 回填插入的每一条 `company_contact_channel` 行（含从 `company_contact_point` 复制的人工 `VALID` 行）
 *    均记录专用批次列 `backfill_batch_id = <run_id>`，支持 `--rollback-batch <run_id>` 彻底回退至执行前状态。
 *
 * 宿主机启动器注入示例（仅在内存把 `global-worker` 环境变量注入子进程，不打印、不落盘）：
 *   cd <main-checkout>/apps/api
 *   DOCKER_CONTEXT=default node -e '
 *     const { execFileSync, spawnSync } = require("node:child_process");
 *     const raw = execFileSync("docker", ["inspect", "-f", "{{json .Config.Env}}", "global-worker"], { encoding: "utf8" });
 *     const env = { ...process.env };
 *     for (const entry of JSON.parse(raw)) {
 *       const idx = entry.indexOf("=");
 *       if (idx > 0) env[entry.slice(0, idx)] = entry.slice(idx + 1);
 *     }
 *     const res = spawnSync("node", ["--import", "tsx", "scripts/backfill-contact-channels.mts", ...process.argv.slice(1)], { env, stdio: "inherit" });
 *     process.exit(res.status ?? 1);
 *   ' -- --workspace-id <uuid> --dry-run
 *
 * 常用命令（在已注入环境变量的子进程内）：
 *   node --import tsx scripts/backfill-contact-channels.mts --workspace-id <uuid> --dry-run
 *   node --import tsx scripts/backfill-contact-channels.mts --dry-run --json
 *   node --import tsx scripts/backfill-contact-channels.mts --execute --batch-size 200 --run-id 20261209-prod
 *   node --import tsx scripts/backfill-contact-channels.mts --rollback-batch 20261209-prod --dry-run
 *   node --import tsx scripts/backfill-contact-channels.mts --rollback-batch 20261209-prod --execute
 *   node --import tsx scripts/backfill-contact-channels.mts --rollback-batch 20261209-prod --skip-seen-after 2026-12-09T03:00:00Z --execute
 */
process.umask(0o077);
import { randomBytes } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import { assertPiiKeyConfigured } from '../src/compliance/pii-crypto';
import {
  rollbackContactChannelsBackfillBatch,
  runContactChannelsBackfill,
} from '../src/discovery/contact-channels-backfill';
import { PrismaService } from '../src/prisma/prisma.service';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const RUN_ID_RE = /^[A-Za-z0-9._-]{1,128}$/u;

export interface ContactChannelsBackfillCliArgs {
  readonly dryRun: boolean;
  readonly workspaceIds: readonly string[];
  readonly batchSize: number;
  readonly maxBatches: number | null;
  readonly sleepMs: number;
  readonly runId: string;
  readonly rollbackBatch: string | null;
  readonly skipSeenAfter: Date | null;
  readonly includePhones: boolean;
  readonly includeCompanyChannels: boolean;
  readonly json: boolean;
}

function readFlagValues(argv: readonly string[], name: string): string[] {
  const out: string[] = [];
  const prefix = `--${name}=`;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === `--${name}`) {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error(`--${name} 需要提供参数值`);
      }
      out.push(next);
      i += 1;
    } else if (arg.startsWith(prefix)) {
      out.push(arg.slice(prefix.length));
    }
  }
  return out;
}

function parseIntRange(
  raw: string | undefined,
  fallback: number,
  min: number,
  max: number,
  name: string,
): number {
  if (raw === undefined) return fallback;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
    throw new Error(`${name} 必须是 ${min}..${max} 之间的整数`);
  }
  return parsed;
}

function generateDefaultRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:T]/gu, '').slice(0, 14);
  return `${stamp}-${randomBytes(3).toString('hex')}`;
}

export function parseContactChannelsBackfillArgs(
  argv: readonly string[],
): ContactChannelsBackfillCliArgs {
  const hasDryRun = argv.includes('--dry-run');
  const hasExecute = argv.includes('--execute');
  if (hasDryRun && hasExecute) {
    throw new Error('--dry-run 与 --execute 不能同时指定');
  }
  const dryRun = !hasExecute;

  const rawWorkspaceIds = [
    ...readFlagValues(argv, 'workspace-id'),
    ...readFlagValues(argv, 'workspace'),
  ];
  const workspaceIds: string[] = [];
  const seenWs = new Set<string>();
  for (const item of rawWorkspaceIds) {
    for (const part of item.split(',')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (!UUID_RE.test(trimmed)) {
        throw new Error('--workspace-id 必须是合法 UUID');
      }
      const lower = trimmed.toLowerCase();
      if (!seenWs.has(lower)) {
        seenWs.add(lower);
        workspaceIds.push(lower);
      }
    }
  }

  const batchSize = parseIntRange(
    readFlagValues(argv, 'batch-size').at(-1),
    200,
    1,
    1000,
    '--batch-size',
  );
  const maxBatchesRaw = readFlagValues(argv, 'max-batches').at(-1);
  const maxBatches =
    maxBatchesRaw !== undefined
      ? parseIntRange(maxBatchesRaw, 1, 1, 100_000, '--max-batches')
      : null;
  const sleepMs = parseIntRange(
    readFlagValues(argv, 'sleep-ms').at(-1),
    0,
    0,
    5000,
    '--sleep-ms',
  );

  const rollbackBatch = readFlagValues(argv, 'rollback-batch').at(-1) ?? null;
  if (rollbackBatch !== null && !RUN_ID_RE.test(rollbackBatch)) {
    throw new Error('--rollback-batch 格式非法（仅允许字母、数字、._-，最长 128 字符）');
  }

  const skipSeenAfterRaw = readFlagValues(argv, 'skip-seen-after').at(-1);
  let skipSeenAfter: Date | null = null;
  if (skipSeenAfterRaw !== undefined) {
    if (!rollbackBatch) {
      throw new Error('--skip-seen-after 只能与 --rollback-batch 搭配使用');
    }
    const ms = Date.parse(skipSeenAfterRaw);
    if (!Number.isFinite(ms)) {
      throw new Error('--skip-seen-after 必须是合法 ISO-8601 时间戳');
    }
    skipSeenAfter = new Date(ms);
  }

  const explicitRunId = readFlagValues(argv, 'run-id').at(-1);
  if (explicitRunId !== undefined && !RUN_ID_RE.test(explicitRunId)) {
    throw new Error('--run-id 格式非法（仅允许字母、数字、._-，最长 128 字符）');
  }
  const runId = explicitRunId ?? generateDefaultRunId();

  const onlyPhones = argv.includes('--only-phones');
  const onlyCompanyChannels = argv.includes('--only-company-channels');
  if (onlyPhones && onlyCompanyChannels) {
    throw new Error('--only-phones 与 --only-company-channels 不能同时指定');
  }

  return {
    dryRun,
    workspaceIds,
    batchSize,
    maxBatches,
    sleepMs,
    runId,
    rollbackBatch,
    skipSeenAfter,
    includePhones: !onlyCompanyChannels,
    includeCompanyChannels: !onlyPhones,
    json: argv.includes('--json'),
  };
}

async function resolveTargetWorkspaceIds(
  explicitWorkspaceIds: readonly string[],
): Promise<string[]> {
  if (explicitWorkspaceIds.length > 0) {
    return [...explicitWorkspaceIds];
  }
  const opsDatabaseUrl = process.env.DATABASE_URL?.trim();
  if (!opsDatabaseUrl) {
    throw new Error(
      '未指定 --workspace-id 时需要由宿主机启动器额外注入 DATABASE_URL 以枚举工作空间列表（或显式传入 --workspace-id；租户读写仍严格走 APP_DATABASE_URL + withWorkspace）',
    );
  }
  const opsPrisma = new PrismaClient({ datasourceUrl: opsDatabaseUrl });
  try {
    const rows = await opsPrisma.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL row_security = off`;
      return tx.workspace.findMany({
        select: { id: true },
        orderBy: { id: 'asc' },
      });
    });
    return rows.map((row) => row.id);
  } finally {
    await opsPrisma.$disconnect();
  }
}

const USAGE_TEXT = [
  '运行位置：在宿主机基于 main 的独立 checkout 中运行（不进容器；脚本不读 .env）。',
  '环境变量：由宿主机启动器从运行中的 global-worker 读取并内存注入子进程（不打印、不落盘），',
  '          必需 APP_DATABASE_URL 与 PII_KEYRING_JSON（可选 PII_ENCRYPTION_KEY）；',
  '          省略 --workspace-id 时需额外注入 DATABASE_URL 仅用于枚举工作空间 ID。',
  '',
  '用法：node --import tsx scripts/backfill-contact-channels.mts [选项]',
  '',
  '选项：',
  '  --dry-run                  默认只读预检（写入为 0）',
  '  --execute                  显式执行落库写入（不可与 --dry-run 同用）',
  '  --workspace-id <uuid>      限定单个或多个工作空间（可重复或逗号分隔）',
  '  --batch-size <1..1000>     每批处理条数（默认 200）',
  '  --max-batches <1..100000>  每个工作空间每阶段最多处理批次数（可选，按空间计数）',
  '  --sleep-ms <0..5000>       批次间休眠毫秒数（默认 0）',
  '  --run-id <id>              批次标识（默认自动生成，写入 backfill_batch_id 用于按批回退）',
  '  --rollback-batch <id>      按 backfill_batch_id 彻底回退指定批次插入的全部公司渠道行',
  '  --skip-seen-after <iso>    与 --rollback-batch 联用，跳过 last_seen_at 晚于该时间（已被线上重见）的行',
  '  --only-phones              仅回填人级电话 phone_type / phone_ext',
  '  --only-company-channels    仅迁入公司级散落社媒/渠道',
  '  --json                     输出结构化 JSON 摘要',
  '  -h, --help                 显示此帮助信息',
].join('\n');

async function main(): Promise<void> {
  const rawArgv = process.argv.slice(2);
  if (rawArgv.includes('--help') || rawArgv.includes('-h')) {
    console.log(USAGE_TEXT);
    return;
  }
  const args = parseContactChannelsBackfillArgs(rawArgv);
  if (!process.env.APP_DATABASE_URL?.trim()) {
    throw new Error('APP_DATABASE_URL 未注入，拒绝运行（所有租户读写必须经 app_user + FORCE RLS）');
  }
  if (!args.rollbackBatch && args.includePhones) {
    assertPiiKeyConfigured();
  }

  const workspaceIds = await resolveTargetWorkspaceIds(args.workspaceIds);
  const appPrisma = new PrismaService();
  try {
    const readiness = await appPrisma.reconnect();
    if (readiness.status !== 'ready') {
      throw new Error(`app_user 数据库身份自检未通过（code=${readiness.code}）`);
    }

    if (args.rollbackBatch) {
      const rollback = await rollbackContactChannelsBackfillBatch(appPrisma, {
        dryRun: args.dryRun,
        workspaceIds,
        runId: args.rollbackBatch,
        skipSeenAfter: args.skipSeenAfter,
      });
      if (args.json) {
        process.stdout.write(`${JSON.stringify(rollback, null, 2)}\n`);
      } else {
        const tag = rollback.dryRun ? '[dry-run]' : '[execute]';
        console.log(
          `${tag} 回退批次 ${rollback.runId} 完成：工作空间 ${rollback.workspacesProcessed}，` +
            `命中回填行 ${rollback.matched}，实际删除 ${rollback.deleted}，` +
            `跳过线上重见 ${rollback.skippedReobserved}`,
        );
      }
      return;
    }

    const summary = await runContactChannelsBackfill(appPrisma, {
      dryRun: args.dryRun,
      workspaceIds,
      batchSize: args.batchSize,
      maxBatches: args.maxBatches,
      sleepMs: args.sleepMs,
      runId: args.runId,
      includePhones: args.includePhones,
      includeCompanyChannels: args.includeCompanyChannels,
    });

    if (args.json) {
      process.stdout.write(`${JSON.stringify(summary, null, 2)}\n`);
    } else {
      const tag = summary.dryRun ? '[dry-run]' : '[execute]';
      console.log(
        `${tag} 存量联系方式回填完成（runId=${summary.runId}，startedAt=${summary.startedAt}，` +
          `工作空间=${summary.workspacesProcessed}/${summary.workspacesTargeted}` +
          `${summary.lastWorkspaceIdPrefix ? `，末空间=${summary.lastWorkspaceIdPrefix}` : ''}` +
          `${summary.workspacesTruncatedByMaxBatches > 0 ? `，触达批次上限空间=${summary.workspacesTruncatedByMaxBatches}` : ''}）：`,
      );
      console.log(
        `  1) 人级电话 phone_type：批次 ${summary.phones.batches}，扫描 ${summary.phones.scanned}，` +
          `计划更新 ${summary.phones.planned}，实际更新 ${summary.phones.updated}，` +
          `拆出分机 ${summary.phones.withPhoneExt}，规范主号 ${summary.phones.valueNormalized}，` +
          `分布 ${JSON.stringify(summary.phones.byPhoneType)}`,
      );
      console.log(
        `  2) 公司级散落渠道：批次 ${summary.companyChannels.batches}，扫描公司 ${summary.companyChannels.companiesScanned}，` +
          `含候选公司 ${summary.companyChannels.companiesWithCandidates}，抽取候选 ${summary.companyChannels.candidatesExtracted}，` +
          `已存在跳过 ${summary.companyChannels.alreadyExists}，计划写入 ${summary.companyChannels.plannedInsert}，` +
          `实际写入 ${summary.companyChannels.inserted}，忽略非法 ${summary.companyChannels.skippedInvalid}，` +
          `subject_verified(true=${summary.companyChannels.subjectVerifiedTrue}, false=${summary.companyChannels.subjectVerifiedFalse})`,
      );
      console.log(`     渠道分布：${JSON.stringify(summary.companyChannels.byChannel)}`);
      console.log(`     来源桶分布：${JSON.stringify(summary.companyChannels.bySourceBucket)}`);
      console.log(
        `     脱敏样本（电话=${summary.phones.samples.length}，公司渠道=${summary.companyChannels.samples.length}）：` +
          JSON.stringify({
            phones: summary.phones.samples,
            companyChannels: summary.companyChannels.samples,
          }),
      );
    }
  } finally {
    await appPrisma.onModuleDestroy();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  });
}
