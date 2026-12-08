import { Injectable, Optional } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { companyMayUseExternalProcessing } from '../discovery/company-suppression-gate';
import { canonicalDomain } from '../discovery/canonical-domain';
import {
  getCompanyWebOriginReadView,
  loadCompanyWebOriginsFromDb,
  type CompanyWebOriginReadView,
} from '../discovery/web-origin';
import { WEB_WATCH_KEY } from '../intent/website-watch.service';
import { PrismaService } from '../prisma/prisma.service';

export const WEBSITE_WATCH_REGISTER_EVENT = 'WebsiteWatchRegisterRequested';
export const WEBSITE_WATCH_REGISTER_SCHEMA_VERSION = 1;
export const MAX_WEBSITE_WATCH_BATCH = 50;

export interface WebsiteWatchCandidate {
  readonly companyId: string;
  readonly domain: string;
  readonly name: string;
  readonly region: string | null;
}

export interface WatchCompanyRow {
  readonly id: string;
  readonly name?: string | null;
  readonly domain?: string | null;
  readonly region?: string | null;
}

export interface EnqueueWebsiteWatchesResult {
  readonly alreadyRegistered: number;
  readonly enqueued: number;
}

export interface WebsiteWatchRunStatePort {
  companyAllowed(workspaceId: string, companyId: string): Promise<boolean>;
  readCompanyWebOrigin?(
    workspaceId: string,
    companyId: string,
  ): Promise<CompanyWebOriginReadView | null>;
  updateRunWatchesCount(workspaceId: string, runId: string, watchedCount: number): Promise<void>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Workspace-scoped helper bridging `OutboxRelayService` (`relay -> temporal`) to RLS-protected
 * tenant tables (`canonical_company`, `discovery_run`) via `PrismaService` (`temporal -> prisma`).
 */
@Injectable()
export class WebsiteWatchRunUpdater implements WebsiteWatchRunStatePort {
  constructor(@Optional() private readonly prisma?: PrismaService) {}

  async companyAllowed(workspaceId: string, companyId: string): Promise<boolean> {
    if (!this.prisma) return false;
    return this.prisma
      .withWorkspace(workspaceId, (tx) =>
        companyMayUseExternalProcessing(tx, workspaceId, companyId),
      )
      .catch(() => false);
  }

  async readCompanyWebOrigin(
    workspaceId: string,
    companyId: string,
  ): Promise<CompanyWebOriginReadView | null> {
    if (!this.prisma) return null;
    return this.prisma
      .withWorkspace(workspaceId, async (tx) => {
        const loaded = await loadCompanyWebOriginsFromDb(tx, workspaceId, companyId);
        return getCompanyWebOriginReadView(loaded?.webOrigins);
      })
      .catch(() => null);
  }

  async updateRunWatchesCount(
    workspaceId: string,
    runId: string,
    watchedCount: number,
  ): Promise<void> {
    if (!this.prisma || watchedCount <= 0) return;
    await this.prisma.withWorkspace(workspaceId, async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM public.discovery_run
        WHERE id = ${runId}::uuid AND workspace_id = ${workspaceId}::uuid
        FOR UPDATE
      `;
      const run = await tx.discoveryRun.findUnique({
        where: { id: runId },
        select: { id: true, stats: true },
      });
      if (!run) return;
      const stats = isRecord(run.stats) ? { ...run.stats } : {};
      const prevTop =
        typeof stats.watchesRegistered === 'number' && Number.isFinite(stats.watchesRegistered)
          ? stats.watchesRegistered
          : 0;
      const nextTop = Math.max(prevTop, watchedCount);
      let nextStats: Record<string, unknown> = { ...stats, watchesRegistered: nextTop };

      if (isRecord(stats.streaming) && isRecord(stats.streaming.stages)) {
        const stages = stats.streaming.stages;
        if (isRecord(stages.l2TopKEnrich)) {
          const l2 = stages.l2TopKEnrich;
          const prevStage =
            typeof l2.watchesRegistered === 'number' && Number.isFinite(l2.watchesRegistered)
              ? l2.watchesRegistered
              : 0;
          nextStats = {
            ...nextStats,
            streaming: {
              ...stats.streaming,
              stages: {
                ...stages,
                l2TopKEnrich: {
                  ...l2,
                  watchesRegistered: Math.max(prevStage, watchedCount),
                },
              },
            },
          };
        }
      }

      await tx.discoveryRun.update({
        where: { id: runId },
        data: { stats: nextStats as unknown as Prisma.InputJsonValue },
      });
    });
  }
}

/**
 * Customer-worker fail-safe bridge for automatic website watch registration (Wave 3 Issue #2).
 *
 * Customer workers are forbidden from holding `execution_budget_platform_writer`, so they
 * cannot write `public.monitored_source` directly. Instead, this helper:
 *  1) Checks `data_provider.web_watch` kill switch (read-only via `app_user`);
 *  2) Counts companies whose `web_watch:<domain>` source is already registered;
 *  3) Filters eligible companies through `companyMayUseExternalProcessing` (suppression gate);
 *  4) Emits ONE idempotent zero-PII `WebsiteWatchRegisterRequested` internal outbox command
 *     so `OutboxRelayService` in `global-api` creates the missing `monitored_source` rows
 *     and reconciles `discovery_run.stats.watchesRegistered` within ~1-2s.
 *
 * Never throws on non-control failures so a watch error can never fail L2.
 */
export async function enqueueWebsiteWatchesViaOutbox(
  prisma: PrismaService,
  input: {
    readonly workspaceId: string;
    readonly runId: string;
    readonly icpId: string;
    readonly companies: readonly WatchCompanyRow[];
  },
): Promise<EnqueueWebsiteWatchesResult> {
  const deduped: WebsiteWatchCandidate[] = [];
  const seenDomains = new Set<string>();

  for (const row of input.companies) {
    if (deduped.length >= MAX_WEBSITE_WATCH_BATCH) break;
    if (!row.domain || !row.name) continue;
    const domain = canonicalDomain(row.domain);
    const name = row.name.replace(/\s+/gu, ' ').trim().slice(0, 180);
    if (!domain || !name || seenDomains.has(domain)) continue;
    seenDomains.add(domain);
    deduped.push({
      companyId: row.id,
      domain,
      name,
      region: typeof row.region === 'string' && row.region.trim() ? row.region.trim().slice(0, 32) : null,
    });
  }

  if (deduped.length === 0) {
    return { alreadyRegistered: 0, enqueued: 0 };
  }

  try {
    if (typeof prisma.dataProvider?.findUnique === 'function') {
      const provider = await prisma.dataProvider.findUnique({
        where: { key: WEB_WATCH_KEY },
        select: { status: true },
      });
      if (provider && provider.status !== 'ENABLED') {
        return { alreadyRegistered: 0, enqueued: 0 };
      }
    }

    const sourceKeys = deduped.map((c) => `${WEB_WATCH_KEY}:${c.domain}`);
    const existingRows =
      typeof prisma.monitoredSource?.findMany === 'function'
        ? await prisma.monitoredSource.findMany({
            where: { sourceKey: { in: sourceKeys } },
            select: { sourceKey: true },
          })
        : [];
    const existingKeys = new Set(existingRows.map((row) => row.sourceKey));

    const alreadyRegisteredList = deduped.filter((c) =>
      existingKeys.has(`${WEB_WATCH_KEY}:${c.domain}`),
    );
    const missingCandidates = deduped.filter(
      (c) => !existingKeys.has(`${WEB_WATCH_KEY}:${c.domain}`),
    );

    if (missingCandidates.length === 0) {
      return { alreadyRegistered: alreadyRegisteredList.length, enqueued: 0 };
    }

    const enqueued = await prisma.withWorkspace(input.workspaceId, async (tx) => {
      if (typeof tx.outboxEvent?.create !== 'function') return 0;
      const eligibleAll: WebsiteWatchCandidate[] = [];
      let missingEligibleCount = 0;
      for (const candidate of deduped) {
        const allowed = await companyMayUseExternalProcessing(
          tx,
          input.workspaceId,
          candidate.companyId,
        );
        if (!allowed) continue;
        eligibleAll.push(candidate);
        if (!existingKeys.has(`${WEB_WATCH_KEY}:${candidate.domain}`)) {
          missingEligibleCount += 1;
        }
      }
      if (missingEligibleCount === 0) return 0;

      if (typeof tx.outboxEvent.findFirst === 'function') {
        const existingCmd = await tx.outboxEvent.findFirst({
          where: {
            workspaceId: input.workspaceId,
            eventType: WEBSITE_WATCH_REGISTER_EVENT,
            aggregateType: 'DiscoveryRun',
            aggregateId: input.runId,
            publishedAt: null,
            parkedAt: null,
          },
          select: { id: true },
        });
        if (existingCmd) return missingEligibleCount;
      }

      // Enqueue ALL eligible companies (existing + missing, up to MAX_WEBSITE_WATCH_BATCH) so the
      // relay idempotently counts alreadyActive + created and reconciles watchesRegistered accurately
      // under Math.max without undercounting partial overlap.
      await tx.outboxEvent.create({
        data: {
          workspaceId: input.workspaceId,
          eventType: WEBSITE_WATCH_REGISTER_EVENT,
          schemaVersion: WEBSITE_WATCH_REGISTER_SCHEMA_VERSION,
          aggregateType: 'DiscoveryRun',
          aggregateId: input.runId,
          producer: 'discovery-worker',
          correlationId: input.runId,
          privacyClassification: 'INTERNAL',
          payload: {
            runId: input.runId,
            icpId: input.icpId,
            companies: eligibleAll,
          } as unknown as Prisma.InputJsonValue,
        },
      });
      return missingEligibleCount;
    });

    return {
      alreadyRegistered: alreadyRegisteredList.length,
      enqueued,
    };
  } catch (error) {
    console.warn(
      `[discovery] run ${input.runId} website watch outbox enqueue skipped: ${
        error instanceof Error ? error.name : 'unknown'
      }`,
    );
    return { alreadyRegistered: 0, enqueued: 0 };
  }
}
