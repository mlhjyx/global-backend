import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  TemporalFailure,
  TimeoutFailure,
  isCancellation,
  patched,
  proxyActivities,
} from '@temporalio/workflow';
import type { UnderstandingActivities } from './understanding.activities';
import { isOfferingSubpage } from '../adapters/site-links';
import {
  describeUnderstandingFailure,
  type UnderstandingStage,
} from './understanding.run-failure';
import { isCustomerCommand, type CustomerCommand } from './customer-command';
import { extractWebsitePages } from './understanding-page-extraction';

// Crawling can be slow (headless browser per page) — generous timeout, few retries.
// B5：抓取（含首页：robots 10s + HTTP 15s + 渲染 75s + 429 重试 ≈ 176s）与并发多页
// 都要 5 分钟覆盖；crawlActs 下的每个活动都必须上报心跳（否则 heartbeatTimeout 会把
// 无心跳活动的预算压到 2 分钟，反而更容易超时重试）。
const crawlActs = proxyActivities<UnderstandingActivities>({
  startToCloseTimeout: '5 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { maximumAttempts: 3 },
});

// Model extraction: one page per call; reasoning models can take a while.
// 429 bursts from the model gateway last tens of seconds (2026-11-01: an
// understanding run burned its 3 quick attempts in ~3s). Back off long enough
// that a burst can clear: 5s → 10s → 20s → 40s, ~75s of cover.
//
// B5（PERF-02）：活动时限必须覆盖网关的**最坏**线上路径，否则活动先超时、HTTP 请求还在跑，
// Temporal 重试会再发一次付费调用。一次结构化回答可能串两条 provider 调用（初答 + 一次
// schema 修复），每条上限 MAX_MODEL_GATEWAY_REQUEST_TIMEOUT_MS = 300s——与
// discovery-run-lease.ts 的 2×300s 口径一致，取 15 分钟（≥600s + 余量）。
// 心跳让死掉的 worker 在 2 分钟内被发现；modelActs 下的**每个**活动都必须上报心跳。
const modelActs = proxyActivities<UnderstandingActivities>({
  startToCloseTimeout: '15 minutes',
  heartbeatTimeout: '2 minutes',
  retry: {
    maximumAttempts: 5,
    initialInterval: '5 seconds',
    backoffCoefficient: 2,
    maximumInterval: '60 seconds',
  },
});

// The model runtime owns provider fallback. A saturated queue or a slow fallback
// must not turn an interactive extraction into another round of Temporal retries.
const guidedModelActs = proxyActivities<UnderstandingActivities>({
  scheduleToCloseTimeout: '52 seconds',
  startToCloseTimeout: '35 seconds',
  retry: { maximumAttempts: 1 },
});

const interactiveActs = proxyActivities<UnderstandingActivities>({
  scheduleToCloseTimeout: '48 seconds',
  startToCloseTimeout: '46 seconds',
  heartbeatTimeout: '8 seconds',
  retry: { maximumAttempts: 1 },
});

// DB writes are fast and idempotent enough for quick retries.
const dbActs = proxyActivities<UnderstandingActivities>({
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 3 },
});

export interface UnderstandingWorkflowInput extends CustomerCommand {
  workspaceId: string;
  companyId: string;
  website: string;
}

/** A stage failure returns the profile to DRAFT with the failure recorded before the workflow fails. */
export const UNDERSTANDING_FAILURE_RECORD_PATCH = 'understanding-failure-record-v1';
const GUIDED_WEBSITE_EXTRACTION_PATCH = 'understanding-guided-catalogs-parallel-profile-v1';
const INTERACTIVE_EXTRACTION_DEADLINE_PATCH = 'understanding-interactive-extraction-deadline-v1';
const PARTIAL_WEBSITE_PAGE_EXTRACTION_PATCH = 'understanding-partial-page-extraction-v1';
export const MERGE_CLAIMS_INTO_OFFERINGS_PATCH = 'understanding-merge-claims-offerings-v1';
// Leave time for result/failure writes and the next preview poll.
const INTERACTIVE_EXTRACTION_MS = 48_000;
const HOME_DRAFT_PATCH = 's2-home-checkpoint-v1';
const checkpointActs = proxyActivities<UnderstandingActivities>({
  scheduleToCloseTimeout: '6 seconds',
  startToCloseTimeout: '3 seconds',
  retry: { maximumAttempts: 2, initialInterval: '500 milliseconds' },
});

/** An activity stopped by its own timeout or by the interactive deadline. */
function isInteractiveTimeout(error: unknown): boolean {
  return error instanceof ActivityFailure && (
    error.cause instanceof TimeoutFailure ||
    (error.cause instanceof ApplicationFailure &&
      (error.cause.type === 'TimeoutError' || error.cause.type === 'UNDERSTANDING_TIMEOUT')));
}

function invalidCustomerCommand(): never {
  throw ApplicationFailure.nonRetryable(
    'CUSTOMER_COMMAND_BINDING_INVALID',
    'CUSTOMER_COMMAND_BINDING_INVALID',
  );
}

/**
 * Durable orchestration of 企业理解 (PRD 5.2). Business state (CompanyProfile
 * status, Claims, Offerings) lives in PostgreSQL — the workflow only sequences
 * steps, survives failures, and retries activities.
 *
 * Flow: homepage → pick key subpages (deterministic) → crawl them → per-page
 * claim + offering extraction (evidence keeps the real page URL) → persist →
 * deterministic public-contact extraction → REVIEW. The crawls carry the
 * company id: the activities name the seller profile as the G3 artifact subject.
 */
export async function understandingWorkflow(input: UnderstandingWorkflowInput): Promise<void> {
  const { workspaceId, companyId, website } = input;
  if (!isCustomerCommand(input)) invalidCustomerCommand();
  const command: CustomerCommand = {
    executionContractVersion: input.executionContractVersion,
    commandId: input.commandId,
  };
  const startedAt = Date.now();
  const evidenceMode = await dbActs.setStatus({ companyId, workspaceId, ...command, status: 'ENRICHING' });
  const evidenceVersion = evidenceMode === 1 && patched(HOME_DRAFT_PATCH) ? 1 as const : undefined;
  const evidence = evidenceVersion ? { evidenceVersion } : {};

  let stage: UnderstandingStage = 'crawlWebsite';
  let partial: boolean | undefined;
  try {
    if (patched(PARTIAL_WEBSITE_PAGE_EXTRACTION_PATCH)) {
      const authority = { workspaceId, companyId, website, ...command, ...evidence };
      const result = await extractWebsitePages({
        website: authority,
        deadlineAt: startedAt + INTERACTIVE_EXTRACTION_MS,
        activities: interactiveActs,
        selectSubpages: interactiveActs.selectWebsiteSubpages,
        setStage: (current) => { stage = current; },
        ...(evidenceVersion ? { saveHomepage: page => checkpointActs.persistWebsiteHomeDraft({ ...authority, page }) } : {}),
      });
      partial = result.partial;
      stage = 'persistClaims';
      if (result.progress) await dbActs.persistWebsiteProgress({ ...authority, pages: result.progress });
      await dbActs.persistClaims({ ...authority, pages: result.claims });
      stage = 'persistOfferings';
      const mergeClaimsIntoOfferings = patched(MERGE_CLAIMS_INTO_OFFERINGS_PATCH);
      await dbActs.persistOfferings({
        ...authority,
        pages: result.offerings,
        guided: true,
        ...(mergeClaimsIntoOfferings
          ? {
              claimPages: result.claims.map(({ url, claims }) => ({ url, claims })),
              pageTexts: result.pages.map((page) => ({ url: page.url, text: page.modelText ?? page.text })),
            }
          : {}),
      });
      stage = 'persistPublicContacts';
      await dbActs.persistPublicContacts({ ...authority, pages: result.pages });
      if (result.profile) {
        stage = 'extractProfile';
        await dbActs.persistWebsiteProfile({ ...authority, ...result.profile });
      }
    } else if (patched(GUIDED_WEBSITE_EXTRACTION_PATCH)) {
      const authority = { workspaceId, companyId, ...command };
      const workflowScope = CancellationScope.current();
      const interactive = patched(INTERACTIVE_EXTRACTION_DEADLINE_PATCH);
      const deadlineAt = startedAt + INTERACTIVE_EXTRACTION_MS;
      const remaining = deadlineAt - Date.now();
      if (interactive && remaining <= 0) {
        throw ApplicationFailure.nonRetryable('UNDERSTANDING_TIMEOUT', 'UNDERSTANDING_TIMEOUT');
      }
      const timeout = interactive ? remaining : '58 seconds';
      const extractions = interactive ? interactiveActs : guidedModelActs;
      const crawls = interactive ? interactiveActs : crawlActs;
      const timing = interactive ? { deadlineAt } : {};
      const { pages, claimPages, offeringPages, profile } = await CancellationScope.withTimeout(timeout, async () => {
        const home = await crawls.crawlWebsite({ workspaceId, companyId, website, ...command, ...timing });
        const extractionScope = CancellationScope.current();
        const extractClaims = async (page: typeof home) => ({
          url: page.url,
          ...(page.durableReceipt ? { crawlDurableReceipt: page.durableReceipt } : {}),
          ...await extractions.extractClaims({ ...authority, ...timing, text: page.text, sourceUrl: page.url }),
        });
        const extractOfferings = async (page: typeof home) => ({
          url: page.url,
          ...(page.durableReceipt ? { crawlDurableReceipt: page.durableReceipt } : {}),
          ...await extractions.extractOfferings({ ...authority, ...timing, text: page.text, sourceUrl: page.url, guided: true }),
        });
        const homeClaims = interactive ? extractClaims(home) : undefined;
        const homeOfferings = interactive ? extractOfferings(home) : undefined;
        // The aggregate below still propagates early extraction errors.
        void homeClaims?.catch(() => undefined);
        void homeOfferings?.catch(() => undefined);

        try {
          stage = 'selectSubpages';
          const subpages = await dbActs.selectWebsiteSubpages({
            ...authority, markdown: home.text, website,
          });
          stage = 'crawlPages';
          const { pages: subPages } = await crawls.crawlPages({
            ...authority, ...timing, website, subpages, guided: true,
          });
          const pages = [home, ...subPages];
          const offeringCandidates = subPages.filter((page) => page.productRole);
          // Keep the initial catalog and its deeper follow-up within one bounded extraction wave.
          const offeringSubpages = offeringCandidates.length > 2
            ? [offeringCandidates[0], offeringCandidates[offeringCandidates.length - 1]]
            : offeringCandidates;

          stage = 'extract';
          const [claimPages, offeringPages, profile] = await Promise.all([
            Promise.all([homeClaims ?? extractClaims(home), ...subPages.map(extractClaims)]),
            Promise.all([homeOfferings ?? extractOfferings(home), ...offeringSubpages.map(extractOfferings)]),
            extractions.extractWebsiteProfile({
              ...authority,
              ...timing,
              website,
              text: [home.text, ...offeringSubpages.slice(0, 2).map((page) => page.text.slice(0, 4_000))].join('\n\n'),
            }).then(
              (value) => ({ ok: true as const, value }),
              (error: unknown) => {
                // Interactive: a timed-out profile ends the whole extraction now,
                // before any partial result is persisted.
                if (interactive && (isCancellation(error) || isInteractiveTimeout(error))) throw error;
                return { ok: false as const, error };
              },
            ),
          ]);
          if (!profile.ok && isCancellation(profile.error)) throw profile.error;
          return { pages, claimPages, offeringPages, profile };
        } catch (error) {
          if (interactive) extractionScope.cancel();
          throw error;
        }
      }).catch((error: unknown) => {
        const activityTimedOut = interactive && isInteractiveTimeout(error);
        if ((isCancellation(error) || activityTimedOut) && !workflowScope.consideredCancelled) {
          throw ApplicationFailure.nonRetryable('UNDERSTANDING_TIMEOUT', 'UNDERSTANDING_TIMEOUT');
        }
        throw error;
      });
      stage = 'persistClaims';
      await dbActs.persistClaims({ ...authority, website, pages: claimPages });
      stage = 'persistOfferings';
      await dbActs.persistOfferings({ ...authority, website, pages: offeringPages, guided: true });
      stage = 'persistPublicContacts';
      await dbActs.persistPublicContacts({ ...authority, website, pages });
      stage = 'extractProfile';
      if (!profile.ok) throw profile.error;
      await dbActs.persistWebsiteProfile({ ...authority, website, ...profile.value });
    } else {
      const home = await crawlActs.crawlWebsite({ workspaceId, companyId, website, ...command });
      stage = 'selectSubpages';
      const subUrls = await dbActs.selectSubpages({
        markdown: home.text,
        website,
        workspaceId,
        companyId,
        ...command,
      });
      stage = 'crawlPages';
      const { pages: subPages } = await crawlActs.crawlPages({ workspaceId, companyId, urls: subUrls, ...command });
      const pages = [home, ...subPages];
      const useWebsiteSources = patched('understanding-offering-source-pages-v1');
      const offeringSourcePages = useWebsiteSources
        ? [home, ...subPages.filter((page) => isOfferingSubpage(page.url))]
        : pages;

      // Per-page extraction so every Evidence row points at the page it came from.
      // Claims and offerings extract concurrently across pages.
      stage = 'extract';
      const [claimPages, offeringPages] = await Promise.all([
        Promise.all(
          pages.map(async (p) => ({
            url: p.url,
            ...(p.durableReceipt ? { crawlDurableReceipt: p.durableReceipt } : {}),
            ...await modelActs.extractClaims({ workspaceId, companyId, text: p.text, ...command }),
          })),
        ),
        Promise.all(
          offeringSourcePages.map(async (p) => ({
            url: p.url,
            ...(p.durableReceipt ? { crawlDurableReceipt: p.durableReceipt } : {}),
            ...await modelActs.extractOfferings({ workspaceId, companyId, text: p.text, sourceUrl: p.url, ...command }),
          })),
        ),
      ]);

      stage = 'persistClaims';
      await dbActs.persistClaims({ workspaceId, companyId, website, pages: claimPages, ...command });
      stage = 'persistOfferings';
      await dbActs.persistOfferings({ workspaceId, companyId, website, pages: offeringPages, ...command });
      stage = 'persistPublicContacts';
      await dbActs.persistPublicContacts({ workspaceId, companyId, website, pages, ...command });
      stage = 'extractProfile';
      const profileText = useWebsiteSources && offeringSourcePages.length > 1
        ? [home.text, ...offeringSourcePages.slice(1, 3).map((page) => page.text.slice(0, 4_000))].join('\n\n')
        : home.text;
      await modelActs.extractAndPersistProfile({ workspaceId, companyId, website, text: profileText, ...command });
    }
  } catch (error) {
    // 阶段失败（重试用尽、控制错误、超时或取消）不能让画像永远停在 ENRICHING：先把「阶段:错误类型」
    // 回写到 company_profile（状态回 DRAFT）再抛原错误，工作流照旧失败、控制错误照旧可见。只处理
    // Temporal 上报的失败：工作流代码自身的缺陷让工作流任务失败并重试，修好的版本还能接着跑。
    // 收尾（REVIEW）本身失败不在这里补写，免得把已落库的结果说成没有。授权前的旧历史跳过；patch
    // 守卫让旧历史重放时命令序列不变。补写放在不可取消的作用域里；补写失败时以阶段错误为准。
    if (
      error instanceof TemporalFailure &&
      patched(UNDERSTANDING_FAILURE_RECORD_PATCH)
    ) {
      try {
        await CancellationScope.nonCancellable(() =>
          dbActs.recordUnderstandingFailure({
            workspaceId,
            companyId,
            ...command,
            failure: describeUnderstandingFailure(stage, error),
            ...evidence,
            ...(evidenceVersion ? { website } : {}),
          }),
        );
      } catch {
        /* 阶段错误才是要报告的结果，回写失败不能顶替它 */
      }
    }
    throw error;
  }

  // 5.2.7：理解完成 ≠ 可用。落 REVIEW，等待人工审批（Claim 审批达阈值或显式 confirm）→ ACTIVE。
  await dbActs.setStatus({
    companyId, workspaceId, ...command, ...evidence, status: 'REVIEW',
    ...(partial === undefined ? {} : { partial }),
  });
}
