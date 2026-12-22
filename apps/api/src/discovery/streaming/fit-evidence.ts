import { evidenceBlocksEnabled } from '../../adapters/page-evidence-blocks';
import { scrubPiiKeepingTaxIds } from '../../common/pii-scrub';
import { verifiedBuyerProofFor } from '../buyer-verification';
import { fitRequirements } from './fit-product-requirements';
import { searchMarketForCountry, type SearchMarket } from '../search-localization';
import { setTimeout as delay } from 'node:timers/promises';
import type { WebsiteSalesEvidence } from '../../shared-facts/website-sales-evidence';
import { captureSalesEvidence } from '../../shared-facts/website-sales-evidence';
import type { SearxngSearchOutput } from '../../tools/builtin-tools';
import { SearxngLookupUnavailable } from '../../adapters/searxng';
import { BudgetExceededError, BudgetOperationReplayError } from '../../tools/budget-store';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import { companyWebsiteSource, extractCompanyWebsiteOverview, type CompanyOverviewPage } from '../website-profile/company-overview';
import { currentSalesObservation, salesPageHash } from '../../shared-facts/website-sales-evidence';
import { scrubModelInputText } from './objective-company-extractor';
import { directProductTerms, hasProductTerm, normalizeProductSearchText, productTerms, readProductIntent } from '../product-intent';
import { channelWeak, dependentSupply, supportsTargetSale } from './buyer-qualification';
import { isContactFreeText } from '../raw-source-provider-normalizer';
import { fetchSalesEvidencePage, type ExtractCompanyWebsiteStreamingInput } from './raw-http-extractor';
import {
  collectVerifiedWebOrigins,
  getCompanyWebOriginReadView,
  selectCompanyWebOriginEntry,
} from '../web-origin';
import { withFetchDeadline } from './fetch-deadline';
import type { ObjectiveCompanyProfile } from './shared-pool-recall.port';
import type { FitV3IcpContext, FitV3Result } from './fit-v3';
import { firstPartySalesLink, isShopLink, productCatalogNouns, productPageScore, salesCatalogPriority, sameCompanyShop, type SalesPageLink } from './sales-page-links';
import { buildSharedPoolRecallQueryFromIcp } from './streaming-l0-shared-recall';

export type FitEvidenceSource = 'current_page' | 'shared_profile' | 'historical_verified' | 'targeted_search' | 'verified_shop';
interface TenantSalesEvidence extends WebsiteSalesEvidence {
  readonly catalogueCategory?: { readonly noun: string; readonly definition: string };
}

export interface FitCitation extends TenantSalesEvidence {
  source: FitEvidenceSource;
  tenantOnly?: true;
}
export interface SalesSearchOutcome {
  status: 'verified' | 'no_evidence' | 'unavailable' | 'limit' | 'no_product';
  query?: string;
  hitUrl?: string;
  evidence: TenantSalesEvidence[];
  page?: CompanyOverviewPage;
  verifiedShop?: true;
}

const canonicalExcerpt = (text: string) => text.normalize('NFKC').replace(/\s+/gu, ' ').trim();

// A page's full text remains the original for locating and hashing. The
// reader and every citation path share the same permitted sales excerpt.
export function salesExcerpt(page: CompanyOverviewPage): string {
  const blocks = evidenceBlocksEnabled() ? page.pageEvidence?.blocks : undefined;
  const source = blocks ? [...new Set(blocks.filter(({ kind }) => kind === 'product' || kind === 'distribution')
    .map(({ text }) => text))].join('\n') : page.text;
  return scrubPiiKeepingTaxIds(source).normalize('NFKC').split(/[\r\n]+/u)
    .map(canonicalExcerpt).filter(Boolean).join('\n').slice(0, 8_000);
}

export function citationOnPage(page: CompanyOverviewPage) {
  if (!currentSalesObservation(page.fetchedAt)) return () => false;
  const original = canonicalExcerpt(page.text);
  const admitted = canonicalExcerpt(salesExcerpt(page));
  const hash = salesPageHash(page.text);
  return (item: TenantSalesEvidence) => {
    if (item.url !== page.url || item.observedAt !== page.fetchedAt || item.pageHash !== hash) return false;
    const present = (value: string) => {
      const text = canonicalExcerpt(value);
      return !!text && original.includes(text) && admitted.includes(text);
    };
    return present(item.quote) && (!item.catalogueCategory || present(item.catalogueCategory.definition));
  };
}

// Keep provenance from a separate approved source, but never let an
// earlier quotation override a capture of the same URL. Prepare each
// current page at most once regardless of how many quotes refer to it.
export function admittedCitations(citations: readonly FitCitation[], pages: readonly CompanyOverviewPage[] = []) {
  const checks = new Map<string, ReturnType<typeof citationOnPage>>();
  return citations.filter(citation => {
    const page = pages.find(item => item.url === citation.url);
    if (!page) return true;
    const check = checks.get(page.url) ?? citationOnPage(page);
    checks.set(page.url, check);
    return check(citation);
  });
}

export function salesVocabulary(p: ObjectiveCompanyProfile): string[] {
  return [...p.partnerBrands, ...p.productTags, ...(p.legalName ? [p.legalName] : [])];
}

export function fitProductTerms(icp: FitV3IcpContext): readonly string[] {
  const tags = buildSharedPoolRecallQueryFromIcp(icp, 1).productTags ?? [];
  const targets = fitRequirements(icp.companyAttributes).flatMap(row => [row.targetCategory, ...row.acceptableAlternatives]);
  return targets.length ? [...new Set([...targets, ...tags])] : tags;
}

/** An approved product phrase can include a specification absent from a genuine reseller's catalogue. */
export function qualificationProductTerms(icp: FitV3IcpContext): readonly string[] {
  const direct = fitProductTerms(icp);
  const englishWords = (text: string) => text.match(/[a-z]+(?:-[a-z]+)*/giu) ?? [];
  const singular = (text: string) => text.replace(/([a-z]{3}[^s])s$/iu, '$1');
  const nouns = new Set(direct.map(term => singular(englishWords(term).at(-1) ?? '').toLowerCase()));
  const families = direct.flatMap(term => {
    const parts = englishWords(term);
    if (parts.length < 3 || !/^[a-z][a-z -]+$/iu.test(term)) return [];
    const tail = parts.slice(parts.length >= 5 ? -3 : -2).join(' ');
    return [tail, term.replace(/^[a-z]+(?:-[a-z]+)+\s+/iu, '')];
  });
  const attributes = icp.companyAttributes as { keywords?: unknown } | null;
  const supplied = productTerms(attributes?.keywords).filter(term => {
    const words = englishWords(term);
    return words.length >= 2 && nouns.has(singular(words.at(-1)!).toLowerCase());
  });
  const terms = [...direct, ...families, ...supplied];
  return [...new Set([...terms, ...terms.map(singular)])];
}

export function relevantSalesEvidence(evidence: readonly WebsiteSalesEvidence[], terms: readonly string[]): WebsiteSalesEvidence[] {
  return evidence.filter(item => hasProductTerm(item.quote, terms) ||
    item.products?.some(product => hasProductTerm(product, terms)));
}

const ORDER_ITEM = /\b(?:add to (?:cart|basket)|buy now|order online)\b/iu;
const ITEM_PRICE = /(?:[£$€]|&(?:pound|euro|dollar);)\s*\d/iu;
const DEALER_DECLARATION = /\b(?:authori[sz]ed|appointed) (?:(?:value|channel|trade) )?(?:provider|distributor|dealer|reseller)\b/iu;
const CATALOGUE_PATH = /\/(?:product(?:s|-category)?|shop|collections?|catalog(?:ue)?s?)(?:\/|$)/iu;
const CATALOGUE_ACTION = /\b(?:view (?:all )?products?|get a quote|request a quote|buy now|add to (?:cart|basket))\b/iu;

export function hasDistributorCatalogue(
  pages: readonly CompanyOverviewPage[],
  domain: string,
  terms: readonly string[],
  verifiedOrigins?: readonly string[],
): boolean {
  const originals = pages.filter(page => companyWebsiteSource(page.url, domain, verifiedOrigins));
  const official = originals.map(page => ({ ...page, text: salesExcerpt(page) }));
  if (!official.some(page => DEALER_DECLARATION.test(page.text))) return false;
  const catalogues = official.filter(page => CATALOGUE_PATH.test(new URL(page.url).pathname) &&
    CATALOGUE_ACTION.test(page.text));
  // A listing and its supply conditions may use different inflections
  // or a shorter family phrase. A generic listing cannot disambiguate a
  // restricted subtype. Do not infer a relationship from a shared noun.
  const normalized = new Set(terms.map(normalizeProductSearchText).filter(Boolean));
  // hasProductTerm already matches plural text from the singular, but not vice versa.
  const phrases = [...normalized].filter(term => !term.endsWith('s') || !normalized.has(term.slice(0, -1)));
  return phrases.some(term => {
    if (!catalogues.some(page => hasProductTerm(page.text, [term]))) return false;
    const related = phrases.filter(other => hasProductTerm(term, [other]) || hasProductTerm(other, [term]));
    // Resolve overlapping names inside a clause. Never alter the page
    // before locating its subjects, predicates and supply conditions.
    const siblings = phrases.filter(other => !related.includes(other) && hasProductTerm(other, related));
    const patterns = siblings.map(other => new RegExp(
      String.raw`(?<![\p{L}\p{N}\p{M}])` + other.replaceAll(' ', String.raw`[^\p{L}\p{N}\p{M}.!?;]+`) +
      String.raw`s?(?![\p{L}\p{N}\p{M}])`, 'giu'));
    return !originals.some(page => dependentSupply(page.text, related, clause =>
      patterns.reduce((parts, pattern) => parts.flatMap(part => part.split(pattern)), [clause])
        .some(part => hasProductTerm(part, related))));
  });
}

/** Same-tenant model input only. Retain the whole sourced statement, including qualifiers and negation. */
export function tenantSalesStatements(
  page: CompanyOverviewPage,
  domain: string,
  terms: readonly string[],
  verifiedOrigins?: readonly string[],
): TenantSalesEvidence[] {
  if (!companyWebsiteSource(page.url, domain, verifiedOrigins)) return [];
  const commercial = /\b(?:distribut(?:ors?|ion)|dealers?|stockists?|authorized|authorised|suppliers?|(?:in|out of) stock|suppl(?:y|ies|ying)|sell(?:s|ing)?|sales?|buy|view product|sold out|add to (?:cart|basket)|in stock|händler|vertrieb|verkauf|distributeurs?|revendeurs?|vente|distribuidores?|distribuidor(?:a|es)?|distribuidores? oficiales?|venta|ventas|distributori|distributore|rivenditor[ei]|vendita|distribuidores? oficiais|venda|vendas|verkoop|wederverkopers?)\b|经销|代理|在售/iu;
  const pageHash = salesPageHash(page.text);
  const sentences = page.text.split(/(?<=[.!?])\s+|[\r\n]+/u);
  const statements = [...sentences];
  const cards: TenantSalesEvidence[] = [];
  const verificationPage = { ...page, text: page.text.normalize('NFKC').replace(/\s+/gu, ' ').trim() };
  const definition = sentences.flatMap(sentence => {
    const match = /\b(?:type|kind) of (?:a |an |the )?([a-z -]{5,60}?) (?:is|are) (.*)$/iu.exec(sentence.trim());
    if (!match || !hasProductTerm(match[2]!, terms) || sentence.length > 240 ||
        scrubModelInputText(sentence) !== sentence) return [];
    const noun = match[1]!.trim().split(/\s+/u).at(-1);
    return noun && noun.length >= 6 ? [{ noun, definition: sentence.trim() }] : [];
  })[0];
  for (const [i, sentence] of sentences.entries()) {
    if (!ORDER_ITEM.test(sentence)) continue;
    for (let width = Math.min(i + 1, 5); width >= 2; width--) {
      const quote = sentences.slice(i - width + 1, i + 1).join(' ').trim();
      if (quote.length > 360 || !ITEM_PRICE.test(quote) || scrubModelInputText(quote) !== quote) continue;
      const category = hasProductTerm(quote, terms) ? undefined : definition;
      if (category ? !hasProductTerm(quote, [category.noun]) : !hasProductTerm(quote, terms)) continue;
      const verified = extractCompanyWebsiteOverview({ description: quote }, verificationPage);
      if (!verified?.description) continue;
      cards.push({ url: page.url, quote: verified.description, pageHash, observedAt: page.fetchedAt,
        ...(category ? { catalogueCategory: category } : {}) });
      break;
    }
    if (cards.length >= 3) break;
  }
  const catalogTerms = productPageScore({ url: page.url, label: '' }, terms, true) >= 2 &&
    hasProductTerm(page.text, terms) ? productCatalogNouns(terms) : [];
  const cardTerms = [...terms, ...catalogTerms];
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
  for (const [index, title] of sentences.entries()) {
    if (!hasProductTerm(title, cardTerms) || title.length > 120) continue;
    const card = sentences.slice(index, index + 5).join(' ').trim();
    if (/[£$€]\s*\d/u.test(card) && /\b(?:add to (?:cart|basket)|buy now|view product|sold out|in stock)\b/iu.test(card) &&
        !hasProductTerm(sentences.slice(index + 1, index + 5).join(' '), cardTerms)) {
      statements.push(card);
    }
  }
  const prose = statements.flatMap(statement => {
    const quote = statement.trim();
    if (quote.length > 360 || !commercial.test(quote) || !hasProductTerm(quote, cardTerms) ||
        scrubModelInputText(quote) !== quote) return [];
    // Same publication-text filter as the company overview and an exact original span.
    const verified = extractCompanyWebsiteOverview({ description: quote }, verificationPage);
    return verified?.description ? [{ url: page.url, quote: verified.description, pageHash, observedAt: page.fetchedAt }] : [];
  });
  return [...new Map([...cards, ...prose].map(item => [item.quote, item])).values()]
    .filter(citationOnPage(page)).slice(0, 3);
}

export function enforceFitProductSubtype(
  result: FitV3Result,
  icp: FitV3IcpContext,
  domain: string | null,
  pages: readonly (CompanyOverviewPage | undefined)[],
): FitV3Result {
  if (result.verdict !== 'match') return result;
  if (fitRequirements(icp.companyAttributes).length) {
    // L0 only supplies a lead. A current, product-bound website proof may
    // confirm a user-approved alternative without matching the seller SKU.
    const proof = result.buyerProof;
    const current = domain && verifiedBuyerProofFor(proof, icp.companyAttributes) &&
      [proof, ...(proof.support ? [proof.support] : [])].every(ref =>
        companyWebsiteSource(ref.url, domain) && pages.some(page => page?.url === ref.url &&
          page.fetchedAt === ref.observedAt && salesPageHash(page.text) === ref.pageHash));
    return current ? result : channelWeak(result, '需用本轮官网原件核对已选商品及其必要条件。');
  }
  const terms = directProductTerms(readProductIntent(icp.companyAttributes));
  const confirmed = domain && terms.length > 0 && pages.some(page => page &&
    tenantSalesStatements(page, domain, terms).some(statement =>
      hasProductTerm(statement.quote, terms) && supportsTargetSale({ ...statement, source: 'current_page' }, terms, true)));
  return confirmed ? result : channelWeak(result, '仅发现上位产品品类，尚未在本轮官网资料中核实目标子型在售。');
}

export async function confirmSalesPage(input: ExtractCompanyWebsiteStreamingInput, proof: Pick<WebsiteSalesEvidence, 'url' | 'pageHash'>,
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
function salesHitPath(
  url: string,
  domain: string,
  verifiedOrigins?: readonly string[],
): string | null {
  if (!companyWebsiteSource(url, domain, verifiedOrigins)) return null;
  try {
    return decodeURIComponent(new URL(url).pathname).replace(/\/+$/u, '');
  } catch {
    return null;
  }
}

type SalesNavigation = {
  readonly links?: readonly SalesPageLink[];
  readonly buyer: { name: string; registrationNumber?: string | null };
};

async function followShopLink(
  input: ExtractCompanyWebsiteStreamingInput, links: readonly SalesPageLink[],
  buyer: SalesNavigation['buyer'], terms: readonly string[], mayMatchUrl: (url: string) => Promise<boolean>,
) {
  const externalShop = (link: SalesPageLink) => !firstPartySalesLink(link, input.domain) && isShopLink(link);
  let shop = links.find(externalShop);
  if (!shop) {
    const index = links.find(link => isShopLink(link) && firstPartySalesLink(link, input.domain) &&
      new URL(link.url).pathname !== '/');
    if (index) {
      const page = await fetchSalesEvidencePage(input, index.url, mayMatchUrl);
      shop = page?.links.find(externalShop);
    }
  }
  if (!shop) return null;
  const domain = new URL(shop.url).hostname.replace(/^www\./u, '');
  const scoped = { ...input, domain };
  const landing = await fetchSalesEvidencePage(scoped, shop.url, mayMatchUrl);
  if (!landing || !sameCompanyShop(landing.legalText, buyer)) return null;
  if (tenantSalesStatements(landing, domain, terms).length) return { page: landing, domain };
  const detail = landing.links.filter(link => link.url !== landing.url && firstPartySalesLink(link, domain))
    .map(link => ({ link, score: productPageScore(link, terms, true) }))
    .filter(item => item.score > 0).sort((a, b) => b.score - a.score)[0]?.link;
  if (!detail) return null;
  const page = await fetchSalesEvidencePage(scoped, detail.url, mayMatchUrl);
  return page ? { page, domain } : null;
}

export async function searchSalesEvidence(input: ExtractCompanyWebsiteStreamingInput, p: ObjectiveCompanyProfile,
  icp: FitV3IcpContext, reserve: () => Promise<boolean>, mayMatchUrl: (url: string) => Promise<boolean>,
  usedUrls: readonly string[] = [], navigation?: SalesNavigation, productGap = false,
  terms = fitProductTerms(icp)): Promise<SalesSearchOutcome> {
  const eligible = terms.filter(term => term.trim() && term.length <= 80 && isContactFreeText(term));
  const localized = eligible.filter(term => /^[a-z0-9][a-z0-9 -]+$/iu.test(term));
  const product = (localized.length ? localized : eligible).sort((a, b) => a.length - b.length)[0];
  if (!product) return { status: 'no_product', evidence: [] };
  const query = productGap ? `site:${p.domain} "${product.replace(/"/gu, '')}"`
    : `site:${p.domain} ${product} (distributor OR dealer OR authorised OR supplier)`;
  if (!await reserve()) return { status: 'limit', evidence: [] };
  let hitUrl: string | undefined;
  let confirmed: SalesSearchOutcome | undefined;
  const verifiedOrigins = collectVerifiedWebOrigins(input.webOrigins);
  const verifiedOriginsOpt = verifiedOrigins.length ? verifiedOrigins : undefined;
  const originView = getCompanyWebOriginReadView(input.webOrigins);
  const shopOrigin = selectCompanyWebOriginEntry(input.webOrigins, { kind: 'shop' });
  const canonicalEntryUrl =
    (shopOrigin?.status === 'LIVE' && shopOrigin.entryUrl) ||
    (originView?.usable && originView.entryUrl) ||
    (originView && originView.fresh && !originView.usable ? null : `https://${p.domain}/`);

  const used = new Set(usedUrls.map(url => salesHitPath(url, p.domain, verifiedOriginsOpt)));
  const newSalesPage = (url: string) => {
    const path = salesHitPath(url, p.domain, verifiedOriginsOpt);
    return Boolean(path && !used.has(path) && !/\.pdf$/iu.test(path) && !/(?:^|\/)index(?:\.[^/]*)?$/iu.test(path) &&
      !/\b(?:people|staff|team|authors?|profiles?|contacts?|contactus)\b/iu.test(path.replace(/_/gu, '-')));
  };
  const scopePageAllowed = (url: string) => newSalesPage(url) ? mayMatchUrl(url) : Promise.resolve(false);
  const confirm = (page: CompanyOverviewPage, domain: string, verifiedShop?: true) => {
    const originsForDomain = domain === p.domain ? verifiedOriginsOpt : undefined;
    const evidence = relevantSalesEvidence(
      captureSalesEvidence(page, domain, salesVocabulary(p), p.productTags, originsForDomain).filter(citationOnPage(page)),
      terms,
    );
    const tenantEvidence = tenantSalesStatements(page, domain, terms, originsForDomain)
      .filter(item => !evidence.some(shared => shared.quote === item.quote));
    if (evidence.length || tenantEvidence.length || hasProductTerm(page.text, terms)) {
      confirmed ??= { status: 'verified', query, hitUrl: page.url, evidence: [...tenantEvidence, ...evidence], page,
        ...(verifiedShop ? { verifiedShop } : {}) };
    }
  };
  const recover = (error: unknown) => {
    input.signal?.throwIfAborted();
    if (isExecutionControlError(error) || error instanceof BudgetExceededError || error instanceof BudgetOperationReplayError) throw error;
    return false;
  };
  try {
    const salesDeadlineMs = 16_000;
    const salesStartedAt = performance.now();
    return await withFetchDeadline(input.signal, salesDeadlineMs, async signal => {
      const scope = { ...input, signal };
      const market = searchMarketForCountry(p.country);
      const lookup = async () => {
        let response: { data: SearxngSearchOutput };
        for (let attempt = 0; ; attempt += 1) {
          try {
            response = await input.broker.invoke<{ q: string; summaryDomain: string; pages: number; market?: SearchMarket }, SearxngSearchOutput>(
              'searxng.search', { q: query, summaryDomain: p.domain, pages: 1, ...(market && { market }) }, {
                workspaceId: input.workspaceId, runId: input.runId,
                correlationId: input.runId + ':' + input.companyId + ':fit-role-search' + (attempt > 0 ? ':retry1' : ''),
                taskContractId: 'discovery.extract_company', purpose: 'discovery', signal,
                artifactSubject: { subjectType: 'company', subjectId: input.companyId }, authorizeExternalAction: input.authorizeExternalAction,
              });
            break;
          } catch (error) {
            signal.throwIfAborted();
            const remainingMs = salesDeadlineMs - (performance.now() - salesStartedAt);
            if (error instanceof SearxngLookupUnavailable && error.kind === 'transient' && attempt === 0 && remainingMs >= 5_000) {
              await delay(500, undefined, { signal });
              continue;
            }
            throw error;
          }
        }
        const hits = response.data.results.filter(result => newSalesPage(result.url))
          .map(result => ({ url: result.url, score: productPageScore({ url: result.url, label: result.title ?? '' }, terms) }));
        if (productGap) hits.sort((a, b) => b.score - a.score);
        let usable = hits.length === 0;
        for (const hit of hits.slice(0, productGap ? 3 : 1)) {
          if (confirmed) break;
          hitUrl = hit.url;
          const page = await fetchSalesEvidencePage(scope, hit.url, scopePageAllowed);
          if (!page) continue;
          usable = true;
          confirm(page, p.domain);
        }
        return usable;
      };
      const followNavigation = async () => {
        if (!productGap || !navigation) return true;
        const links = navigation.links ??
          (canonicalEntryUrl ? (await fetchSalesEvidencePage(scope, canonicalEntryUrl, mayMatchUrl))?.links : undefined) ??
          [];
        if (confirmed) return true;
        const tried = new Set<string>();
        const openShop = async () => {
          const linked = await followShopLink(scope, links, navigation.buyer, terms, mayMatchUrl);
          if (linked) confirm(linked.page, linked.domain, true);
        };
        const observedShop = links.some(link => !firstPartySalesLink(link, p.domain) && isShopLink(link));
        if (observedShop) await openShop();
        if (confirmed) return true;

        const products = async (available: readonly SalesPageLink[]) => {
          const ranked = available.filter(link => link.url !== hitUrl && !tried.has(link.url) && newSalesPage(link.url))
            .map(link => ({ link, score: productPageScore(link, terms, true) }))
            .filter(item => item.score > 1).sort((a, b) => b.score - a.score).slice(0, 2);
          await Promise.all(ranked.map(async ({ link }) => {
            tried.add(link.url);
            const page = await fetchSalesEvidencePage(scope, link.url, scopePageAllowed);
            if (page) confirm(page, p.domain);
          }));
        };
        await products(links);
        if (confirmed) return true;

        const catalog = links.filter(link => !tried.has(link.url) && newSalesPage(link.url))
          .map(link => ({ link, score: salesCatalogPriority(link) }))
          .filter(item => item.score > 0).sort((a, b) => b.score - a.score)[0]?.link;
        if (catalog) {
          const page = await fetchSalesEvidencePage(scope, catalog.url, scopePageAllowed);
          if (page) {
            await products(page.links.filter(link => link.url !== page.url));
            if (!confirmed) confirm(page, p.domain);
          }
        }
        if (!confirmed && !observedShop) await openShop();
        return true;
      };
      const availability = await Promise.all([lookup().catch(recover), followNavigation().catch(recover)]);
      return confirmed ?? { status: availability.every(Boolean) ? 'no_evidence' : 'unavailable', query, hitUrl, evidence: [] };
    });
  } catch (error) {
    recover(error);
    return confirmed ?? { status: 'unavailable', query, hitUrl, evidence: [] };
  }
}
