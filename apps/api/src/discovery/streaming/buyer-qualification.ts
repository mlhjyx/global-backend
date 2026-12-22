import { buyingSiteEvidence, NON_BUYING_SITE } from './buying-site';
import { hasConflictingRegisterNumbers, parseRegister } from '../website-profile/impressum';
import { mapUkSicToNace } from '../../registry/industry-map';
import { normalizeCountryValue } from '../company-normalization';
import { normalizeCompanyName, normalizeDomain } from '../identity';
import { hasProductTerm } from '../product-intent';
import { isContactFreeText } from '../raw-source-provider-normalizer';
import { targetCountryCodes as searchCountryCodes } from '../search-localization';
import { companyWebsiteSource, type CompanyOverviewPage } from '../website-profile/company-overview';
import type { FitCitation } from './fit-evidence';
import type { FitV3IcpContext, FitV3Result } from './fit-v3';
import { inferredBuyerCountry, type CompanyLocationEvidence, type PurchasingGroupEvidence, type SourcedCompanyFact } from './qualification-evidence';
import type { ObjectiveCompanyProfile } from './shared-pool-recall.port';
import type { EntityGraphFact } from '../../shared-facts/entity-graph-types';
import type { ControlLink } from './buyer-group';

type BuyerSourceStatus = 'verified' | 'foreign_control_without_website_group' | 'checked_no_majority' |
  'no_evidence' | 'unavailable' | 'deadline' | 'limit';

export type BuyerSourceStep = 'queue' | 'retainedPage' | 'home' | 'secondaryPage' |
  'registryReservation' | 'registryName' | 'pscFirst' | 'pscSecond' | 'pscThird' | 'resolve';

export interface BuyerSourceStepTiming {
  readonly ms: number;
  readonly state: 'completed' | 'deadline' | 'unavailable';
}

export interface BuyerSourceEvidence {
  readonly status: BuyerSourceStatus;
  readonly operator?: import('./buyer-operator').BuyerOperatorEvidence;
  readonly stopReason?: 'budget' | 'queue' | 'reading' | 'join';
  readonly timings?: Partial<Record<BuyerSourceStep, BuyerSourceStepTiming>>;
  readonly locations?: readonly CompanyLocationEvidence[];
  readonly purchasingGroup?: PurchasingGroupEvidence;
  readonly independentPurchasing?: boolean;
  readonly procurementResponsibility?: SourcedCompanyFact;
  readonly groupCheckUnavailable?: boolean;
  readonly websiteCheck?: 'retained' | 'fetched' | 'unavailable' | 'deadline';
  readonly websitePages?: readonly { url: string; observedAt: string }[];
  readonly controllerCheck?: 'not_requested' | 'limit' | 'identity_unverified' | 'no_unique_majority' | 'checked' | 'unavailable' | 'deadline';
  readonly controlChain?: readonly ControlLink[];
  readonly foreignSignificantControl?: { readonly subjectNumber: string; readonly url: string; readonly observedAt: string };
  readonly websiteGroupAffiliation?: SourcedCompanyFact;
  readonly controlledBrand?: { readonly controller: ControlLink; readonly basis: 'partner_brand' | 'rebranded_site';
    readonly brand: string; readonly product: string };
  readonly groupBrandForReview?: SourcedCompanyFact;
  readonly groupManufacturing?: {
    readonly relationship: SourcedCompanyFact;
    readonly manufacturing: SourcedCompanyFact;
  };
}

export interface WebsiteProductFact {
  readonly product: string;
  readonly url: string;
  readonly observedAt: string;
}

export function websiteProductFacts(profile: ObjectiveCompanyProfile, page?: CompanyOverviewPage,
  shared?: EntityGraphFact | null): WebsiteProductFact[] {
  if (!['distributor', 'wholesaler', 'retailer'].includes(profile.tradeRole)) return [];
  const provenance = shared?.fieldProvenance.productCategories;
  const sharedWebsiteProducts = provenance?.tier === 2 &&
    (provenance.sourceKind === 'public_web_streaming' || provenance.sourceKind === 'public_web');
  const url = companyWebsiteSource(page?.url ?? (sharedWebsiteProducts ? shared?.homepageUrl : null), profile.domain);
  const observedAt = page?.fetchedAt ?? (sharedWebsiteProducts ? provenance.observedAt : undefined);
  if (!url || !observedAt) return [];
  const products = page ? profile.productTags.filter(product => hasProductTerm(page.text, [product])) : shared?.productCategories ?? [];
  return products.slice(0, 16).filter(product => product.length <= 150 && isContactFreeText(product))
    .map(product => ({ product, url, observedAt }));
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function targetsDistributors(icp: FitV3IcpContext): boolean {
  const attrs = record(icp.companyAttributes);
  const spec = record(attrs.buyer_spec);
  return [attrs.trade_side, attrs.icp_trade_role, spec.trade_side, spec.target_roles, spec.selected_roles]
    .flat().some(role => typeof role === 'string' &&
      /^(?:distribut(?:or|ion)|wholesal(?:er|e)|reseller|dealer|importer|分销商?|经销商?|批发商?)$/iu.test(role.trim()));
}

export function registryManufacturingCodes(attributes: unknown): string[] {
  const codes = record(record(attributes).ch_registry).sic_codes;
  if (!Array.isArray(codes)) return [];
  const validCodes = codes.filter((code): code is string => typeof code === 'string' && mapUkSicToNace(code) !== null);
  return validCodes.every(code => {
    const division = Number(code.slice(0, 2));
    return division >= 10 && division <= 32;
  }) ? validCodes : [];
}

const RISKY_CHANNEL_ROLES = new Set(['service_provider', 'manufacturer', 'oem', 'system_integrator']);
export const SALE_SIGNAL = /\b(?:for sale|add to (?:cart|basket)|buy now|price|order(?:able)?|resell(?:s|ing)?|distribut(?:ors?|ion|es?|ing)|dealers?|stockists?|supply|supplies|sell(?:s|ing)?|sales?|(?:authori[sz]ed|approved) (?:partner|supplier))\b|[£€$]\s*\d|经销|代理|独立供货|可单独订购|在售/iu;
const SERVICE_OR_COMPONENT = /\b(?:repair(?:s|ing)?|service kits?|maintenance kits?|spares?|replacement parts?|control panels?|including .* capability|integrated .* (?:drives?|inverters?))\b|备件|配件|仅供维修/iu;
const DIRECT_OFFER = /\b(?:add to (?:cart|basket)|buy now|for sale|order(?:able)?|unit price|stand[\s-]?alone|supply only|we sell|we distribute|(?:authori[sz]ed|approved) (?:dealer|distributor))\b|[£€$]\s*\d|单独供货|可单独订购/iu;
const NEGATED_SALE = /\b(?:do(?:es)? not|no longer|only (?:service|repair)|not (?:for sale|available for purchase))\b|仅维保|不销售/iu;

export function riskyChannelRole(profile: ObjectiveCompanyProfile, manufacturingCodes: readonly string[] = []): boolean {
  return RISKY_CHANNEL_ROLES.has(profile.tradeRole) || profile.ownManufacturing === true || manufacturingCodes.length > 0;
}

export function isCompanyBrand(brand: string, company: { legalName: string | null; domain: string }): boolean {
  const key = normalizeCompanyName(brand);
  if (key.length < 3) return false;
  const name = normalizeCompanyName(company.legalName ?? '');
  const siteName = normalizeDomain(company.domain)?.split('.')[0] ?? '';
  return (name + ' ').startsWith(key + ' ') || siteName.startsWith(key.replace(/\s+/gu, ''));
}

export function hasOwnBrandSignal(profile: ObjectiveCompanyProfile, terms: readonly string[], sourceText = ''): boolean {
  const mentions = (profile.summary ?? '') + '\n' + sourceText;
  return mentions.split(/(?<=[.!?])\s+|\n/u).some(sentence =>
    /\b(?:our (?:own )?brand|(?:own|house) brand(?:ed)?)\b|自有品牌/iu.test(sentence) && hasProductTerm(sentence, terms));
}

// A restriction must modify the supply of this item. A channel, market
// or use restriction does not by itself make the product a bundled item.
const SUPPLY_SENTENCE = /(?<=\.)\s+|[。！？；!?;\n]\s*/u;
// Catalogue text may retain full-width punctuation while quotes use NFKC.
// Split at Chinese clause boundaries without breaking English product lists.
const SUPPLY_CLAUSE = /(?<=\p{Script=Han})[,，:：]|[,，:：](?=\s*\p{Script=Han})|[,，]?\s+\b(?:whereas|while|but)\b|[,，]?\s+and\s+(?=(?:we\s+)?(?:(?:only|solely|exclusively|never|do not)\s+)?(?:sell|offer|stock|supply|distribute|provide)\b|(?:[\p{L}-]+ ){1,5}(?:is|are|can|must)\b)/iu;
const ACTIVE_REFERENCE = /^(?:we )?(?:(?:only|solely|exclusively) )?(?:sell|offer|stock|supply|distribute|provide) (?:them|it)\b/iu;
const SUPPLY_CONTINUATION = /^(?:(?:these|those|they|it|this)(?: (?:items?|products?|units?))? (?:are|is|can|come|comes|must)\b|(?:available|supplied|sold) (?:only|solely|exclusively)\b|(?:only|solely|exclusively) (?:available|supplied|sold|offered|provided|distributed|as|with|when|in|for|alongside|integrated|included|bundled)\b|(?:not|never) (?:sold|offered|supplied|available)\b|individual units? (?:is|are)\b)/iu;
const CHINESE_CONTINUATION = /^(?:但是?|且|并且)?(?:[该本](?:产品|设备|机型))?(?:目前|均)?(?:仅|只|不单独)/u;
const NEGATED_REFERENCE = /^(?:we )?(?:never|do not) (?:sell|offer|stock|supply|distribute|provide) (?:them|it) (?:separately|individually|on (?:its|their) own)\b/iu;
const PACKAGE_LINK = /\b(?:as (?:a |an )?(?:part|component) of|for (?:use (?:in|inside) our own|our own|maintenance|repair|servicing)|(?:when )?(?:purchased|sold|bundled) with|in combination with|integrated into|included in(?! (?:our |the |a )?(?:\w+ ){0,2}(?:catalogue|catalog|list|range)\b))\b/iu;

function continuesSupply(clause: string): boolean {
  const text = clause.trimStart();
  return SUPPLY_CONTINUATION.test(text) || ACTIVE_REFERENCE.test(text) || NEGATED_REFERENCE.test(text) || CHINESE_CONTINUATION.test(text);
}

function limitedOffer(clause: string): boolean {
  const text = clause.trimStart().replace(/\bnot only\b/giu, '');
  if (NEGATED_REFERENCE.test(text)) return true;
  if (/\b(?:not|never) (?:sold|offered|supplied|available) (?:separately|individually|on (?:its|their) own)\b|\bindividual units? (?:is|are) not available\b/iu.test(text)) return true;
  if (/(?:仅|只)(?:随[^。！？；，,!?;]{1,30}(?:销售|供应|提供|出售)|作为[^。！？；，,!?;]{1,30}(?:配套|组成部分)|配套(?:销售|供应|提供|出售)|(?:供|限于?|用于)(?:内部)?(?:维修|维护)(?:保养)?(?:使用|(?=[,!?;，。！？；\s]|$)))|不单独(?:销售|供应|提供|出售)/u.test(text)) return true;
  // Inspect the complement of the limiter, not two unrelated words in
  // the sentence. "Included in a catalogue" is not a supply condition.
  for (const hit of text.matchAll(/\b(?:only|solely|exclusively)\b/giu)) {
    const right = text.slice(hit.index + hit[0].length).trim();
    // Passive offers already name their subject. Only their immediate
    // complement can constrain it. Active offers still have an object.
    const complement = right.replace(/^(?:sold|supplied|offered|distributed|provided|available|stocked)\s+/iu, '');
    if (PACKAGE_LINK.exec(complement)?.index === 0 || /^(?:alongside\b|with (?:our |the |a |an |complete ))/iu.test(complement)) return true;
    if (/^(?:sell|supply|offer|distribute|provide|stock)\b/iu.test(right)) {
      const object = right.split(/[,;]|\b(?:and|to)\b/iu)[0]!;
      if (PACKAGE_LINK.test(object) || /\balongside\b/iu.test(object)) return true;
    }
    // "Only alongside" binds the sale. "Alongside B only to trade buyers"
    // limits the audience, so only a stronger package link can reach back.
    if (/^(?:[.!?;]?$|(?:to|for)\b)/iu.test(right)) {
      const before = text.slice(0, hit.index).split(/[,;]|\band\b/iu).at(-1)!;
      if (PACKAGE_LINK.test(before) || (/^[.!?;]?$/u.test(right) && /\balongside\b/iu.test(before))) return true;
    }
  }
  return false;
}

export function dependentSupply(text: string, terms: readonly string[],
  mentionsTarget = (clause: string) => hasProductTerm(clause, terms)): boolean {
  const sentences = text.split(SUPPLY_SENTENCE);
  return sentences.some((sentence, i) => {
    const next = sentences[i + 1]?.trim();
    const clauses = sentence.split(SUPPLY_CLAUSE);
    if (next && continuesSupply(next)) clauses.push(...next.split(SUPPLY_CLAUSE));
    // A new named subject resets the antecedent. A pronoun may only
    // refer back to the immediately preceding offer in this scope.
    let target = false;
    for (const clause of clauses) {
      target = mentionsTarget(clause) || (target && continuesSupply(clause));
      if (target && limitedOffer(clause)) return true;
    }
    return false;
  });
}

// Repeated short excerpts can be ambiguous. An explicit separate offer
// for this same item can disambiguate a restricted occurrence, a generic
// sale or a different seller cannot.
export function restrictedSaleQuote(text: string, quote: string, terms: readonly string[]): boolean {
  if (!quote || !text.includes(quote)) return false;
  let restricted = false;
  for (let at = text.indexOf(quote); at >= 0; at = text.indexOf(quote, at + quote.length)) {
    const prefix = text.slice(0, at).split(SUPPLY_SENTENCE).at(-1) ?? '';
    const suffix = text.slice(at + quote.length);
    const [rest, following] = suffix.trimStart().split(SUPPLY_SENTENCE, 2);
    const ended = /[.!?;。！？；]$/u.test(quote);
    const sentence = prefix + quote + (ended ? '' : (/^\s/u.test(suffix) ? ' ' : '') + (rest ?? ''));
    const next = ended ? rest : following;
    const scope = next && continuesSupply(next) ? sentence + '\n' + next : sentence;
    if (dependentSupply(scope, terms)) restricted = true;
    else if (!prefix.trim() && /^we (?:sell|offer|supply|distribute)\b/iu.test(quote) &&
        hasProductTerm(quote, terms) && /\b(?:separately|individually|as standalone units?)\b/iu.test(sentence) &&
        !/\b(?:not|no|never|previously|formerly|only|withdrawn|discontinued|but|whereas|while)\b/iu.test(sentence)) return false;
  }
  return restricted;
}

export function supportsTargetSale(citation: FitCitation, terms: readonly string[], directOfferRequired: boolean): boolean {
  const category = citation.catalogueCategory;
  const hasProduct = hasProductTerm(citation.quote, terms) || Boolean(category &&
    hasProductTerm(category.definition, terms) && hasProductTerm(citation.quote, [category.noun]));
  if (!terms.length || NEGATED_SALE.test(citation.quote) || !hasProduct ||
      dependentSupply(citation.quote, category ? [...terms, category.noun] : terms) ||
      !SALE_SIGNAL.test(citation.quote)) return false;
  return !directOfferRequired || !SERVICE_OR_COMPONENT.test(citation.quote) || DIRECT_OFFER.test(citation.quote);
}

export function supportsIndependentTargetSale(citation: FitCitation, terms: readonly string[]): boolean {
  return DIRECT_OFFER.test(citation.quote) && supportsTargetSale(citation, terms, true);
}

export function statesOwnBrandOnly(text: string, terms: readonly string[]): boolean {
  return text.split(/(?<=[.!?])\s+|\n/u).some(sentence =>
    /\b(?:only|exclusively) (?:sell|sells|supply|supplies|offers?) (?:products? under )?(?:our|its) own brand\b|\b(?:sell|supply|offer) (?:only|exclusively) (?:our|its) own brand\b|仅销售自有品牌/iu.test(sentence) &&
    hasProductTerm(sentence, terms));
}

// Apply the same decision to the diagnostic and the public buyer status.
// Removing the old proof also prevents reusing a downgraded match.
export function reconcileBuyerReview(result: FitV3Result): FitV3Result {
  const review = result.transactionReview;
  if (result.verdict === 'match') return result;
  const decision = result.verdict === 'mismatch' ? 'excluded' : 'pending';
  if ((!review || review.decision === decision) && !result.buyerProof) return result;
  const { buyerProof: _stale, ...rest } = result;
  if (!review) return rest;
  return { ...rest, transactionReview: { ...review, decision,
    reason: decision === 'excluded' ? 'excluded' : 'conflicting_evidence' } };
}

export function channelWeak(result: FitV3Result, reason: string): FitV3Result {
  if (result.verdict !== 'match') return result;
  return reconcileBuyerReview({ ...result, verdict: 'weak', score: Math.min(74, result.score),
    fitReasons: { ...result.fitReasons, reasons: [reason, ...result.fitReasons.reasons].slice(0, 6) } });
}

export function channelMismatch(result: FitV3Result, reason: string): FitV3Result {
  return reconcileBuyerReview({ ...result, verdict: 'mismatch', score: Math.min(30, result.score),
    fitReasons: { ...result.fitReasons, reasons: [reason, ...result.fitReasons.reasons].slice(0, 6) } });
}

/** A weak installation buyer: caps a match, and lifts a mismatch whose product gate passed. */
export function installationWeak(result: FitV3Result, reason: string): FitV3Result {
  if (result.verdict !== 'mismatch') return channelWeak(result, reason);
  return reconcileBuyerReview({ ...result, verdict: 'weak', score: 55,
    fitReasons: { ...result.fitReasons, reasons: [reason, ...result.fitReasons.reasons].slice(0, 6) } });
}

/** Objective roles whose target-unit business the installation channel review decides. */
export const INSTALLATION_REVIEW_ROLES: ReadonlySet<string> = new Set(['installer_epc', 'service_provider', 'system_integrator']);

export const INSTALLER_BUSINESSES = [
  'resale', 'supply_and_install', 'supply_only', 'install_only', 'service_only', 'rental_mainly', 'own_brand', 'unclear',
] as const;
export type InstallerBusiness = (typeof INSTALLER_BUSINESSES)[number];

const SUPPLY_WORD = 'suppl(?:y|ies|ied|ying)|sell(?:s|ing)?|sales?|provid(?:e|es|ing)|deliver(?:s|ing)?';
const INSTALL_WORD = 'install(?:s|ed|ing|ation|ations)?|commission(?:s|ed|ing)?';
const OTHER_WORK = 'design(?:s|ing)?|hire|rental|servic(?:e|es|ing)|maint(?:ain|ains|aining|enance)|repair(?:s|ing)?';
const JOIN = '\\s*(?:,|&|\\+|/|\\band\\b)\\s*(?:\\band\\b\\s*)?';
const SUPPLY_AND_INSTALL = new RegExp(
  `\\b(?:${SUPPLY_WORD})${JOIN}(?:(?:${OTHER_WORK})${JOIN})*(?:${INSTALL_WORD})\\b|` +
  `\\b(?:${INSTALL_WORD})${JOIN}(?:(?:${OTHER_WORK})${JOIN})*(?:${SUPPLY_WORD})\\b`, 'giu');
const FIRST_PARTY_SUPPLY = /\b(supply|supplies|sell|sells|distribute|distributes|provide|provides)\s+/giu;
const WORK_ONLY = /\b(?:repair(?:s|ing)?|servic(?:e|es|ing)|maint(?:ain|ains|aining|enance)|breakdowns?|spares?|hire|rental)\b/iu;
const RENTAL = /\b(?:hire|rental|rent|leasing|lease|temporary cooling)\b/giu;
// A product name followed by these words is a part, a service or a hire offer, not the unit.
const NOT_THE_UNIT = /^(?:spares?|spare parts?|parts?|components?|pipework|piping|controls?|controllers?|accessor(?:y|ies)|filters?|consumables?|refrigerants?|servic(?:e|es|ing)|repairs?|maintenance|breakdowns?)\b|^(?:\S+\s+){0,2}(?:hire|rental|rent|lease|leasing)\b/iu;

const SERVES_THE_UNIT = /\s(?:for|to|on|serving|around|with)\s$/u;

function plainWords(text: string): string {
  return text.normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

/** The text names the target unit itself, in English, not its parts, service or hire. */
export function mentionsTargetUnit(text: string, terms: readonly string[]): boolean {
  const words = ` ${plainWords(text)} `;
  return terms.some(term => {
    const phrase = plainWords(term);
    if (!phrase || !/^[a-z0-9 ]+$/u.test(phrase)) return false;
    for (const form of [` ${phrase} `, ` ${phrase}s `]) {
      for (let at = words.indexOf(form); at >= 0; at = words.indexOf(form, at + 1)) {
        // "pipework for industrial chillers" offers something serving the unit.
        if (!NOT_THE_UNIT.test(words.slice(at + form.length)) && !SERVES_THE_UNIT.test(words.slice(0, at + 1))) return true;
      }
    }
    return false;
  });
}

function sentencesOf(text: string): string[] {
  return text.normalize('NFKC').split(/(?<=[.!?])\s+|\n+/u).map(sentence => sentence.trim()).filter(Boolean);
}

/**
 * First-party text that the company supplies the target unit: a supply-and-install phrase with the unit in the
 * same or the next sentence ("Supply, Hire & Install … Whether you need industrial chillers"), or the company,
 * "we" or "our" supplying the unit ("Evolution Cooling supply engineered industrial chillers"). Each excerpt is a
 * substring of the text, at most 340 characters, for the caller to validate as a citation.
 */
export function installationSupplyStatements(text: string, terms: readonly string[], companyName: string): string[] {
  const sentences = sentencesOf(text);
  const name = normalizeCompanyName(companyName);
  const found: string[] = [];
  for (const [index, sentence] of sentences.entries()) {
    if (NEGATED_SALE.test(sentence)) continue;
    for (const hit of sentence.matchAll(SUPPLY_AND_INSTALL)) {
      const end = hit.index + hit[0].length;
      const around = sentence.slice(Math.max(0, hit.index - 120), end + 200);
      if (mentionsTargetUnit(around, terms)) found.push(around.trim());
      // A heading such as "Supply, Hire & Install" names the unit in the sentence that follows it.
      const next = sentences[index + 1];
      if (next && sentence.length - end <= 250 && !WORK_ONLY.test(next) && !NEGATED_SALE.test(next) &&
          mentionsTargetUnit(next, terms)) {
        found.push(`${sentence.slice(hit.index)} ${next}`.slice(0, 340).trim());
      }
    }
    for (const hit of sentence.matchAll(FIRST_PARTY_SUPPLY)) {
      const end = hit.index + hit[0].length;
      const before = sentence.slice(Math.max(0, hit.index - 80), hit.index);
      const firstParty = /\b(?:we|our)\b/iu.test(before) ||
        (name.length >= 4 && ` ${normalizeCompanyName(before)} `.includes(` ${name} `));
      const offered = sentence.slice(end, end + 80);
      if (firstParty && !/^(?:spares?|parts?|replacement|hire|rental|servic)/iu.test(offered) &&
          mentionsTargetUnit(offered, terms)) {
        found.push(sentence.slice(Math.max(0, hit.index - 120), end + 200).trim());
      }
    }
  }
  return [...new Set(found)];
}

/** First-party text that the target unit is offered for hire or rental. */
export function rentalStatements(text: string, terms: readonly string[]): string[] {
  const found: string[] = [];
  for (const sentence of sentencesOf(text)) {
    for (const hit of sentence.matchAll(RENTAL)) {
      const around = sentence.slice(Math.max(0, hit.index - 80), hit.index + hit[0].length + 80);
      if (hasProductTerm(around, terms)) found.push(around.trim());
    }
  }
  return [...new Set(found)];
}

function firstCountry(words: string): string | null {
  const parts = words.trim().split(/\s+/u);
  for (let length = Math.min(4, parts.length); length > 0; length--) {
    const term = parts.slice(0, length).join(' ');
    if (/^(?:england|wales|scotland|northern ireland)$/iu.test(term)) return 'GB';
    if (term.length === 2 && term !== term.toUpperCase()) continue;
    const country = normalizeCountryValue(term);
    if (country) return country;
    const known = searchCountryCodes({ filters: { country: term } });
    if (known.length === 1) return known[0]!.toUpperCase();
  }
  return null;
}

export interface BuyerWebsitePage extends CompanyOverviewPage {
  readonly title?: string;
  readonly legalText?: string;
  readonly links?: readonly import('./sales-page-links').SalesPageLink[];
  /** Optional in-memory fallback for freshly read about pages. Only group verification calls it. */
  readonly readGroupNarrative?: () => string;
}

const REGISTRATION = /\b(?:registered|incorporated) in (?:the )?([a-z][a-z ]{1,55})/giu;
const FOREIGN_CLAIM_CONTEXT = /\b(?:not|neither|no|customers?|suppliers?|brands?|vendors?|other companies|manufacturers?|parent company|parent group|trade fair|exhibition)\s*$/iu;

function proof(page: CompanyOverviewPage, quote: string): SourcedCompanyFact | undefined {
  if (!quote || quote.length > 300 || !isContactFreeText(quote)) return undefined;
  return { url: page.url, quote, observedAt: page.fetchedAt };
}

export function websiteLocationEvidence(page: CompanyOverviewPage, domain: string, legalName?: string | null): CompanyLocationEvidence[] {
  if (!companyWebsiteSource(page.url, domain)) return [];
  const text = page.text.normalize('NFKC').replace(/\s+/gu, ' ');
  const locations = new Map<string, CompanyLocationEvidence>();
  for (const site of buyingSiteEvidence(page, domain)) locations.set('operations:' + site.country, site);
  for (const hit of text.matchAll(REGISTRATION)) {
    if (FOREIGN_CLAIM_CONTEXT.test(text.slice(Math.max(0, hit.index - 38), hit.index))) continue;
    const before = text.slice(Math.max(0, hit.index - 170), hit.index);
    const companyKey = normalizeCompanyName(legalName ?? '');
    const startsStatement = /^\s*$/u.test(before) || /[.!?]\s*$/u.test(before);
    const firstPerson = /\b(?:we|the company|our company)\s+(?:is|are|was|were)\s*$/iu.test(before);
    const companySubject = companyKey.length >= 4 && (' ' + normalizeCompanyName(before) + ' ').includes(' ' + companyKey + ' ') &&
      !/\b(?:subsidiar(?:y|ies)|parent|supplier|customer|affiliate|manufactur(?:ers?|ing partner))\b/iu.test(before.slice(-95));
    const clause = before.split(/[.!?\n]/u).at(-1) ?? '';
    if (NON_BUYING_SITE.test(clause) ||
        /\b(?:branch(?:es)?|establishment|offices?|subsidiar(?:y|ies))\b/iu.test(clause) ||
        (!startsStatement && !firstPerson && !companySubject)) continue;
    const siteProof = proof(page, hit[0].trim());
    if (!siteProof) continue;
    // Keep every country of a listed set ("Germany, the UK and Ireland"), not only the first one. Each comma
    // part is also read whole first, so names such as "Bosnia and Herzegovina" still match.
    const parts = hit[1]!.split(',').flatMap(part => [part, ...part.split(/\s(?:and|&)\s/u).slice(1)]);
    for (const country of new Set(parts.map(part => firstCountry(part.replace(/^\s*the\s+/iu, ''))))) {
      if (country) locations.set('registration:' + country, { ...siteProof, kind: 'registration', country });
    }
  }
  return [...locations.values()];
}

const LEGAL_REGISTRATION_STOP = /\b(?:vat|tax|bulstat|company registration|registration authority|registergericht|amtsgericht|hr[ab]\b|ust[-.\s]*id|umsatzsteuer|steuernummer|contact|tel|phone|fax|e-?mail|www\.|https?:)\b|@/iu;
const LEGAL_CONTINUATION_STOP = /\b(?:branch(?:es)?|zweigniederlassung|niederlassung|offices?|headquarters|hq|subsidiar(?:y|ies)|sales|warehouse|distribution|representative|regional|liaison|service)\b|^\+?[\d(][\d\s().\-/]{6,}$/iu;
const INLINE_NEXT_SECTION = /\s+(?:[A-Z]{2}\s+)?(?:sales|regional|branch|service|liaison|representative|local|north america|europe|asia|warehouse|distribution)\b[^:\n]{0,36}:/iu;

/** Registered address blocks are useful when explicitly attached to the candidate's legal identity. */
export function websiteBuyerLocations(page: BuyerWebsitePage, domain: string, legalName: string): CompanyLocationEvidence[] {
  const narrative = websiteLocationEvidence(page, domain, legalName);
  if (!page.legalText || !companyWebsiteSource(page.url, domain)) return narrative;
  const company = normalizeCompanyName(legalName);
  if (company.length < 4) return narrative;
  const text = page.legalText.normalize('NFKC').replace(/[^\S\n]+/gu, ' ').replace(/\s*\n\s*/gu, '\n');
  const registrations = new Map<string, CompanyLocationEvidence>();
  const subject = ' ' + company + ' ';
  for (const hit of text.matchAll(/\b(?:registered (?:office(?: address)?|business address|address)|si[eè]ge social|sede legal[e]?|satzungssitz)\s*:\s*/giu)) {
    const start = hit.index + hit[0].length;
    const context = text.slice(Math.max(0, hit.index - 240), hit.index);
    const nearby = ' ' + normalizeCompanyName(context) + ' ';
    const at = nearby.lastIndexOf(subject);
    const qualifier = at >= 0 ? nearby.slice(at + subject.length) : '';
    if (at < 0 || NON_BUYING_SITE.test(qualifier) ||
        /\b(?:branch(?:es)?|zweigniederlassung|niederlassung|establishment|offices?|parent|supplier|customer|affiliate|subsidiar(?:y|ies))\b/iu.test(qualifier)) continue;
    const chunkLines = text.slice(start, start + 220).split('\n').slice(0, 3);
    for (let lineIdx = 0; lineIdx < chunkLines.length; lineIdx += 1) {
      let seg = chunkLines[lineIdx]!.trim();
      if (lineIdx > 0 && (!seg || NON_BUYING_SITE.test(seg) || LEGAL_REGISTRATION_STOP.test(seg) ||
          LEGAL_CONTINUATION_STOP.test(seg) || /:/u.test(seg))) break;
      if (!seg) continue;
      seg = seg.split(LEGAL_REGISTRATION_STOP)[0]!.split(NON_BUYING_SITE)[0]!.split(INLINE_NEXT_SECTION)[0]!.trim();
      if (!seg) break;
      const tail = seg.split(',').at(-1)?.trim() ?? '';
      const country = firstCountry(tail.replace(/[.!].*$/u, ''));
      if (!country) continue;
      if (!registrations.has(country)) {
        const siteProof = proof(page, hit[0].trim() + ' … ' + country);
        if (siteProof) registrations.set(country, { ...siteProof, kind: 'registration', country });
      }
      break;
    }
  }
  if (!registrations.has('DE') && !hasConflictingRegisterNumbers(text)) {
    const deRegister = parseRegister(text);
    if (deRegister?.court) {
      const regMatch = /\bH\s?R\s?[AB]\b\s*(?:Nr\.?|-?Nummer)?\s*[:.]?\s*\d{1,6}(?:\s?[A-Z]{1,2}\b)?/u.exec(text);
      if (regMatch) {
        const regWindow = text.slice(Math.max(0, regMatch.index - 160), regMatch.index + regMatch[0].length + 160);
        const isGermanCourt = /\bAmtsgericht\b/iu.test(regWindow) ||
          /\b(?:Deutschland|Germany)\b/iu.test(text.slice(Math.max(0, regMatch.index - 320), regMatch.index + regMatch[0].length + 160));
        const beforeReg = text.slice(Math.max(0, regMatch.index - 400), regMatch.index);
        const nearby = ' ' + normalizeCompanyName(beforeReg) + ' ';
        const at = nearby.lastIndexOf(subject);
        const qualifier = at >= 0 ? nearby.slice(at + subject.length) : '';
        if (isGermanCourt && at >= 0 && !NON_BUYING_SITE.test(qualifier) &&
            !/\b(?:branch(?:es)?|zweigniederlassung|niederlassung|establishment|parent|supplier|customer|affiliate|subsidiar(?:y|ies))\b/iu.test(qualifier)) {
          const siteProof = proof(page, `Amtsgericht ${deRegister.court} ${deRegister.type} ${deRegister.number}`);
          if (siteProof) registrations.set('DE', { ...siteProof, kind: 'registration', country: 'DE' });
        }
      }
    }
  }
  return [...narrative, ...registrations.values()];
}

// Both L1 paths use the same admitted pages. Keep the legal text from an
// already-read home page without treating a second URL as implicitly allowed.
export async function marketPageEvidence(
  home: BuyerWebsitePage | undefined,
  retained: readonly BuyerWebsitePage[] | undefined,
  domain: string,
  name: string,
  mayMatch: (url: string) => Promise<boolean>,
): Promise<CompanyLocationEvidence[]> {
  const byUrl = new Map<string, BuyerWebsitePage>();
  if (home) byUrl.set(home.url, home);
  for (const page of retained ?? []) byUrl.set(page.url, page);
  const results: CompanyLocationEvidence[] = [];
  for (const page of byUrl.values()) {
    const facts = websiteBuyerLocations(page, domain, name);
    if (facts.length && (page.url === home?.url || await mayMatch(page.url))) results.push(...facts);
  }
  return results;
}

export function preferredCompanyCountry(locations: readonly CompanyLocationEvidence[]): CompanyLocationEvidence | undefined {
  // A group's buying site may qualify this market without relocating the parent.
  const preferred = locations.filter(fact => fact.kind === 'registration');
  return new Set(preferred.map(fact => fact.country)).size === 1 ? preferred[0] : undefined;
}

const EXPLICIT_BRANCH = /(?:^|[.!?]\s+)([\p{Lu}][\p{L}\d&' -]{2,75}?) (?:was (?:established|founded)|started|opened|has (?:grown|expanded)|expanded)\b[^.!?]{0,220}?\b(?:with|and (?:now )?(?:has|operates)) (?:its |our )?(?:own )?branches? (?:in|across|at)\b[^.!?]{2,80}/gu;
const OPERATES_BRANCH = /\b(?:we are|is|operates as) (?:a |an |the )?(?:local |regional |operating )?branch of ([\p{Lu}][\p{L}\d&' .-]{2,75}?)(?=[,.;]|\s(?:which|and|with|based|in)\b|$)/gu;
const INDEPENDENT_PURCHASING = /\b(?:our|this|the) (?:branch|subsidiary|company) (?:manages|handles|conducts|runs) (?:its|our) own (?:independent )?(?:purchasing|procurement)\b|\b(?:independent|separate) (?:purchasing|procurement) (?:team|function|decisions)\b/iu;

/** Only an explicit first-party statement can identify the group's purchasing office. */
export function groupProcurementResponsibility(page: CompanyOverviewPage, domain: string): SourcedCompanyFact | undefined {
  if (!companyWebsiteSource(page.url, domain)) return undefined;
  const statement = /(?:^|[.!?]\s+)(we (?:manage|handle|coordinate|centralise|centralize) (?:all )?(?:procurement|purchasing) for (?:the|our) (?:entire )?group)[.!?](?:\s|$)/iu
    .exec(page.text.normalize('NFKC').replace(/\s+/gu, ' '))?.[1];
  return statement ? proof(page, statement) : undefined;
}

export function websitePurchasingEvidence(page: CompanyOverviewPage, company: {
  name: string; domain: string; country: string | null;
}): Pick<BuyerSourceEvidence, 'purchasingGroup' | 'independentPurchasing'> {
  if (!companyWebsiteSource(page.url, company.domain)) return {};
  const text = page.text.normalize('NFKC').replace(/\s+/gu, ' ');
  if (INDEPENDENT_PURCHASING.test(text)) return { independentPurchasing: true };
  const country = normalizeCountryValue(company.country) ??
    inferredBuyerCountry({ domain: company.domain, legalName: company.name });
  if (!country) return {};
  const name = normalizeCompanyName(company.name);
  const owned = /(?:^|[.!?]\s+)(we are|[\p{Lu}][\p{L}\d &'()-]{2,76}? is) (?:a (?:wholly[- ]owned )?subsidiary of|part of) (?:the )?([\p{Lu}\d][\p{L}\d &'-]{1,65}?)(?: [Gg]roup)\b(?=[,.]|\s+(?:and|along|which)|$)/giu;
  const statements = page.text.normalize('NFKC').replace(/[^\S\n]+/gu, ' ').replace(/\n+/gu, '. ');
  for (const hit of statements.matchAll(owned)) {
    if (hit[1]!.toLowerCase() !== 'we are' && normalizeCompanyName(hit[1]!.slice(0, -3)) !== name) continue;
    const groupName = hit[2]!.trim();
    const fact = proof(page, hit[0].replace(/^[.!?]\s+/u, '').trim());
    if (fact && normalizeCompanyName(groupName).length >= 3) return { purchasingGroup: { ...fact, name: groupName, country } };
  }
  for (const hit of [...text.matchAll(OPERATES_BRANCH), ...text.matchAll(EXPLICIT_BRANCH)]) {
    const groupName = hit[1]!.trim();
    const groupKey = normalizeCompanyName(groupName);
    if (!groupKey.includes(' ') || groupKey === name || !name.startsWith(groupKey + ' ')) continue;
    const siteProof = proof(page, hit[0].replace(/^[.!?]\s+/u, '').trim());
    if (siteProof) return { purchasingGroup: { ...siteProof, name: groupName, country } };
  }
  return {};
}
