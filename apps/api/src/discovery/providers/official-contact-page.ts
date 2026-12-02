import { hasBusinessEmailLabel } from '../impressum/collect-company-channels';
import { parseHTML } from 'linkedom';
import { isCompanyWebsitePageUrl } from '../impressum/find-legal-pages';
import { stripHtml } from '../impressum/impressum-extract';
import { isPdfDocumentUrl } from '../../adapters/pdf-url-guard';

/** Keep only public page content and explicit publisher links. */
export function officialContactPage(html: string, url: string, domain: string) {
  const { document } = parseHTML(html.slice(0, 3_000_000));
  for (const node of document.querySelectorAll('script:not([type="application/ld+json"]),style,template,noscript,[data-cfemail],a[href*="/cdn-cgi/l/email-protection"]')) node.remove();
  const links = new Set<string>();
  const businessEmailLinks: string[] = [];
  let base: URL;
  try { base = new URL(document.querySelector('base[href]')?.getAttribute('href') ?? url, url); }
  catch { base = new URL(url); }
  for (const anchor of document.querySelectorAll('a[href]')) {
    try {
      const target = new URL(anchor.getAttribute('href')!, base);
      if (target.protocol === 'mailto:' && businessEmailLinks.length < 30 &&
          [anchor.previousSibling?.textContent, anchor.textContent].some(label => label && hasBusinessEmailLabel(label))) {
        businessEmailLinks.push(decodeURIComponent(target.pathname).toLowerCase());
      }
      if (target.protocol !== 'https:' || target.search || target.hash || !isCompanyWebsitePageUrl(target.href, domain)) continue;
      links.add(target.href);
    } catch { /* Ignore malformed page links. */ }
  }
  const markup = document.toString();
  return { url, html: markup, text: stripHtml(markup).slice(0, 40_000), links: [...links], businessEmailLinks, confirmedOfficialPage: true };
}

export function linkedCompanyPdfs(links: readonly string[], domain: string) {
  return [...new Set(links)].filter(url => isCompanyWebsitePageUrl(url, domain) && isPdfDocumentUrl(url)).slice(0, 2);
}
