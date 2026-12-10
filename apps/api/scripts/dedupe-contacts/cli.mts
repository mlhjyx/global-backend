import { randomUUID } from 'node:crypto';
import { parseArgs } from 'node:util';
import { resolve } from 'node:path';
import { Prisma } from '@prisma/client';
import { assertPiiKeyConfigured } from '../../src/compliance/pii-crypto';
import { PrismaService } from '../../src/prisma/prisma.service';
import {
  aggregateAuditResults,
  analyzeWorkspaceDuplicates,
  buildRedactedAuditDetailPayload,
  ensureSecure0700Dir,
  RollbackPreflightError,
  loadWorkspaceCompanyContextsInTx,
  writeSecure0600Json,
} from './core.mts';

type Kind = 'audit' | 'merge';
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const usage = {
  audit: 'audit.mts --workspace-id UUID [--company-id UUID ...] [--detail-dir DIR]',
  merge: [
    'merge.mts --workspace-id UUID --dry-run [--company-id UUID ...] [--detail-dir DIR]',
    'merge.mts --workspace-id UUID --execute --rollback-dir DIR [--company-id UUID ...] [--detail-dir DIR]',
    'merge.mts --workspace-id UUID --rollback FILE (--dry-run | --execute)',
  ].join('\n'),
};

function parseB5Args(kind: Kind) {
  const { values } = parseArgs({
    options: {
      help: { type: 'boolean' },
      'workspace-id': { type: 'string', multiple: true },
      'company-id': { type: 'string', multiple: true },
      'detail-dir': { type: 'string' },
      ...(kind === 'merge' ? {
        'dry-run': { type: 'boolean' },
        execute: { type: 'boolean' },
        'rollback-dir': { type: 'string' },
        rollback: { type: 'string' },
      } as const : {}),
    },
  });
  if (values.help) return null;
  const workspaces = values['workspace-id'] ?? [];
  const companies = values['company-id'] ?? [];
  if (workspaces.length !== 1 || !UUID.test(workspaces[0]!) || companies.some(id => !UUID.test(id))) {
    throw new Error('INVALID_SCOPE');
  }
  const rollback = typeof values.rollback === 'string' ? values.rollback : undefined;
  if (kind === 'merge' &&
      (Boolean(values.execute) === Boolean(values['dry-run']) ||
       (rollback && (companies.length > 0 || values['detail-dir'] || values['rollback-dir'])) ||
       (!rollback && Boolean(values['rollback-dir']) !== Boolean(values.execute)))) {
    throw new Error('INVALID_MODE');
  }
  return {
    workspaceId: workspaces[0]!.toLowerCase(),
    companyIds: [...new Set(companies.map(id => id.toLowerCase()))],
    detailDir: values['detail-dir'],
    rollbackDir: typeof values['rollback-dir'] === 'string' ? values['rollback-dir'] : null,
    rollbackFilePath: rollback,
    execute: values.execute === true,
  };
}

const TENANT_TABLES = [
  'workspace',
  'canonical_company',
  'canonical_contact',
  'contact_point',
  'contact_point_verification_event',
  'field_evidence',
  'suppression_record',
  'deletion_request',
  'deletion_binding_review',
  'deletion_receipt',
  'outreach_outcome_receipt',
  'outreach_erased_subject_ref',
  'contact_registry_observation',
  'contact_point_ownership_review',
  'contact_enrichment_attempt',
  'contact_enrichment_execution_step',
  'identity_link',
  'lia_record',
  'article14_notice',
  'outbox_event',
  'policy_decision_log',
  'company_contact_channel',
  'sanctions_screening_result',
  'discovery_v3_operation',
];

async function assertTenantSchema(prisma: PrismaService, workspaceId: string) {
  await prisma.withWorkspace(workspaceId, async tx => {
    await tx.$executeRaw`SET TRANSACTION READ ONLY`;
    const flags = await tx.$queryRaw<{ relation: string; active: boolean }[]>`
      SELECT c.relname AS relation,
             c.relrowsecurity AND c.relforcerowsecurity AND pg_catalog.row_security_active(c.oid) AS active
      FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid = c.relnamespace
      WHERE n.nspname = 'public' AND c.relname IN (${Prisma.join(TENANT_TABLES)})
    `;
    if (flags.length !== TENANT_TABLES.length || flags.some(flag => !flag.active)) {
      throw new Error('FORCE_RLS_REQUIRED');
    }
    if (!await tx.workspace.findUnique({ where: { id: workspaceId }, select: { id: true } })) {
      throw new Error('WORKSPACE_NOT_VISIBLE');
    }
  });
}

async function run(kind: Kind, opts: NonNullable<ReturnType<typeof parseB5Args>>) {
  if (!process.env.APP_DATABASE_URL?.trim()) throw new Error('APP_DATABASE_URL_REQUIRED');
  assertPiiKeyConfigured();
  if (opts.detailDir) ensureSecure0700Dir(opts.detailDir);
  if (opts.rollbackDir) ensureSecure0700Dir(opts.rollbackDir);
  const prisma = new PrismaService();
  try {
    const readiness = await prisma.reconnect();
    if (readiness.status !== 'ready') throw new Error(readiness.code);
    await assertTenantSchema(prisma, opts.workspaceId);

    if (opts.rollbackFilePath) {
      const { executeRollbackFromFile } = await import('./merge-engine.mts');
      return await executeRollbackFromFile(prisma, {
        workspaceId: opts.workspaceId,
        rollbackFilePath: opts.rollbackFilePath,
        dryRun: !opts.execute,
      });
    }

    const audit = await prisma.withWorkspace(opts.workspaceId, async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$executeRaw`SET LOCAL statement_timeout = '30s'`;
      const loaded = await loadWorkspaceCompanyContextsInTx(tx, opts);
      return analyzeWorkspaceDuplicates(opts.workspaceId, loaded);
    }, { timeout: 60_000, isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });

    const auditCounts = aggregateAuditResults([audit]);
    const runId = randomUUID();
    const paths: Record<string, string> = {};
    if (opts.detailDir) {
      paths.auditDetail = writeSecure0600Json(opts.detailDir, `audit-${runId}.json`,
        buildRedactedAuditDetailPayload(runId, new Date().toISOString(), [audit]));
    }
    if (kind === 'audit') return { runId, auditCounts, ...paths };

    const { executeMergePlans } = await import('./merge-engine.mts');
    if (opts.execute && opts.rollbackDir) {
      console.error(JSON.stringify({
        status: 'starting_execution', runId,
        rollbackFilePath: resolve(opts.rollbackDir, `rollback-${runId}.json`),
      }));
    }
    const { groupResults, ...summary } = await executeMergePlans(prisma, {
      runId, workspaceId: opts.workspaceId, dryRun: !opts.execute,
      rollbackDir: opts.rollbackDir, plans: audit.mergeableGroups,
    });
    if (opts.detailDir) {
      paths.mergeDetail = writeSecure0600Json(opts.detailDir, `merge-${runId}.json`, groupResults);
    }
    return { ...summary, auditCounts, ...paths };
  } finally {
    await prisma.onModuleDestroy();
  }
}

const publicErrors = new Set([
  'APP_DATABASE_URL_REQUIRED', 'DATABASE_UNAVAILABLE', 'DATABASE_PRINCIPAL_INVALID',
  'ARTIFACT_SUBJECT_BUSY', 'PUBLISHED_NUMBER_VALUE_UNAVAILABLE', 'CONTACT_POINT_MISSING', 'PUBLISHED_NUMBER_OWNER_CHANGED',
  'FORCE_RLS_REQUIRED', 'WORKSPACE_NOT_VISIBLE', 'ROLLBACK_SUBJECT_MISSING',
  'ROLLBACK_N5_POINT_ATTRIBUTION_MISSING', 'ROLLBACK_N5_OR_STATE_NOT_PROVEN',
  'ROLLBACK_STATE_CHANGED', 'ROLLBACK_COMPLIANCE_HOLD', 'ROLLBACK_SNAPSHOT_MISMATCH', 'ROLLBACK_FILE_INVALID',
]);

export async function main(kind: Kind): Promise<void> {
  process.umask(0o077);
  let opts;
  try {
    opts = parseB5Args(kind);
  } catch {
    console.error(usage[kind]);
    process.exitCode = 2;
    return;
  }
  if (!opts) {
    console.log(usage[kind]);
    return;
  }
  try {
    console.log(JSON.stringify(await run(kind, opts)));
  } catch (error) {
    // Prisma exceptions can include rows, connection details or SQL parameter
    // values. Only expose closed error codes on the console.
    const safe = error instanceof Error && publicErrors.has(error.message) ? error.message : undefined;
    const databaseCode = error instanceof Prisma.PrismaClientKnownRequestError
      ? String(error.meta?.code ?? error.code) : '';
    const code = safe ?? (/^(?:[0-9A-Z]{5}|P[0-9]{4})$/u.test(databaseCode) ? databaseCode : 'B5_OPERATION_FAILED');
    const guidance: Record<string, string> = {
      ARTIFACT_SUBJECT_BUSY: '制品写入正在使用目标主体。等写入完成，重新清点并演练。',
      ROLLBACK_N5_POINT_ATTRIBUTION_MISSING: '旧日志缺少已删联系点的 N5 归属。请在隔离库恢复合并前备份，核对完整字段和后续变更。',
      ROLLBACK_N5_OR_STATE_NOT_PROVEN: '当前行不能由日志与固定 N5 回填证明。请在隔离库回放合并前备份和该迁移，逐组核对后写与禁联。',
      ROLLBACK_COMPLIANCE_HOLD: '保留该组与当前禁联、退订和历史保护记录。请在隔离库核对批次，勿解除保护重试。',
      ROLLBACK_STATE_CHANGED: '保留当前数据和日志。在隔离库对照合并前备份、后续观测与擦除记录，逐组核对。',
    };
    const group = error instanceof RollbackPreflightError && Number.isSafeInteger(error.groupIndex)
      ? { phase: 'preflight', groupIndex: error.groupIndex, journalVersion: error.journalVersion } : {};
    console.error(JSON.stringify({ status: 'failed', code, ...group, guidance: guidance[code] }));
    process.exitCode = 1;
  }
}
