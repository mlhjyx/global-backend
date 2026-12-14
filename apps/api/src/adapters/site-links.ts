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

export function isOfferingPage(url: string, homepage: string, classify = isOfferingSubpage): boolean {
  try {
    const page = new URL(url);
    const home = new URL(homepage);
    if (siteAuthority(page) !== siteAuthority(home)) return false;
    return page.pathname.replace(/\/$/u, '') === home.pathname.replace(/\/$/u, '') ||
      classify(url);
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

export function siteAuthority(url: URL): string {
  return url.host.replace(/^www\./u, '');
}

/** Extract absolute links to the same site, including its port, from Crawl4AI markdown. */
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
      if (siteAuthority(url) !== siteAuthority(base)) continue;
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


// Keep the legacy classifier stable for Temporal replay. Guided selection also uses
// a site's actual product menu and the labels in the catalog it discovers.
const PRODUCT_UTILITY_PATH =
  /(?:^|[/_-])(?:product[-_](?:query|inquir(?:y|ies)|authentication|verification|substitution|selection|brochure)|downloads?|faqs?|training|video[-_]center|list[-_]\d+|filter[-_][\p{L}\p{N}-]+)(?=$|[/._-])/iu;
const CASE_OR_SOLUTION_PATH = /(?:^|[/_-])(?:cases?|case[-_]studies|customer[-_]stories|solutions?)(?=$|[/._-])/iu;
const PRODUCT_INDEX_PATH =
  /(?:^|\/)(?:products?|product[-_]?(?:center|list)|catalog(?:ue)?s?)(?:\.[a-z]+)?\/?$/iu;
const OFFICE_NETWORK_PATH =
  /(?:^|[/_-])(?:(?:overseas|global|international|regional)[-_](?:offices?|branches|sales|presence|network|partners|distributors?|customer[-_]centers?)|sales[-_]network|where[-_]to[-_]buy)(?=$|[/._-])/iu;
const CONTACT_PATH = /\/(?:contact(?:[-_]us)?|kontakt)(?=$|[/.])/iu;
const DEALER_PATH = /\/(?:distributors?|dealers?|partners)(?=$|[/.])/iu;
const ABOUT_VARIANT_PATH = /\/about[-_][\p{L}\p{N}]+(?:[-_][\p{L}\p{N}]+)*(?=$|[/.])/iu;

export type SellerProductRole = 'index' | 'catalog' | 'detail';
export interface SellerWebsiteLink {
  url: string;
  productRole?: SellerProductRole;
}

export function sellerWebsiteUrlKey(url: string): string {
  const parsed = new URL(url);
  return siteAuthority(parsed) + parsed.pathname.replace(/\/+$/u, '');
}

export function isEligibleSellerOfferingUrl(url: string): boolean {
  const path = pagePath(url);
  return path !== null && !EXCLUDE_PATTERN.test(path) && !PRODUCT_UTILITY_PATH.test(path) &&
    !CASE_OR_SOLUTION_PATH.test(path) && !CONTACT_PATH.test(path) &&
    !ABOUT_PATH.test(path) && !ABOUT_VARIANT_PATH.test(path) && !OFFICE_NETWORK_PATH.test(path) &&
    !DEALER_PATH.test(path);
}

export function isSellerProductIndex(url: string): boolean {
  return PRODUCT_INDEX_PATH.test(pagePath(url) ?? '');
}

export function sellerProductRole(url: string, inProductMenu = false): SellerProductRole | undefined {
  if (!isEligibleSellerOfferingUrl(url)) return undefined;
  const path = pagePath(url) ?? '';
  if (isSellerProductIndex(url)) return 'index';
  if (!inProductMenu && !PRODUCT_PATH.test(path)) return undefined;
  return /\/(?:product|product-detail)\/[^/]+\/?$/iu.test(path) ||
    /(?:\d|series|model)[^/]*\/?$|\.(?:html?|aspx?)$/iu.test(path)
    ? 'detail' : 'catalog';
}

/** Product roles travel with the public anchor so a menu category can have any URL slug. */
export function extractSellerWebsiteLinks(markdown: string, baseUrl: string): SellerWebsiteLink[] {
  const roles = new Map<string, SellerProductRole>();
  for (const match of markdown.matchAll(/\]\(<([^<>\n]+)> "seller-product-(index|catalog|detail)"\)/gu)) {
    const [url] = extractSameSiteLinks(match[0], baseUrl);
    if (url && isEligibleSellerOfferingUrl(url)) roles.set(sellerWebsiteUrlKey(url), match[2] as SellerProductRole);
  }
  const home = sellerWebsiteUrlKey(baseUrl);
  const seen = new Set([home]);
  return extractSameSiteLinks(markdown, baseUrl).flatMap((url) => {
    const key = sellerWebsiteUrlKey(url);
    if (seen.has(key)) return [];
    seen.add(key);
    const productRole = roles.get(key) ?? sellerProductRole(url);
    return [{ url, ...(productRole ? { productRole } : {}) }];
  });
}

function sellerPagePriority({ url, productRole }: SellerWebsiteLink): number {
  const path = pagePath(url)?.replace(/\/+$/u, '');
  if (!path || EXCLUDE_PATTERN.test(path) || PRODUCT_UTILITY_PATH.test(path)) return 0;
  if (OFFICE_NETWORK_PATH.test(path) || (CONTACT_PATH.test(path) && !/\/(?:contact(?:[-_]us)?|kontakt)$/iu.test(path))) return 5;
  if (productRole === 'detail') return 6;
  if (productRole === 'catalog') return 7;
  if (productRole === 'index') return 4;
  if (CONTACT_PATH.test(path)) return 3;
  if (ABOUT_PATH.test(path) || ABOUT_VARIANT_PATH.test(path)) return 2;
  if (DEALER_PATH.test(path)) return 1;
  return 0;
}

// Only the activity's initial ranking uses these hints. Workflow followup
// decisions on already recorded pages must retain their original semantics.
const SELLER_EXCLUDED_PATH =
  /(?:^|[/_-])(?:notices?-utilisation|manuals?|actualidad|actualit[eé]s?|noticias|not[ií]cias|notizie|neuigkeiten|presse|eventos|eventi|ferias|agenda|veranstaltungen|accueil-presse|recherche|cerca|buscar|suche|carrinho|carrito|carrello|panier|warenkorb|winkelwagen|accedi|connexion|anmelden|iniciar-sesion|datenschutz|impressum|confidentialit[eé]|privacidad|privacidade|mentions-legales|aviso-legal|lavora-con-noi|carrieres|karriere|recrutement|trabaja-con-nosotros|ニュース|カート|ログイン|採用情報|プライバシー(?:ポリシー)?)(?=$|[/._-])/iu;
const SELLER_CONTACT =
  /\/(?:contacto(?:s)?|contactar|contactenos|cont[aá]ctanos|contatti|contattaci|contatto|contactez-nous|nous-contacter|kontakt(?:-ansprechpartner)?|kontaktieren-sie-uns|contato|contacte-nos|fale-conosco|fale-connosco|お問い合わせ|お問合せ|問い合わせ|toiawase|联系我们)(?=$|[/.])/iu;
const SELLER_ABOUT =
  /\/(?:company|quienes-somos|qui[eé]nes-somos|sobre-nosotros|chi-siamo|azienda|il-gruppo|a-propos(?:-de-[^/]+)?|qui-sommes-nous|[uü]ber-uns|ueber-uns|quem-somos|sobre-nos|sobre-n[oó]s|会社概要|会社情報|企業情報|公司简介)(?=$|[/.])/iu;
const SELLER_CATALOG =
  /(?:^|\/)(?:(?:nos|notre|nossos|nuestros|i-nostri|unsere)[-_])?(?:productos?|produkte?|prodott[oi]|produits?|produtos?|cat[aá]logos?|catalogues?|katalog|sortiment|製品(?:情報|一覧|紹介)?|商品(?:情報|一覧)?|製品カタログ|商品カタログ|seihin|shohin|製品案内|产品目录|centros-de-mecanizado)(?=$|[/._-])/iu;

// Equipment names are also common in article titles. Only short section
// slugs count as categories, never a long headline sharing the first noun.
const EQUIPMENT_SECTION = /\/(?:maschinen|macchine|m[aá]quinas|maquinaria|machines|equipamentos|equipos)(?:-[\p{L}\p{N}]+){0,3}(?=$|\/)/iu;

export function sellerNavigationRole(url: string, inMenu = false): SellerProductRole | undefined {
  const path = pagePath(url);
  if (!path || SELLER_EXCLUDED_PATH.test(path) || SELLER_CONTACT.test(path) || SELLER_ABOUT.test(path) ||
      !isEligibleSellerOfferingUrl(url)) return undefined;
  const catalog = SELLER_CATALOG.exec(path) ?? EQUIPMENT_SECTION.exec(path);
  if (catalog && !path.slice(catalog.index + catalog[0].length).replace(/\/$/u, '')) return 'index';
  return sellerProductRole(url, inMenu || Boolean(catalog));
}

function guidedPriority(link: SellerWebsiteLink): number {
  const path = pagePath(link.url);
  if (!path || EXCLUDE_PATTERN.test(path) || PRODUCT_UTILITY_PATH.test(path) || SELLER_EXCLUDED_PATH.test(path)) return 0;
  if (SELLER_CONTACT.test(path)) return 3;
  if (SELLER_ABOUT.test(path)) return 2;
  return sellerPagePriority(link);
}

/** Reserve slots for a catalog, a product detail, overseas evidence and the seller profile. */
export function selectSellerWebsiteSubpages<T extends SellerWebsiteLink>(links: readonly T[], max: number): T[] {
  const ranked = links
    .map((link) => {
      const productRole = link.productRole ?? sellerNavigationRole(link.url);
      return productRole ? { ...link, productRole } : link;
    })
    .map((link) => ({ link, priority: guidedPriority(link), depth: pagePath(link.url)?.split('/').filter(Boolean).length ?? 0 }))
    .filter(({ link, priority, depth }) => priority > 0 &&
      (depth <= 4 || (depth === 5 && link.productRole && SELLER_CATALOG.test(pagePath(link.url) ?? ''))))
    .sort((a, b) => b.priority - a.priority || a.depth - b.depth);
  const selected = new Set<T>();
  for (const group of [[7, 4], [6], [5, 3, 1], [2]]) {
    const entry = ranked.find(({ priority }) => group.includes(priority));
    if (entry && selected.size < max) selected.add(entry.link);
  }
  for (const { link } of ranked) {
    if (selected.size >= max) break;
    selected.add(link);
  }
  return [...selected];
}

const GENERIC_PATH_WORDS = new Set(['product', 'catalog', 'catalogue', 'index', 'info', 'html', 'detail', 'series']);
function productPathWords(url: string): Set<string> {
  const slug = pagePath(url)?.split('/').filter(Boolean).at(-1) ?? '';
  return new Set((slug.toLowerCase().match(/[\p{L}]{3,}/gu) ?? [])
    .map((word) => word.replace(/s$/u, ''))
    .filter((word) => !GENERIC_PATH_WORDS.has(word)));
}

export function sharesProductPath(source: string, link: string): boolean {
  const sourceWords = productPathWords(source);
  return [...productPathWords(link)].some((word) => sourceWords.has(word));
}

export function hasSellerCatalogProductLinks(page: SellerWebsiteLink & { text: string }): boolean {
  return extractSellerWebsiteLinks(page.text, page.url).some(({ productRole }) => productRole === 'detail');
}

export function sellerWebsiteFollowupGroup(page: SellerWebsiteLink): 'product' | 'market' | null {
  const path = pagePath(page.url);
  if (!path) return null;
  if (page.productRole !== undefined && page.productRole !== 'detail') return 'product';
  return CONTACT_PATH.test(path) || OFFICE_NETWORK_PATH.test(path) || DEALER_PATH.test(path) ? 'market' : null;
}

/** Follow at most one product link and one office link from the already selected pages. */
export function selectSellerWebsiteFollowups(
  pages: readonly (SellerWebsiteLink & { text: string })[],
  scheduledUrls: readonly string[],
): SellerWebsiteLink[] {
  const scheduled = new Set(scheduledUrls.map(sellerWebsiteUrlKey));
  const followups = new Map<'product' | 'market', { link: SellerWebsiteLink; score: number }>();
  for (const page of pages) {
    const group = sellerWebsiteFollowupGroup(page);
    if (!group) continue;
    for (const link of extractSellerWebsiteLinks(page.text, page.url)) {
      if (scheduled.has(sellerWebsiteUrlKey(link.url))) continue;
      const priority = sellerPagePriority(link);
      const related = group === 'product' && sharesProductPath(page.url, link.url);
      if (group === 'market' ? priority !== 5 : !link.productRole && !(related && isEligibleSellerOfferingUrl(link.url))) continue;
      const score = priority + (related ? 8 : 0);
      if (score > (followups.get(group)?.score ?? 0)) {
        const candidate = group === 'product' && !link.productRole ? { ...link, productRole: 'catalog' as const } : link;
        followups.set(group, { link: candidate, score });
      }
    }
  }
  return [...followups.values()].map(({ link }) => link);
}
