import {
  ActivityFailure,
  ApplicationFailure,
  CancellationScope,
  TimeoutFailure,
  isCancellation,
  patched,
} from '@temporalio/workflow';
import {
  hasSellerCatalogProductLinks,
  selectSellerWebsiteFollowups,
  sellerWebsiteFollowupGroup,
  sellerWebsiteUrlKey,
  shouldExtractOfferingsForWebsitePage,
  type SellerWebsiteLink,
} from '../adapters/site-links';
import { isExecutionControlError } from '../execution-budget/execution-control-error';
import { websiteDraftQuotes, type WebsiteProgressPage } from '../company/understanding-website-draft';
import type { CrawledPage, DeferredHomepage, UnderstandingActivities } from './understanding.activities';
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

export interface WebsiteBackfill {
  links: SellerWebsiteLink[];
  scheduled: string[];
  followed: ('product' | 'market')[];
  hasDetail: boolean;
  delayMs: number;
  catalog?: CrawledPage;
}

interface WebsitePageExtraction {
  backfill?: WebsiteBackfill;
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
  activities: Pick<UnderstandingActivities,
    'crawlWebsite' | 'crawlWebsitePage' | 'renderInteractiveWebsiteCatalog' |
    'extractClaims' | 'extractOfferings' | 'extractWebsiteProfile'>;
  selectSubpages: UnderstandingActivities['selectWebsiteSubpages'];
  setStage: (stage: UnderstandingStage) => void;
  saveHomepage?: (page: CrawledPage) => Promise<boolean>;
  twoStageFast?: boolean;
  subpageTargetAt?: number;
}): Promise<WebsitePageExtraction | { deferredHomepage: DeferredHomepage }> {
  const {
    website: authority,
    deadlineAt,
    activities,
    selectSubpages,
    setStage,
    saveHomepage,
    twoStageFast = false,
    subpageTargetAt,
  } = input;
  const website = authority.website;
  const workflowScope = CancellationScope.current();
  const remaining = deadlineAt - Date.now();
  if (remaining <= 0) throw understandingTimeout();
  const widenEligibleOfferings = patched('understanding-eligible-subpage-offerings-v1');
  const pageExpectsOfferings = (entry: PageProgress, page: CrawledPage): boolean =>
    entry === home ||
    Boolean(page.productRole) ||
    (widenEligibleOfferings &&
      shouldExtractOfferingsForWebsitePage({
        url: page.url,
        homepage: website,
        productRole: page.productRole,
      }));

  const deferred = new Map<string, SellerWebsiteLink>();
  const followed: ('product' | 'market')[] = [];
  let pendingCatalog: CrawledPage | undefined;
  let hasDetail = false;
  const delayHint = subpageTargetAt === undefined ? {} : { reportDelay: true as const };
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
    if (subpageTargetAt !== undefined && renderCatalog && !catalogRenderStarted &&
        !hasSellerCatalogProductLinks(page)) pendingCatalog ??= page;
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
      if (!pageExpectsOfferings(result, page)) return;
      let source = page;
      if (renderCatalog && !catalogRenderStarted && !hasSellerCatalogProductLinks(page)) {
        if (deadlineAt - Date.now() >= CATALOG_RENDER_MS + EXTRACTION_RESERVE_MS) {
          catalogRenderStarted = true;
          const rendered = await capture('crawlPages', () => activities.renderInteractiveWebsiteCatalog({
            ...authority, page, deadlineAt: deadlineAt - EXTRACTION_RESERVE_MS,
          }));
          if (!rendered || rendered.incomplete) partial = true;
          if (rendered && (rendered.page || !rendered.incomplete)) pendingCatalog = undefined;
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
    ...authority, deadlineAt: deadlineAt - 7_000, ...delayHint,
  });
  if (firstPage?.deferredHomepage) return { deferredHomepage: firstPage.deferredHomepage };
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
  let deferredHomepage: DeferredHomepage | undefined;
  const collect = async () => {
    // Homepage failure, including robots denial, is always handled by the caller.
    const page = firstPage || await activities.crawlWebsite({ ...authority, deadlineAt, ...delayHint });
    if (page.deferredHomepage) {
      deferredHomepage = page.deferredHomepage;
      return;
    }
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
      // Admit the slots that fit before 30s, without reserving more than the
      // broker's 15s queue. Keep one opportunity for a late home only when
      // the next slot still leaves time for a model attempt.
      // Already admitted requests retain main's deadlines: cancelling at 30s
      // would drop valid pages and force a duplicate GET in the deep stage.
      const delay = page.crawlDelayMs ?? 0;
      const now = Date.now();
      const slots = subpageTargetAt !== undefined && delay > 0
        ? Math.max(now + delay + MIN_MODEL_ATTEMPT_MS < deadlineAt ? 1 : 0,
          Math.floor(Math.min(15_000, subpageTargetAt - now) / delay))
        : selected.length;
      hasDetail = selected.some(({ productRole }) => productRole === 'detail');
      const crawl = (link: SellerWebsiteLink, optional: boolean, postpone = false) => {
        const key = sellerWebsiteUrlKey(link.url);
        if (progress.has(key)) return;
        const entry: PageProgress = {};
        progress.set(key, entry);
        scheduledUrls.set(key, link.url);
        const loaded = capture('crawlPages', () => {
          if (postpone) {
            deferred.set(key, link);
            return Promise.resolve(null);
          }
          const request = activities.crawlWebsitePage({
            ...authority, link, deadlineAt: optional ? deadlineAt - EXTRACTION_RESERVE_MS : deadlineAt,
          });
          if (subpageTargetAt === undefined) return request;
          return request.catch((error: unknown) => {
            const cause = error instanceof ActivityFailure ? error.cause : error;
            if (deadlineExhausted(error) || isCancellation(error) ||
                (cause instanceof ApplicationFailure && cause.type === 'RateLimitAcquireTimeoutError')) {
              deferred.set(key, link);
            }
            throw error;
          });
        });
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
      // A single remaining slot should preserve product evidence even if
      // the selector returned a company/about link before the catalog.
      const ranked = slots > 0 && slots < selected.length
        ? [...selected].sort((a, b) => Number(Boolean(b.productRole)) - Number(Boolean(a.productRole)))
        : selected;
      const initial = ranked.flatMap((link, index) => {
        const item = crawl(link, false, index >= slots);
        return item ? [item] : [];
      });
      const follow = async (group: 'product' | 'market') => {
        const sources = await Promise.all(initial.filter(({ link }) =>
          sellerWebsiteFollowupGroup(link) === group).map(({ loaded }) => loaded));
        const [link] = selectSellerWebsiteFollowups(sources.flatMap((source) => source ? [source] : []), scheduled);
        if (!link) return;
        followed.push(group);
        if (deadlineAt - Date.now() < FOLLOWUP_CRAWL_MS + EXTRACTION_RESERVE_MS) {
          if (subpageTargetAt !== undefined) await crawl(link, true, true)?.analyzed;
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

  if (deferredHomepage) return { deferredHomepage };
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
    const expectsOfferings = pageExpectsOfferings(entry, entry.page);
    return !entry.claims || (expectsOfferings && !entry.offerings);
  }).length;
  return {
    ...(subpageTargetAt !== undefined && (deferred.size || pendingCatalog) ? {
      backfill: {
        links: [...deferred.values()], scheduled: [...scheduledUrls.values()], followed,
        hasDetail, delayMs: home.page?.crawlDelayMs ?? 0, catalog: pendingCatalog,
      },
    } : {}),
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

// Run only after REVIEW. The caller owns the shared 60s load timer; individual
// pages use the same broker, evidence version and command as the fast stage.
export async function backfillWebsitePages(
  authority: Parameters<typeof extractWebsitePages>[0]['website'],
  plan: WebsiteBackfill,
  activities: Pick<UnderstandingActivities, 'crawlWebsitePage' | 'renderInteractiveWebsiteCatalog'>,
  deadlineAt: number,
) {
  const scope = CancellationScope.current();
  const pages = new Map<string, CrawledPage>();
  const progress: WebsiteProgressPage[] = [];
  let missed = 0;
  const available = () => !scope.consideredCancelled && Date.now() < deadlineAt;
  const attempt = async <T>(execute: () => Promise<T>) => {
    if (!available()) return undefined;
    try {
      return await execute();
    } catch (error) {
      if (isExecutionControlError(error) || skillUnavailable(error) ||
          (!(error instanceof ActivityFailure) && !isCancellation(error))) throw error;
      return undefined;
    }
  };
  const load = async (link: SellerWebsiteLink) => {
    const page = await attempt(() => activities.crawlWebsitePage({ ...authority, link, deadlineAt }));
    if (page) pages.set(sellerWebsiteUrlKey(link.url), page);
    if (!page || !(page.modelText ?? page.text).trim()) missed++;
    progress.push({
      url: link.url, status: page ? (websiteDraftQuotes(page.modelText ?? '').length
        ? 'WITH_EVIDENCE' : 'FETCHED') : 'UNFINISHED',
    });
  };
  const batch = async (links: SellerWebsiteLink[]) => {
    const width = plan.delayMs > 0 ? 1 : 4;
    for (let index = 0; index < links.length; index += width) {
      await Promise.all(links.slice(index, index + width).map(load));
    }
  };
  await batch(plan.links);
  const loaded = plan.links.flatMap(link => pages.get(sellerWebsiteUrlKey(link.url)) ?? []);
  const followups: SellerWebsiteLink[] = [];
  const scheduled = [...plan.scheduled];
  for (const group of ['product', 'market'] as const) {
    if (plan.followed.includes(group)) continue;
    const [link] = selectSellerWebsiteFollowups(
      loaded.filter(page => sellerWebsiteFollowupGroup(page) === group), scheduled,
    );
    if (link) {
      followups.push(link);
      scheduled.push(link.url);
    }
  }
  await batch(followups);
  const catalog = plan.catalog ?? [...pages.values()].find(page =>
    (page.productRole === 'catalog' || (page.productRole === 'index' && !plan.hasDetail)) &&
    !hasSellerCatalogProductLinks(page) && (followups.some(link => link.url === page.url) ||
      !selectSellerWebsiteFollowups([page], plan.scheduled).length));
  if (catalog) {
    const rendered = await attempt(() => activities.renderInteractiveWebsiteCatalog({
      ...authority, page: catalog, deadlineAt,
    }));
    if (rendered?.page) {
      const source = [...pages].find(([, page]) => page === catalog)?.[0] ?? sellerWebsiteUrlKey(catalog.url);
      pages.set(source, rendered.page);
      const row = progress.find(item => sellerWebsiteUrlKey(item.url) === source);
      if (row && websiteDraftQuotes(rendered.page.modelText ?? '').length) row.status = 'WITH_EVIDENCE';
    } else if (!rendered || rendered.incomplete) {
      missed++;
    }
  }
  return { pages: [...pages.values()], progress, missed };
}
