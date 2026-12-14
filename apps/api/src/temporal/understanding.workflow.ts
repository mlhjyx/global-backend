import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  TemporalFailure,
  TimeoutFailure,
  isCancellation,
  patched,
  proxyActivities,
  sleep,
} from '@temporalio/workflow';
import type {
  CrawledPage,
  DeepExtractionPageInput,
  DeferredHomepage,
  UnderstandingActivities,
} from './understanding.activities';
import {
  hasSellerCatalogProductLinks,
  isOfferingSubpage,
  sellerWebsiteUrlKey,
  shouldExtractOfferingsForWebsitePage,
  type SellerWebsiteLink,
} from '../adapters/site-links';
import type { DeepReplacementProfile } from '../company/website-claim-persistence';
import {
  describeUnderstandingFailure,
  type UnderstandingStage,
} from './understanding.run-failure';
import { isCustomerCommand, type CustomerCommand } from './customer-command';
import { MAX_DEFERRED_HOMEPAGE_DELAY_MS } from '../execution-limits/seller-homepage-delay';
import { backfillWebsitePages, extractWebsitePages, type WebsiteBackfill } from './understanding-page-extraction';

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

// New full runs only. A missing first delivery must not consume the whole
// preview window. Keep long operations on their original absolute deadlines.
const DEFERRED_HOMEPAGE_PATCH = 'understanding-deferred-homepage-v1';
const FAST_DISPATCH_PATCH = 'understanding-fast-dispatch-v1';
const quickReadActs = proxyActivities<UnderstandingActivities>({
  startToCloseTimeout: '3 seconds',
  scheduleToCloseTimeout: '10 seconds',
  retry: { maximumAttempts: 3, initialInterval: '200 milliseconds', backoffCoefficient: 1 },
});
// A short attempt detects a lost dispatch. A separate retry window lets
// a contended company lock clear; the transaction receipt serializes replays.
const quickWriteActs = proxyActivities<UnderstandingActivities>({
  startToCloseTimeout: '3 seconds',
  scheduleToCloseTimeout: '30 seconds',
  retry: { maximumAttempts: 9, initialInterval: '200 milliseconds', backoffCoefficient: 1 },
});
const batchWriteActs = proxyActivities<UnderstandingActivities>({
  startToCloseTimeout: '1 minute',
  heartbeatTimeout: '5 seconds',
  retry: { maximumAttempts: 3, initialInterval: '200 milliseconds', backoffCoefficient: 1 },
});
const fastIoActs = proxyActivities<UnderstandingActivities>({
  scheduleToCloseTimeout: '48 seconds',
  startToCloseTimeout: '46 seconds',
  heartbeatTimeout: '5 seconds',
  retry: { maximumAttempts: 1 },
});

// Don't retry an ordinary model/provider failure or a task that already
// reported entry. A new delivery is useful only before the original cutoff.
function recoverDispatch<A extends { deadlineAt?: number }, R>(run: (args: A) => Promise<R>) {
  return async (args: A): Promise<R> => {
    try {
      return await run(args);
    } catch (error) {
      if (!(error instanceof ActivityFailure) || !error.activityId) throw error;
      const cause = error.cause;
      if (!(cause instanceof TimeoutFailure) || cause.timeoutType !== 'HEARTBEAT' ||
          cause.lastHeartbeatDetails != null || CancellationScope.current().consideredCancelled ||
          args.deadlineAt === undefined || args.deadlineAt - Date.now() < 2_000) throw error;
      // Preserve the original identity where the gateway reserves a budget.
      // Tenant calls bypass that reservation and can still race the first call.
      return run({ ...args, recoveryOfActivityId: error.activityId });
    }
  };
}

const recoverableIo = {
  crawlWebsite: recoverDispatch(fastIoActs.crawlWebsite),
  crawlWebsitePage: recoverDispatch(fastIoActs.crawlWebsitePage),
  renderInteractiveWebsiteCatalog: recoverDispatch(fastIoActs.renderInteractiveWebsiteCatalog),
  extractClaims: recoverDispatch(fastIoActs.extractClaims),
  extractOfferings: recoverDispatch(fastIoActs.extractOfferings),
  extractWebsiteProfile: recoverDispatch(fastIoActs.extractWebsiteProfile),
};

// DB writes are fast and idempotent enough for quick retries.
const dbActs = proxyActivities<UnderstandingActivities>({
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 3 },
});

// 两段式后台深度抽取：单个批处理活动仅占租户 1 个并发槽，站内并发上限 4，每 10 秒心跳。
// 活动内部在 185s 软截止不再派发新页、205s 回收已完成页，startToClose 220s 与软截止对齐，
// scheduleToClose 240s 与工作流总预算对齐；最多 2 次尝试防 Worker 重启/早期瞬时失败。
const deepModelActs = proxyActivities<UnderstandingActivities>({
  startToCloseTimeout: '220 seconds',
  scheduleToCloseTimeout: '240 seconds',
  heartbeatTimeout: '30 seconds',
  retry: {
    maximumAttempts: 2,
    initialInterval: '5 seconds',
    backoffCoefficient: 2,
  },
});

// 仅重试深度阶段（stage='deep'）装载历史页面专用预算：<= 60s（加上 240s 深度抽取 + 180s 落库 = 480s < 540s 看门狗）。
const deepRetryCrawlActs = proxyActivities<UnderstandingActivities>({
  startToCloseTimeout: '60 seconds',
  scheduleToCloseTimeout: '75 seconds',
  heartbeatTimeout: '30 seconds',
  retry: {
    maximumAttempts: 2,
    initialInterval: '2 seconds',
  },
});

export interface UnderstandingWorkflowInput extends CustomerCommand {
  workspaceId: string;
  companyId: string;
  website: string;
  /** full（缺省）走全流程；deep 仅重试失败/超时的后台深度阶段，不改档案状态。 */
  stage?: 'full' | 'deep';
}

/** A stage failure returns the profile to DRAFT with the failure recorded before the workflow fails. */
export const UNDERSTANDING_FAILURE_RECORD_PATCH = 'understanding-failure-record-v1';
const GUIDED_WEBSITE_EXTRACTION_PATCH = 'understanding-guided-catalogs-parallel-profile-v1';
const INTERACTIVE_EXTRACTION_DEADLINE_PATCH = 'understanding-interactive-extraction-deadline-v1';
const PARTIAL_WEBSITE_PAGE_EXTRACTION_PATCH = 'understanding-partial-page-extraction-v1';
export const MERGE_CLAIMS_INTO_OFFERINGS_PATCH = 'understanding-merge-claims-offerings-v1';
export const TWO_STAGE_SOL_UNDERSTANDING_PATCH = 'understanding-two-stage-sol-v1';
// Leave time for result/failure writes and the next preview poll.
const INTERACTIVE_EXTRACTION_MS = 48_000;
// Target for reserving delayed subpages, not a cancellation of work already in flight.
const FAST_SUBPAGE_CRAWL_MS = 30_000;
const BOUNDED_CRAWL_PATCH = 'understanding-bounded-crawl-v1';
const DEEP_EXTRACTION_MS = 240_000;
const DEEP_RETRY_LOAD_MS = 60_000;
const DEEP_PAGE_TEXT_MAX_CHARS = 12_000;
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
 * 纯函数裁剪后台深度阶段入参文本（保留前 75% + 后 25%，与 websiteModelText 12,000 字符口径一致），
 * 不依赖 Node 内置模块，确保 Temporal Workflow 沙箱确定性重放。
 */
function trimWorkflowDeepPageText(text: string, maxChars = DEEP_PAGE_TEXT_MAX_CHARS): string {
  if (text.length <= maxChars) return text;
  const marker = `\n...[truncated ${text.length - maxChars} chars]...\n`;
  const budget = Math.max(256, maxChars - marker.length);
  const headChars = Math.floor(budget * 0.75);
  const tailChars = budget - headChars;
  return `${text.slice(0, headChars)}${marker}${text.slice(text.length - tailChars)}`;
}

/**
 * 区分「工作流自身预算到点」与「外层工作流被取消」：
 * 若仅本预算计时器触发（外层作用域未被取消），抛不可重试 TimeoutError（记为 failed，允许 stage='deep' 重试）；
 * 仅当外层工作流本身被取消（如换站或新重试抢占）时才原样抛出 CancelledFailure（记为 cancelled）。
 */
async function runWithWorkflowBudget<T>(budgetMs: number, fn: () => Promise<T>): Promise<T> {
  const outerScope = CancellationScope.current();
  const workScope = new CancellationScope();
  const timerScope = new CancellationScope();
  let budgetExpired = false;
  void timerScope.run(() => sleep(budgetMs)).then(
    () => {
      budgetExpired = true;
      workScope.cancel();
    },
    () => {
      /* 任务提前结束或外层取消时正常清理计时器 */
    },
  );
  try {
    return await workScope.run(fn);
  } catch (error) {
    if (budgetExpired && !outerScope.consideredCancelled) {
      throw ApplicationFailure.nonRetryable('UNDERSTANDING_DEEP_BUDGET_TIMEOUT', 'TimeoutError');
    }
    throw error;
  } finally {
    if (!timerScope.consideredCancelled) {
      timerScope.cancel();
    }
  }
}

// Every delayed wire is a separate activity. The workflow owns all waits,
// including shared-domain contention and a fresh robots read on another worker.
async function loadDelayedSite(
  authority: Parameters<typeof backfillWebsitePages>[0],
  deferred: DeferredHomepage,
) {
  // Includes a new robots read and a second full interval after a worker restart.
  const stopAt = Date.now() + 185_000;
  let deadlineAt = stopAt;
  let nextAt = deferred.readyAt;
  const request = async (initial?: SellerWebsiteLink, render = false): Promise<CrawledPage> => {
    let link = initial;
    const visited = new Set([link?.url ?? deferred.url]);
    while (nextAt < deadlineAt) {
      const wait = nextAt - Date.now();
      if (wait > 0) await sleep(wait);
      if (Date.now() >= deadlineAt) break;
      const result = await recoverDispatch(fastIoActs.crawlDeferredHomepage)({
        ...authority, deferred, link, render, ...(initial ? { subpage: true as const } : {}),
        deadlineAt: Math.min(deadlineAt, Date.now() + INTERACTIVE_EXTRACTION_MS),
      });
      nextAt = Date.now() + (result.waitMs ?? deferred.delayMs);
      if (result.waitMs) continue;
      if (result.redirect) {
        if (visited.has(result.redirect) || visited.size >= 6) {
          throw ApplicationFailure.nonRetryable('REDIRECT_LOOP', 'REDIRECT_LOOP');
        }
        visited.add(result.redirect);
        link = { ...link, url: result.redirect };
        continue;
      }
      if (result.needsRender) {
        render = true;
        continue;
      }
      return result;
    }
    throw ApplicationFailure.nonRetryable('DEFERRED_CRAWL_TIMEOUT', 'DEFERRED_CRAWL_TIMEOUT');
  };
  const home = await request();
  const links = await quickReadActs.selectWebsiteSubpages({ ...authority, markdown: home.text });
  const plan: WebsiteBackfill = {
    links, delayMs: deferred.delayMs, scheduled: [home.url, ...links.map(link => link.url)],
    followed: [], hasDetail: links.some(link => link.productRole === 'detail'),
  };
  deadlineAt = Math.min(stopAt, Date.now() + 90_000);
  const loaded = await backfillWebsitePages(authority, plan, {
    crawlWebsitePage: async ({ link }) => nextAt < deadlineAt ? request(link) : null,
    renderInteractiveWebsiteCatalog: async ({ page }) => {
      if (nextAt >= deadlineAt) return { page: null, incomplete: true };
      const rendered = await request({ url: page.url, productRole: page.productRole }, true);
      return { page: hasSellerCatalogProductLinks(rendered) ? rendered : null, incomplete: false };
    },
  }, deadlineAt);
  return { pages: [home, ...loaded.pages], missed: loaded.missed };
}

async function runDeepUnderstandingStage(input: {
  authority: {
    workspaceId: string;
    companyId: string;
    website: string;
    executionContractVersion: CustomerCommand['executionContractVersion'];
    commandId: CustomerCommand['commandId'];
    evidenceVersion?: 1;
  };
  pages: DeepExtractionPageInput[];
  needProfile: boolean;
  fastProfileSnapshot?: DeepReplacementProfile | null;
  mergeClaimsIntoOfferings: boolean;
  fastCommandId?: string;
  backfill?: WebsiteBackfill;
  deferredHomepage?: DeferredHomepage;
}): Promise<void> {
  let deepStage: UnderstandingStage = 'extract';
  const outerScope = CancellationScope.current();
  try {
    let homepageReceipt: Parameters<UnderstandingActivities['persistDeepUnderstanding']>[0]['homepageReceipt'];
    let missed = 0;
    if (input.deferredHomepage && patched('understanding-delayed-site-v2')) {
      deepStage = 'crawlWebsite';
      const deferred = input.deferredHomepage;
      if (deferred.evidenceVersion) input.authority = { ...input.authority, evidenceVersion: deferred.evidenceVersion };
      const loaded = await loadDelayedSite(input.authority, deferred);
      missed = loaded.missed;
      for (const [index, page] of loaded.pages.entries()) {
        const text = trimWorkflowDeepPageText(page.modelText ?? page.text);
        if (!text.trim()) continue;
        input.pages.push({
          url: page.url,
          text,
          isHomepage: index === 0,
          forOfferings:
            index === 0 ||
            shouldExtractOfferingsForWebsitePage({
              url: page.url,
              homepage: input.authority.website,
              productRole: page.productRole,
            }),
        });
      }
      const home = loaded.pages[0];
      if (home.durableReceipt) homepageReceipt = { url: home.url, receipt: home.durableReceipt };
      deepStage = 'persistPublicContacts';
      await batchWriteActs.persistPublicContacts({ ...input.authority, pages: loaded.pages, deferred: true });
      deepStage = 'extract';
    } else if (input.deferredHomepage) {
      deepStage = 'crawlWebsite';
      const deferred = input.deferredHomepage;
      const wait = deferred.readyAt - Date.now();
      if (wait > MAX_DEFERRED_HOMEPAGE_DELAY_MS) {
        throw ApplicationFailure.nonRetryable('ROBOTS_CRAWL_DELAY_EXCEEDED', 'ROBOTS_CRAWL_DELAY_EXCEEDED');
      }
      if (wait > 0) await sleep(wait);
      const page = await recoverDispatch(fastIoActs.crawlDeferredHomepage)({
        ...input.authority, deferred, deadlineAt: Date.now() + INTERACTIVE_EXTRACTION_MS,
      });
      input.pages.push({ url: page.url, text: page.text, isHomepage: true, forOfferings: true });
      if (page.durableReceipt) homepageReceipt = { url: page.url, receipt: page.durableReceipt };
      deepStage = 'extract';
    }
    const plan = input.backfill;
    if (plan) {
      deepStage = 'crawlPages';
      const deadlineAt = Date.now() + DEEP_RETRY_LOAD_MS;
      const loaded = await CancellationScope.withTimeout(DEEP_RETRY_LOAD_MS, () =>
        backfillWebsitePages(input.authority, plan, interactiveActs, deadlineAt));
      if (outerScope.consideredCancelled) await outerScope.cancelRequested;
      missed = loaded.missed;
      for (const page of loaded.pages) {
        const text = trimWorkflowDeepPageText(page.modelText ?? page.text);
        if (!text.trim()) continue;
        const key = sellerWebsiteUrlKey(page.url);
        const existing = input.pages.find(p => sellerWebsiteUrlKey(p.url) === key);
        if (!existing) {
          input.pages.push({
            url: page.url,
            text,
            forOfferings: shouldExtractOfferingsForWebsitePage({
              url: page.url,
              homepage: input.authority.website,
              productRole: page.productRole,
            }),
          });
        } else if (!existing.isHomepage) existing.text = text;
      }
      if (loaded.progress.length) {
        await checkpointActs.persistWebsiteProgress({
          ...input.authority, pages: loaded.progress, backfill: true,
        });
      }
      deepStage = 'extract';
    }
    const extraction = await runWithWorkflowBudget(DEEP_EXTRACTION_MS, () =>
      deepModelActs.runDeepWebsiteExtraction({
        ...input.authority,
        pages: input.pages,
        needProfile: input.needProfile,
        guided: true,
      }),
    );
    deepStage = 'persistClaims';
    await dbActs.persistDeepUnderstanding({
      ...input.authority,
      ...(homepageReceipt ? { homepageReceipt } : {}),
      claimPages: extraction.claimPages,
      offeringPages: extraction.offeringPages,
      pageTexts: input.pages.map((page) => ({ url: page.url, text: page.text })),
      processedClaimPageUrls: extraction.processedClaimPageUrls,
      processedOfferingPageUrls: extraction.processedOfferingPageUrls,
      ...(input.fastCommandId ? { fastCommandId: input.fastCommandId } : {}),
      mergeClaimsIntoOfferings: input.mergeClaimsIntoOfferings,
      guided: true,
      ...(extraction.profile ? { profile: extraction.profile } : {}),
      ...(input.fastProfileSnapshot ? { fastProfileSnapshot: input.fastProfileSnapshot } : {}),
      model: extraction.model,
      partialPages: missed ? extraction.partialPages + missed : extraction.partialPages,
    });
  } catch (deepError) {
    if (!(deepError instanceof TemporalFailure) && !isCancellation(deepError)) {
      throw deepError;
    }
    const workflowCancelled = outerScope.consideredCancelled && isCancellation(deepError);
    try {
      await CancellationScope.nonCancellable(() =>
        dbActs.recordDeepUnderstandingFailure({
          ...input.authority,
          failure: describeUnderstandingFailure(deepStage, deepError),
          cancelled: workflowCancelled,
        }),
      );
    } catch {
      /* 后台失败回写自身异常不得把首屏已可用档案打回 DRAFT */
    }
  }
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

  // 仅重试后台深度阶段（stage === 'deep'）：受两段式开关控制，不把档案打回 ENRICHING，
  // 装载页面（<=60s）+ 深度抽取（<=240s）+ 落库（<=180s）总计 <=480s < 540s 看门狗；
  // 失败只在 understanding_stage_run 记 deep=failed，原样保留首屏结果与 REVIEW/ACTIVE 状态。
  if (input.stage === 'deep') {
    patched(TWO_STAGE_SOL_UNDERSTANDING_PATCH);
    const mergeClaimsIntoOfferings = patched(MERGE_CLAIMS_INTO_OFFERINGS_PATCH);
    const deepAuthority = { workspaceId, companyId, website, ...command };
    const outerScope = CancellationScope.current();
    let loadStage: UnderstandingStage = 'crawlPages';
    try {
      const twoStageEnabled = await dbActs.isTwoStageUnderstandingEnabled();
      if (!twoStageEnabled) {
        await CancellationScope.nonCancellable(() =>
          dbActs.recordDeepUnderstandingFailure({
            ...deepAuthority,
            failure: {
              stage: 'extract',
              errorType: 'UNDERSTANDING_DEEP_RETRY_NOT_ENABLED',
              control: false,
            },
            cancelled: false,
          }),
        );
        return;
      }
      const loadDeadlineAt = Date.now() + DEEP_RETRY_LOAD_MS;
      const loaded = await runWithWorkflowBudget(DEEP_RETRY_LOAD_MS, () =>
        deepRetryCrawlActs.loadPagesForDeepRetry({
          ...deepAuthority,
          deadlineAt: loadDeadlineAt,
        }),
      );
      loadStage = 'extract';
      await runDeepUnderstandingStage({
        authority: deepAuthority,
        pages: loaded.pages,
        ...(loaded.deferredHomepage && patched(DEFERRED_HOMEPAGE_PATCH)
          ? { deferredHomepage: loaded.deferredHomepage } : {}),
        needProfile: loaded.needProfile,
        mergeClaimsIntoOfferings,
        ...(loaded.fastCommandId ? { fastCommandId: loaded.fastCommandId } : {}),
      });
    } catch (deepError) {
      if (!(deepError instanceof TemporalFailure) && !isCancellation(deepError)) {
        throw deepError;
      }
      const workflowCancelled = outerScope.consideredCancelled && isCancellation(deepError);
      try {
        await CancellationScope.nonCancellable(() =>
          dbActs.recordDeepUnderstandingFailure({
            ...deepAuthority,
            failure: describeUnderstandingFailure(loadStage, deepError),
            cancelled: workflowCancelled,
          }),
        );
      } catch {
        /* 后台失败保底 */
      }
    }
    return;
  }

  const startedAt = Date.now();
  const recover = patched(FAST_DISPATCH_PATCH);
  const shortWrites = recover ? quickWriteActs : dbActs;
  const writes = recover ? batchWriteActs : dbActs;
  const checkpoint = recover ? quickWriteActs : checkpointActs;
  const evidenceMode = await shortWrites.setStatus({ companyId, workspaceId, ...command, status: 'ENRICHING' });
  const evidenceVersion = evidenceMode === 1 && patched(HOME_DRAFT_PATCH) ? 1 as const : undefined;
  const evidence = evidenceVersion ? { evidenceVersion } : {};

  let stage: UnderstandingStage = 'crawlWebsite';
  let partial: boolean | undefined;
  let twoStageFastPending:
    | {
        authority: {
          workspaceId: string;
          companyId: string;
          website: string;
          executionContractVersion: CustomerCommand['executionContractVersion'];
          commandId: CustomerCommand['commandId'];
          evidenceVersion?: 1;
        };
        pages: DeepExtractionPageInput[];
        needProfile: boolean;
        fastProfileSnapshot?: DeepReplacementProfile | null;
        mergeClaimsIntoOfferings: boolean;
        partialPages: number;
        backfill?: WebsiteBackfill;
      }
    | undefined;
  try {
    if (patched(PARTIAL_WEBSITE_PAGE_EXTRACTION_PATCH)) {
      const authority = { workspaceId, companyId, website, ...command, ...evidence };
      const twoStageEnabled = patched(TWO_STAGE_SOL_UNDERSTANDING_PATCH)
        ? await (recover ? quickReadActs : dbActs).isTwoStageUnderstandingEnabled()
        : false;
      const result = await extractWebsitePages({
        website: authority,
        deadlineAt: startedAt + INTERACTIVE_EXTRACTION_MS,
        activities: recover ? recoverableIo : interactiveActs,
        selectSubpages: recover ? quickReadActs.selectWebsiteSubpages : interactiveActs.selectWebsiteSubpages,
        setStage: (current) => { stage = current; },
        ...(evidenceVersion ? { saveHomepage: page => checkpoint.persistWebsiteHomeDraft({ ...authority, page }) } : {}),
        ...(twoStageEnabled ? { twoStageFast: true } : {}),
        ...(twoStageEnabled && patched(BOUNDED_CRAWL_PATCH)
          ? { subpageTargetAt: startedAt + FAST_SUBPAGE_CRAWL_MS } : {}),
      });
      if ('deferredHomepage' in result) {
        if (!twoStageEnabled || !patched(DEFERRED_HOMEPAGE_PATCH)) {
          throw ApplicationFailure.nonRetryable('ROBOTS_DISALLOWED', 'ROBOTS_DISALLOWED');
        }
        // Publish REVIEW + deep running atomically before sleeping. No empty
        // fast claims, products, contacts or profile writes on this path.
        const { runDeepStage } = await shortWrites.completeFastUnderstandingStage({
          ...authority, deferredHomepage: true,
        });
        if (runDeepStage) {
          await runDeepUnderstandingStage({
            authority, pages: [], needProfile: true, deferredHomepage: result.deferredHomepage,
            mergeClaimsIntoOfferings: patched(MERGE_CLAIMS_INTO_OFFERINGS_PATCH),
          });
        }
        return;
      }
      partial = result.partial;
      stage = 'persistClaims';
      if (result.progress) await shortWrites.persistWebsiteProgress({ ...authority, pages: result.progress });
      else if (result.backfill?.links.length) {
        await checkpoint.persistWebsiteProgress({
          ...authority, backfill: true,
          pages: result.backfill.links.map(({ url }) => ({ url, status: 'UNFINISHED' as const })),
        });
      }
      await writes.persistClaims({
        ...authority,
        pages: result.claims,
        ...(twoStageEnabled ? { stage: 'fast' as const } : {}),
      });
      stage = 'persistOfferings';
      const mergeClaimsIntoOfferings = patched(MERGE_CLAIMS_INTO_OFFERINGS_PATCH);
      await writes.persistOfferings({
        ...authority,
        pages: result.offerings,
        guided: true,
        ...(twoStageEnabled ? { stage: 'fast' as const } : {}),
        ...(mergeClaimsIntoOfferings
          ? {
              claimPages: result.claims.map(({ url, claims }) => ({ url, claims })),
              pageTexts: result.pages.map((page) => ({ url: page.url, text: page.modelText ?? page.text })),
            }
          : {}),
      });
      stage = 'persistPublicContacts';
      await writes.persistPublicContacts({ ...authority, pages: result.pages });
      if (result.profile) {
        stage = 'extractProfile';
        await shortWrites.persistWebsiteProfile({ ...authority, ...result.profile });
      }
      if (twoStageEnabled) {
        let homeKey: string | undefined;
        try {
          homeKey = sellerWebsiteUrlKey(result.homeUrl);
        } catch {
          homeKey = undefined;
        }
        const deepPages: DeepExtractionPageInput[] = [];
        for (let idx = 0; idx < result.pages.length; idx += 1) {
          const page = result.pages[idx];
          const rawText = page.modelText ?? page.text;
          const trimmed = trimWorkflowDeepPageText(rawText, DEEP_PAGE_TEXT_MAX_CHARS);
          if (!trimmed.trim()) continue;
          let isHome = idx === 0;
          if (homeKey) {
            try {
              isHome = sellerWebsiteUrlKey(page.url) === homeKey;
            } catch {
              isHome = idx === 0;
            }
          }
          deepPages.push({
            url: page.url,
            text: trimmed,
            forOfferings:
              isHome ||
              shouldExtractOfferingsForWebsitePage({
                url: page.url,
                homepage: authority.website,
                productRole: page.productRole,
              }),
            ...(isHome ? { isHomepage: true } : {}),
          });
        }
        const needProfile =
          !result.profile?.profile?.industry?.trim() ||
          !result.profile?.profile?.summary?.trim() ||
          deepPages.length > 1 ||
          Boolean(result.backfill);
        twoStageFastPending = {
          authority,
          pages: deepPages,
          needProfile,
          ...(result.profile?.profile ? { fastProfileSnapshot: result.profile.profile } : {}),
          mergeClaimsIntoOfferings,
          partialPages: result.partialPages,
          backfill: result.backfill,
        };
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
          shortWrites.recordUnderstandingFailure({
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

  if (twoStageFastPending) {
    // 两段式首屏落 REVIEW 并记录 fast=completed（以及开启时的 deep=running），随后在独立块内跑后台深度终稿。
    const { runDeepStage } = await shortWrites.completeFastUnderstandingStage({
      ...twoStageFastPending.authority,
      ...(partial === undefined ? {} : { partial }),
      partialPages: twoStageFastPending.partialPages,
      hasDeepPages: twoStageFastPending.pages.length > 0,
    });
    if (runDeepStage && twoStageFastPending.pages.length > 0) {
      await runDeepUnderstandingStage({
        authority: twoStageFastPending.authority,
        pages: twoStageFastPending.pages,
        backfill: twoStageFastPending.backfill,
        needProfile: twoStageFastPending.needProfile,
        ...(twoStageFastPending.fastProfileSnapshot
          ? { fastProfileSnapshot: twoStageFastPending.fastProfileSnapshot }
          : {}),
        mergeClaimsIntoOfferings: twoStageFastPending.mergeClaimsIntoOfferings,
      });
    }
    return;
  }

  // 5.2.7：理解完成 ≠ 可用。落 REVIEW，等待人工审批（Claim 审批达阈值或显式 confirm）→ ACTIVE。
  await shortWrites.setStatus({
    companyId, workspaceId, ...command, ...evidence, status: 'REVIEW',
    ...(partial === undefined ? {} : { partial }),
  });
}
