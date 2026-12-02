import type { CompanyNavigationCapture } from './company-navigation';
import { captureCompanyContactNavigation } from './company-contact-navigation';
import { extractSameSiteLinks, selectKeySubpages } from './site-links';
import { MAX_UNDERSTANDING_SUBPAGES } from '../discovery/execution-envelope';

/** Capture actual product and company anchors before the article parser removes site navigation. */
export const captureSellerWebsiteNavigation: CompanyNavigationCapture = (document, requestedUrl, responseUrl) => {
  const contacts = captureCompanyContactNavigation(document, requestedUrl, responseUrl);
  const base = document.querySelector('base[href]')?.getAttribute('href') ?? responseUrl;
  const links = Array.from(document.querySelectorAll('a[href]'))
    .filter((node) => !node.closest('script,style,template,noscript'))
    .flatMap((node) => {
      try {
        const target = new URL(node.getAttribute('href') ?? '', base);
        return [`[Link](<${target.href}>)`];
      } catch {
        return [];
      }
    })
    .join('\n');
  const pages = selectKeySubpages(extractSameSiteLinks(links, requestedUrl), MAX_UNDERSTANDING_SUBPAGES);
  return [contacts, ...pages.map((href) => `[Related page](<${href}>)`)].filter(Boolean).join('\n');
};
