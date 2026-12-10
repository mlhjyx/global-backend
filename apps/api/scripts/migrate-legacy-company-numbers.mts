/**
 * N5 B1：存量明文公司渠道（号码型 IM、私人直拨、手机号、无证明旧电话）与旧属性 JSON 的
 * 按工作空间加密搬迁、核对与清理 CLI。
 *
 * 用法（在 apps/api 下执行）：
 *   node --import tsx scripts/migrate-legacy-company-numbers.mts --workspace-id=<uuid> --dry-run
 *   node --import tsx scripts/migrate-legacy-company-numbers.mts --workspace-id=<uuid> --apply --batch-id=mig-001
 *   node --import tsx scripts/migrate-legacy-company-numbers.mts --workspace-id=<uuid> --verify
 */
import 'dotenv/config';
process.umask(0o077);
import { PrismaService } from '../src/prisma/prisma.service';
import {
  migrateWorkspaceLegacyCompanyNumbers,
  verifyWorkspaceLegacyCompanyNumbers,
} from '../src/discovery/legacy-company-number-migration';

function parseArgs(argv: string[]) {
  const one = (name: string): string | null =>
    argv.find((a) => a.startsWith(`--${name}=`))?.slice(name.length + 3) ?? null;
  const workspaceId = one('workspace-id');
  if (!workspaceId) {
    throw new Error('必须提供 --workspace-id=<uuid>');
  }
  const apply = argv.includes('--apply');
  const verify = argv.includes('--verify');
  const dryRun = !apply;
  const batchId = one('batch-id') ?? undefined;
  const batchSizeRaw = one('batch-size');
  const batchSize = batchSizeRaw ? Number.parseInt(batchSizeRaw, 10) : undefined;
  return { workspaceId, dryRun, verify, batchId, batchSize };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const prisma = new PrismaService();
  await prisma.$connect();
  try {
    if (args.verify) {
      const report = await verifyWorkspaceLegacyCompanyNumbers(prisma, {
        workspaceId: args.workspaceId,
      });
      console.log(JSON.stringify(report, null, 2));
      if (!report.ok) {
        process.exitCode = 2;
      }
      return;
    }
    const report = await migrateWorkspaceLegacyCompanyNumbers(prisma, {
      workspaceId: args.workspaceId,
      dryRun: args.dryRun,
      batchId: args.batchId,
      batchSize: args.batchSize,
    });
    console.log(JSON.stringify(report, null, 2));
  } finally {
    await prisma.$disconnect();
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
