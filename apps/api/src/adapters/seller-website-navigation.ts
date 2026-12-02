import type { CompanyNavigationCapture } from './company-navigation';
import { captureCompanyContactNavigation } from './company-contact-navigation';
import { extractSameSiteLinks, isSellerOfferingSubpage, selectSellerWebsiteProductLinks, selectSellerWebsiteSubpages } from './site-links';
import { MAX_UNDERSTANDING_SUBPAGES } from '../discovery/execution-envelope';

/** Capture actual product and company anchors before the article parser removes site navigation. */
export const captureSellerWebsiteNavigation: CompanyNavigationCapture = (document, requestedUrl, responseUrl) => {
  const contacts = captureCompanyContactNavigation(document, requestedUrl, responseUrl);
  const base = document.querySelector('base[href]')?.getAttribute('href');
  const labels = new Map<string, string>();
  for (const node of document.querySelectorAll('a[href]')) {
    if (node.closest('script,style,template,noscript')) continue;
    try {
      const target = new URL(node.getAttribute('href') ?? '', new URL(base || responseUrl, responseUrl));
      target.search = '';
      target.hash = '';
      const label = (node.textContent ?? '').replace(/[\[\]<>]/gu, '').replace(/\s+/gu, ' ').trim().slice(0, 160);
      if (label && !labels.has(target.href)) labels.set(target.href, label);
    } catch {
      // Invalid anchors (or an invalid document base) do not affect page extraction.
    }
  }
  const links = extractSameSiteLinks([...labels.keys()].map((href) => `[Link](<${href}>)`).join('\n'), requestedUrl);
  const pages = new Set(selectSellerWebsiteSubpages(links, MAX_UNDERSTANDING_SUBPAGES));
  if (isSellerOfferingSubpage(requestedUrl)) {
    for (const href of selectSellerWebsiteProductLinks(links)) pages.add(href);
  }
  return [contacts, ...Array.from(pages, (href) => `[${labels.get(href) ?? 'Related page'}](<${href}>)`)].filter(Boolean).join('\n');
};
