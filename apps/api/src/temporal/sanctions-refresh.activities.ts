import { Logger } from '@nestjs/common';
import { PrismaClient } from '@prisma/client';
import { ApplicationFailure } from '@temporalio/activity';
import type { PrismaService } from '../prisma/prisma.service';
import {
  assertScopedDatabasePrincipal,
  inspectScopedDatabaseUrl,
  SANCTIONS_REFRESH_DATABASE_ROLE,
  scopedDatabaseTargetsAppDatabase,
} from '../runtime/scoped-database-principal';
import { loadSanctionsCoverage, loadSanctionsWatermarks } from '../sanctions/sanctions-evidence';
import {
  assertOfficialSanctionsSource,
  OperatorSanctionsDownloads,
} from '../sanctions/sanctions-operator-download';
import { SanctionsRefreshService } from '../sanctions/sanctions-refresh.service';
import {
  autoRescreenBatchId,
  emptyRescreenCounts,
  rescreenWorkspaceDeliveredBuyers,
} from '../sanctions/sanctions-rescreen-deliveries';
import {
  sanctionsRuleVersion,
  type SanctionsScreeningService,
} from '../sanctions/sanctions-screening.service';
import type { ExecutionBroker } from '../tools/tool-contract';
import { isActivityCancelledError, withActivityHeartbeat } from './activity-heartbeat';

const DATABASE_ENV = 'SANCTIONS_REFRESH_DATABASE_URL';
const DELIVERED_LEAD_STATUSES = ['QUALIFIED', 'CONTACTED', 'CONVERTED'] as const;
const logger = new Logger('SanctionsRefreshActivities');

export function createSanctionsRefreshActivities(deps: {
  sourcePolicy: Pick<ExecutionBroker, 'checkSourcePolicy'>;
  screening: Pick<SanctionsScreeningService, 'rebuildIndex' | 'ensureCurrentIndex' | 'screen'>;
  prisma: PrismaService;
  ownerDb: PrismaClient;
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
        return await withActivityHeartbeat({ stage: 'sanctions.refresh' }, async (_ctx, checkpoint) => {
          const sources = await db.sanctionsSource.findMany({ where: { status: 'ENABLED' } });
          if (sources.length === 0) {
            await deps.screening.rebuildIndex();
            return { sources: 0 };
          }
          checkpoint('download');
          const downloads = new OperatorSanctionsDownloads({
            endpoints: sources.map(assertOfficialSanctionsSource),
            sourcePolicy: deps.sourcePolicy,
            timeoutMs: 120_000,
          });
          const refresh = new SanctionsRefreshService({ db, broker: downloads });
          const summaries = await refresh.refreshEnabledSourcesByKey(sources.map(({ key }) => key));
          checkpoint('rebuild-index');
          await deps.screening.rebuildIndex();
          await deps.screening.ensureCurrentIndex();
          const failed = summaries.filter(({ status }) => status === 'FAILED');
          if (failed.length > 0) {
            throw ApplicationFailure.retryable(
              'SANCTIONS_REFRESH_SOURCE_FAILED',
              'SANCTIONS_REFRESH_SOURCE_FAILED',
              failed.map(({ sourceKey }) => sourceKey),
            );
          }
          // When any sanctions source is enabled, complete 3-list coverage is required;
          // never silently succeed on partial coverage (e.g. only 2 enabled lists).
          const watermarks = await loadSanctionsWatermarks(db);
          if (!watermarks) {
            throw ApplicationFailure.retryable(
              'SANCTIONS_COVERAGE_INCOMPLETE',
              'SANCTIONS_COVERAGE_INCOMPLETE',
              [sources.map(({ key }) => key).sort()],
            );
          }
          return { sources: summaries.length };
        });
      } finally {
        await db.$disconnect();
      }
    },

    /**
     * Separate Temporal activity so rescreen retries NEVER re-download sanctions lists or advance
     * global watermarks (preserving idempotency and validity of already-committed workspaces).
     */
    async rescreenDeliveredBuyers(): Promise<{ workspaces: number; buyers: number; written: number }> {
      return await withActivityHeartbeat({ stage: 'sanctions.rescreen' }, async (_ctx, checkpoint) => {
        const coverage = await loadSanctionsCoverage(deps.prisma);
        if (!coverage.active) {
          return { workspaces: 0, buyers: 0, written: 0 };
        }
        if (!coverage.watermarks) {
          throw ApplicationFailure.retryable(
            'SANCTIONS_COVERAGE_INCOMPLETE',
            'SANCTIONS_COVERAGE_INCOMPLETE',
          );
        }
        checkpoint('ensure-index');
        await deps.screening.ensureCurrentIndex();
        const batchId = autoRescreenBatchId(coverage.watermarks, sanctionsRuleVersion());
        const workspaceRows = await deps.ownerDb.lead.findMany({
          where: { status: { in: [...DELIVERED_LEAD_STATUSES] } },
          select: { workspaceId: true },
          distinct: ['workspaceId'],
          orderBy: { workspaceId: 'asc' },
        });
        const totals = emptyRescreenCounts();
        let failedWorkspaces = 0;
        for (const { workspaceId } of workspaceRows) {
          checkpoint(`ws:${workspaceId}`);
          try {
            const partial = await rescreenWorkspaceDeliveredBuyers(
              deps.prisma,
              deps.screening as SanctionsScreeningService,
              workspaceId,
              batchId,
              { onPage: (cursor) => checkpoint(`ws:${workspaceId}:cursor:${cursor}`) },
            );
            for (const key of Object.keys(totals) as (keyof typeof totals)[]) {
              totals[key] += partial[key];
            }
          } catch (err) {
            if (isActivityCancelledError(err)) throw err;
            failedWorkspaces += 1;
            logger.warn(
              `auto-rescreen failed for workspace=${workspaceId}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        }
        logger.log(
          `auto-rescreen completed batch=${batchId} workspaces=${workspaceRows.length} failedWorkspaces=${failedWorkspaces} ` +
            `buyers=${totals.buyers} written=${totals.written} clear=${totals.clear} potentialMatch=${totals.potentialMatch} ` +
            `blockedByReview=${totals.blockedByReview} alreadyRecorded=${totals.alreadyRecordedDeliveries} inconclusive=${totals.inconclusive}`,
        );
        if (failedWorkspaces > 0 || totals.inconclusive > 0 || totals.ineligibleDeliveries > 0) {
          throw ApplicationFailure.retryable(
            'SANCTIONS_RESCREEN_INCOMPLETE',
            'SANCTIONS_RESCREEN_INCOMPLETE',
            [{ failedWorkspaces, inconclusive: totals.inconclusive, ineligibleDeliveries: totals.ineligibleDeliveries }],
          );
        }
        return { workspaces: workspaceRows.length, buyers: totals.buyers, written: totals.written };
      });
    },
  };
}

export type SanctionsRefreshActivities = ReturnType<typeof createSanctionsRefreshActivities>;
