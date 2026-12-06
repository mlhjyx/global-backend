import { createHash } from 'node:crypto';
import { getDomain } from 'tldts';
import { publicEvidenceSourceUrl } from '../adapters/page-evidence-blocks';
import { directoryContentScope, directoryMemberNodes } from './directory-member-groups';
import { directoryCardCountry } from './directory-card-country';
import type { DirectoryAddress } from './directory-address-contract';
import { extractDirectoryCardAddress, extractSecretariatAddressFingerprints } from './directory-card-address';
import {
  extractDirectoryCardContacts,
  extractSecretariatContactExclusions,
  type DirectoryCardChannel,
  type DirectoryCardContact,
} from './directory-card-contacts';
import { findAssociationDirectoryByDomain } from './association-directory-catalog';
import { validCompanyName } from './raw-source-provider-schema';
import { isContactFreeText } from './raw-source-provider-normalizer';
import { normalizeDomain } from './identity';
import {
  cleanDirectoryCardName, directoryCardWebsiteHost, isDirectoryCardNoiseEntry, normalizeDirectoryCardWebsiteDomain,
} from './directory-record-cleaner';

export const DIRECTORY_LISTING_SCHEMA = 'directory-listing/v1';
export const DIRECTORY_LISTING_PRODUCER = 'directory.parse_cards';

export function directoryCardEvidenceEnabled(): boolean {
  return process.env.DIRECTORY_CARD_EVIDENCE_ENABLED === '1';
}

export function directoryMemberContactAddressEnabled(): boolean {
  return process.env.DIRECTORY_MEMBER_CONTACT_ADDRESS_ENABLED === '1' && directoryCardEvidenceEnabled();
}

type HintFor = (anchor: Element) => { sourceUrl: string; targetUrl: string } | null | undefined;
type Category = 'distributor' | 'manufacturer' | 'service' | 'member';

export interface DirectoryCardEvidence {
  key: string;
  name: string;
  country?: string;
  category?: Category;
  countryBasis?: string;
  businessText?: string;
  websiteRejection?: 'website.malformed_protocol' | 'website.member_boundary' | 'website.ambiguous_domain';
  websiteUrl?: string;
  /** Safe href for the card's Markdown. Durable evidence uses the origin above. */
  websiteHref?: string;
  websiteBinding: 'none' | 'label' | 'company_name' | 'ambiguous';
  detailUrl?: string;
  address?: DirectoryAddress;
  contacts?: DirectoryCardContact[];
  channels?: DirectoryCardChannel[];
  detailRejection?: 'detail.contact_cap_exceeded' | 'detail.channel_cap_exceeded';
}

/** DOM-only facts that decide whether this page may use cards at all. */
export interface DirectoryListingCoverage {
  /** Distinct outside-site domains linked from the content area (header, footer and navigation excluded). */
  externalDomains: number;
  /** Of those, domains linked from inside a recognised card. */
  coveredDomains: number;
  /** Cards with a bound website. */
  boundCards: number;
  /** Member candidates without a usable name (no card made); `ctaOnlyCards` had only button or action-link text. */
  unnamedCards?: number;
  ctaOnlyCards?: number;
  /** Distinct names in other same-shaped lists on the page that no recognised card carries. */
  strayNamed?: number;
  /** Inspection stopped at the time budget; no cards are reported. */
  budgetExceeded?: true;
}

export interface DirectoryListingEvidence {
  version: typeof DIRECTORY_LISTING_SCHEMA;
  pageDigest: string;
  cards: DirectoryCardEvidence[];
  complete: boolean;
  nextUrl?: string;
  coverage: DirectoryListingCoverage;
}

export interface DirectoryCardTrace {
  readonly pageOrdinal: number;
  readonly method: 'deterministic' | 'model';
  readonly card?: DirectoryCardEvidence;
}

const NAME_MARKER = '[itemprop="name"],.company-name,.member-name,.member-title,.entry-title,.card-title';
const TITLE = NAME_MARKER + ',h1,h2,h3,h4,h5,h6,strong,b';
const TITLE_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'b']);
const NAME_MARKER_CLASSES = ['company-name', 'member-name', 'member-title', 'entry-title', 'card-title'];
/** `el.matches(TITLE)` without compiling a selector per call (hot path on large pages). */
function isTitle(el: Element) {
  return TITLE_TAGS.has(el.localName) || el.getAttribute('itemprop') === 'name' ||
    NAME_MARKER_CLASSES.some(token => el.classList.contains(token));
}
/** A heading or explicit name marker; inline bold text is not a card title. */
function isStructuralTitle(el: Element) {
  return /^h[1-6]$/u.test(el.localName) || el.getAttribute('itemprop') === 'name' ||
    NAME_MARKER_CLASSES.some(token => el.classList.contains(token));
}
const CATEGORY_TITLES = /^(?:(?:all|our) )?(?:distributors?|manufacturers?|suppliers?|service providers?|member categories|membership categories|categor(?:y|ies)|products? (?:and|&) services|directory|members|description|address|adresse|adres|endere[cç]o|contact(?: details| person)?|contato|representative|web ?site|webseite|web|url|homepage|ansprechpartner|über uns|about|phone|tel\.?|telephone|telefone?|telefoon|mob(?:ile|\.)?|fax|e-?mail|location|country|city|state|regions?|postcode|postal code|headquarters|products?|services?|sectors?|setor|industr(?:y|ies)|branche|kategorie|categorie|categoria|profile|overview|member(?:ship)? (?:type|level|tier|status)|type|role|brands?|capabilities|activities|specialt(?:y|ies)|(?:full|associate|affiliate|ordinary|honorary|network|industry|corporate|partner|gold|silver|bronze|platinum) (?:members?|partners?|associates?))$/iu;
const WEBSITE_LABEL = /^(?:(?:visit|view|open|go to) (?:(?:the|our|their) )?(?:web ?site|site|homepage|webpage)|(?:company |official )?(?:web ?site|webseite|homepage|site web|sitio web)|zur web(?:site|seite)|webseite besuchen|visitar (?:o )?site|visite o site|acessar (?:o )?site|acesse o site|bezoek (?:de )?website|naar (?:de )?website|bekijk (?:de )?website|visiter le site|visitar (?:el )?sitio(?: web)?)$/iu;
const TIER_SOLO = String.raw`(?:premium|gold|silver|bronze|platinum|diamond|vip|accredited|certified|verified|honorary|associate|affiliate|goud|zilver|platina|brons|ouro|prata|altın|gümüş|platin)`;
const TIER_MOD = String.raw`(?:${TIER_SOLO}|titanium|elite|plus|pro|basic|standard|essential|core|principal|premier|featured|founding|founder|charter|flagship|key|lead|leading|major|senior|registered|approved|official|corporate|institutional|individual|academic|ordinary|full|network|industry|strategic|global|national|regional|kern|hoofd|diamante|mantenedor|fundador|kurumsal)`;
const TIER_ROLE = String.raw`(?:members?|partners?|sponsors?|supporters?|patrons?|all(?:y|ies)|contributors?|associates?|affiliates?|mitglied(?:er)?|fördermitglied(?:er)?|hauptmitglied(?:er)?|premiummitglied(?:er)?|kernlid|lid|leden|hoofdsponsors?|membres?|partenaires?|commanditaires?|miembros?|socios?|sócios?|associad[oa]s?|parceiros?|patrocinador(?:es)?|üye(?:ler|si)?|destekçi(?:ler)?)`;
const TIER_BADGE = new RegExp(String.raw`^(?:${TIER_SOLO}|${TIER_ROLE}|${TIER_MOD}[\s/-]+${TIER_ROLE}|${TIER_ROLE}[\s/-]+${TIER_MOD}|(?:tier|level|stufe|nivel|nível)[\s/-]*(?:\d+|[ivx]+|[a-d]))$`, 'iu');
// Buttons and action links ("Ver Email", "Call", "Ver mais") are never a company's name.
const CTA_LABEL = new RegExp(String.raw`^(?:(?:view|see|show|send|open|get|ver|mostrar|enviar|abrir|acessar|voir|envoyer|afficher|zeigen|anzeigen|senden|bekijk|toon|stuur|g[öo]r|g[öo]ster|g[öo]nder)\s+(?:(?:an?|the|o|a|el|la|le|un|une|die|der|das|de|het|een|our|nosso|nuestro|notre)\s+)?)?` +
  String.raw`(?:e-?mails?|mail|correo(?:\s+electr[óo]nico)?|courriel|e-?posta|phones?(?:\s+number)?|telephone|tel\.?|telefone|tel[ée]fono|t[ée]l[ée]phone|telefon(?:nummer)?|telefoon(?:nummer)?|numbers?|n[uú]mero|contacts?|contato|contacto|kontakt|profiles?|perfil|profil|detail[s]?|detalhes|detalles|d[ée]tails?|more|mais|m[aá]s|plus|mehr|meer|messages?|mensagem|mensaje|nachricht|bericht|mesaj|site|sitio|map|mapa|karte|kaart|carte|directions|route|whatsapp|linkedin|facebook|instagram|x|twitter)` +
  String.raw`(?:\s+(?:us|me|info|now|agora|ahora|here|aqui|aqu[ií]|ici|hier|now))?$|^(?:call|ring|phone|email|mail|write|ligar|liga|llamar|llame|appeler|anrufen|bellen|ara(?:y[ıi]n)?)(?:\s+(?:us|me|now|agora|ahora|maintenant|jetzt|nu))?$`, 'iu');
// Action links and in-page or e-mail-protection links: their text is never a name.
const ACTION_LINK = /^\s*(?:(?:mailto|tel|callto|sms|whatsapp|javascript):|#)|\/cdn-cgi\/l\/email-protection/iu;
// Any dotted lower-case token (a URL label, a file name): not an ordinary name.
const DOTTED_TOKEN = /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\/?$/u;
// A company name spelled as a lower-case domain ("greenjobs.nl"): alphabetic last label, no www.
const DOMAIN_SHAPED = /^(?!www\.)[a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24}\/?$/u;
const IMAGE_FILE_EXTENSION = /\.(?:png|jpe?g|svg|webp|gif|eps|ai|tiff?|bmp|pdf)$/iu;
const OUTBOUND_PATH = /(?:^|\/)(?:redirect|out|go|url|exit|click|track|outbound|leave|away|jump)(?:[/.]|$)/iu;
const OUTBOUND_PARAMETER = /^(?:url|target|redirect|redirect_uri|destination|next|to|u|link|href|goto)$/iu;
const SHORT_LINK_DOMAINS = new Set(['bit.ly', 'tinyurl.com', 't.co', 'lnkd.in', 'ow.ly', 'buff.ly', 'linktr.ee', 't.ly', 'rb.gy', 'rebrand.ly']);
// The existing ACK projection accepts 100 digests per receipt. Continue with
// another range on the same response; never discard the tail of the DOM.
export const DIRECTORY_CARD_SEGMENT_SIZE = 100;
// Inspection is synchronous inside the fetch tool, so the page deadline cannot
// interrupt it. Past this budget the page reports no cards and the query uses
// the flag-off path.
export const DIRECTORY_CARD_INSPECTION_BUDGET_MS = 4_000;
const LEGAL_FORM = /\b(?:inc|ltd|limited|llc|llp|plc|corp(?:oration)?|co|company|gmbh|ag|se|kg|mbh|ug|e\.?\s?v|b\.?\s?v|n\.?\s?v|s\.?\s?a|s\.?\s?l|s\.?\s?r\.?\s?l|s\.?\s?p\.?\s?a|sas|sarl|oy|ab|as|a\/s|aps|pty|ltda|eireli|me|a\.?\s?ş|ltd\.?\s?şti)\.?$/iu;

class InspectionBudgetExceeded extends Error {}
const SLUG = /^[\p{Ll}\p{N}]+(?:[-_][\p{Ll}\p{N}]+)+$/u;

type ReadCard = {
  card: Omit<DirectoryCardEvidence, 'key'>;
  /** The name came from a title element rather than a link, image or plain text. */
  titled: boolean;
  /** Outside-site domains this card bound or found ambiguous. */
  linkDomains: string[];
  nameSource?: Element;
  owned?: (el: Element) => boolean;
  ownedElements?: Element[];
  modalAddressBlock?: Element;
  multiCompanyRow?: boolean;
};

export function directoryNameKey(name: string): string {
  return (cleanDirectoryCardName(name) ?? '').normalize('NFKC').toLowerCase();
}

function categoryFor(node: Element): Category | undefined {
  const tokens = (node.getAttribute('class') ?? '').split(/\s+/u);
  const explicit = node.getAttribute('data-category')?.trim().toLowerCase();
  const tag = explicit ?? tokens.find(token => token.startsWith('member_category-'))?.slice('member_category-'.length);
  if (tag === 'distributor' || tag === 'manufacturer' || tag === 'member') return tag;
  if (tag === 'service' || tag === 'service-provider') return 'service';
  return undefined;
}

function digest(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

// Attribute text (alt, title, aria-label) often names the design file rather
// than the organisation. Only recognisable production annotations are removed.
const ASSET_WORD = String.raw`(?:logo(?:t[iy]po|marca|type)?s?|wordmark|(?:brand\s*)?lock\s*-?\s*up)`;
const ASSET_MARKER = String.raw`(?:high\s*-?\s*res(?:olution)?|hi\s*-?\s*res|stacked|mono(?:chrome)?|rgb|cmyk|pantone|strap(?:line)?)`;
const ASSET_MODIFIER = String.raw`(?:${ASSET_MARKER}|horizontal|vertical|master|full\s*colou?r|colou?r|dark|light|blue|white|black|gr[ae]y|positive|negative|pos|neg|rev(?:ersed?)?|lc|tm|final|web|print|small|large|transparent|v\d{1,2}|\d{1,4}c?)`;
// The tail starts at an asset word or marker, so "Energy Blue logo" keeps "Blue"
// and "Witteveen + Bos" keeps "+", while "Logo+Strap" strips "+Strap".
const ASSET_TAIL = new RegExp(String.raw`[\s+,–—-]+(?:${ASSET_WORD}|${ASSET_MARKER})(?:[\s+,–—-]+(?:${ASSET_WORD}|${ASSET_MODIFIER}))*$`, 'iu');
const ASSET_LEFTOVER = new RegExp(String.raw`\b(?:${ASSET_WORD}|converted|cmyk|pantone|high\s*-?\s*resolution|hi\s*-?\s*res|strapline)\b`, 'iu');
const PLACEHOLDER = /^(?:image|img|photo|picture|pic|untitled|placeholder|banner|thumbnail|icon|avatar|logo|company|member|partner|client|organisation|organization|associate|featured(?: image)?|slide|graphic|default|dsc|screenshot|no image)(?:[\s-]*\d+)?$/iu;
// One dot-separated label of a design-file name.
const DESIGN_LABEL = new RegExp(String.raw`^(?:${ASSET_WORD}|${ASSET_MODIFIER}|image|img|photo|picture|pic|untitled|placeholder|banner|thumb(?:nail)?|icon|avatar|company|member|partner|client|sponsor|organi[sz]ation|associate|featured|slide|graphic|default|dsc|screenshot|copy|draft|new|old|edit(?:ed)?|crop(?:ped)?|scaled|resized?)$`, 'iu');

function fastOnlyLinkField(container: Element, anchor: Element): boolean {
  let nonActionAnchors = 0;
  let foreignImg = false;
  const textParts: string[] = [];
  const walk = (cur: Node) => {
    if (cur === anchor) return;
    if (cur.nodeType === 3) {
      textParts.push(cur.textContent ?? '');
      return;
    }
    if (cur.nodeType !== 1) return;
    const el = cur as Element;
    if (el.localName === 'li') {
      // Skip <li> that wraps only an action link (mailto:/tel:)
      let hasAction = false;
      let hasNonAction = false;
      const scanLi = (n: Element) => {
        if (n.localName === 'a' && n.hasAttribute('href')) {
          if (ACTION_LINK.test(n.getAttribute('href') ?? '')) hasAction = true;
          else hasNonAction = true;
        }
        for (const c of n.children) scanLi(c);
      };
      scanLi(el);
      if (hasAction && !hasNonAction) return;
    }
    if (el.localName === 'a' && el.hasAttribute('href')) {
      if (ACTION_LINK.test(el.getAttribute('href') ?? '')) return;
      nonActionAnchors += 1;
      return;
    }
    if (el.localName === 'img') {
      foreignImg = true;
      return;
    }
    for (const c of el.childNodes) walk(c);
  };
  if (container.contains(anchor)) nonActionAnchors += 1;
  walk(container);
  if (nonActionAnchors !== 1 || foreignImg) return false;
  const baselineText = textParts.join(' ').replace(/\s+/gu, ' ').trim();
  return !baselineText || /^(?:(?:official|company)\s+)?(?:web\s*site|webseite|site\s*web|sitio\s*web|web|site|homepage|url)\s*:?$/iu.test(baselineText);
}

function onlyLinkField(container: Element, anchor: Element, ignoreActionLinks = false) {
  if (ignoreActionLinks) return fastOnlyLinkField(container, anchor);
  if (container.querySelectorAll('a[href]').length !== 1) return false;
  if ([...container.querySelectorAll('img')].some(img => !anchor.contains(img))) return false;
  const remaining = (container.textContent ?? '').replace(anchor.textContent ?? '', '').trim();
  return !remaining || /^(?:(?:official|company)\s+)?(?:web\s*site|webseite|site\s*web|sitio\s*web|web|site|homepage|url)\s*:?$/iu.test(remaining);
}

/**
 * A title split by <br> often holds a brand line and the registered name
 * (`ASAsoft®<br>ASAsoft (Canada) Inc.`). Keep the one line with a legal form;
 * otherwise read the lines as one name.
 */
function titleText(el: Element, valid: (text: string) => string | undefined) {
  const flat = el.textContent?.replace(/\s+/gu, ' ').trim() ?? '';
  if (!el.getElementsByTagName('br').length) return flat;
  const lines: string[] = [''];
  const walk = (node: Node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) lines[lines.length - 1] += child.textContent ?? '';
      else if (child.nodeType === 1) {
        if ((child as Element).localName === 'br') lines.push('');
        else walk(child);
      }
    }
  };
  walk(el);
  const clean = lines.map(line => line.replace(/\s+/gu, ' ').trim()).filter(Boolean);
  const legal = clean.filter(line => valid(line) && LEGAL_FORM.test(line));
  return legal.length === 1 ? legal[0]! : clean.join(' ');
}

/** Text of the element's own text nodes up to the first line break: the first field of a plain list item. */
function directText(el: Element) {
  const parts: string[] = [];
  for (const child of el.childNodes) {
    if (child.nodeType === 1 && (child as Element).localName === 'br' && parts.join('').trim()) break;
    if (child.nodeType === 3) parts.push(child.textContent ?? '');
  }
  return parts.join(' ').replace(/\s+/gu, ' ').trim();
}

function shapeOf(el: Element, distinguishWidget = false) {
  if (distinguishWidget) {
    const widget = [...el.classList].find(token => /^elementor-widget-[a-z0-9_-]+$/iu.test(token));
    if (widget) return el.localName + '.' + widget;
  }
  return el.localName + '.' + ([...el.classList].find(token => /^[a-z][a-z_-]{1,40}$/iu.test(token)) ?? '');
}

const COOKIE_OR_CONSENT_FURNITURE =
  /(?:^|[-_\s])(?:cookie[-_]?(?:box|banner|bar|consent|modal|notice|popup|dialog|management)|cookiemanagement|waconcookiemanagement|cookiebot|optanon[-_]?alert|onetrust[-_]?(?:banner|consent)|borlabs[-_]?cookie|gdpr[-_]?(?:banner|modal|consent|notice|box))(?:$|[-_\s])/iu;
const SEMANTIC_CARD_ANCESTOR = '.e-loop-item,.type-member,.member-card,.directory-member,[data-member-id]';

function collectOwnedAndAllAnchors(
  node: Element,
  singleChild: Element | null,
  excluded: Set<Element>,
  members: Set<Element> | undefined,
  outer: Element | undefined,
): { ownedElements: Element[]; ownedSet: Set<Element>; allAnchors: Element[] } {
  const ownedElements: Element[] = [];
  const ownedSet = new Set<Element>();
  if (outer) ownedSet.add(outer);
  const allAnchors: Element[] = node.localName === 'a' && node.hasAttribute('href')
    ? [node]
    : outer ? [outer] : [];
  const isLiRoot = node.localName === 'li';

  const walk = (cur: Element, blockedAncestor: boolean, nestedLi: Element | null) => {
    for (const child of cur.children) {
      if (child.localName === 'a' && child.hasAttribute('href') && node.localName !== 'a') {
        allAnchors.push(child);
      }
      const nowBlocked =
        blockedAncestor ||
        excluded.has(child) ||
        Boolean(members?.has(child)) ||
        (child !== singleChild && (child.localName === 'article' || child.hasAttribute('data-member-id') || child.classList.contains('member-card')));
      const nextNestedLi = isLiRoot && child.localName === 'li' ? (nestedLi ?? child) : nestedLi;
      if (!nowBlocked) {
        if (!nextNestedLi) {
          ownedElements.push(child);
          ownedSet.add(child);
        } else if (child.localName === 'a' && child.hasAttribute('href') && onlyLinkField(nextNestedLi, child)) {
          ownedElements.push(child);
          ownedSet.add(child);
        }
      }
      walk(child, nowBlocked, nextNestedLi);
    }
  };
  walk(node, false, null);
  return { ownedElements, ownedSet, allAnchors };
}

function isExplicitTitleElement(el: Element): boolean {
  return el.getAttribute('itemprop') === 'name' ||
    NAME_MARKER_CLASSES.some(token => el.classList.contains(token)) ||
    (el.localName === 'strong' && Boolean(el.parentElement?.classList.contains('card-header')));
}

function fastClosestColumn(el: Element, stopAt: Element): Element | null {
  for (let cur: Element | null = el; cur && cur !== stopAt; cur = cur.parentElement) {
    if (cur.localName === 'td' || cur.getAttribute('role') === 'cell') return cur;
    const cls = cur.getAttribute('class') ?? '';
    if (cls && (cur.classList.contains('column') || cur.classList.contains('col') || /\bcol-/iu.test(cls))) {
      return cur;
    }
  }
  return null;
}

function fastClosestNestedBlock(el: Element, stopAt: Element): Element | null {
  for (let cur: Element | null = el; cur && cur !== stopAt; cur = cur.parentElement) {
    const t = cur.localName;
    if (t === 'li' || t === 'section' || t === 'article' || cur.classList.contains('card')) return cur;
  }
  return null;
}

function resolveOwnedBootstrapModal(node: Element, memberId: string | null): Element | undefined {
  if (memberId && /^\d+$/u.test(memberId)) {
    const byId = node.querySelector(`[id="memberProfileModal${memberId}"]`);
    if (byId) return byId;
  }
  for (const trigger of node.querySelectorAll('[data-bs-toggle="modal"][data-bs-target^="#"],[data-toggle="modal"][data-target^="#"]')) {
    const rawTarget = (trigger.getAttribute('data-bs-target') ?? trigger.getAttribute('data-target') ?? '').trim();
    const modalId = rawTarget.slice(1);
    if (!modalId || /["\\[\]]/u.test(modalId)) continue;
    const found = node.querySelector(`[id="${modalId}"]`);
    if (found) return found;
  }
  return undefined;
}

/** The children of the nearest common ancestor of `a` and `b` that lead to each of them, within `node`. */
function branchesUnder(node: Element, a: Element, b: Element) {
  if (a === b || a.contains(b) || b.contains(a)) return undefined;
  const towardA = new Map<Element, Element>();
  for (let child: Element = a; child !== node && child.parentElement; child = child.parentElement) {
    towardA.set(child.parentElement, child);
  }
  for (let child: Element = b; child !== node && child.parentElement; child = child.parentElement) {
    const toA = towardA.get(child.parentElement);
    if (toA) return { a: toA, b: child };
  }
  return undefined;
}

/** Runs only during inspection of an admitted response, before any text compression. */
export function inspectDirectoryListing(
  document: Document, pageUrl: string, hintFor: HintFor, budgetMs = DIRECTORY_CARD_INSPECTION_BUDGET_MS,
): DirectoryListingEvidence {
  const page = new URL(pageUrl);
  const sourceDomain = normalizeDomain(pageUrl) ?? '';
  const pageDigest = digest(document.documentElement?.outerHTML ?? document.toString());
  const directory = findAssociationDirectoryByDomain(sourceDomain);
  const entryPath = directory ? new URL(directory.directoryUrl).pathname.replace(/\/$/u, '') : undefined;
  const path = page.pathname.replace(/\/$/u, '');
  const suffix = entryPath !== undefined && path.startsWith(entryPath + '/') ? path.slice(entryPath.length) : '';
  const overlay = path === entryPath || /^\/page\/[1-9]\d{0,5}$/u.test(suffix) ? directory?.cardOverlay : undefined;
  const memberContactAddress = directoryMemberContactAddressEnabled();
  const scope = directoryContentScope(document);
  const { elements, excluded, dialogs } = scope;
  if (memberContactAddress) {
    for (const chrome of document.querySelectorAll(
      '[data-elementor-type="header"],[data-elementor-type="footer"],.elementor-location-header,.elementor-location-footer',
    )) {
      if (!chrome.querySelector('.member-card,.directory-member,[data-member-id]')) excluded.add(chrome);
    }
    for (const el of elements) {
      if (el.parentElement && excluded.has(el.parentElement)) {
        excluded.add(el);
        continue;
      }
      const tag = el.localName;
      if (tag === 'html' || tag === 'body' || tag === 'main') continue;
      const idAttr = el.id;
      const cls = el.getAttribute('class') ?? '';
      if ((idAttr && COOKIE_OR_CONSENT_FURNITURE.test(idAttr)) || (cls && COOKIE_OR_CONSENT_FURNITURE.test(cls))) {
        if (!el.querySelector('main,[role="main"],.member-card,.directory-member,[data-member-id]')) {
          excluded.add(el);
        }
      }
    }
  }
  const positions = new Map(elements.map((el, index) => [el, index]));
  const hints = new Map<Element, ReturnType<HintFor>>();
  const hintOf = (anchor: Element) => {
    if (!hints.has(anchor)) hints.set(anchor, hintFor(anchor));
    return hints.get(anchor);
  };
  const domains = new Map<string, string | null>();
  const websiteDomain = (href: string) => {
    if (!domains.has(href)) domains.set(href, normalizeDirectoryCardWebsiteDomain(href, sourceDomain));
    return domains.get(href)!;
  };
  const stopAt = Date.now() + budgetMs;
  const checkBudget = () => {
    if (Date.now() > stopAt) throw new InspectionBudgetExceeded();
  };

  const validated = new Map<string, string | undefined>();
  function validName(text: string) {
    if (validated.has(text)) return validated.get(text);
    const cleaned = cleanDirectoryCardName(text);
    const name = cleaned && validCompanyName(cleaned) && !CATEGORY_TITLES.test(cleaned) &&
      !WEBSITE_LABEL.test(cleaned) && !TIER_BADGE.test(cleaned) && !CTA_LABEL.test(cleaned) &&
      !/^(?:www\.|https?:)/iu.test(cleaned) && !DOTTED_TOKEN.test(cleaned) &&
      !isDirectoryCardNoiseEntry({ name: cleaned, sourceDirectoryDomain: sourceDomain }) ? cleaned : undefined;
    validated.set(text, name);
    return name;
  }
  /**
   * The same checks, for a name that is itself a lower-case domain. A design-file name
   * ("logo.final", "member.rgb") or a noise, short-link or directory host is not a company.
   */
  function domainShapedName(text: string | null | undefined) {
    const cleaned = cleanDirectoryCardName((text ?? '').replace(/\s+/gu, ' ').trim().replace(IMAGE_FILE_EXTENSION, ''))?.replace(/\/$/u, '');
    return cleaned && DOMAIN_SHAPED.test(cleaned) && validCompanyName(cleaned) &&
      !cleaned.split('.').some(label => DESIGN_LABEL.test(label)) && !SHORT_LINK_DOMAINS.has(cleaned) &&
      !isDirectoryCardNoiseEntry({ name: cleaned, domain: cleaned, sourceDirectoryDomain: sourceDomain }) ? cleaned : undefined;
  }
  // Why a member candidate produced no card; summarised on the page receipt.
  const unnamed = new Map<Element, 'cta_only' | 'no_name'>();
  function attributeCompanyName(raw: string | null): { name: string; removed: number } | undefined {
    if (!raw?.trim()) return undefined;
    const original = raw.normalize('NFKC').replace(/\s+/gu, ' ').trim();
    const hasStrap = /\+strap\b/iu.test(original);
    const words = original.replace(/_+/gu, ' ').replace(/\s+/gu, ' ').trim();
    let text = words
      .replace(/\.(?:png|jpe?g|svg|webp|gif|eps|ai|tiff?)$/iu, '')
      .replace(/\s*\[(?:converted|final|web|print|rgb|cmyk|\d+)\]\s*/giu, ' ')
      .replace(/\s*\(\d{1,2}\)\s*$/u, '')
      .replace(/^(?:the\s+)?(?:company\s+)?(?:logo(?:t[iy]po|marca)?|wordmark)(?:\s+(?:of|for|von|de|da|do|dos|das|du|van))?[\s:–—-]+/iu, '')
      .replace(/\s+/gu, ' ').trim();
    for (let tail = ASSET_TAIL.exec(text); tail; tail = ASSET_TAIL.exec(text)) text = text.slice(0, tail.index).trim();
    // A leading year is part of a file name ("2022 S&C - Logo"), never stripped from plain text.
    if (text !== words) text = text.replace(/^(?:19|20)\d{2}\s+(?=\p{L})/u, '');
    const name = validName(text);
    if (!name || ASSET_LEFTOVER.test(name) || PLACEHOLDER.test(name) || (hasStrap && /\bstrap\b/iu.test(name))) return undefined;
    return { name, removed: original.length - name.length };
  }
  /** alt and title: the cleaner of the two. Two different clean identities are unusable. */
  function imageCompanyName(img: Element): string | undefined {
    const names = [img.getAttribute('alt'), img.getAttribute('title')].map(attributeCompanyName)
      .filter((value): value is { name: string; removed: number } => !!value).sort((a, b) => a.removed - b.removed);
    const [best, other] = names;
    if (!best || !other || directoryNameKey(best.name) === directoryNameKey(other.name)) return best?.name;
    // A CMS title made from the file name ("action-renewables") spells the same identity as the
    // written alt ("Action Renewables"): keep the written one.
    const letters = (value: string) => directoryNameKey(value).replace(/[^\p{L}\p{N}]+/gu, '');
    if (letters(best.name) === letters(other.name)) return SLUG.test(best.name) ? other.name : best.name;
    return best.removed < other.removed ? best.name : undefined;
  }
  function readCard(node: Element, members?: Set<Element>): ReadCard | undefined {
    checkBudget();
    if (memberContactAddress && node.classList.contains('elementor-element') &&
        !node.matches(SEMANTIC_CARD_ANCESTOR) && node.parentElement?.closest(SEMANTIC_CARD_ANCESTOR)) {
      return undefined;
    }
    // The card's only child carrying all of its text is a layout wrapper, not another member.
    const onlyChild = node.children.length === 1 ? node.firstElementChild : null;
    const singleChild = onlyChild && (node.textContent ?? '').trim() === (onlyChild.textContent ?? '').trim()
      ? onlyChild : null;
    // A whole-card link around this card only (建议-5).
    const outer = node.parentElement?.localName === 'a' && node.parentElement.hasAttribute('href') &&
      node.parentElement.children.length === 1 && !excluded.has(node.parentElement) ? node.parentElement : undefined;
    const fastTree = memberContactAddress
      ? collectOwnedAndAllAnchors(node, singleChild, excluded, members, outer)
      : undefined;
    const owned = fastTree
      ? (el: Element) => fastTree.ownedSet.has(el)
      : (el: Element) => {
          if (el === outer) return true;
          if (excluded.has(el)) return false;
          for (let ancestor: Element | null = el; ancestor && ancestor !== node; ancestor = ancestor.parentElement) {
            if (members?.has(ancestor) || (ancestor !== singleChild && (ancestor.localName === 'article' ||
                ancestor.hasAttribute('data-member-id') || ancestor.classList.contains('member-card')))) return false;
            if (node.localName === 'li' && ancestor.localName === 'li' &&
                !(el.localName === 'a' && el.hasAttribute('href') && onlyLinkField(ancestor, el))) return false;
          }
          return true;
        };
    const cardHasImg = fastTree ? fastTree.ownedElements.some(e => e.localName === 'img') : true;
    const labelOf = (el: Element) => {
      const images = el.localName === 'img' ? [el] : cardHasImg ? [...el.getElementsByTagName('img')] : [];
      // Two different logos in one element: no single image speaks for it.
      const img = images.length > 1 && new Set(images.map(image => directoryNameKey(imageCompanyName(image) ?? ''))).size > 1
        ? undefined : images[0];
      const text = isTitle(el) ? titleText(el, validName) : el.textContent?.replace(/\s+/gu, ' ').trim();
      if (text) {
        if (img && TIER_BADGE.test(cleanDirectoryCardName(text) ?? text)) {
          const imgName = imageCompanyName(img);
          if (imgName) return imgName;
        }
        return text;
      }
      for (const value of [el.getAttribute('aria-label'), el.getAttribute('title')]) {
        const attribute = value?.replace(/\s+/gu, ' ').trim();
        if (!attribute) continue;
        if (WEBSITE_LABEL.test(attribute) || /^(?:https?:\/\/|www\.)\S+$|^[\w.-]+\.[a-z]{2,}\/?$/iu.test(attribute)) return attribute;
        if (img && TIER_BADGE.test(cleanDirectoryCardName(attribute) ?? attribute)) continue;
        const cleaned = attributeCompanyName(attribute)?.name;
        if (cleaned) return cleaned;
      }
      return (img && imageCompanyName(img)) || '';
    };
    const subtree = fastTree?.ownedElements;
    const headings = (subtree
      ? subtree.filter(el => isTitle(el))
      : [...node.querySelectorAll(TITLE)].filter(owned)
    ).filter(el => (checkBudget(), !dialogs.has(el)) && validName(labelOf(el)));
    // Prefer explicit card titles. Later headings often label the products or contact section.
    const titleSelector = NAME_MARKER + ',.card-header > strong';
    const explicitHeading = subtree
      ? headings.find(isExplicitTitleElement)
      : headings.find(el => el.matches(titleSelector));
    const heading = explicitHeading ?? headings[0];
    if (heading) {
      const identities = new Set<string>();
      for (const el of headings) {
        if (explicitHeading
          ? !(subtree ? isExplicitTitleElement(el) : el.matches(titleSelector))
          : el.localName !== heading.localName) continue;
        const peerName = validName(labelOf(el));
        if (peerName) identities.add(directoryNameKey(peerName));
        if (identities.size > 1) return undefined;
      }
    }
    const id = node.getAttribute('data-member-id');
    const modal = (overlay?.kind === 'mta_member_modal' && id && /^\d+$/u.test(id)
      ? node.querySelector(`[id="memberProfileModal${id}"]`) : undefined) ??
      (memberContactAddress && dialogs.size > 0 ? resolveOwnedBootstrapModal(node, id) : undefined);
    const modalField = (label: string) => modal ? [...modal.querySelectorAll('h2,h3,h4')].find(el =>
      el.textContent?.trim().toLowerCase() === label)?.parentElement : undefined;
    const allAnchors = fastTree
      ? fastTree.allAnchors
      : (node.localName === 'a' && node.hasAttribute('href') ? [node]
          : [...(outer ? [outer] : []), ...node.querySelectorAll('a[href]')]);
    const anchors = fastTree
      ? (node.localName === 'a' && node.hasAttribute('href') ? (owned(node) ? [node] : []) : [
          ...(outer ? [outer] : []),
          ...subtree!.filter(el => el.localName === 'a' && el.hasAttribute('href')),
        ])
      : allAnchors.filter(owned);
    if (node.localName === 'li' && (fastTree ? [...node.children].some(el => el.localName === 'ul' || el.localName === 'ol') || subtree!.some(el => el.localName === 'ul' || el.localName === 'ol') : node.querySelector('ul,ol')) &&
        (!heading || heading.localName === 'strong' || heading.localName === 'b') &&
        !anchors.some(a => a.closest('li') === node)) return undefined;
    const tableRow = node.localName === 'tr';
    const cells = tableRow ? [...node.children].filter(c => c.localName === 'td' || c.localName === 'th') : [];
    if (tableRow && !cells.some(c => c.localName === 'td')) return undefined;
    const headers = tableRow ? [...(node.closest('table')?.querySelectorAll('thead th, tr:first-child > th') ?? [])] : [];
    const nameIndex = headers.findIndex(h =>
      /^(?:(?:company|member|business|organisation|organization|firm)(?:\s+name)?|name|empresa|associad[oa]s?|mitglied(?:er)?|firma|bedrijf|naam)$/iu
        .test(h.textContent?.trim() ?? ''));
    const defaultIndex = cells.length > 1 && /^#?\d+[.)]?$/u.test(cells[0]?.textContent?.trim() ?? '') ? 1 : 0;
    const firstCell = cells[nameIndex < 0 ? defaultIndex : nameIndex];
    const rowName = firstCell && validName(directText(firstCell) || labelOf(firstCell));
    // The element the name was read from. Links in a separate branch must not carry another identity.
    let nameSource: Element | undefined = tableRow ? firstCell : heading;
    const fromElements = (elements: Element[], read: (el: Element) => string | undefined) => {
      for (const el of elements) {
        const value = read(el);
        if (value) { nameSource = el; return value; }
      }
      return undefined;
    };
    // An icon inside an outside link that is not a usable website (social, CDN, short link).
    const noiseLinked = (img: Element) => {
      const link = img.closest('a[href]');
      if (!link || !node.contains(link) || !/^(?:https?:)?\/\//iu.test(link.getAttribute('href')?.trim() ?? '')) return false;
      const target = URL.parse(hintOf(link)?.targetUrl ?? '');
      return !target || !websiteDomain(target.href);
    };
    // Only when no ordinary name exists: a domain-shaped name from data-name, a title element that
    // holds no link (link text stays a website label) or a logo's alt/title. Several different ones
    // are kept only if one matches the card's single outside-site link.
    const domainName = () => {
      const fields: Array<{ el?: Element; value?: string }> = [
        { value: domainShapedName(node.getAttribute('data-name')) },
        ...[...node.querySelectorAll(TITLE)].filter(el => owned(el) && !dialogs.has(el) && !el.closest('a[href]') &&
          !el.querySelector('a[href]')).map(el => ({ el, value: domainShapedName(el.textContent) })),
        ...images.filter(img => !noiseLinked(img)).flatMap(img => [img.getAttribute('alt'), img.getAttribute('title')]
          .map(raw => ({ el: img, value: domainShapedName(raw) }))),
      ].filter(field => field.value);
      const identities = new Map(fields.map(field => [directoryNameKey(field.value!), field]));
      let chosen = identities.size === 1 ? fields[0] : undefined;
      if (identities.size > 1) {
        const outside = new Set(nameAnchors.map(a => websiteDomain(URL.parse(hintOf(a)?.targetUrl ?? '')?.href ?? ''))
          .filter((domain): domain is string => !!domain).map(domain => getDomain(domain)));
        const site = outside.size === 1 ? [...outside][0] : undefined;
        chosen = site ? fields.find(field => getDomain(field.value!) === site) : undefined;
      }
      if (chosen?.el) nameSource = chosen.el;
      return chosen?.value;
    };
    const nameAnchors = anchors.filter(a => !ACTION_LINK.test(a.getAttribute('href') ?? ''));
    const images = (subtree
      ? subtree.filter(el => el.localName === 'img' && (el.hasAttribute('alt') || el.hasAttribute('title')))
      : [...node.querySelectorAll('img[alt],img[title]')]).filter(owned);
    const name = (tableRow ? rowName : heading ? validName(labelOf(heading)) :
      validName(node.getAttribute('data-name') ?? '') ??
      fromElements(nameAnchors, a => validName(labelOf(a))) ??
      fromElements(images, imageCompanyName) ??
      ((node.localName === 'li' || node.localName === 'td') ? validName(directText(node)) : undefined)) ??
      (tableRow ? undefined : domainName());
    if (!name) {
      const titleEls = subtree ? subtree.filter(isTitle) : [...node.querySelectorAll(TITLE)];
      const labels = [...anchors.map(a => ACTION_LINK.test(a.getAttribute('href') ?? '') ? 'mail' : labelOf(a)),
        ...titleEls.filter(owned).map(labelOf)];
      unnamed.set(node, labels.some(label => {
        const text = cleanDirectoryCardName(label) ?? label;
        return CTA_LABEL.test(text) || WEBSITE_LABEL.test(text);
      }) ? 'cta_only' : 'no_name');
      return undefined;
    }
    if (isDirectoryCardNoiseEntry({ name: name.replace(/^the\s+/iu, ''), sourceDirectoryDomain: sourceDomain })) return undefined;
    const titled = [heading, nameSource].some(el => !!el && isStructuralTitle(el as Element));
    // A logo read as the name shares its link with a differently named logo: no single owner (建议-3).
    const imageLink = (nameSource as Element | undefined)?.localName === 'img'
      ? (nameSource as Element).closest('a[href]') : null;
    if (imageLink && node.contains(imageLink) && new Set([...imageLink.getElementsByTagName('img')]
      .map(img => imageCompanyName(img)).filter((value): value is string => !!value).map(directoryNameKey)).size > 1) return undefined;
    const nameKey = directoryNameKey(name);
    // Another organisation in the link's branch, or a parallel column with its own content
    // (logo, text), owns that link. Prefer no binding to a binding across members.
    const foreignBranch = (anchor: Element) => {
      const split = nameSource && branchesUnder(node, anchor, nameSource);
      if (!split) return false;
      if (subtree) {
        const isMarker = (el: Element) => el.getAttribute('itemprop') === 'name' || NAME_MARKER_CLASSES.some(t => el.classList.contains(t));
        const inBranchEls = [split.a, ...subtree.filter(el => split.a.contains(el) && !anchor.contains(el) && owned(el))];
        for (const el of inBranchEls) {
          if (!isMarker(el)) continue;
          const n = validName(labelOf(el));
          if (n && directoryNameKey(n) !== nameKey) return true;
        }
        if (shapeOf(split.a, true) !== shapeOf(split.b, true)) return false;
        for (const el of inBranchEls) {
          if (!isTitle(el)) continue;
          const n = validName(labelOf(el));
          if (n && directoryNameKey(n) === nameKey) return false;
        }
        return inBranchEls.some(el => el.localName === 'img') || !fastOnlyLinkField(split.a, anchor);
      }
      const inBranch = (selector: string) => [split.a, ...split.a.querySelectorAll(selector)]
        .filter(el => el.matches(selector) && !anchor.contains(el) && owned(el));
      const names = (selector: string) => inBranch(selector).map(el => validName(labelOf(el)))
        .filter((value): value is string => !!value).map(directoryNameKey);
      if (names(NAME_MARKER).some(key => key !== nameKey)) return true;
      // Same-shaped siblings (columns) whose link side does not restate this name.
      if (shapeOf(split.a, memberContactAddress) !== shapeOf(split.b, memberContactAddress) || names(TITLE).includes(nameKey)) return false;
      return inBranch('img').length > 0 || !onlyLinkField(split.a, anchor, memberContactAddress);
    };
    const links = new Map<string, { url: string; href: string; basis: 'label' | 'company_name' }>();
    let websiteRejection: DirectoryCardEvidence['websiteRejection'] =
      allAnchors.some(a => !anchors.includes(a) && /^(?:https?:)?\/\//iu.test(a.getAttribute('href') ?? ''))
        ? 'website.member_boundary' : undefined;
    const column = (el: Element) => subtree ? fastClosestColumn(el, node) : el.closest('td,[class*="col-"],.column,.col,[role="cell"]');
    const nameColumn = heading && column(heading);
    const multiCompanyRow = cells.filter(c => c !== firstCell).some(c => !!c.querySelector(TITLE + ',img') ||
      (!!c.querySelector('a[href]') && !!directText(c)));

    const websiteBlock = modalField('website');
    if (websiteBlock && /\bhttps?(?:\/\/|:\/(?!\/)|:\/\/https?[:/])/iu.test(websiteBlock.textContent ?? '')) {
      websiteRejection = 'website.malformed_protocol';
    }
    // A reviewed overlay names the one field that holds this member's website.
    const reviewedModal = !!id && overlay?.kind === 'mta_member_modal';
    for (const anchor of anchors) {
      checkBudget();
      if (reviewedModal && (!websiteBlock || !websiteBlock.contains(anchor))) continue;
      const linkColumn = column(anchor);
      const headerLabel = tableRow && linkColumn ? headers[cells.indexOf(linkColumn)]?.textContent?.trim() ?? '' : '';
      if ((nameColumn && linkColumn && nameColumn !== linkColumn && nameColumn.parentElement === linkColumn.parentElement) ||
          (tableRow && linkColumn !== firstCell && (multiCompanyRow ||
            (!onlyLinkField(linkColumn ?? node, anchor)) ||
            /\b(?:parent|subsidiar|affiliate|partner|sponsor)\b/iu.test(headerLabel))) ||
          (!reviewedModal && foreignBranch(anchor))) {
        websiteRejection = 'website.member_boundary';
        continue;
      }
      // A nested block naming another organisation owns its own link.
      const block = subtree ? fastClosestNestedBlock(anchor, node) : anchor.closest('li,section,article,.card');
      if (block && block !== node && node.contains(block) && !block.contains(nameSource ?? node)) {
        const blockTitles = subtree
          ? subtree.filter(el => isTitle(el) && block.contains(el))
          : [...block.querySelectorAll(TITLE)];
        const blockHasOtherTitle = blockTitles.some(el => {
          if (anchor.contains(el) || !owned(el)) return false;
          const other = validName(labelOf(el));
          return !!other && directoryNameKey(other) !== nameKey;
        });
        const liOtherName = block.localName === 'li'
          ? validName((block.textContent ?? '').replace(anchor.textContent ?? '', ''))
          : undefined;
        if (blockHasOtherTitle || (liOtherName && directoryNameKey(liOtherName) !== nameKey)) {
          websiteRejection = 'website.member_boundary';
          continue;
        }
      }
      const href = anchor.getAttribute('href')?.trim() ?? '';
      if ((/^https?[:/]/iu.test(href) && !/^https?:\/\/[^/:]/iu.test(href)) ||
          /^https?:\/\/(?:https?[:/]|[^/]+\/https?:\/\/)/iu.test(href)) {
        websiteRejection = 'website.malformed_protocol';
        continue;
      }
      if (!/^(?:https?:)?\/\//iu.test(href)) continue;
      const hint = hintOf(anchor);
      const url = hint ? URL.parse(hint.targetUrl) : null;
      if (!url || OUTBOUND_PATH.test(url.pathname) || [...url.searchParams.keys()].some(key => OUTBOUND_PARAMETER.test(key))) continue;
      const domain = websiteDomain(url.href);
      if (!domain || SHORT_LINK_DOMAINS.has(domain)) continue;
      let label = labelOf(anchor);
      if (!label) {
        // Icon-only anchors sometimes have a separate label in the same
        // field (e.g. <span>Website</span><span><a>…</a></span>).
        for (let field = anchor.parentElement; field && field !== node && owned(field); field = field.parentElement) {
          if (field.querySelectorAll('a[href]').length !== 1) break;
          label = (field.textContent ?? '').trim();
          if (label) break;
        }
      }
      const wrapsName = !!nameSource && anchor !== nameSource && anchor.contains(nameSource);
      const basis = WEBSITE_LABEL.test(label) || normalizeDirectoryCardWebsiteDomain(label, sourceDomain) === domain
        ? 'label' : wrapsName || directoryNameKey(label) === directoryNameKey(name) ? 'company_name' : undefined;
      const hrefForModel = publicEvidenceSourceUrl(url.href);
      if (basis && hrefForModel) links.set(domain, { url: url.protocol + '//' + domain, href: hrefForModel, basis });
    }
    if (links.size > 1) websiteRejection = 'website.ambiguous_domain';
    const website = links.size === 1 ? links.values().next().value : undefined;
    const modalAddress = modalField('address') ?? undefined;
    if (memberContactAddress) {
      const ownedElements = subtree!;
      const businessText = ownedElements
        .filter(el => el.getAttribute('itemprop') === 'industry' || el.classList.contains('member-products') ||
          el.classList.contains('member-services') || el.hasAttribute('data-member-products'))
        .map(el => el.textContent?.replace(/\s+/gu, ' ').trim()).filter(isContactFreeText)
        .filter(value => value.length <= 240 && !/[<>@]/u.test(value)).slice(0, 3).join(' ');
      return {
        card: {
          name, ...(businessText ? { businessText } : {}), category: categoryFor(node),
          ...(website ? { websiteUrl: website.url, websiteHref: website.href } : {}),
          ...(websiteRejection ? { websiteRejection } : {}),
          websiteBinding: website?.basis ?? (links.size > 1 ? 'ambiguous' : 'none'),
        },
        titled,
        linkDomains: [...links.keys()],
        nameSource,
        owned,
        ownedElements,
        modalAddressBlock: modalAddress,
        multiCompanyRow: tableRow && multiCompanyRow,
      };
    }
    const place = directoryCardCountry(node, pageUrl, owned, modalAddress);
    const businessText = [...node.querySelectorAll('[itemprop="industry"],.member-products,.member-services,[data-member-products]')]
      .filter(owned).map(el => el.textContent?.replace(/\s+/gu, ' ').trim()).filter(isContactFreeText)
      .filter(value => value.length <= 240 && !/[<>@]/u.test(value)).slice(0, 3).join(' ');
    return { card: { name, ...(businessText ? { businessText } : {}), country: place?.country, countryBasis: place?.basis, category: categoryFor(node),
      ...(website ? { websiteUrl: website.url, websiteHref: website.href } : {}), ...(websiteRejection ? { websiteRejection } : {}),
      websiteBinding: website?.basis ?? (links.size > 1 ? 'ambiguous' : 'none') }, titled, linkDomains: [...links.keys()] };
  }
  const evaluated = new Map<Element, ReadCard | undefined>();
  const cardFor = (n: Element) => {
    if (!evaluated.has(n)) evaluated.set(n, readCard(n));
    return evaluated.get(n);
  };
  try {
    const { nodes: candidates, parents, stray } = directoryMemberNodes(scope, node => {
      const info = cardFor(node);
      const card = info?.card;
      const detailAnchors = info?.ownedElements
        ? info.ownedElements.filter(el => el.localName === 'a' && el.hasAttribute('href'))
        : (card && !card.websiteUrl ? [...node.querySelectorAll('a[href]')] : []);
      return { named: !!card, titled: !!info?.titled, detail: !!card && !card.websiteUrl && detailAnchors.some(a =>
        directoryNameKey(a.textContent ?? '') === directoryNameKey(card.name) && URL.parse(hintOf(a)?.targetUrl ?? '')?.origin === page.origin), linked: !!card?.websiteUrl, ambiguous: card?.websiteBinding === 'ambiguous' };
    }, overlay?.kind === 'bcas_member_category'
      ? 'article[class*="member_category-"],.type-member[class*="member_category-"]' : undefined);
    const members = new Set(candidates);
    const identified = new Set<Element>();
    const boundDomains = new Set<string>();
    const secretariatContacts = memberContactAddress ? extractSecretariatContactExclusions(elements, pageUrl) : undefined;
    const secretariatAddresses = memberContactAddress ? extractSecretariatAddressFingerprints(elements) : undefined;
    const catalogSingleCountry = directory?.internationalMembers === false && directory.countryIso !== 'EU'
      ? directory.countryIso
      : undefined;
    const cards = candidates.flatMap(n => {
      const info = parents.has(n) ? readCard(n, members) : cardFor(n);
      if (!info) return [];
      identified.add(n);
      if (info.card.websiteUrl || info.card.websiteBinding === 'ambiguous') info.linkDomains.forEach(domain => boundDomains.add(domain));
      let enrichedCard = info.card;
      if (memberContactAddress && info.owned) {
        checkBudget();
        const extractedContacts = info.multiCompanyRow ? undefined : extractDirectoryCardContacts({
          node: n,
          pageUrl,
          owned: info.owned,
          ownedElements: info.ownedElements,
          companyName: info.card.name,
          nameSource: info.nameSource,
          secretariat: secretariatContacts,
        });
        checkBudget();
        const extractedAddress = info.multiCompanyRow || extractedContacts?.rejection ? undefined : extractDirectoryCardAddress({
          node: n,
          pageUrl,
          owned: info.owned,
          ownedElements: info.ownedElements,
          companyName: info.card.name,
          modalAddressBlock: info.modalAddressBlock,
          phoneCountryHint: extractedContacts?.phoneCountryHint,
          catalogSingleCountry,
          secretariatFingerprints: secretariatAddresses,
        });
        const place = extractedAddress?.country
          ? { country: extractedAddress.country, basis: 'card_address' }
          : directoryCardCountry(n, pageUrl, info.owned, info.modalAddressBlock);
        const country = place?.country ?? extractedAddress?.country;
        const countryBasis = place?.basis;
        enrichedCard = {
          ...info.card,
          ...(country ? { country } : {}),
          ...(countryBasis ? { countryBasis } : {}),
          ...(extractedContacts?.detailUrl ? { detailUrl: extractedContacts.detailUrl } : {}),
          ...(extractedAddress ? { address: extractedAddress } : {}),
          ...(extractedContacts?.contacts.length ? { contacts: extractedContacts.contacts } : {}),
          ...(extractedContacts?.channels.length ? { channels: extractedContacts.channels } : {}),
          ...(extractedContacts?.rejection ? { detailRejection: extractedContacts.rejection } : {}),
        };
      }
      return [{ ...enrichedCard, key: digest(`${pageDigest}:${positions.get(n)}`) }];
    });
    // Named items of another list on the page that are not the recognised members (a larger
    // unlinked member list beside a few linked cards, a plain table beside a news block).
    const cardNames = new Set(cards.map(card => directoryNameKey(card.name)));
    const boundRootDomains = memberContactAddress
      ? new Set([...boundDomains].map(d => getDomain(d) ?? d))
      : undefined;
    const strayNamed = new Set(stray.flatMap(node => {
      const strayCard = cardFor(node)?.card;
      if (!strayCard?.name) return [];
      if (boundRootDomains && strayCard.websiteUrl) {
        const host = URL.parse(strayCard.websiteUrl)?.hostname;
        const root = host ? (getDomain(host) ?? host) : undefined;
        if (root && boundRootDomains.has(root)) return [];
      }
      return [strayCard.name];
    }).map(directoryNameKey).filter(key => !cardNames.has(key))).size;
    const next = document.querySelector('a[rel~="next"][href]');
    const candidate = next ? URL.parse(hintFor(next)?.targetUrl ?? '') : null;
    return {
      version: DIRECTORY_LISTING_SCHEMA,
      pageDigest,
      cards,
      complete: cards.length >= 2 && candidates.every(node => {
        if (identified.has(node)) return true;
        const heading = node.querySelector('.card-title,h1,h2,h3,h4,h5,h6');
        if (heading && isDirectoryCardNoiseEntry({ name: (heading.textContent ?? '').replace(/^the\s+/iu, ''), sourceDirectoryDomain: sourceDomain })) return true;
        return node.localName === 'li' && !!node.querySelector('ul,ol') &&
          ![...node.querySelectorAll('a[href]')].some(a => a.closest('li') === node);
      }),
      ...(candidate?.origin === page.origin && candidate.href !== page.href ? { nextUrl: candidate.href } : {}),
      coverage: { ...listingCoverage(cards, boundDomains),
        ...countUnnamed(candidates.filter(node => !identified.has(node))), ...(strayNamed ? { strayNamed } : {}) },
    };
  } catch (error) {
    if (!(error instanceof InspectionBudgetExceeded)) throw error;
    return {
      version: DIRECTORY_LISTING_SCHEMA, pageDigest, cards: [], complete: false,
      coverage: { externalDomains: 0, coveredDomains: 0, boundCards: 0, budgetExceeded: true },
    };
  }

  function countUnnamed(missed: Element[]) {
    const reasons = missed.map(node => unnamed.get(node)).filter(Boolean);
    return {
      ...(reasons.length ? { unnamedCards: reasons.length } : {}),
      ...(reasons.some(reason => reason === 'cta_only') ? { ctaOnlyCards: reasons.filter(reason => reason === 'cta_only').length } : {}),
    };
  }

  /**
   * Outside-site links in the content area, and how many of their domains a recognised card
   * binds (or holds among ambiguous links). Unbound links inside cards are not covered.
   * Counted per domain at host level; not counted when no card was found.
   */
  function listingCoverage(cards: DirectoryCardEvidence[], boundDomains: Set<string>): DirectoryListingCoverage {
    const domains = new Map<string, boolean>();
    const hosts = new Map<string, string | null>();
    const pageAnchors = memberContactAddress
      ? (cards.length ? elements.filter(el => el.localName === 'a' && el.hasAttribute('href')) : [])
      : (cards.length ? document.querySelectorAll('a[href]') : []);
    for (const anchor of pageAnchors) {
      const href = anchor.getAttribute('href')?.trim() ?? '';
      if (excluded.has(anchor) || !/^(?:https?:)?\/\//iu.test(href)) continue;
      checkBudget();
      const url = URL.parse(href, pageUrl);
      if (!url || OUTBOUND_PATH.test(url.pathname) || [...url.searchParams.keys()].some(key => OUTBOUND_PARAMETER.test(key))) continue;
      if (!hosts.has(url.hostname)) hosts.set(url.hostname, directoryCardWebsiteHost(url.hostname, sourceDomain));
      const domain = hosts.get(url.hostname);
      if (!domain || SHORT_LINK_DOMAINS.has(domain)) continue;
      domains.set(domain, boundDomains.has(domain));
    }
    return {
      externalDomains: domains.size,
      coveredDomains: [...domains.values()].filter(Boolean).length,
      boundCards: cards.filter(card => card.websiteUrl).length,
    };
  }
}

/**
 * Smallest share of the content area's outside-site domains that recognised cards must
 * contain before a page may use cards. Calibrated on the fixed pages (dev and seen sets):
 * every page at or above it scores no worse than the flag-off path.
 */
export const DIRECTORY_CARD_MIN_LINK_COVERAGE = 0.9;
/** Most model calls one incomplete page may take before the query uses the flag-off path. */
export const DIRECTORY_CARD_MAX_MODEL_SEGMENTS = 10;

export type DirectoryCardPageGate = {
  page: 'pass' | 'fail' | 'neutral';
  reason?: 'not_inspected' | 'inspection_budget' | 'no_cards' | 'no_bound_website' | 'low_coverage' | 'unselected_list' | 'segment_limit';
  cards: number;
  externalDomains: number;
  coveredDomains: number;
  boundCards: number;
  unnamedCards?: number;
  ctaOnlyCards?: number;
  strayNamed?: number;
};

/**
 * DOM only, before any model call. `neutral` pages carry nothing either path could use;
 * one `fail` anywhere in a query sends the whole query down the flag-off path.
 */
export function directoryCardPageGate(listing: DirectoryListingEvidence | undefined, textLength: number): DirectoryCardPageGate {
  const counts = {
    cards: listing?.cards.length ?? 0,
    externalDomains: listing?.coverage.externalDomains ?? 0,
    coveredDomains: listing?.coverage.coveredDomains ?? 0,
    boundCards: listing?.coverage.boundCards ?? 0,
    ...(listing?.coverage.unnamedCards ? { unnamedCards: listing.coverage.unnamedCards } : {}),
    ...(listing?.coverage.ctaOnlyCards ? { ctaOnlyCards: listing.coverage.ctaOnlyCards } : {}),
    ...(listing?.coverage.strayNamed ? { strayNamed: listing.coverage.strayNamed } : {}),
  };
  if (!listing) return { page: textLength < 200 ? 'neutral' : 'fail', ...(textLength < 200 ? {} : { reason: 'not_inspected' as const }), ...counts };
  if (listing.coverage.budgetExceeded) return { page: 'fail', reason: 'inspection_budget', ...counts };
  if (!counts.cards) return textLength < 200 ? { page: 'neutral', ...counts } : { page: 'fail', reason: 'no_cards', ...counts };
  if (!counts.boundCards) return { page: 'fail', reason: 'no_bound_website', ...counts };
  if (counts.coveredDomains < DIRECTORY_CARD_MIN_LINK_COVERAGE * counts.externalDomains) {
    return { page: 'fail', reason: 'low_coverage', ...counts };
  }
  if ((counts.strayNamed ?? 0) >= 5 && (counts.strayNamed ?? 0) > counts.cards / 10) {
    return { page: 'fail', reason: 'unselected_list', ...counts };
  }
  // An incomplete page is sent to the model segment by segment; repeated names split segments.
  if (!listing.complete && [...directoryCardSegments(listing)].length > DIRECTORY_CARD_MAX_MODEL_SEGMENTS) {
    return { page: 'fail', reason: 'segment_limit', ...counts };
  }
  return { page: 'pass', ...counts };
}

/** Public company fields only. Each line belongs to the immediately preceding card. */
export function directoryCardMarkdown(cards: readonly DirectoryCardEvidence[]) {
  return cards.map(card => [
    `## ${card.name}`, card.country, card.category, card.businessText,
    card.websiteUrl ? `[Website](${card.websiteHref ?? card.websiteUrl})` : undefined,
  ].filter(Boolean).join('\n')).join('\n\n');
}

export function *directoryCardSegments(listing: DirectoryListingEvidence) {
  let cards: DirectoryCardEvidence[] = [];
  const names = new Set<string>();
  let modelChars = 0;
  for (const card of listing.cards) {
    const name = directoryNameKey(card.name);
    const chars = listing.complete ? 0 : directoryCardMarkdown([card]).length + 2;
    if (cards.length && (cards.length >= DIRECTORY_CARD_SEGMENT_SIZE ||
        (!listing.complete && (names.has(name) || modelChars + chars > 24_000)))) {
      yield { ...listing, cards };
      cards = [];
      names.clear();
      modelChars = 0;
    }
    modelChars += chars;
    cards.push(card);
    names.add(name);
  }
  if (cards.length) yield { ...listing, cards };
}

export function bindDirectoryCard(
  listing: DirectoryListingEvidence | undefined, name: string,
): DirectoryCardEvidence | undefined {
  const key = directoryNameKey(name);
  if (!key) return undefined;
  const matches = listing?.cards.filter(card => directoryNameKey(card.name) === key);
  return matches?.length === 1 ? matches[0] : undefined;
}

export interface DirectoryListingProjection {
  schema: typeof DIRECTORY_LISTING_SCHEMA;
  producer: typeof DIRECTORY_LISTING_PRODUCER;
  method: 'deterministic' | 'model';
  pageDigest: string;
  cards: { key: string; digest: string; nameDigest: string; websiteDigest: string; detailDigest?: string }[];
}

export function directorySourcePageDigest(stableUrl: string): string {
  return digest(stableUrl);
}

export function projectDirectoryListing(
  listing: DirectoryListingEvidence, method: 'deterministic' | 'model',
): DirectoryListingProjection {
  return {
    schema: DIRECTORY_LISTING_SCHEMA,
    producer: DIRECTORY_LISTING_PRODUCER,
    method,
    pageDigest: listing.pageDigest,
    cards: listing.cards.map(({ key, name, websiteUrl, websiteBinding, country, category }) => ({
      key,
      digest: digest(JSON.stringify([key, name, websiteUrl, websiteBinding, country, category])),
      nameDigest: digest(JSON.stringify([key, name])),
      websiteDigest: digest(JSON.stringify([key, websiteUrl, websiteBinding])),
    })),
  };
}
