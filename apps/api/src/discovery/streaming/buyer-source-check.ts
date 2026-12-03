import { normalizeCountryValue } from '../company-normalization';
import { hasProductTerm } from '../product-intent';
import { isContactFreeText } from '../raw-source-provider-normalizer';
import { companyWebsiteSource, type CompanyOverviewPage } from '../website-profile/company-overview';
import type { CompaniesHouseInput, CompaniesHouseOutput } from '../../tools/source-tools';
import { websiteLocationEvidence, websitePurchasingEvidence, type BuyerSourceEvidence,
  type BuyerSourceStep, type BuyerSourceStepTiming } from './buyer-qualification';
import { controlledBrand, websiteGroupMaker, type BuyerGroupInput, type ControlLink } from './buyer-group';
import { ukLegalNameKey } from './registry-binding';
import { fetchSalesEvidencePage, type ExtractCompanyWebsiteStreamingInput } from './raw-http-extractor';
import { ukRegistrationNumber } from './website-registration';
import { withFetchDeadline, WebsiteDeadline } from './fetch-deadline';
import { isExecutionControlError } from '../../execution-limits/execution-control-error';

const ABOUT_PAGE = /(?:^|\/)(?:about(?:-us)?|company(?:-profile)?)(?:[./_-]|$)/iu;
// Leave time to return partial results before the caller's six-second deadline.
const COMPANY_PAGES_TIMEOUT_MS = 5_800;
const CONTROL_CHAIN_TIMEOUT_MS = 4_500;

export interface BuyerSourceCheck {
  readonly source: ExtractCompanyWebsiteStreamingInput;
  readonly name: string;
  readonly country: string | null;
  readonly number: string | null;
  readonly page?: CompanyOverviewPage;
  readonly verifyGroup: boolean;
  readonly fetchCompanyPages?: boolean;
  readonly early?: boolean;
  readonly onProgress?: (snapshot: () => BuyerSourceEvidence) => void;
  readonly reserveRegistry?: () => Promise<boolean>;
  readonly terms: readonly string[];
  readonly displayName?: string;
  readonly partnerBrands?: readonly string[];
  readonly products?: readonly string[];
  readonly summary?: string | null;
  readonly mayMatchUrl: (url: string) => Promise<boolean>;
}

type MeasureStep = <T>(step: BuyerSourceStep, read: () => Promise<T>) => Promise<T>;
type ControllerCheck = NonNullable<BuyerSourceEvidence['controllerCheck']>;

async function registryChain(input: BuyerSourceCheck, signal: AbortSignal, chain: ControlLink[], measure: MeasureStep):
  Promise<'identity_unverified' | 'no_unique_majority' | 'checked'> {
  const { source, name } = input;
  const invoke = (args: CompaniesHouseInput, requestSignal = signal) => source.broker.invoke<CompaniesHouseInput, CompaniesHouseOutput>(
    'companies_house.search', args, { workspaceId: source.workspaceId, runId: source.runId,
      correlationId: [source.runId, source.companyId, 'buyer', args.op,
        'companyNumber' in args ? args.companyNumber : 'name'].join(':'),
      purpose: 'discovery', signal: requestSignal, authorizeExternalAction: source.authorizeExternalAction,
      artifactSubject: { subjectType: 'company', subjectId: source.companyId } });
  let number = ukRegistrationNumber(input.number);
  if (!number) {
    if (!name || name.length > 160 || !isContactFreeText(name)) return 'identity_unverified';
    const result = await measure('registryName', () => withFetchDeadline(signal, input.early ? 2_000 : CONTROL_CHAIN_TIMEOUT_MS,
      lookupSignal => invoke({ op: 'search', query: name, limit: 5,
        ...(input.early ? { boundedRegistryDiscovery: true } : {}) }, lookupSignal)));
    signal.throwIfAborted();
    const matches = result.data.companies?.filter(c => c.companyStatus === 'active' && ukLegalNameKey(c.title) === ukLegalNameKey(name));
    if (matches?.length !== 1) return 'identity_unverified';
    number = ukRegistrationNumber(matches[0]!.companyNumber);
  }
  if (!number) return 'identity_unverified';
  const visited = new Set<string>();
  while (number && !visited.has(number) && chain.length < 2) {
    visited.add(number);
    const subjectNumber = number;
    const result = await measure(chain.length ? 'pscSecond' : 'pscFirst',
      () => invoke({ op: 'corporate_controllers', companyNumber: subjectNumber }));
    signal.throwIfAborted();
    const owners = result.data.corporateControllers;
    if (owners?.length !== 1 || !isContactFreeText(owners[0]!.name)) break;
    const owner = owners[0]!;
    const registrationNumber = ukRegistrationNumber(owner.registrationNumber);
    if (registrationNumber && visited.has(registrationNumber)) break;
    chain.push({ name: owner.name, quote: owner.name, country: 'GB', subjectNumber: number,
      ...(registrationNumber ? { registrationNumber } : {}),
      url: 'https://find-and-update.company-information.service.gov.uk/company/' + number + '/persons-with-significant-control',
      observedAt: result.provenance?.fetchedAt ?? new Date().toISOString() });
    number = registrationNumber;
  }
  return chain.length ? 'checked' : 'no_unique_majority';
}

/** At most two first-party page requests. Completed observations survive a deadline in either source. */
export async function checkBuyerSources(input: BuyerSourceCheck): Promise<BuyerSourceEvidence> {
  const { source, mayMatchUrl } = input;
  const pages: CompanyOverviewPage[] = [];
  const chain: ControlLink[] = [];
  const timings: Partial<Record<BuyerSourceStep, BuyerSourceStepTiming>> = {};
  const running = new Map<BuyerSourceStep, number>();
  const elapsed = (started: number) => Math.min(10_000, Math.round(performance.now() - started));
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
  let siteState: 'pending' | 'completed' | 'deadline' | 'unavailable' = 'pending';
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
    const locations = pages.flatMap(page => websiteLocationEvidence(page, source.domain, input.name));
    const branchFacts = pages.map(page => websitePurchasingEvidence(page, buyer));
    const independentPurchasing = branchFacts.some(fact => fact.independentPurchasing);
    const purchasingGroup = independentPurchasing ? undefined : branchFacts.find(fact => fact.purchasingGroup)?.purchasingGroup;
    const groupManufacturing = pages.map(page => websiteGroupMaker(page, buyer, input.terms, purchasingGroup, pages)).find(Boolean);
    const brand = controlledBrand(buyer, chain, input.terms);
    return {
      status: websiteCheck === 'deadline' || registry === 'deadline' ? 'deadline'
        : locations.length || purchasingGroup || groupManufacturing || chain.length ? 'verified'
        : !pages.length || groupCheckUnavailable ? 'unavailable' : 'no_evidence',
      locations, purchasingGroup, independentPurchasing, groupManufacturing, groupCheckUnavailable,
      websitePages: pages.map(page => ({ url: page.url, observedAt: page.fetchedAt })), websiteCheck, controllerCheck: registry,
      ...(chain.length ? { controlChain: [...chain] } : {}), ...(brand ? { controlledBrand: brand } : {}),
      timings: {
        ...timings,
        ...Object.fromEntries([...running].map(([step, at]) => [step, { ms: elapsed(at), state: 'deadline' }])),
        resolve: { ms: elapsed(started), state: 'completed' },
      },
    };
  }

  input.onProgress?.(snapshot);
  const site = withFetchDeadline(source.signal, input.early ? 8_000 : COMPANY_PAGES_TIMEOUT_MS, async signal => {
    const retained = input.page;
    if (retained && companyWebsiteSource(retained.url, source.domain) &&
        await measure('retainedPage', () => mayMatchUrl(retained.url))) {
      signal.throwIfAborted();
      pages.push(retained);
    }
    if (input.fetchCompanyPages === false && pages.length) return;
    const scoped = { ...source, signal };
    const homeUrl = companyWebsiteSource(source.homepageUrl, source.domain) ?? 'https://' + source.domain + '/';
    const home = await measure('home', () => fetchSalesEvidencePage(scoped, homeUrl, mayMatchUrl, 'home'));
    signal.throwIfAborted();
    if (home) { pages.push(home); fetched = true; }
    if (!input.verifyGroup && home) return;
    const aboutUrl = home?.links.find(link => companyWebsiteSource(link.url, source.domain) &&
      ABOUT_PAGE.test(new URL(link.url).pathname))?.url ?? 'https://' + source.domain + '/about-us/';
    const about = await measure('secondaryPage', () => fetchSalesEvidencePage(scoped, aboutUrl, mayMatchUrl, 'about'));
    signal.throwIfAborted();
    if (about) { pages.push(about); fetched = true; }
  }).then(() => { siteState = 'completed'; }, (error: unknown) => {
    siteState = error instanceof WebsiteDeadline ? 'deadline' : 'unavailable';
    throw error;
  });

  const registry = withFetchDeadline(source.signal, input.early ? 8_500 : CONTROL_CHAIN_TIMEOUT_MS, async signal => {
    if (controllerCheck === 'not_requested') return;
    if (input.reserveRegistry && !await measure('registryReservation', input.reserveRegistry)) {
      controllerCheck = 'limit';
      return;
    }
    signal.throwIfAborted();
    controllerCheck = await registryChain(input, signal, chain, measure);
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
