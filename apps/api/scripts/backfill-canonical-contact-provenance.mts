/**
 * PR-DC1：存量 `canonical_contact` 来源/时间/关联元数据分批幂等回填 CLI。
 * 核心逻辑在 src/discovery/contact-provenance-backfill.ts（本脚本只做参数解析与单次执行）。
 *
 * 特点：
 *  - 仅使用 DATABASE_URL（不解密 PII，不打印任何个人姓名/邮箱/电话）；
 *  - 按主键游标分批短事务提交，每批设 `lock_timeout='5s'`；
 *  - 只补 NULL 列，绝不覆盖已有值或人工核实结论，可安全重复执行（二次执行更新数为 0）；
 *  - 领英/Xing 个人主页 URL（含 Wayback 包装）严禁写入 `primary_source_url`。
 *
 * 用法：
 *   cd /global/backend/apps/api && node --import tsx scripts/backfill-canonical-contact-provenance.mts --dry-run
 *   cd /global/backend/apps/api && node --import tsx scripts/backfill-canonical-contact-provenance.mts --batch-size 500
 */
import 'dotenv/config';
import { fileURLToPath } from 'node:url';
import { PrismaClient } from '@prisma/client';
import {
  runCanonicalContactProvenanceBackfill,
  type BackfillContactProvenanceOptions,
} from '../src/discovery/contact-provenance-backfill';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

export function parseBackfillArgs(argv: string[]): BackfillContactProvenanceOptions {
  const valueOf = (flag: string): string | null => {
    const index = argv.indexOf(flag);
    return index >= 0 ? (argv[index + 1] ?? null) : null;
  };
  const int = (
    raw: string | null,
    fallback: number,
    min: number,
    max: number,
    name: string,
  ): number => {
    if (raw === null) return fallback;
    const parsed = Number.parseInt(raw, 10);
    if (!Number.isInteger(parsed) || parsed < min || parsed > max) {
      throw new Error(`${name} 必须是 ${min}..${max} 的整数`);
    }
    return parsed;
  };
  const workspaceId = valueOf('--workspace');
  if (workspaceId !== null && !UUID_RE.test(workspaceId)) {
    throw new Error('--workspace 必须是合法 UUID');
  }
  const maxBatchesRaw = valueOf('--max-batches');
  const maxBatches =
    maxBatchesRaw !== null ? int(maxBatchesRaw, 1, 1, 100_000, '--max-batches') : null;
  return {
    dryRun: argv.includes('--dry-run'),
    batchSize: int(valueOf('--batch-size'), 500, 1, 2000, '--batch-size'),
    workspaceId,
    maxBatches,
    sleepMs: int(valueOf('--sleep-ms'), 0, 0, 5000, '--sleep-ms'),
  };
}

async function main(): Promise<void> {
  const options = parseBackfillArgs(process.argv.slice(2));
  const databaseUrl = process.env.DATABASE_URL?.trim();
  if (!databaseUrl) {
    throw new Error('DATABASE_URL 未配置');
  }
  const prisma = new PrismaClient({ datasourceUrl: databaseUrl });
  try {
    const summary = await runCanonicalContactProvenanceBackfill(prisma, options);
    const prefix = summary.dryRun ? '[dry-run] ' : '';
    console.log(
      `${prefix}回填完成：批次 ${summary.batches}，扫描 ${summary.scanned}，` +
        `${summary.dryRun ? '预计更新' : '实际更新'} ${summary.updated}，` +
        `人工锁定跳过角色推导 ${summary.skippedOperatorLocked}`,
    );
    console.log(`${prefix}各列回填计数：${JSON.stringify(summary.fieldCounts)}`);
  } finally {
    await prisma.$disconnect();
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  main().catch((error) => {
    console.error(error instanceof Error ? error.message : error);
    process.exitCode = 1;
  });
}
