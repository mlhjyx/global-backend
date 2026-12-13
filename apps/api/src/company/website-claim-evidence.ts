import { isMarketEvidenceOnlyEventOrControl } from './understanding-markets';
import { isWebsiteOfferingNoise } from '../discovery/offering-noise-filter';
import { hasValidQuoteBoundaries, isClaimGroundedInQuote } from './claim-evidence-grounding';

export interface ExtractedWebsiteClaim {
  type: string;
  statement: string;
  evidence?: string;
  confidence: number;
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

// Locate a continuous run of characters. Whitespace changes must not join distinct words or digits.
function* matches(text: string, evidence: string, catalogue = false) {
  const quote = evidence.trim();
  if (!quote || /(?:\.{3}|\s…)\s*\S/u.test(quote)) return;
  const clean = text.replace(INVISIBLE, '');
  const page = projectCharacters(text);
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

export function resolveWebsiteOfferingEvidence(offering: { name: string; evidence?: string }, pageText: string) {
  const original = offering.evidence?.trim();
  if (!original) return null;
  for (const span of matches(pageText, original, Boolean(offering.name.trim()) && original.includes(offering.name))) {
    if (!isWebsiteOfferingNoise(offering.name, span.rawQuote.replace(INVISIBLE, '').replace(/\s+/gu, ' '))) return span;
  }
  return null;
}

export function resolveWebsiteClaimEvidence(claim: ExtractedWebsiteClaim, pageText: string) {
  const statement = claim.statement.trim();
  const evidence = claim.evidence?.trim();
  if (!evidence) return null;
  for (const span of matches(pageText, evidence)) {
    if (span.rawQuote !== evidence && /[\r\n]/u.test(span.rawQuote)) {
      // Flattened lists of events or neighbouring cards cannot prove a single claim.
      if (claim.type === 'market' || span.rawQuote.split(/\r?\n/u).some((line, i, lines) =>
        i && !/[:：,，;；]$/u.test(lines[i - 1].replace(INVISIBLE, '').trim()) && !CJK.test(line.trim()[0] ?? '') &&
        !/^\s*\p{Ll}/u.test(line))) continue;
    }
    const quote = evidence.replace(INVISIBLE, '');
    if (allowedClaim(claim, quote) && isClaimGroundedInQuote({
      statement, quote, contextText: pageText, quoteStartChar: span.startChar, quoteEndChar: span.endChar,
    })) return span;
  }
  return null;
}

function allowedClaim(claim: ExtractedWebsiteClaim, quote: string) {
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

  return true;
}

export function hasReviewableWebsiteEvidence(
  claim: ExtractedWebsiteClaim,
  pageText?: string,
): claim is ExtractedWebsiteClaim & { evidence: string } {
  if (pageText !== undefined) return resolveWebsiteClaimEvidence(claim, pageText) !== null;
  // Earlier completed extraction activities replay without the original page.
  const quote = claim.evidence?.replace(INVISIBLE, '').trim() ?? '';
  return allowedClaim(claim, quote) && isClaimGroundedInQuote({ statement: claim.statement.trim(), quote });
}
