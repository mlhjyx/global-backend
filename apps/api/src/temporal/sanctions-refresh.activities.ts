import { PrismaClient } from '@prisma/client';
import { ApplicationFailure } from '@temporalio/activity';
import {
  assertScopedDatabasePrincipal,
  inspectScopedDatabaseUrl,
  SANCTIONS_REFRESH_DATABASE_ROLE,
  scopedDatabaseTargetsAppDatabase,
} from '../runtime/scoped-database-principal';
import {
  assertOfficialSanctionsSource,
  OperatorSanctionsDownloads,
} from '../sanctions/sanctions-operator-download';
import { SanctionsRefreshService } from '../sanctions/sanctions-refresh.service';
import type { ExecutionBroker } from '../tools/tool-contract';
import { withActivityHeartbeat } from './activity-heartbeat';

const DATABASE_ENV = 'SANCTIONS_REFRESH_DATABASE_URL';

export function createSanctionsRefreshActivities(deps: {
  sourcePolicy: Pick<ExecutionBroker, 'checkSourcePolicy'>;
  screening: { rebuildIndex(): Promise<void> };
}) {
  return {
    async refreshSanctionsLists(): Promise<{ sources: number }> {
      const url = process.env[DATABASE_ENV];
      const check = inspectScopedDatabaseUrl(DATABASE_ENV, url);
      if (check.status !== 'ok') throw ApplicationFailure.nonRetryable(check.code);
      if (!scopedDatabaseTargetsAppDatabase(url, process.env.APP_DATABASE_URL)) {
        throw ApplicationFailure.nonRetryable('SANCTIONS_REFRESH_DATABASE_TARGET_MISMATCH');
      }

      const db = new PrismaClient({ datasourceUrl: url });
      try {
        await assertScopedDatabasePrincipal(db, SANCTIONS_REFRESH_DATABASE_ROLE, DATABASE_ENV);
        return await withActivityHeartbeat({ stage: "sanctions.refresh" }, async () => {
          const sources = await db.sanctionsSource.findMany({ where: { status: 'ENABLED' } });
          const downloads = new OperatorSanctionsDownloads({
            endpoints: sources.map(assertOfficialSanctionsSource),
            sourcePolicy: deps.sourcePolicy,
            timeoutMs: 120_000,
          });
          const refresh = new SanctionsRefreshService({ db, broker: downloads });
          const summaries = await refresh.refreshEnabledSourcesByKey(sources.map(({ key }) => key));
          await deps.screening.rebuildIndex();
          const failed = summaries.filter(({ status }) => status === 'FAILED');
          if (failed.length > 0) {
            throw ApplicationFailure.retryable('SANCTIONS_REFRESH_SOURCE_FAILED', 'SANCTIONS_REFRESH_SOURCE_FAILED', failed.map(({ sourceKey }) => sourceKey));
          }
          return { sources: summaries.length };
        });
      } finally {
        await db.$disconnect();
      }
    },
  };
}

export type SanctionsRefreshActivities = ReturnType<typeof createSanctionsRefreshActivities>;
