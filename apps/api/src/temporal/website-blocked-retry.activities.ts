import { representativeLeadWhere } from '../lead/lead-query-hygiene';
import { enqueueRecoveryRejudge } from './website-recovery-rejudge';
import { randomUUID } from 'node:crypto';
import type { PrismaService } from '../prisma/prisma.service';
import type { ModelGateway } from '../model-gateway/model-gateway';
import type { RuntimeTelemetry } from '../model-runtime/types';
import type { ExecutionBroker } from '../tools/tool-contract';
import type { DiscoveryProviderRegistry } from '../discovery/provider.registry';
import type { BudgetStore } from '../tools/budget-store';
import { createWorkspaceBudgetStore } from '../execution-budget/legacy-execution-budget-mode';
import { isExecutionControlError } from '../execution-budget/execution-control-error';
import { isCrawlRateLimitDeferredError } from '../execution-limits/crawl-rate-limit-fence';
import { companyMayUseExternalProcessing } from '../discovery/company-suppression-gate';
import { discoverContactsCore } from '../discovery/contact-discovery-core';
import { createRunPersonContactModelBudget } from '../discovery/page-person-contact-model-extractor';
import { stampLawfulBasis } from '../discovery/compliance/email-verification-gate';
import { detectImportedBuyerInTx } from '../discovery/imported-buyer';
import { extractObjectiveCompanyProfile } from '../discovery/streaming/objective-company-extractor';
import { extractCompanyWebsiteStreaming } from '../discovery/streaming/raw-http-extractor';
import {
  ensureCompanyWebOriginViaBroker,
  isWebOriginEntryFresh,
  readCompanyWebOrigins,
  type EnsureCompanyWebOriginSource,
  type WebOriginResolutionStatus,
  type WebOriginSharedCache,
} from '../discovery/web-origin';
import type { WebsiteBlockedRetryWorkflowInput } from '../relay/website-blocked-retry-command';
import { startActivityHeartbeat } from './activity-heartbeat';
import { withCustomerCommand } from './customer-command.repository';
import { resolveStreamingContactDiscoveryLawfulBasis } from './streaming-contact-enrichment';
import { freshDeliveryProfile } from './streaming-delivery-facts';
import { persistStreamingExtractionFacts } from './streaming-extraction-persist';

export interface WebsiteBlockedRetryOutcome {
  readonly outcome:
    | 'recovered'
    | 'still_blocked'
    | 'rate_limit_deferred'
    | 'suppressed'
    | 'already_locked'
    | 'skipped_no_domain'
    | 'skipped_not_found';
  readonly status?: WebOriginResolutionStatus;
  readonly consecutiveFailures?: number;
  readonly source?: EnsureCompanyWebOriginSource;
  readonly pagesFetched?: number;
  /** This activity never commits a verdict. Follow rejudgeId for the asynchronous result. */
  readonly leadsRefreshed?: number;
  readonly evidenceChanged?: boolean;
  readonly rejudgeQueued?: boolean;
  readonly rejudgeReason?: string;
  readonly rejudgeId?: string;
  readonly contactsCreated?: number;
  readonly contactsSkippedNoMatchingLead?: boolean;
}

export interface WebsiteBlockedRetryActivitiesDeps {
  readonly prisma: PrismaService;
  readonly broker: ExecutionBroker;
  readonly providers?: DiscoveryProviderRegistry;
  readonly gateway?: ModelGateway;
  readonly runtimeTelemetry?: RuntimeTelemetry;
  readonly budgetStore?: BudgetStore;
  readonly sharedCache?: WebOriginSharedCache | null;
  readonly now?: () => number;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 第一档 ② 租户单次诚实复测 Activity（规格 §2.3，按主控裁定）：
 * 1. 通过 `withCustomerCommand` 校验 `WebsiteBlockedRetryScheduled` 内部命令授权与未禁联；
 * 2. 以独立 `runId = blocked-retry:${commandId}` 发起 1 次 `GlobalBot/1.0` 规范入口复测（跨空间共享 1 次配额）；
 * 3. 若恢复 `LIVE`，当场补跑 L1 官网画像、按有效证据变化排重判，且仅对本空间已有匹配线索的公司跑 `discoverContactsCore` 补联系人；
 * 4. 若仍被拦，落 `consecutiveFailures = 2`（72h 冷却）即停，绝不再排下一次重试。
 */
export function createWebsiteBlockedRetryActivities(
  deps: WebsiteBlockedRetryActivitiesDeps,
) {
  return {
    async retryBlockedCompanyWebsiteOnce(
      input: WebsiteBlockedRetryWorkflowInput,
    ): Promise<WebsiteBlockedRetryOutcome> {
      const heartbeat = startActivityHeartbeat(
        { stage: 'website_blocked_retry', companyId: input.companyId },
        15_000,
      );
      const cancellationSignal = heartbeat.context?.cancellationSignal;
      try {
      const nowFn = deps.now ?? Date.now;
      const nowMs = nowFn();

      const loaded = await withCustomerCommand(
        deps.prisma,
        input,
        'WebsiteBlockedRetryScheduled',
        async (tx) => {
          const allowed = await companyMayUseExternalProcessing(
            tx,
            input.workspaceId,
            input.companyId,
          );
          if (!allowed) {
            return { kind: 'suppressed' as const };
          }
          const company = await tx.canonicalCompany.findFirst({
            where: {
              id: input.companyId,
              workspaceId: input.workspaceId,
              status: { not: 'SUPPRESSED' },
            },
            select: {
              id: true,
              name: true,
              domain: true,
              country: true,
              industry: true,
              attributes: true,
            },
          });
          if (!company) {
            return { kind: 'not_found' as const };
          }
          const isImportedBuyer = await detectImportedBuyerInTx(
            tx,
            company.id,
            company.attributes,
          );
          const dmProvider =
            typeof tx.dataProvider?.findUnique === 'function'
              ? await tx.dataProvider.findUnique({
                  where: { key: 'decision_maker' },
                  select: { config: true },
                })
              : null;
          return {
            kind: 'ready' as const,
            company,
            isImportedBuyer,
            dmConfig: dmProvider?.config,
          };
        },
      );

      if (loaded.kind === 'suppressed') {
        return { outcome: 'suppressed' };
      }
      if (loaded.kind === 'not_found') {
        return { outcome: 'skipped_not_found' };
      }
      const { company, isImportedBuyer, dmConfig } = loaded;
      if (!company.domain || !company.domain.trim()) {
        return { outcome: 'skipped_no_domain' };
      }

      const existingWebOrigins = readCompanyWebOrigins(company.attributes);
      if (
        existingWebOrigins?.primary.status === 'HTTP_BLOCKED' &&
        existingWebOrigins.primary.consecutiveFailures >= 2 &&
        isWebOriginEntryFresh(existingWebOrigins.primary, nowMs)
      ) {
        return {
          outcome: 'already_locked',
          status: existingWebOrigins.primary.status,
          consecutiveFailures: existingWebOrigins.primary.consecutiveFailures,
        };
      }

      const attrs = isPlainRecord(company.attributes) ? company.attributes : {};
      const websiteUrlSeed =
        typeof attrs.website_url === 'string' && attrs.website_url.trim()
          ? attrs.website_url.trim()
          : undefined;
      const runId = `blocked-retry:${input.commandId}`;
      const authorizeExternalAction = () =>
        deps.prisma.withWorkspace(input.workspaceId, (tx) =>
          companyMayUseExternalProcessing(tx, input.workspaceId, input.companyId),
        );

      let ensured: Awaited<ReturnType<typeof ensureCompanyWebOriginViaBroker>>;
      heartbeat.checkpoint('web_origin_probe');
      try {
        ensured = await ensureCompanyWebOriginViaBroker({
          broker: deps.broker,
          toolContext: {
            workspaceId: input.workspaceId,
            runId,
            taskContractId: 'discovery.classify_trade_role',
            correlationId: `${runId}:${input.companyId}:web-origin`,
            purpose: ['discovery', 'enrichment'],
            artifactSubject: { subjectType: 'company', subjectId: input.companyId },
            authorizeExternalAction,
            ...(cancellationSignal ? { signal: cancellationSignal } : {}),
          },
          domain: company.domain,
          seedUrl: websiteUrlSeed,
          workspaceId: input.workspaceId,
          companyId: input.companyId,
          existingWebOrigins,
          prisma: deps.prisma,
          sharedCache: deps.sharedCache,
          isImportedBuyer,
          prefetchHomepageHtml: true,
          bypassRobotsCache: true,
          // 主控裁定：隔时复测站点不进入停手线 1 基线与滑动窗口（不进分子也不进分母）。
          excludeFromTier2EgressHealth: true,
          // 隔时复测绝不再排入新的 WebsiteBlockedRetryScheduled。
          scheduleBlockedRetry: false,
          now: nowFn,
        });
      } catch (error) {
        if (isCrawlRateLimitDeferredError(error)) {
          return { outcome: 'rate_limit_deferred' };
        }
        throw error;
      }

      if (ensured.kind === 'suppressed') {
        return { outcome: 'suppressed' };
      }

      if (ensured.entry.status !== 'LIVE') {
        return {
          outcome: 'still_blocked',
          status: ensured.entry.status,
          consecutiveFailures: ensured.entry.consecutiveFailures,
          source: ensured.source,
        };
      }

      // 恢复 LIVE：1) 补跑 L1 官网画像并落库；2) 按有效证据变化排重判；3) 仅对本空间已有匹配线索的公司补联系人（M6 主控裁定）。
      let pagesFetched = 0;
      let revision: Pick<WebsiteBlockedRetryOutcome, 'evidenceChanged' | 'rejudgeQueued' | 'rejudgeReason' | 'rejudgeId'> =
        { rejudgeQueued: false, rejudgeReason: 'no_usable_content' };
      let contactsCreated = 0;
      let contactsSkippedNoMatchingLead = false;

      try {
        heartbeat.checkpoint('l1_extract');
        const extraction = await extractCompanyWebsiteStreaming({
          broker: deps.broker,
          workspaceId: input.workspaceId,
          companyId: input.companyId,
          runId,
          domain: company.domain,
          country: company.country,
          ...(websiteUrlSeed ? { homepageUrl: websiteUrlSeed } : {}),
          webOrigins: ensured.webOrigins,
          webOriginPrisma: deps.prisma,
          webOriginSharedCache: deps.sharedCache,
          isImportedBuyer,
          scheduleBlockedRetry: false,
          webOriginNow: nowFn,
          authorizeExternalAction,
          ...(cancellationSignal ? { signal: cancellationSignal } : {}),
        });

        pagesFetched = extraction.pagesFetched.length;
        if (pagesFetched > 0 && !extraction.failureReason && !extraction.robotsBlocked) {
          heartbeat.checkpoint('l1_profile');
          let objectiveProfile = null;
          if (deps.gateway) {
            try {
              const obj = await extractObjectiveCompanyProfile({
                gateway: deps.gateway,
                runtimeTelemetry: deps.runtimeTelemetry,
                workspaceId: input.workspaceId,
                runId,
                companyId: input.companyId,
                domain: company.domain,
                knownName: company.name,
                knownCountry: company.country,
                knownIndustry: company.industry,
                extraction,
                authorizeExternalAction,
              });
              objectiveProfile = obj.profile;
            } catch (objErr) {
              if (isExecutionControlError(objErr)) throw objErr;
            }
          }

          heartbeat.checkpoint('l1_persist');
          const observedAtIso =
            extraction.overviewPage?.fetchedAt ?? new Date(nowFn()).toISOString();
          revision = await deps.prisma.withWorkspace(input.workspaceId, async (tx) => {
            if (!await companyMayUseExternalProcessing(tx, input.workspaceId, input.companyId)) {
              return { rejudgeQueued: false, rejudgeReason: 'suppressed' };
            }
            const readCompany = () => tx.canonicalCompany.findFirst({
              where: { workspaceId: input.workspaceId, id: input.companyId, status: { not: 'SUPPRESSED' } },
              select: { id: true, name: true, domain: true, country: true, industry: true, attributes: true },
            });
            const before = await readCompany();
            if (!before || before.domain !== company.domain) return { rejudgeQueued: false, rejudgeReason: 'identity_changed' };
            const stream = isPlainRecord(before.attributes) ? before.attributes.streaming_extraction : null;
            if (isPlainRecord(stream) && typeof stream.profileObservedAt === 'string' &&
                Date.parse(stream.profileObservedAt) > Date.parse(observedAtIso)) {
              return { rejudgeQueued: false, rejudgeReason: 'older_observation' };
            }
            const fresh = objectiveProfile
              ? freshDeliveryProfile(objectiveProfile, extraction.homepageUrl, observedAtIso)
              : undefined;
            await persistStreamingExtractionFacts(
              tx,
              input.workspaceId,
              input.companyId,
              extraction,
              undefined,
              { fresh, objectiveProfile } as Parameters<typeof persistStreamingExtractionFacts>[5],
            );
            if (!input.icpId) return { rejudgeQueued: false, rejudgeReason: 'no_icp' };
            const after = await readCompany();
            if (!after) return { rejudgeQueued: false, rejudgeReason: 'suppressed' };
            return enqueueRecoveryRejudge(tx, { ...input, icpId: input.icpId }, before, after, input.commandId);
          });
          if (revision.rejudgeReason === 'suppressed') return { outcome: 'suppressed', pagesFetched, ...revision };
          if (revision.rejudgeReason === 'identity_changed') return { outcome: 'skipped_not_found', pagesFetched, ...revision };
        }

        if (deps.providers) {
          // M6 主控裁定：沿用「L2 只对 match 公司跑」现行规则，仅本空间已有匹配线索的公司补联系人；其余只补 L1 画像，等下一次判定。
          const matchingLeads = await deps.prisma.withWorkspace(
            input.workspaceId,
            async (tx) =>
              tx.lead.findMany({
                where: {
                  workspaceId: input.workspaceId,
                  canonicalCompanyId: input.companyId,
                  ...(input.icpId ? { icpId: input.icpId } : {}),
                  AND: representativeLeadWhere(),
                  status: { notIn: ['REJECTED', 'SUPPRESSED'] },
                  queue: { not: 'suppressed' },
                  OR: [
                    { fitVerdict: 'match' },
                    { status: { in: ['QUALIFIED', 'CONTACTED', 'CONVERTED'] } },
                  ],
                },
                take: 2, select: { id: true },
              }),
          );
          if (!matchingLeads.length) {
            contactsSkippedNoMatchingLead = true;
          } else {
          heartbeat.checkpoint('contact_discovery');
          const configuredBasis = resolveStreamingContactDiscoveryLawfulBasis(
            process.env.STREAMING_CONTACT_LAWFUL_BASIS,
            dmConfig,
          );
          if (configuredBasis) {
            const lawfulBasis = stampLawfulBasis(
              configuredBasis,
              `website-blocked-retry:${input.commandId}`,
              new Date(nowFn()).toISOString(),
            );
            const budgetStore = deps.budgetStore ?? createWorkspaceBudgetStore();
            const binding = {
              authorityId: randomUUID(),
              scopeKey: input.workspaceId,
              accountKey: runId,
            };
            await budgetStore.open({
              authorityId: binding.authorityId,
              scopeKey: binding.scopeKey,
              accountKey: binding.accountKey,
            });
            try {
              const beforeIds = await deps.prisma.withWorkspace(
                input.workspaceId,
                async (tx) => {
                  const rows = await tx.canonicalContact.findMany({
                    where: { workspaceId: input.workspaceId, companyId: input.companyId },
                    select: { id: true },
                  });
                  return new Set(rows.map((r) => r.id));
                },
              );
              const contactRes = await discoverContactsCore(
                {
                  prisma: deps.prisma,
                  providers: deps.providers,
                  budgetStore,
                },
                {
                  workspaceId: input.workspaceId,
                  companyId: input.companyId,
                  ...(matchingLeads.length === 1 ? { icpId: input.icpId, leadId: matchingLeads[0]!.id } : {}),
                  lawfulBasis,
                  binding,
                  runPersonModelBudget: createRunPersonContactModelBudget(),
                  ...(ensured.prefetchedHomepage
                    ? { prefetchedHomepage: ensured.prefetchedHomepage }
                    : {}),
                  audit: {
                    actorId: 'website-blocked-retry',
                    actorKind: 'system',
                    purpose: 'contact_discovery',
                    correlationId: runId,
                  },
                },
              );
              contactsCreated = contactRes.contacts.filter((c) => !beforeIds.has(c.id)).length;
            } catch (contactErr) {
              if (isExecutionControlError(contactErr)) throw contactErr;
            } finally {
              await budgetStore
                .close({
                  workspaceId: input.workspaceId,
                  accountKey: runId,
                  force: true,
                })
                .catch(() => undefined);
            }
          }
          }
        }
      } catch (enrichErr) {
        if (isExecutionControlError(enrichErr)) throw enrichErr;
        if (revision.rejudgeReason === 'no_usable_content') {
          revision = { rejudgeQueued: false, rejudgeReason: 'enrichment_failed' };
        }
      }

      return {
        outcome: 'recovered',
        status: 'LIVE',
        consecutiveFailures: 0,
        source: ensured.source,
        pagesFetched,
        leadsRefreshed: 0,
        ...revision,
        contactsCreated,
        ...(contactsSkippedNoMatchingLead ? { contactsSkippedNoMatchingLead: true } : {}),
      };
      } finally {
        heartbeat.stop();
      }
    },
  };
}

export type WebsiteBlockedRetryActivities = ReturnType<
  typeof createWebsiteBlockedRetryActivities
>;
