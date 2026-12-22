import { extractQuantities, extractQuantitiesWithSpans, type NormalizedQuantity, hasValidQuoteBoundaries, isClaimGroundedInQuote } from '../../company/claim-evidence-grounding';
import { readProductRequirements, type ConfirmedProductRequirement } from '../../icp/product-requirements';
import { salesPageHash } from '../../shared-facts/website-sales-evidence';
import { hasProductTerm } from '../product-intent';
import { isMeasurement, measurementText, specificationHash, type BuyerProof } from '../buyer-verification';

type ScopeItem = { status: string; offeringId: string; name: string };

export function fitRequirements(attrs: unknown): ConfirmedProductRequirement[] {
  const requirements = readProductRequirements(attrs);
  if (!requirements.length) return [];
  // Include untouched selections as separate opportunities. Their original
  // identity is the target. Never inherit another product's exceptions.
  const { items } = (attrs as { product_scope: { items: ScopeItem[] } }).product_scope;
  return items.filter(item => item.status === 'confirmed').map(item => {
    const offeringId = item.offeringId.toLowerCase();
    return requirements.find(row => row.offeringId === offeringId) ?? {
      offeringId, productName: item.name, targetCategory: item.name,
      acceptableAlternatives: [], mustHave: [], verifyLater: [],
    };
  });
}

export const requirementInstructions = [
  '先按候选实际经营的每种商品分别核对主体、角色、动作及反证，再与 productRequirements 逐项比较。productName 与 representativeModel 是卖方身份和示例。targetCategory 是要找的品类及用途，acceptableAlternatives 是用户另行允许的替代，均不能豁免 mustHave。verifyLater 是后续沟通问题，不得将其表述为已满足。',
  '分别保留品类经营、技术适配和当前采购需求。销售可说明补货机会，不证明有订单、意愿或换供计划。维修、翻修不等于集成，跨境发货不等于当地经营。排除限本次业务事实覆盖的范围，不以缺词为反证。',
  '选择证据最完整且满足全部必要条件的一项，将其 offeringId 原样填入 offering_id。无合格项时保留最强待核机会，无相关品类填空串。其余角色、商品、引文、判词均针对同一个机会。不得把一个商品的冲突扩大到其他独立商品。',
  '按所选商品 mustHave 原顺序填写 condition_evidence，每项一次，index 从 1 开始。status 为 met、conflict、unknown。met 时 attribute 必须逐字摘自 product_phrase 内直接修饰该商品的原词，product_phrase 必须是 relationship_quote 中仅指向该商品的连续短语，保留完整型号、材质、单位、否定和限定。多商品、不同主体或错行不能借证。无必要条件填空数组。',
  '经营关系已证但必要条件未证时仍填写经营原文和角色，判 weak。仅在有直接反证且排除范围充分时判 mismatch。缺项写明需要补查的具体条件。没有稳定证据的技术适配不得放行。',
].join('\n');

export const requirementFields = {
  offering_id: { type: 'string', maxLength: 36 },
  condition_evidence: { type: 'array', maxItems: 6, items: {
    type: 'object', additionalProperties: false, required: ['index', 'status', 'attribute'],
    properties: {
      index: { type: 'integer', minimum: 1, maximum: 6 },
      status: { type: 'string', enum: ['met', 'conflict', 'unknown'] },
      attribute: { type: 'string', maxLength: 160 },
    },
  } },
};

const canonical = (s: string) => s.normalize('NFKC').replace(/\s+/gu, ' ').trim();

// Without a declared number format a single separator followed by three
// digits may represent either a decimal or grouping. Never pick by market.
const ambiguousNumber = /(?<![\d.,])[1-9]\d{0,2}[.,]\d{3}(?![\d.,])/u;
const boundSymbol = /[<>≤≥≦≧≠±≈~〜+−–—-]/u;
const limitWord = /^(?:approx(?:imately)?|circa|ca|peak|minimum|maximum|min|max|about|around|roughly|nearly)$/iu;
const leadingBound = /(?:\b(?:at least|at most|up to|more than|less than|over|under|above|below|(?<!made )from|mindestens|höchstens|bis zu|almeno|fino a)|至少|至多|不超过|不低于|高于|低于|超过|约|接近)$/iu;
const followingBound = /^(?:以上|以下|左右|以内|以外|(?:or|and) (?:less|more|higher|lower|up|above|below|under|over|finer|coarser)\b)/iu;

// The document extractor ends a quantity at the unit. Keep any separate
// measurement basis with that quantity, including when it is a list neighbor.
function measurementBasis(dimension: string | undefined, tail: string) {
  const label = /^[,;]?\s*(?:at )?(?:\(\s*)?(?:at )?(p-p|\w+)\b(?:\s*\))?/iu.exec(tail);
  if (!label) return '';
  const word = label[1]!;
  if (/^peak$/iu.test(word) ||
      (dimension === 'voltage' && /^(?:AC|DC|RMS|p-p|pp)$/iu.test(word)) ||
      (dimension === 'noise' && /^[ACZ]$/u.test(word)) ||
      (dimension?.split('_')[0] === 'pressure' && /^(?:g|a|gauge|absolute)$/iu.test(word)) ||
      (dimension?.split('_')[0] === 'flow' && /^(?:NTP|STP|actual|normal|standard)$/iu.test(word))) return label[0];
  return '';
}

const sentences = new Intl.Segmenter(undefined, { granularity: 'sentence' });
const slash = /[/⁄∕]/u;
const family = (dimension: string) => dimension.split('_')[0]!;

// Check each side once, in source order moving away from the excerpt.
// Extracted units can contain a slash, and a shared unit can produce several
// values with overlapping offsets. Neither can be split by searching raw text.
function clippedList(before: string, after: string, values: readonly NormalizedQuantity[]) {
  if (!slash.test(before.slice(-1)) && !slash.test(after[0] ?? '')) return false;
  if (!values.length) return true;
  const families = new Set(values.map(value => family(value.dimension)));
  for (const left of [true, false]) {
    const text = left ? before : after;
    const near = (part: string) => slash.test(left ? part.slice(-1) : part[0] ?? '');
    if (!near(text)) continue;
    let cursor = left ? text.length : 0;
    let adjacent = (left ? values[0]! : values.at(-1)!).dimension;
    const spans = extractQuantitiesWithSpans(text).sort((a, b) => left ? b.end - a.end : a.start - b.start);
    for (const item of spans) {
      if (left ? item.end > cursor : item.start < cursor) return true;
      const gap = (left ? text.slice(item.end, cursor) : text.slice(cursor, item.start)).trim();
      const connected = near(gap);
      const atItem = slash.test(left ? gap[0] ?? '' : gap.slice(-1));
      // A remote slash only continues this list if it directly borders a
      // measurement. Sales prose can contain dates, ratings or service hours.
      if (!connected && !atItem) {
        // Consecutive measurements can share one slash-delimited field.
        if (!/^[\s()[\]]*$/u.test(gap)) continue;
      } else if (!connected) {
        // Sentence breaks inside annotations or before a revision number
        // do not separate offers. Never discard actual measurement spans.
        const modifier = (left ? gap.slice(1) : gap.slice(0, -1)).trim();
        const prose = modifier.replace(/\([^()]*\)|\[[^\]]*\]/gu, ' ');
        if (/[;；!?。！？]/u.test(prose) || Array.from(sentences.segment(prose))
          .some(part => part.index > 0 && /^\p{L}/u.test(part.segment))) break;
      } else {
        const label = (left ? gap.slice(0, -1) : gap.slice(1)).trim();
        if (label && (!left || measurementBasis(item.dimension, label) !== label)) return true;
      }
      const numerator = left ? item.dimension : adjacent;
      const denominator = left ? adjacent : item.dimension;
      if (/^(?:time|area)(?:_|$)|(?:^|_)count$/u.test(denominator) ||
          (family(numerator) === 'energy' && family(denominator) === 'length')) return true;
      if (families.has(family(item.dimension))) return true;
      families.add(family(item.dimension));
      adjacent = item.dimension;
      cursor = left ? item.start : item.end;
      if (!left) {
        const tail = text.slice(cursor).trimStart();
        cursor = text.length - tail.length + measurementBasis(adjacent, tail).length;
      }
    }
    // A directly adjoining bare number or unknown unit remains ambiguous.
    if (near((left ? text.slice(0, cursor) : text.slice(cursor)).trim())) return true;
  }
  return false;
}

// A range endpoint is not an exact rating. Look in the original context
// on both sides, even if both model excerpts omit the comparison.
function clippedMeasurement(left: string, right: string, values: readonly NormalizedQuantity[]) {
  // A literal assignment does not remove the qualifier to its left.
  const before = left.replace(/[.:：=\s]+$/u, '');
  const first = values[0]?.dimension;
  const lastDimension = values.at(-1)?.dimension;
  const after = right.trimStart();
  if (/!\s*=+\s*$/u.test(left) || /^!\s*=/u.test(after) ||
      boundSymbol.test(before.slice(-1)) || boundSymbol.test(after[0] ?? '') ||
      leadingBound.test(before) || followingBound.test(after)) return true;
  const last = /([a-z]+)(?:\.?\))?$/iu.exec(before)?.[1];
  const next = /^[,;]?\s*\(?\s*([a-z]+)\b/iu.exec(after)?.[1];
  if ((last && limitWord.test(last)) || (next && limitWord.test(next))) return true;
  if (/^(?:至|到|(?:to|through|bis)\b)\s*[+−-]?\d/iu.test(after) ||
      /(?:\d\s*(?:to|through|至|到|bis)|\bbetween\s+\d[^,;。]{0,40}\band|\d\s*[\p{L}³²/%]+\s*(?:至|到|\bto|\bthrough|\bbis))$/iu.test(before)) return true;

  if (/(?:[/⁄∕]|\bper)\s*[([]\s*$/iu.test(before) || /\bper$/iu.test(before)) return true;
  if (clippedList(before, after, values)) return true;
  if (/^[·⋅*^²³μ]|^per\b/iu.test(after)) return true;
  if (first === 'voltage' && /\b(?:AC|DC|RMS)$/iu.test(before)) return true;
  return !!measurementBasis(lastDimension, after);
}

// Preserve distinctions that the shared document extractor intentionally
// groups under a single dimension for discovery.
function measurementKind(raw: string) {
  const unit = raw.replace(/^[+−-]?[\d., ]+/u, '').toLowerCase();
  if (/^db(?:a|\(a\))$/u.test(unit)) return 'db-a';
  if (unit === 'psig') return 'psig';
  if (/^(?:sets?|套)$/u.test(unit)) return 'set';
  if (/^(?:units?|台)$/u.test(unit)) return 'unit';
  if (unit === '片') return unit;
  if (/^tons?\b/u.test(unit)) return 'ton';
  if (/v(?:pp|p-p)$/u.test(unit)) return 'vpp';
  return /(?:^nm3\/|wp$|v(?:ac|dc|rms)$)/u.exec(unit)?.[0];
}

function boundTemplate(text: string, raw: string) {
  return text.replace(raw, '#').toLowerCase().replace(/\s+#$/u, '#');
}

function sameAttribute(required: string, attribute: string, source: string, start: number) {
  const target = measurementText(canonical(required));
  const observed = measurementText(attribute);
  const wanted = extractQuantities(target);
  const found = extractQuantities(observed);
  if (!isMeasurement(target, wanted) && !isMeasurement(observed, found)) return target.toLowerCase() === observed.toLowerCase();
  if (clippedMeasurement(source.slice(0, start), source.slice(start + attribute.length), found)) return false;
  if (!wanted.length && !found.length) return target === observed && !ambiguousNumber.test(target);
  if (wanted.length !== found.length || !wanted.length ||
      [...wanted, ...found].some(q => ambiguousNumber.test(q.raw) || !Number.isFinite(q.value))) return false;
  if (target === observed) return true;
  const [a] = wanted, [b] = found;
  if (wanted.length !== 1 || !a || !b || a.dimension !== b.dimension) return false;
  // Retain all non-quantity wording, including an explicit bound on both
  // sides. Normal and actual flow, peak power and AC/DC are not interchangeable.
  const constraint = boundTemplate(target, a.raw);
  if (constraint !== boundTemplate(observed, b.raw) ||
      !/^(?:(?:at (?:least|most)|less than|more than|up to|至少|至多|不超过|不低于|[<>≤≥]=?)\s*)?#$/iu.test(constraint)) return false;
  if ([a, b].some(q => q.raw.replace(/\D/gu, '').length > 15)) return false;
  if (measurementKind(a.raw) !== measurementKind(b.raw)) return false;
  // Permit floating point round-off in unit conversion, not the relative
  // tolerance used for approximate measurements in source documents.
  return Math.abs(a.value - b.value) <= Number.EPSILON * Math.max(Math.abs(a.value), Math.abs(b.value));
}

type Span = { start: number; end: number };

// Keep original UTF-16 offsets through the entire check. An occurrence in a
// longer word must not overshadow the independently quoted property.
function spanOf(text: string, value: string, noun = false): Span | undefined {
  if (!value) return;
  const escaped = value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  const pattern = new RegExp(escaped + (noun ? 's?' : ''), noun ? 'giu' : 'gu');
  let found: Span | undefined;
  for (const match of text.matchAll(pattern)) {
    const start = match.index;
    const end = start + match[0].length;
    if (!hasValidQuoteBoundaries(text, start, end)) continue;
    if (found) return;
    found = { start, end };
  }
  return found;
}

// The model can omit a negative determiner from its product span.
// Look back in the original clause, including the component's own quote
// for assembly relationships. A later exclusion of an accessory is not
// a denial of the preceding article.
export function deniedArticle(source: string, quote: string, phrase: string, targets: readonly string[]): boolean {
  const at = source.indexOf(quote);
  const start = quote.indexOf(phrase);
  if (at < 0 || start < 0 || !phrase) return false;
  const subject = at + start;
  const prefix = source.slice(0, subject).split(/[。！？;；]|[.!?](?:\s|$)/u).at(-1) ?? '';
  if (!/\b(?:without|excluding|except|no)\b/iu.test(prefix + phrase)) return false;
  const spans = targets.map(term => spanOf(phrase, canonical(term), true)).filter(span => !!span);
  // Untranslated names have no local term. Check the boundary of the
  // verbatim phrase rather than attributing the preceding clause to it.
  const offsets = spans.length ? spans.map(span => span.start) : [phrase.length];
  return offsets.some(offset => {
    const context = (prefix + phrase.slice(0, offset)).split(/[,，]|\b(?:but|while|whereas|and (?=(?:we )?(?:sell|distribute|supply|integrate)\b))\b/iu).at(-1)!;
    return /\b(?:without|excluding|except|no)\b/iu.test(context);
  });
}

// Keep the contiguous core of one article. Modifiers outside the core
// cannot connect a list of unrelated products and properties.
function oneArticle(phrase: string, targets: readonly string[], attributes: Span[]) {
  return targets.some(target => {
    const article = spanOf(phrase, canonical(target), true);
    if (!article) return false;
    const spans = [article, ...attributes].sort((a, b) => a.start - b.start);
    let covered = spans[0]!.end;
    let inPropertyList = false;
    for (const span of spans.slice(1)) {
      if (span.start > covered) {
        const gap = phrase.slice(covered, span.start);
        // Only a named measurement immediately attached to this article
        // can start a list. Each conjunction must lead to another full
        // property, never to a bare value like "and a 30 kW [pump]".
        const label = phrase.slice(span.start, span.end);
        const named = /^\p{L}[^\d]*\d/u.test(label);
        const attached = named && covered === article.end &&
          /^\s+(?:with|having|(?:that|which)\s+(?:needs?|requires?|has|have))\s+(?:an?\s+)?$/iu.test(gap);
        const rating = covered === article.end && /^\s+(?:rated\s+)?at\s+(?:an?\s+)?$/iu.test(gap);
        const continuesList: boolean = inPropertyList && /^(?:,\s+(?:and\s+)?|\s+and\s+)(?:an?\s+)?$/iu.test(gap);
        // Existing standalone identifiers can attach, but cannot license
        // coordinated measurements on a potentially different product.
        inPropertyList = (attached || rating || continuesList) && named && isMeasurement(label);
        if (!attached && !inPropertyList && !/^\s*(?:(?:with|series)\s+)?$/iu.test(gap)) return false;
      } else inPropertyList = false;
      covered = Math.max(covered, span.end);
    }
    return true;
  });
}

export type SpecificationGap = { offeringId: string; missing: number[] };

export function assessFitRequirements(
  attrs: unknown, selected: ConfirmedProductRequirement, evidence: unknown,
  phrase: string, quote: string, source: string, targets: readonly string[],
): { specification?: BuyerProof['specification']; missing: number[] } {
  const digest = specificationHash(attrs, selected.offeringId);
  const all = selected.mustHave.map((_, i) => i + 1);
  // Direct callers and the strong judge must use identical coordinates.
  source = canonical(source);
  quote = canonical(quote);
  phrase = canonical(phrase);
  const at = source.indexOf(quote);
  const productSpan = spanOf(quote, phrase);
  if (!digest || !Array.isArray(evidence) || evidence.length !== all.length ||
      !productSpan || at < 0 || deniedArticle(source, quote, phrase, targets) || !hasValidQuoteBoundaries(source, at, at + quote.length)) return { missing: all };
  const missing: number[] = [];
  const attributes: Span[] = [];
  for (const [i, condition] of selected.mustHave.entries()) {
    const row = evidence[i];
    const attribute = typeof row?.attribute === 'string' ? canonical(row.attribute) : '';
    const span = spanOf(phrase, attribute);
    if (row?.index !== i + 1 || row.status !== 'met' || !span ||
        /[\p{L}\p{N}][._/-]$/u.test(phrase.slice(0, span.start)) ||
        /^[._/-][\p{L}\p{N}]/u.test(phrase.slice(span.end)) ||
        !sameAttribute(condition, attribute, source, at + productSpan.start + span.start) ||
        !isClaimGroundedInQuote({ statement: measurementText(condition), quote: measurementText(phrase) })) {
      missing.push(i + 1);
    } else attributes.push(span);
  }
  if (attributes.length && !oneArticle(phrase, targets, attributes)) return { missing: all };
  if (missing.length) return { missing };
  return { missing, specification: {
    offeringId: selected.offeringId, requirementsHash: digest, attributeHashes: attributes.map(x => salesPageHash(phrase.slice(x.start, x.end))),
  } };
}

export function bindFitRequirements(
  attrs: unknown, selected: ConfirmedProductRequirement, evidence: unknown,
  phrase: string, quote: string, source: string,
): BuyerProof['specification'] {
  const targets = [selected.targetCategory, ...selected.acceptableAlternatives];
  if (!hasProductTerm(phrase, targets)) return;
  return assessFitRequirements(attrs, selected, evidence, phrase, quote, source, [...targets, selected.productName]).specification;
}
