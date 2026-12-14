import { sellerWebsiteUrlKey } from '../adapters/site-links';
import { isWebsiteOfferingNoise } from '../discovery/offering-noise-filter';
import {
  extractModelCodes,
  extractQuantities,
  readCachedPageLines,
  type NormalizedQuantity,
} from './claim-evidence-grounding';
import { isMarketEvidenceOnlyEventOrControl } from './understanding-markets';
import {
  applySanitizedWebsiteOfferingSpan,
  hasReviewableWebsiteOfferingEvidence,
  isDownloadLinkOrSpecDisclaimer,
  isPrimaryPageProduct,
  resolveProvenSpecCardOwnerLine,
  resolveWebsiteClaimEvidence,
  resolveWebsiteOfferingEvidence,
  type ExtractedWebsiteClaim,
  type ExtractedWebsiteOffering,
  type WebsiteEvidenceSiteContext,
  type WebsiteEvidenceSpan,
} from './website-claim-evidence';
import { classifyWebsiteOfferingBlockPurpose } from './website-offering-block-purpose';
import {
  isIndustryQuestionTitleOnly,
  isThirdPartySubjectAttribution,
} from './website-subject-grounding';

export interface MergeableWebsiteOffering extends ExtractedWebsiteOffering {
  confidence: number;
}

export interface WebsiteOfferingMergeResult<
  T extends MergeableWebsiteOffering = MergeableWebsiteOffering,
> {
  readonly offerings: T[];
  readonly stats: {
    readonly specsAttached: number;
    readonly offeringsAdded: number;
  };
}

const INVISIBLE = /[\u00ad\u200b\u2060\ufeff]/gu;

/**
 * Editorial, corporate, news, ESG, history, HR, legal and contact path filter
 * used solely to gate claims-to-offerings merging (kept separate from page-role
 * URL eligibility in `site-links.ts`, with whole-segment matching so hyphenated
 * product paths like `/products/non-contact-displacement-sensors` stay eligible).
 */
const NON_PRODUCT_MERGE_PATH_RE =
  /(?:^|\/)(?:news(?:room)?|press|media|blogs?|articles?|insights?|events?|live|actualidad|actualit[eé]s?|aktuelles|notizie|noticias(?:[-_]corporativas)?|neuigkeiten|ferias|agenda|veranstaltungen|about(?:[-_]us)?|company|corporate|unternehmen|azienda|quienes[-_]somos|qui[eé]nes[-_]somos|sobre[-_][\p{L}]+|a[-_]propos(?:[-_]de[-_][\p{L}]+)?|qui[-_]sommes[-_]nous|(?:u|ue|ü)ber[-_][\p{L}]+|chi[-_]siamo|(?:il|el|le|the)[-_]?(?:gruppo|grupo|groupe|group)|(?:la[-_])?nostra[-_]storia|history|story|geschichte|histoire|historia|sostenibilit[aà]|sostenibilidad|sustainability|nachhaltigkeit|durabilit[eé]|esg|csr|investors?|careers?|jobs?|karriere|carrieres|recrutement|lavora[-_]con[-_]noi|trabaja[-_]con[-_]nosotros|empleo|contact(?:[-_]us)?|contacto(?:s)?|contatti|contattaci|kontakt(?:[-_]ansprechpartner)?|contato|legal|privacy|privacidad|confidentialit[eé]|datenschutz|impressum|imprint|aviso[-_]legal|mentions[-_]legales|store[-_]locator|新闻|资讯|关于|公司简介|招聘|联系|会社概要|会社情報|企業情報|採用情報|お問い合わせ)(?=$|\/|\.[a-z]+$)/iu;

/** Return true when a page URL is eligible for conservative claims-to-offerings merging. */
export function isEligibleClaimToOfferingMergeUrl(sourceUrl: string | null | undefined): boolean {
  if (!sourceUrl) return true;
  try {
    const path = decodeURIComponent(new URL(sourceUrl).pathname);
    return !NON_PRODUCT_MERGE_PATH_RE.test(path);
  } catch {
    return false;
  }
}

const TECHNICAL_ATTR_KEYS = ['params', 'certifications', 'materials', 'moq', 'lead_time'] as const;

function countOfferingTechnicalAttrEntries(attributes: Record<string, unknown> | undefined): number {
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return 0;
  let total = 0;
  for (const key of TECHNICAL_ATTR_KEYS) {
    const val = attributes[key];
    if (Array.isArray(val)) {
      total += val.filter((v) => v !== null && v !== undefined && String(v).trim().length > 0).length;
    } else if (typeof val === 'string' && val.trim().length > 0) {
      total += 1;
    } else if (typeof val === 'number' || typeof val === 'boolean') {
      total += 1;
    }
  }
  return total;
}

/**
 * Richness-aware cross-page offering deduplication tie-breaker shared by fast & deep persistence.
 * Never lets a bare homepage summary card overwrite a dedicated subpage offering carrying technical specs.
 */
export function shouldPreferMergedWebsiteOffering(
  candidate: { confidence?: number; attributes?: Record<string, unknown>; description?: string; sourceUrl: string },
  prior: { confidence?: number; attributes?: Record<string, unknown>; description?: string; sourceUrl: string } | undefined,
  homepageUrl: string,
): boolean {
  if (!prior) return true;
  const candConf = candidate.confidence ?? 0;
  const priorConf = prior.confidence ?? 0;
  const candAttrs = countOfferingTechnicalAttrEntries(candidate.attributes);
  const priorAttrs = countOfferingTechnicalAttrEntries(prior.attributes);

  if (candAttrs > 0 && priorAttrs === 0 && candConf >= priorConf - 0.2) return true;
  if (priorAttrs > 0 && candAttrs === 0 && priorConf >= candConf - 0.2) return false;
  if (candAttrs !== priorAttrs && Math.abs(candConf - priorConf) <= 0.15) {
    return candAttrs > priorAttrs;
  }

  let homeKey = '';
  let candKey = '';
  let priorKey = '';
  try { homeKey = sellerWebsiteUrlKey(homepageUrl); } catch { /* ignore */ }
  try { candKey = sellerWebsiteUrlKey(candidate.sourceUrl); } catch { /* ignore */ }
  try { priorKey = sellerWebsiteUrlKey(prior.sourceUrl); } catch { /* ignore */ }
  const candIsSubpage = Boolean(homeKey && candKey && candKey !== homeKey);
  const priorIsSubpage = Boolean(homeKey && priorKey && priorKey !== homeKey);
  if (candIsSubpage !== priorIsSubpage && Math.abs(candConf - priorConf) <= 0.1) {
    return candIsSubpage;
  }
  if (candConf !== priorConf) return candConf > priorConf;
  return (candidate.description?.length ?? 0) > (prior.description?.length ?? 0);
}

const EXPERIENCE_OR_AGE_RE =
  /\b(?:\d+\+?\s*(?:years?|yrs?|años|anni|ans|jahren?|jaren|decades?|d[ée]cadas?)|anniversar(?:y|io)|aniversario|anniversaire|jubil[äa]um|(?:founded|established|since|seit|desde|dal|depuis)\s+(?:in\s+)?(?:18|19|20)\d{2})\b|(?:年(?:以上)?(?:经验|历史|专业|专注)|周年|始创于|成立于)/iu;

const CORPORATE_SCALE_STAT_RE =
  /\b\d[\d.,\s]*\+?\s*(?:employees?|staff|workers?|people|collaborateurs?|mitarbeiter\w*|empleados?|dipendenti|countries|pa[ií]ses|pays|l[äa]nder|paesi|subsidiaries|filiales?|plants?|factories|sites?|locations?|customers?|clients?)\b|(?:\d+\s*(?:余?名|多名|万名)?(?:员工|国家|子公司|工厂))/iu;

const NON_TECHNICAL_SPEC_DIMS = new Set(['time_month', 'time_day', 'count', 'line_count']);

const TECHNICAL_SPEC_HINT_RE =
  /\b(?:ratio|torque|backlash|arcmin|axis|axes|eje|ejes|recorridos?|rpm|kw|hp|bar|mpa|kpa|psi|mm|cm|kg|kgs|litres?|liters?|nm|kn|db|hz|mhz|ip\d{2}|sk\s*\d+|iso\s*\d+|din\s*\d+|316l?|304|5[- ]?(?:axis|ejes|achsen)|±?\s*\d+\s*[°º]|ø\s*\d+)\b/iu;

const CERTIFICATION_STANDARD_RE =
  /\b(?:iso\s*\d+|ce\b|ul\s*\d*|csa\b|t[üu]v|sgs|3-a\b|ehedg|fda|gmp|haccp|atex|rohs|reach|iatf\s*\d*|asme|din\s*\d+|iec\s*\d+|nsf|halal|kosher|certif(?:ied|iable|ication|icado|icato|i[ée]|iziert)|zertifiz\w*)\b|认证/iu;

const EVENT_OR_NEWS_DISQUALIFIER_RE =
  /\b(?:exhibit(?:s|ed|ing)?\s+(?:our|at|in)|trade\s+(?:show|fair)|exhibition|fiera|fiere|ferias?|fachmesse|messe|booth|stand\s+\w+|dal\s+\d{1,2}\s+al\s+\d{1,2}|from\s+\d{1,2}\s+to\s+\d{1,2}|acquisit[ao]|acquired|[üu]bernommen|rachet[ée]|adquiri[oó])\b/iu;

const COMPANY_INTRO_OR_SLOGAN_RE =
  /\b(?:is\s+a\s+(?:leading|global|specialized|world|trusted)\s+(?:manufacturer|provider|supplier|company|group)|es\s+un\s+fabricante\s+especializado|premier\s+constructeur\s+mondial|technologiepionier|filosof[ií]a|philosoph(?:y|ie)|fort\s+de\s+(?:son\s+expertise|\d+\s+ans)|enjoy\s+the\s+taste|streamline\s+your|sea\s+cual\s+sea|au\s+c[œo]ur\s+des\s+usines|dans\s+un\s+monde|advancements\s+in|als\s+partner\s+profitieren|ob\s+f[üu]r\s+|whether\s+it\s+is\s+supplying|responsables?\s+hse|zukunftsorientiertes\s+maschinenkonzept|accompagn\w+\s+les\s+plus\s+grands|support\s+your\s+entire\s+equipment\s+lifecycle|help\s+you\s+select|deep\s+understanding\s+of|world-leading\s+expertise|thanks\s+to\s+a\s+wide\s+variety|en\s+r[ée]pondant\s+aux\s+sp[ée]cificit[ée]s|garantissent\s+une)\b/iu;

const CUSTOMER_CASE_HEADER_RE = /^(?:["“«]|[A-Z0-9][A-Z0-9\s-]{2,24}_)/u;

const NON_PRODUCT_HEADLINE_PREFIX_RE =
  /^(?:cat[aá]logo|catalog(?:ue)?|brochure|ve\s+la\s+luz|descubre|discover|entdecken|scopri|d[ée]couvrez|new\s+generation|nueva\s+generaci[oó]n)\b/iu;

const NEGATED_OR_FEATURE_NAME_RE =
  /\b(?:no\s+additional|not\s+required|without\s+|sin\s+necesidad|ohne\s+|sans\s+|low\s+power\s+requirement|ofrecen\s+centrifugado)\b|;/iu;

/** Return true when a quote expresses company age, founding year, experience years, or corporate scale rather than a product technical specification. */
export function isCompanyAgeOrCorporateScaleNonSpec(text: string): boolean {
  const clean = text.replace(INVISIBLE, '').trim();
  if (!clean) return true;
  const qs = extractQuantities(clean);
  const hasTechnicalQty = qs.some((q) => !NON_TECHNICAL_SPEC_DIMS.has(q.dimension));
  if (hasTechnicalQty) return false;
  if (EXPERIENCE_OR_AGE_RE.test(clean) || CORPORATE_SCALE_STAT_RE.test(clean)) return true;
  return false;
}

const ANCHOR_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'your', 'our', 'all', 'more', 'most', 'into',
  'del', 'las', 'los', 'una', 'para', 'con', 'por', 'que', 'sus', 'mas', 'todo', 'toda',
  'der', 'die', 'das', 'und', 'fur', 'mit', 'von', 'aus', 'den', 'dem', 'des', 'ein', 'eine',
  'les', 'des', 'une', 'pour', 'avec', 'dans', 'par', 'sur', 'aux', 'vos', 'nos', 'tout',
  'per', 'del', 'della', 'delle', 'degli', 'nel', 'nella', 'che', 'piu',
  'industrial', 'industriales', 'industrielle', 'series', 'serie', 'line', 'linea', 'range', 'gama',
  'system', 'systems', 'sistema', 'sistemas', 'machine', 'machines', 'macchine', 'maschinen',
  'solution', 'solutions', 'soluzioni', 'soluciones', 'losungen', 'equipment', 'product', 'products',
  'high', 'small', 'scale', 'new', 'standard', 'automatic', 'automatiche', 'modular', 'flexible',
  'ratio', 'torque', 'backlash', 'max', 'min', 'axis', 'eje', 'ejes', 'recorridos', 'hasta',
  // Generic material / component words that must not misbind a main-unit spec onto an accessory.
  'stainless', 'steel', 'alloy', 'aluminum', 'aluminium', 'copper', 'motor', 'table', 'frame',
  'compact', 'hygienic', 'powder', 'liquid', 'water', 'design', 'construction', 'chassis', 'contact',
  'parts', 'unit', 'units', 'type', 'model', 'models', 'speed', 'power', 'pressure', 'temperature',
]);

function stripDiacritics(raw: string): string {
  return raw.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

function normalizeKey(raw: string): string {
  return stripDiacritics(raw.normalize('NFKC').replace(INVISIBLE, ''))
    .replace(/[^\p{L}\d]+/gu, ' ')
    .trim();
}

function extractDistinctiveTokens(raw: string): Set<string> {
  const out = new Set<string>();
  const clean = raw.normalize('NFKC').replace(INVISIBLE, '').trim();
  for (const code of extractModelCodes(clean)) out.add(code.toLowerCase());
  for (const m of clean.matchAll(/(?<![\p{L}\d])([A-Z]{2,6}\d{0,4})(?![\p{L}\d])/gu)) {
    const tok = m[1]!.toLowerCase();
    if (!ANCHOR_STOPWORDS.has(tok) && !/^(?:iso|din|eu|us|uk|it|es|de|fr|iot|cnc|plc|mm|kg|nm|kw|hz)$/u.test(tok)) {
      out.add(tok);
    }
  }
  for (const m of clean.matchAll(/[\p{L}]{4,}/gu)) {
    const norm = stripDiacritics(m[0]!);
    if (!ANCHOR_STOPWORDS.has(norm)) {
      out.add(norm);
      if (norm.length >= 6 && norm.endsWith('s')) out.add(norm.slice(0, -1));
    }
  }
  return out;
}

function isPrimaryPageOffering(
  offering: ExtractedWebsiteOffering,
  pageText: string,
  context?: WebsiteEvidenceSiteContext,
): boolean {
  const nameTokens = extractDistinctiveTokens(offering.name);
  if (nameTokens.size === 0) return false;
  const headTokens = extractDistinctiveTokens(pageText.slice(0, 450));
  let headHits = 0;
  for (const tok of nameTokens) if (headTokens.has(tok)) headHits++;
  if (headHits >= 2 || (headHits >= 1 && nameTokens.size === 1)) return true;
  if (context?.sourceUrl) {
    try {
      const slug = decodeURIComponent(new URL(context.sourceUrl).pathname).replace(/[^a-zA-Z0-9\p{L}]+/gu, ' ');
      const slugTokens = extractDistinctiveTokens(slug);
      for (const tok of nameTokens) if (slugTokens.has(tok)) return true;
    } catch { /* ignore invalid URL */ }
  }
  return false;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function offeringSerializedText(offering: ExtractedWebsiteOffering): string {
  const attrStr = offering.attributes ? JSON.stringify(offering.attributes) : '';
  return `${offering.name} ${offering.description ?? ''} ${attrStr} ${offering.evidence ?? ''}`;
}

function offeringAlreadyCoversSpec(offering: ExtractedWebsiteOffering, rawQuote: string): boolean {
  const hay = normalizeKey(offeringSerializedText(offering));
  const needle = normalizeKey(rawQuote);
  if (!needle) return true;
  if (hay.includes(needle)) return true;
  // Do not treat an explicit axis/key-labeled spec (e.g. "Eje Z: 1100 mm (Op. 1300 mm)") as already
  // covered just because the same numeric lengths appeared on another axis (e.g. Eje Y: 1100 mm).
  if (/\b(?:eje|axis|achse|axe)\s*[xyzabc]\s*[:：]/iu.test(rawQuote)) {
    return false;
  }
  const qs = extractQuantities(rawQuote);
  if (qs.length > 0) {
    const offQs = extractQuantities(offeringSerializedText(offering));
    const allQtyCovered = qs.every((q) =>
      offQs.some((o) => o.dimension === q.dimension && Math.abs(o.value - q.value) <= Math.max(1e-6, Math.abs(o.value) * 1e-4)),
    );
    if (allQtyCovered && qs.length >= 2) return true;
  }
  return false;
}

function appendAttributeEntry(
  attributes: Record<string, unknown> | undefined,
  key: 'params' | 'certifications' | 'features',
  value: string,
): Record<string, unknown> {
  const next: Record<string, unknown> = isPlainRecord(attributes) ? { ...attributes } : {};
  const current = next[key];
  if (Array.isArray(current)) {
    const existing = current.map((item) => normalizeKey(String(item)));
    if (!existing.includes(normalizeKey(value))) {
      next[key] = [...current, value];
    }
  } else if (typeof current === 'string' && current.trim()) {
    if (!normalizeKey(current).includes(normalizeKey(value))) {
      next[key] = `${current.trim()}; ${value}`;
    }
  } else {
    next[key] = [value];
  }
  return next;
}

function findMatchingCardOfferingIndex<T extends MergeableWebsiteOffering>(
  offerings: readonly T[],
  ownerLineText: string,
): number {
  const ownerNorm = normalizeKey(ownerLineText);
  if (!ownerNorm) return -1;
  // 1. Exact evidence match to the proven owner line.
  for (let i = 0; i < offerings.length; i++) {
    const evNorm = normalizeKey(offerings[i]!.evidence ?? '');
    if (evNorm && (evNorm === ownerNorm || evNorm.includes(ownerNorm) || ownerNorm.includes(evNorm))) {
      return i;
    }
  }
  // 2. Highest unique token overlap against offering name (must be unambiguous).
  const ownerTokens = extractDistinctiveTokens(ownerLineText);
  if (ownerTokens.size === 0) return -1;
  let bestIdx = -1;
  let bestScore = 0;
  let tied = false;
  for (let i = 0; i < offerings.length; i++) {
    const offTokens = extractDistinctiveTokens(offerings[i]!.name);
    let hits = 0;
    for (const tok of offTokens) if (ownerTokens.has(tok)) hits++;
    if (hits >= 2 && hits > bestScore) {
      bestScore = hits;
      bestIdx = i;
      tied = false;
    } else if (hits > 0 && hits === bestScore) {
      tied = true;
    }
  }
  return tied ? -1 : bestIdx;
}

const SUBMODEL_CODE_IN_NAME_RE = /\b[A-Z]{2,6}\d[A-Z0-9]{0,3}\b/u;

function hasModelCodeInOfferingName(name: string): boolean {
  return extractModelCodes(name).size > 0 || SUBMODEL_CODE_IN_NAME_RE.test(name);
}

function attachSpecClaimToOfferings<T extends MergeableWebsiteOffering>(
  offerings: T[],
  claim: ExtractedWebsiteClaim,
  span: WebsiteEvidenceSpan,
  pageText: string,
  siteContext: WebsiteEvidenceSiteContext,
): boolean {
  const rawQuote = span.rawQuote.replace(INVISIBLE, '').trim();
  if (!rawQuote || rawQuote.length > 260) return false;
  if (isCompanyAgeOrCorporateScaleNonSpec(rawQuote) || isCompanyAgeOrCorporateScaleNonSpec(claim.statement)) {
    return false;
  }
  if (isThirdPartySubjectAttribution(claim.statement, rawQuote, siteContext, { kind: 'offering' })) {
    return false;
  }

  const isCert = claim.type === 'certification';
  if (isCert) {
    if (!CERTIFICATION_STANDARD_RE.test(rawQuote)) return false;
    if (/\b(?:data\s+dossier|documentation\s+packages?|document\s+packages?|regulatory\s+documentation)\b/iu.test(rawQuote)) {
      return false;
    }
  } else {
    if (isDownloadLinkOrSpecDisclaimer(rawQuote) || isDownloadLinkOrSpecDisclaimer(claim.statement)) return false;
    const qs: NormalizedQuantity[] = extractQuantities(rawQuote);
    if (qs.length === 0 && !TECHNICAL_SPEC_HINT_RE.test(rawQuote)) return false;
    if (EVENT_OR_NEWS_DISQUALIFIER_RE.test(rawQuote)) return false;
  }

  const attrKey: 'params' | 'certifications' = isCert ? 'certifications' : 'params';
  const claimBlock = classifyWebsiteOfferingBlockPurpose({
    offering: { name: claim.statement, evidence: rawQuote },
    pageText,
    startChar: span.startChar,
    endChar: span.endChar,
    rawQuote,
    sourceUrl: siteContext.sourceUrl,
  });
  if (!claimBlock.allowSpecs) return false;
  const tryCommit = (idx: number, widenedEvidence?: string): boolean => {
    const target = offerings[idx]!;
    if (offeringAlreadyCoversSpec(target, rawQuote)) return false;
    const nextAttrs = appendAttributeEntry(target.attributes, attrKey, rawQuote);
    let candidateEvidence: string;
    if (widenedEvidence) {
      candidateEvidence = widenedEvidence;
    } else if (target.evidence && !normalizeKey(target.evidence).includes(normalizeKey(rawQuote))) {
      const existingParts = target.evidence.split(/\s*(?:\.{3}|…)\s*/u).map((p) => p.trim()).filter(Boolean);
      const posOf = (seg: string): number => {
        const direct = pageText.indexOf(seg);
        if (direct >= 0) return direct;
        const firstLine = seg.split(/\r?\n/u)[0]?.trim() ?? '';
        const linePos = firstLine ? pageText.indexOf(firstLine) : -1;
        return linePos >= 0 ? linePos : Number.MAX_SAFE_INTEGER;
      };
      const ordered = [...existingParts, rawQuote].sort((a, b) => posOf(a) - posOf(b));
      candidateEvidence = ordered.join(' ... ');
    } else {
      candidateEvidence = target.evidence ?? rawQuote;
    }
    const candidate: T = {
      ...target,
      attributes: nextAttrs,
      evidence: candidateEvidence,
    };
    const verified = resolveWebsiteOfferingEvidence(candidate, pageText, siteContext);
    if (!verified || !hasReviewableWebsiteOfferingEvidence(candidate, siteContext)) {
      return false;
    }
    const committed = applySanitizedWebsiteOfferingSpan(candidate, verified);
    if (!committed.attributes || Object.keys(committed.attributes).length === 0) {
      return false;
    }
    offerings[idx] = committed;
    return true;
  };

  // Rule 1A: Proven spec-above-title card owner line (strict — never falls through to another card).
  const provenOwner = resolveProvenSpecCardOwnerLine(pageText, span.startChar, span.endChar);
  if (provenOwner) {
    const idx = findMatchingCardOfferingIndex(offerings, provenOwner.text);
    if (idx < 0) return false;
    const cardSpan = pageText.slice(span.startChar, provenOwner.endChar);
    return tryCommit(idx, cardSpan);
  }

  // Rule 1B: Exact model code binding.
  const claimModels = extractModelCodes(`${claim.statement} ${rawQuote}`);
  if (claimModels.size > 0) {
    let attached = false;
    for (let i = 0; i < offerings.length; i++) {
      const offModels = extractModelCodes(`${offerings[i]!.name} ${offerings[i]!.evidence ?? ''}`);
      if (offModels.size === 0) continue;
      const allPresent = [...claimModels].every((m) => offModels.has(m));
      if (allPresent && tryCommit(i)) attached = true;
    }
    return attached;
  }

  // If an existing offering on this page already carries this unscoped spec verbatim, do not spread it to accessories.
  if (offerings.some((off) => offeringAlreadyCoversSpec(off, rawQuote))) {
    return false;
  }

  // Rule 1C: Unique product/series anchor token match on the page.
  const claimTokens = extractDistinctiveTokens(`${claim.statement} ${rawQuote}`);
  if (claimTokens.size > 0) {
    const matchedIndices: number[] = [];
    for (let i = 0; i < offerings.length; i++) {
      const off = offerings[i]!;
      if (hasModelCodeInOfferingName(off.name)) continue;
      const nameTokens = extractDistinctiveTokens(off.name);
      if (nameTokens.size === 0) continue;
      let hits = 0;
      for (const tok of nameTokens) if (claimTokens.has(tok)) hits++;
      if (hits >= 2 || (hits >= 1 && nameTokens.size === 1)) {
        matchedIndices.push(i);
      }
    }
    if (matchedIndices.length === 1) {
      return tryCommit(matchedIndices[0]!);
    }
  }

  // Rule 1D: Unscoped technical spec on a dedicated single-family product page -> primary offering only.
  const primaryIndices: number[] = [];
  for (let i = 0; i < offerings.length; i++) {
    const off = offerings[i]!;
    if (!hasModelCodeInOfferingName(off.name) && isPrimaryPageOffering(off, pageText, siteContext)) {
      primaryIndices.push(i);
    }
  }
  if (primaryIndices.length === 1) {
    return tryCommit(primaryIndices[0]!);
  }
  if (primaryIndices.length > 1) {
    const titleLines = pageText
      .split(/\r?\n/u)
      .map((l) => l.replace(INVISIBLE, '').replace(/^#+\s*/u, '').trim())
      .filter(Boolean)
      .slice(0, 2);
    const titleHeads = titleLines
      .map((line) => normalizeKey(line.split(/\s*[|–—]\s*/u)[0] ?? line))
      .filter((h) => h.length >= 4);
    const exactTitleIndices = titleHeads.length
      ? primaryIndices.filter((i) => {
          const normName = normalizeKey(offerings[i]!.name);
          return normName.length >= 4 && titleHeads.some((h) => normName === h);
        })
      : [];
    if (exactTitleIndices.length === 1) {
      return tryCommit(exactTitleIndices[0]!);
    }
    const strictPrimary = primaryIndices.filter((i) =>
      isPrimaryPageProduct(offerings[i]!, pageText, siteContext),
    );
    if (strictPrimary.length === 1) {
      return tryCommit(strictPrimary[0]!);
    }
  }

  return false;
}

const CONCRETE_EQUIPMENT_NOUN_RE =
  /(?<![\p{L}\d])(?:(?:plate\s+)?heat\s+exchangers?|separators?|decanters?|evaporators?|pumps?|control\s+systems?|controllers?|indexers?|mixers?|homogenisers?|homogenizers?|gearboxes?|compressors?|valves?|filters?|chillers?|dryers?|grinders?|lathes?|presses?|sensors?|motors?|boilers?|turbines?|conveyors?|robots?|actuators?|grippers?|chucks?|spindles?|programmiersystem|steuerung|fertigungssystem(?:e)?|achssystem(?:e)?|standardachsen|linearachsen?|linienportale?|raumportale?|werkzeugwechsler|federmaschinen?|komplettl[öo]sung|end\s+of\s+arm\s+toolings?|rectificadoras?|centros?\s+de\s+mecanizado|lavadoras?|secadoras?|plegadoras?|planchadoras?|t[úu]nel(?:es)?\s+de\s+lavado|tornos?|mandrinadoras?|macchine\s+automatiche|sistemi\s+di\s+[\p{L}\s&]{3,36}|incartatrici|forni|presse|machines?\s+[àa]\s+[\p{L}-]+|s[ée]cateurs?|plateformes?\s+num[ée]riques?)(?![\p{L}\d])|(?:混合机|搅拌机|齿轮箱|减速机|换热器|分离机|蒸发器|控制系统|控制器|磨床|加工中心|洗衣机|折叠机|传感器|执行器|夹爪|弹簧机|编程系统)/iu;

const BARE_GENERIC_OFFERING_NOUN_RE =
  /^(?:machines?|equipment|products?|systems?|solutions?|lines?|production\s+lines?|process\s+equipment|installations?|maschinen?|anlagen?|produkte?|systeme?|l[öo]sungen?|macchine|impianti|prodotti|sistemi|soluzioni|[ée]quipements?(?:\s+de\s+proc[ée]d[ée])?|lignes?\s+de\s+production|produits?|syst[èe]mes?|m[áa]quinas?|equipos?|l[íi]neas?\s+de\s+producci[óo]n|productos?|sistemas?|机器|设备|产品|系统|生产线)$/iu;

const PORTFOLIO_LIST_RE =
  /(?:(?:portfolio|range|lineup|selection)\s+of\b[^:.;!?]{0,50}\b(?:equipment|products?|machines?|systems?|solutions?)\s+includes|(?:gama|oferta)\s+(?:de\s+[^:.;!?]{0,40}\s+)?incluye|(?:gamma|offerta)\s+(?:di\s+[^:.;!?]{0,40}\s+)?comprende)\s*([^.;!?()]{6,180})/iu;

const NAMED_SOFTWARE_OR_SYSTEM_RE =
  /(?<![\p{L}\d])((?:Programmiersystem|Steuerung|Software|Platform|Plattform|System|Tool)\s+[A-Z][A-Za-z0-9.+-]{1,12}(?:\s+\d+(?:\.\d+)+)?(?:\s+[A-Z][A-Za-z0-9®+-]{2,20}){0,2}|[a-z]{3,14}\s*®\s*(?:select|\d+[A-Za-z0-9]*))(?![\p{L}\d])/u;

const SUPPLY_VERB_OFFERING_RE =
  /(?<![\p{L}\d])(?:we\s+can\s+supply|we\s+(?:supply|manufacture|offer|produce|build)|vanta(?:\s+infatti)?\s+un['’]ampia\s+gamma\s+di|ofrece(?:mos)?(?:\s+una\s+amplia\s+gama\s+de)?)\s+([^.!?;]{10,160})/iu;

const LEADING_CONCRETE_SUBJECT_RE =
  /^(?:Unsere\s+|Our\s+|Nos\s+|Nuestras?\s+|Le\s+nostre\s+)?((?:Standardachsen|Komplettl[öo]sung\s+inkl\.\s+[^.!?;]{10,145}|Rectificadora\s+[^.!?;]{8,95}|Macchine\s+(?:automatiche\s+)?per\s+[^.!?;]{6,95}|Sistemi\s+di\s+[^.!?;]{6,80}|Universelles?\s+Fertigungssystem\s+[^.!?;]{6,115}))/iu;

const CAPITALIZED_SYSTEM_LINE_RE =
  /(?<![\p{L}\d])((?:Sistemi\s+di\s+[A-Z][\p{L}]{3,}(?:\s*(?:&|e|ed|di)\s*[A-Z][\p{L}]{3,}){1,3}|[A-Z][\p{L}]{3,}(?:\s*(?:&|and)\s*[A-Z][\p{L}]{3,}){1,2}\s+Systems?))(?![\p{L}\d])/u;

const MACHINE_FEATURE_CLAIM_RE =
  /\b(?:simulation|kollisionskontrolle|collision\s+(?:check|control|detection)|geometrische\s+programmierung|diagnostic(?:s|a)?|predictive\s+maintenance|process\s+monitoring|proze[ßs]s?[üu]berwachung)\b/iu;

const FUNCTIONAL_QUALIFIER_PREP_RE = /\b(?:for|with|para|per|f[üu]r|pour|mit|con|avec)\b/iu;

const TRAILING_DANGLING_WORD_RE = /\s+(?:f[üu]r|bis|und|oder|mit|von|zu|de|del|di|da|per|para|con|et|ou|y|e|a|o|for|of|to|with|and|or|in|on|the|a|an)$/iu;

function cleanCandidateName(raw: string): string {
  let name = raw
    .replace(INVISIBLE, '')
    .replace(/-\r?\n/gu, '-')
    .replace(/\r?\n/gu, ' ')
    .replace(/^[\s•·\-–—:;,("“«]+|[\s•·\-–—:;,)"”»]+$/gu, '')
    .replace(/^(?:and|et|y|e|und)\s+/iu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  if (name.length > 95) {
    const prefix = name.slice(0, 95);
    const clauseCut = prefix.replace(/\s+bis\s+hin\s+zu\b.*$/iu, '').trim();
    if (clauseCut !== prefix && clauseCut.length >= 16) {
      name = clauseCut;
    } else {
      const wordCut = prefix.replace(/\s+\S*$/u, '').trim();
      if (wordCut.length >= 16) name = wordCut;
    }
  }
  while (TRAILING_DANGLING_WORD_RE.test(name)) {
    name = name.replace(TRAILING_DANGLING_WORD_RE, '').trim();
  }
  return name;
}

function isEligibleProductCandidateName(name: string, rawQuote: string): boolean {
  if (name.length < 4 || name.length > 95) return false;
  if (/[?？:：]$/u.test(name)) return false;
  if (BARE_GENERIC_OFFERING_NOUN_RE.test(name)) return false;
  if (NON_PRODUCT_HEADLINE_PREFIX_RE.test(name)) return false;
  if (NEGATED_OR_FEATURE_NAME_RE.test(name)) return false;
  if (isWebsiteOfferingNoise(name, rawQuote)) return false;
  // Reject multi-word ALL-CAPS press/announcement banners.
  const words = name.split(/\s+/u).filter(Boolean);
  if (words.length >= 6 && name === name.toUpperCase()) return false;
  if (!CONCRETE_EQUIPMENT_NOUN_RE.test(name) && extractModelCodes(name).size === 0 && !NAMED_SOFTWARE_OR_SYSTEM_RE.test(name)) {
    return false;
  }
  if (!normalizeKey(rawQuote).includes(normalizeKey(name))) return false;
  return true;
}

function isInsideShortFilterChipCluster(pageText: string, span: WebsiteEvidenceSpan): boolean {
  const pageLines = readCachedPageLines(pageText);
  const range = pageLines.rangeOf(span.startChar, span.endChar);
  if (!range || range[0] !== range[1]) return false;
  const idx = range[0];
  const isShortChipLine = (lineIdx: number): boolean => {
    const line = pageLines.lines[lineIdx];
    if (!line) return false;
    const t = line.text.replace(INVISIBLE, '').trim();
    return Boolean(
      t.length >= 3 &&
      t.length <= 45 &&
      !/[.。!！?？:：]$/u.test(t) &&
      extractQuantities(t).length === 0 &&
      t.split(/\s+/u).length <= 6,
    );
  };
  if (!isShortChipLine(idx)) return false;
  let run = 1;
  for (let i = idx - 1; i >= 0 && isShortChipLine(i); i--) run++;
  for (let i = idx + 1; i < pageLines.lines.length && isShortChipLine(i); i++) run++;
  return run >= 3;
}

function extractConcreteProductNamesFromCapability(
  claim: ExtractedWebsiteClaim,
  span: WebsiteEvidenceSpan,
  rawQuote: string,
  pageText: string,
  siteContext: WebsiteEvidenceSiteContext,
): string[] {
  if (claim.type !== 'capability') return [];
  const cleanQuote = rawQuote.replace(INVISIBLE, '').trim();
  if (!cleanQuote || cleanQuote.length < 8 || cleanQuote.length > 360) return [];
  if (/[?？¿]/u.test(cleanQuote) || isIndustryQuestionTitleOnly(cleanQuote)) return [];
  if (/(?:\.\.\.|…|[:：])$/u.test(cleanQuote)) return [];
  if (CUSTOMER_CASE_HEADER_RE.test(cleanQuote)) return [];
  if (isMarketEvidenceOnlyEventOrControl(cleanQuote) || EVENT_OR_NEWS_DISQUALIFIER_RE.test(cleanQuote)) return [];
  if (COMPANY_INTRO_OR_SLOGAN_RE.test(cleanQuote)) return [];
  if (isThirdPartySubjectAttribution(claim.statement, cleanQuote, siteContext, { kind: 'offering' })) return [];

  const hasDurationAge = /\b\d+\+?\s*(?:years?|yrs?|años|anni|ans|jahren?|jaren|decades?|d[ée]cadas?)\b|(?:年(?:以上)?(?:经验|历史|专业))/iu.test(cleanQuote);
  if (hasDurationAge) return [];

  const found: string[] = [];
  const pushUnique = (raw: string) => {
    const name = cleanCandidateName(raw);
    if (!isEligibleProductCandidateName(name, cleanQuote)) return;
    const norm = normalizeKey(name);
    if (!found.some((existing) => normalizeKey(existing) === norm)) {
      found.push(name);
    }
  };

  // Archetype 1: Explicit named software / control system / versioned product.
  const namedMatch = NAMED_SOFTWARE_OR_SYSTEM_RE.exec(cleanQuote);
  if (namedMatch?.[1]) {
    pushUnique(namedMatch[1]);
  }

  // Dedicated capitalized product-system title matching the page's URL slug/heading (e.g. "Sistemi di Controllo & Visione").
  const capSysMatch = CAPITALIZED_SYSTEM_LINE_RE.exec(cleanQuote);
  if (capSysMatch?.[1]) {
    const capName = cleanCandidateName(capSysMatch[1]);
    if (isPrimaryPageOffering({ name: capName }, pageText, siteContext)) {
      pushUnique(capName);
    }
  }
  if (EXPERIENCE_OR_AGE_RE.test(cleanQuote)) {
    return found;
  }
  // If Archetype 1 already extracted a concrete named product/software from this claim, do not also add the whole sentence.
  if (found.length > 0) return found;

  // Archetype 2: Explicit portfolio / installation equipment enumeration.
  const listMatch = PORTFOLIO_LIST_RE.exec(cleanQuote);
  if (listMatch?.[1]) {
    const parts = listMatch[1]
      .split(/\s*(?:,|(?:\s+(?:and|et|y|e|und)\s+))\s*/iu)
      .map((item) => item.replace(/^(?:and|et|y|e|und)\s+/iu, '').trim())
      .filter((item) => item.length >= 4 && item.length <= 48);
    if (parts.length >= 2) {
      for (const part of parts) {
        if (CONCRETE_EQUIPMENT_NOUN_RE.test(part)) {
          pushUnique(part);
        }
      }
      if (found.length > 0) return found;
    }
  }

  // Archetype 3: Explicit supply / offering verb + concrete equipment noun phrase.
  const supplyMatch = SUPPLY_VERB_OFFERING_RE.exec(cleanQuote);
  if (supplyMatch?.[1]) {
    let phrase = supplyMatch[1].trim();
    // Skip sprawling multi-category marketing lists ("we offer A, B, C, D, and E").
    const commaCount = (phrase.match(/,/gu) ?? []).length;
    if (commaCount <= 2 || /^macchine\s+automatiche\b/iu.test(phrase)) {
      const trimmedClause = phrase
        .replace(/\s+(?:that\s+\w+|which\s+\w+|where\s+\w+|under\s+[^,.;]{6,})\b.*$/iu, '')
        .trim();
      if (trimmedClause.length >= 16 && CONCRETE_EQUIPMENT_NOUN_RE.test(trimmedClause)) {
        phrase = trimmedClause;
      }
      if (CONCRETE_EQUIPMENT_NOUN_RE.test(phrase)) {
        pushUnique(phrase);
      }
    }
    if (found.length > 0) return found;
  }

  // Archetype 4: Standalone concrete machine / system / software subject NP or specific product card title.
  const subjectMatch = LEADING_CONCRETE_SUBJECT_RE.exec(cleanQuote);
  if (subjectMatch?.[1]) {
    let subj = subjectMatch[1].trim();
    subj = subj.replace(/\s+(?:er[öo]ffnet|sind|ist|bietet|erm[öo]glicht|para\s+obtener)\b.*$/iu, '').trim();
    pushUnique(subj);
    return found;
  }

  // Standalone single-line product title: never promote bare UI filter chips (e.g. "Hollow shaft gearboxes").
  // Require either primary page title/slug alignment, an explicit model code, or a descriptive functional clause.
  if (
    !cleanQuote.includes('\n') &&
    cleanQuote.length >= 14 &&
    cleanQuote.length <= 85 &&
    !/[.!。！]$/u.test(cleanQuote) &&
    CONCRETE_EQUIPMENT_NOUN_RE.test(cleanQuote) &&
    !isInsideShortFilterChipCluster(pageText, span)
  ) {
    const wordCount = cleanQuote.split(/\s+/u).length;
    const isPrimaryTitle = isPrimaryPageOffering({ name: cleanQuote }, pageText, siteContext);
    const hasModel = extractModelCodes(cleanQuote).size > 0;
    const hasFunctionalClause = wordCount >= 6 && FUNCTIONAL_QUALIFIER_PREP_RE.test(cleanQuote);
    if (isPrimaryTitle || hasModel || hasFunctionalClause) {
      pushUnique(cleanQuote);
    }
  }

  return found;
}

function tryAttachMachineFeatureToParentOffering<T extends MergeableWebsiteOffering>(
  offerings: T[],
  claim: ExtractedWebsiteClaim,
  span: WebsiteEvidenceSpan,
  rawQuote: string,
  pageText: string,
  siteContext: WebsiteEvidenceSiteContext,
): boolean {
  if (!MACHINE_FEATURE_CLAIM_RE.test(rawQuote)) return false;
  if (rawQuote.length > 260) return false;
  if (isCompanyAgeOrCorporateScaleNonSpec(rawQuote) || COMPANY_INTRO_OR_SLOGAN_RE.test(rawQuote)) return false;
  if (EVENT_OR_NEWS_DISQUALIFIER_RE.test(rawQuote)) return false;
  if (isThirdPartySubjectAttribution(claim.statement, rawQuote, siteContext, { kind: 'offering' })) return false;
  const claimModels = extractModelCodes(rawQuote);
  const enclosingIndices: number[] = [];
  for (let i = 0; i < offerings.length; i++) {
    const off = offerings[i]!;
    if (offeringAlreadyCoversSpec(off, rawQuote)) return false;
    const offSpan = resolveWebsiteOfferingEvidence(off, pageText, siteContext);
    if (!offSpan) continue;
    const start = offSpan.segments ? offSpan.segments[0]!.startChar : offSpan.startChar;
    const end = offSpan.segments ? offSpan.segments[offSpan.segments.length - 1]!.endChar : offSpan.endChar;
    if (start <= span.startChar && span.endChar <= end) {
      const offModels = extractModelCodes(off.name);
      if (claimModels.size > 0 && offModels.size > 0 && ![...claimModels].every((m) => offModels.has(m))) {
        continue;
      }
      enclosingIndices.push(i);
    }
  }
  if (enclosingIndices.length !== 1) return false;
  const idx = enclosingIndices[0]!;
  const target = offerings[idx]!;
  const featureBlock = classifyWebsiteOfferingBlockPurpose({
    offering: target,
    pageText,
    startChar: span.startChar,
    endChar: span.endChar,
    rawQuote,
    sourceUrl: siteContext.sourceUrl,
  });
  if (!featureBlock.allowSpecs) return false;
  offerings[idx] = {
    ...target,
    attributes: appendAttributeEntry(target.attributes, 'features', rawQuote),
  };
  return true;
}

function isDuplicateOffering(
  candidateName: string,
  candidateQuote: string,
  existingOfferings: readonly ExtractedWebsiteOffering[],
  allowSameQuoteExpansion = false,
): boolean {
  const candNorm = normalizeKey(candidateName);
  const candStem = candNorm.length >= 6 && candNorm.endsWith('s') ? candNorm.slice(0, -1) : candNorm;
  const quoteNorm = normalizeKey(candidateQuote);
  if (!candNorm) return true;
  const candModels = extractModelCodes(candidateName);
  const candTokens = extractDistinctiveTokens(candidateName);
  const candVersionMatch = /\b([A-Z]{2,6}\s+\d+(?:\.\d+)+(?:\s+[A-Z][A-Za-z0-9]+)?)\b/u.exec(candidateName);
  const candVersionKey = candVersionMatch ? normalizeKey(candVersionMatch[1]!) : '';

  for (const off of existingOfferings) {
    const offNorm = normalizeKey(off.name);
    const offEvNorm = normalizeKey(off.evidence ?? '');
    if (!offNorm) continue;
    if (offNorm === candNorm) return true;
    // Existing offering already cites this exact single-product claim quote (e.g. "LG" with ev "LG - Rectificadora...").
    if (
      !allowSameQuoteExpansion &&
      offEvNorm &&
      quoteNorm &&
      (offEvNorm === quoteNorm || (quoteNorm.length >= 18 && offEvNorm.includes(quoteNorm)))
    ) {
      return true;
    }
    // Candidate starts with "<existingOfferingName> - ..." or "<existingOfferingName> ..."
    if (offNorm.length >= 2 && (candNorm.startsWith(`${offNorm} `) || offNorm.startsWith(`${candNorm} `))) {
      if (offNorm.length >= 6 || new RegExp(`^${offNorm}\\s*[-–—:]`, 'iu').test(normalizeKey(candidateName).replace(/\s+/gu, ' ')) ||
          new RegExp(`^${off.name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}\\s*[-–—:]`, 'iu').test(candidateName)) {
        return true;
      }
    }
    if (candStem.length >= 6 && offNorm.includes(candStem)) return true;
    if (offNorm.length >= 6 && candNorm.includes(offNorm) && candNorm.length - offNorm.length <= 24) return true;
    // Shared versioned software/product name (e.g. "WPS 3.2 EasyWay" inside "Steuerung WPS 3.2 EasyWay").
    if (candVersionKey && offNorm.includes(candVersionKey)) return true;
    // Same explicit model code (e.g. "FMU E" already present).
    if (candModels.size > 0) {
      const offModels = extractModelCodes(off.name);
      if (offModels.size > 0 && [...candModels].every((m) => offModels.has(m))) return true;
    }
    // High token overlap (>= 75% of candidate's distinctive tokens already in existing offering name).
    if (candTokens.size >= 2) {
      const offTokens = extractDistinctiveTokens(off.name);
      let hits = 0;
      for (const tok of candTokens) if (offTokens.has(tok)) hits++;
      if (hits / candTokens.size >= 0.75 && offTokens.size <= candTokens.size + 3) return true;
    }
  }
  return false;
}

/**
 * Conservatively merge verified same-URL claims into extracted offerings:
 *  - Pass 1: Attach grounded `param` and `certification` specs onto matching offerings
 *    (strict card/model/primary-product binding; never experience years or corporate scale).
 *  - Pass 2: Promote concrete products/models/equipment/software from grounded `capability`
 *    claims when missing from `offerings` (never news, slogans, history, testimonials, navigation,
 *    or third-party products).
 */
export function mergeWebsiteClaimsIntoOfferings<
  T extends MergeableWebsiteOffering = MergeableWebsiteOffering,
>(input: {
  offerings: readonly T[];
  claims: readonly ExtractedWebsiteClaim[];
  pageText: string;
  context?: WebsiteEvidenceSiteContext;
}): WebsiteOfferingMergeResult<T> {
  const { offerings, claims, pageText, context } = input;
  const result = offerings.map((item) => ({ ...item }));
  if (!pageText.trim() || claims.length === 0) {
    return { offerings: result, stats: { specsAttached: 0, offeringsAdded: 0 } };
  }
  if (!isEligibleClaimToOfferingMergeUrl(context?.sourceUrl)) {
    return { offerings: result, stats: { specsAttached: 0, offeringsAdded: 0 } };
  }

  const siteContext: WebsiteEvidenceSiteContext = { ...context, pageText };
  const verifiedClaims: Array<{ claim: ExtractedWebsiteClaim; span: WebsiteEvidenceSpan }> = [];
  for (const claim of claims) {
    if (claim.type !== 'param' && claim.type !== 'certification' && claim.type !== 'capability') continue;
    const span = resolveWebsiteClaimEvidence(claim, pageText, siteContext);
    if (span) verifiedClaims.push({ claim, span });
  }

  let specsAttached = 0;
  let offeringsAdded = 0;

  // Pass 1: Attach verified param / certification claims to matching existing offerings.
  if (result.length > 0) {
    for (const { claim, span } of verifiedClaims) {
      if (claim.type !== 'param' && claim.type !== 'certification') continue;
      if (attachSpecClaimToOfferings(result, claim, span, pageText, siteContext)) {
        specsAttached++;
      }
    }
  }

  // Pass 2: Promote concrete products/models/equipment from verified capability claims,
  // and fold enclosed machine-feature capabilities onto their parent offering instead of inventing standalone products.
  for (const { claim, span } of verifiedClaims) {
    if (claim.type !== 'capability') continue;
    const rawQuote = span.rawQuote.replace(INVISIBLE, '').trim();
    const candidateNames = extractConcreteProductNamesFromCapability(claim, span, rawQuote, pageText, siteContext);
    if (candidateNames.length === 0) {
      if (tryAttachMachineFeatureToParentOffering(result, claim, span, rawQuote, pageText, siteContext)) {
        specsAttached++;
      }
      continue;
    }
    const isMultiItemPortfolio = candidateNames.length >= 2;
    for (const name of candidateNames) {
      if (isDuplicateOffering(name, rawQuote, result, isMultiItemPortfolio)) continue;
      const candidate = {
        name,
        description: claim.statement.trim(),
        evidence: span.rawQuote,
        confidence: Math.min(typeof claim.confidence === 'number' ? claim.confidence : 0.8, 0.85),
      } as T;
      const verified = resolveWebsiteOfferingEvidence(candidate, pageText, siteContext);
      if (!verified || !hasReviewableWebsiteOfferingEvidence(candidate, siteContext)) continue;
      result.push(applySanitizedWebsiteOfferingSpan(candidate, verified));
      offeringsAdded++;
    }
  }

  return {
    offerings: result,
    stats: { specsAttached, offeringsAdded },
  };
}
