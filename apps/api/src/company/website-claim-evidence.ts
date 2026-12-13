import { isMarketEvidenceOnlyEventOrControl } from './understanding-markets';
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

export type { WebsiteEvidenceSiteContext };

export interface ExtractedWebsiteClaim { type: string; statement: string; evidence?: string; confidence: number; }
export interface ExtractedWebsiteOffering { name: string; description?: string; attributes?: Record<string, unknown>; evidence?: string; }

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

function projectCharacters(text: string) {
  const positions: number[] = [];
  let visible = '';
  for (let i = 0; i < text.length; i++) {
    const char = text[i];
    if (/[\s\u00ad\u200b\u2060\ufeff]/u.test(char)) continue;
    positions.push(i);
    visible += char;
  }
  return { visible, positions };
}

type SpecGroup = { start: number; end: number; models: Set<string>; byKey: Map<string, NormalizedQuantity[]>; ambiguous: boolean };
type OwnershipScope = { start: number; end: number; ownerModels: ReadonlySet<string>; groups: SpecGroup[]; ambiguousStart: number; agreed: NormalizedQuantity[] };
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

// Locate a continuous run of characters. Whitespace changes must not join distinct words or digits.
function* matches(text: string, evidence: string, catalogue = false) {
  const quote = evidence.trim();
  if (!quote || /(?:\.{3}|\s…)\s*\S/u.test(quote)) return;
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
      if (qs.length) return [['R:' + normLabel(clean.replace(/\d+(?:[.,]\d+)?/gu, '#')), qs]];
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
    scopeOfLine.fill(scopes.length, start, end + 1);
    scopes.push({ start, end, ownerModels, groups, ambiguousStart, agreed });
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

function isWebsiteParamOwned(statement: string, quote: string, pageText: string, startChar: number, endChar: number): boolean {
  if (readCachedPageLines(pageText).tableSpan(startChar, endChar)) return true;
  const hit = locateOwnership(pageText, startChar, endChar);
  if (!hit) return true;
  if (conflictsWithImageLabel(pageText, hit, statement)) return false;
  const [stmtModels, quoteModels] = [extractModelCodes(statement), extractModelCodes(quote)];
  const detached = !hit.groups.length && !quoteModels.size && hit.scopes.some(s =>
    s.ambiguousStart < Infinity && parseSpecLine(quote).some(([key]) => s.groups.some(g => g.ambiguous && g.byKey.has(key))));
  if (detached || hit.groups.some((g) => g.ambiguous)) {
    return isAgreed(hit.scopes, stmtModels, extractQuantities(statement));
  }
  return !isOwnerMismatch(stmtModels, quoteModels, hit.scopes);
}

function isWebsiteOfferingOwned(offering: ExtractedWebsiteOffering, pageText: string, startChar: number, endChar: number, rawQuote: string): boolean {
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
    // An excerpt may omit another attribute of the same explicitly identified model.
    if (nameModels.size !== 1 || quoteModels.size !== 1 || !modelsSubset(nameModels, quoteModels) ||
        !modelsSubset(allModels, quoteModels) || hit.scopes.length !== 1) return false;
    const stated = new Set(quoteQs.map(q => q.dimension));
    if (allQs.some(q => stated.has(q.dimension) && !quoteQs.some(a => quantitiesMatch(q, a)))) return false;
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

function allowedOfferingQuote(
  offering: ExtractedWebsiteOffering,
  quote: string,
  context?: WebsiteEvidenceSiteContext,
): boolean {
  const cleanQuote = quote.replace(INVISIBLE, '').trim();
  if (!cleanQuote) return true;
  if (isWebsiteOfferingNoise(offering.name, cleanQuote.replace(/\s+/gu, ' '))) return false;
  if (isIndustryQuestionTitleOnly(cleanQuote)) return false;
  if (isThirdPartySubjectAttribution(offering.name, cleanQuote, context, { kind: 'offering' })) return false;
  return true;
}

export function hasReviewableWebsiteOfferingEvidence(
  offering: ExtractedWebsiteOffering,
  context?: WebsiteEvidenceSiteContext,
): boolean {
  if (!offering.name?.trim()) return false;
  const quote = offering.evidence?.replace(INVISIBLE, '').trim() ?? '';
  if (!quote) return !isWebsiteOfferingNoise(offering.name, offering.evidence);
  return allowedOfferingQuote(offering, quote, context);
}

export function resolveWebsiteOfferingEvidence(
  offering: ExtractedWebsiteOffering,
  pageText: string,
  context?: WebsiteEvidenceSiteContext,
) {
  const original = offering.evidence?.trim();
  if (!original) return null;
  const siteContext: WebsiteEvidenceSiteContext = { ...context, pageText };
  for (const span of matches(pageText, original, Boolean(offering.name.trim()) && original.includes(offering.name))) {
    if (allowedOfferingQuote(offering, span.rawQuote, siteContext) &&
        isWebsiteOfferingOwned(offering, pageText, span.startChar, span.endChar, span.rawQuote)) return span;
  }
  return null;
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
      // Flattened lists of events or neighbouring cards cannot prove a single claim.
      if (claim.type === 'market' || span.rawQuote.split(/\r?\n/u).some((line, i, lines) =>
        i && !/[:：,，;；]$/u.test(lines[i - 1].replace(INVISIBLE, '').trim()) && !CJK.test(line.trim()[0] ?? '') &&
        !/^\s*\p{Ll}/u.test(line))) continue;
    }
    const quote = evidence.replace(INVISIBLE, '');
    if (allowedClaim(claim, quote, siteContext) && isClaimGroundedInQuote({
      statement, quote, contextText: pageText, quoteStartChar: span.startChar, quoteEndChar: span.endChar,
    }) && (claim.type !== 'param' || isWebsiteParamOwned(statement, quote, pageText, span.startChar, span.endChar))) return span;
  }
  return null;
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
    quote.split('\n').some((line) => isQuoteLineDisallowed(line))
  ) {
    return false;
  }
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
