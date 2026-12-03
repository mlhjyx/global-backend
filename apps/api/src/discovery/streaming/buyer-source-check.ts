import { normalizeCountryValue } from '../company-normalization';
import { hasProductTerm } from '../product-intent';
import { isContactFreeText } from '../raw-source-provider-normalizer';
import { companyWebsiteSource, type CompanyOverviewPage } from '../website-profile/company-overview';
import type { CompaniesHouseInput, CompaniesHouseOutput } from '../../tools/source-tools';
import { websiteLocationEvidence, websitePurchasingEvidence, type BuyerSourceEvidence } from './buyer-qualification';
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

interface BuyerSourceCheck {
  readonly source: ExtractCompanyWebsiteStreamingInput;
  readonly name: string;
  readonly country: string | null;
  readonly number: string | null;
  readonly page?: CompanyOverviewPage;
  readonly verifyGroup: boolean;
  readonly fetchCompanyPages?: boolean;
  readonly reserveRegistry?: () => Promise<boolean>;
  readonly terms: readonly string[];
  readonly displayName?: string;
  readonly partnerBrands?: readonly string[];
  readonly products?: readonly string[];
  readonly summary?: string | null;
  readonly mayMatchUrl: (url: string) => Promise<boolean>;
}

async function registryChain(input: BuyerSourceCheck, signal: AbortSignal, chain: ControlLink[]):
  Promise<'identity_unverified' | 'no_unique_majority' | 'checked'> {
  const { source, name } = input;
  const invoke = (args: CompaniesHouseInput) => source.broker.invoke<CompaniesHouseInput, CompaniesHouseOutput>(
    'companies_house.search', args, { workspaceId: source.workspaceId, runId: source.runId,
      correlationId: [source.runId, source.companyId, 'buyer', args.op,
        'companyNumber' in args ? args.companyNumber : 'name'].join(':'),
      purpose: 'discovery', signal, authorizeExternalAction: source.authorizeExternalAction,
      artifactSubject: { subjectType: 'company', subjectId: source.companyId } });
  let number = ukRegistrationNumber(input.number);
  if (!number) {
    if (!name || name.length > 160 || !isContactFreeText(name)) return 'identity_unverified';
    const result = await invoke({ op: 'search', query: name, limit: 5 });
    const matches = result.data.companies?.filter(c => c.companyStatus === 'active' && ukLegalNameKey(c.title) === ukLegalNameKey(name));
    if (matches?.length !== 1) return 'identity_unverified';
    number = ukRegistrationNumber(matches[0]!.companyNumber);
  }
  if (!number) return 'identity_unverified';
  const visited = new Set<string>();
  while (number && !visited.has(number) && chain.length < 2) {
    visited.add(number);
    const result = await invoke({ op: 'corporate_controllers', companyNumber: number });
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

/** At most two first-party pages. Keep observations for audit when the optional check expires. */
export async function checkBuyerSources(input: BuyerSourceCheck): Promise<BuyerSourceEvidence> {
  const { source, mayMatchUrl } = input;
  const pages: CompanyOverviewPage[] = input.page && companyWebsiteSource(input.page.url, source.domain) &&
    await mayMatchUrl(input.page.url) ? [input.page] : [];
  const chain: ControlLink[] = [];
  let fetched = false;
  let controllerCheck: BuyerSourceEvidence['controllerCheck'] = 'not_requested';
  const [site, registry] = await Promise.allSettled([
    withFetchDeadline(source.signal, COMPANY_PAGES_TIMEOUT_MS, async signal => {
      if (input.fetchCompanyPages === false && pages.length) return;
      const scoped = { ...source, signal };
      const homeUrl = companyWebsiteSource(source.homepageUrl, source.domain) ?? 'https://' + source.domain + '/';
      const home = await fetchSalesEvidencePage(scoped, homeUrl, mayMatchUrl, 'home');
      if (home) { pages.push(home); fetched = true; }
      if (!input.verifyGroup && home) return;
      const aboutUrl = home?.links.find(link => companyWebsiteSource(link.url, source.domain) &&
        ABOUT_PAGE.test(new URL(link.url).pathname))?.url ?? 'https://' + source.domain + '/about-us/';
      const about = await fetchSalesEvidencePage(scoped, aboutUrl, mayMatchUrl, 'about');
      if (about) { pages.push(about); fetched = true; }
    }),
    withFetchDeadline(source.signal, CONTROL_CHAIN_TIMEOUT_MS, async signal => {
      if (!input.verifyGroup || normalizeCountryValue(input.country) !== 'GB') return;
      if (input.reserveRegistry && !await input.reserveRegistry()) { controllerCheck = 'limit'; return; }
      signal.throwIfAborted();
      controllerCheck = await registryChain(input, signal, chain);
    }),
  ]);
  source.signal?.throwIfAborted();
  for (const result of [site, registry]) {
    if (result.status === 'rejected' && isExecutionControlError(result.reason)) throw result.reason;
  }
  const siteExpired = site.status === 'rejected' && site.reason instanceof WebsiteDeadline;
  const registryExpired = registry.status === 'rejected' && registry.reason instanceof WebsiteDeadline;
  const audit: Pick<BuyerSourceEvidence, 'websitePages' | 'websiteCheck' | 'controllerCheck'> = {
    websitePages: pages.map(page => ({ url: page.url, observedAt: page.fetchedAt })),
    websiteCheck: siteExpired ? 'deadline' : fetched ? 'fetched' : pages.length ? 'retained' : 'unavailable',
    controllerCheck: registryExpired ? 'deadline' : registry.status === 'rejected' ? 'unavailable' : controllerCheck,
  };
  if (siteExpired || registryExpired) return { status: 'deadline', ...audit };
  const groupCheckUnavailable = input.verifyGroup && (registry.status === 'rejected' || site.status === 'rejected');
  const buyer: BuyerGroupInput = { ...input, domain: source.domain,
    products: [...input.products ?? [], ...input.terms.filter(term => pages.some(page => hasProductTerm(page.text, [term])))],
  };
  const locations = pages.flatMap(page => websiteLocationEvidence(page, source.domain, input.name));
  const branchFacts = pages.map(page => websitePurchasingEvidence(page, buyer));
  const independentPurchasing = branchFacts.some(fact => fact.independentPurchasing);
  const purchasingGroup = independentPurchasing ? undefined : branchFacts.find(fact => fact.purchasingGroup)?.purchasingGroup;
  const groupManufacturing = pages.map(page => websiteGroupMaker(page, buyer, input.terms, purchasingGroup, pages)).find(Boolean);
  const brand = controlledBrand(buyer, chain, input.terms);
  return { status: locations.length || purchasingGroup || groupManufacturing || chain.length ? 'verified'
      : !pages.length || groupCheckUnavailable ? 'unavailable' : 'no_evidence',
    locations, purchasingGroup, independentPurchasing, groupManufacturing, groupCheckUnavailable,
    ...audit,
    ...(chain.length ? { controlChain: [...chain] } : {}), ...(brand ? { controlledBrand: brand } : {}) };
}
