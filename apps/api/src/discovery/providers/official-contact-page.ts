import { restoreContactImageFallbacks } from '../contact-image-ocr/trigger';
import { hasBusinessEmailLabel } from '../impressum/collect-company-channels';
import { parseHTML } from 'linkedom';
import { isCompanyWebsitePageUrl } from '../impressum/find-legal-pages';
import { decodeHtmlEntities, stripHtml } from '../impressum/impressum-extract';
import { restoreObfuscatedEmailsInDocument } from '../email-deobfuscation';
import { contactImageOcrEnabled } from '../contact-image-ocr/config';
import { extractInlineSvgContactsFromRoot } from '../contact-image-ocr/svg-text';
import { isPdfDocumentUrl } from '../../adapters/pdf-url-guard';

/** Keep only public page content and explicit publisher links (restoring local email obfuscation). */
export function officialContactPage(
  html: string,
  url: string,
  domain: string,
  verifiedOrigins?: readonly string[],
) {
  const emptyPage = () => ({
    url, html: '', text: '', links: [] as string[], businessEmailLinks: [] as string[], confirmedOfficialPage: false,
  });
  const boundedHtml = html.slice(0, 3_000_000);
  const { document } = parseHTML(boundedHtml);
  if (!document.documentElement) return emptyPage();
  // 必须在移除 <script>/<style> 前执行原位还原，以便解析 2A 模板脚本、4A CSS 规则与 4B 内嵌 JSON。
  restoreObfuscatedEmailsInDocument(document as unknown as Document, {
    domain,
    rawHtml: boundedHtml,
  });
  if (contactImageOcrEnabled()) restoreContactImageFallbacks(document, url);
  for (const node of document.querySelectorAll('script:not([type="application/ld+json"]),style,template,noscript')) node.remove();
  if (!document.documentElement) return emptyPage();
  const links = new Set<string>();
  const businessEmailLinks: string[] = [];
  let base: URL;
  try { base = new URL(document.querySelector('base[href]')?.getAttribute('href') ?? url, url); }
  catch { base = new URL(url); }
  for (const anchor of document.querySelectorAll('a[href]')) {
    try {
      const rawHref = decodeHtmlEntities(anchor.getAttribute('href') ?? '').trim();
      if (!rawHref) continue;
      const target = new URL(rawHref, base);
      if (target.protocol === 'mailto:' && businessEmailLinks.length < 30 &&
          [anchor.previousSibling?.textContent, anchor.textContent].some(label => label && hasBusinessEmailLabel(label))) {
        businessEmailLinks.push(decodeURIComponent(target.pathname).toLowerCase());
      }
      if (target.protocol !== 'https:' || target.search || target.hash ||
          /\/cdn-cgi\/l\/email-protection\b/iu.test(target.pathname) ||
          !isCompanyWebsitePageUrl(target.href, domain, verifiedOrigins)) continue;
      links.add(target.href);
    } catch { /* Ignore malformed page links. */ }
  }
  const markup = document.toString();
  let text = stripHtml(markup);
  if (contactImageOcrEnabled()) {
    const svgText = extractInlineSvgContactsFromRoot(document as unknown as Document, url).rawTexts.join('\n');
    if (svgText) text = `${text}\n${svgText}`;
  }
  return { url, html: markup, text: text.slice(0, 40_000), links: [...links], businessEmailLinks, confirmedOfficialPage: true };
}

export function linkedCompanyPdfs(
  links: readonly string[],
  domain: string,
  verifiedOrigins?: readonly string[],
) {
  return [...new Set(links)]
    .filter(url => isCompanyWebsitePageUrl(url, domain, verifiedOrigins) && isPdfDocumentUrl(url))
    .slice(0, 2);
}
