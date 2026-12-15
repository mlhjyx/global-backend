import { normalizeCountryValue } from '../company-normalization';
import { hasProductTerm } from '../product-intent';
import { isContactFreeText } from '../raw-source-provider-normalizer';
import { companyWebsiteSource } from '../website-profile/company-overview';
import { rankLegalPageLinks } from '../impressum/find-legal-pages';
import { findContactPaths } from '../website-profile/contact-paths';
import type { CompaniesHouseInput, CompaniesHouseOutput } from '../../tools/source-tools';
import type { DohAnswerCache } from '../../adapters/net-guard';
import { groupProcurementResponsibility, websiteBuyerLocations, websitePurchasingEvidence, type BuyerSourceEvidence, type BuyerWebsitePage,
  type BuyerSourceStep, type BuyerSourceStepTiming } from './buyer-qualification';
import { controlledBrand, websiteGroupAffiliation, websiteGroupMaker, websiteGroupBrandForReview,
  type BuyerGroupInput, type ControlLink } from './buyer-group';
import { ukLegalNameKey } from './registry-binding';
import { fetchSalesEvidencePage, type ExtractCompanyWebsiteStreamingInput } from './raw-http-extractor';
import { collectVerifiedWebOrigins, getCompanyWebOriginReadView } from '../web-origin';
import { ukRegistrationNumber } from './website-registration';
import { isBuyerTermsPage } from './sales-page-links';
import { websiteBuyerOperator } from './buyer-operator';
import { withFetchDeadline, WebsiteDeadline } from './fetch-deadline';
import { isExecutionControlError } from '../../execution-limits/execution-control-error';
import { STREAMING_L1_BUYER_PAGE_LIMIT, STREAMING_L1_BUYER_PAGE_MS,
  STREAMING_L1_BUYER_PSC_MAX_HOPS, STREAMING_L1_BUYER_REVIEW_MS, STREAMING_L1_BUYER_SITE_MS } from '../../execution-limits/streaming-l1-limits';

const ABOUT_PAGE = /(?:^|\/)(?:about(?:-us)?|company(?:-profile)?)(?:[./_-]|$)/iu;
const CONTROL_CHAIN_TIMEOUT_MS = 14_000;
const REGISTRY_NAME_TIMEOUT_MS = 4_500;
// PSC phases need separate diagnostics and share the lookup's absolute deadline.
const PSC_PHASES = ['pscFirst', 'pscSecond', 'pscThird'] as const;
// A name lookup includes Broker admission and queue time before the registry responds.
const EARLY_REGISTRY_NAME_TIMEOUT_MS = 4_000;

export interface BuyerSourceCheck {
  readonly source: ExtractCompanyWebsiteStreamingInput;
  readonly name: string;
  readonly country: string | null;
  readonly number: string | null;
  readonly page?: BuyerWebsitePage;
  readonly retainedPages?: readonly BuyerWebsitePage[];
  readonly verifyLegal?: boolean;
  readonly marketTargets?: readonly string[];
  readonly marketOnly?: boolean;
  readonly verifyGroup: boolean;
  readonly fetchCompanyPages?: boolean;
  readonly early?: boolean;
  readonly onProgress?: (snapshot: () => BuyerSourceEvidence) => void;
  readonly reserveRegistry?: () => Promise<boolean>;
  readonly reserveWebsiteFetch?: () => Promise<boolean>;
  readonly terms: readonly string[];
  readonly displayName?: string;
  readonly partnerBrands?: readonly string[];
  readonly products?: readonly string[];
  readonly summary?: string | null;
  readonly mayMatchUrl: (url: string) => Promise<boolean>;
}

type MeasureStep = <T>(step: BuyerSourceStep, read: () => Promise<T>) => Promise<T>;
type ControllerCheck = NonNullable<BuyerSourceEvidence['controllerCheck']>;
type RegistryEvidence = {
  chain: ControlLink[];
  foreignSignificantControl?: BuyerSourceEvidence['foreignSignificantControl'];
};

async function registryChain(input: BuyerSourceCheck, signal: AbortSignal, evidence: RegistryEvidence, measure: MeasureStep):
  Promise<'identity_unverified' | 'no_unique_majority' | 'checked' | 'unavailable'> {
  const { source, name } = input;
  const { chain } = evidence;
  const invoke = (args: CompaniesHouseInput, requestSignal = signal) => source.broker.invoke<CompaniesHouseInput, CompaniesHouseOutput>(
    'companies_house.search', args, { workspaceId: source.workspaceId, runId: source.runId,
      correlationId: [source.runId, source.companyId, 'buyer', args.op,
        'companyNumber' in args ? args.companyNumber : 'name'].join(':'),
      purpose: 'discovery', signal: requestSignal, authorizeExternalAction: source.authorizeExternalAction,
      artifactSubject: { subjectType: 'company', subjectId: source.companyId } });
  let number = ukRegistrationNumber(input.number);
  if (!number) {
    if (!name || name.length > 160 || !isContactFreeText(name)) return 'identity_unverified';
    const result = await measure('registryName', () => withFetchDeadline(signal,
      input.early ? EARLY_REGISTRY_NAME_TIMEOUT_MS : REGISTRY_NAME_TIMEOUT_MS,
      lookupSignal => invoke({ op: 'search', query: name, limit: 5,
        ...(input.early ? { boundedRegistryDiscovery: true } : {}) }, lookupSignal)));
    signal.throwIfAborted();
    const legalName = ukLegalNameKey(name);
    // A parent or similarly named holding company cannot stand in for the operator.
    const matches = result.data.companies?.filter(c => c.companyStatus === 'active' && ukLegalNameKey(c.title) === legalName);
    if (matches?.length !== 1) return 'identity_unverified';
    number = ukRegistrationNumber(matches[0]!.companyNumber);
  }
  if (!number) return 'identity_unverified';
  const visited = new Set<string>();
  while (number && !visited.has(number) && chain.length < STREAMING_L1_BUYER_PSC_MAX_HOPS) {
    visited.add(number);
    const subjectNumber = number;
    const result = await measure(PSC_PHASES[chain.length]!,
      () => invoke({ op: 'corporate_controllers', companyNumber: subjectNumber }));
    signal.throwIfAborted();
    const owners = result.data.corporateControllers;
    if (!owners) return 'unavailable';
    const sourceFact = {
      subjectNumber,
      url: 'https://find-and-update.company-information.service.gov.uk/company/' + subjectNumber + '/persons-with-significant-control',
      observedAt: result.provenance?.fetchedAt ?? new Date().toISOString(),
    };
    if (!evidence.foreignSignificantControl && result.data.foreignSignificantControl === true) {
      evidence.foreignSignificantControl = sourceFact;
    }
    if (owners.length !== 1 || !isContactFreeText(owners[0]!.name)) break;
    const owner = owners[0]!;
    const registrationNumber = ukRegistrationNumber(owner.registrationNumber);
    if (registrationNumber && visited.has(registrationNumber)) break;
    chain.push({ ...sourceFact, name: owner.name, quote: owner.name, country: 'GB',
      ...(registrationNumber ? { registrationNumber } : {}) });
    number = registrationNumber;
  }
  return chain.length ? 'checked' : 'no_unique_majority';
}

function regionalHome(url: string, targets: readonly string[]): boolean {
  const suffix = /(?:^|[-_/])([a-z]{2,3})\/?$/iu.exec(new URL(url).pathname)?.[1];
  return Boolean(suffix && targets.includes(normalizeCountryValue(suffix) ?? ''));
}

function marketPage(urls: readonly string[], targets: readonly string[]): string | undefined {
  return urls.find(url => /\/(?:purchasing|procurement|einkauf)(?:[./_-]|$)/iu.test(new URL(url).pathname)) ??
    urls.find(url => regionalHome(url, targets)) ??
    urls.find(url => /\/(?:locations|standorte|(?:worldwide|global)[-_]contacts?)(?:[./_-]|$)/iu.test(new URL(url).pathname)) ??
    urls.find(url => /\/(?:the-company|unternehmen|company|about(?:-us)?)\/?$/iu.test(new URL(url).pathname));
}

/** At most two first-party page requests. Completed observations survive a deadline in either source. */
export async function checkBuyerSources(input: BuyerSourceCheck): Promise<BuyerSourceEvidence> {
  const { source, mayMatchUrl } = input;
  const pages: BuyerWebsitePage[] = [];
  const registryEvidence: RegistryEvidence = { chain: [] };
  const { chain } = registryEvidence;
  const timings: Partial<Record<BuyerSourceStep, BuyerSourceStepTiming>> = {};
  const running = new Map<BuyerSourceStep, number>();
  const elapsed = (started: number) => Math.min(STREAMING_L1_BUYER_REVIEW_MS, Math.round(performance.now() - started));
  const measure: MeasureStep = async (step, read) => {
    const started = performance.now();
    running.set(step, started);
    let state: BuyerSourceStepTiming['state'] = 'completed';
    try {
      return await read();
    } catch (error) {
      state = error instanceof WebsiteDeadline ? 'deadline' : 'unavailable';
      throw error;
    } finally {
      running.delete(step);
      timings[step] = { ms: elapsed(started), state };
    }
  };
  let fetched = false;
  let siteState: 'pending' | 'completed' | 'deadline' | 'unavailable' | 'limit' = 'pending';
  let controllerCheck: ControllerCheck | 'pending' =
    input.verifyGroup && normalizeCountryValue(input.country) === 'GB' ? 'pending' : 'not_requested';

  function snapshot(): BuyerSourceEvidence {
    const started = performance.now();
    const websiteCheck = siteState === 'pending' || siteState === 'deadline' ? 'deadline'
      : fetched ? 'fetched' : pages.length ? 'retained' : 'unavailable';
    const registry = controllerCheck === 'pending' ? 'deadline' : controllerCheck;
    const groupCheckUnavailable = input.verifyGroup &&
      (websiteCheck === 'deadline' || siteState === 'unavailable' || registry === 'deadline' || registry === 'unavailable');
    const buyer: BuyerGroupInput = { ...input, domain: source.domain,
      products: [...input.products ?? [], ...input.terms.filter(term => pages.some(page => hasProductTerm(page.text, [term])))],
    };
    const locations = pages.flatMap(page => websiteBuyerLocations(page, source.domain, input.name))
      .sort((a, b) => Number(!!input.marketTargets?.includes(b.country)) - Number(!!input.marketTargets?.includes(a.country)))
      .slice(0, 16);
    const procurementResponsibility = pages.map(page => groupProcurementResponsibility(page, source.domain)).find(Boolean);
    const branchFacts = pages.map(page => websitePurchasingEvidence(page, buyer));
    const independentPurchasing = branchFacts.some(fact => fact.independentPurchasing);
    const purchasingGroup = independentPurchasing ? undefined : branchFacts.find(fact => fact.purchasingGroup)?.purchasingGroup;
    const operator = websiteBuyerOperator(pages, source.domain, input.name, input.displayName);
    const websitePages = pages.map(page => ({ url: page.url, observedAt: page.fetchedAt }));
    const mergedTimings = {
      ...timings,
      ...Object.fromEntries([...running].map(([step, at]) => [step, { ms: elapsed(at), state: 'deadline' as const }])),
      resolve: { ms: elapsed(started), state: 'completed' as const },
    };
    if (input.marketOnly) {
      const hasMarketEvidence = Boolean(locations.length || procurementResponsibility || purchasingGroup || independentPurchasing || operator);
      return {
        status: websiteCheck === 'deadline' ? 'deadline'
          : siteState === 'limit' && !hasMarketEvidence ? 'limit'
          : hasMarketEvidence ? 'verified'
          : !pages.length || siteState === 'unavailable' ? 'unavailable' : 'no_evidence',
        locations,
        ...(purchasingGroup ? { purchasingGroup } : {}),
        ...(procurementResponsibility ? { procurementResponsibility } : {}),
        ...(independentPurchasing ? { independentPurchasing } : {}),
        ...(operator ? { operator } : {}),
        websitePages,
        websiteCheck,
        timings: mergedTimings,
      };
    }
    const groupManufacturing = pages.map(page => websiteGroupMaker(page, buyer, input.terms, purchasingGroup, pages)).find(Boolean);
    const brand = controlledBrand(buyer, chain, input.terms);
    const groupBrandForReview = pages.map(page => websiteGroupBrandForReview(page, buyer, input.terms)).find(Boolean);
    const { foreignSignificantControl } = registryEvidence;
    const groupAffiliation = foreignSignificantControl ? websiteGroupAffiliation(pages, buyer, purchasingGroup) : undefined;
    const websiteGroupEvidence = groupAffiliation || purchasingGroup || groupManufacturing || groupBrandForReview;
    const hasEvidence = locations.length || procurementResponsibility || purchasingGroup || groupManufacturing || groupBrandForReview ||
      chain.length || operator || foreignSignificantControl;
    return {
      status: websiteCheck === 'deadline' || registry === 'deadline' ? 'deadline'
        : foreignSignificantControl && !websiteGroupEvidence ? 'foreign_control_without_website_group'
        : siteState === 'limit' && !hasEvidence ? 'limit'
        : hasEvidence ? 'verified'
        : registry === 'no_unique_majority' ? 'checked_no_majority'
        : !pages.length || groupCheckUnavailable ? 'unavailable' : 'no_evidence',
      locations, purchasingGroup, procurementResponsibility, independentPurchasing, groupManufacturing, groupBrandForReview, groupCheckUnavailable,
      websitePages, websiteCheck, controllerCheck: registry,
      ...(foreignSignificantControl ? { foreignSignificantControl } : {}),
      ...(groupAffiliation ? { websiteGroupAffiliation: groupAffiliation } : {}),
      ...(operator ? { operator } : {}),
      ...(chain.length ? { controlChain: [...chain] } : {}), ...(brand ? { controlledBrand: brand } : {}),
      timings: mergedTimings,
    };
  }

  input.onProgress?.(snapshot);
  const site = withFetchDeadline(source.signal, STREAMING_L1_BUYER_SITE_MS, async signal => {
    const dohCache: DohAnswerCache = new Map();
    const verifiedOrigins = collectVerifiedWebOrigins(source.webOrigins);
    const verifiedOriginsOpt = verifiedOrigins.length ? verifiedOrigins : undefined;
    const originView = getCompanyWebOriginReadView(source.webOrigins);
    const readPage = (url: string, tag: 'home' | 'about') =>
      fetchSalesEvidencePage({ ...source, signal }, url, mayMatchUrl, tag, { timeoutMs: STREAMING_L1_BUYER_PAGE_MS, dohCache });
    let fetchesUsed = 0;
    let websiteReserved: boolean | undefined;
    const ensureWebsiteFetchBudget = async (targetUrl: string): Promise<boolean> => {
      if (fetchesUsed >= STREAMING_L1_BUYER_PAGE_LIMIT) return false;
      if (!companyWebsiteSource(targetUrl, source.domain, verifiedOriginsOpt) || !await mayMatchUrl(targetUrl)) return false;
      signal.throwIfAborted();
      if (!input.early && input.reserveWebsiteFetch) {
        websiteReserved ??= await input.reserveWebsiteFetch();
        signal.throwIfAborted();
        if (!websiteReserved) {
          siteState = 'limit';
          return false;
        }
      }
      fetchesUsed += 1;
      return true;
    };
    const homeUrl =
      (originView?.usable && originView.entryUrl) ||
      companyWebsiteSource(source.homepageUrl, source.domain, verifiedOriginsOpt) ||
      'https://' + source.domain + '/';
    const retained = await measure('retainedPage', async () => {
      const seen = new Set<string>();
      for (const page of [...input.retainedPages ?? [], ...(input.page ? [input.page] : [])].slice(0, 4)) {
        if (seen.has(page.url) || !companyWebsiteSource(page.url, source.domain, verifiedOriginsOpt) || !await mayMatchUrl(page.url)) continue;
        signal.throwIfAborted();
        seen.add(page.url);
        pages.push(page);
      }
      const retainedHome = pages.find(page => page.links !== undefined) ??
        pages.find(page => page.url === input.page?.url || page.url === homeUrl);
      if (retainedHome || !source.urlContentCache || !await mayMatchUrl(homeUrl)) return retainedHome;
      const cached = await source.urlContentCache.get(source.workspaceId, homeUrl);
      signal.throwIfAborted();
      if (!cached?.fetchedAt || !cached.markdown) return undefined;
      const links = Object.values(findContactPaths(cached.markdown, source.domain))
        .filter((url): url is string => typeof url === 'string').map(url => ({ url, label: '' }));
      const page: BuyerWebsitePage = {
        url: homeUrl, fetchedAt: cached.fetchedAt.toISOString(), text: cached.markdown.slice(0, 16_000), links,
      };
      pages.push(page);
      return page;
    });
    if (input.fetchCompanyPages === false && retained && !input.verifyLegal) return;

    let home = retained;
    if (!home && !(originView && originView.fresh && !originView.usable)) {
      if (!await ensureWebsiteFetchBudget(homeUrl)) return;
      try {
        home = await measure('home', () => readPage(homeUrl, 'home')) ?? retained;
        signal.throwIfAborted();
        if (home && home !== retained) { pages.push(home); fetched = true; }
      } catch (error) {
        if (!(error instanceof WebsiteDeadline) || signal.aborted) throw error;
        siteState = 'deadline';
      }
    }
    if (!input.marketTargets && !input.verifyGroup && !input.verifyLegal && home) return;
    const hasRegistration = pages.some(page => websiteBuyerLocations(page, source.domain, input.name)
      .some(fact => fact.kind === 'registration'));
    if (!input.marketTargets && !input.verifyGroup && hasRegistration) return;
    const seen = new Set(pages.map(page => page.url));
    const urls = (home?.links ?? []).map(link => link.url)
      .filter(url => !seen.has(url) && companyWebsiteSource(url, source.domain, verifiedOriginsOpt));
    const about = urls.find(url => ABOUT_PAGE.test(new URL(url).pathname));
    const legal = rankLegalPageLinks(urls);
    const disclosure = legal.find(page => page.kind === 'impressum')?.url ?? urls.find(isBuyerTermsPage) ?? legal[0]?.url;
    const market = input.marketTargets && marketPage(urls, input.marketTargets);
    if (input.marketOnly && !market && !about && !disclosure) return;
    const next = market ?? (input.verifyGroup ? about ?? disclosure : disclosure ?? about) ??
      new URL(input.verifyGroup ? '/about-us/' : '/contact-us', home?.url ?? homeUrl).href;
    if (seen.has(next)) return;
    if (!await ensureWebsiteFetchBudget(next)) return;
    const regional = Boolean(input.marketTargets && regionalHome(next, input.marketTargets));
    const regionalEntry = Boolean(
      retained && input.marketTargets && regionalHome(retained.url, input.marketTargets) &&
      new URL(next).origin === new URL(retained.url).origin &&
      new URL(next).pathname.startsWith(new URL(retained.url).pathname.replace(/\/?$/u, '/')),
    );
    const followLocalSubpage = Boolean(retained && input.marketTargets && (regional || regionalEntry));
    const page = await measure('secondaryPage', () => readPage(next, followLocalSubpage ? 'home' : 'about'));
    signal.throwIfAborted();
    if (!page) return;
    pages.push(page);
    fetched = true;
    // With the main home already retained, the existing two-request allowance
    // also covers the local company's own about or contacts page. Follow only its own links.
    if (followLocalSubpage && input.marketTargets && !websiteBuyerLocations(page, source.domain, input.name)
        .some(site => site.basis && input.marketTargets?.includes(site.country))) {
      const root = new URL(page.url);
      const local = (page.links ?? []).map(link => link.url).filter(url => {
        const link = new URL(url);
        return link.origin === root.origin && link.pathname.startsWith(root.pathname.replace(/\/?$/u, '/')) &&
          link.href !== page.url && !seen.has(url);
      });
      const detail = marketPage(local, input.marketTargets) ?? local.find(url => ABOUT_PAGE.test(new URL(url).pathname));
      if (detail && await ensureWebsiteFetchBudget(detail)) {
        const subpage = await measure('secondaryPage', () => readPage(detail, 'about'));
        signal.throwIfAborted();
        if (subpage) pages.push(subpage);
      }
    }
  }).then(() => { if (siteState === 'pending') siteState = 'completed'; }, (error: unknown) => {
    siteState = error instanceof WebsiteDeadline ? 'deadline' : 'unavailable';
    throw error;
  });

  const registry = withFetchDeadline(source.signal, CONTROL_CHAIN_TIMEOUT_MS, async signal => {
    if (controllerCheck === 'not_requested') return;
    if (input.reserveRegistry && !await measure('registryReservation', input.reserveRegistry)) {
      controllerCheck = 'limit';
      return;
    }
    signal.throwIfAborted();
    controllerCheck = await registryChain(input, signal, registryEvidence, measure);
  }).catch((error: unknown) => {
    controllerCheck = error instanceof WebsiteDeadline ? 'deadline' : 'unavailable';
    throw error;
  });

  const results = await Promise.allSettled([site, registry]);
  source.signal?.throwIfAborted();
  for (const result of results) {
    if (result.status === 'rejected' && isExecutionControlError(result.reason)) throw result.reason;
  }
  return snapshot();
}
