/**
 * Deterministic same-site link extraction + key-subpage selection (PRD 5.2 系统动作:
 * 官网多页理解). Pure functions — deliberately NOT an AI task: which pages to crawl
 * is a bounded, auditable decision the deterministic system owns (AI 分层原则).
 */

/** Path keywords that mark high-value pages for company understanding, by priority. */
const PRODUCT_PATH = /(?:^|[/_-])(?:product(?:s|list|info|detail)?|produkte?|produkts?|catalog(?:ue|o)?s?|solutions?|soluciones|lösungen|产品(?:中心|展示|系列)?|解决方案)(?=$|[/._-]|\d)/iu;
const ABOUT_PATH = /\/(?:about(?:[-_]us)?|company[-_]profile|corporate[-_]introduction|who[-_]we[-_]are|unternehmen)(?=$|[/.])/iu;

export function isExcludedUnderstandingPage(url: string): boolean {
  const path = pagePath(url);
  return path === null || EXCLUDE_PATTERN.test(path);
}

/** Match only page paths that can describe the seller's own offerings. */
export function isOfferingSubpage(url: string): boolean {
  const path = pagePath(url);
  return path !== null && !EXCLUDE_PATTERN.test(path) && PRODUCT_PATH.test(path);
}

export function isOfferingPage(url: string, homepage: string): boolean {
  try {
    const page = new URL(url);
    const home = new URL(homepage);
    if (page.hostname.replace(/^www\./u, '') !== home.hostname.replace(/^www\./u, '')) return false;
    return page.pathname.replace(/\/$/u, '') === home.pathname.replace(/\/$/u, '') ||
      isOfferingSubpage(url);
  } catch {
    return false;
  }
}

function pagePath(url: string): string | null {
  try {
    return decodeURIComponent(new URL(url).pathname);
  } catch {
    return null;
  }
}

const KEY_PATH_PATTERNS: { pattern: RegExp; weight: number }[] = [
  { pattern: PRODUCT_PATH, weight: 100 },
  { pattern: /service|solution|capabilit|technolog/i, weight: 90 },
  { pattern: ABOUT_PATH, weight: 80 },
  { pattern: /certificat|quality|compliance|zertifi/i, weight: 75 },
  { pattern: /case|customer|client|reference|success|project/i, weight: 70 },
  { pattern: /contact|kontakt|impressum|imprint/i, weight: 65 },
  { pattern: /industr|application|market/i, weight: 50 },
];

/** Paths that never help understanding — skip regardless of other matches. */
const EXCLUDE_PATTERN =
  /\.(?:pdf|jpe?g|png|gif|svg|webp|zip|mp4|css|js)$|(?:^|[/_-])(?:login|signin|signup|register|cart|checkout|privacy|cookies?|terms|legal|blogs?|news(?:room)?|press|media|events?|csr|investors?|careers?|jobs?|404|search|tags?|categor(?:y|ies)|feed|rss|sitemap|新闻|新闻中心|招聘)(?=$|[/._-])|\/wp-/iu;

/** Extract absolute same-host links from Crawl4AI markdown output. */
export function extractSameSiteLinks(markdown: string, baseUrl: string): string[] {
  const base = new URL(baseUrl);
  const linksByKey = new Map<string, string>();
  // markdown links [text](url) — Crawl4AI resolves most hrefs to absolute already.
  const re = /\]\(\s*(<[^>]+>|[^)\s]+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(markdown)) !== null) {
    const raw = m[1].replace(/^<|>$/g, '');
    if (raw.startsWith('mailto:') || raw.startsWith('tel:') || raw.startsWith('javascript:')) continue;
    try {
      const url = new URL(raw, base);
      if (url.protocol !== 'https:' && url.protocol !== 'http:') continue;
      if (url.username || url.password) continue;
      if (url.hostname.replace(/^www\./, '') !== base.hostname.replace(/^www\./, '')) continue;
      url.hash = '';
      url.search = '';
      // 保留站点给出的原始形态（含尾斜杠）：同一路径的两种写法可能返回不同内容
      // （M5：michalowski-gmbh.de 对无尾斜杠的 /impressum 回 39 字节反爬空壳，
      // crawl4ai 直接 500；/impressum/ 才是真页面）。去重只用归一化键；两种写法
      // 都出现时优先带尾斜杠的形态（Map 保持首次出现的顺序）。
      const href = url.toString();
      const key = href.replace(/\/$/, '');
      if (!key || key === baseUrl.replace(/\/$/, '')) continue;
      const existing = linksByKey.get(key);
      if (existing === undefined || (href.endsWith('/') && !existing.endsWith('/'))) {
        linksByKey.set(key, href);
      }
    } catch {
      // unparseable href — ignore
    }
  }
  return [...linksByKey.values()];
}

/**
 * Pick the top `max` subpages worth crawling for understanding. Scoring is
 * keyword-based on the URL path; shallower paths win ties (a /products index
 * beats /products/x/y/z detail pages).
 */
export function selectKeySubpages(links: string[], max = 6): string[] {
  const scored = links.flatMap((link) => {
    const path = pagePath(link);
    if (!path || EXCLUDE_PATTERN.test(path)) return [];
    const depth = path.split('/').filter(Boolean).length;
    const weight = KEY_PATH_PATTERNS.find(({ pattern }) => pattern.test(path))?.weight ?? 0;
    return weight > 0 && depth <= 3 ? [{ link, weight, depth }] : [];
  });

  scored.sort((a, b) => b.weight - a.weight || a.depth - b.depth || a.link.localeCompare(b.link));

  // At most one page per keyword-category to spread coverage, then fill remainder.
  const picked: string[] = [];
  const usedWeights = new Set<number>();
  for (const s of scored) {
    if (picked.length >= max) break;
    if (!usedWeights.has(s.weight)) {
      picked.push(s.link);
      usedWeights.add(s.weight);
    }
  }
  for (const s of scored) {
    if (picked.length >= max) break;
    if (!picked.includes(s.link)) picked.push(s.link);
  }
  return picked;
}
