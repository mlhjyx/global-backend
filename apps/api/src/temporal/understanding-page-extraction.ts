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
  profile?: WebsiteProfile;
  pages: CrawledPage[];
  claims: Parameters<UnderstandingActivities['persistClaims']>[0]['pages'];
  offerings: Parameters<UnderstandingActivities['persistOfferings']>[0]['pages'];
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
  website: UnderstandingWorkflowInput;
  deadlineAt: number;
  activities: UnderstandingActivities;
  selectSubpages: UnderstandingActivities['selectWebsiteSubpages'];
  setStage: (stage: UnderstandingStage) => void;
}): Promise<WebsitePageExtraction> {
  const { website: authority, deadlineAt, activities, selectSubpages, setStage } = input;
  const website = authority.website;
  const workflowScope = CancellationScope.current();
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw understandingTimeout();

  const home: PageProgress = {};
  const progress = new Map<string, PageProgress>([[sellerWebsiteUrlKey(website), home]]);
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
    if (deadlineAt - Date.now() < MIN_MODEL_ATTEMPT_MS) {
      partial = true;
      return;
    }
    const claims = capture('extract', () => activities.extractClaims({
      ...authority, deadlineAt, text: page.text, sourceUrl: page.url,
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
        ...authority, deadlineAt, text: source.text, guided: true,
      }), result === home);
    };
    await Promise.all([claims, offerings()]);
  };

  const collect = async () => {
    // Homepage failure, including robots denial, is always handled by the caller.
    const page = await activities.crawlWebsite({ ...authority, deadlineAt });
    setStage('extract');
    const homepage = analyze(home, page, false);
    const profileWork = capture('extractProfile', () => activities.extractWebsiteProfile({
      ...authority, deadlineAt, text: page.text,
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
    await CancellationScope.withTimeout(remaining, async () => {
      try {
        await collect();
      } catch (error) {
        CancellationScope.current().cancel();
        throw error;
      }
    });
  } catch (error) {
    if (workflowScope.consideredCancelled) throw error;
    if (deadlineExhausted(error)) throw understandingTimeout();
    if (!isCancellation(error)) throw error;
    partial = true;
  }

  const websiteProfile = profile?.profile;
  const pages = [...progress.values()];
  const hasUsableResult = Boolean(pages.some(({ claims, offerings }) =>
    claims?.claims.length || offerings?.offerings.length) ||
    websiteProfile?.industry?.trim() || websiteProfile?.summary?.trim());
  if (!hasUsableResult && partial) {
    setStage(home.page ? 'extract' : 'crawlWebsite');
    throw firstHomeFailure ?? understandingTimeout();
  }
  return {
    partial,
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
