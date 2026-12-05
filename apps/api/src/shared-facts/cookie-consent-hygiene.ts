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
  /(?:^|[\s"'=_-])(?:cybotcookiebotdialog[a-z0-9]*|cookiebot[a-z0-9]*|usercentrics[a-z0-9]*|uc-center-container|uc-banner[a-z0-9]*|uc-overlay[a-z0-9]*|onetrust[a-z0-9]*|ot-sdk-container|ot-pc-container|cookie-?banner|cookie-?consent|cookie-?notice|cookie-?modal|cookie-?overlay|cookie-?popup|cookie-?dialog|cookie-?bar|cookie-?settings|cookie-?wall|cc-window|cc-banner|cmpbox[a-z0-9]*|borlabs-?cookie[a-z0-9]*|cmplz-cookiebanner[a-z0-9]*|complianz-?banner[a-z0-9]*|didomi-popup[a-z0-9]*|didomi-notice[a-z0-9]*|qc-cmp[a-z0-9]*|tarteaucitron[a-z0-9]*|klaro-?cookie[a-z0-9]*|cookielaw[a-z0-9]*|gdpr-?banner|gdpr-?cookie|consent-?banner|consent-?modal|consent-?overlay|consent-?popup|privacy-?banner)(?=$|[\s"'_-])/iu;

const OVERLAY_CONTAINER_TAGS = new Set(['div', 'section', 'aside', 'dialog', 'form']);

/** Max text size of a container we will auto-strip as a cookie overlay (protects against mislabeled root wrappers). */
const MAX_COOKIE_OVERLAY_INNER_HTML_CHARS = 30_000;
const PROTECTIVE_MAIN_TAGS = ['<main', '<article', '<h1'] as const;

const COOKIE_BOILERPLATE_CLAUSE_RE =
  /(?:powered\s+by\s+(?:cookiebot|usercentrics|onetrust|didomi|complianz|borlabs)|(?:this\s+(?:website|site)|we)\s+use(?:s)?\s+cookies\b[^.!?\n]{0,240}[.!?]?|(?:diese\s+(?:website|webseite|seite)|wir)\s+(?:verwendet|verwenden|nutzt|nutzen)\s+cookies\b[^.!?\n]{0,240}[.!?]?|(?:ce\s+site|nous)\s+utilis(?:e|ons)\s+des\s+cookies\b[^.!?\n]{0,240}[.!?]?|(?:questo\s+sito|utilizziamo)\s+(?:utilizza\s+)?cookie\b[^.!?\n]{0,240}[.!?]?|(?:este\s+sitio|utilizamos)\s+(?:utiliza\s+)?cookies\b[^.!?\n]{0,240}[.!?]?|(?:deze\s+website|wij)\s+gebruik(?:t|en)\s+cookies\b[^.!?\n]{0,240}[.!?]?|we\s+value\s+your\s+privacy\b[^.!?\n]{0,200}[.!?]?|wir\s+sch[äa]tzen\s+ihre\s+privatsph[äa]re\b[^.!?\n]{0,200}[.!?]?|consent\s+management\s+platform\b)/giu;

const COOKIE_BUTTON_PHRASE_RE =
  /\b(?:accept\s+all(?:\s+cookies)?|allow\s+all(?:\s+cookies)?|allow\s+selection|reject\s+all(?:\s+cookies)?|decline\s+all(?:\s+cookies)?|only\s+necessary(?:\s+cookies)?|necessary\s+cookies\s+only|essential\s+cookies\s+only|manage\s+(?:cookie\s+)?preferences|manage\s+cookies|cookie\s+settings|cookie\s+preferences|customize\s+cookies|privacy\s+preferences|save\s+preferences|alle\s+akzeptieren|alles\s+akzeptieren|alle\s+cookies\s+akzeptieren|alle\s+ablehnen|alles\s+ablehnen|nur\s+notwendige(?:\s+cookies)?|nur\s+essenzielle(?:\s+cookies)?|cookie-?einstellungen|datenschutz-?einstellungen|privatsph[äa]re-?einstellungen|auswahl\s+speichern|einstellungen\s+speichern|zustimmen\s+und\s+weiter|tout\s+accepter|accepter\s+tout|tout\s+refuser|param[èe]tres\s+des\s+cookies|accetta\s+tutti(?:\s+i\s+cookie)?|rifiuta\s+tutti|impostazioni\s+cookie|aceptar\s+todas(?:\s+las\s+cookies)?|rechazar\s+todas|configuraci[óo]n\s+de\s+cookies|alles\s+accepteren|alles\s+weigeren|cookie-?instellingen|cookies\s+accepteren|cookiebot|usercentrics|onetrust|borlabs\s+cookie)\b/giu;

const SPA_ROOT_IDS = [
  'id="root"',
  "id='root'",
  'id="app"',
  "id='app'",
  'id="__next"',
  "id='__next'",
  'id="__nuxt"',
  "id='__nuxt'",
  'id="svelte"',
  "id='svelte'",
  'id="gatsby-focus-wrapper"',
  "id='gatsby-focus-wrapper'",
  'id="ember-app"',
  "id='ember-app'",
  'id="mount"',
  "id='mount'",
] as const;

const SPA_GLOBAL_MARKERS = [
  '<app-root',
  'data-reactroot',
  'ng-version=',
  'window.__next_data__',
  'window.__nuxt__',
  'window.__initial_state__',
  'window.__apollo_state__',
] as const;

const NOSCRIPT_JS_REQUIRED_MARKERS = [
  'enable javascript',
  'javascript aktivieren',
  'javascript erforderlich',
  'javascript required',
  'javascript must be enabled',
  'browser does not support javascript',
] as const;

function hasProtectiveMainTag(innerHtml: string): boolean {
  const lower = innerHtml.toLowerCase();
  for (const tag of PROTECTIVE_MAIN_TAGS) {
    let pos = 0;
    while (pos < lower.length) {
      const idx = lower.indexOf(tag, pos);
      if (idx === -1) break;
      const after = lower[idx + tag.length];
      if (!after || after === '>' || after === '/' || after <= ' ') return true;
      pos = idx + tag.length;
    }
  }
  return false;
}

function parseOpenTagLinear(openTag: string): { tagName: string; attrs: string; selfClosing: boolean } | null {
  if (openTag.length < 3 || openTag[0] !== '<' || openTag[openTag.length - 1] !== '>') {
    return null;
  }
  const firstCode = openTag.charCodeAt(1);
  if (!((firstCode >= 97 && firstCode <= 122) || (firstCode >= 65 && firstCode <= 90))) {
    return null;
  }
  let nameEnd = 2;
  while (nameEnd < openTag.length - 1) {
    const code = openTag.charCodeAt(nameEnd);
    if (
      (code >= 97 && code <= 122) ||
      (code >= 65 && code <= 90) ||
      (code >= 48 && code <= 57)
    ) {
      nameEnd += 1;
    } else {
      break;
    }
  }
  const delimiter = openTag[nameEnd];
  if (delimiter !== '>' && delimiter !== '/' && delimiter! > ' ') {
    return null;
  }
  const selfClosing = openTag[openTag.length - 2] === '/';
  const attrEnd = selfClosing ? openTag.length - 2 : openTag.length - 1;
  return {
    tagName: openTag.slice(1, nameEnd).toLowerCase(),
    attrs: openTag.slice(nameEnd, attrEnd),
    selfClosing,
  };
}

function trimCookieEdgePunctuation(input: string): string {
  const leading = '|·•.,;:/-';
  const trailing = '|·•,;:/-';
  let start = 0;
  let end = input.length;
  while (start < end && (input[start]! <= ' ' || leading.includes(input[start]!))) {
    start += 1;
  }
  while (end > start && (input[end - 1]! <= ' ' || trailing.includes(input[end - 1]!))) {
    end -= 1;
  }
  return input.slice(start, end);
}

export function hasSpaShellMarkerLinear(html: string): boolean {
  const lower = html.toLowerCase();
  for (const marker of SPA_GLOBAL_MARKERS) {
    if (lower.includes(marker)) return true;
  }
  for (const rootId of SPA_ROOT_IDS) {
    if (lower.includes(rootId)) return true;
  }
  let pos = 0;
  while (pos < lower.length) {
    const nsStart = lower.indexOf('<noscript', pos);
    if (nsStart === -1) break;
    const nsOpenEnd = lower.indexOf('>', nsStart + 9);
    if (nsOpenEnd === -1) break;
    const snippet = lower.slice(nsOpenEnd + 1, Math.min(lower.length, nsOpenEnd + 401));
    if (NOSCRIPT_JS_REQUIRED_MARKERS.some((phrase) => snippet.includes(phrase))) {
      return true;
    }
    pos = nsOpenEnd + 1;
  }
  return false;
}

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
    const parsedTag = parseOpenTagLinear(openTag);
    if (!parsedTag) {
      out.push(html.slice(cursor, gt + 1));
      cursor = gt + 1;
      continue;
    }
    const { tagName, attrs, selfClosing } = parsedTag;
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
        if (afterOpen && (afterOpen <= ' ' || afterOpen === '>' || afterOpen === '/') && html[openEnd - 1] !== '/') {
          depth += 1;
        }
        scan = openEnd + 1;
      } else {
        const afterClose = lower[nextClose + closeNeedle.length];
        const closeEnd = html.indexOf('>', nextClose + closeNeedle.length);
        if (closeEnd === -1) break;
        if (afterClose && (afterClose <= ' ' || afterClose === '>')) {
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
    if (hasProtectiveMainTag(innerHtml)) {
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
  const stripped = text
    .replace(COOKIE_BOILERPLATE_CLAUSE_RE, ' ')
    .replace(COOKIE_BUTTON_PHRASE_RE, ' ')
    .replace(/\s+[|·•/-]+\s+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  return trimCookieEdgePunctuation(stripped).replace(/\s+/gu, ' ').trim();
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
  if (len < 200 && hasSpaShellMarkerLinear(html)) return true;
  return false;
}
