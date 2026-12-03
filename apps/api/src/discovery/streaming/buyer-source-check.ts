import { normalizeCountryValue } from '../company-normalization';
import { normalizeCompanyName, normalizeDomain } from '../identity';
import { isContactFreeText } from '../raw-source-provider-normalizer';
import { companyWebsiteSource, type CompanyOverviewPage } from '../website-profile/company-overview';
import type { SearxngSearchOutput } from '../../tools/builtin-tools';
import type { CompaniesHouseInput, CompaniesHouseOutput } from '../../tools/source-tools';
import {
  companyGroupManufacturing, websiteLocationEvidence, websitePurchasingEvidence, websiteRegistrationNumber,
  type BuyerSourceEvidence,
} from './buyer-qualification';
import { fetchSalesEvidencePage, type ExtractCompanyWebsiteStreamingInput } from './raw-http-extractor';
import { ukRegistrationNumber } from './website-registration';

const ABOUT_PAGE = /(?:^|\/)(?:about(?:-us)?|company(?:-profile)?)(?:[./_-]|$)/iu;
const GROUP_PAGE = /(?:about|history|company-profile|our-company|group)/iu;

interface BuyerSourceCheck {
  readonly source: ExtractCompanyWebsiteStreamingInput;
  readonly name: string;
  readonly country: string | null;
  readonly number: string | null;
  readonly page?: CompanyOverviewPage;
  readonly verifyGroup: boolean;
  readonly terms: readonly string[];
  readonly mayMatchUrl: (url: string) => Promise<boolean>;
}

function context(source: ExtractCompanyWebsiteStreamingInput, operation: string) {
  return { workspaceId: source.workspaceId, runId: source.runId,
    correlationId: source.runId + ':' + source.companyId + ':buyer-' + operation,
    purpose: 'discovery' as const, signal: source.signal, authorizeExternalAction: source.authorizeExternalAction,
    artifactSubject: { subjectType: 'company' as const, subjectId: source.companyId } };
}

async function registryController(input: BuyerSourceCheck): Promise<{ name: string; url: string } | undefined> {
  const { source, name } = input;
  let number = input.number ?? websiteRegistrationNumber(input.page ? [input.page] : []);
  if (!number) {
    const result = await source.broker.invoke<CompaniesHouseInput, CompaniesHouseOutput>(
      'companies_house.search', { op: 'search', query: name, limit: 5 }, context(source, 'register'));
    const matches = (result.data.companies ?? []).filter(company => company.companyStatus === 'active' &&
      normalizeCompanyName(company.title) === normalizeCompanyName(name));
    if (matches.length !== 1) return undefined;
    number = ukRegistrationNumber(matches[0]!.companyNumber) ?? undefined;
  }
  if (!number) return undefined;
  const result = await source.broker.invoke<CompaniesHouseInput, CompaniesHouseOutput>(
    'companies_house.search', { op: 'corporate_controllers', companyNumber: number }, context(source, 'controller'));
  const controller = result.data.corporateControllers?.[0];
  return controller && isContactFreeText(controller.name) ? { name: controller.name,
    url: 'https://find-and-update.company-information.service.gov.uk/company/' + number + '/persons-with-significant-control' } : undefined;
}

async function lookupManufacturerGroup(input: BuyerSourceCheck): Promise<BuyerSourceEvidence['groupManufacturing']> {
  const { source, name, terms, mayMatchUrl } = input;
  if (!input.verifyGroup || !terms.length || name.length > 160 || !isContactFreeText(name)) return undefined;
  const controller = normalizeCountryValue(input.country) === 'GB' ? await registryController(input) : undefined;
  const words = normalizeCompanyName(controller?.name ?? name).split(' ').filter(word => word.length >= 3);
  if (!words.length) return undefined;
  const q = '"' + words[0] + '" ' + words.slice(1, 4).join(' ') + ' (manufacturer OR subsidiary OR "company profile")';
  const result = await source.broker.invoke<{ q: string; pages: number }, SearxngSearchOutput>(
    'searxng.search', { q, pages: 1 }, context(source, 'manufacturer-group'));
  const hit = result.data.results.find(({ url, title }) => {
    const parsed = URL.parse(url);
    const host = normalizeDomain(parsed?.hostname);
    return parsed?.protocol === 'https:' && host && host !== source.domain &&
      GROUP_PAGE.test(parsed.pathname) && (title ? normalizeCompanyName(title).split(' ') : [])
        .some(word => words.some(nameWord => word === nameWord)) &&
      words.some(word => host.split(/[.-]/u).some(part => part.startsWith(word)));
  });
  if (!hit) return undefined;
  const groupDomain = normalizeDomain(hit.url)!;
  const page = await fetchSalesEvidencePage({ ...source, domain: groupDomain }, hit.url, mayMatchUrl);
  if (!page) return undefined;
  return companyGroupManufacturing(page, name, terms, controller && {
    name: controller.name, relationship: { url: controller.url, quote: controller.name, observedAt: page.fetchedAt },
  }) ?? companyGroupManufacturing(page, name, terms);
}

/** Fetch company-level pages through the existing authorised broker, under the caller's deadline. */
export async function checkBuyerSources(input: BuyerSourceCheck): Promise<BuyerSourceEvidence> {
  const { source, mayMatchUrl } = input;
  const company = { name: input.name, domain: source.domain, country: input.country };
  const homepageUrl = companyWebsiteSource(source.homepageUrl, source.domain) ?? 'https://' + source.domain + '/';
  const homepage = await fetchSalesEvidencePage(source, homepageUrl, mayMatchUrl, true);
  const aboutUrl = homepage?.links.find(link => companyWebsiteSource(link.url, source.domain) &&
    ABOUT_PAGE.test(new URL(link.url).pathname))?.url ?? 'https://' + source.domain + '/about-us/';
  const [aboutResult, groupResult] = await Promise.allSettled([
    fetchSalesEvidencePage(source, aboutUrl, mayMatchUrl),
    lookupManufacturerGroup({ ...input, page: homepage ?? input.page }),
  ]);
  source.signal?.throwIfAborted();
  const groupManufacturing = groupResult.status === 'fulfilled' ? groupResult.value : undefined;
  const groupCheckUnavailable = input.verifyGroup && groupResult.status === 'rejected';
  const pages = [homepage, aboutResult.status === 'fulfilled' ? aboutResult.value : null, input.page]
    .filter((page): page is CompanyOverviewPage => Boolean(page));
  const locations = pages.flatMap(page => websiteLocationEvidence(page, source.domain, input.name));
  const branchFacts = pages.map(page => websitePurchasingEvidence(page, company));
  const independentPurchasing = branchFacts.some(fact => fact.independentPurchasing);
  const purchasingGroup = independentPurchasing ? undefined : branchFacts.find(fact => fact.purchasingGroup)?.purchasingGroup;
  return {
    status: locations.length || purchasingGroup || groupManufacturing ? 'verified'
      : !pages.length || groupCheckUnavailable ? 'unavailable' : 'no_evidence',
    locations, purchasingGroup, independentPurchasing, groupManufacturing, groupCheckUnavailable,
  };
}
