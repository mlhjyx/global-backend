import { createHash } from 'node:crypto';
import { getDomain } from 'tldts';
import { publicEvidenceSourceUrl } from '../adapters/page-evidence-blocks';
import { directoryContentScope, directoryMemberNodes } from './directory-member-groups';
import { normalizeCountryValue } from './company-normalization';
import { directoryCardCountry } from './directory-card-country';
import { buildDomDeobfuscationContext } from './email-deobfuscation';
import { findAssociationDirectoryByDomain } from './association-directory-catalog';
import { validCompanyName } from './raw-source-provider-schema';
import { isContactFreeText } from './raw-source-provider-normalizer';
import { normalizeDomain } from './identity';
import { cleanDirectoryCardName, directoryCardWebsiteHost, isDirectoryCardNoiseEntry, normalizeDirectoryCardWebsiteDomain } from './directory-record-cleaner';
import type { DirectoryAddress } from './directory-address-contract';
import {
  extractDirectoryCardAddressWithContext,
  extractSecretariatAddressFingerprints,
  type ParseDirectoryCardAddressOptions,
} from './directory-card-address';
import {
  extractDirectoryCardContacts, extractSecretariatContactExclusions,
  type DirectoryCardChannel, type DirectoryCardContact,
} from './directory-card-contacts';

export const DIRECTORY_LISTING_SCHEMA = 'directory-listing/v1';
export const DIRECTORY_LISTING_PRODUCER = 'directory.parse_cards';

export function directoryCardEvidenceEnabled(): boolean {
  return process.env.DIRECTORY_CARD_EVIDENCE_ENABLED === '1';
}

export function directoryMemberContactAddressEnabled(): boolean {
  return directoryCardEvidenceEnabled() && process.env.DIRECTORY_MEMBER_CONTACT_ADDRESS_ENABLED === '1';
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
  detailRejection?:
    | 'detail.contact_cap_exceeded'
    | 'detail.channel_cap_exceeded'
    | 'detail.budget_exceeded'
    | 'detail.extraction_error';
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

export interface DirectoryCardAddressRefinementContext {
  readonly rawCandidate: string;
  readonly parseOptions: ParseDirectoryCardAddressOptions;
  readonly secretariatFingerprints?: ReadonlySet<string>;
}

const cardAddressRefinementContexts = new WeakMap<DirectoryCardEvidence, DirectoryCardAddressRefinementContext>();

export function getDirectoryCardAddressRefinementContext(
  card: DirectoryCardEvidence,
): DirectoryCardAddressRefinementContext | undefined {
  return cardAddressRefinementContexts.get(card);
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
const WEBSITE_LABEL = /^(?:(?:visit|view|open|go to) (?:(?:the|our|their) )?(?:web ?site|site|homepage|webpage)|(?:company |official )?(?:web ?site|webseite|homepage|site web|sitio web)|zur (?:\d+\.?\s+)?web(?:site|seite)|webseite besuchen|visitar (?:o )?site|visite o site|acessar (?:o )?site|acesse o site|bezoek (?:de )?website|naar (?:de )?website|bekijk (?:de )?website|visiter le site|visitar (?:el )?sitio(?: web)?)$/iu;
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
// Separate budget for in-card contact & address extraction after recognition completes;
// exceeding it skips remaining card details without discarding recognised cards.
export const DIRECTORY_CARD_DETAIL_BUDGET_MS = 2_000;
// Per-card ceiling inside Stage 2 so one slow/pathological card cannot starve later cards.
export const DIRECTORY_CARD_SINGLE_DETAIL_BUDGET_MS = 250;
const LEGAL_FORM = /\b(?:inc|ltd|limited|llc|llp|plc|corp(?:oration)?|co|company|gmbh|ag|se|kg|mbh|ug|e\.?\s?v|b\.?\s?v|n\.?\s?v|s\.?\s?a|s\.?\s?l|s\.?\s?r\.?\s?l|s\.?\s?p\.?\s?a|sas|sarl|oy|ab|as|a\/s|aps|pty|ltda|eireli|me|a\.?\s?ş|ltd\.?\s?şti)\.?$/iu;
const FOREIGN_ENTITY_HEADING_RE =
  /^(?:parent\s+(?:company|organisation|organization|firm|group)|ultimate\s+parent|holding\s+company|subsidiar(?:y|ies)|sister\s+company|group\s+compan(?:y|ies)|affiliated?\s+(?:company|companies|with)|partner(?:\s+company|\s+organisation|\s+organization)?s?|sponsored\s+by|represented\s+by|(?:exclusive\s+(?:[\p{L}]+\s+){0,2})?(?:distributor|agent|representative|dealer|reseller|stockist|importer)\s+for|supplier\s+to|(?:general)?vertretung\s+f[üu]r|vertrieb\s+f[üu]r|repr[ée]sentant(?:\s+exclusif)?\s+(?:de|du|d'|pour)|distributeur(?:\s+exclusif)?\s+(?:de|du|d'|pour)|distributore(?:\s+esclusivo)?\s+(?:di|per)|rappresentante(?:\s+esclusivo)?\s+(?:di|per)|distribuidor(?:\s+exclusivo)?\s+(?:de|para)|on\s+behalf\s+of|issued\s+by|prepared\s+by|distributed\s+by|press\s+(?:contact|enquiries|inquiries|office|release)|media\s+(?:contact|enquiries|inquiries|relations)|pr\s+(?:agency|contact|enquiries)|muttergesellschaft|tochtergesellschaft|partnerunternehmen)(?:\b|\s*[:\-–—])/iu;
const FOREIGN_ENTITY_INLINE_PREFIX_RE =
  /^(?:(?:on\s+behalf\s+of|issued\s+by|prepared\s+by|distributed\s+by|parent\s+company|subsidiary)\s*[:\-–—]\s*|(?:exclusive\s+(?:[\p{L}]+\s+){0,2})?(?:agent|distributor|representative|dealer|reseller|stockist|importer)\s+for\s+|supplier\s+to\s+|(?:general)?vertretung\s+f[üu]r\s+|vertrieb\s+f[üu]r\s+|repr[ée]sentant(?:\s+exclusif)?\s+(?:de|du|d'|pour)\s+|distributeur(?:\s+exclusif)?\s+(?:de|du|d'|pour)\s+|distributore(?:\s+esclusivo)?\s+(?:di|per)\s+|rappresentante(?:\s+esclusivo)?\s+(?:di|per)\s+|distribuidor(?:\s+exclusivo)?\s+(?:de|para)\s+)([^,.\n]{3,80})/iu;

class InspectionBudgetExceeded extends Error {}
class DetailBudgetExceeded extends Error {}

/** Match a non-link location subheading like "Sakarya / Türkiye" so it is not mistaken for a second company title. */
function isLocationSlashHeading(text: string): boolean {
  const m = /^([\p{L}][\p{L}\s.'’-]{1,36}?)\s*\/\s*([\p{L}\s]{3,24})$/u.exec(text.trim());
  if (!m) return false;
  const left = m[1]!.trim();
  const right = m[2]!.trim();
  if (LEGAL_FORM.test(left) || left.split(/\s+/u).length > 3) return false;
  if (/^(?:t[üu]rkiye|turkey|turkiye)$/iu.test(right)) return true;
  return Boolean(normalizeCountryValue(right));
}
const SLUG = /^[\p{Ll}\p{N}]+(?:[-_][\p{Ll}\p{N}]+)+$/u;

type DetailContext = {
  owned: (el: Element) => boolean;
  singleChild: Element | null;
  ownedAnchors: Element[];
  nameSource?: Element;
  modalAddressBlock?: Element;
  multiCompanyRow: boolean;
  tableRow: boolean;
  cells: Element[];
  headers: Element[];
  boundSiteDomain?: string;
  nameKey: string;
  labelOf: (el: Element) => string;
};

const CONTACT_COL_GENERIC_TOKENS = new Set([
  'ltd', 'limited', 'inc', 'llc', 'llp', 'plc', 'corp', 'corporation', 'gmbh', 'mbh', 'ohg',
  'sarl', 'sas', 'sasu', 'spa', 'srl', 'sti', 'san', 'tic', 'sanayi', 'ticaret', 've', 'dis',
  'as', 'ag', 'se', 'bv', 'nv', 'co', 'company', 'group', 'grup', 'holding', 'holdings',
  'international', 'global', 'the', 'and', 'for', 'of', 'makina', 'makine', 'muhendislik',
  'endustri', 'otomotiv', 'teknoloji', 'elektrik', 'elektronik', 'metal', 'plastik', 'celik', 'insaat',
]);

function foldAffinityText(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[İIı]/gu, 'i')
    .replace(/[Şş]/gu, 's')
    .replace(/[Ğğ]/gu, 'g')
    .replace(/[Üü]/gu, 'u')
    .replace(/[Öö]/gu, 'o')
    .replace(/[Çç]/gu, 'c')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase();
}

function hasContactColumnNameDomainAffinity(
  companyName: string,
  websiteUrl: string,
  boilerplateTokens: ReadonlySet<string>,
): boolean {
  const host = URL.parse(websiteUrl)?.hostname?.toLowerCase().replace(/^www\./u, '');
  if (!host) return false;
  const hostLabel = (host.split('.')[0] ?? '').replace(/[^a-z0-9]/gu, '');
  if (hostLabel.length < 2) return false;
  const folded = foldAffinityText(companyName);
  const rawTokens = folded.split(/[^a-z0-9]+/u).filter(Boolean);
  const distinctive = rawTokens.filter(
    (tok, idx) =>
      (tok.length >= 3 || (idx === 0 && tok.length >= 2)) &&
      !CONTACT_COL_GENERIC_TOKENS.has(tok) &&
      !boilerplateTokens.has(tok),
  );
  if (distinctive.some(tok => hostLabel.includes(tok) || (hostLabel.length >= 4 && tok.includes(hostLabel)))) {
    return true;
  }
  const joinedDistinct = distinctive.slice(0, 3).join('');
  if (joinedDistinct.length >= 3 && (hostLabel.includes(joinedDistinct) || (hostLabel.length >= 4 && joinedDistinct.includes(hostLabel)))) {
    return true;
  }
  const acronym2 = rawTokens.slice(0, 2).map(t => t[0]!).join('');
  const acronym3 = rawTokens.slice(0, 3).map(t => t[0]!).join('');
  const acronym4 = rawTokens.slice(0, 4).map(t => t[0]!).join('');
  if (
    (acronym3.length === 3 && hostLabel.startsWith(acronym3)) ||
    (acronym4.length === 4 && hostLabel.startsWith(acronym4)) ||
    (acronym2.length === 2 && rawTokens[0]!.length <= 2 && rawTokens[1]!.length <= 2 && hostLabel.startsWith(acronym2))
  ) {
    return true;
  }
  return false;
}

type ReadCard = {
  card: Omit<DirectoryCardEvidence, 'key'>;
  /** The name came from a title element rather than a link, image or plain text. */
  titled: boolean;
  /** Outside-site domains this card bound or found ambiguous. */
  linkDomains: string[];
  /** True when the bound website came from the sibling Contact-column foreignBranch release. */
  contactColWebsite?: boolean;
  detailContext?: DetailContext;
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

function onlyLinkField(container: Element, anchor: Element) {
  if (container.querySelectorAll('a[href]').length !== 1) return false;
  if ([...container.querySelectorAll('img')].some(img => !anchor.contains(img))) return false;
  const remaining = (container.textContent ?? '').replace(anchor.textContent ?? '', '').trim();
  return !remaining || /^(?:(?:official|company)\s+)?(?:web\s*site|webseite|site\s*web|sitio\s*web|web|site|homepage|url)\s*:?$/iu.test(remaining);
}

const BLOCK_BREAK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section',
  'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
]);
const SKIP_LABEL_TAGS = new Set(['script', 'style', 'noscript', 'template']);

/** Read element text while turning <br> and block-level boundaries into spaces so multi-line names do not glue together. */
function spacedText(el: Element): string {
  if (!el.firstElementChild) return el.textContent?.replace(/\s+/gu, ' ').trim() ?? '';
  const parts: string[] = [];
  const walk = (node: Node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) {
        parts.push(child.textContent ?? '');
      } else if (child.nodeType === 1) {
        const childEl = child as Element;
        const tag = childEl.localName;
        if (SKIP_LABEL_TAGS.has(tag)) continue;
        if (tag === 'br') {
          parts.push(' ');
        } else if (BLOCK_BREAK_TAGS.has(tag)) {
          parts.push(' ');
          walk(childEl);
          parts.push(' ');
        } else {
          walk(childEl);
        }
      }
    }
  };
  walk(el);
  return parts.join('').replace(/\s+/gu, ' ').trim();
}

/**
 * A title split by <br> often holds a brand line and the registered name
 * (`ASAsoft®<br>ASAsoft (Canada) Inc.`). Keep the one line with a legal form;
 * otherwise read the lines as one name.
 */
function titleText(el: Element, valid: (text: string) => string | undefined) {
  const flat = spacedText(el);
  if (!el.getElementsByTagName('br').length) return flat;
  const lines: string[] = [''];
  const walk = (node: Node) => {
    for (const child of node.childNodes) {
      if (child.nodeType === 3) lines[lines.length - 1] += child.textContent ?? '';
      else if (child.nodeType === 1) {
        const childEl = child as Element;
        const tag = childEl.localName;
        if (SKIP_LABEL_TAGS.has(tag)) continue;
        if (tag === 'br') lines.push('');
        else if (BLOCK_BREAK_TAGS.has(tag)) {
          lines.push('');
          walk(childEl);
          lines.push('');
        } else walk(childEl);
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

function shapeOf(el: Element) {
  return el.localName + '.' + ([...el.classList].find(token => /^[a-z][a-z_-]{1,40}$/iu.test(token)) ?? '');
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
  document: Document,
  pageUrl: string,
  hintFor: HintFor,
  budgetMs = DIRECTORY_CARD_INSPECTION_BUDGET_MS,
  detailBudgetMs = DIRECTORY_CARD_DETAIL_BUDGET_MS,
  singleCardDetailBudgetMs = DIRECTORY_CARD_SINGLE_DETAIL_BUDGET_MS,
): DirectoryListingEvidence {
  const page = new URL(pageUrl);
  const sourceDomain = normalizeDomain(pageUrl) ?? '';
  const pageDigest = digest(document.documentElement?.outerHTML ?? document.toString());
  const directory = findAssociationDirectoryByDomain(sourceDomain);
  const entryPath = directory ? new URL(directory.directoryUrl).pathname.replace(/\/$/u, '') : undefined;
  const path = page.pathname.replace(/\/$/u, '');
  const suffix = entryPath !== undefined && path.startsWith(entryPath + '/') ? path.slice(entryPath.length) : '';
  const overlay = path === entryPath || /^\/page\/[1-9]\d{0,5}$/u.test(suffix) ? directory?.cardOverlay : undefined;
  const scope = directoryContentScope(document);
  const { elements, excluded, dialogs } = scope;
  const memberContactAddress = directoryMemberContactAddressEnabled();
  const catalogSingleCountry: string | null = directory?.internationalMembers === false && directory.countryIso !== 'EU'
    ? directory.countryIso
    : null;
  const resolveDetailModalAddressBlock = (node: Element, ownedElements?: readonly Element[]) => {
    const trigger = ownedElements?.find(el =>
      el.getAttribute('data-bs-toggle') === 'modal' || el.getAttribute('data-toggle') === 'modal');
    const rawTarget = trigger?.getAttribute('data-bs-target') ?? trigger?.getAttribute('data-target');
    const modalId = rawTarget?.startsWith('#') ? rawTarget.slice(1).trim() : '';
    const detailModal = modalId && !/["'\\\r\n]/u.test(modalId) ? node.querySelector(`[id="${modalId}"]`) : null;
    if (!detailModal) return undefined;
    for (let el = detailModal.firstElementChild; el; el = el.nextElementSibling) {
      const headings = /^h[2-4]$/u.test(el.localName) ? [el] : [...el.querySelectorAll('h2,h3,h4')];
      const match = headings.find(h => /^(?:address|adresse|anschrift|adres|endere[cç]o)$/iu.test(h.textContent?.trim() ?? ''));
      if (match?.parentElement) return match.parentElement;
    }
    return undefined;
  };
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
    // The card's only child carrying all of its text is a layout wrapper, not another member.
    const onlyChild = node.children.length === 1 ? node.firstElementChild : null;
    const singleChild = onlyChild && (node.textContent ?? '').trim() === (onlyChild.textContent ?? '').trim()
      ? onlyChild : null;
    // A whole-card link around this card only (建议-5).
    const outer = node.parentElement?.localName === 'a' && node.parentElement.hasAttribute('href') &&
      node.parentElement.children.length === 1 && !excluded.has(node.parentElement) ? node.parentElement : undefined;
    const owned = (el: Element) => {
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
    const labelOf = (el: Element) => {
      const images = el.localName === 'img' ? [el] : [...el.getElementsByTagName('img')];
      // Two different logos in one element: no single image speaks for it.
      const img = images.length > 1 && new Set(images.map(image => directoryNameKey(imageCompanyName(image) ?? ''))).size > 1
        ? undefined : images[0];
      const text = isTitle(el) ? titleText(el, validName) : spacedText(el);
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
    let allyTitleEl: Element | undefined;
    const rawHeadings: Array<{ el: Element; lbl: string }> = [];
    let hasSlashHeading = false;
    for (const el of node.querySelectorAll(TITLE)) {
      checkBudget();
      if (!owned(el) || dialogs.has(el)) continue;
      const lbl = labelOf(el);
      if (validName(lbl)) {
        rawHeadings.push({ el, lbl });
        if (!hasSlashHeading && lbl.includes('/') && !el.querySelector('a[href]') && isLocationSlashHeading(lbl)) {
          hasSlashHeading = true;
        }
      } else if (!allyTitleEl && lbl.length > 0 && lbl.length <= 12 && /^ally$/iu.test(cleanDirectoryCardName(lbl) ?? '')) {
        allyTitleEl = el;
      }
    }
    let headings: Element[];
    if (!hasSlashHeading) {
      headings = rawHeadings.map(h => h.el);
    } else {
      const hasNonSlashHeading = rawHeadings.some(({ el, lbl }) =>
        !lbl.includes('/') || Boolean(el.querySelector('a[href]')) || !isLocationSlashHeading(lbl),
      );
      if (hasNonSlashHeading) {
        headings = rawHeadings
          .filter(({ el, lbl }) => !lbl.includes('/') || Boolean(el.querySelector('a[href]')) || !isLocationSlashHeading(lbl))
          .map(h => h.el);
      } else {
        const quickAnchors = (node.localName === 'a' && node.hasAttribute('href') ? [node]
          : [...(outer ? [outer] : []), ...node.querySelectorAll('a[href]')])
          .filter(a => owned(a) && !ACTION_LINK.test(a.getAttribute('href') ?? ''));
        const anchorNameKeys = new Set(
          quickAnchors.map(a => validName(labelOf(a))).filter((v): v is string => !!v).map(directoryNameKey),
        );
        headings = rawHeadings
          .filter(({ el, lbl }) => {
            if (!lbl.includes('/') || el.querySelector('a[href]') || !isLocationSlashHeading(lbl)) return true;
            const left = lbl.split(/\s*\/\s*/u)[0]?.trim() ?? '';
            return !(left && anchorNameKeys.has(directoryNameKey(left)));
          })
          .map(h => h.el);
      }
    }
    // Prefer explicit card titles. Later headings often label the products or contact section.
    const titleSelector = NAME_MARKER + ',.card-header > strong';
    const explicitHeading = headings.find(el => el.matches(titleSelector));
    let heading = explicitHeading ?? headings[0];
    if (heading) {
      const identities = new Set<string>();
      for (const el of headings) {
        if (explicitHeading ? !el.matches(titleSelector) : el.localName !== heading.localName) continue;
        const peerName = validName(labelOf(el));
        if (peerName) identities.add(directoryNameKey(peerName));
        if (identities.size > 1) return undefined;
      }
    }
    const id = node.getAttribute('data-member-id');
    const modal = overlay?.kind === 'mta_member_modal' && id && /^\d+$/u.test(id)
      ? node.querySelector(`[id="memberProfileModal${id}"]`) : undefined;
    const modalField = (label: string) => modal ? [...modal.querySelectorAll('h2,h3,h4')].find(el =>
      el.textContent?.trim().toLowerCase() === label)?.parentElement : undefined;
    const allAnchors = node.localName === 'a' && node.hasAttribute('href') ? [node]
      : [...(outer ? [outer] : []), ...node.querySelectorAll('a[href]')];
    const anchors = allAnchors.filter(owned);
    if (node.localName === 'li' && node.querySelector('ul,ol') &&
        (!heading || heading.matches('strong,b')) &&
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
    const images = [...node.querySelectorAll('img[alt],img[title]')].filter(owned);
    let name = (tableRow ? rowName : heading ? validName(labelOf(heading)) :
      validName(node.getAttribute('data-name') ?? '') ??
      fromElements(nameAnchors, a => validName(labelOf(a))) ??
      fromElements(images, imageCompanyName) ??
      (node.matches('li,td') ? validName(directText(node)) : undefined)) ??
      (tableRow ? undefined : domainName());
    // Bare "Ally" is rejected as a tier badge unless no other company name exists AND an external link host confirms the Ally brand.
    if (!name && !tableRow) {
      const allyEl = allyTitleEl ?? nameAnchors.find(a => /^ally$/iu.test(cleanDirectoryCardName(labelOf(a)) ?? ''));
      const hasAllyDomain = allyEl && nameAnchors.some(a => {
        const d = websiteDomain(URL.parse(hintOf(a)?.targetUrl ?? '')?.href ?? '');
        return Boolean(d && /^(?:www\.)?ally[a-z0-9-]*\./iu.test(d));
      });
      if (allyEl && hasAllyDomain) {
        name = 'Ally';
        nameSource = allyEl;
        if (isTitle(allyEl)) heading = allyEl;
      }
    }
    if (!name) {
      const labels = [...anchors.map(a => ACTION_LINK.test(a.getAttribute('href') ?? '') ? 'mail' : labelOf(a)),
        ...[...node.querySelectorAll(TITLE)].filter(owned).map(labelOf)];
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
    const foreignBranchStatus = (anchor: Element): 'same' | 'foreign' | 'contact_col' => {
      const split = nameSource && branchesUnder(node, anchor, nameSource);
      if (!split) return 'same';
      const inBranch = (selector: string) => [split.a, ...split.a.querySelectorAll(selector)]
        .filter(el => el.matches(selector) && !anchor.contains(el) && owned(el));
      const names = (selector: string) => inBranch(selector).map(el => validName(labelOf(el)))
        .filter((value): value is string => !!value).map(directoryNameKey);
      if (names(NAME_MARKER).some(key => key !== nameKey)) return 'foreign';
      // Same-shaped siblings (columns) whose link side does not restate this name.
      if (shapeOf(split.a) !== shapeOf(split.b) || names(TITLE).includes(nameKey)) return 'same';
      if (inBranch('img').length > 0) return 'foreign';
      if (onlyLinkField(split.a, anchor)) return 'same';
      // A sibling section explicitly headed as a contact block ("Contact", "Kontakt", ...) with no other
      // company name, no images, no third-party relation wording, and a single external link belongs to this card
      // subject to listing-level name-domain affinity verification.
      const nonActionLinks = [...split.a.querySelectorAll('a[href]')].filter(a => owned(a) && !ACTION_LINK.test(a.getAttribute('href') ?? ''));
      const branchHeadings = [...split.a.querySelectorAll('h1,h2,h3,h4,h5,h6')].filter(owned);
      const branchText = spacedText(split.a);
      if (nonActionLinks.length === 1 && nonActionLinks[0] === anchor &&
          branchHeadings.length === 1 && names(TITLE).length === 0 &&
          /^(?:contact(?: details)?|kontakt(?:daten)?|ileti[şs]im|contato|contacto|coordonn[ée]es)$/iu.test(spacedText(branchHeadings[0]!)) &&
          !/\b(?:partner|distributor|agent|representative|dealer|reseller|subsidiary|parent|agency|via\s+our|vertrieb|vertretung|distributeur|repr[ée]sentant)\b/iu.test(branchText)) {
        return 'contact_col';
      }
      return 'foreign';
    };
    const links = new Map<string, { url: string; href: string; basis: 'label' | 'company_name'; fromContactCol: boolean }>();
    let websiteRejection: DirectoryCardEvidence['websiteRejection'] =
      allAnchors.some(a => !anchors.includes(a) && /^(?:https?:)?\/\//iu.test(a.getAttribute('href') ?? ''))
        ? 'website.member_boundary' : undefined;
    const column = (el: Element) => el.closest('td,[class*="col-"],.column,.col,[role="cell"]');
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
      const branchStatus = reviewedModal ? 'same' : foreignBranchStatus(anchor);
      if ((nameColumn && linkColumn && nameColumn !== linkColumn && nameColumn.parentElement === linkColumn.parentElement) ||
          (tableRow && linkColumn !== firstCell && (multiCompanyRow ||
            (!onlyLinkField(linkColumn ?? node, anchor)) ||
            /\b(?:parent|subsidiar|affiliate|partner|sponsor)\b/iu.test(headerLabel))) ||
          branchStatus === 'foreign') {
        websiteRejection = 'website.member_boundary';
        continue;
      }
      // A nested block naming another organisation owns its own link.
      const block = anchor.closest('li,section,article,.card');
      if (block && block !== node && node.contains(block) && !block.contains(nameSource ?? node)) {
        const blockHasOtherTitle = [...block.querySelectorAll(TITLE)].some(el => {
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
      if (basis && hrefForModel) links.set(domain, { url: url.protocol + '//' + domain, href: hrefForModel, basis, fromContactCol: branchStatus === 'contact_col' });
    }
    if (links.size > 1) websiteRejection = 'website.ambiguous_domain';
    const website = links.size === 1 ? links.values().next().value : undefined;
    const addressModalBlock = modalField('address') ?? undefined;
    const place = directoryCardCountry(node, pageUrl, owned, addressModalBlock);
    const businessText = [...node.querySelectorAll('[itemprop="industry"],.member-products,.member-services,[data-member-products]')]
      .filter(owned).map(el => el.textContent?.replace(/\s+/gu, ' ').trim()).filter(isContactFreeText)
      .filter(value => value.length <= 240 && !/[<>@]/u.test(value)).slice(0, 3).join(' ');
    return {
      card: { name, ...(businessText ? { businessText } : {}), country: place?.country, countryBasis: place?.basis, category: categoryFor(node),
        ...(website ? { websiteUrl: website.url, websiteHref: website.href } : {}), ...(websiteRejection ? { websiteRejection } : {}),
        websiteBinding: website?.basis ?? (links.size > 1 ? 'ambiguous' : 'none') },
      titled,
      linkDomains: [...links.keys()],
      contactColWebsite: Boolean(website?.fromContactCol),
      ...(memberContactAddress ? {
        detailContext: {
          owned,
          singleChild,
          ownedAnchors: anchors,
          nameSource,
          modalAddressBlock: addressModalBlock,
          multiCompanyRow: tableRow && multiCompanyRow,
          tableRow,
          cells,
          headers,
          boundSiteDomain: website ? websiteDomain(website.url) ?? undefined : undefined,
          nameKey,
          labelOf,
        },
      } : {}),
    };
  }
  const evaluated = new Map<Element, ReadCard | undefined>();
  const cardFor = (n: Element) => {
    if (!evaluated.has(n)) evaluated.set(n, readCard(n));
    return evaluated.get(n);
  };
  let listingResult: DirectoryListingEvidence;
  const detailTargets: Array<{ node: Element; card: DirectoryCardEvidence; detailContext?: DetailContext }> = [];
  let memberSetForDetails = new Set<Element>();
  try {
    const { nodes: candidates, parents, stray } = directoryMemberNodes(scope, node => {
      const info = cardFor(node);
      const card = info?.card;
      return { named: !!card, titled: !!info?.titled, detail: !!card && !card.websiteUrl && [...node.querySelectorAll('a[href]')].some(a =>
        directoryNameKey(spacedText(a)) === directoryNameKey(card.name) && URL.parse(hintOf(a)?.targetUrl ?? '')?.origin === page.origin), linked: !!card?.websiteUrl, ambiguous: card?.websiteBinding === 'ambiguous' };
    }, overlay?.kind === 'bcas_member_category'
      ? 'article[class*="member_category-"],.type-member[class*="member_category-"]' : undefined);
    const members = new Set(candidates);
    memberSetForDetails = members;
    const identified = new Set<Element>();
    const builtCards: Array<{ node: Element; info: ReadCard; cardObj: DirectoryCardEvidence }> = [];
    for (const n of candidates) {
      const info = parents.has(n) ? readCard(n, members) : cardFor(n);
      if (!info) continue;
      identified.add(n);
      const cardObj: DirectoryCardEvidence = { ...info.card, key: digest(`${pageDigest}:${positions.get(n)}`) };
      builtCards.push({ node: n, info, cardObj });
    }
    // Verify Contact-column website bindings at listing level via name-domain affinity to prevent cross-row misbinding on offset layouts.
    const contactColBound = builtCards.filter(item => item.info.contactColWebsite && item.cardObj.websiteUrl);
    if (contactColBound.length > 0) {
      const tokenFreq = new Map<string, number>();
      for (const item of contactColBound) {
        const uniq = new Set(foldAffinityText(item.cardObj.name).split(/[^a-z0-9]+/u).filter(t => t.length >= 2));
        for (const tok of uniq) tokenFreq.set(tok, (tokenFreq.get(tok) ?? 0) + 1);
      }
      const boilerplateTokens = new Set<string>();
      if (contactColBound.length >= 3) {
        const minBoilerplate = Math.max(2, Math.ceil(contactColBound.length * 0.4));
        for (const [tok, count] of tokenFreq) {
          if (count >= minBoilerplate) boilerplateTokens.add(tok);
        }
      }
      const affinityHits = contactColBound.filter(item =>
        hasContactColumnNameDomainAffinity(item.cardObj.name, item.cardObj.websiteUrl!, boilerplateTokens),
      ).length;
      const affinityRatio = affinityHits / contactColBound.length;
      if (affinityRatio < 0.7) {
        for (const item of contactColBound) {
          delete item.cardObj.websiteUrl;
          delete item.cardObj.websiteHref;
          item.cardObj.websiteBinding = 'none';
          item.cardObj.websiteRejection = 'website.member_boundary';
          if (item.info.detailContext) item.info.detailContext.boundSiteDomain = undefined;
        }
      }
    }
    const boundDomains = new Set<string>();
    const cards: DirectoryCardEvidence[] = [];
    for (const item of builtCards) {
      if (item.cardObj.websiteUrl || item.cardObj.websiteBinding === 'ambiguous') {
        item.info.linkDomains.forEach(domain => boundDomains.add(domain));
      }
      if (memberContactAddress && item.info.detailContext) {
        detailTargets.push({ node: item.node, card: item.cardObj, detailContext: item.info.detailContext });
      }
      cards.push(item.cardObj);
    }
    // Named items of another list on the page that are not the recognised members (a larger
    // unlinked member list beside a few linked cards, a plain table beside a news block).
    const cardNames = new Set(cards.map(card => directoryNameKey(card.name)));
    const strayNamed = new Set(stray.map(node => cardFor(node)?.card.name).filter((name): name is string => !!name)
      .map(directoryNameKey).filter(key => !cardNames.has(key))).size;
    const next = document.querySelector('a[rel~="next"][href]');
    const candidate = next ? URL.parse(hintFor(next)?.targetUrl ?? '') : null;
    const unresolvedCandidates = candidates.filter(node => {
      if (identified.has(node)) return false;
      const heading = node.querySelector('.card-title,h1,h2,h3,h4,h5,h6');
      if (heading && isDirectoryCardNoiseEntry({ name: (heading.textContent ?? '').replace(/^the\s+/iu, ''), sourceDirectoryDomain: sourceDomain })) return false;
      if (node.localName === 'li' && !!node.querySelector('ul,ol') &&
        ![...node.querySelectorAll('a[href]')].some(a => a.closest('li') === node)) return false;
      return true;
    });
    listingResult = {
      version: DIRECTORY_LISTING_SCHEMA,
      pageDigest,
      cards,
      complete: cards.length >= 2 && unresolvedCandidates.length === 0,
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

  // Stage 2: Extract in-card contacts & addresses under an independent time budget (with a per-card ceiling)
  // so detail extraction can never consume the 4s recognition budget and one slow card cannot starve later cards.
  if (memberContactAddress && detailTargets.length > 0) {
    const detailStopAt = Date.now() + detailBudgetMs;
    const secretariatContacts = extractSecretariatContactExclusions(elements, pageUrl);
    const secretariatAddresses = extractSecretariatAddressFingerprints(elements);
    const tableHeadersCache = new WeakMap<Element, readonly string[]>();
    const domDeobfCtx = buildDomDeobfuscationContext(document);

    const isPersonOrAddrContainer = (m: Element) =>
      !!m.closest('[itemprop="employee"],[itemtype$="/Person"],[itemprop="address"],[itemtype$="/PostalAddress"],.person,.contact-person,.member-contact,.representative,address');

    const isForeignSubtreeInCard = (
      root: Element,
      el: Element,
      ctx: DetailContext,
      foreignCells?: Set<Element>,
      nameAncestors?: Map<Element, Element>,
    ): boolean => {
      const { owned, nameSource, boundSiteDomain, nameKey, labelOf } = ctx;
      if (el === root || (nameSource && (el === nameSource || el.contains(nameSource)))) return false;
      if (foreignCells?.has(el)) return true;

      const tag = el.localName;
      if (tag === 'li') {
        const liText = [...el.childNodes]
          .filter(cn => cn.nodeType === 3 || (cn.nodeType === 1 && (cn as Element).localName !== 'a'))
          .map(cn => cn.textContent ?? '').join(' ').trim();
        const liName = validName(liText);
        if (liName && directoryNameKey(liName) !== nameKey) return true;
      }

      if (tag === 'div' || tag === 'section' || tag === 'aside' || tag === 'blockquote' || tag === 'li' || tag === 'p') {
        const isCompactInlineTarget = tag === 'p' || tag === 'li' || tag === 'blockquote' || !el.firstElementChild;
        if (isCompactInlineTarget) {
          const ownText = (el.textContent ?? '').replace(/\s+/gu, ' ').trim();
          const inlineRel = ownText.length <= 320 ? FOREIGN_ENTITY_INLINE_PREFIX_RE.exec(ownText) : null;
          if (inlineRel) {
            const relTarget = validName(inlineRel[1]!.trim()) ?? inlineRel[1]!.trim();
            if (directoryNameKey(relTarget) !== nameKey) return true;
          }
        }
        for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
          if (!owned(child) || !isTitle(child)) continue;
          const rawHeading = labelOf(child).replace(/\s+/gu, ' ').trim();
          if (!rawHeading) continue;
          if (FOREIGN_ENTITY_HEADING_RE.test(rawHeading)) return true;
          if (!isStructuralTitle(child) || isPersonOrAddrContainer(child)) continue;
          if (!child.querySelector('a[href]') && isLocationSlashHeading(rawHeading)) continue;
          const strippedColon = rawHeading.includes(':') ? rawHeading.replace(/^[^:]{2,32}:\s*/u, '').trim() : rawHeading;
          const otherCo = validName(rawHeading) ?? (strippedColon !== rawHeading ? validName(strippedColon) : undefined);
          if (otherCo && directoryNameKey(otherCo) !== nameKey) {
            if (child.matches(NAME_MARKER) || el.classList.contains('card') || LEGAL_FORM.test(otherCo) || strippedColon !== rawHeading) {
              return true;
            }
          }
        }
      }

      if (dialogs.has(el) || el.classList.contains('modal') || el.getAttribute('role') === 'dialog') return false;
      // O(1) equivalent of `branchesUnder(root, el, nameSource)` when `split.a === el`:
      // `el` is a sibling branch of the path from `nameSource` up to `root`.
      const peerOnNamePath = el.parentElement ? nameAncestors?.get(el.parentElement) : undefined;
      if (peerOnNamePath && peerOnNamePath !== el) {
        const branchNameMarkers = [...(el.matches(NAME_MARKER) ? [el] : []), ...el.querySelectorAll(NAME_MARKER)]
          .filter(m => owned(m) && !isPersonOrAddrContainer(m))
          .map(m => validName(labelOf(m)))
          .filter((v): v is string => !!v)
          .map(directoryNameKey);
        if (branchNameMarkers.some(k => k !== nameKey)) return true;
        if (shapeOf(el) === shapeOf(peerOnNamePath)) {
          const branchTitles = [...(isTitle(el) ? [el] : []), ...el.querySelectorAll(TITLE)]
            .filter(owned)
            .map(m => validName(labelOf(m)))
            .filter((v): v is string => !!v)
            .map(directoryNameKey);
          if (!branchTitles.includes(nameKey)) {
            const hasOtherLogo = [...el.querySelectorAll('img[alt],img[title]')].filter(owned).some(img => {
              const imgCo = imageCompanyName(img);
              return !!imgCo && directoryNameKey(imgCo) !== nameKey;
            });
            const hasForeignSite = [...el.querySelectorAll('a[href]')].filter(owned).some(a => {
              const href = a.getAttribute('href')?.trim() ?? '';
              if (!/^(?:https?:)?\/\//iu.test(href)) return false;
              const target = URL.parse(hintOf(a)?.targetUrl ?? '');
              const dom = target ? websiteDomain(target.href) : null;
              return !!dom && dom !== boundSiteDomain;
            });
            if (hasOtherLogo || hasForeignSite) return true;
          }
        }
      }
      return false;
    };

    const collectSameMemberElements = (root: Element, ctx: DetailContext, checkCardBudget: () => void) => {
      const acc: Element[] = [];
      const rootIsLi = root.localName === 'li';
      const foreignCells = ctx.tableRow
        ? new Set(ctx.cells.filter((_, idx) => /\b(?:parent|subsidiar|affiliate|partner|sponsor)\b/iu.test(ctx.headers[idx]?.textContent?.trim() ?? '')))
        : undefined;
      const nameAncestors = new Map<Element, Element>();
      if (ctx.nameSource) {
        for (let child: Element = ctx.nameSource; child !== root && child.parentElement; child = child.parentElement) {
          nameAncestors.set(child.parentElement, child);
        }
      }
      let visited = 0;
      const walk = (cur: Element, inNestedLi: boolean) => {
        for (let c = cur.firstElementChild; c; c = c.nextElementSibling) {
          if ((++visited & 63) === 0) checkCardBudget();
          const t = c.localName;
          if (t === 'script' || t === 'style' || t === 'noscript' || t === 'template') continue;
          if (excluded.has(c) || memberSetForDetails.has(c)) continue;
          if (c !== ctx.singleChild) {
            if (t === 'article' || c.hasAttribute('data-member-id')) continue;
            const cls = c.getAttribute('class');
            if (cls && cls.includes('member-card') && c.classList.contains('member-card')) continue;
          }
          if (isForeignSubtreeInCard(root, c, ctx, foreignCells, nameAncestors)) continue;
          if (rootIsLi && (inNestedLi || t === 'li')) {
            if (t === 'a' && c.hasAttribute('href') && ctx.owned(c)) acc.push(c);
            walk(c, true);
          } else {
            acc.push(c);
            walk(c, false);
          }
        }
      };
      walk(root, false);
      return acc;
    };

    for (const target of detailTargets) {
      const ctx = target.detailContext;
      if (!ctx || ctx.multiCompanyRow) continue;
      const now = Date.now();
      if (now > detailStopAt) {
        target.card.detailRejection = 'detail.budget_exceeded';
        continue;
      }
      const cardStopAt = Math.min(detailStopAt, now + singleCardDetailBudgetMs);
      const checkCardBudget = () => {
        if (Date.now() > cardStopAt) throw new DetailBudgetExceeded();
      };
      try {
        const ownedElements = collectSameMemberElements(target.node, ctx, checkCardBudget);
        checkCardBudget();
        const sameMemberSet = new Set<Element>(ownedElements);
        const isSameMember = (el: Element) => el === target.node || sameMemberSet.has(el);
        const sameMemberAnchors = ctx.ownedAnchors.filter(a => a === target.node || a === target.node.parentElement || sameMemberSet.has(a));
        const extractedContacts = extractDirectoryCardContacts({
          node: target.node,
          pageUrl,
          owned: isSameMember,
          ownedElements,
          ownedAnchors: sameMemberAnchors,
          companyName: target.card.name,
          nameSource: ctx.nameSource,
          secretariat: secretariatContacts,
          tableHeadersCache,
          domDeobfCtx,
          checkBudget: checkCardBudget,
        });
        checkCardBudget();
        const extractedAddressResult = extractDirectoryCardAddressWithContext({
          node: target.node,
          pageUrl,
          owned: isSameMember,
          ownedElements,
          companyName: target.card.name,
          modalAddressBlock: ctx.modalAddressBlock ?? resolveDetailModalAddressBlock(target.node, ownedElements),
          phoneCountryHint: extractedContacts.phoneCountryHint,
          catalogSingleCountry,
          secretariatFingerprints: secretariatAddresses,
          tableHeadersCache,
          checkBudget: checkCardBudget,
        });
        if (extractedContacts.detailUrl) target.card.detailUrl = extractedContacts.detailUrl;
        if (extractedAddressResult.address) target.card.address = extractedAddressResult.address;
        if (extractedAddressResult.rawCandidate && extractedAddressResult.parseOptions) {
          cardAddressRefinementContexts.set(target.card, {
            rawCandidate: extractedAddressResult.rawCandidate,
            parseOptions: extractedAddressResult.parseOptions,
            secretariatFingerprints: secretariatAddresses,
          });
        }
        if (extractedContacts.contacts.length) target.card.contacts = extractedContacts.contacts;
        if (extractedContacts.channels.length) target.card.channels = extractedContacts.channels;
        if (extractedContacts.rejection) target.card.detailRejection = extractedContacts.rejection;
      } catch (error) {
        if (error instanceof DetailBudgetExceeded) {
          target.card.detailRejection = 'detail.budget_exceeded';
        } else {
          target.card.detailRejection = 'detail.extraction_error';
        }
      }
    }
  }
  return listingResult;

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
    for (const anchor of cards.length ? document.querySelectorAll('a[href]') : []) {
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
