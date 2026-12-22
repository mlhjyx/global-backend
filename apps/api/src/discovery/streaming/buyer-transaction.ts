import { checkAgainstSchema } from '../../model-gateway/schema-validate';
import { restrictedSaleQuote } from './buyer-qualification';
import { salesPageHash } from '../../shared-facts/website-sales-evidence';
import { hasProductTerm } from '../product-intent';
import type { BUYER_ROLES } from '../buyer-verification';
import {
  buyerActivitySupported, buyerStatement, consistentProductUse, currentBusinessClause, directObject,
  merchantAttribution, ownedOfferContext, roleSupported, usableEvidenceLength, type BuyerActivity,
} from './buyer-activity';

export const TRANSACTION_ROLES = ['principal', 'purchaser', 'user', 'payer', 'seller'] as const;
type TransactionRole = typeof TRANSACTION_ROLES[number];
type Source = { readonly text: string; readonly originalHash: string; readonly url: string; readonly fetchedAt: string };
type Claim = {
  role: TransactionRole;
  state: 'located' | 'unlocated';
  pageHash?: string;
  sourceHash?: string;
  quoteHash?: string;
  partyHash?: string;
  actionHash?: string;
  itemHash?: string;
};
export type TransactionReview = {
  decision: 'verified' | 'pending' | 'excluded';
  reason: 'verified' | 'missing_source' | 'model_uncertain' | 'evidence_unbound' |
    'unsupported_exclusion' | 'conflicting_evidence' | 'excluded' | 'missing_support';
  claims: Claim[];
  saleContext?: SaleContext;
};

// Role extraction is advisory. Its only input to the audit trail is the
// location of a verbatim claim. Neither an actor label nor a located quote
// is a buying qualification. Omitted parties remain unknown.
const ROLE_ACTION: Record<TransactionRole, RegExp> = {
  payer: /\b(?:pay|pays|paid|paying|remitted|funded)\b|付款|支付|支払|付费/iu,
  principal: /\b(?:hire[ds]?|instruct(?:ed|s)?|commission(?:ed|s)?|appoint(?:ed|s)?)\b|委托|委託|依頼/iu,
  purchaser: /\b(?:buy|buys|bought|purchas\w+|procur\w+|sourc\w+|order(?:s|ed)?)\b|采购|代购|购入|発注|仕入|調達/iu,
  user: /\b(?:use[ds]?|using|integrat\w+|install\w*|process\w*|consum\w+|incorporat\w+)\b|使用|加工|装配|采用|組み込/iu,
  seller: /\b(?:(?:re)?sell(?:s|ing)?|(?:re)?sold|supply|supplies|distribut\w+|offer\w*|vend\w+|forni\w+|verkauf\w*)\b|经销|批发|销售|供货|販売|卸し/iu,
};

function wholeSpan(text: string, value: string): boolean {
  if (!value) return false;
  const word = /[\p{Script=Latin}\p{N}]/u;
  for (let pos = text.indexOf(value); pos >= 0; pos = text.indexOf(value, pos + 1)) {
    if (word.test(value[0]!) && word.test(text[pos - 1] ?? '')) continue;
    if (word.test(value.at(-1)!) && word.test(text[pos + value.length] ?? '')) continue;
    return true;
  }
  return false;
}

function canonical(value: unknown) {
  return typeof value === 'string' ? value.normalize('NFKC').replace(/\s+/gu, ' ').trim() : '';
}

const SALE_DISPOSITIONS = ['independent_resale', 'internal_use', 'agency_only', 'bundled_only', 'other_party', 'unknown'] as const;
type SaleContext = { state: 'unlocated' } | {
  state: 'located'; disposition: typeof SALE_DISPOSITIONS[number];
  sourceHash: string; pageHash: string; quoteHash: string;
};

// A disposition can challenge the selected sale, never establish one. Keep
// only a reference to the exact transaction already located on this page.
export function locateSaleContext(raw: unknown, source: Source | undefined,
  relationship: string, phrase: string): SaleContext {
  const missing = { state: 'unlocated' } as const;
  if (!source || !raw || typeof raw !== 'object' || !checkAgainstSchema(transactionFields.sale_context, raw).valid) return missing;
  const row = raw as Record<string, unknown>;
  const disposition = SALE_DISPOSITIONS.find(d => d === row.disposition);
  const quote = canonical(row.quote);
  const antecedent = canonical(row.antecedent);
  // Recover the actual separator from the already canonicalized source.
  // A sentence boundary need not insert whitespace, notably in CJK.
  const start = relationship.indexOf(antecedent);
  const after = start + antecedent.length;
  const join = antecedent && relationship[after] === ' ' ? ' ' : '';
  const span = antecedent + join + quote;
  if (!disposition || typeof row.antecedent !== 'string' || !quote || span.length > 360 ||
      !usableEvidenceLength(quote) || !wholeSpan(antecedent || quote, phrase) || span === phrase ||
      !relationship.includes(span) || relationship.indexOf(phrase) !== relationship.lastIndexOf(phrase) ||
      relationship.indexOf(span) !== relationship.lastIndexOf(span)) return missing;
  return { state: 'located', disposition, pageHash: source.originalHash, quoteHash: salesPageHash(span),
    sourceHash: salesPageHash(JSON.stringify([source.url, source.fetchedAt])) };
}

// These fields are optional for older answers. When supplied, constrain
// their shape before interpreting them or retaining any evidence digests.
export const transactionFields = {
  transaction_claims: { type: 'array', maxItems: 5, items: {
    type: 'object', additionalProperties: false, required: ['role', 'party', 'action', 'item', 'quote'],
    properties: {
      role: { type: 'string', enum: TRANSACTION_ROLES },
      party: { type: 'string', minLength: 1, pattern: '\\S', maxLength: 100 },
      action: { type: 'string', minLength: 1, pattern: '\\S', maxLength: 80 },
      item: { type: 'string', minLength: 1, pattern: '\\S', maxLength: 160 },
      quote: { type: 'string', minLength: 1, pattern: '\\S', maxLength: 360 },
    },
  } },
  sale_context: { anyOf: [{ type: 'null' }, {
    type: 'object', additionalProperties: false, required: ['antecedent', 'quote', 'disposition'],
    properties: {
      antecedent: { type: 'string', pattern: '^$|\\S', maxLength: 360 },
      quote: { type: 'string', minLength: 1, pattern: '\\S', maxLength: 360 },
      disposition: { type: 'string', enum: SALE_DISPOSITIONS },
    },
  }] },
};

// Preserve the output instructions without turning a malformed optional
// observation into a second model call. Validate before any local use.
// A supplied invalid context remains unlocated and blocks verification.
export const transactionHints = {
  transaction_claims: { description: JSON.stringify(transactionFields.transaction_claims) },
  sale_context: { description: JSON.stringify(transactionFields.sale_context) },
};

// Optional FIT annotations are not part of the six core decision fields.
// Keep only bounded excerpts from the admitted evidence. Retain a non-null
// invalid marker for an unusable context: deleting it would clear the veto.
export function filterFitAnnotations(data: unknown, pages: readonly Source[]): unknown {
  if (!data || typeof data !== 'object' || Array.isArray(data)) return data;
  const out = { ...data } as Record<string, unknown>;
  const onPage = (span: string) => !!span && pages.some(page => canonical(page.text).includes(span));
  if (out.sale_context != null) {
    const context = out.sale_context;
    const relationship = canonical(out.relationship_quote);
    const source = pages.find(page => relationship && canonical(page.text).includes(relationship));
    const located = locateSaleContext(context, source, relationship, canonical(out.product_phrase));
    if (located.state === 'unlocated') out.sale_context = false;
  }
  if (out.transaction_claims !== undefined) {
    const claims = out.transaction_claims;
    out.transaction_claims = !Array.isArray(claims) || claims.length > 5 ? [] : claims.filter(row => {
      if (!checkAgainstSchema(transactionFields.transaction_claims.items, row).valid) return false;
      const quote = canonical(row.quote);
      return onPage(quote) && [row.party, row.action, row.item].every(value => wholeSpan(quote, canonical(value)));
    });
  }
  return out;
}

export function locateTransactionClaims(raw: unknown, pages: readonly Source[],
  originals: readonly { url: string; text: string; fetchedAt?: string | null }[], terms: readonly string[]): Claim[] {
  if (!Array.isArray(raw) || raw.length > 5 || !checkAgainstSchema(transactionFields.transaction_claims, raw).valid) return [];
  const result: Claim[] = [];
  for (const row of raw) {
    if (!row || typeof row !== 'object') continue;
    const role = TRANSACTION_ROLES.find(value => value === row.role);
    if (!role) continue;
    const quote = canonical(row.quote);
    const party = canonical(row.party);
    const action = canonical(row.action);
    const item = canonical(row.item);
    const page = quote.length <= 360 && usableEvidenceLength(quote) && party.length <= 100 &&
      action.length <= 80 && item.length <= 160 && ROLE_ACTION[role].test(action) &&
      [party, action, item].every(part => wholeSpan(quote, part)) &&
      hasProductTerm(item, terms) && pages.find(p => canonical(p.text).includes(quote) && originals.some(o =>
        o.url === p.url && o.fetchedAt === p.fetchedAt && salesPageHash(o.text) === p.originalHash &&
        canonical(o.text).includes(quote)));
    result.push(page ? { role, state: 'located', pageHash: page.originalHash,
      sourceHash: salesPageHash(JSON.stringify([page.url, page.fetchedAt])), quoteHash: salesPageHash(quote),
      partyHash: salesPageHash(party), actionHash: salesPageHash(action), itemHash: salesPageHash(item) } :
      { role, state: 'unlocated' });
  }
  return result;
}

// Use a single explicit, identical stock code as a join key. A shared
// domain, a brand, or two adjacent products is insufficient. The ordinary
// role, source, scope and action checks must still succeed.
function stockCode(quote: string) {
  const ids = [...quote.matchAll(/\bSKU(?:\s*[:#]\s*|\s+)([A-Z0-9][A-Z0-9_-]{2,39})(?![\p{L}\d_/-])/giu)];
  return ids.length === 1 && /\d/u.test(ids[0]![1]!) ? { label: ids[0]![0], id: ids[0]![1] } : undefined;
}
export function sameStockOffer(input: {
  productPage: string; tradePage: string; productLayout: string; tradeLayout: string; productQuote: string; tradeQuote: string;
  phrase: string; terms: readonly string[]; products: readonly string[];
  companyName: string; role: typeof BUYER_ROLES[number]; basis?: BuyerActivity;
}): boolean {
  const { productPage, tradePage, productQuote, tradeQuote, phrase, terms, products, companyName, role, basis } = input;
  if (basis !== 'sale' || !['distributor', 'ecommerce_seller'].includes(role)) return false;
  const entrySku = stockCode(productQuote);
  const offerSku = stockCode(tradeQuote);
  if (!entrySku || entrySku.id !== offerSku?.id || !productQuote.includes(phrase)) return false;
  const code = entrySku.label;
  if (restrictedSaleQuote(tradePage, tradeQuote, [offerSku.label]) ||
      restrictedSaleQuote(productPage, productQuote, [code, ...terms])) return false;
  const product = buyerStatement(productPage, productQuote, phrase, basis, companyName);
  const trade = buyerStatement(tradePage, tradeQuote, offerSku.label, basis, companyName);
  if (!product || !trade || !currentBusinessClause(product) || !currentBusinessClause(trade)) return false;
  if (merchantAttribution(input.productLayout, productQuote) || merchantAttribution(input.tradeLayout, tradeQuote)) return false;
  if (!ownedOfferContext(input.productLayout, product) || !ownedOfferContext(input.tradeLayout, trade)) return false;
  if (!roleSupported(role, trade, basis) || !buyerActivitySupported(trade, [offerSku.label], basis, companyName)) return false;
  // A code in another list item, sentence, or comparison cannot qualify
  // this product. The quoted relation must name the candidate's catalogue.
  const entry = productQuote.split(/[.!?;。！？|]/u).find(line => line.includes(code) && line.includes(phrase));
  if (!entry || !/\bour (?:catalog(?:ue)?|product|range|shop|store)\b|本公司目录|当社のカタログ/iu.test(entry)) return false;
  const between = entry.slice(entry.indexOf(phrase) + phrase.length, entry.indexOf(code)).trim();
  if (entry.indexOf(phrase) >= entry.indexOf(code) || !/^(?:under|with|as|[:,(—-])?$/iu.test(between)) return false;
  return terms.some(term => hasProductTerm(phrase, [term]) && directObject(entry, term) &&
    consistentProductUse(term, entry, products));
}

// The product must be the object of production (the subject in passive
// voice). Stop before another predicate or an attached component, including
// punctuation already folded to ASCII by the sales evidence pipeline.
function makesTarget(line: string, terms: readonly string[], excludeManufacturers: boolean): boolean {
  const exclusive = /\bwe (?:only|exclusively) manufacture and sell our own (.+)|(?:我们|本公司)仅销售自产(.+)/iu.exec(line);
  if (!exclusive && !excludeManufacturers) return false;
  const item = exclusive
    ?? /\bwe (?:produce|manufacture|make) everything in[- ]house,? including (.+)/iu.exec(line)
    ?? /\bwe (?:produce|manufacture|make) (?:and (?:assemble|process|install) )?(.+?) (?:in|at) our (?:own )?(?:factory|plant)\b/iu.exec(line)
    ?? /^(?:our )?([^,;]+?) (?:is|are) manufactured (?:in|at) our (?:own )?(?:factory|plant)\b/iu.exec(line.trim())
    ?? /\bproduce direttamente (.+?) nei propri stabilimenti\b|\bwir produzieren (.+?) im eigenen werk\b/iu.exec(line)
    ?? /(?:我司|本公司|我们)(?:在自有工厂生产|自行生产|自产)(.+)/u.exec(line);
  const boundary = /[,;，；。]|\b(?:with|using|fitted|equipped|including|containing|mit|con|and (?:fit|integrate|use|install|assemble|process|buy))\b|并|使用|采用|装配|配备|配套|配有|配置|内含|含有|包含|(?<=\p{Script=Han})(?:含|配(?!件))/iu;
  const phrase = item?.slice(1).find(Boolean);
  if (!phrase) return false;
  // A connector inside the confirmed name is not a component boundary.
  // Keep the original suffix so accessories cannot pass as the article.
  return terms.some(term => {
    const start = phrase.toLowerCase().indexOf(term.toLowerCase());
    if (start >= 0 && /\p{Script=Han}/u.test(term)) {
      const first = boundary.exec(phrase);
      if (first && first.index < start) return false;
      // Keep suffixes such as 配件 attached, but do not let a later
      // component supply a second, independent occurrence of the name.
      const end = start + term.length;
      const after = Array.from(phrase.matchAll(new RegExp(boundary.source, 'giu'))).find(hit => hit.index >= end);
      const object = after ? phrase.slice(0, after.index) : phrase;
      return directObject(object, term);
    }
    const object = phrase.split(boundary, 1)[0]!;
    return hasProductTerm(object, [term]) && directObject(object, term);
  });
}

// A shared manufacturing predicate or a repeated in-house assembly step
// does not establish downstream demand. Keep other actions in the same
// sentence (and all independent statements) available as counterevidence.
function withoutProductionSteps(line: string, terms: readonly string[]): string {
  return line.replace(/\b(we (?:produce|manufacture|make)) and (?:assemble|process|install)\b/giu, '$1')
    .replace(/\band (?:assemble|process|install) ([^,;]+?) in[- ]house\b/giu, (step, item: string) =>
      terms.some(term => term.toLowerCase() === item.toLowerCase()) ? '' : step);
}

// Do not let the predicted role or a missing product span suppress
// contrary source facts. An unqualified introduction is not a reason
// to exclude a business. A denial must be about the target itself.
export function exclusionSupported(quote: string, original: string, pages: readonly Source[], terms: readonly string[],
  companyName: string, criteria?: { excludeManufacturers: boolean; otherBusiness: boolean; phrase: string }): boolean {
  if (!terms.length || !quote) return false;
  const prefix = original.slice(0, original.indexOf(quote)).split(/[.!?。！？;\n]/u).at(-1) ?? '';
  if (/["“«「『]|\b(?:testimonial|review|quoted|says|said|customer story)\b|客户(?:表示|评价)/iu.test(prefix + quote)) return false;
  const exclusive = /\bwe (?:only|exclusively) (?:repair|service|rent)\b|(?:我们|本公司)仅(?:提供维修|维修)/iu;
  // A repeated first-party production verb can introduce another item.
  // A component, qualifier, or change of subject cannot inherit that verb.
  const sentences = quote.replace(/((?:本公司|我们|我司)在自有工厂生产)([^，,。；;]+)[，,]也生产/gu, '$1$2。$1')
    .split(/[。！？;\n]|[.!?](?:\s|$)/u);
  const facts = pages.flatMap(page => page.text.split(/[。！？;\n]|[.!?](?:\s|$)/u))
    .filter(line => hasProductTerm(line, terms));
  const production = sentences.filter(line => makesTarget(line, terms, !!criteria?.excludeManufacturers)).map(line => line.trim());
  const exclusivePeer = production.length > 0 && currentBusinessClause(quote) &&
    !/\b(?:customers?|clients?|partner|subsidiary|suppliers?|third.party)\b|客户|供应商/iu.test(quote);
  const downstream = ['sourcing', 'use', 'integration', 'contract'] as const;
  if (facts.some(line => {
    const evidence = exclusivePeer && production.includes(line.trim())
      ? withoutProductionSteps(line, terms) : line;
    return downstream.some(action => buyerActivitySupported(evidence, terms, action, companyName));
  })) return false;
  const external = /\b(?:buy|buys|purchase|purchases|procure|source|import|imports|outsourc\w*|third.party|external suppliers?|contract manufacturers?)\b|采购|外包|外购|代工|进口|委托生产|acquistiamo|importiamo|einkauf/iu;
  if (exclusivePeer && !pages.some(p => external.test(p.text)) && !facts.some(line =>
      !quote.includes(line.trim()) && buyerActivitySupported(line, terms, 'sale', companyName))) return true;
  if (facts.some(line => !exclusive.test(line) && buyerActivitySupported(line, terms, 'sale', companyName))) return false;
  if (sentences.some(line => terms.some(term => hasProductTerm(line, [term]) && directObject(line, term)) &&
      (exclusive.test(line) || /\bwe (?:do not|never|no longer) (?:buy|sell|stock|distribute|supply|use)\b|(?:我们|我司|本公司)(?:不再|从未|不)(?:采购|供应|销售|经营)/iu.test(line)))) return true;
  // A different speciality is stronger than another listed product.
  // Require an explicit focus, or an independently repeated product
  // in first-party trade copy plus a conflicting hard gate. A single
  // item, a generic enterprise description or a contact page cannot veto.
  if (facts.length || !currentBusinessClause(quote)) return false;
  const specialism = /(?:^|[.!?]\s+)(?:(?:we are|our company is) (?:an? )?(?:[\p{L}-]+ ){0,3}(?:law firm|marketing agency|insurance provider|accounting firm)\b|we speciali[sz]e in |our (?:main|core) business is |wir sind auf .+ spezialisiert|wir sind spezialisiert auf |la nostra (?:attività|attivita) principale (?:è|e) |siamo specializzati (?:in|nella) |nous sommes spécialisés dans |nos especializamos en |(?:我司|我们|本公司)(?:主营|专注于|专业生产|专业从事)|当社は.+を専門)/iu;
  if (specialism.test(quote) && !/\b(?:services|products|solutions|our customers|our clients|quality|innovation)\s*[.!]?$/iu.test(quote)) return true;
  const phrase = criteria?.phrase;
  if (!criteria?.otherBusiness || !phrase || !wholeSpan(quote, phrase) ||
      !directObject(quote, phrase) || !/\p{L}{4}/u.test(phrase) ||
      !/\p{L}+[ -]\p{L}+/u.test(phrase) ||
      /\b(?:company|services|suppliers?|business|manufacturers?|solutions|worldwide|industr(?:y|ial)|quality|products?|customers?|partners?|service|repairs?|accessories|spare parts)\b/iu.test(phrase)) return false;
  // Corroboration must occur outside the quoted span. Even if a menu
  // repeats an item, require a concrete first-party business predicate.
  const remainder = original.replace(quote, ' ');
  return hasProductTerm(remainder, [phrase]) && buyerActivitySupported(quote, [phrase], 'sale', companyName) &&
    /\b(?:we |our |wir |nous |siamo |vendiamo |distribuiamo )/iu.test(quote);
}
