import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  TimeoutFailure,
  isCancellation,
} from '@temporalio/workflow';
import {
  hasSellerCatalogProductLinks,
  selectSellerWebsiteFollowups,
  sellerWebsiteFollowupGroup,
  sellerWebsiteUrlKey,
  type SellerWebsiteLink,
} from '../adapters/site-links';
import { isExecutionControlError } from '../execution-budget/execution-control-error';
import { websiteDraftQuotes, type WebsiteProgressPage } from '../company/understanding-website-draft';
import type { CrawledPage, UnderstandingActivities } from './understanding.activities';
import type { UnderstandingStage } from './understanding.run-failure';
import type { UnderstandingWorkflowInput } from './understanding.workflow';

type PageClaims = Awaited<ReturnType<UnderstandingActivities['extractClaims']>>;
type PageOfferings = Awaited<ReturnType<UnderstandingActivities['extractOfferings']>>;
type WebsiteProfile = Awaited<ReturnType<UnderstandingActivities['extractWebsiteProfile']>>;

interface PageProgress {
  page?: CrawledPage;
  rendered?: CrawledPage;
  claims?: PageClaims;
  offerings?: PageOfferings;
}

interface WebsitePageExtraction {
  partial: boolean;
  partialPages: number;
  homeUrl: string;
  profile?: WebsiteProfile;
  pages: CrawledPage[];
  claims: Parameters<UnderstandingActivities['persistClaims']>[0]['pages'];
  offerings: Parameters<UnderstandingActivities['persistOfferings']>[0]['pages'];
  progress?: WebsiteProgressPage[];
}

const EXTRACTION_RESERVE_MS = 9_000;
const FOLLOWUP_CRAWL_MS = 10_000;
const CATALOG_RENDER_MS = 8_000;
const MIN_MODEL_ATTEMPT_MS = 2_000;

function understandingTimeout(): ApplicationFailure {
  return ApplicationFailure.nonRetryable('UNDERSTANDING_TIMEOUT', 'UNDERSTANDING_TIMEOUT');
}

function deadlineExhausted(error: unknown): boolean {
  const cause = error instanceof ActivityFailure ? error.cause : error;
  return cause instanceof TimeoutFailure || (cause instanceof ApplicationFailure &&
    (cause.type === 'UNDERSTANDING_TIMEOUT' || cause.type === 'TimeoutError'));
}

function skillUnavailable(error: unknown): boolean {
  // The activity serializes SkillUnavailableError into a non-retryable type.
  const cause = error instanceof ActivityFailure ? error.cause : error;
  return cause instanceof ApplicationFailure && cause.nonRetryable === true &&
    cause.type?.startsWith('SKILL_') === true;
}

export async function extractWebsitePages(input: {
  website: Omit<UnderstandingWorkflowInput, 'stage'> & { evidenceVersion?: 1 };
  deadlineAt: number;
  activities: UnderstandingActivities;
  selectSubpages: UnderstandingActivities['selectWebsiteSubpages'];
  setStage: (stage: UnderstandingStage) => void;
  saveHomepage?: (page: CrawledPage) => Promise<boolean>;
  twoStageFast?: boolean;
}): Promise<WebsitePageExtraction> {
  const {
    website: authority,
    deadlineAt,
    activities,
    selectSubpages,
    setStage,
    saveHomepage,
    twoStageFast = false,
  } = input;
  const website = authority.website;
  const workflowScope = CancellationScope.current();
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw understandingTimeout();

  const home: PageProgress = {};
  const progress = new Map<string, PageProgress>([[sellerWebsiteUrlKey(website), home]]);
  const scheduledUrls = new Map<string, string>([[sellerWebsiteUrlKey(website), website]]);
  let homepageSaved = false;
  let profile: WebsiteProfile | undefined;
  let partial = false;
  let catalogRenderStarted = false;
  let firstHomeFailure: unknown;

  // Each activity settles independently. The workflow owns these snapshots and
  // persists them outside the timed scope, after all cancellation handlers settle.
  const capture = async <Result>(
    stage: UnderstandingStage,
    execute: () => Promise<Result>,
    homepage = false,
  ): Promise<Result | undefined> => {
    try {
      return await execute();
    } catch (error) {
      const incomplete = isCancellation(error) || deadlineExhausted(error);
      if (workflowScope.consideredCancelled ||
          (!incomplete && (skillUnavailable(error) || isExecutionControlError(error)))) {
        setStage(stage);
        throw error;
      }
      partial = true;
      if (homepage && !incomplete) firstHomeFailure ??= error;
      return undefined;
    }
  };

  const analyze = async (result: PageProgress, page: CrawledPage, renderCatalog: boolean): Promise<void> => {
    result.page = page;
    if (deadlineAt - Date.now() < MIN_MODEL_ATTEMPT_MS || page.modelText === '') {
      partial = true;
      return;
    }
    const claims = capture('extract', () => activities.extractClaims({
      ...authority,
      deadlineAt,
      text: page.modelText ?? page.text,
      sourceUrl: page.url,
      ...(twoStageFast ? { stage: 'fast' as const } : {}),
    }), result === home).then((value) => { result.claims = value; });
    const offerings = async () => {
      if (result !== home && !page.productRole) return;
      let source = page;
      if (renderCatalog && !catalogRenderStarted && !hasSellerCatalogProductLinks(page)) {
        if (deadlineAt - Date.now() >= CATALOG_RENDER_MS + EXTRACTION_RESERVE_MS) {
          catalogRenderStarted = true;
          const rendered = await capture('crawlPages', () => activities.renderInteractiveWebsiteCatalog({
            ...authority, page, deadlineAt: deadlineAt - EXTRACTION_RESERVE_MS,
          }));
          if (!rendered || rendered.incomplete) partial = true;
          if (rendered?.page) {
            result.rendered = rendered.page;
            source = rendered.page;
          }
        } else {
          partial = true;
        }
      }
      if (deadlineAt - Date.now() < MIN_MODEL_ATTEMPT_MS) {
        partial = true;
        return;
      }
      result.offerings = await capture('extract', () => activities.extractOfferings({
        ...authority,
        deadlineAt,
        text: source.modelText ?? source.text,
        sourceUrl: source.url,
        guided: true,
        ...(twoStageFast ? { stage: 'fast' as const } : {}),
      }), result === home);
    };
    await Promise.all([claims, offerings()]);
  };

  // Let the homepage write finish before a subpage or model call can use the
  // remaining extraction budget. The outer workflow can still cancel the write.
  const firstPage = saveHomepage && await activities.crawlWebsite({
    ...authority, deadlineAt: deadlineAt - 7_000,
  });
  if (firstPage && saveHomepage && websiteDraftQuotes(firstPage.modelText ?? '').length) {
    setStage('persistClaims');
    try {
      homepageSaved = await saveHomepage(firstPage);
    } catch (error) {
      const cause = error instanceof ActivityFailure ? error.cause : error;
      const retryableFailure = error instanceof ActivityFailure &&
        cause instanceof ApplicationFailure && !cause.nonRetryable && !isExecutionControlError(error);
      if (workflowScope.consideredCancelled || isCancellation(error) ||
          (!deadlineExhausted(error) && !retryableFailure)) throw error;
      // The final writer can still persist the same facts within the normal command flow.
    }
  }
  const collect = async () => {
    // Homepage failure, including robots denial, is always handled by the caller.
    const page = firstPage || await activities.crawlWebsite({ ...authority, deadlineAt });
    setStage('extract');
    const homepage = analyze(home, page, false);
    const profileWork = page.modelText === '' ? Promise.resolve() : capture('extractProfile', () => activities.extractWebsiteProfile({
      ...authority,
      deadlineAt,
      text: page.modelText ?? page.text,
      ...(twoStageFast ? { stage: 'deep' as const } : {}),
    }), true).then((value) => { profile = value; });

    const collectSubpages = async () => {
      const selected = await capture('selectSubpages', () => selectSubpages({
        ...authority, markdown: page.text,
      }));
      if (!selected) return;
      const scheduled = [website, ...selected.map(({ url }) => url)];
      const hasDetail = selected.some(({ productRole }) => productRole === 'detail');
      const crawl = (link: SellerWebsiteLink, optional: boolean) => {
        const key = sellerWebsiteUrlKey(link.url);
        if (progress.has(key)) return;
        const entry: PageProgress = {};
        progress.set(key, entry);
        scheduledUrls.set(key, link.url);
        const loaded = capture('crawlPages', () => activities.crawlWebsitePage({
          ...authority, link, deadlineAt: optional ? deadlineAt - EXTRACTION_RESERVE_MS : deadlineAt,
        }));
        const analyzed = loaded.then(async (crawled) => {
          if (!crawled) {
            partial = true;
            return;
          }
          const isCatalog = crawled.productRole === 'catalog' ||
            (crawled.productRole === 'index' && !hasDetail);
          const render = isCatalog &&
            (optional || selectSellerWebsiteFollowups([crawled], scheduled).length === 0);
          await analyze(entry, crawled, render);
        });
        return { link, loaded, analyzed };
      };
      const initial = selected.flatMap((link) => {
        const item = crawl(link, false);
        return item ? [item] : [];
      });
      const follow = async (group: 'product' | 'market') => {
        const sources = await Promise.all(initial.filter(({ link }) =>
          sellerWebsiteFollowupGroup(link) === group).map(({ loaded }) => loaded));
        const [link] = selectSellerWebsiteFollowups(sources.flatMap((source) => source ? [source] : []), scheduled);
        if (!link) return;
        if (deadlineAt - Date.now() < FOLLOWUP_CRAWL_MS + EXTRACTION_RESERVE_MS) {
          partial = true;
          return;
        }
        await crawl(link, true)?.analyzed;
      };
      await Promise.all([...initial.map(({ analyzed }) => analyzed), follow('product'), follow('market')]);
    };
    await Promise.all([homepage, profileWork, collectSubpages()]);
  };

  try {
    await CancellationScope.withTimeout(firstPage ? Math.max(1, deadlineAt - Date.now()) : remaining, async () => {
      try {
        await collect();
      } catch (error) {
        CancellationScope.current().cancel();
        throw error;
      }
    });
  } catch (error) {
    if (workflowScope.consideredCancelled) throw error;
    if (deadlineExhausted(error) && !homepageSaved) throw understandingTimeout();
    if (!isCancellation(error) && !deadlineExhausted(error)) throw error;
    partial = true;
  }

  const websiteProfile = profile?.profile;
  const pages = [...progress.values()];
  const hasUsableResult = Boolean(pages.some(({ claims, offerings }) =>
    claims?.claims.length || offerings?.offerings.length) ||
    websiteProfile?.industry?.trim() || websiteProfile?.summary?.trim());
  if (!hasUsableResult && partial && !homepageSaved) {
    setStage(home.page ? 'extract' : 'crawlWebsite');
    throw firstHomeFailure ?? understandingTimeout();
  }
  const partialPages = pages.filter((entry) => {
    if (!entry.page) return true;
    const expectsOfferings = entry === home || Boolean(entry.page.productRole);
    return !entry.claims || (expectsOfferings && !entry.offerings);
  }).length;
  return {
    partial,
    partialPages,
    homeUrl: (home.rendered ?? home.page)?.url ?? website,
    ...(saveHomepage ? { progress: [...progress].map(([key, { page, rendered }]): WebsiteProgressPage => {
      const result = rendered ?? page;
      return { url: scheduledUrls.get(key) ?? website, status: result ?
        (websiteDraftQuotes(result.modelText ?? '').length ? 'WITH_EVIDENCE' : 'FETCHED') : 'UNFINISHED' };
    }) } : {}),
    profile,
    pages: pages.flatMap(({ page, rendered }) => rendered ? [rendered] : page ? [page] : []),
    claims: pages.flatMap(({ page, claims }) => page && claims ? [{
      url: page.url,
      ...(page.durableReceipt ? { crawlDurableReceipt: page.durableReceipt } : {}),
      ...claims,
    }] : []),
    offerings: pages.flatMap(({ page, offerings }) => page && offerings ? [{
      url: page.url,
      ...offerings,
    }] : []),
  };
}
