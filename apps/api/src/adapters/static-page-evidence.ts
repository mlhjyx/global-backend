import { parseHTML } from 'linkedom';
import { extractJsonLdFacts, extractTitle, extractVisibleBodyText } from '../discovery/streaming/raw-html-parser';
import { hasSpaShellMarkerLinear } from '../shared-facts/cookie-consent-hygiene';
import { isHardErrorPageText, isHardWafChallengeText } from '../shared-facts/website-summary-hygiene';

export function evidenceRenderEnabled(): boolean {
  return process.env.EVIDENCE_RENDER_POLICY !== 'static_only';
}

export const RENDER_REASON = 'js_shell_missing_evidence' as const;
export type StaticPageDecision = 'static' | 'denied' | typeof RENDER_REASON;
export type StaticPageBlockSignal = 'captcha' | 'login_wall' | 'waf';

const CAPTCHA_EXPLICIT_RE =
  /\b(?:captcha\s+required|(?:complete|solve)\s+(?:the\s+)?captcha|bot\s+verification|verif(?:y|ying)\s+(?:that\s+)?you\s+are\s+human|confirm(?:ing)?\s+(?:that\s+)?you\s+are\s+human|are\s+you\s+a\s+robot|complete\s+the\s+security\s+check|shieldsquare\s+captcha|radware\s+captcha|datadome\s+captcha)\b/iu;
const CAPTCHA_TITLE_EXACT_RE = /^(?:captcha|bot\s+verification|human\s+verification|security\s+check|shieldsquare\s+captcha)$/iu;
const CAPTCHA_INTERSTITIAL_WIDGET_HTML_RE =
  /(?:waf-nc-h5-mask|arkoselabs|geetest_captcha|captcha-delivery|_pxcaptcha|\bpx-captcha\b)/iu;
const CAPTCHA_EMBED_WIDGET_HTML_RE =
  /\b(?:cf-turnstile|h-captcha|g-recaptcha)\b/iu;
const ORDINARY_FORM_FIELD_RE =
  /<(?:textarea|select)\b|<input\b(?![^>]*\btype\s*=\s*["']?(?:hidden|submit|button|image|reset)\b)/giu;

function hasNormalInteractiveForm(html: string): boolean {
  if (!/<form\b/iu.test(html)) return false;
  let fields = 0;
  ORDINARY_FORM_FIELD_RE.lastIndex = 0;
  while (ORDINARY_FORM_FIELD_RE.exec(html) !== null) {
    fields += 1;
    if (fields >= 2) return true;
  }
  return false;
}
/** 极薄 200 拦截页（无实质正文与 JSON-LD 且 HTML < 25KB）里的明确 WAF/JS 挑战骨架。 */
const INTERSTITIAL_WAF_HTML_RE =
  /\b(?:cf-challenge|challenge-platform|captcha-delivery|datadome|_cf_chl_opt)\b/iu;
const LOGIN_WALL_HEAD_RE =
  /\b(?:login\s+required|sign\s+in\s+to\s+continue|please\s+(?:log|sign)\s+in\s+to\s+(?:view|access|continue)|members[- ]only\s+login|member\s+login\s+required)\b/iu;
const LOGIN_WALL_THIN_RE =
  /\b(?:ledenlogin|mitglieder[- ]?login|member\s+login|sign\s+in|log\s+in\s+to\s+your\s+account)\b/iu;

export function detectPageBlockSignal(
  title: string | null | undefined,
  visible: string,
  html?: string,
): StaticPageBlockSignal | undefined {
  const cleanTitle = (title ?? '').replace(/\s+/gu, ' ').trim();
  const head = visible.slice(0, 600);
  const lead = visible.slice(0, 1500);
  const htmlSlice = typeof html === 'string' ? html.slice(0, 100_000) : '';
  const isCaptcha =
    CAPTCHA_TITLE_EXACT_RE.test(cleanTitle) ||
    CAPTCHA_EXPLICIT_RE.test(cleanTitle) ||
    (visible.length < 3000 && CAPTCHA_EXPLICIT_RE.test(head)) ||
    (visible.length < 1000 &&
      htmlSlice.length > 0 &&
      (CAPTCHA_INTERSTITIAL_WIDGET_HTML_RE.test(htmlSlice) ||
        (!hasNormalInteractiveForm(htmlSlice) &&
          visible.length < 200 &&
          CAPTCHA_EMBED_WIDGET_HTML_RE.test(htmlSlice))));
  if (isCaptcha) return 'captcha';
  const isLoginWall =
    LOGIN_WALL_HEAD_RE.test(cleanTitle) ||
    (visible.length < 3000 && LOGIN_WALL_HEAD_RE.test(visible.slice(0, 500))) ||
    (visible.length < 1200 && (LOGIN_WALL_THIN_RE.test(cleanTitle) || LOGIN_WALL_THIN_RE.test(visible.slice(0, 300))));
  if (isLoginWall) return 'login_wall';
  if (isHardWafChallengeText(cleanTitle) || isHardWafChallengeText(lead)) return 'waf';
  return undefined;
}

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
  let path = new URL(url).pathname;
  try { path = decodeURIComponent(path).normalize('NFC'); } catch { return false; }
  return /^(?:\/[a-z]{2}(?:[-_][a-z]{2})?){0,2}\/?$/iu.test(path) ||
    /(?:product|catalog|dealer|distribut|partner|member|exhibitor|kontakt|contact|about|company|impressum|legal|produit|producto|produkte|produkt|produto|contato|empresa|sobre|nosotros|unternehmen|(?:ü|ue)ber-uns|vertrieb|h(?:ä|ae)ndler|soci[ée]t[ée]|entreprise|revendeur|代理店|製品|会社概要)/iu.test(path);
}

function hasEmptyAppMount(html: string): boolean {
  if (!/<script\b/iu.test(html) || html.length > 512_000) return false;
  const { document } = parseHTML(html);
  return Boolean(document.querySelector('script[src]') &&
    document.body?.querySelector('div[id]:empty,main[id]:empty,section[id]:empty'));
}

/** Local scalar fields only. No context resolution, Person records, or external dereferences. */
export function assessStaticPage(html: string, url: string) {
  const title = extractTitle(html);
  const visible = extractVisibleBodyText(html);
  const facts = extractJsonLdFacts(html);
  const substantive = [...facts.products, ...facts.descriptions.filter(text => text.trim().length >= 80)];
  const explicitBlockMatch = /(?:(captcha required)|(login required|sign in to continue))/iu.exec(visible.slice(0, 500));
  const interstitialWafHtml =
    !substantive.length &&
    visible.length < 300 &&
    html.length < 25_000 &&
    INTERSTITIAL_WAF_HTML_RE.test(html);
  const hardWafChallenge =
    isHardWafChallengeText(title) ||
    isHardWafChallengeText(visible.slice(0, 1500)) ||
    Boolean(explicitBlockMatch) ||
    interstitialWafHtml;
  const hardErrorPage =
    !hardWafChallenge &&
    (isHardErrorPageText(title) || isHardErrorPageText(visible.slice(0, 1500)));
  const blocked = hardWafChallenge || hardErrorPage;
  // Observe-only telemetry hint for directory page receipts/health; never alters `decision`.
  const blockSignal =
    detectPageBlockSignal(title, visible, html) ??
    (explicitBlockMatch?.[1]
      ? 'captcha'
      : explicitBlockMatch?.[2]
        ? 'login_wall'
        : hardWafChallenge
          ? 'waf'
          : undefined);
  const structured = [...facts.organizationNames, ...substantive]
    .map(s => s.replace(/\s+/gu, ' ').trim().slice(0, 240))
    .filter(s => s && !/[<>@]/u.test(s));
  const decision: StaticPageDecision = blocked ? 'denied'
    : !substantive.length && visible.length < 200 && highValuePage(url) &&
      (hasSpaShellMarkerLinear(html) || (visible.length < 50 && hasEmptyAppMount(html)))
      ? RENDER_REASON : 'static';
  return {
    decision,
    ...(blockSignal ? { blockSignal } : {}),
    ...(hardErrorPage ? { errorPage: true as const } : {}),
    structured,
    visible,
    substantive: substantive.length > 0,
  };
}
