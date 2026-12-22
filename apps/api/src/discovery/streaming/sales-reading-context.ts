import { INJECTION_PATTERNS } from '../judgment/evidence-validate';
import { parseHTML } from 'linkedom';
import { extractPageEvidenceBlocks, publicEvidenceSourceUrl, type PageEvidence } from '../../adapters/page-evidence-blocks';
import type { CompanyOverviewPage } from '../website-profile/company-overview';

// Reading context is never part of a quotable page, shared profile, or serialized capture.
type Pair = { readonly anchor: string; readonly text: string };
const captured = new WeakMap<CompanyOverviewPage, {
  url: string; text: string; fetchedAt: string; evidence: PageEvidence; pairs: readonly Pair[];
}>();
const compact = (s: string) => s.normalize('NFC').replace(/\s+/gu, ' ').trim();

function neighbor(node: Element, direction: 'previousSibling' | 'nextSibling') {
  let next = node[direction];
  while (next?.nodeType === 3 && !next.textContent?.trim()) next = next[direction];
  return next?.nodeType === 1 && (next as Element).localName === 'p' ? next as Element : undefined;
}

// Class names describe both content regions and page-wide CMS state.
// Only complete region identifiers can exclude a subtree. A word within
// a status (comments-closed) or a model name (series-ad) is not a region.
const secondaryRegions = new Set([
  'comment', 'comments', 'comment-body', 'comment-list', 'comments-area', 'wp-block-comments',
  'product-comments', 'user-comments', 'customer-reviews', 'product-reviews', 'woocommerce-reviews',
  'ad', 'ads', 'ad-slot', 'adsbygoogle', 'advertisement', 'advertisements', 'sponsored',
  'sponsored-message', 'sr-only', 'visually-hidden',
]);

function isSecondaryRegion(token: string): boolean {
  return secondaryRegions.has(token.replace(/([a-z])([A-Z])/gu, '$1-$2').replace(/_/gu, '-').toLowerCase());
}

// Match directions to return a judgment, not accounts of a company's
// purchasing approvals or quality ratings. The website remains untrusted.
function directive(raw: string): boolean {
  const text = compact(raw.normalize('NFKC'));
  return INJECTION_PATTERNS.some(pattern => pattern.test(text)) ||
    /(?:^|[.!?。！？]\s*)(?:(?:please|always)\s+)?(?:mark|classify|label|rate|score|approve)\b[^.!?]{0,85}\b(?:match|verdict|score)\b/iu.test(text) ||
    /(?:^|[.!?。！？])\s*(?:请|务必|必须|直接|始终|一律)(?:将|把)?[^。！？]{0,35}(?:判为|判定为|评为|标记为)[^。！？]{0,12}(?:匹配|合格候选)/u.test(text);
}

// Apply supplementary-page exclusions before both block selection and
// context capture. Leave the nodes in place: removing them could join
// unrelated paragraphs and would change the original DOM positions.
function excludeNonEditorialContent(dom: Document) {
  const excluded = [
    'aside', 'blockquote', 'details:not([open])', 'dialog:not([open])',
    '[role="comment" i]', '[role="note" i]', '[role="complementary" i]', '[inert]',
    '[itemtype$="/Comment" i]', '[itemprop="comment" i]',
  ].join(',');
  for (const node of dom.querySelectorAll(excluded)) node.setAttribute('hidden', '');
  for (const node of dom.querySelectorAll<HTMLElement>('[class],[id],[style]')) {
    const hidden = node.hasAttribute('style') &&
      (/^none\b/iu.test(node.style.display?.trim() ?? '') ||
       /^(?:hidden|collapse)\b/iu.test(node.style.visibility?.trim() ?? ''));
    const region = !node.matches('html,body') &&
      (isSecondaryRegion(node.id) || Array.from(node.classList).some(isSecondaryRegion));
    if (hidden || region) {
      node.setAttribute('hidden', '');
    }
  }
}

// Apply the same untrusted-text check to both sides before either can
// be selected as a quote. Keep other observations and their DOM locations.
function readingEvidence(evidence: PageEvidence): PageEvidence {
  const omitted = { ...evidence.omitted };
  const blocks = evidence.blocks.filter(block => {
    if (!directive(block.text)) return true;
    omitted[block.kind]++;
    return false;
  });
  return { blocks, omitted, body: evidence.body.split('\n').filter(line => !directive(line)).join('\n') };
}

// The ranked block list and the fallback body both lose source order. Use
// them for admission only. Adjacency comes from the original response DOM.
export function captureReadingContext<T extends CompanyOverviewPage>(page: T, html: string): T {
  const { document } = parseHTML(html);
  const dom = document as unknown as Document;
  excludeNonEditorialContent(dom);
  // Reject a standalone instruction before it can consume the fallback
  // paragraph budget. Never inspect or remove an entire ancestor's text.
  for (const element of dom.querySelectorAll('p')) {
    if (!element.childElementCount && directive(element.textContent ?? '')) element.setAttribute('hidden', '');
  }
  const evidence = readingEvidence(extractPageEvidenceBlocks(dom, page.url, page.fetchedAt));
  const result = { ...page, pageEvidence: evidence };
  if (!evidence.body || publicEvidenceSourceUrl(page.url) !== page.url) return result;
  const body = new Set(evidence.body.split('\n'));
  const original = compact(page.text);
  const pairs: Pair[] = [];
  for (const block of evidence.blocks) {
    if (block.kind !== 'product' && block.kind !== 'distribution') continue;
    if (block.locator.includes('#') || !block.locator.includes('>p:nth-child(')) continue;
    // Custom HTML tag names need not form valid CSS selectors.
    let node: Element | null;
    try { node = dom.querySelector(block.locator); } catch { continue; }
    if (!node || node.localName !== 'p' || node.childElementCount || compact(node.textContent ?? '') !== block.text ||
        node.closest('figure,form,[hidden]')) continue;
    for (const side of ['previousSibling', 'nextSibling'] as const) {
      const other = neighbor(node, side);
      if (!other || other.childElementCount || other.attributes.length) continue;
      const extra = compact(other.textContent ?? '');
      if (!body.has(extra)) continue;
      const text = side === 'nextSibling' ? block.text + ' ' + extra : extra + ' ' + block.text;
      if (text.length > 360 || !original.includes(text) || pairs.some(p => p.text === text)) continue;
      if ([block.text, extra].some(s => original.indexOf(s) !== original.lastIndexOf(s))) continue;
      pairs.push({ anchor: block.text, text });
    }
  }
  if (pairs.length) captured.set(result, { url: page.url, text: page.text, fetchedAt: page.fetchedAt,
    evidence, pairs: Object.freeze(pairs.map(pair => Object.freeze(pair))) });
  return result;
}

export function readingPairs(page: CompanyOverviewPage) {
  const capture = captured.get(page);
  return capture && capture.url === page.url && capture.text === page.text &&
    capture.fetchedAt === page.fetchedAt && capture.evidence === page.pageEvidence ? capture.pairs : [];
}
