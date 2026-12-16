import { isMarketEvidenceOnlyEventOrControl, isWebsiteFactLabel } from './understanding-markets';
import { isWebsiteOfferingNoise } from '../discovery/offering-noise-filter';
import {
  extractModelCodes, extractQuantities, hasValidQuoteBoundaries, isClaimGroundedInQuote,
  quantitiesMatch, readCachedPageLines, type NormalizedQuantity,
} from './claim-evidence-grounding';
import {
  isDatedTopic,
  isIndustryQuestionTitleOnly,
  isOriginOnlyClaimUnsupported,
  isThirdPartySubjectAttribution,
  type WebsiteEvidenceSiteContext,
} from './website-subject-grounding';
import { classifyWebsiteOfferingBlockPurpose } from './website-offering-block-purpose';

export type { WebsiteEvidenceSiteContext };

export interface ExtractedWebsiteClaim { type: string; statement: string; evidence?: string; confidence: number; }
export interface ExtractedWebsiteOffering { name: string; description?: string; attributes?: Record<string, unknown>; evidence?: string; }
export interface WebsiteEvidenceSpan {
  readonly startChar: number;
  readonly endChar: number;
  readonly startByte: number;
  readonly endByte: number;
  readonly rawQuote: string;
  readonly segments?: readonly WebsiteEvidenceSpan[];
  readonly combinedQuote?: string;
  readonly sanitizedAttributes?: Record<string, unknown>;
}

const COPYRIGHT_OPENING =
  /^[ \t*#>|-]*(?:©|&copy;|&#169;|&#xa9;|copyright\s+(?:\(c\)\s*)?(?:19|20)\d{2}\b)/iu;
const DATED_COPYRIGHT_NOTICE =
  /(?:(?:©|&copy;|&#169;|&#xa9;)\s*(?:copyright\s+)?|\bcopyright\s+(?:\(c\)\s*)?)(?:19|20)\d{2}\b/iu;
const COPYRIGHT_CLOSING = /(?:\ball rights reserved\b|版权所有|保留所有权利)[\s*|.。]*$/iu;
const YEAR_HOLDING_LABEL = /^(?:19|20)\d{2}[ \t]+控股[ \t]*[\p{L}\p{N}·（）()]{1,64}[.。]?$/u;
const NAVIGATION_LABEL =
  /^(?:[#*>-]+\s*)?(?:首页|主页|关于我们|联系我们|下载中心|资料下载|产品中心|产品目录|产品询问|产品咨询|新闻中心|加入我们|人才招聘|投资者关系|法律声明|使用条款|网站地图|售后(?:问题)?反馈|技术支持|在线留言|隐私政策|home|about us|contact us|download center|product center|product inquir(?:y|ies)|investor relations|careers|terms of use|cookie policy|legal notice|sitemap|technical support|after[- ]sales support|feedback form|contact form|privacy policy)[\s.。:：!！]*$/iu;
const STANDALONE_MARKDOWN_LINK =
  /^(?:[-*+]\s+)?\[[^\]\n]+\]\(\s*<?https?:\/\/[^)\s>]+>?(?:\s+"[^"\n]*")?\s*\)$/iu;
const SLOGAN_DESCRIPTION =
  /(?:作为|用作)(?:其|品牌|公司|企业|网站)?(?:宣传语|广告语|标语|口号)|\bas (?:its|a|the) (?:company |brand )?(?:slogan|tagline)\b/iu;
const SITE_FEEDBACK_DESCRIPTION =
  /^(?:(?:该|此|其)?(?:公司)?(?:网站|官网|页面|网页)[^\n。！？]{0,35}(?:售后(?:问题)?反馈|在线留言|联系表单)|(?:(?:the|its|their|company's) )?(?:website|web ?page|site)\b[^\n.!?]{0,64}\b(?:feedback|support|contact) forms?\b)/iu;

function isQuoteLineDisallowed(line: string): boolean {
  const trimmed = line.trim();
  if (!trimmed) return false;
  return (
    COPYRIGHT_OPENING.test(line) ||
    COPYRIGHT_CLOSING.test(trimmed) ||
    YEAR_HOLDING_LABEL.test(trimmed) ||
    NAVIGATION_LABEL.test(trimmed) ||
    STANDALONE_MARKDOWN_LINK.test(trimmed)
  );
}

function isInPageNavigationSection(pageText: string, index: number): boolean {
  const before = pageText.slice(0, index);
  const headings = [...before.matchAll(/^## [^\n]+/gmu)];
  const lastHeading = headings.at(-1)?.[0]?.trim();
  return lastHeading === '## Page navigation';
}

function spanLinesAreClean(pageText: string, start: number, end: number): boolean {
  let cursor = pageText.lastIndexOf('\n', start - 1) + 1;
  while (cursor < end) {
    const rawLineEnd = pageText.indexOf('\n', cursor);
    const lineEnd = rawLineEnd < 0 ? pageText.length : rawLineEnd;
    const line = pageText.slice(cursor, lineEnd);
    const overlapEnd = Math.min(end, lineEnd);
    const copyrightStart = line.search(DATED_COPYRIGHT_NOTICE);
    const quoteEndsBeforeNotice = copyrightStart < 0 || overlapEnd <= cursor + copyrightStart;
    if (
      !quoteEndsBeforeNotice ||
      COPYRIGHT_OPENING.test(line) ||
      YEAR_HOLDING_LABEL.test(line.trim()) ||
      STANDALONE_MARKDOWN_LINK.test(line.trim())
    ) {
      return false;
    }
    if (rawLineEnd < 0) break;
    cursor = rawLineEnd + 1;
  }
  return true;
}

const INVISIBLE = /[\u00ad\u200b\u2060\ufeff]/gu;
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}，。；：、]/u;

function normalizeProjectedChar(char: string): string {
  if (char === '’' || char === '‘') return "'";
  if (char === '“' || char === '”') return '"';
  return char;
}

function projectCharacters(text: string) {
  const positions: number[] = [];
  let visible = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i]!;
    if (/[\s\u00ad\u200b\u2060\ufeff]/u.test(char)) continue;
    positions.push(i);
    visible += normalizeProjectedChar(char);
  }
  return { visible, positions };
}

type SpecGroup = { start: number; end: number; models: Set<string>; byKey: Map<string, NormalizedQuantity[]>; ambiguous: boolean };
type OwnershipScope = {
  start: number;
  end: number;
  ownerModels: ReadonlySet<string>;
  groups: SpecGroup[];
  ambiguousStart: number;
  agreed: NormalizedQuantity[];
  specAboveTitlePairs: ReadonlyMap<number, number>;
  titleBelowSpecPairs: ReadonlyMap<number, number>;
  cardTitleUniqueTokens: ReadonlyMap<number, ReadonlySet<string>>;
};
let pageCache: { text: string; clean: string; page: { visible: string; positions: number[] }; ownership?: { labels: Set<string>; scopes: OwnershipScope[]; scopeOfLine: number[] } } | null = null;
let flushScheduled = false;

function getPageCache(text: string) {
  if (pageCache?.text === text) return pageCache;
  pageCache = { text, clean: text.replace(INVISIBLE, ''), page: projectCharacters(text) };
  if (!flushScheduled && typeof queueMicrotask === 'function') {
    flushScheduled = true;
    queueMicrotask(() => { pageCache = null; flushScheduled = false; });
  }
  return pageCache;
}

const CLOSING_PUNCT = /^[.,;:!?。，；：！？]$/u;
const ELLIPSIS_MARKER_RE = /(?:\[\.\.\.\]|\.{3}|…)/u;
const MAX_SEGMENTED_EVIDENCE_CHARS = 2_500;

function splitByEllipsis(text: string): string[] {
  return text.split(ELLIPSIS_MARKER_RE).map((s) => s.trim()).filter(Boolean);
}

function hasEllipsisBeforeNonSpace(text: string): boolean {
  let cursor = 0;
  while (cursor < text.length) {
    const m = ELLIPSIS_MARKER_RE.exec(text.slice(cursor));
    if (!m) return false;
    const markerStart = cursor + m.index;
    const markerEnd = markerStart + m[0].length;
    const isInlineUnicodeEllipsis =
      m[0] === '…' && markerStart > 0 && !/\s/u.test(text[markerStart - 1]!);
    if (!isInlineUnicodeEllipsis && /\S/u.test(text.slice(markerEnd))) return true;
    cursor = markerEnd;
  }
  return false;
}

function hasInternalEllipsis(text: string): boolean {
  const m = ELLIPSIS_MARKER_RE.exec(text);
  if (!m) return false;
  return /\S/u.test(text.slice(0, m.index)) && /\S/u.test(text.slice(m.index + m[0].length));
}

// Locate a continuous run of characters. Whitespace changes must not join distinct words or digits.
function* matches(text: string, evidence: string, catalogue = false): Generator<WebsiteEvidenceSpan> {
  const quote = evidence.trim();
  if (!quote || hasEllipsisBeforeNonSpace(quote)) return;
  const { clean, page } = getPageCache(text);
  const target = projectCharacters(quote);
  if (!target.visible) return;
  outer: for (let at = page.visible.indexOf(target.visible); at >= 0; at = page.visible.indexOf(target.visible, at + 1)) {
    for (let i = 1; i < target.visible.length; i++) {
      const a = page.positions[at + i - 1] + 1;
      const b = page.positions[at + i];
      const c = target.positions[i - 1] + 1;
      const d = target.positions[i];
      if (a === b && c === d) continue;
      const raw = text.slice(a, b);
      const space = /\s/u.test(raw);
      const expected = /\s/u.test(quote.slice(c, d));
      if (space === expected) continue;
      const pair = target.visible.slice(i - 1, i + 1);
      if (space && CJK.test(pair)) continue;
      if (space && !expected && CLOSING_PUNCT.test(target.visible[i]!)) continue;
      if (space && !expected && target.visible[i - 1] === '-' && /[\r\n]/u.test(raw) && /^\p{Ll}$/u.test(target.visible[i]!)) continue;
      if (!space && raw.includes('\u200b') && (!/^\d\d$/u.test(pair) || /[A-Za-z]-\d+$/u.test(quote.slice(0, c)))) continue;
      continue outer;
    }
    const startChar = page.positions[at];
    const endChar = page.positions[at + target.visible.length - 1] + 1;
    const rawQuote = text.slice(startChar, endChar);
    const start = clean === text ? startChar : text.slice(0, startChar).replace(INVISIBLE, '').length;
    const end = start + rawQuote.replace(INVISIBLE, '').length;
    // Preserve exact catalogue entries that already include the complete name.
    // Newly recovered excerpts must also pass the original character boundaries.
    const exactCatalogue = catalogue && rawQuote === quote && clean === text;
    if ((!exactCatalogue && !hasValidQuoteBoundaries(clean, start, end)) || isInPageNavigationSection(clean, start) ||
        !spanLinesAreClean(clean, start, end) || /\n\s*(?:#{1,6}\s|---)/u.test(rawQuote)) continue;
    const startByte = Buffer.byteLength(text.slice(0, startChar));
    yield { startChar, endChar, startByte, endByte: startByte + Buffer.byteLength(rawQuote), rawQuote };
  }
}

const LOCATOR_BULLET_RE = /^(?:\[\d+(?:\.\d+)*(?:#[^\]\s]+)?\]\s+)?(?:[-*+•·>]\s+)*/u;
const SPEC_SPLIT_RE = /\s*(?:[;；|•·・]|,(?!\d)|[，、]|\s+\/\s+(?=[^/:：=]{1,40}[:：=]))\s*/u;
const SPEC_COLON_RE = /^([^:：=]{1,48})\s*[:：=]\s*(.+)$/u;
const MODEL_STRIP_RE = /\b[A-Za-z0-9]+(?:-[A-Za-z0-9.]+)+\b|\b[A-Za-z]{1,6}\d{2,5}[A-Za-z0-9]{0,4}\b/gu;
const MODEL_TAG_RE = /^(?:model|type|sku|code|型号|机型|型式)\s*/iu;
const IGNORED_ATTRS = new Set(['selectedByUser', 'selectionStatus', 'verifiedSupply', 'updatedAt']);

const sameQs = (a: readonly NormalizedQuantity[], b: readonly NormalizedQuantity[]) =>
  a.length > 0 && b.length > 0 && a.every((x) => b.some((y) => quantitiesMatch(x, y))) && b.every((y) => a.some((x) => quantitiesMatch(x, y)));
const modelsSubset = (needles: ReadonlySet<string>, pool: ReadonlySet<string>) => [...needles].every((m) => pool.has(m));
const normLabel = (raw: string) => raw.normalize('NFKC').replace(/^[-–—•·:\s]+|[-–—•·:\s]+$/gu, '').replace(/\s+/gu, ' ').toLowerCase();
const restChars = (text: string, qs: readonly NormalizedQuantity[]) =>
  qs.reduce((r, q) => r.replace(q.raw, ' '), text).replace(/[\s/|,，、;；·•・\-–—~()（）.。:：]/gu, '').length;
const isAgreed = (scopes: readonly OwnershipScope[], models: ReadonlySet<string>, qs: readonly NormalizedQuantity[]) =>
  scopes.length === 1 && !models.size && qs.length > 0 && qs.every((q) => scopes[0]!.agreed.some((a) => quantitiesMatch(q, a)));

function parseSpecLine(clean: string): Array<[string, NormalizedQuantity[]]> {
  if (!clean || clean.length > 320 || !/\d/u.test(clean) || /[。！？!?](?=\S)|\.\s+\p{Lu}/u.test(clean)) return [];
  // Catalogue exports can put several labelled ranges on one line with no separators.
  // Use the entire label sequence so that unrelated measurements never share a key.
  if (!/[:：=|;；]/u.test(clean) && /\d\s*[–—~-]\s*\d/u.test(clean)) {
    const numbers = clean.match(/\d+(?:[.,]\d+)?/gu) ?? [];
    if (numbers.length >= 4 && /\p{L}/u.test(clean[0]!)) {
      const qs = extractQuantities(clean);
      if (qs.length) {
        const key = clean
          .replace(/[≤≥<>]\s*/gu, '')
          .replace(/\d+(?:[.,]\d+)?(?:\s*[–—~-]\s*\d+(?:[.,]\d+)?)?/gu, '#');
        return [['R:' + normLabel(key), qs]];
      }
    }
  }
  const out: Array<[string, NormalizedQuantity[]]> = [];
  let modelTags = 0;
  for (let seg of clean.split(SPEC_SPLIT_RE).map((s) => s.trim()).filter(Boolean)) {
    if (seg.length > 140) return [];
    const lead = SPEC_COLON_RE.exec(seg);
    if (lead && extractModelCodes(lead[1]!).size && !lead[1]!.replace(MODEL_STRIP_RE, '').trim().replace(MODEL_TAG_RE, '')) seg = lead[2]!.trim();
    const colon = SPEC_COLON_RE.exec(seg);
    const valueText = colon ? colon[2]!.trim() : seg;
    const list = /^(\d+(?:\s*\/\s*\d+){1,15})\s*([\p{L}°%]+)$/u.exec(valueText);
    const qs = list ? list[1]!.split('/').flatMap(n => extractQuantities(n.trim() + ' ' + list[2]).map(q => ({ ...q, raw: valueText })))
      : extractQuantities(valueText);
    if (colon) {
      const [lhs, rhs] = [colon[1]!.trim(), colon[2]!.trim()];
      if (!lhs || /[。！？!?.]/u.test(lhs) || lhs.split(/\s+/u).length > 6) return [];
      if (qs.length && restChars(rhs, qs) <= 28) { out.push([`L:${normLabel(lhs)}`, qs]); continue; }
      const bare = !qs.length && /^[-−+±]?(?:\d{1,3}(?:[,\s]\d{3})+|\d+)(?:[.,]\d+)?$/u.test(rhs) && !/^(?:date|year|日期|年份|datum|jahr|年)$/iu.test(lhs)
        ? Number(rhs.replace(/\s+/gu, '').replace(/,(\d{1,2})$/u, '.$1').replace(/,/gu, '')) : NaN;
      if (Number.isFinite(bare) && !(Number.isInteger(bare) && bare >= 1900 && bare <= 2099)) { out.push([`L:${normLabel(lhs)}`, [{ dimension: 'bare', value: bare, raw: rhs }]]); continue; }
    } else if (qs.length) {
      if (/\p{L}[²³]\d/u.test(seg)) return [];
      const idx = seg.indexOf(qs[0]!.raw);
      const [prefix, rest] = [seg.slice(0, idx).trim(), restChars(seg.slice(idx), qs)];
      const suffix = seg.slice(idx + qs[0]!.raw.length).trim();
      const label = prefix.replace(MODEL_STRIP_RE, '').trim().replace(MODEL_TAG_RE, '').trim() +
        (qs.length === 1 && /^\p{L}+(?:\s+\p{L}+){0,3}$/u.test(suffix) ? ' ' + suffix : '');
      if ((!prefix && !rest) || (seg.length <= 100 && !/[.。!?！？]$/u.test(seg) && rest <= 12 && label.length <= 36 && label.split(/\s+/u).length <= 4)) {
        out.push(...(label ? [[`L:${normLabel(label)}`, qs] as [string, NormalizedQuantity[]]] : qs.map((q): [string, NormalizedQuantity[]] => [`D:${q.dimension}`, [q]])));
        continue;
      }
      return [];
    }
    if (!modelTags++ && !qs.length && extractModelCodes(seg).size) continue;
    return [];
  }
  return out;
}

// A catalogue may retain model labels only in Markdown image alt text.
// Never infer a model from the image URL or an isolated illustration.
const IMAGE_LABEL = /^!\[([A-Z][A-Z0-9-]{1,15}\+?)\]\([^)]+\)$/u;

function getOwnershipIndex(pageText: string) {
  const cached = getPageCache(pageText);
  if (cached.ownership) return cached.ownership;
  const { lines: lineOffsets, isTableSep } = readCachedPageLines(pageText);
  const tableLine = new Uint8Array(lineOffsets.length);
  for (let i = 1; i < lineOffsets.length; i++) {
    if (!isTableSep(lineOffsets[i]!.text) || !lineOffsets[i - 1]!.text.includes('|')) continue;
    tableLine[i - 1] = tableLine[i] = 1;
    for (let j = i + 1; j < lineOffsets.length && lineOffsets[j]!.text.includes('|'); j++) tableLine[j] = 1;
  }
  const labels = new Set<string>();
  for (const line of lineOffsets) {
    const label = IMAGE_LABEL.exec(line.text.trim())?.[1];
    if (label && !/^(?:PNG|JPG|PDF|LOGO|IMG|ICON|IMAGE|PHOTO|NEW)$/u.test(label)) labels.add(label);
  }
  if (labels.size < 2) labels.clear();
  const lines = lineOffsets.map(({ text }, i) => {
    const s = text.replace(INVISIBLE, '').trim();
    const image = IMAGE_LABEL.exec(s)?.[1];
    const isHeading = !!(image && labels.has(image)) || /^#{1,6}\s+\S/u.test(s);
    const isBreak = tableLine[i] === 1 || /^---+$/u.test(s) || /^Source:\s+https?:\/\//iu.test(s);
    const clean = (isHeading ? s.replace(/^#{1,6}\s+/u, '') : s.replace(LOCATOR_BULLET_RE, '')).replace(/\*\*|__/gu, '').trim();
    const models = !clean || isBreak ? new Set<string>() : extractModelCodes(clean);
    const entries = !clean || isBreak || isHeading ? [] : parseSpecLine(clean);
    const isHeader = !isHeading && !isBreak && !entries.length && models.size > 0 && clean.length <= 80 &&
      !/[.。!?！？]$/u.test(clean) && clean.split(/[,，;；]/u).length <= 2 && clean.split(/\s+/u).length <= 10;
    return { clean, isHeading, isBreak, models, entries, isHeader };
  });
  // An axis qualifier immediately above a list distinguishes values for different axes.
  for (let i = 1; i < lines.length; i++) {
    const previous = lines[i - 1]!;
    const current = lines[i]!;
    if (!previous.entries.length || current.entries.length !== 1) continue;
    const axis = /\b(?:axis|eje|axe|asse|achse)\s+([xyzabc])\b/iu.exec(previous.clean)?.[1];
    const [label, values] = current.entries[0]!;
    if (axis && values.length > 1 && values.every(v => v.raw.includes('/'))) {
      current.entries[0] = [label + ':' + axis.toLowerCase(), values];
    }
  }
  const scopes: OwnershipScope[] = [];
  const scopeOfLine = new Array<number>(lines.length).fill(-1);
  const finish = (start: number, end: number, ownerModels: ReadonlySet<string>) => {
    const groups: SpecGroup[] = [];
    for (let i = start, cur: SpecGroup | null = null; i <= end; i++) {
      const l = lines[i]!;
      if (l.isHeading || l.isHeader || !l.entries.length) { cur = null; continue; }
      if (!cur || (l.models.size && cur.models.size && !modelsSubset(l.models, cur.models)) || l.entries.some(([k]) => cur!.byKey.has(k))) {
        groups.push((cur = { start: i, end: i, models: new Set(l.models), byKey: new Map(), ambiguous: false }));
      } else { cur.end = i; for (const m of l.models) cur.models.add(m); }
      for (const [k, qs] of l.entries) {
        if (k.startsWith('L:') && cur.byKey.has(k)) groups.push((cur = { start: i, end: i, models: new Set(l.models.size >= 2 ? l.models : []), byKey: new Map([[k, [...qs]]]), ambiguous: false }));
        else cur.byKey.set(k, k.startsWith('D:') && cur.byKey.has(k) ? [...cur.byKey.get(k)!, ...qs] : [...qs]);
      }
    }
    const seen = new Map<string, { first: NormalizedQuantity[]; count: number; conflict: boolean }>();
    for (const g of groups) for (const [k, qs] of g.byKey) {
      const e = seen.get(k);
      if (!e) seen.set(k, { first: qs, count: 1, conflict: false });
      else {
        e.count++;
        const optionList = (values: NormalizedQuantity[]) => values.length > 1 && values.every(q => q.raw.includes('/'));
        const subset = (xs: NormalizedQuantity[], ys: NormalizedQuantity[]) =>
          xs.every(x => ys.some(y => quantitiesMatch(x, y)));
        const nestedOptions = optionList(e.first) && optionList(qs) && (subset(e.first, qs) || subset(qs, e.first));
        if (!sameQs(e.first, qs) && !nestedOptions) e.conflict = true;
      }
    }
    let ambiguousStart = Infinity;
    const agreed: NormalizedQuantity[] = [];
    if ([...seen.values()].some((v) => v.conflict)) {
      for (const g of groups) if (!g.models.size && [...g.byKey.keys()].some(k => seen.get(k)?.conflict)) { g.ambiguous = true; ambiguousStart = Math.min(ambiguousStart, g.start); }
      for (const v of seen.values()) if (!v.conflict && v.count === groups.length) agreed.push(...v.first);
    }
    const specAboveTitlePairs = new Map<number, number>();
    const titleBelowSpecPairs = new Map<number, number>();
    const cardTitleUniqueTokens = new Map<number, ReadonlySet<string>>();
    const singleLineSpecs = groups.filter((g) => g.start === g.end && !g.models.size);
    const ambiguousCardCount = singleLineSpecs.filter((g) => g.ambiguous).length;
    const cardSpecs = singleLineSpecs.map((g) => g.start);
    const isCardTitleLine = (idx: number): boolean => {
      if (idx < start || idx > end) return false;
      const line = lines[idx];
      return Boolean(
        line && !line.isHeading && !line.isBreak && line.entries.length === 0 &&
        line.clean.length >= 6 && line.clean.length <= 160 && !/[.。!?！？:：]$/u.test(line.clean),
      );
    };
    if (
      ambiguousCardCount >= 2 &&
      cardSpecs.length >= 2 &&
      !isCardTitleLine(cardSpecs[0]! - 1) &&
      cardSpecs.every((idx) => isCardTitleLine(idx + 1)) &&
      !cardSpecs.includes(cardSpecs[cardSpecs.length - 1]! + 2)
    ) {
      const titleTokensByLine = new Map<number, Set<string>>();
      const tokenFreq = new Map<string, number>();
      const tokenizeCard = (text: string): Set<string> => {
        const out = new Set<string>();
        for (const m of text.normalize('NFKC').matchAll(/(?<![\p{L}\d])(?:[A-Z]{2,5}\+?|[A-Z]\d{2,4}|[\p{L}]{4,})(?![\p{L}\d])/gu)) {
          const tok = m[0]!.toLowerCase();
          if (!CARD_TITLE_STOPWORDS.has(tok)) out.add(tok);
        }
        return out;
      };
      for (const specIdx of cardSpecs) {
        const titleIdx = specIdx + 1;
        specAboveTitlePairs.set(specIdx, titleIdx);
        titleBelowSpecPairs.set(titleIdx, specIdx);
        const toks = tokenizeCard(lines[titleIdx]!.clean);
        titleTokensByLine.set(titleIdx, toks);
        for (const tok of toks) tokenFreq.set(tok, (tokenFreq.get(tok) ?? 0) + 1);
      }
      // Include standalone unspec'd titles between cards so cross-card tokens remain distinct.
      for (let idx = cardSpecs[0]!; idx <= cardSpecs[cardSpecs.length - 1]! + 1; idx++) {
        if (specAboveTitlePairs.has(idx) || titleBelowSpecPairs.has(idx) || !isCardTitleLine(idx)) continue;
        const toks = tokenizeCard(lines[idx]!.clean);
        titleTokensByLine.set(idx, toks);
        for (const tok of toks) tokenFreq.set(tok, (tokenFreq.get(tok) ?? 0) + 1);
      }
      for (const [titleIdx, toks] of titleTokensByLine) {
        const unique = new Set<string>();
        for (const tok of toks) {
          if (tokenFreq.get(tok) === 1) unique.add(tok);
        }
        cardTitleUniqueTokens.set(titleIdx, unique);
      }
    }
    scopeOfLine.fill(scopes.length, start, end + 1);
    scopes.push({
      start, end, ownerModels, groups, ambiguousStart, agreed,
      specAboveTitlePairs, titleBelowSpecPairs, cardTitleUniqueTokens,
    });
  };
  for (let i = 0, sStart = -1, sModels: ReadonlySet<string> = new Set(); i <= lines.length; i++) {
    const l = lines[i];
    if (!l || l.isBreak || l.isHeading || l.isHeader) {
      if (sStart >= 0) finish(sStart, i - 1, sModels);
      sStart = l && (l.isHeading || l.isHeader) ? i : -1;
      sModels = l && (l.isHeading || l.isHeader) ? l.models : new Set();
    } else if (sStart < 0 && l.clean) { sStart = i; sModels = new Set(); }
  }
  return (cached.ownership = { scopes, scopeOfLine, labels });
}

function offeringAttrText(value: unknown, depth = 0): string {
  if (depth > 3 || value === null || value === undefined) return '';
  if (typeof value === 'string' || typeof value === 'number') return String(value);
  const items = Array.isArray(value) ? value : typeof value === 'object'
    ? Object.entries(value as Record<string, unknown>).filter(([k]) => !IGNORED_ATTRS.has(k)).map(([, v]) => v) : [];
  return items.map((v) => offeringAttrText(v, depth + 1)).filter(Boolean).join(' ; ');
}

function locateOwnership(pageText: string, startChar: number, endChar: number) {
  const index = getOwnershipIndex(pageText);
  const r = readCachedPageLines(pageText).rangeOf(startChar, endChar);
  if (!r) return null;
  const scopes = [...new Set(index.scopeOfLine.slice(r[0], r[1] + 1).filter((id) => id >= 0))].map((id) => index.scopes[id]!);
  return { index, last: r[1], scopes, groups: scopes.flatMap((s) => s.groups.filter((g) => g.end >= r[0] && g.start <= r[1])) };
}

function conflictsWithImageLabel(pageText: string, hit: NonNullable<ReturnType<typeof locateOwnership>>, text: string) {
  if (!hit.index.labels.size) return false;
  const lines = readCachedPageLines(pageText).lines;
  const owners = hit.scopes.map(scope => IMAGE_LABEL.exec(lines[scope.start]!.text.trim())?.[1]).filter(Boolean);
  if (owners.length > 1) return true;
  if (owners.length === 0) return false;
  for (const token of text.matchAll(/(?<![A-Za-z0-9-])[A-Z][A-Z0-9-]{1,15}\+?(?![A-Za-z0-9+-])/gu)) {
    if (hit.index.labels.has(token[0]) && token[0] !== owners[0]) return true;
  }
  return false;
}

function isOwnerMismatch(models: ReadonlySet<string>, quoteModels: ReadonlySet<string>, scopes: readonly OwnershipScope[]): boolean {
  return models.size > 0 && ((quoteModels.size > 0 && !modelsSubset(models, quoteModels)) ||
    (!quoteModels.size && scopes.length === 1 && scopes[0]!.ownerModels.size > 0 && !modelsSubset(models, scopes[0]!.ownerModels)));
}

const CARD_TITLE_STOPWORDS = new Set([
  'with', 'from', 'that', 'this', 'your', 'into', 'over', 'more', 'most', 'best', 'very', 'also',
  'only', 'used', 'using', 'high', 'highly', 'maximum', 'minimum', 'optimum', 'optimal', 'special',
  'specially', 'designed', 'solution', 'solutions', 'application', 'applications', 'properties',
  'system', 'systems', 'series', 'model', 'models', 'type', 'range', 'line', 'product', 'products',
]);

function statementMatchesProvenCardOwner(
  statement: string,
  scope: OwnershipScope,
  ownerTitleIdx: number,
): boolean {
  const ownerUnique = scope.cardTitleUniqueTokens.get(ownerTitleIdx);
  if (!ownerUnique || ownerUnique.size === 0) return false;
  const stmtTokens = new Set<string>();
  for (const m of statement.normalize('NFKC').matchAll(/(?<![\p{L}\d])(?:[A-Z]{2,5}\+?|[A-Z]\d{2,4}|[\p{L}]{4,})(?![\p{L}\d])/gu)) {
    stmtTokens.add(m[0]!.toLowerCase());
  }
  const hasOwnerUnique = [...ownerUnique].some((tok) => stmtTokens.has(tok));
  if (!hasOwnerUnique) return false;
  for (const [otherTitleIdx, otherUnique] of scope.cardTitleUniqueTokens) {
    if (otherTitleIdx === ownerTitleIdx) continue;
    if ([...otherUnique].some((tok) => stmtTokens.has(tok))) return false;
  }
  return true;
}

/** Expose proven spec-above-title card owner line for deterministic param-to-offering binding. */
export function resolveProvenSpecCardOwnerLine(
  pageText: string,
  startChar: number,
  endChar: number,
): { startChar: number; endChar: number; text: string } | null {
  const pageLines = readCachedPageLines(pageText);
  const range = pageLines.rangeOf(startChar, endChar);
  if (!range || range[0] !== range[1]) return null;
  const hit = locateOwnership(pageText, startChar, endChar);
  if (!hit || hit.scopes.length !== 1) return null;
  const ownerLineIdx = hit.scopes[0]!.specAboveTitlePairs.get(range[0]);
  if (ownerLineIdx === undefined) return null;
  const line = pageLines.lines[ownerLineIdx];
  if (!line) return null;
  return { startChar: line.start, endChar: line.end, text: line.text };
}

function isWebsiteParamOwned(statement: string, quote: string, pageText: string, startChar: number, endChar: number): boolean {
  if (readCachedPageLines(pageText).tableSpan(startChar, endChar)) return true;
  const hit = locateOwnership(pageText, startChar, endChar);
  if (!hit) return true;
  if (conflictsWithImageLabel(pageText, hit, statement)) return false;
  const [stmtModels, quoteModels] = [extractModelCodes(statement), extractModelCodes(quote)];
  const range = readCachedPageLines(pageText).rangeOf(startChar, endChar);
  if (range && range[0] === range[1] && hit.scopes.length === 1) {
    const scope = hit.scopes[0]!;
    const ownerTitleIdx = scope.specAboveTitlePairs.get(range[0]);
    if (ownerTitleIdx !== undefined && statementMatchesProvenCardOwner(statement, scope, ownerTitleIdx)) {
      return !isOwnerMismatch(stmtModels, quoteModels, hit.scopes);
    }
  }
  const detached = !hit.groups.length && !quoteModels.size && hit.scopes.some(s =>
    s.ambiguousStart < Infinity && parseSpecLine(quote).some(([key]) => s.groups.some(g => g.ambiguous && g.byKey.has(key))));
  if (detached || hit.groups.some((g) => g.ambiguous)) {
    return isAgreed(hit.scopes, stmtModels, extractQuantities(statement));
  }
  return !isOwnerMismatch(stmtModels, quoteModels, hit.scopes);
}

function isWebsiteOfferingOwned(
  offering: ExtractedWebsiteOffering,
  pageText: string,
  startChar: number,
  endChar: number,
  rawQuote: string,
): boolean {
  const quote = rawQuote.replace(INVISIBLE, '');
  const extraText = [offering.description ?? '', offeringAttrText(offering.attributes)].filter(Boolean).join(' ; ');
  const summary = [offering.name, extraText].filter(Boolean).join(' ; ');
  const [nameModels, allModels, quoteModels] = [extractModelCodes(offering.name), extractModelCodes(summary), extractModelCodes(quote)];
  const [allQs, quoteQs] = [extractQuantities(summary), extractQuantities(quote)];
  const pageLines = readCachedPageLines(pageText);
  const tableSpan = pageLines.tableSpan(startChar, endChar);
  if (tableSpan) {
    if (!allQs.length && !allModels.size) return true;
    if (!tableSpan.inDataRow && !allQs.length) return !nameModels.size || !quoteModels.size || modelsSubset(nameModels, quoteModels);
    const expand = tableSpan.inDataRow && !quoteQs.length && allQs.length > 0 && !/[\r\n]/u.test(rawQuote);
    const s = !tableSpan.inDataRow ? tableSpan.startChar : expand ? pageText.lastIndexOf('\n', startChar - 1) + 1 : startChar;
    const rawE = !tableSpan.inDataRow ? tableSpan.endChar : expand ? pageText.indexOf('\n', endChar) : endChar;
    const e = rawE < 0 ? pageText.length : rawE;
    return isClaimGroundedInQuote({ statement: summary, quote: pageText.slice(s, e).replace(INVISIBLE, ''), contextText: pageText, quoteStartChar: s, quoteEndChar: e });
  }
  const hit = locateOwnership(pageText, startChar, endChar);
  if (!hit) return true;
  if (conflictsWithImageLabel(pageText, hit, summary)) return false;
  const range = pageLines.rangeOf(startChar, endChar);
  // Proven spec-above-title card pair: spec[i]\ntitle[i+1] is one complete card (never title[i]\nspec[i+1]).
  if (range && hit.scopes.length === 1 && hit.scopes[0]!.specAboveTitlePairs.size > 0) {
    const pairs = hit.scopes[0]!.specAboveTitlePairs;
    for (let lineIdx = range[0]; lineIdx <= range[1]; lineIdx++) {
      const pairedTitleIdx = pairs.get(lineIdx);
      if (pairedTitleIdx !== undefined && (pairedTitleIdx < range[0] || pairedTitleIdx > range[1])) {
        return false;
      }
    }
    if (range[1] === range[0] + 1 && pairs.get(range[0]) === range[1]) {
      if (isOwnerMismatch(nameModels, quoteModels, hit.scopes)) return false;
      if (!allQs.length) return true;
      const alternatives = quote.replace(/(\d)\s+or\s+(?=\d)/giu, '$1 / ');
      return isClaimGroundedInQuote({ statement: summary, quote: alternatives, contextText: pageText, quoteStartChar: startChar, quoteEndChar: endChar });
    }
  }
  // Single title line in a proven spec-above-title card block may carry quantities from its immediately preceding spec line.
  if (range && range[0] === range[1] && hit.scopes.length === 1) {
    const specLineIdx = hit.scopes[0]!.titleBelowSpecPairs.get(range[0]);
    if (specLineIdx !== undefined && allQs.length && !quoteQs.length) {
      const specLine = pageLines.lines[specLineIdx];
      if (specLine) {
        const cardQuote = `${specLine.text}\n${rawQuote}`.replace(INVISIBLE, '').replace(/(\d)\s+or\s+(?=\d)/giu, '$1 / ');
        return isClaimGroundedInQuote({ statement: summary, quote: cardQuote, contextText: pageText, quoteStartChar: specLine.start, quoteEndChar: endChar });
      }
    }
  }
  if (hit.groups.some(g => g.ambiguous) ||
      (nameModels.size && !quoteModels.size && hit.scopes.some(s => s.ambiguousStart <= hit.last))) {
    if (allQs.length) return isAgreed(hit.scopes, allModels, allQs);
    if (nameModels.size && !modelsSubset(nameModels, quoteModels)) return false;
  }
  if (isOwnerMismatch(nameModels, quoteModels, hit.scopes)) return false;
  if (!allQs.length) return true;
  if (quoteQs.length) {
    const alternatives = quote.replace(/(\d)\s+or\s+(?=\d)/giu, '$1 / ');
    if (isClaimGroundedInQuote({ statement: summary, quote: alternatives, contextText: pageText, quoteStartChar: startChar, quoteEndChar: endChar })) return true;
    const stated = new Set(quoteQs.map(q => q.dimension));
    // Never allow contradiction against any dimension already stated inside the quoted excerpt.
    if (allQs.some(q => stated.has(q.dimension) && !quoteQs.some(a => quantitiesMatch(q, a)))) return false;
    // Allow a primary product heading (no model code) to inherit unstated dimensions ONLY from a
    // directly nested technical section immediately under that heading before any sibling/sub-product.
    if (nameModels.size === 0 && quoteModels.size === 0 && allModels.size === 0 && hit.scopes.length === 1) {
      const primaryScope = hit.scopes[0]!;
      const titleLine = pageLines.lines[primaryScope.start]!.text.trim();
      const nextScope = hit.index.scopes[hit.index.scopes.indexOf(primaryScope) + 1];
      const headingLevel = /^#+/u.exec(titleLine)?.[0].length;
      if (
        headingLevel &&
        nextScope &&
        nextScope.start === primaryScope.end + 1 &&
        !nextScope.ownerModels.size &&
        nextScope.ambiguousStart === Infinity
      ) {
        const subHeading = /^(#+)\s+(.+)$/u.exec(pageLines.lines[nextScope.start]!.text.trim());
        if (
          subHeading &&
          subHeading[1]!.length > headingLevel &&
          /^(?:(?:technical|product)\s+)?(?:data|specifications?|specs|parameters|information)|^技术(?:规格|参数)|^technische\s+daten|^caract[ée]ristiques\s+techniques|^caracter[íi]sticas\s+t[ée]cnicas|^specifiche\s+tecniche/iu.test(subHeading[2]!)
        ) {
          const nestedQs = pageLines.lines
            .slice(nextScope.start, nextScope.end + 1)
            .flatMap((l) => extractQuantities(l.text.replace(INVISIBLE, '')));
          const combinedPool = [...quoteQs, ...nestedQs.filter((q) => !stated.has(q.dimension))];
          if (allQs.every((q) => combinedPool.some((a) => quantitiesMatch(q, a)))) return true;
        }
      }
    }
    // An excerpt may omit another attribute of the same explicitly identified model.
    if (nameModels.size !== 1 || quoteModels.size !== 1 || !modelsSubset(nameModels, quoteModels) ||
        !modelsSubset(allModels, quoteModels) || hit.scopes.length !== 1) return false;
    const own = hit.scopes[0]!;
    if (own.groups.some(g => !modelsSubset(g.models, quoteModels))) return false;
  }
  if (hit.scopes.some((s) => s.ambiguousStart < Infinity)) return isAgreed(hit.scopes, allModels, allQs);
  const scopeQs = (s: OwnershipScope) => pageLines.lines.slice(s.start, s.end + 1).flatMap((l) => extractQuantities(l.text.replace(INVISIBLE, '')));
  const primary = hit.scopes.length === 1 ? hit.scopes[0]! : null;
  const primaryQs = primary ? scopeQs(primary) : [];
  // Only inherit a directly nested technical section, never an unrelated sibling's values.
  if (primary) {
    const title = pageLines.lines[primary.start]!.text.trim();
    const next = hit.index.scopes[hit.index.scopes.indexOf(primary) + 1];
    const level = /^#+/u.exec(title)?.[0].length;
    if (level && next && next.start === primary.end + 1 && !next.ownerModels.size && next.ambiguousStart === Infinity) {
      const sub = /^(#+)\s+(.+)$/u.exec(pageLines.lines[next.start]!.text.trim());
      if (sub && sub[1]!.length > level && /^(?:(?:technical|product)\s+)?(?:data|specifications?|specs|parameters)|^技术(?:规格|参数)/iu.test(sub[2]!)) {
        const local = new Set(primaryQs.map(q => q.dimension));
        primaryQs.push(...scopeQs(next).filter(q => !local.has(q.dimension)));
      }
    }
  }
  return allQs.every(q => primaryQs.some(a => quantitiesMatch(q, a)));
}

const OFFERING_SUBJECT_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'your', 'our', 'all', 'more', 'most',
  'del', 'las', 'los', 'una', 'para', 'con', 'por', 'que', 'sus', 'más', 'mas', 'todo', 'toda',
  'der', 'die', 'das', 'und', 'für', 'fur', 'mit', 'von', 'aus', 'den', 'dem', 'des', 'ein', 'eine',
  'les', 'des', 'une', 'pour', 'avec', 'dans', 'par', 'sur', 'aux', 'vos', 'nos', 'tout', 'tous',
  'per', 'con', 'del', 'della', 'delle', 'degli', 'nel', 'nella', 'una', 'che', 'più', 'piu',
  'industrial', 'industriales', 'industrielle', 'industriels', 'commercial', 'comerciales',
  'series', 'serie', 'line', 'linea', 'range', 'gama', 'gamme', 'family', 'model', 'models',
  'system', 'systems', 'sistema', 'sistemas', 'systeme', 'machine', 'machines', 'macchine', 'maschinen',
  'solution', 'solutions', 'soluzioni', 'soluciones', 'lösungen', 'service', 'services', 'servicio',
  'equipment', 'equipos', 'product', 'products', 'producto', 'productos', 'produkte', 'produits',
  'type', 'high', 'small', 'scale', 'new', 'standard', 'automatic', 'automatique', 'automatiche',
  'tecnica', 'técnica', 'profesional', 'professional', 'advanced', 'flexible', 'modular',
]);

const SEGMENT_CARD_TITLE_STOPWORDS = new Set([
  'the', 'and', 'for', 'with', 'from', 'that', 'this', 'your', 'our', 'all', 'of', 'to', 'in', 'on', 'at', 'by', 'or', 'as', 'is', 'are',
  'de', 'del', 'la', 'las', 'el', 'los', 'un', 'una', 'para', 'con', 'por', 'en', 'y', 'o',
  'der', 'die', 'das', 'und', 'fur', 'mit', 'von', 'aus', 'den', 'dem', 'des', 'ein', 'eine', 'zu', 'im', 'in',
  'le', 'les', 'du', 'une', 'pour', 'avec', 'dans', 'par', 'sur', 'aux', 'et', 'ou',
  'per', 'di', 'da', 'della', 'delle', 'degli', 'nel', 'nella', 'il', 'lo', 'gli', 'e', 'ed',
]);

const GENERIC_TECH_SUBHEADING_RE =
  /^(?:technical\s+information|materials?\s+of\s+construction|motor\s+specifications?|specifications?|technical\s+(?:data|specs|details|parameters)|features?|options?|benefits?|applications?|dimensions?|overview|summary|how\s+it\s+works|technische\s+daten|spezifikationen|eigenschaften|vorteile|anwendungen|abmessungen|caract[ée]ristiques(?:\s+techniques)?|donn[ée]es\s+techniques|caracter[íi]sticas(?:\s+t[ée]cnicas)?|datos\s+t[ée]cnicos|specifiche\s+tecniche|dati\s+tecnici)$/iu;

const DANGLING_ELLIPSIS_SEG_END_RE =
  /\s+(?:f[üu]r|mit|von|zu|und|oder|wie|auch|for|with|of|to|and|or|from|pour|avec|de|du|des|et|ou|para|con|por|y|per|di|da|e)$/iu;

const MENU_BULLET_LINE_RE = /^(?:--+|[-*•·])\s+\S/u;

/** Reject document/drawing download link titles and specification legal disclaimers from params. */
const NON_SPEC_DOWNLOAD_OR_DISCLAIMER_RE =
  /(?:[-–—|]\s*(?:dimensions?\s+in\s+(?:millimetres?|millimeters?|inches?|mm)|data\s*sheet|brochure|catalog(?:ue)?|spec(?:ification)?\s+sheet|technical\s+drawing|drawing|pdf)\b|\b(?:download\s+(?:printable\s+version|pdf|brochure|catalog(?:ue)?|datasheet|data\s*sheet|drawing)|printable\s+version\s*\(?pdf\)?|reserve\s+the\s+right\s+to\s+(?:alter|change|modify)|subject\s+to\s+change\s+without\s+(?:prior\s+)?notice|without\s+(?:prior\s+)?notice|(?:dimensions?|specifications?|data|figures?)\s+(?:shown|given|listed)\s+(?:are|is)\s+(?:approximate|indicative|for\s+guidance)|for\s+(?:illustration|reference|guidance)\s+purposes?\s+only|[äa]nderungen\s+vorbehalten|sous\s+r[ée]serve\s+de\s+modifications?|sujeto\s+a\s+cambios?\s+sin\s+previo\s+aviso|con\s+riserva\s+di\s+modifiche)\b)/iu;

export function isDownloadLinkOrSpecDisclaimer(text: string): boolean {
  return NON_SPEC_DOWNLOAD_OR_DISCLAIMER_RE.test(text.replace(INVISIBLE, '').trim());
}

const DOC_PACKAGE_CERT_CLAUSE_RE =
  /\b(?:data\s+dossier|documentation\s+packages?|document\s+packages?|regulatory\s+documentation|dossier\s+de\s+documentation|dokumentationspaket(?:e|en)?|documentaci[óo]n\s+reglamentaria|pacchetti?\s+di\s+documentazione)\b/iu;

const STRICT_TECH_ACRONYM_RE =
  /(?<![\p{L}\d])(?:IoT|PLC|CNC|CAD|CAM|STEP|IGES|ATEX|CIP|SIP|HEPA|HMI|SCADA|OPC|PROFINET|EtherCAT|EtherNet\/IP|Modbus|Profibus|Bluetooth|Wi-?Fi|RFID|NFC|GPS|4G|5G|IP\d{2}|316L?|304)(?![\p{L}\d])/gu;

const INTERNAL_PROJECT_INITIATIVE_RE =
  /\b(?:(?:nasce|born|launched|started|avviato)\b[^.!?\n]{0,40}\b(?:progetto|project|projekt|projet|proyecto|initiative|iniziativa)|(?:il|the|das|le|el)\s+(?:progetto|project|projekt|projet|proyecto)\s+(?:di\s+)?(?:riduzione|efficienza|sostenibilit[àa]|risparmio|efficiency|sustainability|energy|climate|carbon|[A-Z][\p{L}0-9.+-]{1,20}))\b/iu;

const CONCRETE_OFFERING_NOUN_IN_NAME_RE =
  /\b(?:forni|platform|piattaforma|software|machine|macchina|mixer|pump|system|sistema|service|servizio|line|linea|press|kiln|robot|sensor|gearbox|valve|dryer|washer|lavadora|grinder|lathe|exchanger|separator|evaporator|controller|suite)\b/iu;

const GENERIC_PROCESS_SOLUTIONS_NAME_RE =
  /^(?:intelligente?\s+)?(?:komplettl[öo]sungen|gesamtl[öo]sungen|systeml[öo]sungen|complete\s+solutions?|integrated\s+solutions?|turnkey\s+solutions?|soluciones?\s+integrales?|solutions?\s+compl[èe]tes?|soluzioni\s+complete)\s+(?:f[üu]r|for|pour|para|per)\s+[\p{L}\s,-]*(?:prozesse|processes|proc[ée]d[ée]s|procesos|processi|anwendungen|applications?)$/iu;

const DANGLING_TRUNCATED_CLAUSE_END_RE =
  /(?:\b(?:rend(?:ent|s|re)?|makes?|making|becomes?|becoming|mache?n?|werden|hace[n]?|rende(?:no|re)?)(?:\s+[\p{L}'’-]+){0,3}\s+(?:plus|moins|more|less|mehr|weniger|m[áa]s|menos|pi[ùu])|\s+(?:tr[èe]s|very|muy|molto|sehr|f[üu]r|pour|avec|without|ohne|sans))$/iu;

function extractCardTitleTokens(text: string): Set<string> {
  const out = new Set<string>();
  const clean = text.replace(INVISIBLE, '').trim();
  for (const code of extractModelCodes(clean)) out.add(code.toLowerCase());
  for (const m of clean.matchAll(/[\p{L}\d]{2,}/gu)) {
    const norm = stripDiacritics(m[0]!);
    if (SEGMENT_CARD_TITLE_STOPWORDS.has(norm)) continue;
    out.add(norm);
    if (norm.length >= 6 && norm.endsWith('s')) out.add(norm.slice(0, -1));
  }
  return out;
}

function tokenOrStemMatches(candTokens: ReadonlySet<string>, targetToken: string): boolean {
  if (candTokens.has(targetToken)) return true;
  if (targetToken.length >= 8) {
    const stem = targetToken.slice(0, 7);
    for (const tok of candTokens) {
      if (tok.startsWith(stem)) return true;
    }
  }
  return false;
}

function isLikelyCompetingProductHeadingLine(
  line: string,
  offeringCardTokens: ReadonlySet<string>,
  offeringModels: ReadonlySet<string>,
  hasPriorBodyLine: boolean,
): boolean {
  const trimmed = line.replace(INVISIBLE, '').trim();
  if (!trimmed || trimmed.length < 4 || trimmed.length > 95) return false;
  if (GENERIC_TECH_SUBHEADING_RE.test(trimmed)) return false;

  // Markdown heading introducing a different section/product.
  const mdHeading = /^#{1,6}\s+(.+)$/u.exec(trimmed);
  if (mdHeading) {
    const headText = mdHeading[1]!.trim();
    if (GENERIC_TECH_SUBHEADING_RE.test(headText)) return false;
    const hModels = extractModelCodes(headText);
    if (offeringModels.size > 0 && hModels.size > 0 && modelsSubset(offeringModels, hModels)) return false;
    const hTokens = extractCardTitleTokens(headText);
    for (const tok of hTokens) {
      if (!offeringCardTokens.has(tok)) return true;
    }
    return false;
  }

  // Sentence or colon-label lines are body/sublabels, not standalone product card headings.
  if (/[.。!！?？:：;；,，]$/u.test(trimmed)) return false;
  const words = trimmed.split(/\s+/u).filter(Boolean);
  if (words.length > 12) return false;

  const lineModels = extractModelCodes(trimmed);
  if (offeringModels.size > 0 && lineModels.size > 0 && modelsSubset(offeringModels, lineModels)) {
    return false;
  }
  const lineTokens = extractCardTitleTokens(trimmed);
  if (lineTokens.size === 0) return false;

  // A heading that contains all tokens of offering.name (e.g. "Maschinenvergleich FMU E") refers to the same product.
  if (offeringCardTokens.size > 0 && lineModels.size === 0 && [...offeringCardTokens].every((t) => lineTokens.has(t))) {
    return false;
  }
  // Lowercase CTA / link lines (e.g. "scopri il nostro museo") without model codes are not product headings.
  if (/^\p{Ll}/u.test(trimmed) && lineModels.size === 0) return false;

  // Skip pure measurement lines without a model code.
  if (extractQuantities(trimmed).length > 0 && lineModels.size === 0) return false;

  let sharedCount = 0;
  let novelCount = 0;
  for (const tok of lineTokens) {
    if (offeringCardTokens.has(tok)) sharedCount++;
    else novelCount++;
  }
  if (novelCount === 0) return false;

  // Competing model code on a short standalone heading line.
  if (lineModels.size > 0) return true;
  // Parallel product title sharing a category word (e.g. "Bravo industrial pump" vs "Alpha industrial pump").
  if (sharedCount >= 1) return true;
  // Standalone short heading after an earlier body/spec line belonging to the previous product.
  if (hasPriorBodyLine && words.length >= 2 && words.length <= 7) return true;
  return false;
}

function hasInterveningCompetingProductBoundary(
  offering: ExtractedWebsiteOffering,
  prev: WebsiteEvidenceSpan,
  cand: WebsiteEvidenceSpan,
  pageText: string,
): boolean {
  const pageLines = readCachedPageLines(pageText);
  const prevRange = pageLines.rangeOf(prev.startChar, prev.endChar);
  const candRange = pageLines.rangeOf(cand.startChar, cand.endChar);
  if (!prevRange || !candRange || candRange[0] <= prevRange[1] + 1) return false;

  const intervening = pageLines.lines.slice(prevRange[1] + 1, candRange[0]);
  const offeringModels = extractModelCodes(offering.name);
  const offeringCardTokens = extractCardTitleTokens(offering.name);
  const candModels = extractModelCodes(cand.rawQuote);
  const candCardTokens = extractCardTitleTokens(cand.rawQuote);

  let hasPriorBodyLine = false;
  let lastCompetingLine: string | null = null;
  let lastCompetingIdx = -1;
  let sawSectionResetAfterCompeting = false;
  for (let i = 0; i < intervening.length; i++) {
    const trimmed = intervening[i]!.text.replace(INVISIBLE, '').trim();
    if (!trimmed) continue;
    if (isLikelyCompetingProductHeadingLine(trimmed, offeringCardTokens, offeringModels, hasPriorBodyLine)) {
      lastCompetingLine = trimmed;
      lastCompetingIdx = i;
      sawSectionResetAfterCompeting = false;
    } else {
      if (lastCompetingLine && /[?？¿]$/u.test(trimmed)) {
        sawSectionResetAfterCompeting = true;
      }
      if (/[.。!！?？]$/u.test(trimmed) || extractQuantities(trimmed).length > 0 || trimmed.length > 60) {
        hasPriorBodyLine = true;
      }
    }
  }
  if (!lastCompetingLine) return false;

  // Reject if cand mentions a competing model code.
  if (candModels.size > 0 && offeringModels.size > 0 && !modelsSubset(candModels, offeringModels)) {
    return true;
  }

  // If offering has explicit model code(s), require cand to explicitly re-anchor on that model.
  if (offeringModels.size > 0) {
    return !(candModels.size > 0 && modelsSubset(offeringModels, candModels));
  }

  // Contiguous header-only tab strip (no body line before any intervening title) followed by pure prose
  // with zero quantities and zero model codes (e.g. grouped tab headers before tab descriptions):
  // allow when cand shares a content token/stem of offering.name and is not directly owned by a competing tab.
  if (
    !hasPriorBodyLine &&
    lastCompetingIdx < intervening.length - 1 &&
    extractQuantities(cand.rawQuote).length === 0 &&
    candModels.size === 0
  ) {
    const offeringContentTokens = [...offeringCardTokens].filter((t) => !OFFERING_SUBJECT_STOPWORDS.has(t));
    if (offeringContentTokens.some((tok) => tokenOrStemMatches(candCardTokens, tok))) {
      return false;
    }
  }

  // If a section/FAQ question reset occurred after the earlier competing heading,
  // allow when cand explicitly re-anchors on offering.name's distinguishing content tokens.
  if (sawSectionResetAfterCompeting) {
    const offeringContentTokens = [...offeringCardTokens].filter((t) => !OFFERING_SUBJECT_STOPWORDS.has(t));
    if (offeringContentTokens.some((tok) => tokenOrStemMatches(candCardTokens, tok))) {
      return false;
    }
    return true;
  }

  // Otherwise require cand to explicitly re-anchor on a distinguishing token of offering.name
  // that does not belong to the intervening competing product heading.
  const competingTokens = extractCardTitleTokens(lastCompetingLine);
  const offeringUnique: string[] = [];
  for (const tok of offeringCardTokens) {
    if (!competingTokens.has(tok) && !OFFERING_SUBJECT_STOPWORDS.has(tok)) {
      offeringUnique.push(tok);
    }
  }
  const competingUnique: string[] = [];
  for (const tok of competingTokens) {
    if (!offeringCardTokens.has(tok) && !OFFERING_SUBJECT_STOPWORDS.has(tok)) {
      competingUnique.push(tok);
    }
  }

  // Also allow if cand explicitly repeats a multi-word offering head (e.g. "macchine automatiche").
  const offeringWords = offering.name.replace(INVISIBLE, '').trim().split(/\s+/u);
  if (offeringWords.length >= 2) {
    const headTwo = stripDiacritics(`${offeringWords[0]} ${offeringWords[1]}`);
    if (headTwo.length >= 8 && stripDiacritics(cand.rawQuote).includes(headTwo)) {
      const mentionsCompeting = competingUnique.some((tok) => candCardTokens.has(tok));
      if (!mentionsCompeting) return false;
    }
  }

  if (offeringUnique.length === 0) return true;

  const reanchors = offeringUnique.some((tok) => tokenOrStemMatches(candCardTokens, tok));
  if (!reanchors) return true;
  const mentionsCompeting = competingUnique.some((tok) => candCardTokens.has(tok));
  if (mentionsCompeting) return true;
  return false;
}

function isDocPackageOnlyCertification(certEntry: string, groundedText: string): boolean {
  const cleanCert = certEntry.replace(INVISIBLE, '').trim();
  if (!cleanCert) return false;
  const clauses = groundedText
    .replace(INVISIBLE, '')
    .split(/[.!?\n;]+/u)
    .map((c) => c.trim())
    .filter(Boolean);
  const needle = cleanCert.toLowerCase();
  const matchedClauses = clauses.filter((clause) => clause.toLowerCase().includes(needle));
  if (matchedClauses.length === 0) return false;
  return matchedClauses.every(
    (clause) =>
      DOC_PACKAGE_CERT_CLAUSE_RE.test(clause) &&
      !/\b(?:mixer|machine|pump|unit|system|product|equipment|device)\s+(?:is|are)\s+(?:[\w-]+\s+){0,2}certified\b/iu.test(clause),
  );
}

function isBareValuelessSpecLabel(paramEntry: string, groundedLines: readonly string[]): boolean {
  const clean = paramEntry.replace(INVISIBLE, '').trim();
  if (!clean || clean.length > 60) return false;
  if (/\d/u.test(clean) || /[:=]\s*\S/u.test(clean)) return false;
  if (!/\b(?:max\.?|min\.?|maximum|minimum)\b/iu.test(clean)) return false;
  const lower = clean.toLowerCase();
  return groundedLines.some((line) => line.toLowerCase() === lower);
}

function sanitizeAttributeListValue(
  value: unknown,
  keepItem: (item: string) => boolean,
): { nextValue: unknown; changed: boolean } {
  if (Array.isArray(value)) {
    const kept = value.filter((item) => typeof item !== 'string' || keepItem(item));
    if (kept.length === value.length) return { nextValue: value, changed: false };
    return { nextValue: kept.length > 0 ? kept : undefined, changed: true };
  }
  if (typeof value === 'string' && value.trim()) {
    const parts = value.split(/\s*;\s*/u).map((s) => s.trim()).filter(Boolean);
    if (parts.length <= 1) {
      if (keepItem(value)) return { nextValue: value, changed: false };
      return { nextValue: undefined, changed: true };
    }
    const kept = parts.filter((part) => keepItem(part));
    if (kept.length === parts.length) return { nextValue: value, changed: false };
    return { nextValue: kept.length > 0 ? kept.join('; ') : undefined, changed: true };
  }
  return { nextValue: value, changed: false };
}

export function sanitizeWebsiteOfferingAttributes(
  offering: ExtractedWebsiteOffering,
  groundedText: string,
  options?: { strictSegmented?: boolean; isPrimaryPageProduct?: boolean; stripSpecAttributes?: boolean },
): { attributes: Record<string, unknown> | undefined; changed: boolean; contradicted: boolean } {
  const attrs = offering.attributes;
  if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) {
    return { attributes: attrs, changed: false, contradicted: false };
  }
  if (options?.stripSpecAttributes) {
    const preserved: Record<string, unknown> = {};
    let changed = false;
    for (const [key, val] of Object.entries(attrs)) {
      if (IGNORED_ATTRS.has(key)) {
        preserved[key] = val;
      } else {
        changed = true;
      }
    }
    return { attributes: changed ? preserved : attrs, changed, contradicted: false };
  }
  const cleanGrounded = groundedText.replace(INVISIBLE, '');
  const groundedAlternatives = cleanGrounded.replace(/(\d)\s+or\s+(?=\d)/giu, '$1 / ');
  const groundedLines = cleanGrounded.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
  const groundedQs = extractQuantities(groundedAlternatives);
  const groundedModels = extractModelCodes(cleanGrounded);
  const groundedLower = cleanGrounded.toLowerCase();
  const strict = Boolean(options?.strictSegmented && !options?.isPrimaryPageProduct);

  let changed = false;
  let contradicted = false;
  const next: Record<string, unknown> = { ...attrs };

  if ('certifications' in next && next.certifications != null) {
    const res = sanitizeAttributeListValue(next.certifications, (entry) => {
      if (isDocPackageOnlyCertification(entry, cleanGrounded)) return false;
      if (strict) {
        const cleanEntry = entry.replace(INVISIBLE, '').trim().toLowerCase();
        if (cleanEntry && !groundedLower.includes(cleanEntry)) return false;
      }
      return true;
    });
    if (res.changed) {
      changed = true;
      if (res.nextValue === undefined) delete next.certifications;
      else next.certifications = res.nextValue;
    }
  }

  if ('params' in next && next.params != null) {
    const res = sanitizeAttributeListValue(next.params, (entry) => {
      if (isBareValuelessSpecLabel(entry, groundedLines)) return false;
      if (isDownloadLinkOrSpecDisclaimer(entry)) return false;
      if (!strict) return true;
      const entryQs = extractQuantities(entry);
      if (entryQs.length > 0) {
        if (!isClaimGroundedInQuote({ statement: entry, quote: groundedAlternatives })) {
          const hasContradiction = entryQs.some((q) => {
            const sameDim = groundedQs.filter((g) => g.dimension === q.dimension);
            return sameDim.length > 0 && !sameDim.some((g) => quantitiesMatch(q, g));
          });
          if (hasContradiction) contradicted = true;
          return false;
        }
      }
      const entryModels = extractModelCodes(entry);
      if (entryModels.size > 0 && !modelsSubset(entryModels, groundedModels)) {
        return false;
      }
      STRICT_TECH_ACRONYM_RE.lastIndex = 0;
      let tokMatch: RegExpExecArray | null;
      while ((tokMatch = STRICT_TECH_ACRONYM_RE.exec(entry)) !== null) {
        if (!groundedLower.includes(tokMatch[0]!.toLowerCase())) {
          return false;
        }
      }
      return true;
    });
    if (res.changed) {
      changed = true;
      if (res.nextValue === undefined) delete next.params;
      else next.params = res.nextValue;
    }
  }

  return { attributes: changed ? next : attrs, changed, contradicted };
}

function buildSegmentedOwnGroundedText(
  offering: ExtractedWebsiteOffering,
  chain: readonly WebsiteEvidenceSpan[],
  pageText: string,
): string {
  const parts: string[] = chain.map((s) => s.rawQuote.replace(INVISIBLE, ''));
  const pageLines = readCachedPageLines(pageText);
  const nameModels = extractModelCodes(offering.name);
  const seenLines = new Set<number>();
  for (let k = 0; k < chain.length - 1; k++) {
    const r1 = pageLines.rangeOf(chain[k]!.startChar, chain[k]!.endChar);
    const r2 = pageLines.rangeOf(chain[k + 1]!.startChar, chain[k + 1]!.endChar);
    if (r1 && r2 && r1[1] === r2[0]) {
      const gapText = pageText.slice(chain[k]!.endChar, chain[k + 1]!.startChar).replace(INVISIBLE, '').trim();
      if (gapText && !/;\s*[A-Z]{2,5}\b/u.test(gapText)) {
        const gapModels = extractModelCodes(gapText);
        if (gapModels.size === 0 || (nameModels.size > 0 && modelsSubset(gapModels, nameModels))) {
          parts.push(gapText);
        }
      }
    }
  }
  for (const seg of chain) {
    const range = pageLines.rangeOf(seg.startChar, seg.endChar);
    if (!range) continue;
    for (let idx = range[0]; idx <= range[1]; idx++) {
      if (seenLines.has(idx)) continue;
      seenLines.add(idx);
      const lineText = pageLines.lines[idx]?.text.replace(INVISIBLE, '').trim() ?? '';
      if (!lineText) continue;
      const lineModels = extractModelCodes(lineText);
      if (lineModels.size > 0 && (nameModels.size === 0 || !modelsSubset(lineModels, nameModels))) continue;
      // Do not expand a multi-product list line (e.g. "Genius, ...; HS, ...; o la serie RM").
      if (/;\s*[A-Z]{2,5}\b/u.test(lineText)) continue;
      parts.push(lineText);
    }
  }
  return parts.join('\n');
}

function stripDiacritics(raw: string): string {
  return raw.normalize('NFD').replace(/\p{Diacritic}/gu, '').toLowerCase();
}

function extractSubjectAnchorTokens(text: string): Set<string> {
  const out = new Set<string>();
  const clean = text.replace(INVISIBLE, '').trim();
  for (const code of extractModelCodes(clean)) out.add(code.toLowerCase());
  // Preserve short uppercase series/model codes (e.g. HS, RM, FT, CPS, CPB, AGM, FTS)
  for (const m of clean.matchAll(/(?<![\p{L}\d])([A-Z]{2,5}\d{0,4})(?![\p{L}\d])/gu)) {
    const tok = m[1]!.toLowerCase();
    if (!OFFERING_SUBJECT_STOPWORDS.has(tok) && !/^(?:max|min|iso|din|eu|us|uk|it|es|de|fr|iot|cnc|plc)$/u.test(tok)) {
      out.add(tok);
    }
  }
  for (const m of clean.matchAll(/[\p{L}]{4,}/gu)) {
    const norm = stripDiacritics(m[0]!);
    if (OFFERING_SUBJECT_STOPWORDS.has(norm)) continue;
    out.add(norm);
    if (norm.length >= 6 && norm.endsWith('s')) out.add(norm.slice(0, -1));
  }
  return out;
}

export function isPrimaryPageProduct(offering: ExtractedWebsiteOffering, pageText: string, context?: WebsiteEvidenceSiteContext): boolean {
  const nameTokens = extractSubjectAnchorTokens(offering.name);
  if (nameTokens.size === 0) return false;
  const titleLines = pageText
    .split(/\r?\n/u)
    .map((l) => l.replace(INVISIBLE, '').trim())
    .filter(Boolean)
    .slice(0, 2)
    .join(' ')
    .slice(0, 240);
  const headTokens = extractSubjectAnchorTokens(titleLines);
  let headHits = 0;
  for (const tok of nameTokens) if (headTokens.has(tok)) headHits++;
  if (headHits >= nameTokens.size || (headHits >= 2 && headHits * 2 >= nameTokens.size)) return true;
  if (context?.sourceUrl) {
    try {
      const slug = decodeURIComponent(new URL(context.sourceUrl).pathname).replace(/[^a-zA-Z0-9\p{L}]+/gu, ' ');
      const slugTokens = extractSubjectAnchorTokens(slug);
      let slugHits = 0;
      for (const tok of nameTokens) if (slugTokens.has(tok)) slugHits++;
      if (slugHits >= nameTokens.size || (slugHits >= 2 && slugHits * 2 >= nameTokens.size)) return true;
    } catch { /* ignore invalid URL */ }
  }
  return false;
}

function segmentAllowedAtExtendedGap(
  offering: ExtractedWebsiteOffering,
  anchor: WebsiteEvidenceSpan,
  seg: WebsiteEvidenceSpan,
  pageText: string,
  context?: WebsiteEvidenceSiteContext,
): boolean {
  const segHit = locateOwnership(pageText, seg.startChar, seg.endChar);
  if (segHit?.groups.some((g) => g.ambiguous)) return false;
  const nameModels = extractModelCodes(offering.name);
  const segModels = extractModelCodes(seg.rawQuote);
  if (nameModels.size > 0 && segModels.size > 0 && !modelsSubset(nameModels, segModels) && !modelsSubset(segModels, nameModels)) {
    return false;
  }
  if (segHit && isOwnerMismatch(nameModels, segModels, segHit.scopes)) return false;
  // Option 1: explicit shared subject/model token between offering/anchor and segment
  const offeringTokens = extractSubjectAnchorTokens(`${offering.name} ${anchor.rawQuote.slice(0, 120)}`);
  const segTokens = extractSubjectAnchorTokens(seg.rawQuote);
  for (const tok of offeringTokens) {
    if (segTokens.has(tok)) return true;
  }
  // Option 2: page's primary product linking to an unscoped general spec block (zero owner models).
  if (segModels.size === 0 && isPrimaryPageProduct(offering, pageText, context)) {
    if (!segHit || segHit.scopes.every((s) => s.ownerModels.size === 0)) return true;
  }
  return false;
}

function matchReversedSpecTitleCard(
  offering: ExtractedWebsiteOffering,
  pageText: string,
  siteContext: WebsiteEvidenceSiteContext,
): WebsiteEvidenceSpan | null {
  const original = offering.evidence?.trim() ?? '';
  if (!original || hasInternalEllipsis(original)) return null;
  const index = getOwnershipIndex(pageText);
  const pageLines = readCachedPageLines(pageText);
  const target = projectCharacters(original);
  if (!target.visible) return null;
  for (const scope of index.scopes) {
    for (const [specIdx, titleIdx] of scope.specAboveTitlePairs) {
      const specLine = pageLines.lines[specIdx];
      const titleLine = pageLines.lines[titleIdx];
      if (!specLine || !titleLine) continue;
      const reversed = projectCharacters(`${titleLine.text} ${specLine.text}`);
      if (reversed.visible !== target.visible) continue;
      const startChar = specLine.start;
      const endChar = titleLine.end;
      const rawQuote = pageText.slice(startChar, endChar);
      const clean = getPageCache(pageText).clean;
      const start = clean === pageText ? startChar : pageText.slice(0, startChar).replace(INVISIBLE, '').length;
      const end = start + rawQuote.replace(INVISIBLE, '').length;
      if (isInPageNavigationSection(clean, start) || !spanLinesAreClean(clean, start, end)) continue;
      if (!allowedOfferingQuote(offering, rawQuote, siteContext)) continue;
      if (!isWebsiteOfferingOwned(offering, pageText, startChar, endChar, rawQuote)) continue;
      const startByte = Buffer.byteLength(pageText.slice(0, startChar));
      return { startChar, endChar, startByte, endByte: startByte + Buffer.byteLength(rawQuote), rawQuote };
    }
  }
  // Proven tagline-above-chevron-title card block (e.g. "Tagline\nProduct Name ❯" repeated >= 2 times,
  // with zero quantities and zero model codes in the tagline so specs/models can never cross cards).
  const isChevronTitle = (idx: number): boolean => {
    const l = pageLines.lines[idx];
    return Boolean(l && /[❯›»]$/u.test(l.text.trim()) && l.text.trim().length <= 140);
  };
  const isTagline = (idx: number): boolean => {
    const l = pageLines.lines[idx];
    if (!l) return false;
    const t = l.text.replace(INVISIBLE, '').trim();
    return Boolean(
      t.length >= 6 && t.length <= 120 && !/[❯›»]$/u.test(t) && !/[.。!?！？:：]$/u.test(t) &&
      t !== t.toUpperCase(),
    );
  };
  for (let i = 1; i < pageLines.lines.length; i++) {
    if (!isChevronTitle(i)) continue;
    const prevLine = pageLines.lines[i - 1]!;
    const titleLine = pageLines.lines[i]!;
    const reversed = projectCharacters(`${titleLine.text} ${prevLine.text}`);
    if (reversed.visible !== target.visible) continue;
    if (!isTagline(i - 1)) continue;
    if (extractQuantities(prevLine.text).length > 0 || extractModelCodes(prevLine.text).size > 0) continue;
    // Prove tagline-above-title polarity across the contiguous stride-2 chevron block.
    let blockFirst = i;
    while (blockFirst >= 2 && isChevronTitle(blockFirst - 2) && isTagline(blockFirst - 1)) {
      blockFirst -= 2;
    }
    let blockLast = i;
    while (blockLast + 2 < pageLines.lines.length && isChevronTitle(blockLast + 2) && isTagline(blockLast + 1)) {
      blockLast += 2;
    }
    const pairCount = (blockLast - blockFirst) / 2 + 1;
    if (pairCount < 2 || !isTagline(blockFirst - 1) || isTagline(blockLast + 1)) continue;
    const startChar = prevLine.start;
    const endChar = titleLine.end;
    const rawQuote = pageText.slice(startChar, endChar);
    const clean = getPageCache(pageText).clean;
    const start = clean === pageText ? startChar : pageText.slice(0, startChar).replace(INVISIBLE, '').length;
    const end = start + rawQuote.replace(INVISIBLE, '').length;
    if (isInPageNavigationSection(clean, start) || !spanLinesAreClean(clean, start, end)) continue;
    if (!allowedOfferingQuote(offering, rawQuote, siteContext)) continue;
    if (!isWebsiteOfferingOwned(offering, pageText, startChar, endChar, rawQuote)) continue;
    const startByte = Buffer.byteLength(pageText.slice(0, startChar));
    return { startChar, endChar, startByte, endByte: startByte + Buffer.byteLength(rawQuote), rawQuote };
  }
  return null;
}

function splitOfferingEvidenceSegments(original: string, pageText: string): { segments: string[]; explicitEllipsis: boolean } | null {
  if (original.length > MAX_SEGMENTED_EVIDENCE_CHARS) return null;
  if (hasInternalEllipsis(original)) {
    const parts = splitByEllipsis(original);
    if (parts.length < 2 || parts.length > 12) return null;
    // Reject truncated prepositional/conjunction cutoffs before an ellipsis (e.g. "Komplettlösungen für ...").
    for (let i = 0; i < parts.length - 1; i++) {
      if (DANGLING_ELLIPSIS_SEG_END_RE.test(parts[i]!)) return null;
    }
    return { segments: parts, explicitEllipsis: true };
  }
  if (!/[\r\n]/u.test(original)) return null;
  const rawLines = original.split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
  if (rawLines.length < 2 || rawLines.length > 16) return null;
  // Greedily merge consecutive lines into the longest verbatim-matching blocks (max 12 blocks).
  const blocks: string[] = [];
  let cursor = 0;
  while (cursor < rawLines.length) {
    let bestEnd = -1;
    for (let end = rawLines.length; end > cursor; end--) {
      const candidate = rawLines.slice(cursor, end).join('\n');
      if (matches(pageText, candidate).next().value) {
        bestEnd = end;
        break;
      }
    }
    if (bestEnd < 0) return null;
    blocks.push(rawLines.slice(cursor, bestEnd).join('\n'));
    cursor = bestEnd;
    if (blocks.length > 12) return null;
  }
  if (blocks.length < 2) return null;
  // Reject non-adjacent menu heading + bullet list splits (e.g. "HIGH PRECISION MACHINES\n-- Cutting Tools").
  if (blocks.some((b) => MENU_BULLET_LINE_RE.test(b) && b.length < 80 && !/[.。!！?？]$/u.test(b))) {
    return null;
  }
  // Require substantive descriptive prose, numeric specifications, or model series codes in multiline block splits.
  if (!blocks.some((b) => b.length >= 60 || extractQuantities(b).length > 0 || extractModelCodes(b).size > 0)) {
    return null;
  }
  return { segments: blocks, explicitEllipsis: false };
}

function evaluateSegmentedOfferingOwnership(
  offering: ExtractedWebsiteOffering,
  chain: readonly WebsiteEvidenceSpan[],
  pageText: string,
  siteContext: WebsiteEvidenceSiteContext,
): { ok: boolean; sanitizedAttributes?: Record<string, unknown> } {
  const ownGroundedText = buildSegmentedOwnGroundedText(offering, chain, pageText);
  const combinedQuote = chain.map((s) => s.rawQuote.replace(INVISIBLE, '')).join('\n');
  const [nameModels, quoteModels] = [
    extractModelCodes(offering.name),
    extractModelCodes(combinedQuote),
  ];
  const primaryFamily = nameModels.size === 0 && isPrimaryPageProduct(offering, pageText, siteContext);
  const segAssessments = chain.map((seg) =>
    classifyWebsiteOfferingBlockPurpose({
      offering,
      pageText,
      startChar: seg.startChar,
      endChar: seg.endChar,
      rawQuote: seg.rawQuote,
      sourceUrl: siteContext.sourceUrl,
    }),
  );
  if (
    segAssessments.some((a) => a.rejectAsNonProduct) &&
    !segAssessments.some((a) => a.purpose === 'news_with_product_link' || a.purpose === 'standalone_tech_table')
  ) {
    return { ok: false };
  }
  const stripSpecAttributes =
    segAssessments.every((a) => !a.allowSpecs) ||
    (segAssessments.some((a) => !a.allowSpecs) &&
      !segAssessments.some((a) => a.purpose === 'news_with_product_link' || a.purpose === 'standalone_tech_table'));
  const sanitized = sanitizeWebsiteOfferingAttributes(offering, ownGroundedText, {
    strictSegmented: true,
    isPrimaryPageProduct: primaryFamily,
    stripSpecAttributes,
  });
  if (sanitized.contradicted) return { ok: false };

  const effectiveAttributes = sanitized.attributes;
  const extraText = [offering.description ?? '', offeringAttrText(effectiveAttributes)].filter(Boolean).join(' ; ');
  const summary = [offering.name, extraText].filter(Boolean).join(' ; ');
  const allQs = extractQuantities(summary);
  const pageLines = readCachedPageLines(pageText);
  const allScopes = new Set<OwnershipScope>();

  for (const seg of chain) {
    const hit = locateOwnership(pageText, seg.startChar, seg.endChar);
    if (!hit) continue;
    if (conflictsWithImageLabel(pageText, hit, summary)) return { ok: false };
    if (hit.groups.some((g) => g.ambiguous)) return { ok: false };
    const segModels = extractModelCodes(seg.rawQuote.replace(INVISIBLE, ''));
    if (isOwnerMismatch(nameModels, segModels, hit.scopes)) return { ok: false };
    for (const sc of hit.scopes) allScopes.add(sc);
  }
  if (isOwnerMismatch(nameModels, quoteModels, [...allScopes])) return { ok: false };
  if (!allQs.length) {
    return { ok: true, ...(sanitized.changed ? { sanitizedAttributes: effectiveAttributes } : {}) };
  }
  const ownAlternatives = ownGroundedText.replace(/(\d)\s+or\s+(?=\d)/giu, '$1 / ');
  if (isClaimGroundedInQuote({ statement: summary, quote: ownAlternatives })) {
    return { ok: true, ...(sanitized.changed ? { sanitizedAttributes: effectiveAttributes } : {}) };
  }
  // When an offering explicitly names a model (e.g. FMX50) and one segment is a shared-accessory line
  // naming sibling models ("for models FMX25 & FMX50" with no numbers), verify all numbers against
  // the offering's strictly own-model segments so the shared accessory line does not create false ambiguity.
  if (nameModels.size > 0) {
    const strictlyOwnSegs = chain
      .map((s) => s.rawQuote.replace(INVISIBLE, ''))
      .filter((q) => {
        const m = extractModelCodes(q);
        return m.size === 0 || modelsSubset(m, nameModels);
      });
    if (strictlyOwnSegs.length > 0 && strictlyOwnSegs.length < chain.length) {
      const strictText = strictlyOwnSegs.join('\n').replace(/(\d)\s+or\s+(?=\d)/giu, '$1 / ');
      if (isClaimGroundedInQuote({ statement: summary, quote: strictText })) {
        return { ok: true, ...(sanitized.changed ? { sanitizedAttributes: effectiveAttributes } : {}) };
      }
    }
  }
  // Only a dedicated page's primary product family may inherit unscoped general specs from its own page scope;
  // individual sub-models (e.g. Genius on a multi-model series page) must never inherit series-wide numbers.
  if (!primaryFamily) return { ok: false };
  if ([...allScopes].some((s) => s.ambiguousStart < Infinity)) return { ok: false };
  const scopeQs = [...allScopes].flatMap((s) =>
    pageLines.lines.slice(s.start, s.end + 1).flatMap((l) => extractQuantities(l.text.replace(INVISIBLE, ''))),
  );
  const ok = allQs.every((q) => scopeQs.some((a) => quantitiesMatch(q, a)));
  return ok ? { ok: true, ...(sanitized.changed ? { sanitizedAttributes: effectiveAttributes } : {}) } : { ok: false };
}

function resolveSegmentedOfferingEvidence(
  offering: ExtractedWebsiteOffering,
  pageText: string,
  siteContext: WebsiteEvidenceSiteContext,
): WebsiteEvidenceSpan | null {
  const original = offering.evidence?.trim() ?? '';
  const split = splitOfferingEvidenceSegments(original, pageText);
  if (!split) return null;
  const { segments, explicitEllipsis } = split;
  const candidateLists: WebsiteEvidenceSpan[][] = [];
  for (const seg of segments) {
    const visibleLen = projectCharacters(seg).visible.length;
    const minLen = explicitEllipsis ? 10 : 15;
    if (
      visibleLen < minLen &&
      !(
        visibleLen >= 4 &&
        (extractQuantities(seg).length > 0 ||
          extractModelCodes(seg).size > 0 ||
          (explicitEllipsis && /^\d+\s+[\p{L}]{3,}$/u.test(seg)))
      )
    ) {
      return null;
    }
    const found: WebsiteEvidenceSpan[] = [];
    for (const span of matches(pageText, seg, Boolean(offering.name.trim()) && seg.includes(offering.name))) {
      if (!isMenuListOnlyOfferingQuote(span.rawQuote) && allowedOfferingQuote(offering, span.rawQuote, siteContext)) {
        found.push(span);
      }
      if (found.length >= 6) break;
    }
    if (found.length === 0) return null;
    candidateLists.push(found);
  }
  const maxTightGap = explicitEllipsis ? 1_200 : 1_100;
  const maxExtendedGap = 6_500;

  const findBestChain = (lists: WebsiteEvidenceSpan[][]) => {
    let bestChain: WebsiteEvidenceSpan[] | null = null;
    let bestSanitizedAttributes: Record<string, unknown> | undefined;
    let bestHasSanitized = false;
    let bestTotalGap = Infinity;
    let visitedNodes = 0;

    const search = (depth: number, current: WebsiteEvidenceSpan[], totalGap: number) => {
      if (visitedNodes > 2_000 || totalGap >= bestTotalGap) return;
      visitedNodes += 1;
      if (depth === lists.length) {
        if (!explicitEllipsis && current[current.length - 1]!.endChar - current[0]!.startChar > 8_500) return;
        const evalRes = evaluateSegmentedOfferingOwnership(offering, current, pageText, siteContext);
        if (evalRes.ok) {
          bestChain = [...current];
          bestHasSanitized = 'sanitizedAttributes' in evalRes;
          bestSanitizedAttributes = evalRes.sanitizedAttributes;
          bestTotalGap = totalGap;
        }
        return;
      }
      const prev = depth > 0 ? current[depth - 1]! : null;
      const anchor = depth > 0 ? current[0]! : null;
      for (const cand of lists[depth]!) {
        if (prev) {
          const gap = cand.startChar - prev.endChar;
          if (gap < 0 || gap > maxExtendedGap) continue;
          if (hasInterveningCompetingProductBoundary(offering, prev, cand, pageText)) continue;
          if (gap > maxTightGap && !segmentAllowedAtExtendedGap(offering, anchor!, cand, pageText, siteContext)) continue;
          current.push(cand);
          search(depth + 1, current, totalGap + gap);
          current.pop();
        } else {
          current.push(cand);
          search(depth + 1, current, 0);
          current.pop();
        }
      }
    };
    search(0, [], 0);
    return bestChain
      ? { chosen: bestChain as WebsiteEvidenceSpan[], bestHasSanitized, bestSanitizedAttributes }
      : null;
  };

  let foundChain = findBestChain(candidateLists);
  // Models quoting >= 3 verbatim lines from a dedicated product page sometimes put the overview sentence
  // before bullet highlights that appeared higher on the page; allow document-order matching ONLY for
  // multi-section primary-product quotes (never 2-line reversed cards) under the exact same guards.
  if (
    !foundChain &&
    !explicitEllipsis &&
    candidateLists.length >= 3 &&
    isPrimaryPageProduct(offering, pageText, siteContext)
  ) {
    const docOrdered = [...candidateLists].sort((a, b) => a[0]!.startChar - b[0]!.startChar);
    foundChain = findBestChain(docOrdered);
  }
  if (!foundChain) return null;
  const { chosen, bestHasSanitized, bestSanitizedAttributes } = foundChain;
  return {
    ...chosen[0]!,
    segments: chosen,
    combinedQuote: chosen.map((s) => s.rawQuote).join(' ... '),
    ...(bestHasSanitized ? { sanitizedAttributes: bestSanitizedAttributes } : {}),
  };
}

function isMenuListOnlyOfferingQuote(quote: string): boolean {
  const lines = quote.replace(INVISIBLE, '').split(/\r?\n/u).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0 || lines.length > 2) return false;
  const hasBullet = lines.some((l) => MENU_BULLET_LINE_RE.test(l));
  if (!hasBullet) return false;
  return lines.every((l) => l.length <= 70 && !/[.。!！?？]$/u.test(l) && extractQuantities(l).length === 0 && extractModelCodes(l).size === 0);
}

function isInternalProjectInitiativeQuote(offering: ExtractedWebsiteOffering, quote: string): boolean {
  if (!INTERNAL_PROJECT_INITIATIVE_RE.test(quote)) return false;
  return !CONCRETE_OFFERING_NOUN_IN_NAME_RE.test(offering.name);
}

function allowedOfferingQuote(
  offering: ExtractedWebsiteOffering,
  quote: string,
  context?: WebsiteEvidenceSiteContext,
): boolean {
  const cleanQuote = quote.replace(INVISIBLE, '').trim();
  if (!cleanQuote) return true;
  if (isWebsiteOfferingNoise(offering.name, cleanQuote.replace(/\s+/gu, ' '))) return false;
  if (isIndustryQuestionTitleOnly(cleanQuote)) return false;
  if (isInternalProjectInitiativeQuote(offering, cleanQuote)) return false;
  if (GENERIC_PROCESS_SOLUTIONS_NAME_RE.test(offering.name.replace(INVISIBLE, '').trim())) return false;
  if (isThirdPartySubjectAttribution(offering.name, cleanQuote, context, { kind: 'offering' })) return false;
  return true;
}

export function hasReviewableWebsiteOfferingEvidence(
  offering: ExtractedWebsiteOffering,
  context?: WebsiteEvidenceSiteContext,
): boolean {
  if (!offering.name?.trim()) return false;
  if (GENERIC_PROCESS_SOLUTIONS_NAME_RE.test(offering.name.replace(INVISIBLE, '').trim())) return false;
  const quote = offering.evidence?.replace(INVISIBLE, '').trim() ?? '';
  if (!quote) return !isWebsiteOfferingNoise(offering.name, offering.evidence);
  if (hasInternalEllipsis(quote)) {
    if (quote.length > MAX_SEGMENTED_EVIDENCE_CHARS) return false;
    const parts = splitByEllipsis(quote);
    if (parts.length < 2) return false;
    for (let i = 0; i < parts.length - 1; i++) {
      if (DANGLING_ELLIPSIS_SEG_END_RE.test(parts[i]!)) return false;
    }
    return parts.every((seg) => allowedOfferingQuote(offering, seg, context));
  }
  return allowedOfferingQuote(offering, quote, context);
}

export function applySanitizedWebsiteOfferingSpan<T extends ExtractedWebsiteOffering>(
  offering: T,
  span: WebsiteEvidenceSpan,
): T {
  const evidence = span.combinedQuote ?? span.rawQuote;
  if (span.sanitizedAttributes === undefined) {
    return { ...offering, evidence };
  }
  if (Object.keys(span.sanitizedAttributes).length === 0) {
    const rest = { ...offering, evidence } as T & { attributes?: Record<string, unknown> };
    delete rest.attributes;
    return rest;
  }
  return { ...offering, attributes: span.sanitizedAttributes, evidence };
}

export function resolveWebsiteOfferingEvidence(
  offering: ExtractedWebsiteOffering,
  pageText: string,
  context?: WebsiteEvidenceSiteContext,
): WebsiteEvidenceSpan | null {
  const original = offering.evidence?.trim();
  if (!original) return null;
  const siteContext: WebsiteEvidenceSiteContext = { ...context, pageText };
  for (const span of matches(pageText, original, Boolean(offering.name.trim()) && original.includes(offering.name))) {
    if (allowedOfferingQuote(offering, span.rawQuote, siteContext) &&
        isWebsiteOfferingOwned(offering, pageText, span.startChar, span.endChar, span.rawQuote)) {
      const block = classifyWebsiteOfferingBlockPurpose({
        offering,
        pageText,
        startChar: span.startChar,
        endChar: span.endChar,
        rawQuote: span.rawQuote,
        sourceUrl: siteContext.sourceUrl,
      });
      if (block.rejectAsNonProduct) continue;
      const sanitized = sanitizeWebsiteOfferingAttributes(offering, span.rawQuote, {
        stripSpecAttributes: !block.allowSpecs,
      });
      return sanitized.changed ? { ...span, sanitizedAttributes: sanitized.attributes } : span;
    }
  }
  const reversed = matchReversedSpecTitleCard(offering, pageText, siteContext);
  if (reversed) {
    const block = classifyWebsiteOfferingBlockPurpose({
      offering,
      pageText,
      startChar: reversed.startChar,
      endChar: reversed.endChar,
      rawQuote: reversed.rawQuote,
      sourceUrl: siteContext.sourceUrl,
    });
    if (!block.rejectAsNonProduct) {
      const sanitized = sanitizeWebsiteOfferingAttributes(offering, reversed.rawQuote, {
        stripSpecAttributes: !block.allowSpecs,
      });
      return sanitized.changed ? { ...reversed, sanitizedAttributes: sanitized.attributes } : reversed;
    }
  }
  return resolveSegmentedOfferingEvidence(offering, pageText, siteContext);
}

const MARKET_DATE_RANGE_RE = /\b\d{1,2}\.\s*[-–—]\s*\d{1,2}\.\s*(?:jan|feb|mär|mar|apr|mai|may|jun|jul|aug|sep|okt|oct|nov|dez|dec)/iu;

function isAllowedFlattenedClaimMultiline(claim: ExtractedWebsiteClaim, rawQuote: string): boolean {
  const lines = rawQuote
    .split(/\r?\n/u)
    .map((line) => line.replace(INVISIBLE, '').trim())
    .filter(Boolean);
  if (lines.length <= 1) return true;
  if (claim.type === 'market') {
    if (MARKET_DATE_RANGE_RE.test(rawQuote)) return false;
    // Reject bare flattened lists of short country/region tokens (e.g. "UK\nUS").
    if (lines.every((l) => l.length <= 24 && !/[.。!！?？:：]$/u.test(l))) return false;
    return lines.some((l) => /[.。!！?？]$/u.test(l)) && !isMarketEvidenceOnlyEventOrControl(rawQuote);
  }
  // 1. Existing continuation rule + complete sentence breaks between adjacent paragraph lines.
  const allNaturalContinuations = lines.every((line, i) => {
    if (i === 0) return true;
    const prev = lines[i - 1]!;
    return (
      /[.。!！?？:：,，;；]$/u.test(prev) ||
      CJK.test(line[0] ?? '') ||
      /^\p{Ll}/u.test(line)
    );
  });
  if (allNaturalContinuations) return true;
  // 2. Colon-introduced list (e.g. "... en ámbitos como:\nItem 1\nItem 2").
  if (/[:：]$/u.test(lines[0]!) && lines.length <= 10) return true;
  // 3. Explicit bullet list (every line carries a list marker).
  if (lines.every((l) => /^(?:--|[-*+•·])\s+\S/u.test(l))) return true;
  // 4. Two-line card: heading/label + value/spec/description/teaser.
  if (lines.length === 2) {
    const [head, body] = [lines[0]!, lines[1]!];
    if (/[❯›»>–—]$/u.test(head)) return true;
    if (/^[("“\d]/u.test(body)) return true;
    if (/,/u.test(body) && head.length <= 65 && !/[.。!！?？]$/u.test(head) && head === head.toUpperCase()) return true;
    if (head.length <= 180 && !/[.。!！?？]$/u.test(head) && /[.。!！?？…]$|\.\.\.$/u.test(body) && body.split(/\s+/u).length >= 5) {
      return true;
    }
    if (head.length <= 65 && !/[.。!！?？]$/u.test(head)) {
      if (/[.。!！?？]$/u.test(body)) return true;
      if (body.split(/\s+/u).length >= 5) return true;
      if (extractModelCodes(body).size > 0) return true;
    }
  }
  // 5. Short multi-line card (3-4 lines) with a brief title and at least one full sentence.
  if (lines.length <= 4 && lines[0]!.length <= 50 && lines.some((l) => /[.。!！?？]$/u.test(l))) {
    return true;
  }
  return false;
}

export function resolveWebsiteClaimEvidence(
  claim: ExtractedWebsiteClaim,
  pageText: string,
  context?: WebsiteEvidenceSiteContext,
) {
  const statement = claim.statement.trim();
  const evidence = claim.evidence?.trim();
  if (!evidence) return null;
  const siteContext: WebsiteEvidenceSiteContext = { ...context, pageText };
  for (const span of matches(pageText, evidence)) {
    if (span.rawQuote !== evidence && /[\r\n]/u.test(span.rawQuote)) {
      if (!isAllowedFlattenedClaimMultiline(claim, span.rawQuote)) continue;
    }
    const quote = evidence.replace(INVISIBLE, '');
    if (allowedClaim(claim, quote, siteContext) && isClaimGroundedInQuote({
      statement, quote, contextText: pageText, quoteStartChar: span.startChar, quoteEndChar: span.endChar,
    }) && (claim.type !== 'param' || isWebsiteParamOwned(statement, quote, pageText, span.startChar, span.endChar))) return span;
  }
  return null;
}

function isTruncatedIncompleteClauseQuote(quote: string): boolean {
  const clean = quote.replace(INVISIBLE, '').trim();
  if (!clean || /[.。!！?？:：;；]$/u.test(clean)) return false;
  if (clean.split(/\s+/u).length < 6) return false;
  return DANGLING_TRUNCATED_CLAUSE_END_RE.test(clean);
}

function allowedClaim(claim: ExtractedWebsiteClaim, quote: string, context?: WebsiteEvidenceSiteContext) {
  const statement = claim.statement.trim();
  if (
    !quote ||
    !statement ||
    COPYRIGHT_OPENING.test(quote) ||
    COPYRIGHT_CLOSING.test(quote) ||
    YEAR_HOLDING_LABEL.test(quote) ||
    NAVIGATION_LABEL.test(quote) ||
    STANDALONE_MARKDOWN_LINK.test(quote) ||
    isTruncatedIncompleteClauseQuote(quote) ||
    quote.split('\n').some((line) => isQuoteLineDisallowed(line))
  ) {
    return false;
  }
  if (isWebsiteFactLabel(claim.type, quote)) return false;
  if (claim.type === 'market' && isMarketEvidenceOnlyEventOrControl(quote)) return false;
  if (claim.type === 'value_prop' && SLOGAN_DESCRIPTION.test(statement)) return false;
  if (claim.type === 'capability' && SITE_FEEDBACK_DESCRIPTION.test(statement)) return false;
  if (claim.type === 'capability' && isDatedTopic(quote, context?.pageText)) return false;
  if (claim.type !== 'case' && claim.type !== 'forbidden_expression_candidate' && isIndustryQuestionTitleOnly(quote)) return false;
  if (isOriginOnlyClaimUnsupported(claim, quote)) return false;
  if (isThirdPartySubjectAttribution(statement, quote, context, { kind: 'claim', claimType: claim.type })) return false;

  return true;
}

export function hasReviewableWebsiteEvidence(
  claim: ExtractedWebsiteClaim,
  pageText?: string,
  context?: WebsiteEvidenceSiteContext,
): claim is ExtractedWebsiteClaim & { evidence: string } {
  if (pageText !== undefined) return resolveWebsiteClaimEvidence(claim, pageText, context) !== null;
  // Earlier completed extraction activities replay without the original page.
  const quote = claim.evidence?.replace(INVISIBLE, '').trim() ?? '';
  const statement = claim.statement.trim();
  return allowedClaim(claim, quote, context) && isClaimGroundedInQuote({ statement, quote }) &&
    (claim.type !== 'param' || isWebsiteParamOwned(statement, quote, quote, 0, quote.length));
}
