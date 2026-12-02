import type { WebsiteSalesEvidence } from '../../shared-facts/website-sales-evidence';
import { captureSalesEvidence } from '../../shared-facts/website-sales-evidence';
import type { SearxngSearchOutput } from '../../tools/builtin-tools';
import { BudgetExceededError, BudgetOperationReplayError } from '../../tools/budget-store';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import { companyWebsiteSource, extractCompanyWebsiteOverview, type CompanyOverviewPage } from '../website-profile/company-overview';
import { salesPageHash } from '../../shared-facts/website-sales-evidence';
import { scrubModelInputText } from './objective-company-extractor';
import { hasProductTerm } from '../product-intent';
import { isContactFreeText } from '../raw-source-provider-normalizer';
import { fetchSalesEvidencePage, type ExtractCompanyWebsiteStreamingInput } from './raw-http-extractor';
import { withFetchDeadline, WebsiteDeadline } from './fetch-deadline';
import type { ObjectiveCompanyProfile } from './shared-pool-recall.port';
import type { FitV3IcpContext } from './fit-v3';
import { buildSharedPoolRecallQueryFromIcp } from './streaming-l0-shared-recall';

export type FitEvidenceSource = 'current_page' | 'shared_profile' | 'historical_verified' | 'targeted_search';
export interface FitCitation extends WebsiteSalesEvidence {
  source: FitEvidenceSource;
  tenantOnly?: true;
}
export interface SalesSearchOutcome {
  status: 'verified' | 'no_evidence' | 'unavailable' | 'limit' | 'no_product';
  query?: string;
  hitUrl?: string;
  evidence: WebsiteSalesEvidence[];
}

export function salesVocabulary(p: ObjectiveCompanyProfile): string[] {
  return [...p.partnerBrands, ...p.productTags, ...(p.legalName ? [p.legalName] : [])];
}

export function fitProductTerms(icp: FitV3IcpContext): readonly string[] {
  return buildSharedPoolRecallQueryFromIcp(icp, 1).productTags ?? [];
}

export function relevantSalesEvidence(evidence: readonly WebsiteSalesEvidence[], terms: readonly string[]): WebsiteSalesEvidence[] {
  return evidence.filter(item => hasProductTerm(item.quote, terms) ||
    item.products?.some(product => hasProductTerm(product, terms)));
}

/** Same-tenant model input only. Retain the whole sourced statement, including qualifiers and negation. */
export function tenantSalesStatements(page: CompanyOverviewPage, domain: string, terms: readonly string[]): WebsiteSalesEvidence[] {
  if (!companyWebsiteSource(page.url, domain)) return [];
  const commercial = /\b(?:distribut(?:ors?|ion)|dealers?|stockists?|authorized|authorised|suppliers?|suppl(?:y|ies|ying)|sell(?:s|ing)?|sales?|buy|add to (?:cart|basket)|in stock|händler|vertrieb|verkauf|distributeurs?|revendeurs?|vente|distribuidores?|distribuidor(?:a|es)?|distribuidores? oficiales?|venta|ventas|distributori|distributore|rivenditor[ei]|vendita|distribuidores? oficiais|venda|vendas|verkoop|wederverkopers?)\b|经销|代理|在售/iu;
  const pageHash = salesPageHash(page.text);
  const sentences = page.text.split(/(?<=[.!?])\s+|[\r\n]+/u);
  const statements = [...sentences];
  // A supplier often names the activity and identifies the product in the next
  // sentence. Keep both complete adjacent sentences so the judge sees their context.
  for (let i = 1; i < sentences.length; i++) {
    const before = sentences[i - 1]!;
    const after = sentences[i]!;
    if (before.length + after.length < 360 && commercial.test(before) && !hasProductTerm(before, terms) &&
        hasProductTerm(after, terms)) statements.push(before + ' ' + after);
  }
  // An online shop often renders a product title, price and purchase button without
  // punctuation. Capture that contiguous card only, independent of the surrounding menu.
  for (const match of page.text.matchAll(/(?:^|add to (?:cart|basket)\s+)([^£$€<>]{6,150}?[£$€]\s*\d[\d,.]*(?:(?!add to (?:cart|basket))[^<>]){0,70}?add to (?:cart|basket))/giu)) {
    statements.push(match[1]!.trim());
  }
  const verificationPage = { ...page, text: page.text.normalize('NFKC').replace(/\s+/gu, ' ').trim() };
  return statements.flatMap(statement => {
    const quote = statement.trim();
    if (quote.length > 360 || !commercial.test(quote) || !hasProductTerm(quote, terms) ||
        scrubModelInputText(quote) !== quote) return [];
    // Same publication-text filter as the company overview and an exact original span.
    const verified = extractCompanyWebsiteOverview({ description: quote }, verificationPage);
    return verified?.description ? [{ url: page.url, quote: verified.description, pageHash, observedAt: page.fetchedAt }] : [];
  }).slice(0, 3);
}

export async function confirmSalesPage(input: ExtractCompanyWebsiteStreamingInput, proof: WebsiteSalesEvidence,
  mayMatchUrl: (url: string) => Promise<boolean>): Promise<boolean> {
  if (!await mayMatchUrl(proof.url)) return false;
  try {
    const page = await withFetchDeadline(input.signal, 12_000,
      signal => fetchSalesEvidencePage({ ...input, signal }, proof.url, mayMatchUrl));
    return Boolean(page && page.url === proof.url && salesPageHash(page.text) === proof.pageHash);
  } catch (error) {
    input.signal?.throwIfAborted();
    if (isExecutionControlError(error) || error instanceof BudgetExceededError || error instanceof BudgetOperationReplayError) throw error;
    return false;
  }
}

/** Compare same-site page paths across www aliases and customary trailing slashes. */
function salesHitPath(url: string, domain: string): string | null {
  if (!companyWebsiteSource(url, domain)) return null;
  return decodeURIComponent(new URL(url).pathname).replace(/\/+$/u, '');
}

export async function searchSalesEvidence(input: ExtractCompanyWebsiteStreamingInput, p: ObjectiveCompanyProfile,
  icp: FitV3IcpContext, reserve: () => Promise<boolean>, mayMatchUrl: (url: string) => Promise<boolean>,
  usedUrls: readonly string[] = []): Promise<SalesSearchOutcome> {
  const terms = fitProductTerms(icp);
  const eligible = terms.filter(term => term.trim() && term.length <= 80 && isContactFreeText(term));
  const localized = eligible.filter(term => /^[a-z0-9][a-z0-9 -]+$/iu.test(term));
  const product = (localized.length ? localized : eligible).sort((a, b) => a.length - b.length)[0];
  if (!product) return { status: 'no_product', evidence: [] };
  const query = `site:${p.domain} ${product} (distributor OR dealer OR authorised OR supplier)`;
  if (!await reserve()) return { status: 'limit', evidence: [] };
  let hitUrl: string | undefined;
  try {
    return await withFetchDeadline(input.signal, 16_000, async signal => {
      const response = await input.broker.invoke<{ q: string; summaryDomain: string; pages: number }, SearxngSearchOutput>(
        'searxng.search', { q: query, summaryDomain: p.domain, pages: 1 }, {
          workspaceId: input.workspaceId, runId: input.runId, correlationId: input.runId + ':' + input.companyId + ':fit-role-search',
          taskContractId: 'discovery.extract_company', purpose: 'discovery', signal,
          artifactSubject: { subjectType: 'company', subjectId: input.companyId }, authorizeExternalAction: input.authorizeExternalAction,
        });
      const used = new Set(usedUrls.map(url => salesHitPath(url, p.domain)));
      const newSalesPage = (url: string) => {
        const path = salesHitPath(url, p.domain);
        return Boolean(path && !used.has(path) && !/(?:^|\/)index(?:\.[^/]*)?$/iu.test(path) &&
          !/\b(?:people|staff|team|authors?|profiles?|contacts?|contactus)\b/iu.test(path.replace(/_/gu, '-')));
      };
      const hit = response.data.results.find(result => newSalesPage(result.url));
      if (!hit) return { status: 'no_evidence', query, evidence: [] };
      hitUrl = hit.url;
      const allowed = async (url: string) => newSalesPage(url) && await mayMatchUrl(url);
      if (!await allowed(hit.url)) return { status: 'unavailable', query, evidence: [] };
      const page = await fetchSalesEvidencePage({ ...input, signal }, hit.url, allowed);
      if (!page) return { status: 'unavailable', query, hitUrl, evidence: [] };
      const evidence = relevantSalesEvidence(captureSalesEvidence(page, p.domain, salesVocabulary(p), p.productTags), terms);
      const tenantEvidence = tenantSalesStatements(page, p.domain, terms)
        .filter(item => !evidence.some(shared => shared.quote === item.quote));
      return { status: evidence.length || tenantEvidence.length ? 'verified' : 'no_evidence', query, hitUrl: page.url, evidence: [...evidence, ...tenantEvidence] };
    });
  } catch (error) {
    input.signal?.throwIfAborted();
    if (!(error instanceof WebsiteDeadline) && (isExecutionControlError(error) ||
      error instanceof BudgetExceededError || error instanceof BudgetOperationReplayError)) throw error;
    return { status: 'unavailable', query, hitUrl, evidence: [] };
  }
}
