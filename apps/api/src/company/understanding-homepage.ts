import { extractHttpFirstPageFromHtml } from '../adapters/http-first-fetch';
import { captureSellerWebsiteNavigation } from '../adapters/seller-website-navigation';

const MIN_HOMEPAGE_BODY_CHARS = 80;

export function hasHomepageBody(markdown: string): boolean {
  const body = markdown
    .replace(/!\[[^\]]*\]\([^\n)]*\)/gu, ' ')
    .replace(/^\s*(?:[-*]\s+)?\[[^\]\n]*\]\([^\n)]*\)\s*$/gmu, ' ')
    .replace(/\[([^\]\n]*)\]\([^\n)]*\)/gu, '$1')
    .replace(/\s+/gu, ' ')
    .trim();
  return body.length >= MIN_HOMEPAGE_BODY_CHARS;
}

export function extractHomepageMarkdown(html: string, url: string): string {
  return extractHttpFirstPageFromHtml(html, url, {
    minChars: MIN_HOMEPAGE_BODY_CHARS,
    captureNavigation: captureSellerWebsiteNavigation,
  })?.markdown ?? '';
}
