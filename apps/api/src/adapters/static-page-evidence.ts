import { extractJsonLdFacts, extractTitle, extractVisibleBodyText } from '../discovery/streaming/raw-html-parser';
import { hasSpaShellMarkerLinear } from '../shared-facts/cookie-consent-hygiene';
import { isHardWafOrErrorText } from '../shared-facts/website-summary-hygiene';

export function evidenceRenderEnabled(): boolean {
  return process.env.EVIDENCE_RENDER_POLICY !== 'static_only';
}

export const RENDER_REASON = 'js_shell_missing_evidence' as const;
export type StaticPageDecision = 'static' | 'denied' | typeof RENDER_REASON;

export function canonicalPageUrl(url: string): string {
  const parsed = new URL(url);
  parsed.hash = '';
  return parsed.href;
}

export interface PageNavigationHint {
  sourceUrl: string;
  targetUrl: string;
}

/** S6 selects the member anchor. Resolving its href never admits or visits the destination. */
export function navigationHintsFor(document: Document, sourceUrl: string) {
  const base = document.querySelector('head base[href]')?.getAttribute('href');
  const baseUrl = base ? URL.parse(base, sourceUrl)?.href ?? sourceUrl : sourceUrl;
  return (anchor: Element): PageNavigationHint | null => {
    if (anchor.ownerDocument !== document || !anchor.matches('a[href]') || anchor.closest('template,script,noscript')) return null;
    const href = anchor.getAttribute('href')?.trim();
    if (!href || href.startsWith('#') || href.length > 2000) return null;
    const target = URL.parse(href, baseUrl);
    if (!target || !['http:', 'https:'].includes(target.protocol) || target.username || target.password) return null;
    target.hash = '';
    if (target.href.length > 2000) return null;
    return { sourceUrl, targetUrl: target.href };
  };
}

export function highValuePage(url: string): boolean {
  const path = new URL(url).pathname;
  return /^(?:\/[a-z]{2}(?:[-_][a-z]{2})?){0,2}\/?$/iu.test(path) ||
    /(?:product|catalog|dealer|distribut|partner|member|exhibitor|kontakt|contact|about|company|impressum|legal|produit|producto|produkte|代理店|製品)/iu.test(path);
}

/** Local scalar fields only. No context resolution, Person records, or external dereferences. */
export function assessStaticPage(html: string, url: string) {
  const visible = extractVisibleBodyText(html);
  const blocked = isHardWafOrErrorText(extractTitle(html)) ||
    isHardWafOrErrorText(visible.slice(0, 1500)) ||
    /(?:login required|sign in to continue|captcha required)/iu.test(visible.slice(0, 500));
  const facts = extractJsonLdFacts(html);
  const structured = [...facts.organizationNames, ...facts.products]
    .map(s => s.replace(/\s+/gu, ' ').trim().slice(0, 240))
    .filter(s => s && !/[<>@]/u.test(s));
  const decision: StaticPageDecision = blocked ? 'denied'
    : !structured.length && visible.length < 200 && highValuePage(url) && hasSpaShellMarkerLinear(html)
      ? RENDER_REASON : 'static';
  return { decision, structured, visible };
}
