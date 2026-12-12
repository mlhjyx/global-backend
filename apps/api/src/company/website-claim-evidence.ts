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

/** Website facts need relevant evidence even when the model is confident in its label. */
export function hasReviewableWebsiteEvidence(
  claim: ExtractedWebsiteClaim,
  pageText?: string,
): claim is ExtractedWebsiteClaim & { evidence: string } {
  const quote = claim.evidence?.trim();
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
  if (claim.type === 'value_prop' && SLOGAN_DESCRIPTION.test(statement)) return false;
  if (claim.type === 'capability' && SITE_FEEDBACK_DESCRIPTION.test(statement)) return false;

  // Earlier completed extraction activities replay without their page text at the write step.
  if (pageText === undefined) {
    return isClaimGroundedInQuote({ statement, quote });
  }

  let index = pageText.indexOf(quote);
  while (index >= 0) {
    const end = index + quote.length;
    if (
      hasValidQuoteBoundaries(pageText, index, end) &&
      !isInPageNavigationSection(pageText, index) &&
      spanLinesAreClean(pageText, index, end) &&
      isClaimGroundedInQuote({
        statement,
        quote,
        contextText: pageText,
        quoteStartChar: index,
        quoteEndChar: end,
      })
    ) {
      return true;
    }
    index = pageText.indexOf(quote, index + 1);
  }
  return false;
}
