import type { CompanyNavigationCapture } from './company-navigation';
import { captureCompanyContactNavigation } from './company-contact-navigation';
import {
  extractSameSiteLinks,
  selectSellerWebsiteSubpages,
  sellerNavigationRole,
  sellerWebsiteUrlKey,
  sharesProductPath,
  type SellerProductRole,
  type SellerWebsiteLink,
} from './site-links';
import { MAX_UNDERSTANDING_SUBPAGES } from '../discovery/execution-envelope';

const PRODUCT_MENU_LABEL =
  /^(?:(?:our|all)\s+)?(?:products?|product\s+(?:center|catalog(?:ue)?)|catalog(?:ue)?s?|produkte|productos|produits|prodotti|produtos|製品(?:情報|一覧)?|商品(?:情報|一覧)?|产品(?:中心|目录|展示)?|全部产品)$/iu;
const GENERIC_ANCHOR =
  /^(?:(?:learn|read|view|see|show)\s+more|more|details?|view details|saber m[aá]s|m[aá]s informaci[oó]n|saiba mais|scopri di pi[uù]|en savoir plus|mehr erfahren|詳しくはこちら|了解更多|查看更多|查看详情|更多)[.!>»\s]*$/iu;
const OTHER_MENU_LABEL =
  /^(?:home|about(?: us)?|contact(?: us)?|news|services?|support|careers?|solutions|首页|关于我们|联系我们|新闻|服务支持)$/iu;

interface SellerAnchor extends SellerWebsiteLink {
  label: string;
}

function anchorLabel(node: Element): string {
  const labels = [
    node.textContent,
    node.getAttribute('aria-label'),
    node.getAttribute('title'),
    node.querySelector('img[alt]')?.getAttribute('alt'),
    node.querySelector('svg title')?.textContent,
  ].map((label) => (label ?? '').replace(/[[\]<>]/gu, '').replace(/\s+/gu, ' ').trim().slice(0, 160));
  return labels.find((label) => label && !GENERIC_ANCHOR.test(label)) ?? labels.find(Boolean) ?? '';
}

// Generic call-to-action links are often the only anchor in a product
// card. Require a local heading AND a matching model identifier in its slug.
function cardTitle(node: Element, url: string): string | undefined {
  const slug = decodeURIComponent(new URL(url).pathname).split('/').filter(Boolean).at(-1) ?? '';
  const words = new Set(slug.toLowerCase().split(/[-_+.]/u));
  let group = node.parentElement;
  for (let depth = 0; group && depth < 5; depth++, group = group.parentElement) {
    if (group.matches('body,main,nav,header,footer') || group.querySelectorAll('a[href]').length > 1) break;
    const heading = group.querySelector('h1,h2,h3,h4,[role="heading"]');
    if (!heading) continue;
    const title = anchorLabel(heading);
    const models = title.match(/\b(?:[A-Z]{2,}\d+[A-Z\d]*|[A-Z]{3,8})\b/gu) ?? [];
    if (models.some(code => words.has(code.toLowerCase())) && /\p{Ll}/u.test(title)) return title;
    break;
  }
  return undefined;
}

function productMenuAnchors(
  anchors: ReadonlyMap<Element, SellerAnchor>,
): Set<Element> {
  const inMenu = new Set<Element>();
  for (const [trigger, { url, label }] of anchors) {
    if (!(PRODUCT_MENU_LABEL.test(label) || sellerNavigationRole(url) === 'index')) continue;
    if (!trigger.closest('header,nav,[role="navigation"],li')) continue;
    // Only descendants of the product item belong to its menu. Climbing
    // from a leaf <li> into the shared <ul> turns every peer into a product.
    const item = trigger.closest('li');
    const group = item ?? trigger.nextElementSibling;
    if (!group || group.matches('a,button,header,footer,main')) continue;
    const siblings = Array.from(group.querySelectorAll('a[href]')).filter((node) => anchors.has(node));
    if (siblings.length > 80 || siblings.some((node) => OTHER_MENU_LABEL.test(anchors.get(node)?.label ?? ''))) continue;
    if (!siblings.some(node => node !== trigger)) continue;
    inMenu.add(trigger);
    for (const node of siblings) inMenu.add(node);
  }
  return inMenu;
}

/** Capture same-site product titles and menu relationships before Readability strips the page chrome. */
export const captureSellerWebsiteNavigation: CompanyNavigationCapture = (document, requestedUrl, responseUrl) => {
  const contacts = captureCompanyContactNavigation(document, requestedUrl, responseUrl);
  const base = document.querySelector('base[href]')?.getAttribute('href');
  const anchors = new Map<Element, SellerAnchor>();
  for (const node of document.querySelectorAll('a[href],button,[role="link"][data-href]')) {
    if (node.closest('script,style,template,noscript')) continue;
    try {
      const href = node.getAttribute('href') ?? node.getAttribute('data-href');
      const label = anchorLabel(node);
      if (!href && !(node.matches('button') && PRODUCT_MENU_LABEL.test(label))) continue;
      const raw = new URL(href || responseUrl, new URL(base || responseUrl, responseUrl));
      // Keep product-menu triggers that point to the current page, even though they are never crawled again.
      const target = raw.href;
      const [url] = extractSameSiteLinks(`[Link](<${target}>)`, requestedUrl);
      if (!url && sellerWebsiteUrlKey(target) !== sellerWebsiteUrlKey(requestedUrl)) continue;
      const title = url && (!label || GENERIC_ANCHOR.test(label)) ? cardTitle(node, url) : undefined;
      anchors.set(node, { url: url ?? requestedUrl, label: title ?? label,
        ...(title && sellerNavigationRole(url, true) ? { productRole: 'detail' as const } : {}) });
    } catch {
      // Invalid anchors or an invalid document base do not affect page extraction.
    }
  }
  const menu = productMenuAnchors(anchors);
  const home = sellerWebsiteUrlKey(requestedUrl);
  const pageRole = sellerNavigationRole(requestedUrl);
  const insideCatalog = pageRole === 'index' || pageRole === 'catalog' ||
    [...menu].some((node) => sellerWebsiteUrlKey(anchors.get(node)!.url) === home);
  const byUrl = new Map<string, SellerAnchor>();
  const localProductLinks = new Set<string>();
  for (const [node, anchor] of anchors) {
    const key = sellerWebsiteUrlKey(anchor.url);
    if (key === home) continue;
    const local = !node.closest('header,footer,nav,[role="navigation"]');
    const related = local && insideCatalog && sharesProductPath(requestedUrl, anchor.url);
    const inProductMenu = menu.has(node);
    let productRole: SellerProductRole | undefined = anchor.productRole ?? sellerNavigationRole(anchor.url, inProductMenu || related);
    if (productRole === 'catalog' && inProductMenu && node.nextElementSibling) {
      // A link that opens a group of product families is the menu's overview.
      const children = Array.from(node.nextElementSibling.querySelectorAll('a[href]'));
      if (children.some((child) => menu.has(child))) productRole = 'index';
    }
    const previous = byUrl.get(key);
    const label = !previous?.label || GENERIC_ANCHOR.test(previous.label) ? anchor.label || previous?.label || '' : previous.label;
    byUrl.set(key, { url: previous?.url.endsWith('/') ? previous.url : anchor.url, label, productRole: productRole === 'index' ? productRole : previous?.productRole ?? productRole });
    if (local && (related || productRole === 'detail')) localProductLinks.add(key);
  }
  const pages = new Map(selectSellerWebsiteSubpages([...byUrl.values()], MAX_UNDERSTANDING_SUBPAGES)
    .map((page) => [sellerWebsiteUrlKey(page.url), page]));
  for (const key of [...localProductLinks].slice(0, 12)) pages.set(key, byUrl.get(key)!);
  return [contacts, ...Array.from(pages.values(), ({ label, url, productRole }) =>
    `[${label || 'Related page'}](<${url}>${productRole ? ` "seller-product-${productRole}"` : ''})`)]
    .filter(Boolean).join('\n');
};
