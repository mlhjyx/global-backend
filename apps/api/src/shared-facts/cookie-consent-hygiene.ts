/**
 * Multi-lingual Cookie / Consent Management Platform (CMP) overlay & boilerplate hygiene
 * for EU/global corporate websites (Wave 3 Issue #1: aboenergy.com, solarclarity.com).
 *
 * Pure, dependency-free, linear-time (ReDoS-safe) helpers shared by both
 * `raw-html-parser.ts` (before thin-page / SPA detection and summary extraction)
 * and `website-summary-hygiene.ts` (blocking cookie-only stubs from `platform_shared`).
 */

export const SPA_THIN_VISIBLE_TEXT_THRESHOLD = 80;

/**
 * Known CMP / cookie-overlay element id/class/aria/data markers.
 * Carefully excludes generic page layout classes (e.g. `has-cookie-banner`) by requiring
 * specific overlay/banner/dialog/popup/CMP identifiers.
 */
const COOKIE_OVERLAY_ATTR_RE =
  /(?:^|[\s"'=_-])(?:cybotcookiebotdialog\w*|cookiebot\w*|usercentrics\w*|uc-center-container|uc-banner\w*|uc-overlay\w*|onetrust\w*|ot-sdk-container|ot-pc-container|cookie-?banner|cookie-?consent|cookie-?notice|cookie-?modal|cookie-?overlay|cookie-?popup|cookie-?dialog|cookie-?bar|cookie-?settings|cookie-?wall|cc-window|cc-banner|cmpbox\w*|borlabs-?cookie\w*|cmplz-cookiebanner\w*|complianz-?banner\w*|didomi-popup\w*|didomi-notice\w*|qc-cmp\w*|tarteaucitron\w*|klaro-?cookie\w*|cookielaw\w*|gdpr-?banner|gdpr-?cookie|consent-?banner|consent-?modal|consent-?overlay|consent-?popup|privacy-?banner)(?=$|[\s"'_-])/iu;

const OVERLAY_CONTAINER_TAGS = new Set(['div', 'section', 'aside', 'dialog', 'form']);

/** Max text size of a container we will auto-strip as a cookie overlay (protects against mislabeled root wrappers). */
const MAX_COOKIE_OVERLAY_INNER_HTML_CHARS = 30_000;
const PROTECTIVE_MAIN_TAG_RE = /<(?:main|article|h1)\b/iu;

const COOKIE_BOILERPLATE_CLAUSE_RE =
  /(?:powered\s+by\s+(?:cookiebot|usercentrics|onetrust|didomi|complianz|borlabs)|(?:this\s+(?:website|site)|we)\s+use(?:s)?\s+cookies\b[^.!?\n]{0,240}[.!?]?|(?:diese\s+(?:website|webseite|seite)|wir)\s+(?:verwendet|verwenden|nutzt|nutzen)\s+cookies\b[^.!?\n]{0,240}[.!?]?|(?:ce\s+site|nous)\s+utilis(?:e|ons)\s+des\s+cookies\b[^.!?\n]{0,240}[.!?]?|(?:questo\s+sito|utilizziamo)\s+(?:utilizza\s+)?cookie\b[^.!?\n]{0,240}[.!?]?|(?:este\s+sitio|utilizamos)\s+(?:utiliza\s+)?cookies\b[^.!?\n]{0,240}[.!?]?|(?:deze\s+website|wij)\s+gebruik(?:t|en)\s+cookies\b[^.!?\n]{0,240}[.!?]?|we\s+value\s+your\s+privacy\b[^.!?\n]{0,200}[.!?]?|wir\s+sch[äa]tzen\s+ihre\s+privatsph[äa]re\b[^.!?\n]{0,200}[.!?]?|consent\s+management\s+platform\b)/giu;

const COOKIE_BUTTON_PHRASE_RE =
  /\b(?:accept\s+all(?:\s+cookies)?|allow\s+all(?:\s+cookies)?|allow\s+selection|reject\s+all(?:\s+cookies)?|decline\s+all(?:\s+cookies)?|only\s+necessary(?:\s+cookies)?|necessary\s+cookies\s+only|essential\s+cookies\s+only|manage\s+(?:cookie\s+)?preferences|manage\s+cookies|cookie\s+settings|cookie\s+preferences|customize\s+cookies|privacy\s+preferences|save\s+preferences|alle\s+akzeptieren|alles\s+akzeptieren|alle\s+cookies\s+akzeptieren|alle\s+ablehnen|alles\s+ablehnen|nur\s+notwendige(?:\s+cookies)?|nur\s+essenzielle(?:\s+cookies)?|cookie-?einstellungen|datenschutz-?einstellungen|privatsph[äa]re-?einstellungen|auswahl\s+speichern|einstellungen\s+speichern|zustimmen\s+und\s+weiter|tout\s+accepter|accepter\s+tout|tout\s+refuser|param[èe]tres\s+des\s+cookies|accetta\s+tutti(?:\s+i\s+cookie)?|rifiuta\s+tutti|impostazioni\s+cookie|aceptar\s+todas(?:\s+las\s+cookies)?|rechazar\s+todas|configuraci[óo]n\s+de\s+cookies|alles\s+accepteren|alles\s+weigeren|cookie-?instellingen|cookies\s+accepteren|cookiebot|usercentrics|onetrust|borlabs\s+cookie)\b/giu;

const SPA_SHELL_MARKERS_RE =
  /(?:<div\b[^>]*\bid\s*=\s*["'](?:root|app|__next|__nuxt|svelte|gatsby-focus-wrapper|ember-app|mount)["']|<app-root\b|data-reactroot\b|ng-version\s*=|window\.__(?:NEXT_DATA__|NUXT__|INITIAL_STATE__|APOLLO_STATE__)__|<noscript\b[^>]*>[\s\S]{0,400}(?:enable\s+javascript|javascript\s+(?:aktivieren|erforderlich|required|must\s+be\s+enabled)|browser\s+does\s+not\s+support\s+javascript))/iu;

/**
 * Linear-time balanced-tag remover for known CMP/cookie-consent DOM overlays.
 * Never strips containers holding `<main>`, `<article>`, `<h1>`, or oversized page wrappers.
 */
export function stripCookieConsentOverlays(html: string): string {
  if (!html) return '';
  const lower = html.toLowerCase();
  const out: string[] = [];
  let cursor = 0;

  while (cursor < html.length) {
    const lt = html.indexOf('<', cursor);
    if (lt === -1) {
      out.push(html.slice(cursor));
      break;
    }
    const gt = html.indexOf('>', lt + 1);
    if (gt === -1) {
      out.push(html.slice(cursor));
      break;
    }
    const openTag = html.slice(lt, gt + 1);
    const tagMatch = /^<([a-z][a-z0-9]*)\b([\s\S]*?)(\/?)>$/iu.exec(openTag);
    if (!tagMatch) {
      out.push(html.slice(cursor, gt + 1));
      cursor = gt + 1;
      continue;
    }
    const tagName = tagMatch[1]!.toLowerCase();
    const attrs = tagMatch[2] ?? '';
    const selfClosing = tagMatch[3] === '/';
    if (
      !OVERLAY_CONTAINER_TAGS.has(tagName) ||
      !COOKIE_OVERLAY_ATTR_RE.test(attrs)
    ) {
      out.push(html.slice(cursor, gt + 1));
      cursor = gt + 1;
      continue;
    }

    if (selfClosing) {
      out.push(html.slice(cursor, lt), ' ');
      cursor = gt + 1;
      continue;
    }

    // Find matching closing tag linearly (respecting nested same-tag elements).
    const openNeedle = `<${tagName}`;
    const closeNeedle = `</${tagName}`;
    let depth = 1;
    let scan = gt + 1;
    let endPos = -1;
    const scanLimit = Math.min(html.length, gt + 1 + MAX_COOKIE_OVERLAY_INNER_HTML_CHARS);

    while (scan < scanLimit && depth > 0) {
      const nextOpen = lower.indexOf(openNeedle, scan);
      const nextClose = lower.indexOf(closeNeedle, scan);
      if (nextClose === -1 || nextClose >= scanLimit) break;

      if (nextOpen !== -1 && nextOpen < nextClose) {
        const afterOpen = lower[nextOpen + openNeedle.length];
        const openEnd = html.indexOf('>', nextOpen + openNeedle.length);
        if (openEnd === -1) break;
        if (afterOpen && /[\s>/]/.test(afterOpen) && html[openEnd - 1] !== '/') {
          depth += 1;
        }
        scan = openEnd + 1;
      } else {
        const afterClose = lower[nextClose + closeNeedle.length];
        const closeEnd = html.indexOf('>', nextClose + closeNeedle.length);
        if (closeEnd === -1) break;
        if (afterClose && /[\s>]/.test(afterClose)) {
          depth -= 1;
          if (depth === 0) {
            endPos = closeEnd + 1;
            break;
          }
        }
        scan = closeEnd + 1;
      }
    }

    if (endPos === -1) {
      // Unclosed or oversized wrapper: leave untouched so we never drop real page body.
      out.push(html.slice(cursor, gt + 1));
      cursor = gt + 1;
      continue;
    }

    const innerHtml = html.slice(gt + 1, endPos);
    if (PROTECTIVE_MAIN_TAG_RE.test(innerHtml)) {
      out.push(html.slice(cursor, gt + 1));
      cursor = gt + 1;
      continue;
    }

    out.push(html.slice(cursor, lt), ' ');
    cursor = endPos;
  }

  return out.join('');
}

/**
 * Strips multi-lingual cookie consent boilerplate sentences & standalone consent button
 * labels from plain visible text while preserving legitimate business prose.
 */
export function stripCookieBoilerplateText(text: string): string {
  if (!text) return '';
  const cleaned = text
    .replace(COOKIE_BOILERPLATE_CLAUSE_RE, ' ')
    .replace(COOKIE_BUTTON_PHRASE_RE, ' ')
    .replace(/\s+[|·•/-]+\s+/gu, ' ')
    .replace(/^[\s|·•.,;:/-]+|[\s|·•,;:/-]+$/gu, '')
    .replace(/\s+/gu, ' ')
    .trim();
  return cleaned;
}

/**
 * True when a non-empty text consists solely of cookie-consent boilerplate
 * (leaving < 25 meaningful characters once stripped).
 */
export function isCookieConsentOnlyText(text: string | null | undefined): boolean {
  if (typeof text !== 'string') return false;
  const trimmed = text.replace(/\s+/gu, ' ').trim();
  if (!trimmed) return false;
  const stripped = stripCookieBoilerplateText(trimmed);
  if (stripped.length >= trimmed.length) return false;
  return stripped.length < 25;
}

/**
 * Detects empty/thin (`< 80` visible chars) or JS SPA shell HTML that needs
 * Crawl4AI SPA-safe rendering (`networkidle`, overlay & consent popup removal).
 */
export function isSpaShellHtml(html: string, visibleTextAfterCookieStrip: string): boolean {
  const len = visibleTextAfterCookieStrip.trim().length;
  if (len < SPA_THIN_VISIBLE_TEXT_THRESHOLD) return true;
  if (len < 200 && SPA_SHELL_MARKERS_RE.test(html)) return true;
  return false;
}
