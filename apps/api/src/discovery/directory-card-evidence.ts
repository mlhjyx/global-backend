import { createHash } from 'node:crypto';
import { getDomain, parse as parseDomain } from 'tldts';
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
import {
  classifyDirectoryLabel,
  getDirectoryTableHeaderCells,
  isMultilingualCompanyHeader,
  isMultilingualWebsiteLabel,
} from './directory-multilingual-labels';
import type { DirectoryAddress } from './directory-address-contract';
import {
  extractDirectoryCardAddressWithContext,
  extractSecretariatAddressFingerprints,
  type ParseDirectoryCardAddressOptions,
} from './directory-card-address';
import {
  extractDirectoryCardContacts, extractSecretariatContactExclusions, looksLikePersonCardName,
  type DirectoryCardChannel, type DirectoryCardContact,
} from './directory-card-contacts';
import {
  evaluateCompanyChannelPhone,
  resolveCompanyPhoneCountryHint,
} from './company-channel-phone-guard';
import {
  b2bDirectoryCompaniesToListingEvidence,
  parseB2bDirectoryDocument,
  type B2bDirectoryCompany,
} from './b2b-directory-parser';

export const DIRECTORY_LISTING_SCHEMA = 'directory-listing/v1';
export const DIRECTORY_LISTING_MODEL_VERIFIED_PARSER_VERSION = 'directory-listing-model-verified/v1';
export const DIRECTORY_LISTING_PRODUCER = 'directory.parse_cards';

export function directoryCardEvidenceEnabled(): boolean {
  return process.env.DIRECTORY_CARD_EVIDENCE_ENABLED === '1';
}

export function directoryMemberContactAddressEnabled(): boolean {
  return directoryCardEvidenceEnabled() && process.env.DIRECTORY_MEMBER_CONTACT_ADDRESS_ENABLED === '1';
}

export function directoryMemberModelFallbackEnabled(): boolean {
  return directoryMemberContactAddressEnabled() && process.env.DIRECTORY_MEMBER_MODEL_FALLBACK_ENABLED === '1';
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
  /** In-memory structured B2B profile (VAT, employee band, founding year, full products, trade roles); never persisted directly before F1. */
  structuredProfile?: B2bDirectoryCompany;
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
  /** Enhanced mode only: distinct outside-site domains linked from inside recognised cards. */
  inCardExternalDomains?: number;
  /** Enhanced mode only: distinct outside-site domains outside any recognised card (excluding boilerplate widget links). */
  outsideCardExternalDomains?: number;
  /** Enhanced mode only: distinct outside-site domains inside recognised cards that bound no website. */
  unboundCardExternalDomains?: number;
  /** Enhanced mode only: recognised cards carrying deterministic contact, channel, or address data (excludes detail_url alone). */
  cardsWithDetail?: number;
  /** Enhanced mode only: distinct normalized company names across recognised cards. */
  uniqueNamedCards?: number;
  /** Enhanced mode only: recognised cards whose heading looks like an individual person name. */
  personLikeNamedCards?: number;
  /** Enhanced mode only: recognised cards whose heading looks like a dated/numbered/model non-directory item. */
  datedOrNumberedTitleCards?: number;
  /** Enhanced mode only: recognised cards whose only email(s) are on the directory's own domain(s). */
  selfDomainEmailCards?: number;
  /** Enhanced mode only: recognised cards containing at least one raw or extracted email. */
  cardsWithAnyEmail?: number;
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
  /** Structured B2B commercial directory source marker (Europages / WLW / CPHI). */
  structuredB2bSource?: 'europages' | 'wlw' | 'cphi';
  /** CPHI exhibitor shell's same-origin JSON index URL discovered from DOM `data-json-url`. */
  cphiIndexUrl?: string;
  /** CPHI exhibitor site id (default 46) used to construct per-company JSON detail URLs. */
  cphiSiteId?: number;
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

export function setDirectoryCardAddressRefinementContext(
  card: DirectoryCardEvidence,
  context: DirectoryCardAddressRefinementContext,
): void {
  cardAddressRefinementContexts.set(card, context);
}

const NAME_MARKER = '[itemprop="name"],.company-name,.member-name,.member-title,.entry-title,.card-title';
const TITLE = NAME_MARKER + ',h1,h2,h3,h4,h5,h6,strong,b';
const TITLE_TAGS = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6', 'strong', 'b']);
const NAME_MARKER_CLASSES = ['company-name', 'member-name', 'member-title', 'entry-title', 'card-title'];
function classStringHasToken(cls: string, token: string): boolean {
  if (cls === token) return true;
  const len = token.length;
  let idx = cls.indexOf(token);
  while (idx >= 0) {
    const beforeOk = idx === 0 || cls.charCodeAt(idx - 1) <= 32;
    const afterIdx = idx + len;
    const afterOk = afterIdx === cls.length || cls.charCodeAt(afterIdx) <= 32;
    if (beforeOk && afterOk) return true;
    idx = cls.indexOf(token, idx + 1);
  }
  return false;
}
/** `el.matches(NAME_MARKER)` without compiling a selector or allocating DOMTokenList per call (hot path on large pages). */
function isNameMarker(el: Element): boolean {
  if (el.getAttribute('itemprop') === 'name') return true;
  const cls = el.getAttribute('class');
  if (!cls) return false;
  return NAME_MARKER_CLASSES.some(token => classStringHasToken(cls, token));
}
/** `el.matches(TITLE)` without compiling a selector per call (hot path on large pages). */
function isTitle(el: Element) {
  return TITLE_TAGS.has(el.localName) || isNameMarker(el);
}
function hasClassToken(el: Element, token: string): boolean {
  const cls = el.getAttribute('class');
  if (!cls) return false;
  return classStringHasToken(cls, token);
}
function isExplicitCardTitle(el: Element): boolean {
  if (isNameMarker(el)) return true;
  return el.localName === 'strong' && Boolean(el.parentElement && hasClassToken(el.parentElement, 'card-header'));
}
/** A heading or explicit name marker; inline bold text is not a card title. */
function isStructuralTitle(el: Element) {
  return /^h[1-6]$/u.test(el.localName) || isNameMarker(el);
}
function findLayoutColumn(el: Element): Element | null {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    if (cur.localName === 'td' || cur.getAttribute('role') === 'cell') return cur;
    const cls = cur.getAttribute('class');
    if (cls && cls.includes('col') && (cls.includes('col-') || hasClassToken(cur, 'column') || hasClassToken(cur, 'col'))) {
      return cur;
    }
  }
  return null;
}
function findEnclosingBlock(el: Element): Element | null {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const t = cur.localName;
    if (t === 'li' || t === 'section' || t === 'article') return cur;
    if (hasClassToken(cur, 'card')) return cur;
  }
  return null;
}
function collectDescendantsByPred(root: Element, pred: (el: Element) => boolean): Element[] {
  const out: Element[] = [];
  const walk = (cur: Element) => {
    for (let c = cur.firstElementChild; c; c = c.nextElementSibling) {
      if (pred(c)) out.push(c);
      walk(c);
    }
  };
  walk(root);
  return out;
}
function hasMatchingDescendant(root: Element, pred: (el: Element) => boolean): boolean {
  const walk = (cur: Element): boolean => {
    for (let c = cur.firstElementChild; c; c = c.nextElementSibling) {
      if (pred(c) || walk(c)) return true;
    }
    return false;
  };
  return walk(root);
}
const CATEGORY_TITLES = /^(?:(?:all|our) )?(?:distributors?|manufacturers?|suppliers?|service providers?|member categories|membership categories|categor(?:y|ies)|products? (?:and|&) services|directory|members|description|address|adresse|adres|endere[cç]o|contact(?: details| person)?|contato|representative|web ?site|webseite|web|url|homepage|ansprechpartner|über uns|about|phone|tel\.?|telephone|telefone?|telefoon|mob(?:ile|\.)?|fax|e-?mail|location|country|city|state|regions?|postcode|postal code|headquarters|products?|services?|sectors?|setor|industr(?:y|ies)|branche|kategorie|categorie|categoria|profile|overview|member(?:ship)? (?:type|level|tier|status)|type|role|brands?|capabilities|activities|specialt(?:y|ies)|(?:full|associate|affiliate|ordinary|honorary|network|industry|corporate|partner|gold|silver|bronze|platinum) (?:members?|partners?|associates?))$/iu;
const WEBSITE_LABEL = /^(?:(?:visit|view|open|go to) (?:(?:the|our|their) )?(?:web ?site|site|homepage|webpage)|(?:company |official )?(?:web ?site|webseite|homepage|site web|sitio web)|zur (?:\d+\.?\s+)?web(?:site|seite)|webseite besuchen|visitar (?:o )?site|visite o site|acessar (?:o )?site|acesse o site|bezoek (?:de )?website|naar (?:de )?website|bekijk (?:de )?website|visiter le site|visitar (?:el )?sitio(?: web)?)$/iu;
const TIER_SOLO = String.raw`(?:premium|gold|silver|bronze|platinum|diamond|vip|accredited|certified|verified|honorary|associate|affiliate|goud|zilver|platina|brons|ouro|prata|altın|gümüş|platin)`;
const TIER_MOD = String.raw`(?:${TIER_SOLO}|titanium|elite|plus|pro|basic|standard|essential|core|principal|premier|featured|founding|founder|charter|flagship|key|lead|leading|major|senior|registered|approved|official|corporate|institutional|individual|academic|ordinary|full|supporting|network|industry|strategic|global|national|regional|kern|hoofd|diamante|mantenedor|fundador|kurumsal|wspieraj[ąa]cy|zwyczajny|honorowy)`;
const TIER_ROLE = String.raw`(?:members?|partners?|sponsors?|supporters?|patrons?|all(?:y|ies)|contributors?|associates?|affiliates?|mitglied(?:er)?|fördermitglied(?:er)?|hauptmitglied(?:er)?|premiummitglied(?:er)?|kernlid|lid|leden|hoofdsponsors?|membres?|partenaires?|commanditaires?|miembros?|socios?|sócios?|associad[oa]s?|parceiros?|patrocinador(?:es)?|üye(?:ler|si)?|destekçi(?:ler)?|członkowie|członek)`;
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
const LEGAL_FORM = /\b(?:inc|ltd|limited|llc|llp|plc|corp(?:oration)?|co|company|gmbh|ag|se|kg|mbh|ug|e\.?\s?v|b\.?\s?v|n\.?\s?v|s\.?\s?a|s\.?\s?l|s\.?\s?r\.?\s?l|s\.?\s?p\.?\s?a|sp\.?\s*z\s*o\.?\s*o|sas|sarl|oy|ab|as|a\/s|aps|pty|ltda|eireli|me|a\.?\s?ş|ltd\.?\s?şti)\.?$/iu;
const FOREIGN_ENTITY_HEADING_RE =
  /^(?:parent\s+(?:company|organisation|organization|firm|group)|ultimate\s+parent|holding\s+company|subsidiar(?:y|ies)|sister\s+company|group\s+compan(?:y|ies)|affiliated?\s+(?:company|companies|with)|partner(?:\s+company|\s+organisation|\s+organization)?s?|sponsored\s+by|represented\s+by|(?:exclusive\s+(?:[\p{L}]+\s+){0,2})?(?:distributor|agent|representative|dealer|reseller|stockist|importer)\s+for|supplier\s+to|(?:general)?vertretung\s+f[üu]r|vertrieb\s+f[üu]r|repr[ée]sentant(?:\s+exclusif)?\s+(?:de|du|d'|pour)|distributeur(?:\s+exclusif)?\s+(?:de|du|d'|pour)|distributore(?:\s+esclusivo)?\s+(?:di|per)|rappresentante(?:\s+esclusivo)?\s+(?:di|per)|distribuidor(?:\s+exclusivo)?\s+(?:de|para)|on\s+behalf\s+of|issued\s+by|prepared\s+by|distributed\s+by|press\s+(?:contact|enquiries|inquiries|office|release)|media\s+(?:contact|enquiries|inquiries|relations)|pr\s+(?:agency|contact|enquiries)|muttergesellschaft|tochtergesellschaft|partnerunternehmen)(?:\b|\s*[:\-–—])/iu;
const FOREIGN_ENTITY_INLINE_PREFIX_RE =
  /^(?:(?:on\s+behalf\s+of|issued\s+by|prepared\s+by|distributed\s+by|parent\s+company|subsidiary)\s*[:\-–—]\s*|(?:exclusive\s+(?:[\p{L}]+\s+){0,2})?(?:agent|distributor|representative|dealer|reseller|stockist|importer)\s+for\s+|supplier\s+to\s+|(?:general)?vertretung\s+f[üu]r\s+|vertrieb\s+f[üu]r\s+|repr[ée]sentant(?:\s+exclusif)?\s+(?:de|du|d'|pour)\s+|distributeur(?:\s+exclusif)?\s+(?:de|du|d'|pour)\s+|distributore(?:\s+esclusivo)?\s+(?:di|per)\s+|rappresentante(?:\s+esclusivo)?\s+(?:di|per)\s+|distribuidor(?:\s+exclusivo)?\s+(?:de|para)\s+)([^,.\n]{3,80})/iu;

// Generic UI chrome, directory headings, and WordPress Connections Business Directory plugin credit banner.
const ENHANCED_NON_COMPANY_TITLE_RE =
  /^(?:company\s+contacts?|member\s+contacts?|contact\s+(?:info(?:rmation)?|details?|us)?|biography|bio|return\s+to\s+top\.?|back\s+to\s+top\.?|top\s+of\s+page|cookie(?:s|\s+policy|\s+settings)?|si[èe]ge\s+social|site\s+internet|voir\s+le\s+site|d[ée]tails?\s+de\s+la\s+soci[ée]t[ée]|website\s+besuchen|zur\s+web(?:site|seite)|show\s+map|view\s+map|get\s+directions|read\s+more|learn\s+more|more\s+info(?:rmation)?|send\s+email|call\s+now|connections\s+business\s+directory|powered\s+by\b.*|(?:our\s+|i\s+nostri\s+|nos\s+|nuestros\s+|unsere\s+)?(?:member\s+directory|members?\s+list|associati|soci|associados|mitglieder|membres|miembros)|check\s+out\s+our\s+member\s+directory|(?:ricerca|cerca|filtra|search|filter|browse|find|suche|durchsuchen|filtern|recherche|rechercher|filtrer|buscar|filtrar|pesquisar|zoeken|szukaj|wyszukaj)\b.+\b(?:filtr\p{L}*|parametr\p{L}*|criter\p{L}*|categor\p{L}*|associat\p{L}*|member\p{L}*|mitglieder|membres|soci|miembros)\b.*)$/iu;
const TAXONOMY_COUNT_ITEM_RE = /\(\s*\d{1,5}\s*\)\s*$/u;
const FAQ_QUESTION_TITLE_RE = /\?\s*$/u;
const LOGO_COLUMN_HEADER_RE = /^(?:logo|image|img|bild|photo|foto|icon|badge|symbol|picture|afbeelding)$/iu;
const ENHANCED_TITLE_FALLBACK_PRED = (el: Element): boolean => {
  const t = el.localName;
  if (t === 'dt') return true;
  const cls = el.getAttribute('class');
  if (!cls) return false;
  if ((t === 'p' || t === 'div') && ((cls.includes('title') && el.classList.contains('title')) || (t === 'div' && cls.includes('widget-title') && el.classList.contains('widget-title')))) {
    return true;
  }
  // WordPress Connections Business Directory plugin hCard markers (.org.fn / .organization-name).
  if (cls.includes('organization-name') && el.classList.contains('organization-name')) return true;
  if (cls.includes('org') && cls.includes('fn') && el.classList.contains('org') && el.classList.contains('fn')) return true;
  return false;
};
const LEADING_TITLE_TAGS = new Set(['p', 'div', 'span', 'a', 'header', 'dt']);
const BLOCK_FOR_LEADING_LINK = new Set(['table', 'ul', 'ol', 'form', 'address', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const BLOCK_FOR_LEADING_NON_LINK = new Set(['p', 'div', 'table', 'ul', 'ol', 'form', 'address', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const DETAIL_SIGNAL_PRED = (c: Element): boolean => {
  const t = c.localName;
  if (t === 'table' || t === 'address') return true;
  if (t === 'a') {
    const href = c.getAttribute('href');
    if (href && /^(?:https?:|mailto:|tel:)/iu.test(href)) return true;
  }
  return false;
};
const BUSINESS_DETAIL_TEXT_RE =
  /(?:@|(?<![\p{L}])(?:(?:tel|tlf|tfn|puh|t[ée]l|fax)(?:\.|\s*:|\s+\+?\d)|(?:cap|c\.a\.p\.|plz|ort|cep|postnr\.?)(?:\.?\s*:|\s+\d{4,5})|(?:telefon|telefoon|telephone|telefone|tel[ée]fono|phone|e-?mail|e-?post|e-?posta|courriel|correo|adresse?|anschrift|indirizzo|direcci[óo]n|endere[cç]o|citt[àa]|regione|provincia|imi[ęe]|nazwisko|stanowisko)(?![\p{L}])(?:\s*[:.]|\s+\S)|(?:p\.?o\.?\s+box|box)\s+\d)|\+\d{1,3}[\s.-]?\(?\d{1,4}\)?[\s.-]?\d{2,4}[\s.-]?\d{2,4}|\b\d{2}-\d{3}\b|\b\d{4}-\d{3}\b|\b\d{3}\s\d{2}\b|\b\d{5}\s*(?:[-–—]\s*)?\p{Lu}\p{Ll}{2,})/iu;
const PRE_LINE_CHANNEL_OR_ADDR_RE =
  /(?:@|https?:\/\/|www\.|(?<![\p{L}\p{N}])(?:email|e-?mail|phone|tel\.?|fax|website|web|suite|ste\.?|unit|floor|box|p\.?o\.?\s+box|street|road|avenue|boulevard|blvd\.?|drive|lane|way|parkway|pkwy\.?|alley|plaza|court)(?![\p{L}\p{N}])|\b\d{1,5}\s+[\p{L}\d.'’-]+(?:\s+[\p{L}\d.'’-]+){0,3}\s+(?:st|rd|ave|dr|ln|ct)\.?$|\b\d{5}(?:-\d{4})?\b)/iu;
const BARE_PERSON_WORD = String.raw`(?:(?:Mc|Mac|La|Le|De|Di|Du|O['’]|D['’])?\p{Lu}[\p{Ll}'’-]+)`;
const BARE_PERSON_LINE_RE = new RegExp(
  String.raw`^${BARE_PERSON_WORD}(?:\s+(?:\p{Lu}\.?|${BARE_PERSON_WORD}))?\s+${BARE_PERSON_WORD}$`,
  'u',
);
const BARE_PERSON_ORG_WORD_RE =
  /\b(?:group|partners|advisory|associates|consulting|solutions|services|systems|industries|engineering|holdings|capital|technologies|technology|company|enterprises|management|foundation|council|authority|agency|institute|center|centre|bank|trust|fund|studio|works|labs|media|network|global|international|national|regional|civic|housing|development|planning|policy|energy|power|water|construction|manufacturing|logistics|supply|software|digital|health|medical|financial|insurance|resources|ventures|projects)\b/iu;
const ENHANCED_STRIP_SOFT_HYPHEN_RE = /[\u00AD\u200B-\u200D\uFEFF]/gu;
const ENHANCED_PHOTO_PREFIX_RE = /^(?:the\s+)?(?:photo|image|picture|portrait|avatar|icon|logo)\s+(?:of|for|von|de|da|do|dos|das|du|van)\s+/iu;
// Platform/plugin-level grid and column layout classes: Elementor (elementor-element, e-con*), WordPress Connections plugin (cn-left, cn-right),
// Bootstrap/CSS grid (col*, grid, flex, row), Avada/Fusion Builder (fusion-layout-column), Gutenberg (wp-block-column).
const GENERIC_LAYOUT_CLASS_RE = /^(?:elementor-element|e-con-full|e-con|cn-left|cn-right|col|column|col-\d+|col-[a-z]+-\d+|grid|flex|row|fusion-layout-column|wp-block-column)$/iu;
const MAP_WIDGET_ATTRIBUTION_DOMAINS = new Set(['leafletjs.com', 'openstreetmap.org', 'mapbox.com', 'carto.com']);
/** Universal non-company-website host categories (messaging, social/video, maps, document/catalog hosting, site-builder noise). */
const ENHANCED_NON_WEBSITE_DOMAINS = new Set([
  // Messaging & chat
  'whatsapp.com', 'wa.me', 't.me', 'telegram.me', 'telegram.org', 'line.me',
  'viber.com', 'signal.org', 'messenger.com', 'm.me', 'wechat.com', 'skype.com',
  'discord.gg', 'discord.com',
  // Social, video & photo platforms
  'vk.com', 'vkontakte.ru', 'ok.ru', 'weibo.com', 'xing.com', 'flickr.com',
  'vimeo.com', 'tiktok.com', 'pinterest.com', 'reddit.com', 'threads.net',
  'bsky.app', 'mastodon.social', 'slideshare.net',
  // Maps & navigation
  'waze.com', 'here.com', '2gis.ru', 'mapquest.com', 'viamichelin.com',
  // Document, catalog & file hosting / builder noise
  'issuu.com', 'calameo.com', 'scribd.com', 'dropbox.com', 'onedrive.live.com',
  '1drv.ms', 'box.com', 'wetransfer.com', 'wix.com', 'yumpu.com', 'fliphtml5.com', 'anyflip.com',
]);
const REGIONAL_GOOGLE_HOST_RE = /^(?:www\.|maps\.|drive\.|docs\.|play\.)?google\.[a-z]{2,3}(?:\.[a-z]{2})?$/iu;
const NON_WEBSITE_DOWNLOAD_PATH_RE =
  /\.(?:vcf|vcard|ics|pdf|zip|rar|7z|tar|gz|docx?|xlsx?|pptx?|csv|mp4|mp3|avi|mov|png|jpe?g|gif|svg|webp|ico)$/iu;
const CDN_ASSET_HOST_RE = /^(?:cdn|static|assets|media|files|downloads)\./iu;
const CDN_ASSET_PATH_RE = /^\/(?:vcards?|downloads?|files?|docs?|uploads?|assets?|media|attachments?)\//iu;
const NON_WEBSITE_LINK_LABEL_RE =
  /^(?:anfahrt|route|routenplaner|karte|standort|directions?|map|view\s+map|get\s+directions|location|registereintrag|handelsregister|firmenbuch|unternehmensregister|business\s+register|company\s+register|katalog|catalog(?:ue)?|brochure|brosch[üu]re|vcard|download|herunterladen|whatsapp|chat|anrufen|call\s+us)$/iu;
const WEBSITE_ICON_IMG_SRC_RE =
  /(?:^|[/_.-])(?:globe|world|earth|web(?:site|page)?|home(?:page)?|external[-_]?link|internet|www)(?:[/_.-]|\d|$)/iu;

function isValidEnhancedPublicSuffix(host: string): boolean {
  const parsed = parseDomain(host);
  if (!parsed.domain || !parsed.publicSuffix) return false;
  return parsed.isIcann === true || parsed.publicSuffix === 'example';
}

function isNonCompanyWebsiteUrl(url: URL, domain: string): boolean {
  if (MAP_WIDGET_ATTRIBUTION_DOMAINS.has(domain) || ENHANCED_NON_WEBSITE_DOMAINS.has(domain)) {
    return true;
  }
  const host = url.hostname.toLowerCase();
  if (REGIONAL_GOOGLE_HOST_RE.test(host)) return true;
  if (host === 'maps.apple.com' || (host.endsWith('.apple.com') && /^\/maps\b/iu.test(url.pathname))) return true;
  if ((host === 'bing.com' || host.endsWith('.bing.com')) && /^\/maps\b/iu.test(url.pathname)) return true;
  if (host === 'apple.com' || host === 'www.apple.com') {
    if (/^\/maps\b/iu.test(url.pathname)) return true;
  }
  if (NON_WEBSITE_DOWNLOAD_PATH_RE.test(url.pathname)) return true;
  if (CDN_ASSET_HOST_RE.test(host) && CDN_ASSET_PATH_RE.test(url.pathname)) return true;
  return false;
}
const NON_MEMBER_OUTSIDE_CONTAINER_RE =
  /(?:^|[\s_-])(?:sponsors?|sponsorships?|partners?|partner-banner|supporters?|advertis(?:er|ing|ement)s?|ad-?banners?|banner-?ads?|media-partners?|ad-?carousel|sponsor-carousel)(?:$|[\s_-])/iu;
const NON_MEMBER_AD_IMG_RE =
  /(?:^|[/_.\s-])(?:sponsor(?:ship)?|ad(?:vert(?:isement)?)?|directory-ad|banner)(?:[/_.\s-]|\d|$)/iu;
const ENHANCED_CAROUSEL_WIDGET_RE =
  /(?:^|[\s_-])(?:carousel\d*|slideshow|cycle-slideshow|logo-?slider|logo-?showcase|slick-?slider|swiper(?:-wrapper|-container)?|owl-?carousel|bxslider|marquee)(?:$|[\s_-])/iu;
const ENHANCED_LOGIN_BAR_RE =
  /(?:^|[\s_-])(?:login|sign-?in|sign-?up|account-?bar|inline-nav|utility-nav|top-bar)(?:$|[\s_-])/iu;
const ENHANCED_LOGIN_LINK_TEXT_RE =
  /^(?:(?:business\s+|member\s+|user\s+|client\s+)?(?:account\s+)?(?:log\s*in|sign\s*in|sign\s*up|register|create\s+account|portal\s+login))$/iu;
const ENHANCED_AGENCY_CREDIT_RE =
  /(?:^|\b)(?:powered\s+by|designed\s+by|developed\s+by|created\s+by|built\s+by|made\s+by|website\s+by|site\s+by|web\s*design\s*(?:by|:)|realizacja\s*:|wykonanie\s*:|projekt\s+i\s+realizacja\s*:|realizzazione\s*:|cr[ée]ation\s*:|entwicklung\s*:|dise[ñn]o\s+web\s*:)/iu;
const MEMBER_LIST_HEADING_RE =
  /\b(?:members?|associates?|mitglieder|fördermitglieder|ordentliche\s+mitglieder|membres|adh[ée]rents|socios|miembros|associati|associados|leden|üyeler|członkowie|členové|medlemmer|medlemmar|jäsenet|会員)\b/iu;
const SCHEMELESS_FILE_EXT_RE =
  /\.(?:html?|shtml?|xhtml|php\d?|aspx?|jsp|jspx|do|action|nsf|cfm|cgi|py|rb|vcf|vcard|ics|pdf|png|jpe?g|gif|svg|webp|css|js|mjs|cjs|xml|json|zip|rar|7z|docx?|xlsx?|pptx?|csv|txt|ico)(?:[/?#]|$)/iu;
const WEBSITE_ICON_CLASS_RE =
  /(?:^|[\s_-])(?:web(?:site|page)?|globe|world|earth|external[-_]?link|home[-_]?page|site[-_]?url|url|fa-globe|fa-link|fa-external-link|bi-globe|icon-web|icon-globe)(?:$|[\s_-])/iu;
const NON_DIRECTORY_TITLE_RE =
  /(?:(?:^|[\s\-–—/])(?:19|20)\d{2}$|(?:^|[\s\-–—/])(?:teil|part|vol\.?|nr\.?|no\.?|issue|episode|item|edition|ausgabe|folge|kapitel|chapter)\s*#?\d+$|(?:\s|^)[A-Z]{1,4}-\d{2,5}$|^(?:interview\s+(?:with|mit|avec|con)|gespr[äa]ch\s+mit|q\s*&\s*a\s+with|podcast\s*[:\-–—]|webinar\s*[:\-–—]|press\s+release\s*[:\-–—]|pressemitteilung\s*[:\-–—]|news\s*[:\-–—])\b)/iu;
const RAW_CARD_EMAIL_HOST_RE = /[A-Za-z0-9._%+-]+@([A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24})/gu;

function isCarouselMemberListHeading(container: Element): boolean {
  const prev = container.previousElementSibling;
  if (!prev) return false;
  if (/^h[1-6]$/u.test(prev.localName)) {
    const headingTxt = (prev.textContent ?? '').replace(/\s+/gu, ' ').trim();
    return Boolean(headingTxt && MEMBER_LIST_HEADING_RE.test(headingTxt));
  }
  const innerHeading = prev.querySelector('h1,h2,h3,h4,h5,h6');
  if (innerHeading && (prev.textContent ?? '').trim().length <= 80) {
    const headingTxt = (innerHeading.textContent ?? '').replace(/\s+/gu, ' ').trim();
    return Boolean(headingTxt && MEMBER_LIST_HEADING_RE.test(headingTxt));
  }
  return false;
}

function isProvablyNonMemberOutsideLink(anchor: Element): boolean {
  const anchorText = (anchor.textContent ?? '').replace(/\s+/gu, ' ').trim();
  if (anchorText && anchorText.length <= 64 && ENHANCED_LOGIN_LINK_TEXT_RE.test(anchorText)) {
    return true;
  }
  if (anchorText && anchorText.length <= 120 && ENHANCED_AGENCY_CREDIT_RE.test(anchorText)) {
    return true;
  }
  const parent = anchor.parentElement;
  if (parent && parent.querySelectorAll('a[href]').length <= 2) {
    const parentText = (parent.textContent ?? '').replace(/\s+/gu, ' ').trim();
    if (parentText.length <= 120 && ENHANCED_AGENCY_CREDIT_RE.test(parentText)) {
      return true;
    }
  }
  let outermostCarousel: Element | undefined;
  for (let cur: Element | null = anchor; cur && cur.localName !== 'body' && cur.localName !== 'main'; cur = cur.parentElement) {
    const cls = cur.getAttribute('class') ?? '';
    const id = cur.getAttribute('id') ?? '';
    if ((cls && NON_MEMBER_OUTSIDE_CONTAINER_RE.test(cls)) || (id && NON_MEMBER_OUTSIDE_CONTAINER_RE.test(id))) {
      return true;
    }
    if ((cls && ENHANCED_LOGIN_BAR_RE.test(cls)) || (id && ENHANCED_LOGIN_BAR_RE.test(id))) {
      return true;
    }
    const isCarousel =
      (cls && ENHANCED_CAROUSEL_WIDGET_RE.test(cls)) ||
      (id && ENHANCED_CAROUSEL_WIDGET_RE.test(id)) ||
      cur.hasAttribute('data-cycle-fx') ||
      cur.hasAttribute('data-slick') ||
      cur.hasAttribute('data-swiper');
    if (isCarousel) {
      outermostCarousel = cur;
    }
  }
  if (outermostCarousel) {
    // Walk to the outermost carousel wrapper before checking for a preceding member-category heading
    // (so item-level classes like carousel-item / swiper-slide / slick-slide never short-circuit the heading check).
    const hasNamedItems = anchorText.length >= 2 || Boolean(anchor.querySelector('img[alt]:not([alt=""])'));
    if (!(hasNamedItems && isCarouselMemberListHeading(outermostCarousel))) {
      return true;
    }
  }
  if (!anchorText) {
    const imgs = anchor.getElementsByTagName('img');
    for (const img of imgs) {
      const alt = img.getAttribute('alt') ?? '';
      const title = img.getAttribute('title') ?? '';
      const src = img.getAttribute('src') ?? '';
      const srcTail = src.split(/[?#]/u)[0]!.split('/').slice(-2).join('/');
      if (
        (alt && NON_MEMBER_AD_IMG_RE.test(alt)) ||
        (title && NON_MEMBER_AD_IMG_RE.test(title)) ||
        (srcTail && NON_MEMBER_AD_IMG_RE.test(srcTail))
      ) {
        return true;
      }
    }
  }
  return false;
}

function stripInvisibleFormat(raw: string): string {
  return raw
    .replace(ENHANCED_STRIP_SOFT_HYPHEN_RE, '')
    .replace(/\u2011/gu, '-');
}

function sanitizeCardHref(raw: string | null | undefined): string {
  return (raw ?? '').trim().replace(/(?:%20|%09|%0a|%0d|\s)+$/giu, '');
}

function normalizeEnhancedCardHref(
  rawHref: string | null | undefined,
  sourceDomain: string,
  options?: { allowBareDomain?: boolean },
): { href?: string; malformed?: boolean } {
  let href = sanitizeCardHref(rawHref);
  if (!href) return {};
  if (/^(?:#|\/(?!\/)|\.\/|\.\.\/|\?)/u.test(href)) return {};
  if (/^(?:mailto|tel|callto|javascript|data|ftp|file|sms|whatsapp):/iu.test(href)) return {};
  // Triple+ slash typo after valid http(s): scheme (e.g. "https:///www.example.com/")
  if (/^https?:\/{3,}(?=[^/:])/iu.test(href)) {
    href = href.replace(/^(https?):\/{3,}/iu, '$1://');
  }
  if ((/^https?[:/]/iu.test(href) && !/^https?:\/\/[^/:]/iu.test(href)) ||
      /^https?:\/\/(?:https?[:/]|[^/]+\/https?:\/\/)/iu.test(href)) {
    return { malformed: true };
  }
  if (/^(?:https?:)?\/\//iu.test(href)) {
    const parsedAbs = URL.parse(href.startsWith('//') ? `https:${href}` : href);
    if (!parsedAbs || !isValidEnhancedPublicSuffix(parsedAbs.hostname)) return {};
    return { href };
  }
  // Reject other explicit URI schemes or email-like bare hrefs (e.g. "info@example.com")
  if (/^[a-z][a-z0-9+.-]*:/iu.test(href) || /^[^/?#]*@/u.test(href)) return {};
  if (SCHEMELESS_FILE_EXT_RE.test(href)) return {};
  const hostCandidate = href.split(/[/?#]/u)[0] ?? '';
  if (!hostCandidate.includes('.') || /\s/u.test(hostCandidate)) return {};
  if (!isValidEnhancedPublicSuffix(hostCandidate)) return {};
  if (/^www\.[a-z0-9-]+(?:\.[a-z0-9-]+)+$/iu.test(hostCandidate)) {
    return { href: `https://${href}` };
  }
  // Bare schemeless domains without "www." (e.g. "example.dk") are ONLY treated as external URLs
  // when explicitly corroborated (plain-text website field or anchor whose visible text names the same domain)
  // and never when carrying dynamic script query strings like "member.pl?id=1".
  if (options?.allowBareDomain && !href.includes('?') && directoryCardWebsiteHost(hostCandidate, sourceDomain)) {
    return { href: `https://${href}` };
  }
  return {};
}

function plainElementLines(el: Element): string[] {
  const chunks: string[] = [];
  const walk = (node: Node) => {
    if (node.nodeType === 3) {
      chunks.push(node.textContent ?? '');
      return;
    }
    if (node.nodeType !== 1) return;
    const elem = node as Element;
    const tag = elem.localName;
    if (tag === 'script' || tag === 'style' || tag === 'noscript' || tag === 'template') return;
    if (tag === 'br') {
      chunks.push('\n');
      return;
    }
    const isBlock = elem !== el && BLOCK_BREAK_TAGS.has(tag);
    if (isBlock) chunks.push('\n');
    for (let c = elem.firstChild; c; c = c.nextSibling) walk(c);
    if (isBlock) chunks.push('\n');
  };
  walk(el);
  return chunks.join('').split(/\r?\n/u);
}

function boundedEditDistance(a: string, b: string, maxDist = 2): number {
  if (a === b) return 0;
  const la = a.length;
  const lb = b.length;
  if (Math.abs(la - lb) > maxDist) return maxDist + 1;
  let prev2 = new Array<number>(lb + 1).fill(maxDist + 1);
  let prev = new Array<number>(lb + 1);
  let curr = new Array<number>(lb + 1);
  for (let j = 0; j <= lb; j += 1) prev[j] = j;
  for (let i = 1; i <= la; i += 1) {
    curr[0] = i;
    let rowMin = i;
    for (let j = 1; j <= lb; j += 1) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let val = Math.min(prev[j]! + 1, curr[j - 1]! + 1, prev[j - 1]! + cost);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        val = Math.min(val, prev2[j - 2]! + 1);
      }
      curr[j] = val;
      if (val < rowMin) rowMin = val;
    }
    if (rowMin > maxDist) return maxDist + 1;
    const tmp = prev2;
    prev2 = prev;
    prev = curr;
    curr = tmp;
  }
  return prev[lb]!;
}

function sameSecondLevelDomain(domA: string, domB: string): boolean {
  const regA = getDomain(domA) ?? domA;
  const regB = getDomain(domB) ?? domB;
  const sldA = regA.split('.')[0] ?? '';
  const sldB = regB.split('.')[0] ?? '';
  return sldA.length >= 4 && sldA === sldB;
}

function isDomainTextCompatibleWithHost(labelText: string, hrefDomain: string, companyName: string, sourceDomain: string): boolean {
  const cleanLabel = sanitizeCardHref(labelText).replace(/^www\.(?=https?:\/\/)/iu, '');
  const stripped = cleanLabel.replace(/^https?:\/\//iu, '').replace(/^www\./iu, '').replace(/\/+$/u, '').toLowerCase();
  if (!stripped || stripped.includes(' ')) return false;
  // Exact domain match
  if (normalizeDirectoryCardWebsiteDomain(cleanLabel, sourceDomain) === hrefDomain) return true;
  // CMS-mangled path glued to host without slash (e.g. "www.example.chde_CH" for "https://www.example.ch/de_CH")
  if (stripped.length > hrefDomain.length && stripped.startsWith(hrefDomain) && /^[a-z0-9/_-]+$/iu.test(stripped.slice(hrefDomain.length))) {
    return true;
  }
  const labelHost = stripped.split(/[/?#]/u)[0] ?? '';
  if (!labelHost.includes('.')) return false;
  // 1-2 char typo / truncation in display URL (e.g. truncated TLD or transposed letters)
  const allowedDist = labelHost.length >= 10 ? 2 : 1;
  if (labelHost.length >= 6 && boundedEditDistance(labelHost, hrefDomain, allowedDist) <= allowedDist) {
    return true;
  }
  const labelDom = normalizeDirectoryCardWebsiteDomain(labelHost, sourceDomain);
  if (labelDom && sameSecondLevelDomain(labelDom, hrefDomain)) {
    return true;
  }
  // Rebranded / group domain redirect where BOTH the displayed domain text and the target href host
  // contain the same distinctive company-name token.
  const labelFoldedHost = (getDomain(labelHost) ?? labelHost).split('.')[0]?.replace(/[^a-z0-9]/gu, '') ?? '';
  const hrefFoldedHost = (getDomain(hrefDomain) ?? hrefDomain).split('.')[0]?.replace(/[^a-z0-9]/gu, '') ?? '';
  if (labelFoldedHost.length >= 4 && hrefFoldedHost.length >= 4) {
    const nameDistinctive = foldAffinityText(companyName)
      .split(/[^a-z0-9]+/u)
      .filter(tok => tok.length >= 4 && !CONTACT_COL_GENERIC_TOKENS.has(tok));
    if (nameDistinctive.some(tok => labelFoldedHost.includes(tok) && hrefFoldedHost.includes(tok))) {
      return true;
    }
  }
  return false;
}

const EMPTY_BOILERPLATE_TOKENS: ReadonlySet<string> = new Set();

function isExplicitWebsiteDomainLabel(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed || trimmed.includes(' ') || trimmed.includes('@')) return false;
  return /^(?:https?:\/\/|www\.)\S+$/iu.test(trimmed) || /^[a-z0-9-]+(?:\.[a-z0-9-]+)+\.[a-z]{2,24}(?:\/.*)?$/iu.test(trimmed);
}

function hasPrecedingInlineWebsiteLabel(anchor: Element, cardRoot: Element, owned: (el: Element) => boolean): boolean {
  const checkPrevText = (raw: string): boolean => {
    const cleaned = stripInvisibleFormat(raw).replace(/\s+/gu, ' ').trim();
    if (!cleaned) return false;
    const tail = cleaned.split(/[|•·;]/u).pop()?.trim() ?? cleaned;
    const m = /^([\p{L}\s.-]{2,32})[:：]\s*$/u.exec(tail);
    if (!m) return false;
    return isMultilingualWebsiteLabel(m[1]!) || WEBSITE_LABEL.test(m[1]!);
  };
  let cur: Element | null = anchor;
  for (let depth = 0; depth < 3 && cur && cur !== cardRoot; depth += 1) {
    const prevParts: string[] = [];
    for (let prev = cur.previousSibling; prev; prev = prev.previousSibling) {
      if (prev.nodeType === 1) {
        const el = prev as Element;
        if (el.localName === 'br' || BLOCK_BREAK_TAGS.has(el.localName) || el.localName === 'a') break;
        if (!owned(el)) break;
        prevParts.unshift(el.textContent ?? '');
      } else if (prev.nodeType === 3) {
        const txt = prev.nodeValue ?? '';
        const nl = txt.lastIndexOf('\n');
        if (nl >= 0) {
          prevParts.unshift(txt.slice(nl + 1));
          break;
        }
        prevParts.unshift(txt);
      }
    }
    if (checkPrevText(prevParts.join(''))) return true;
    const parent: Element | null = cur.parentElement;
    if (!parent || parent === cardRoot || parent.querySelectorAll('a[href]').length > 2) break;
    cur = parent;
  }
  return false;
}

/** Bounded visible-text scan that skips <style>/<script>/<noscript>/<template> and stops after maxChars. */
function boundedVisibleText(node: Element, maxChars = 1200): string {
  const parts: string[] = [];
  let len = 0;
  const push = (raw: string) => {
    const collapsed = raw.replace(/[\s\u00A0]+/gu, ' ');
    if (!collapsed) return false;
    if (collapsed === ' ' && parts[parts.length - 1]?.endsWith(' ')) return false;
    parts.push(collapsed);
    len += collapsed.length;
    return len >= maxChars;
  };
  const walk = (cur: Element): boolean => {
    for (let c = cur.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) {
        const t = c.nodeValue ?? '';
        if (!t) continue;
        if (t === '\u00A0' || t === ' ' || t === '\t' || t === '\n' || t === '\r') {
          if (!parts[parts.length - 1]?.endsWith(' ')) {
            parts.push(' ');
            len += 1;
            if (len >= maxChars) return true;
          }
          continue;
        }
        if (push(t)) return true;
      } else if (c.nodeType === 1) {
        const el = c as Element;
        if (SKIP_LABEL_TAGS.has(el.localName)) continue;
        if (el.localName === 'br' || BLOCK_BREAK_TAGS.has(el.localName)) {
          if (!parts[parts.length - 1]?.endsWith(' ')) {
            parts.push(' ');
            len += 1;
            if (len >= maxChars) return true;
          }
        }
        if (walk(el)) return true;
      }
    }
    return false;
  };
  walk(node);
  return parts.join('').replace(/\s+/gu, ' ').trim();
}

function nodeHasQuickBusinessDetail(node: Element): boolean {
  const checkOne = (el: Element): boolean => {
    const hasDetailEl = hasMatchingDescendant(el, c => {
      const t = c.localName;
      if (t === 'address' || c.hasAttribute('data-cfemail') || c.getAttribute('itemprop') === 'address') return true;
      if (t === 'a') {
        const href = c.getAttribute('href');
        if (href && /^(?:mailto:|tel:)/iu.test(href)) return true;
      }
      const cls = c.getAttribute('class');
      // Standard hCard (.adr), WordPress Connections plugin (.cn-address), and generic .address-block markers.
      if (cls && (
        (cls.includes('adr') && c.classList.contains('adr')) ||
        (cls.includes('cn-address') && c.classList.contains('cn-address')) ||
        (cls.includes('address-block') && c.classList.contains('address-block'))
      )) {
        return true;
      }
      return false;
    });
    if (hasDetailEl) return true;
    const text = boundedVisibleText(el, 1000);
    if (text.length < 8) return false;
    return BUSINESS_DETAIL_TEXT_RE.test(text);
  };
  if (checkOne(node)) return true;
  if (node.localName === 'dt') {
    for (let sib = node.nextElementSibling; sib && sib.localName === 'dd'; sib = sib.nextElementSibling) {
      if (checkOne(sib)) return true;
    }
  }
  return false;
}

/** First inline text line inside a cell (preserving inline <span>/<a>/<em> text up to the first <br> or block element). */
function firstInlineLineText(el: Element): string {
  const parts: string[] = [];
  const walk = (node: Node): boolean => {
    for (let c = node.firstChild; c; c = c.nextSibling) {
      if (c.nodeType === 3) {
        const raw = c.textContent ?? '';
        const nl = raw.indexOf('\n');
        if (nl >= 0) {
          parts.push(raw.slice(0, nl));
          if (parts.join('').trim()) return true;
          parts.length = 0;
        } else {
          parts.push(raw);
        }
      } else if (c.nodeType === 1) {
        const childEl = c as Element;
        const tag = childEl.localName;
        if (SKIP_LABEL_TAGS.has(tag)) continue;
        if (tag === 'br' || BLOCK_BREAK_TAGS.has(tag)) {
          if (parts.join('').trim()) return true;
          continue;
        }
        if (walk(childEl)) return true;
      }
    }
    return false;
  };
  walk(el);
  return parts.join('').replace(/\s+/gu, ' ').trim();
}

const LEGAL_FORM_ANYWHERE_RE =
  /\b(?:g\.?m\.?b\.?h\.?|ag|se|kg|mbh|ug|ohg|kgaa|e\.?\s?k\.?|e\.?\s?v\.?|inc\.?|ltd\.?|limited|llc|llp|plc|corp(?:oration)?\.?|b\.?\s?v\.?|n\.?\s?v\.?|s\.?\s?a\.?|s\.?\s?l\.?|s\.?\s?r\.?\s?l\.?|s\.?\s?p\.?\s?a\.?|sas|sarl|oy|ab|a\/s|aps|pty|ltda)\b/iu;
const MAP_ANCHOR_HREF_RE = /(?:google\.[^/]+\/maps|maps\.google\.|maps\.app\.goo\.gl|goo\.gl\/maps|maps\.apple\.com|openstreetmap\.org|bing\.com\/maps)/iu;

function readCellCompanyName(
  cell: Element,
  valid: (text: string) => string | undefined,
  labelOf: (el: Element) => string,
): string | undefined {
  // 1) Explicit bold first segment inside a multi-line cell (e.g. <span style="font-weight:bold">Company<br></span>...)
  const bold = cell.querySelector('strong,b,[style*="font-weight:bold"],[style*="font-weight: bold"],[style*="font-weight:700"]');
  if (bold) {
    const firstBoldLine = titleText(bold, valid).split(/\n/u)[0]?.trim() ?? '';
    const v = valid(firstBoldLine);
    if (v) return v;
  }
  // 2) Full cell label when the cell is a pure company-name cell (preserves both inline <span> fragments
  // like "<span>ACME</span> <span>TECH</span> GmbH" and two-line full corporate names without truncating at <br>).
  const hasPre = Boolean(cell.querySelector('pre'));
  if (!hasPre) {
    const flatRaw = labelOf(cell);
    if (flatRaw && !PRE_LINE_CHANNEL_OR_ADDR_RE.test(flatRaw)) {
      const flat = valid(flatRaw);
      if (flat) return flat;
      const firstInline = valid(firstInlineLineText(cell));
      if (firstInline) return firstInline;
    }
  }

  // 3) Multi-line cell (<pre> or <br>-separated spans) where line 1 may be a contact name and line 2 the company name
  const lines: string[] = [''];
  const walk = (n: Node) => {
    for (const child of n.childNodes) {
      if (child.nodeType === 3) {
        const parts = (child.textContent ?? '').split(/\r?\n/u);
        lines[lines.length - 1] += parts[0] ?? '';
        for (let i = 1; i < parts.length; i += 1) lines.push(parts[i] ?? '');
      } else if (child.nodeType === 1) {
        const el = child as Element;
        if (SKIP_LABEL_TAGS.has(el.localName)) continue;
        if (el.localName === 'br') lines.push('');
        else if (BLOCK_BREAK_TAGS.has(el.localName)) {
          lines.push('');
          walk(el);
          lines.push('');
        } else {
          walk(el);
        }
      }
    }
  };
  walk(cell);
  const cleanLines = lines
    .map(l => stripInvisibleFormat(l).replace(/\s+/gu, ' ').trim())
    .filter(l => l.length >= 2 && l.length <= 140);
  if (cleanLines.length === 0) return undefined;
  const first = cleanLines[0]!;
  let second = cleanLines[1];
  // Split glued "<CompanyName><StreetNumber Street>" when inline spans lack a <br> (e.g. "Acme Financial123 Main Avenue")
  if (second) {
    const glued = /^([\p{L}][\p{L}\s.'’&-]{2,60}?)(\d{1,5}\s+[A-Z][\p{L}\s.'’-]{2,60})$/u.exec(second);
    if (glued && PRE_LINE_CHANNEL_OR_ADDR_RE.test(glued[2]!)) {
      second = glued[1]!.trim();
    }
  }
  const restHasContactOrAddress = cleanLines.slice(2, 8).some(l => /\d/u.test(l) || PRE_LINE_CHANNEL_OR_ADDR_RE.test(l));
  // If line 1 looks like a bare 2-3 word personal name (including mixed-case surnames like LaRue / McCarthy,
  // no digits, no legal suffix, no comma/&) and line 2 is a valid non-address company name followed by contact/address lines, pick line 2.
  const firstLooksBarePerson =
    BARE_PERSON_LINE_RE.test(first) &&
    !LEGAL_FORM_ANYWHERE_RE.test(first) &&
    !BARE_PERSON_ORG_WORD_RE.test(first) &&
    !/\d|,|&/u.test(first);
  if (firstLooksBarePerson && second) {
    if (!PRE_LINE_CHANNEL_OR_ADDR_RE.test(second)) {
      const v2 = valid(second);
      if (v2 && (LEGAL_FORM_ANYWHERE_RE.test(v2) || restHasContactOrAddress)) {
        return v2;
      }
    } else if (restHasContactOrAddress) {
      // Line 1 is a person name and line 2 is already the street address (company name omitted from text cell, e.g. logo-only col 0):
      // never emit the contact person's name as the company name; let row fallback read the logo/website domain instead.
      return undefined;
    }
  }
  if (!PRE_LINE_CHANNEL_OR_ADDR_RE.test(first)) {
    const v1 = valid(first);
    if (v1) return v1;
  }
  if (second && !PRE_LINE_CHANNEL_OR_ADDR_RE.test(second)) {
    return valid(second);
  }
  return undefined;
}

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
  extraPanels?: readonly Element[];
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

type WebsiteBindStrength = 'exact' | 'company_name' | 'label_word' | 'label_structural';

type ReadCard = {
  card: Omit<DirectoryCardEvidence, 'key'>;
  /** The name came from a title element rather than a link, image or plain text. */
  titled: boolean;
  /** Outside-site domains this card bound or found ambiguous. */
  linkDomains: string[];
  /** True when the bound website came from the sibling Contact-column foreignBranch release. */
  contactColWebsite?: boolean;
  /** Enhanced mode only: strength of website binding for cross-card ownership checks. */
  websiteStrength?: WebsiteBindStrength;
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

function onlyLinkField(container: Element, anchor: Element, enhanced = false) {
  if (container.querySelectorAll('a[href]').length !== 1) return false;
  if ([...container.querySelectorAll('img')].some(img => !anchor.contains(img))) return false;
  const remaining = (container.textContent ?? '').replace(anchor.textContent ?? '', '').trim();
  if (!remaining) return true;
  if (/^(?:(?:official|company)\s+)?(?:web\s*site|webseite|site\s*web|sitio\s*web|web|site|homepage|url)\s*:?$/iu.test(remaining)) {
    return true;
  }
  return enhanced && isMultilingualWebsiteLabel(remaining);
}

const COMPACT_CONTACT_TOKEN_RE = /^(?:[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,24}|\+?[\d\s().-]{6,24})$/u;

const BLOCK_BREAK_TAGS = new Set([
  'address', 'article', 'aside', 'blockquote', 'dd', 'div', 'dl', 'dt',
  'fieldset', 'figcaption', 'figure', 'footer', 'form', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
  'header', 'hr', 'li', 'main', 'nav', 'ol', 'p', 'pre', 'section',
  'table', 'tbody', 'td', 'tfoot', 'th', 'thead', 'tr', 'ul',
]);
const SKIP_LABEL_TAGS = new Set(['script', 'style', 'noscript', 'template']);

/** Read element text while turning <br> and block-level boundaries into spaces so multi-line names do not glue together. */
function spacedText(el: Element, enhanced = false): string {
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
          const hasLangSwitch = enhanced && childEl.hasAttribute('lang');
          const beforeLen = parts.length;
          walk(childEl);
          if (hasLangSwitch && parts.length > beforeLen) {
            const inner = parts.slice(beforeLen).join('');
            const nextText = child.nextSibling?.textContent ?? '';
            if (/[A-Za-z0-9]$/u.test(inner) && /^[\u3040-\u30FF\u4E00-\u9FFF]/u.test(nextText)) {
              parts.push(' ');
            }
          }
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
function titleText(el: Element, valid: (text: string) => string | undefined, enhanced = false) {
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
  if (enhanced && clean.length >= 2) {
    // Strip trailing membership-tier subtitle lines separated by <br> (e.g. "Acme Sp. z o.o.<br>– członek wspierający")
    // while keeping genuine company taglines/continuations (e.g. "Acme AG<br>Die Manufaktur" or "Northstar<br>Coatings AG").
    while (clean.length >= 2) {
      const tailClean = clean[clean.length - 1]!.replace(/^[–—-]\s*/u, '').trim();
      if (tailClean && TIER_BADGE.test(tailClean)) {
        clean.pop();
      } else {
        break;
      }
    }
    if (clean.length === 1) return clean[0]!;
  }
  const legal = clean.filter(line => valid(line) && LEGAL_FORM.test(line));
  if (legal.length === 1) {
    if (!enhanced) return legal[0]!;
    // In enhanced mode, only drop the non-legal line(s) when the legal line already repeats a distinctive
    // brand token from the other line (e.g. "ASAsoft®<br>ASAsoft (Canada) Inc."); otherwise <br> is a visual
    // line wrap inside a single company name (e.g. "NORTHSTAR<br>COATINGS AG").
    const legalFolded = foldAffinityText(legal[0]!);
    const otherLines = clean.filter(l => l !== legal[0]);
    const repeatsBrand = otherLines.some(other =>
      foldAffinityText(other)
        .split(/[^a-z0-9]+/u)
        .some(tok => tok.length >= 3 && !CONTACT_COL_GENERIC_TOKENS.has(tok) && legalFolded.includes(tok)),
    );
    if (repeatsBrand) return legal[0]!;
  }
  return clean.join(' ');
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
  const structuredB2b = parseB2bDirectoryDocument(document, pageUrl);
  if (structuredB2b && (structuredB2b.companies.length > 0 || structuredB2b.cphiIndexUrl)) {
    return b2bDirectoryCompaniesToListingEvidence(structuredB2b, pageUrl, pageDigest);
  }
  const directory = findAssociationDirectoryByDomain(sourceDomain);
  const entryPath = directory ? new URL(directory.directoryUrl).pathname.replace(/\/$/u, '') : undefined;
  const path = page.pathname.replace(/\/$/u, '');
  const suffix = entryPath !== undefined && path.startsWith(entryPath + '/') ? path.slice(entryPath.length) : '';
  const overlay = path === entryPath || /^\/page\/[1-9]\d{0,5}$/u.test(suffix) ? directory?.cardOverlay : undefined;
  const memberContactAddress = directoryMemberContactAddressEnabled();
  const scope = directoryContentScope(document, memberContactAddress);
  const { elements, dialogs } = scope;
  let excluded = scope.excluded;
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
    const cleaned = cleanDirectoryCardName(memberContactAddress ? stripInvisibleFormat(text) : text);
    const enhancedBlocked = memberContactAddress && cleaned && (
      isMultilingualWebsiteLabel(cleaned) ||
      ENHANCED_NON_COMPANY_TITLE_RE.test(cleaned) ||
      FAQ_QUESTION_TITLE_RE.test(cleaned) ||
      TAXONOMY_COUNT_ITEM_RE.test(cleaned)
    );
    const name = cleaned && !enhancedBlocked && validCompanyName(cleaned) && !CATEGORY_TITLES.test(cleaned) &&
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
    if (memberContactAddress) {
      text = text.replace(ENHANCED_PHOTO_PREFIX_RE, '').trim();
    }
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
  // Enhanced mode: exact external URLs repeated across >= 60% (>= 5) of candidate cards (widget/map/CMS credits).
  let boilerplateHrefs: ReadonlySet<string> | undefined;
  const sourceHostLabel = (sourceDomain.split('.')[0] ?? '').replace(/[^a-z0-9]/giu, '').toLowerCase();
  const pageLangHint = memberContactAddress ? (document.documentElement?.getAttribute('lang')?.trim() || undefined) : undefined;
  const pageTldCountryHint = memberContactAddress
    ? (() => {
        const tld = sourceDomain.split('.').pop()?.toUpperCase();
        return tld && /^[A-Z]{2}$/u.test(tld) ? tld : undefined;
      })()
    : undefined;
  const cardKey = (s: string) => directoryNameKey(memberContactAddress ? stripInvisibleFormat(s) : s);
  const tableHeaderCache = new WeakMap<Element, Element[]>();
  const getTableHeaders = (table: Element | null): Element[] => {
    if (!table) return [];
    let cached = tableHeaderCache.get(table);
    if (!cached) {
      cached = memberContactAddress
        ? getDirectoryTableHeaderCells(table)
        : [...table.querySelectorAll('thead th, tr:first-child > th')];
      tableHeaderCache.set(table, cached);
    }
    return cached;
  };
  const isHostAssociationSelfCard = (cardName: string, cardWebsite: string | undefined, cardNode: Element): boolean => {
    if (!memberContactAddress || cardWebsite || sourceHostLabel.length < 4) return false;
    const compactName = foldAffinityText(cardName).replace(/[^a-z0-9]/gu, '');
    if (!compactName) return false;
    const matchesHostBrand =
      compactName === sourceHostLabel ||
      (compactName.startsWith(sourceHostLabel) &&
        compactName.length <= sourceHostLabel.length + 14 &&
        /(?:council|association|federation|society|alliance|chapter|network|institute|union|group|org)$/u.test(compactName.slice(sourceHostLabel.length)));
    if (!matchesHostBrand) return false;
    // Never reject a real member whose card has an email or link on an external non-source domain.
    const hasExternalMail = [...cardNode.querySelectorAll('a[href^="mailto:" i]')].some(a => {
      const m = (a.getAttribute('href') ?? '').slice(7).split('?')[0]?.trim().toLowerCase();
      const dom = m && m.includes('@') ? m.split('@')[1] : undefined;
      return Boolean(dom && dom !== sourceDomain && !dom.endsWith('.' + sourceDomain));
    });
    return !hasExternalMail;
  };
  const anchorMatchesBareHost = (rawHref: string | null | undefined, visibleText: string): boolean => {
    const cleanHref = sanitizeCardHref(rawHref);
    if (!cleanHref || /^(?:https?:)?\/\//iu.test(cleanHref) || /^www\./iu.test(cleanHref) || cleanHref.includes('?')) {
      return false;
    }
    const hostCand = cleanHref.split(/[/?#]/u)[0]?.toLowerCase() ?? '';
    if (!hostCand.includes('.')) return false;
    const textDom = normalizeDirectoryCardWebsiteDomain(sanitizeCardHref(visibleText), sourceDomain);
    const hrefDom = directoryCardWebsiteHost(hostCand, sourceDomain);
    return Boolean(textDom && hrefDom && textDom === hrefDom);
  };
  const resolvedAnchorCache = new WeakMap<Element, { url: URL; domain: string } | null>();
  const resolveEnhancedExternalAnchor = (anchor: Element): { url: URL; domain: string } | null => {
    if (excluded.has(anchor)) return null;
    let cached = resolvedAnchorCache.get(anchor);
    if (cached === undefined) {
      cached = null;
      const rawHref = anchor.getAttribute('href');
      const allowBareDomain = anchorMatchesBareHost(rawHref, anchor.textContent ?? '');
      const norm = normalizeEnhancedCardHref(rawHref, sourceDomain, { allowBareDomain });
      if (norm.href) {
        const url = URL.parse(norm.href, pageUrl);
        if (url && !url.username && !url.password && !OUTBOUND_PATH.test(url.pathname) && ![...url.searchParams.keys()].some(key => OUTBOUND_PARAMETER.test(key))) {
          const dom = directoryCardWebsiteHost(url.hostname, sourceDomain);
          if (dom && !SHORT_LINK_DOMAINS.has(dom) && !isNonCompanyWebsiteUrl(url, dom)) {
            cached = { url, domain: dom };
          }
        }
      }
      resolvedAnchorCache.set(anchor, cached);
    }
    if (!cached || boilerplateHrefs?.has(cached.url.href)) return null;
    return cached;
  };
  const onlyExternalWebsiteField = (container: Element, anchor: Element): boolean => {
    const allLinks = [...container.querySelectorAll('a[href]')];
    const extWebLinks = allLinks.filter(a => {
      if (ACTION_LINK.test(a.getAttribute('href') ?? '')) return false;
      const resolved = resolveEnhancedExternalAnchor(a);
      return Boolean(resolved);
    });
    if (extWebLinks.length !== 1 || extWebLinks[0] !== anchor) return false;
    if ([...container.querySelectorAll('img')].some(img => !anchor.contains(img) && Boolean(imageCompanyName(img)))) {
      return false;
    }
    let remaining = stripInvisibleFormat(container.textContent ?? '');
    for (const a of allLinks) {
      const aTxt = stripInvisibleFormat(a.textContent ?? '');
      if (aTxt) remaining = remaining.replace(aTxt, ' ');
    }
    remaining = remaining.replace(/\s+/gu, ' ').trim();
    if (!remaining) return true;
    const trimPunctEdges = (seg: string): string => {
      let a = 0;
      let b = seg.length;
      while (a < b && ':-\u2013\u2014, \t\n\r'.includes(seg[a]!)) a += 1;
      while (b > a && ':-\u2013\u2014, \t\n\r'.includes(seg[b - 1]!)) b -= 1;
      return seg.slice(a, b).trim();
    };
    const segments = remaining
      .split(/[\r\n|•·;/]+/u)
      .map(trimPunctEdges)
      .filter(Boolean);
    return segments.every(seg => {
      if (COMPACT_CONTACT_TOKEN_RE.test(seg)) return true;
      if (WEBSITE_LABEL.test(seg) || isMultilingualWebsiteLabel(seg, true)) return true;
      const kind = classifyDirectoryLabel(seg, { tableHeader: true, pageLangHint, pageTldCountryHint });
      return kind === 'website' || kind === 'email' || kind === 'phone' || kind === 'fax' || kind === 'person';
    });
  };
  function readCard(node: Element, members?: Set<Element>, extraPanels?: readonly Element[]): ReadCard | undefined {
    checkBudget();
    // The card's only child carrying all of its text is a layout wrapper, not another member.
    const onlyChild = node.children.length === 1 ? node.firstElementChild : null;
    const singleChild = onlyChild && (node.textContent ?? '').trim() === (onlyChild.textContent ?? '').trim()
      ? onlyChild : null;
    // A whole-card link around this card only (建议-5).
    const outer = node.parentElement?.localName === 'a' && node.parentElement.hasAttribute('href') &&
      node.parentElement.children.length === 1 && !excluded.has(node.parentElement) ? node.parentElement : undefined;
    const extraPanelSet = extraPanels && extraPanels.length > 0 ? new Set(extraPanels) : undefined;
    const inExtraPanel = (el: Element) => {
      if (!extraPanelSet) return false;
      for (let ancestor: Element | null = el; ancestor; ancestor = ancestor.parentElement) {
        if (extraPanelSet.has(ancestor)) return true;
        if (members?.has(ancestor)) return false;
      }
      return false;
    };
    const owned = (el: Element) => {
      if (el === outer) return true;
      if (excluded.has(el)) return false;
      if (extraPanelSet && inExtraPanel(el)) return true;
      for (let ancestor: Element | null = el; ancestor && ancestor !== node; ancestor = ancestor.parentElement) {
        if (members?.has(ancestor) || (ancestor !== singleChild && (ancestor.localName === 'article' ||
            ancestor.hasAttribute('data-member-id') || hasClassToken(ancestor, 'member-card')))) return false;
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
      const text = isTitle(el) ? titleText(el, validName, memberContactAddress) : spacedText(el, memberContactAddress);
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
        if (
          WEBSITE_LABEL.test(attribute) ||
          (memberContactAddress && isMultilingualWebsiteLabel(attribute)) ||
          /^(?:https?:\/\/|www\.)\S+$|^[\w.-]+\.[a-z]{2,}\/?$/iu.test(attribute)
        ) return attribute;
        if (img && TIER_BADGE.test(cleanDirectoryCardName(attribute) ?? attribute)) continue;
        const cleaned = attributeCompanyName(attribute)?.name;
        if (cleaned) return cleaned;
      }
      if (memberContactAddress && el.localName === 'a' && img) {
        for (const imgAttr of [img.getAttribute('alt'), img.getAttribute('title')]) {
          const aVal = imgAttr?.replace(/\s+/gu, ' ').trim();
          if (aVal && (WEBSITE_LABEL.test(aVal) || isMultilingualWebsiteLabel(aVal))) {
            return aVal;
          }
        }
      }
      return (img && imageCompanyName(img)) || '';
    };
    // Single direct DOM walk over `node` collects titles, anchors, images, businessText nodes, and sub-lists
    // without invoking css-select multiple times per card.
    const cardTitleEls: Element[] = [];
    const cardAnchors: Element[] = [];
    const cardImagesWithAltOrTitle: Element[] = [];
    const cardBusinessTextEls: Element[] = [];
    let cardHasSubList = false;
    {
      let walkCount = 0;
      const scanCard = (cur: Element) => {
        for (let c = cur.firstElementChild; c; c = c.nextElementSibling) {
          if ((++walkCount & 63) === 0) checkBudget();
          const t = c.localName;
          if (isTitle(c)) cardTitleEls.push(c);
          if (t === 'a' && c.hasAttribute('href')) cardAnchors.push(c);
          else if (t === 'img' && (c.hasAttribute('alt') || c.hasAttribute('title'))) cardImagesWithAltOrTitle.push(c);
          else if (!cardHasSubList && (t === 'ul' || t === 'ol')) cardHasSubList = true;
          if (
            c.getAttribute('itemprop') === 'industry' ||
            c.hasAttribute('data-member-products') ||
            ((c.getAttribute('class') ?? '').includes('member-') && (c.classList.contains('member-products') || c.classList.contains('member-services')))
          ) {
            cardBusinessTextEls.push(c);
          }
          scanCard(c);
        }
      };
      scanCard(node);
    }
    let allyTitleEl: Element | undefined;
    const rawHeadings: Array<{ el: Element; lbl: string }> = [];
    let hasSlashHeading = false;
    for (const el of cardTitleEls) {
      checkBudget();
      if (!owned(el) || dialogs.has(el)) continue;
      const lbl = labelOf(el);
      if (validName(lbl)) {
        rawHeadings.push({ el, lbl });
        if (!hasSlashHeading && lbl.includes('/') && !hasMatchingDescendant(el, c => c.localName === 'a' && c.hasAttribute('href')) && isLocationSlashHeading(lbl)) {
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
        !lbl.includes('/') || hasMatchingDescendant(el, c => c.localName === 'a' && c.hasAttribute('href')) || !isLocationSlashHeading(lbl),
      );
      if (hasNonSlashHeading) {
        headings = rawHeadings
          .filter(({ el, lbl }) => !lbl.includes('/') || hasMatchingDescendant(el, c => c.localName === 'a' && c.hasAttribute('href')) || !isLocationSlashHeading(lbl))
          .map(h => h.el);
      } else {
        const quickAnchors = (node.localName === 'a' && node.hasAttribute('href') ? [node]
          : [...(outer ? [outer] : []), ...cardAnchors])
          .filter(a => owned(a) && !ACTION_LINK.test(a.getAttribute('href') ?? ''));
        const anchorNameKeys = new Set(
          quickAnchors.map(a => validName(labelOf(a))).filter((v): v is string => !!v).map(directoryNameKey),
        );
        headings = rawHeadings
          .filter(({ el, lbl }) => {
            if (!lbl.includes('/') || hasMatchingDescendant(el, c => c.localName === 'a' && c.hasAttribute('href')) || !isLocationSlashHeading(lbl)) return true;
            const left = lbl.split(/\s*\/\s*/u)[0]?.trim() ?? '';
            return !(left && anchorNameKeys.has(directoryNameKey(left)));
          })
          .map(h => h.el);
      }
    }
    // Prefer explicit card titles. Later headings often label the products or contact section.
    const explicitHeading = headings.find(isExplicitCardTitle);
    const hasStructuralHeading = headings.some(el => isStructuralTitle(el) || (el.localName === 'strong' && Boolean(el.parentElement?.classList.contains('card-header'))));
    let heading: Element | undefined = explicitHeading ?? headings[0];
    let usedEnhancedFallbackTitle = false;
    let overrideHeadingName: string | undefined;
    if (memberContactAddress && !hasStructuralHeading && node.localName !== 'tr') {
      const fallbackTitles = (ENHANCED_TITLE_FALLBACK_PRED(node)
        ? [node]
        : collectDescendantsByPred(node, ENHANCED_TITLE_FALLBACK_PRED)
      ).filter(el => owned(el) && !dialogs.has(el) && validName(labelOf(el)));
      if (fallbackTitles.length > 0) {
        const fbIds = new Set(fallbackTitles.map(el => cardKey(validName(labelOf(el))!)));
        if (fbIds.size === 1) {
          heading = fallbackTitles[0];
          usedEnhancedFallbackTitle = true;
        }
      }
      // Generic structural leading-title fallback: when a non-table card container has no heading/title element,
      // accept a compact first text child (e.g. accordion trigger <p> or leading <div>/<a>) ONLY when followed
      // by sibling detail content (table/address/contacts/link) and not itself a multi-block wrapper.
      if (!usedEnhancedFallbackTitle && !heading && node.children.length >= 2) {
        let leadCandidate: Element | undefined;
        let idx = 0;
        for (let c = node.firstElementChild; c && idx < 2; c = c.nextElementSibling, idx += 1) {
          if (!owned(c) || dialogs.has(c)) continue;
          const t = c.localName;
          if (t === 'img' || t === 'figure' || t === 'picture' || t === 'svg' || t === 'hr') continue;
          if (!LEADING_TITLE_TAGS.has(t)) break;
          const blockedTags = t === 'a' ? BLOCK_FOR_LEADING_LINK : BLOCK_FOR_LEADING_NON_LINK;
          if (hasMatchingDescendant(c, sub => blockedTags.has(sub.localName))) break;
          const lbl = labelOf(c).trim();
          if (
            lbl.length >= 2 &&
            lbl.length <= 120 &&
            !lbl.includes(':') &&
            !/@|https?:\/\/|www\./iu.test(lbl) &&
            !PRE_LINE_CHANNEL_OR_ADDR_RE.test(lbl) &&
            !/^\+?\d[\d\s().-]{6,}$/u.test(lbl) &&
            validName(lbl)
          ) {
            leadCandidate = c;
          }
          break;
        }
        if (leadCandidate && leadCandidate.nextElementSibling) {
          let siblingHasDetail = false;
          for (let sib: Element | null = leadCandidate.nextElementSibling; sib; sib = sib.nextElementSibling) {
            if (!owned(sib) || dialogs.has(sib)) continue;
            if (nodeHasQuickBusinessDetail(sib) || DETAIL_SIGNAL_PRED(sib) || hasMatchingDescendant(sib, DETAIL_SIGNAL_PRED)) {
              siblingHasDetail = true;
              break;
            }
          }
          if (siblingHasDetail) {
            heading = leadCandidate;
            usedEnhancedFallbackTitle = true;
          }
        }
      }
      // Labeled company-name fallback (e.g. "<p>Company Name: <span>Acme</span></p>" or "<p>Navn: Acme</p>")
      // inside a heading-less member card carrying business details (address/phone/email/website).
      if (!usedEnhancedFallbackTitle && !heading && node.children.length <= 24 && cardAnchors.length <= 16 && cardTitleEls.length <= 20) {
        const labeledHits: Array<{ el: Element; name: string; key: string }> = [];
        let visited = 0;
        const isShallowLeafDiv = (el: Element): boolean => {
          if (!el.firstElementChild) return true;
          if (el.children.length > 4) return false;
          for (let ch: Element | null = el.firstElementChild; ch; ch = ch.nextElementSibling) {
            if (BLOCK_BREAK_TAGS.has(ch.localName) || ch.firstElementChild) return false;
          }
          return true;
        };
        const scanLabeledCompany = (cur: Element, depth: number) => {
          if (depth > 5 || visited >= 36) return;
          for (let c = cur.firstElementChild; c && visited < 36; c = c.nextElementSibling) {
            if (!owned(c) || dialogs.has(c)) continue;
            const t = c.localName;
            if (t === 'script' || t === 'style' || t === 'noscript' || t === 'template' || t === 'img' || t === 'svg') continue;
            visited += 1;
            if (t === 'p' || t === 'li' || t === 'dt' || (t === 'div' && isShallowLeafDiv(c))) {
              const txt = stripInvisibleFormat(spacedText(c, true)).replace(/\s+/gu, ' ').trim();
              if (txt.length >= 5 && txt.length <= 150) {
                const colonMatch = /^([\p{L}\s.-]{2,32})[:：]\s*(.+)$/u.exec(txt);
                if (colonMatch) {
                  const rawLbl = colonMatch[1]!.trim();
                  const rawVal = colonMatch[2]!.trim();
                  const isCoLabel =
                    isMultilingualCompanyHeader(rawLbl) ||
                    classifyDirectoryLabel(rawLbl, {
                      tableHeader: true,
                      pageLangHint,
                      pageTldCountryHint,
                      valueHint: rawVal,
                    }) === 'company';
                  if (isCoLabel && rawVal.length >= 2 && rawVal.length <= 120 && !/@|https?:\/\/|www\./iu.test(rawVal)) {
                    const vn = validName(rawVal);
                    if (vn) {
                      labeledHits.push({ el: c, name: vn, key: cardKey(vn) });
                    }
                  }
                }
              }
              continue;
            }
            if (t === 'div' || t === 'section' || t === 'article' || t === 'dl' || t === 'ul' || t === 'ol') {
              scanLabeledCompany(c, depth + 1);
            }
          }
        };
        scanLabeledCompany(node, 0);
        const uniqKeys = new Set(labeledHits.map(h => h.key));
        if (uniqKeys.size === 1 && labeledHits[0]) {
          const hit = labeledHits[0];
          const cardVis = boundedVisibleText(node, 800);
          const hasJobTitleLabel = /\b(?:stilling|title|position|role|fonction|cargo|stanowisko|teht[äa]v[äa]|beoszt[áa]s|beruf|funktion|job\s*title)\s*[:：]/iu.test(cardVis);
          const looksLikePersonStaff =
            !LEGAL_FORM_ANYWHERE_RE.test(hit.name) &&
            (looksLikePersonCardName(hit.name) || (hasJobTitleLabel && hit.name.split(/\s+/u).length <= 3));
          const hasCardDetail =
            nodeHasQuickBusinessDetail(node) ||
            /\b(?:website|webside|web|honlap|address|adresse|city|state|zip|phone|tlf|tel|email)\s*[:：]/iu.test(cardVis);
          if (hasCardDetail && !looksLikePersonStaff) {
            heading = hit.el;
            overrideHeadingName = hit.name;
            usedEnhancedFallbackTitle = true;
          }
        }
      }
    }
    if (heading && !usedEnhancedFallbackTitle) {
      const identities = new Set<string>();
      const sameTagHeadings = headings.filter(el => (explicitHeading ? isExplicitCardTitle(el) : el.localName === heading!.localName));
      for (const el of sameTagHeadings) {
        const peerName = validName(labelOf(el));
        if (peerName) identities.add(cardKey(peerName));
      }
      if (identities.size > 1) {
        let resolvedStrong = false;
        if (memberContactAddress && !hasStructuralHeading && (heading.localName === 'strong' || heading.localName === 'b')) {
          // Case A: Split adjacent <strong>/<b> fragments inside one leading <p>/<div> (e.g. "<strong>Halas</strong><strong>pack Bt.</strong>"
          // or "<strong>Line 1,</strong><br><strong>Line 2 Kft.</strong>").
          const firstParent = sameTagHeadings[0]?.parentElement;
          if (firstParent && (firstParent.localName === 'p' || firstParent.localName === 'div') && sameTagHeadings.every(h => h.parentElement === firstParent)) {
            let contiguous = true;
            const mergedParts: string[] = [];
            for (let i = 0; i < sameTagHeadings.length; i += 1) {
              const cur = sameTagHeadings[i]!;
              mergedParts.push(spacedText(cur));
              if (i + 1 < sameTagHeadings.length) {
                const next = sameTagHeadings[i + 1]!;
                let sep = ' ';
                let cursor: Node | null = cur.nextSibling;
                let reached = false;
                while (cursor) {
                  if (cursor === next) { reached = true; break; }
                  if (cursor.nodeType === 1 && (cursor as Element).localName === 'br') {
                    sep = ' ';
                  } else if (cursor.nodeType === 3 && !/\S/u.test(cursor.nodeValue ?? '')) {
                    sep = ' ';
                  } else {
                    contiguous = false;
                    break;
                  }
                  cursor = cursor.nextSibling;
                }
                if (!reached || !contiguous) { contiguous = false; break; }
                mergedParts.push(sep);
              }
            }
            if (contiguous) {
              const combinedName = validName(mergedParts.join('').replace(/\s+/gu, ' ').trim());
              if (combinedName) {
                overrideHeadingName = combinedName;
                resolvedStrong = true;
              }
            }
          }
          // Case B: Multi-branch same-company card where all bold headings share the same company + legal-form prefix
          // (e.g. "ACME Kft. – City A" and "ACME Kft. – City B").
          if (!resolvedStrong && sameTagHeadings.length >= 2) {
            const branchPrefixes = sameTagHeadings
              .map(h => validName(labelOf(h)) ?? '')
              .map(n => n.split(/\s+[–—-]\s+/u)[0]?.trim() ?? '');
            const firstPref = branchPrefixes[0] ?? '';
            if (
              firstPref.length >= 4 &&
              branchPrefixes.every(p => cardKey(p) === cardKey(firstPref))
            ) {
              overrideHeadingName = validName(labelOf(sameTagHeadings[0]!));
              resolvedStrong = Boolean(overrideHeadingName);
            }
          }
          // Case C: Multiple unlinked inline <strong>/<b> emphasis spans inside a card's prose description
          // (with no structural heading h1-h6 / name-marker and at most one external company website).
          if (!resolvedStrong) {
            const isInlineProseBoldOnly = headings.every(
              h => (h.localName === 'strong' || h.localName === 'b') && !h.closest('a[href]') && !hasMatchingDescendant(h, c => c.localName === 'a' && c.hasAttribute('href')),
            );
            if (isInlineProseBoldOnly) {
              const cardExtDomains = new Set<string>();
              for (const a of cardAnchors) {
                if (!owned(a)) continue;
                const resolved = resolveEnhancedExternalAnchor(a);
                if (resolved) {
                  cardExtDomains.add(resolved.domain);
                  if (cardExtDomains.size > 1) break;
                }
              }
              if (cardExtDomains.size <= 1) {
                heading = undefined;
                resolvedStrong = true;
              }
            }
          }
        }
        if (!resolvedStrong) return undefined;
      }
    }
    const id = node.getAttribute('data-member-id');
    const modal = overlay?.kind === 'mta_member_modal' && id && /^\d+$/u.test(id)
      ? node.querySelector(`[id="memberProfileModal${id}"]`) : undefined;
    const modalField = (label: string) => modal ? [...modal.querySelectorAll('h2,h3,h4')].find(el =>
      el.textContent?.trim().toLowerCase() === label)?.parentElement : undefined;
    const extraPanelAnchors = extraPanels?.flatMap(p => collectDescendantsByPred(p, c => c.localName === 'a' && c.hasAttribute('href'))) ?? [];
    const allAnchors = node.localName === 'a' && node.hasAttribute('href') ? [node, ...extraPanelAnchors]
      : [...(outer ? [outer] : []), ...cardAnchors, ...extraPanelAnchors];
    const anchors = allAnchors.filter(owned);
    if (node.localName === 'li' && cardHasSubList &&
        (!heading || heading.localName === 'strong' || heading.localName === 'b') &&
        !anchors.some(a => a.closest('li') === node)) return undefined;
    const tableRow = node.localName === 'tr';
    const cells = tableRow ? [...node.children].filter(c => c.localName === 'td' || c.localName === 'th') : [];
    if (tableRow && !cells.some(c => c.localName === 'td')) return undefined;
    const headers = tableRow ? getTableHeaders(node.closest('table')) : [];
    const nameIndex = headers.findIndex(h => {
      const rawH = h.textContent?.trim() ?? '';
      if (memberContactAddress) {
        return isMultilingualCompanyHeader(stripInvisibleFormat(rawH));
      }
      return /^(?:(?:company|member|business|organisation|organization|firm)(?:\s+name)?|name|empresa|associad[oa]s?|mitglied(?:er)?|firma|bedrijf|naam)$/iu
        .test(rawH);
    });
    const defaultIndex = (() => {
      if (cells.length > 1 && /^#?\d+[.)]?$/u.test(cells[0]?.textContent?.trim() ?? '')) return 1;
      if (memberContactAddress && cells.length > 1) {
        const c0Text = (cells[0]?.textContent ?? '').replace(/\s+/gu, ' ').trim();
        if (!c0Text && !imageCompanyName(cells[0]?.querySelector('img') ?? cells[0]!)) {
          const nextNonEmpty = cells.findIndex((c, idx) => idx > 0 && (c.textContent ?? '').replace(/\s+/gu, ' ').trim().length >= 2);
          if (nextNonEmpty > 0) return nextNonEmpty;
        }
      }
      return 0;
    })();
    const firstCell = cells[nameIndex < 0 ? defaultIndex : nameIndex];
    const rowName = firstCell && (
      memberContactAddress
        ? readCellCompanyName(firstCell, validName, labelOf)
        : validName(directText(firstCell) || labelOf(firstCell))
    );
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
    const nameAnchors = anchors.filter(a => {
      const h = a.getAttribute('href') ?? '';
      if (ACTION_LINK.test(h)) return false;
      if (memberContactAddress && MAP_ANCHOR_HREF_RE.test(h)) return false;
      return true;
    });
    const images = cardImagesWithAltOrTitle.filter(owned);
    const tableRowFallbackName = (): string | undefined => {
      if (!memberContactAddress || !tableRow) return undefined;
      // When a table row's text cell omitted the company name (e.g. only person + address + website)
      // while a companion logo cell holds the brand logo, derive the brand name ONLY if corroborated by the row's single external website host.
      const rowDomains = new Set(
        nameAnchors
          .map(a => websiteDomain(URL.parse(hintOf(a)?.targetUrl ?? '')?.href ?? ''))
          .filter((d): d is string => Boolean(d && !SHORT_LINK_DOMAINS.has(d))),
      );
      const singleDomain = rowDomains.size === 1 ? [...rowDomains][0]! : undefined;
      const hostLabel = singleDomain ? (singleDomain.split('.')[0] ?? '').replace(/[^a-z0-9]/giu, '').toLowerCase() : '';
      if (hostLabel.length >= 3) {
        for (const img of node.querySelectorAll('img[src]')) {
          if (!owned(img)) continue;
          const src = img.getAttribute('src') ?? '';
          const base = decodeURIComponent(src.split(/[/?#]/u).filter(Boolean).pop() ?? '').replace(/\.[a-z0-9]{2,5}$/iu, '');
          const firstTok = base.split(/[_-]+/u)[0]?.trim() ?? '';
          if (firstTok && firstTok.toLowerCase().replace(/[^a-z0-9]/gu, '') === hostLabel) {
            const v = validName(firstTok);
            if (v) return v;
          }
        }
        return domainShapedName(singleDomain);
      }
      return undefined;
    };
    let name = (tableRow ? (rowName ?? tableRowFallbackName()) : overrideHeadingName ?? (heading ? validName(labelOf(heading)) :
      validName(node.getAttribute('data-name') ?? '') ??
      fromElements(nameAnchors, a => validName(labelOf(a))) ??
      fromElements(images, imageCompanyName) ??
      (node.localName === 'li' || node.localName === 'td' ? validName(directText(node)) : undefined))) ??
      (tableRow ? undefined : domainName());
    // Enhanced mode: for compact <p> cards headed by <strong>/<b>:
    // (a) preserve an immediately following same-line parenthetical alias ("<strong>Brand A/S</strong> (Alias A/S)<br>")
    // (b) when the bold heading is a short brand name followed by <br> and the full legal company name, promote the legal name.
    if (memberContactAddress && name && node.localName === 'p' && heading && (heading.localName === 'strong' || heading.localName === 'b')) {
      const sameLineAfterParts: string[] = [];
      const nextLineParts: string[] = [];
      let seenHeading = false;
      let pastBreak = false;
      for (let c = node.firstChild; c; c = c.nextSibling) {
        if (c === heading) {
          seenHeading = true;
          if (heading.querySelector('br')) pastBreak = true;
          continue;
        }
        if (!seenHeading) continue;
        if (c.nodeType === 1 && (c as Element).localName === 'br') {
          if (!pastBreak) {
            pastBreak = true;
            continue;
          }
          if (nextLineParts.join('').trim()) break;
          continue;
        }
        if (c.nodeType === 1) {
          const el = c as Element;
          if (el.localName === 'a' || BLOCK_BREAK_TAGS.has(el.localName)) break;
          if (!pastBreak && el.querySelector('br')) {
            const beforeBr = firstInlineLineText(el);
            if (beforeBr) sameLineAfterParts.push(beforeBr);
            pastBreak = true;
            continue;
          }
        }
        const txt = c.textContent ?? '';
        if (!pastBreak) sameLineAfterParts.push(txt);
        else nextLineParts.push(txt);
      }
      const sameLineTail = stripInvisibleFormat(sameLineAfterParts.join('')).replace(/\s+/gu, ' ').trim();
      if (sameLineTail && /^\([^)]{2,60}\)$/u.test(sameLineTail)) {
        const combined = validName(`${name} ${sameLineTail}`);
        if (combined) name = combined;
      }
      if (!LEGAL_FORM_ANYWHERE_RE.test(name)) {
        const nextLineRaw = stripInvisibleFormat(nextLineParts.join('')).replace(/\s+/gu, ' ').trim();
        const nextValid = nextLineRaw && LEGAL_FORM_ANYWHERE_RE.test(nextLineRaw) ? validName(nextLineRaw) : undefined;
        if (nextValid) {
          const shortTokens = foldAffinityText(name).split(/[^a-z0-9]+/u).filter(t => t.length >= 3);
          const fullFolded = foldAffinityText(nextValid);
          if (shortTokens.length > 0 && shortTokens.some(tok => fullFolded.includes(tok))) {
            name = nextValid;
          }
        }
      }
    }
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
    const branchMarkerCache = new Map<Element, Element[]>();
    const branchTitleCache = new Map<Element, Element[]>();
    const branchImgCache = new Map<Element, Element[]>();
    const foreignBranchStatus = (anchor: Element): 'same' | 'foreign' | 'contact_col' => {
      if (extraPanelSet && inExtraPanel(anchor)) return 'same';
      const split = nameSource && branchesUnder(node, anchor, nameSource);
      if (!split) return 'same';
      const ownedInBranch = (cache: Map<Element, Element[]>, pred: (el: Element) => boolean): Element[] => {
        let cached = cache.get(split.a);
        if (!cached) {
          cached = [];
          if (pred(split.a) && owned(split.a)) cached.push(split.a);
          const walk = (cur: Element) => {
            for (let c = cur.firstElementChild; c; c = c.nextElementSibling) {
              if (pred(c) && owned(c)) cached!.push(c);
              walk(c);
            }
          };
          walk(split.a);
          cache.set(split.a, cached);
        }
        return cached.filter(el => !anchor.contains(el));
      };
      const namesByCache = (cache: Map<Element, Element[]>, pred: (el: Element) => boolean) =>
        ownedInBranch(cache, pred).map(el => validName(labelOf(el)))
          .filter((value): value is string => !!value).map(directoryNameKey);
      if (namesByCache(branchMarkerCache, isNameMarker).some(key => key !== nameKey)) return 'foreign';
      // Same-shaped siblings (columns) whose link side does not restate this name.
      if (shapeOf(split.a) !== shapeOf(split.b) || namesByCache(branchTitleCache, isTitle).includes(nameKey)) return 'same';
      const branchImgs = ownedInBranch(branchImgCache, c => c.localName === 'img');
      if (branchImgs.length > 0) {
        if (memberContactAddress) {
          const allImgsOwnOrEmpty = branchImgs.every(img => {
            const imgCo = imageCompanyName(img);
            return !imgCo || directoryNameKey(imgCo) === nameKey;
          });
          if (allImgsOwnOrEmpty && onlyLinkField(split.a, anchor, true)) return 'same';
        }
        return 'foreign';
      }
      if (onlyLinkField(split.a, anchor, memberContactAddress)) return 'same';
      // A sibling section explicitly headed as a contact block ("Contact", "Kontakt", ...) with no other
      // company name, no images, no third-party relation wording, and a single external link belongs to this card
      // subject to listing-level name-domain affinity verification.
      const nonActionLinks = collectDescendantsByPred(split.a, c => c.localName === 'a' && c.hasAttribute('href'))
        .filter(a => owned(a) && !ACTION_LINK.test(a.getAttribute('href') ?? ''));
      const branchHeadings = collectDescendantsByPred(split.a, c => /^h[1-6]$/u.test(c.localName)).filter(owned);
      const branchText = spacedText(split.a);
      if (nonActionLinks.length === 1 && nonActionLinks[0] === anchor &&
          branchHeadings.length === 1 && namesByCache(branchTitleCache, isTitle).length === 0 &&
          /^(?:contact(?: details)?|kontakt(?:daten)?|ileti[şs]im|contato|contacto|coordonn[ée]es)$/iu.test(spacedText(branchHeadings[0]!)) &&
          !/\b(?:partner|distributor|agent|representative|dealer|reseller|subsidiary|parent|agency|via\s+our|vertrieb|vertretung|distributeur|repr[ée]sentant)\b/iu.test(branchText)) {
        return 'contact_col';
      }
      if (memberContactAddress && nonActionLinks.length === 1 && nonActionLinks[0] === anchor &&
          namesByCache(branchTitleCache, isTitle).length === 0 &&
          !/\b(?:partner|distributor|agent|representative|dealer|reseller|subsidiary|parent|agency|via\s+our|vertrieb|vertretung|distributeur|repr[ée]sentant)\b/iu.test(branchText)) {
        // Generic layout framework sibling blocks (e.g. Elementor widgets or grid columns inside one card)
        // carrying no foreign title and a single labelled/domain website link belong to this card.
        const splitClass = [...split.a.classList][0] ?? '';
        const anchorLbl = labelOf(anchor);
        const anchorDom = resolveEnhancedExternalAnchor(anchor)?.domain ?? websiteDomain(URL.parse(hintOf(anchor)?.targetUrl ?? '')?.href ?? '');
        const isOwnWebsiteLink = Boolean(
          anchorDom && (
            WEBSITE_LABEL.test(anchorLbl) ||
            isMultilingualWebsiteLabel(anchorLbl) ||
            isDomainTextCompatibleWithHost(anchorLbl, anchorDom, name, sourceDomain) ||
            directoryNameKey(anchorLbl) === nameKey
          ),
        );
        if (isOwnWebsiteLink && (GENERIC_LAYOUT_CLASS_RE.test(splitClass) || branchHeadings.length === 0)) {
          return 'same';
        }
      }
      return 'foreign';
    };
    const links = new Map<string, { url: string; href: string; basis: 'label' | 'company_name'; fromContactCol: boolean; strength: WebsiteBindStrength }>();
    let websiteRejection: DirectoryCardEvidence['websiteRejection'] =
      allAnchors.some(a => !anchors.includes(a) && /^(?:https?:)?\/\//iu.test(a.getAttribute('href') ?? ''))
        ? 'website.member_boundary' : undefined;
    const column = findLayoutColumn;
    const nameColumn = heading && column(heading);
    const multiCompanyRow = cells.filter(c => c !== firstCell).some(c => {
      if (memberContactAddress) {
        const colHeader = stripInvisibleFormat(headers[cells.indexOf(c)]?.textContent?.trim() ?? '');
        const colKind = colHeader
          ? classifyDirectoryLabel(colHeader, { tableHeader: true, pageLangHint, pageTldCountryHint })
          : undefined;
        // Ignore inline <strong>/<b> emphasis (e.g. bold city name inside an address cell) when checking
        // whether a table row packs multiple companies across columns.
        const hasTitle = collectDescendantsByPred(c, isTitle).some(el => {
          if (colKind === 'address' || colKind === 'street' || colKind === 'postalCode' || colKind === 'city' || colKind === 'region' ||
              colKind === 'country' || colKind === 'phone' || colKind === 'fax' || colKind === 'email' ||
              colKind === 'website' || colKind === 'person' || colKind === 'title') {
            return false;
          }
          if (isStructuralTitle(el)) {
            const otherCo = validName(labelOf(el));
            return Boolean(otherCo && cardKey(otherCo) !== nameKey);
          }
          const cellTxt = spacedText(c);
          const elTxt = spacedText(el);
          if (elTxt && cellTxt.length > elTxt.length + 2 && !cellTxt.startsWith(elTxt)) return false;
          const otherCo = validName(labelOf(el));
          return Boolean(otherCo && cardKey(otherCo) !== nameKey);
        });
        const imgs = [...c.querySelectorAll('img')];
        const hasForeignImg = imgs.some(img => {
          if (LOGO_COLUMN_HEADER_RE.test(colHeader)) return false;
          const imgCo = imageCompanyName(img);
          return Boolean(imgCo && cardKey(imgCo) !== nameKey);
        });
        const cellNonActionLinks = [...c.querySelectorAll('a[href]')].filter(a => !ACTION_LINK.test(a.getAttribute('href') ?? ''));
        const hasLinkedText = Boolean(
          cellNonActionLinks.length > 0 &&
          directText(c) &&
          !isMultilingualWebsiteLabel(colHeader, true) &&
          colKind !== 'website' &&
          colKind !== 'email' &&
          colKind !== 'person' &&
          !(cellNonActionLinks.length === 1 && onlyExternalWebsiteField(c, cellNonActionLinks[0]!)),
        );
        return hasTitle || hasForeignImg || hasLinkedText;
      }
      return !!c.querySelector(TITLE + ',img') || (!!c.querySelector('a[href]') && !!directText(c));
    });

    const websiteBlock = modalField('website');
    if (websiteBlock && /\bhttps?(?:\/\/|:\/(?!\/)|:\/\/https?[:/])/iu.test(websiteBlock.textContent ?? '')) {
      websiteRejection = 'website.malformed_protocol';
    }
    // A reviewed overlay names the one field that holds this member's website.
    const reviewedModal = !!id && overlay?.kind === 'mta_member_modal';
    let cachedCardExtDomains: Set<string> | undefined;
    const getCardExternalWebsiteDomains = (): Set<string> => {
      if (!cachedCardExtDomains) {
        cachedCardExtDomains = new Set<string>();
        for (const a of anchors) {
          if (reviewedModal && (!websiteBlock || !websiteBlock.contains(a))) continue;
          const resolved = resolveEnhancedExternalAnchor(a);
          if (resolved) cachedCardExtDomains.add(resolved.domain);
        }
      }
      return cachedCardExtDomains;
    };
    for (const anchor of anchors) {
      checkBudget();
      if (reviewedModal && (!websiteBlock || !websiteBlock.contains(anchor))) continue;
      const linkColumn = column(anchor);
      const headerLabel = tableRow && linkColumn ? stripInvisibleFormat(headers[cells.indexOf(linkColumn)]?.textContent?.trim() ?? '') : '';
      const branchStatus = reviewedModal ? 'same' : foreignBranchStatus(anchor);
      const siblingLayoutColRejected = memberContactAddress
        ? Boolean(!tableRow && nameColumn && linkColumn && nameColumn !== linkColumn && nameColumn.parentElement === linkColumn.parentElement && branchStatus !== 'same')
        : Boolean(nameColumn && linkColumn && nameColumn !== linkColumn && nameColumn.parentElement === linkColumn.parentElement);
      const tableCellFieldOk = memberContactAddress
        ? onlyExternalWebsiteField(linkColumn ?? node, anchor)
        : onlyLinkField(linkColumn ?? node, anchor);
      if (siblingLayoutColRejected ||
          (tableRow && linkColumn !== firstCell && (multiCompanyRow ||
            (!tableCellFieldOk) ||
            /\b(?:parent|subsidiar|affiliate|partner|sponsor)\b/iu.test(headerLabel))) ||
          branchStatus === 'foreign') {
        websiteRejection = 'website.member_boundary';
        continue;
      }
      // A nested block naming another organisation owns its own link.
      const block = findEnclosingBlock(anchor);
      if (block && block !== node && node.contains(block) && !block.contains(nameSource ?? node)) {
        const blockHasOtherTitle = collectDescendantsByPred(block, isTitle).some(el => {
          if (anchor.contains(el) || !owned(el)) return false;
          const other = validName(labelOf(el));
          return !!other && cardKey(other) !== nameKey;
        });
        const liRemainder = block.localName === 'li'
          ? (block.textContent ?? '').replace(anchor.textContent ?? '', '').trim()
          : '';
        const liRemainderLabel = liRemainder.replace(/[:：\s]+$/u, '').trim();
        const liRemainderIsWebsiteLabel =
          memberContactAddress &&
          liRemainderLabel.length > 0 &&
          (WEBSITE_LABEL.test(liRemainderLabel) || isMultilingualWebsiteLabel(liRemainderLabel, true));
        const liOtherName = block.localName === 'li' && !liRemainderIsWebsiteLabel
          ? validName(liRemainder)
          : undefined;
        if (blockHasOtherTitle || (liOtherName && cardKey(liOtherName) !== nameKey)) {
          websiteRejection = 'website.member_boundary';
          continue;
        }
      }
      const rawHref = anchor.getAttribute('href')?.trim() ?? '';
      let href: string;
      if (memberContactAddress) {
        const allowBareDomain = anchorMatchesBareHost(rawHref, anchor.textContent ?? '');
        const norm = normalizeEnhancedCardHref(rawHref, sourceDomain, { allowBareDomain });
        if (norm.malformed) {
          websiteRejection = 'website.malformed_protocol';
          continue;
        }
        if (!norm.href) continue;
        href = norm.href;
      } else {
        href = rawHref;
        if ((/^https?[:/]/iu.test(href) && !/^https?:\/\/[^/:]/iu.test(href)) ||
            /^https?:\/\/(?:https?[:/]|[^/]+\/https?:\/\/)/iu.test(href)) {
          websiteRejection = 'website.malformed_protocol';
          continue;
        }
        if (!/^(?:https?:)?\/\//iu.test(href)) continue;
      }
      const hint = memberContactAddress && href !== rawHref
        ? (() => {
            const u = URL.parse(href, pageUrl);
            return u ? { sourceUrl: pageUrl, targetUrl: u.href } : hintOf(anchor);
          })()
        : hintOf(anchor);
      const url = hint ? URL.parse(hint.targetUrl) : null;
      if (!url || OUTBOUND_PATH.test(url.pathname) || [...url.searchParams.keys()].some(key => OUTBOUND_PARAMETER.test(key))) continue;
      if (memberContactAddress && (url.username || url.password)) continue;
      if (memberContactAddress && boilerplateHrefs?.has(url.href)) continue;
      const domain = websiteDomain(url.href);
      if (!domain || SHORT_LINK_DOMAINS.has(domain)) continue;
      if (memberContactAddress && isNonCompanyWebsiteUrl(url, domain)) continue;
      const ownAnchorLabel = labelOf(anchor);
      let label = ownAnchorLabel;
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
      const labelForDomain = memberContactAddress ? sanitizeCardHref(label).replace(/^www\.(?=https?:\/\/)/iu, '') : label;
      let basis: 'label' | 'company_name' | undefined;
      let strength: WebsiteBindStrength = 'label_structural';
      if (!memberContactAddress) {
        basis = WEBSITE_LABEL.test(label) || normalizeDirectoryCardWebsiteDomain(labelForDomain, sourceDomain) === domain
          ? 'label' : wrapsName || directoryNameKey(label) === directoryNameKey(name) ? 'company_name' : undefined;
      } else {
        const exactDomainLabel = normalizeDirectoryCardWebsiteDomain(labelForDomain, sourceDomain) === domain;
        const labelIsWebsiteWord = WEBSITE_LABEL.test(label) || isMultilingualWebsiteLabel(label);
        const labelIsExplicitDomain = isExplicitWebsiteDomainLabel(labelForDomain);
        const domainCompatible = exactDomainLabel || isDomainTextCompatibleWithHost(labelForDomain, domain, name, sourceDomain);
        const labelKey = cardKey(label);
        const firstCellPrefixMatch = Boolean(
          tableRow &&
          firstCell &&
          firstCell.contains(anchor) &&
          labelKey.length >= 3 &&
          (nameKey.startsWith(labelKey) || labelKey.startsWith(nameKey)),
        );
        if (exactDomainLabel) {
          basis = 'label';
          strength = 'exact';
        } else if (labelIsWebsiteWord) {
          basis = 'label';
          strength = 'label_word';
        } else if (domainCompatible) {
          basis = 'label';
          strength = 'label_word';
        } else if (wrapsName || labelKey === nameKey || firstCellPrefixMatch) {
          basis = 'company_name';
          strength = 'company_name';
        } else if (!labelIsExplicitDomain) {
          // Never force-bind an anchor whose visible text explicitly names a DIFFERENT domain or a non-website resource.
          const labelIsNonWebsiteAction = Boolean(ownAnchorLabel && NON_WEBSITE_LINK_LABEL_RE.test(ownAnchorLabel));
          const inWebsiteColumn = Boolean(!labelIsNonWebsiteAction && tableRow && linkColumn !== firstCell && isMultilingualWebsiteLabel(headerLabel, true));
          const hasInlineWebLabel = !labelIsNonWebsiteAction && hasPrecedingInlineWebsiteLabel(anchor, node, owned);
          const isIconOnly = !ownAnchorLabel && Boolean(anchor.querySelector('img,svg,i'));
          if (inWebsiteColumn || hasInlineWebLabel) {
            basis = 'label';
            strength = 'label_structural';
          } else if (isIconOnly) {
            const iconClasses = [
              anchor.getAttribute('class') ?? '',
              anchor.parentElement?.getAttribute('class') ?? '',
              ...[...anchor.querySelectorAll('i,svg,span,img')].map(el => el.getAttribute('class') ?? ''),
            ].join(' ');
            const imgsInAnchor = [...anchor.querySelectorAll('img')];
            const hasWebsiteIconImg = imgsInAnchor.some(img => {
              const srcTail = (img.getAttribute('src') ?? '').split(/[?#]/u)[0]?.split('/').pop() ?? '';
              return Boolean(srcTail && WEBSITE_ICON_IMG_SRC_RE.test(srcTail));
            });
            const hasLogoAffinityImg =
              imgsInAnchor.length > 0 &&
              hasContactColumnNameDomainAffinity(name, url.href, EMPTY_BOILERPLATE_TOKENS);
            if (branchStatus === 'same' && (WEBSITE_ICON_CLASS_RE.test(iconClasses) || hasWebsiteIconImg || hasLogoAffinityImg)) {
              basis = 'label';
              strength = 'label_structural';
            }
          } else if (
            !labelIsNonWebsiteAction &&
            getCardExternalWebsiteDomains().size === 1 &&
            branchStatus === 'same' &&
            !CTA_LABEL.test(label) &&
            label.length >= 3 &&
            label.length <= 120 &&
            hasContactColumnNameDomainAffinity(name, url.href, EMPTY_BOILERPLATE_TOKENS)
          ) {
            const labelFolded = foldAffinityText(label);
            const nameTokens = foldAffinityText(name)
              .split(/[^a-z0-9]+/u)
              .filter(tok => tok.length >= 3 && !CONTACT_COL_GENERIC_TOKENS.has(tok));
            if (nameTokens.some(tok => labelFolded.includes(tok))) {
              basis = 'company_name';
              strength = 'company_name';
            }
          }
        }
      }
      const hrefForModel = publicEvidenceSourceUrl(url.href);
      if (basis && hrefForModel) {
        if (!memberContactAddress) {
          links.set(domain, { url: url.protocol + '//' + domain, href: hrefForModel, basis, fromContactCol: branchStatus === 'contact_col', strength });
        } else {
          const existing = links.get(domain);
          const rank: Record<WebsiteBindStrength, number> = { exact: 4, company_name: 3, label_word: 2, label_structural: 1 };
          if (!existing || rank[strength] > rank[existing.strength]) {
            links.set(domain, { url: url.protocol + '//' + domain, href: hrefForModel, basis, fromContactCol: branchStatus === 'contact_col', strength });
          }
        }
      }
    }
    // Labeled plain-text website fallback (e.g. "<p>Website: <span>www.example.com</span></p>")
    // when no website anchor was bound in this card.
    if (memberContactAddress && links.size === 0 && !websiteRejection && node.children.length <= 24 && cardAnchors.length <= 16) {
      const plainTextLinks = new Map<string, { url: string; href: string }>();
      let visited = 0;
      const isShallowLeafDiv = (el: Element): boolean => {
        if (!el.firstElementChild) return true;
        if (el.children.length > 4) return false;
        for (let ch: Element | null = el.firstElementChild; ch; ch = ch.nextElementSibling) {
          if (BLOCK_BREAK_TAGS.has(ch.localName) || ch.firstElementChild) return false;
        }
        return true;
      };
      const scanPlainWebsite = (cur: Element, depth: number) => {
        if (depth > 5 || visited >= 40) return;
        for (let c = cur.firstElementChild; c && visited < 40; c = c.nextElementSibling) {
          if (!owned(c) || dialogs.has(c)) continue;
          const t = c.localName;
          if (t === 'script' || t === 'style' || t === 'noscript' || t === 'template' || t === 'img' || t === 'svg') continue;
          visited += 1;
          const isLeafBlock = t === 'p' || t === 'li' || t === 'dd' || t === 'td' || (t === 'div' && isShallowLeafDiv(c));
          if (isLeafBlock) {
            // Never resurrect a rejected external <a href> link's visible text as a plain-text website.
            if ([...c.querySelectorAll('a[href]')].some(a => !ACTION_LINK.test(a.getAttribute('href') ?? ''))) continue;
            const rawLines = plainElementLines(c);
            for (const rawLine of rawLines) {
              const line = stripInvisibleFormat(rawLine).replace(/\s+/gu, ' ').trim();
              if (line.length < 7 || line.length > 220) continue;
              const colon = /^([\p{L}\s.-]{2,32})[:：]\s*(.+)$/u.exec(line);
              if (!colon) continue;
              const lbl = colon[1]!.trim();
              const val = colon[2]!.trim();
              if (!(WEBSITE_LABEL.test(lbl) || isMultilingualWebsiteLabel(lbl))) continue;
              for (const token of val.split(/[\s,;]+/u)) {
                const tok = token.replace(/^[(<[]+|[)>.,;\]]+$/gu, '').trim();
                if (!tok || tok.includes('@')) continue;
                const norm = normalizeEnhancedCardHref(tok, sourceDomain, { allowBareDomain: true });
                if (!norm.href) continue;
                const u = URL.parse(norm.href, pageUrl);
                if (!u || u.username || u.password) continue;
                if (OUTBOUND_PATH.test(u.pathname) || [...u.searchParams.keys()].some(key => OUTBOUND_PARAMETER.test(key))) continue;
                if (boilerplateHrefs?.has(u.href)) continue;
                const dom = websiteDomain(u.href);
                if (!dom || SHORT_LINK_DOMAINS.has(dom) || isNonCompanyWebsiteUrl(u, dom)) continue;
                const safeHref = publicEvidenceSourceUrl(u.href);
                if (safeHref) plainTextLinks.set(dom, { url: u.protocol + '//' + dom, href: safeHref });
              }
            }
            continue;
          }
          if (t === 'div' || t === 'section' || t === 'article' || t === 'dl' || t === 'ul' || t === 'ol' || t === 'tr' || t === 'tbody') {
            scanPlainWebsite(c, depth + 1);
          }
        }
      };
      scanPlainWebsite(node, 0);
      if (plainTextLinks.size === 1) {
        const [dom, item] = [...plainTextLinks.entries()][0]!;
        links.set(dom, { url: item.url, href: item.href, basis: 'label', fromContactCol: false, strength: 'label_word' });
      } else if (plainTextLinks.size > 1) {
        websiteRejection = 'website.ambiguous_domain';
      }
    }
    if (links.size > 1) websiteRejection = 'website.ambiguous_domain';
    const website = links.size === 1 ? links.values().next().value : undefined;
    const addressModalBlock = modalField('address') ?? undefined;
    const place = directoryCardCountry(node, pageUrl, owned, addressModalBlock);
    const businessText = cardBusinessTextEls
      .filter(owned).map(el => el.textContent?.replace(/\s+/gu, ' ').trim()).filter(isContactFreeText)
      .filter(value => value.length <= 240 && !/[<>@]/u.test(value)).slice(0, 3).join(' ');
    return {
      card: { name, ...(businessText ? { businessText } : {}), country: place?.country, countryBasis: place?.basis, category: categoryFor(node),
        ...(website ? { websiteUrl: website.url, websiteHref: website.href } : {}), ...(websiteRejection ? { websiteRejection } : {}),
        websiteBinding: website?.basis ?? (links.size > 1 ? 'ambiguous' : 'none') },
      titled,
      linkDomains: [...links.keys()],
      contactColWebsite: Boolean(website?.fromContactCol),
      ...(website ? { websiteStrength: website.strength } : {}),
      ...(memberContactAddress ? {
        detailContext: {
          owned,
          singleChild,
          ownedAnchors: anchors,
          nameSource,
          modalAddressBlock: addressModalBlock,
          ...(extraPanels && extraPanels.length > 0 ? { extraPanels } : {}),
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
  const describeMember = (node: Element) => {
    const info = cardFor(node);
    const card = info?.card;
    let isFilterLike = false;
    if (memberContactAddress) {
      if (dialogs.has(node) && !card?.websiteUrl && !nodeHasQuickBusinessDetail(node)) {
        isFilterLike = true;
      }
      if (!isFilterLike && node.children.length <= 6) {
        const quickTxt = boundedVisibleText(node, 160);
        const firstLine = firstInlineLineText(node);
        isFilterLike = Boolean(
          TAXONOMY_COUNT_ITEM_RE.test(quickTxt) ||
          TAXONOMY_COUNT_ITEM_RE.test(firstLine) ||
          FAQ_QUESTION_TITLE_RE.test(quickTxt.slice(0, 120)) ||
          (hasMatchingDescendant(node, c => c.localName === 'input' && (c.getAttribute('type') === 'checkbox' || c.getAttribute('type') === 'radio')) && !nodeHasQuickBusinessDetail(node)),
        );
      }
      if (!isFilterLike && !card?.websiteUrl && hasMatchingDescendant(node, c => c.localName === 'form' || c.localName === 'select') && !nodeHasQuickBusinessDetail(node)) {
        isFilterLike = true;
      }
    }
    return {
      named: !!card,
      titled: !!info?.titled,
      detail: !!card && !card.websiteUrl && [...node.querySelectorAll('a[href]')].some(a =>
        directoryNameKey(spacedText(a)) === directoryNameKey(card.name) && URL.parse(hintOf(a)?.targetUrl ?? '')?.origin === page.origin),
      linked: !!card?.websiteUrl,
      ambiguous: card?.websiteBinding === 'ambiguous',
      ...(memberContactAddress ? {
        hasBusinessDetail: !!card && (Boolean(card.websiteUrl) || nodeHasQuickBusinessDetail(node)),
        isFilterLike,
        nameKey: card ? directoryNameKey(card.name) : undefined,
      } : {}),
    };
  };
  let listingResult: DirectoryListingEvidence;
  const detailTargets: Array<{ node: Element; card: DirectoryCardEvidence; detailContext?: DetailContext }> = [];
  let memberSetForDetails = new Set<Element>();
  try {
    const reviewedSelector = overlay?.kind === 'bcas_member_category'
      ? 'article[class*="member_category-"],.type-member[class*="member_category-"]' : undefined;
    let selection = directoryMemberNodes(scope, describeMember, reviewedSelector, memberContactAddress);
    if (memberContactAddress && selection.nodes.length === 0 && scope.sponsorFallbackExcluded) {
      const prevExcluded = excluded;
      excluded = scope.sponsorFallbackExcluded;
      evaluated.clear();
      unnamed.clear();
      const fallback = directoryMemberNodes(
        { ...scope, excluded: scope.sponsorFallbackExcluded, sponsorFallbackExcluded: undefined },
        describeMember,
        reviewedSelector,
        true,
      );
      const detailedCount = fallback.nodes.filter(n => nodeHasQuickBusinessDetail(n)).length;
      if (fallback.nodes.length >= 3 && detailedCount >= Math.ceil(fallback.nodes.length * 0.5)) {
        selection = fallback;
      } else {
        excluded = prevExcluded;
        evaluated.clear();
        unnamed.clear();
      }
    }
    const { nodes: candidates, parents, stray, associatedPanels } = selection;
    if (memberContactAddress && candidates.length >= 5) {
      const hrefCardCounts = new Map<string, number>();
      for (const cand of candidates) {
        const seenInCard = new Set<string>();
        for (const a of cand.querySelectorAll('a[href]')) {
          const resolved = resolveEnhancedExternalAnchor(a);
          if (!resolved) continue;
          seenInCard.add(resolved.url.href);
        }
        for (const href of seenInCard) {
          hrefCardCounts.set(href, (hrefCardCounts.get(href) ?? 0) + 1);
        }
      }
      const threshold = Math.max(5, Math.ceil(candidates.length * 0.6));
      const repeated = new Set<string>();
      for (const [href, count] of hrefCardCounts) {
        if (count >= threshold) repeated.add(href);
      }
      if (repeated.size > 0) {
        boilerplateHrefs = repeated;
      }
    }
    const members = new Set(candidates);
    memberSetForDetails = members;
    const identified = new Set<Element>();
    const skippedSelfCards = new Set<Element>();
    const builtCards: Array<{ node: Element; info: ReadCard; cardObj: DirectoryCardEvidence }> = [];
    for (const n of candidates) {
      const extraPanels = associatedPanels?.get(n);
      const info = (parents.has(n) || extraPanels || boilerplateHrefs) ? readCard(n, members, extraPanels) : cardFor(n);
      if (!info) continue;
      if (isHostAssociationSelfCard(info.card.name, info.card.websiteUrl, n)) {
        skippedSelfCards.add(n);
        continue;
      }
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
    // Cross-card website ownership guard (enhanced mode): when an href points to another member card's
    // strongly owned website (verified by name-domain affinity or company-name binding), never bind it
    // to a different company card that lacks affinity to that domain.
    if (memberContactAddress && builtCards.length >= 2) {
      const domainGroups = new Map<string, typeof builtCards>();
      for (const item of builtCards) {
        if (!item.cardObj.websiteUrl) continue;
        const dom = websiteDomain(item.cardObj.websiteUrl);
        if (!dom) continue;
        const arr = domainGroups.get(dom) ?? [];
        arr.push(item);
        domainGroups.set(dom, arr);
      }
      const listingBoilerplateTokens = new Set<string>();
      if (builtCards.length >= 15) {
        const freq = new Map<string, number>();
        for (const item of builtCards) {
          const uniq = new Set(foldAffinityText(item.cardObj.name).split(/[^a-z0-9]+/u).filter(t => t.length >= 2));
          for (const tok of uniq) freq.set(tok, (freq.get(tok) ?? 0) + 1);
        }
        const minBp = Math.max(5, Math.ceil(builtCards.length * 0.4));
        for (const [tok, count] of freq) {
          if (count >= minBp) listingBoilerplateTokens.add(tok);
        }
      }
      const cardEmailDomainsFor = (item: (typeof builtCards)[number]): Set<string> => {
        const out = new Set<string>();
        for (const a of item.info.detailContext?.ownedAnchors ?? []) {
          const h = (a.getAttribute('href') ?? '').trim();
          if (/^mailto:/iu.test(h)) {
            const addr = h.slice(7).split('?')[0]?.trim() ?? '';
            const at = addr.lastIndexOf('@');
            if (at > 0 && at < addr.length - 2) {
              const host = directoryCardWebsiteHost(addr.slice(at + 1).toLowerCase(), sourceDomain);
              if (host) out.add(host);
            }
          }
        }
        const vis = boundedVisibleText(item.node, 1200);
        if (vis.includes('@')) {
          RAW_CARD_EMAIL_HOST_RE.lastIndex = 0;
          for (const m of vis.matchAll(RAW_CARD_EMAIL_HOST_RE)) {
            if (m[1]) {
              const host = directoryCardWebsiteHost(m[1].toLowerCase(), sourceDomain);
              if (host) out.add(host);
            }
          }
        }
        return out;
      };
      for (const [dom, group] of domainGroups) {
        const distinctNameKeys = new Set(group.map(item => cardKey(item.cardObj.name)));
        if (distinctNameKeys.size < 2) continue;
        const strongOwners = group.filter(item =>
          hasContactColumnNameDomainAffinity(item.cardObj.name, item.cardObj.websiteUrl!, listingBoilerplateTokens) ||
          cardEmailDomainsFor(item).has(dom),
        );
        if (strongOwners.length === group.length) continue;
        if (strongOwners.length === 0) {
          // No card on the page proves name/email ownership of this shared domain.
          // Unbind ALL cards when this looks like a shared third-party/registry/template link across
          // 3+ distinct unrelated companies (not a small 2-branch conglomerate or same-brand division group).
          const tokenFreq = new Map<string, number>();
          for (const item of group) {
            const toks = new Set(
              foldAffinityText(item.cardObj.name)
                .split(/[^a-z0-9]+/u)
                .filter(t => t.length >= 3 && !CONTACT_COL_GENERIC_TOKENS.has(t) && !listingBoilerplateTokens.has(t)),
            );
            for (const tok of toks) tokenFreq.set(tok, (tokenFreq.get(tok) ?? 0) + 1);
          }
          const sharesCommonBrand = [...tokenFreq.values()].some(c => c >= Math.ceil(group.length * 0.6));
          const isPageWideShared =
            distinctNameKeys.size >= 3 &&
            !sharesCommonBrand &&
            (group.length >= 5 || group.length >= Math.max(3, Math.ceil(builtCards.length * 0.25)));
          if (isPageWideShared) {
            for (const item of group) {
              delete item.cardObj.websiteUrl;
              delete item.cardObj.websiteHref;
              item.cardObj.websiteBinding = 'none';
              item.cardObj.websiteRejection = 'website.member_boundary';
              item.info.linkDomains = item.info.linkDomains.filter(d => d !== dom);
              if (item.info.detailContext) item.info.detailContext.boundSiteDomain = undefined;
            }
          }
          continue;
        }
        const strongOwnerKeys = new Set(strongOwners.map(o => cardKey(o.cardObj.name)));
        for (const item of group) {
          if (strongOwners.includes(item) || strongOwnerKeys.has(cardKey(item.cardObj.name))) continue;
          // Subsidiaries/branches whose card explicitly prints the exact same domain in both visible text and href
          // (or shares the parent group's email domain) legitimately own that group website.
          if (item.info.websiteStrength === 'exact') continue;
          if (cardEmailDomainsFor(item).has(dom)) continue;
          delete item.cardObj.websiteUrl;
          delete item.cardObj.websiteHref;
          item.cardObj.websiteBinding = 'none';
          item.cardObj.websiteRejection = 'website.member_boundary';
          item.info.linkDomains = item.info.linkDomains.filter(d => d !== dom);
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
      if (identified.has(node) || skippedSelfCards.has(node)) return false;
      const heading = node.querySelector('.card-title,h1,h2,h3,h4,h5,h6');
      if (heading) {
        const hText = (heading.textContent ?? '').replace(/^the\s+/iu, '').trim();
        if (isDirectoryCardNoiseEntry({ name: hText, sourceDirectoryDomain: sourceDomain })) return false;
        if (memberContactAddress && (ENHANCED_NON_COMPANY_TITLE_RE.test(hText) || CATEGORY_TITLES.test(hText))) return false;
        // A legitimate stylized heading containing '@' (e.g. "B@SE ...") is blocked by the global contact-free company-name guard;
        // do not downgrade an otherwise complete directory to incomplete over one stylized-symbol heading.
        if (memberContactAddress && hText.includes('@') && !/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/u.test(hText) && candidates.length >= 10) {
          return false;
        }
      }
      if (memberContactAddress) {
        const hasExtLink = [...node.querySelectorAll('a[href]')].some(a => Boolean(resolveEnhancedExternalAnchor(a)));
        // Skip empty template placeholder cards or banner/heading-only siblings with neither external website nor contact/address detail.
        if (!hasExtLink && !nodeHasQuickBusinessDetail(node)) return false;
      }
      if (node.localName === 'li' && !!node.querySelector('ul,ol') &&
        ![...node.querySelectorAll('a[href]')].some(a => a.closest('li') === node)) return false;
      return true;
    });
    const inCardDoms = new Set<string>();
    const inCardAnchors = new Set<Element>();
    if (memberContactAddress) {
      for (const item of builtCards) {
        for (const anchor of item.info.detailContext?.ownedAnchors ?? []) {
          inCardAnchors.add(anchor);
          const resolved = resolveEnhancedExternalAnchor(anchor);
          if (resolved) inCardDoms.add(resolved.domain);
        }
      }
    }
    const baseCoverage = listingCoverage(cards, boundDomains, inCardDoms, inCardAnchors);
    const enhancedCoverage = memberContactAddress ? (() => {
      const unboundCardDoms = new Set<string>();
      for (const item of builtCards) {
        for (const anchor of item.info.detailContext?.ownedAnchors ?? []) {
          const resolved = resolveEnhancedExternalAnchor(anchor);
          if (!resolved) continue;
          if (!item.cardObj.websiteUrl && !boundDomains.has(resolved.domain)) {
            unboundCardDoms.add(resolved.domain);
          }
        }
      }
      const outsideDoms = new Set<string>();
      for (const anchor of cards.length ? document.querySelectorAll('a[href]') : []) {
        const resolved = resolveEnhancedExternalAnchor(anchor);
        if (!resolved) continue;
        if (!inCardDoms.has(resolved.domain) && !boundDomains.has(resolved.domain)) {
          if (!inCardAnchors.has(anchor) && isProvablyNonMemberOutsideLink(anchor)) continue;
          outsideDoms.add(resolved.domain);
        }
      }
      const selfDomains = new Set<string>();
      if (sourceDomain) selfDomains.add(sourceDomain);
      for (const d of directory?.selfRelatedDomains ?? []) selfDomains.add(d.toLowerCase());
      const isSelfEmailHost = (host: string): boolean => {
        const h = host.toLowerCase().replace(/^www\./u, '');
        for (const s of selfDomains) {
          if (h === s || h.endsWith('.' + s)) return true;
        }
        return false;
      };
      let personLikeNamedCards = 0;
      let datedOrNumberedTitleCards = 0;
      let selfDomainEmailCards = 0;
      let cardsWithAnyEmail = 0;
      for (const item of builtCards) {
        const cname = item.cardObj.name;
        if (looksLikePersonCardName(cname)) personLikeNamedCards += 1;
        if (!LEGAL_FORM_ANYWHERE_RE.test(cname) && NON_DIRECTORY_TITLE_RE.test(cname)) {
          datedOrNumberedTitleCards += 1;
        }
        const rawEmailHosts = new Set<string>();
        for (const a of item.info.detailContext?.ownedAnchors ?? []) {
          const h = (a.getAttribute('href') ?? '').trim();
          if (/^mailto:/iu.test(h)) {
            const addr = h.slice(7).split('?')[0]?.trim() ?? '';
            const at = addr.lastIndexOf('@');
            if (at > 0 && at < addr.length - 2) rawEmailHosts.add(addr.slice(at + 1).toLowerCase());
          }
        }
        const vis = boundedVisibleText(item.node, 1500);
        if (vis.includes('@')) {
          RAW_CARD_EMAIL_HOST_RE.lastIndex = 0;
          for (const m of vis.matchAll(RAW_CARD_EMAIL_HOST_RE)) {
            if (m[1]) rawEmailHosts.add(m[1].toLowerCase());
          }
        }
        if (rawEmailHosts.size > 0) {
          cardsWithAnyEmail += 1;
          if ([...rawEmailHosts].every(isSelfEmailHost)) {
            selfDomainEmailCards += 1;
          }
        }
      }
      return {
        inCardExternalDomains: inCardDoms.size,
        outsideCardExternalDomains: outsideDoms.size,
        unboundCardExternalDomains: unboundCardDoms.size,
        uniqueNamedCards: cardNames.size,
        ...(personLikeNamedCards ? { personLikeNamedCards } : {}),
        ...(datedOrNumberedTitleCards ? { datedOrNumberedTitleCards } : {}),
        ...(selfDomainEmailCards ? { selfDomainEmailCards } : {}),
        ...(cardsWithAnyEmail ? { cardsWithAnyEmail } : {}),
      };
    })() : undefined;
    listingResult = {
      version: DIRECTORY_LISTING_SCHEMA,
      pageDigest,
      cards,
      complete: cards.length >= 2 && unresolvedCandidates.length === 0,
      ...(candidate?.origin === page.origin && candidate.href !== page.href ? { nextUrl: candidate.href } : {}),
      coverage: {
        ...baseCoverage,
        ...countUnnamed(candidates.filter(node => !identified.has(node) && !skippedSelfCards.has(node))),
        ...(strayNamed ? { strayNamed } : {}),
        ...(enhancedCoverage ?? {}),
      },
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
        const isIconListItem =
          Boolean(el.querySelector('svg,i')) ||
          Boolean(el.getAttribute('class')?.toLowerCase().includes('icon-list')) ||
          Boolean(el.parentElement?.getAttribute('class')?.toLowerCase().includes('icon-list'));
        if (!isIconListItem) {
          const liText = [...el.childNodes]
            .filter(cn => cn.nodeType === 3 || (cn.nodeType === 1 && (cn as Element).localName !== 'a'))
            .map(cn => cn.textContent ?? '').join(' ').trim();
          const looksLikeAddressLi = /\b\d{4,5}\s+\p{Lu}/u.test(liText);
          if (!looksLikeAddressLi) {
            const liName = validName(liText);
            if (liName && directoryNameKey(liName) !== nameKey) return true;
          }
        }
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
            if (isNameMarker(child) || hasClassToken(el, 'card') || LEGAL_FORM.test(otherCo) || strippedColon !== rawHeading) {
              return true;
            }
          }
        }
      }

      if (dialogs.has(el) || hasClassToken(el, 'modal') || el.getAttribute('role') === 'dialog') return false;
      // O(1) equivalent of `branchesUnder(root, el, nameSource)` when `split.a === el`:
      // `el` is a sibling branch of the path from `nameSource` up to `root`.
      const peerOnNamePath = el.parentElement ? nameAncestors?.get(el.parentElement) : undefined;
      if (peerOnNamePath && peerOnNamePath !== el) {
        const branchNameMarkers = [...(isNameMarker(el) ? [el] : []), ...collectDescendantsByPred(el, isNameMarker)]
          .filter(m => owned(m) && !isPersonOrAddrContainer(m))
          .map(m => validName(labelOf(m)))
          .filter((v): v is string => !!v)
          .map(directoryNameKey);
        if (branchNameMarkers.some(k => k !== nameKey)) return true;
        if (shapeOf(el) === shapeOf(peerOnNamePath)) {
          const branchTitles = [...(isTitle(el) ? [el] : []), ...collectDescendantsByPred(el, isTitle)]
            .filter(owned)
            .map(m => validName(labelOf(m)))
            .filter((v): v is string => !!v)
            .map(directoryNameKey);
          if (!branchTitles.includes(nameKey)) {
            const hasOtherLogo = collectDescendantsByPred(el, c => c.localName === 'img' && (c.hasAttribute('alt') || c.hasAttribute('title'))).filter(owned).some(img => {
              const imgCo = imageCompanyName(img);
              return !!imgCo && directoryNameKey(imgCo) !== nameKey;
            });
            const hasForeignSite = collectDescendantsByPred(el, c => c.localName === 'a' && c.hasAttribute('href')).filter(owned).some(a => {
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
      if (ctx.extraPanels) {
        for (const panel of ctx.extraPanels) {
          if (excluded.has(panel) || memberSetForDetails.has(panel)) continue;
          acc.push(panel);
          walk(panel, false);
        }
      }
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
          extraRoots: ctx.extraPanels,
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
          extraRoots: ctx.extraPanels,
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
        if (extractedContacts.channels.length) {
          const cardCountryHint = resolveCompanyPhoneCountryHint({
            country: target.card.country ?? extractedAddressResult.address?.country,
            fallbackCountry: catalogSingleCountry,
            domain: target.card.websiteUrl,
            url: pageUrl,
          });
          const filteredChannels = extractedContacts.channels.filter((ch) => {
            if (ch.channel !== 'phone') return true;
            const verdict = evaluateCompanyChannelPhone(ch.value, {
              countryHint: cardCountryHint,
              sourceContext: 'directory',
              sourcePath: 'directory_card_evidence',
            });
            return verdict.allowed || verdict.reason === 'missing_country_hint';
          });
          if (filteredChannels.length) target.card.channels = filteredChannels;
        }
        if (extractedContacts.rejection) target.card.detailRejection = extractedContacts.rejection;
      } catch (error) {
        if (error instanceof DetailBudgetExceeded) {
          target.card.detailRejection = 'detail.budget_exceeded';
        } else {
          target.card.detailRejection = 'detail.extraction_error';
        }
      }
    }
    // Count only genuine business detail (address, contacts, or company channels); same-site detailUrl alone is auxiliary.
    listingResult.coverage.cardsWithDetail = listingResult.cards.filter(card =>
      !card.detailRejection && Boolean(card.address || card.contacts?.length || card.channels?.length),
    ).length;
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
  function listingCoverage(
    cards: DirectoryCardEvidence[],
    boundDomains: Set<string>,
    inCardDoms?: ReadonlySet<string>,
    inCardAnchors?: ReadonlySet<Element>,
  ): DirectoryListingCoverage {
    const domains = new Map<string, boolean>();
    const hosts = new Map<string, string | null>();
    for (const anchor of cards.length ? document.querySelectorAll('a[href]') : []) {
      let domain: string | null | undefined;
      if (memberContactAddress) {
        checkBudget();
        const resolved = resolveEnhancedExternalAnchor(anchor);
        if (!resolved) continue;
        domain = resolved.domain;
        if (!inCardDoms?.has(domain) && !boundDomains.has(domain) && !inCardAnchors?.has(anchor) && isProvablyNonMemberOutsideLink(anchor)) {
          continue;
        }
      } else {
        const href = anchor.getAttribute('href')?.trim() ?? '';
        if (excluded.has(anchor) || !/^(?:https?:)?\/\//iu.test(href)) continue;
        checkBudget();
        const url = URL.parse(href, pageUrl);
        if (!url || OUTBOUND_PATH.test(url.pathname) || [...url.searchParams.keys()].some(key => OUTBOUND_PARAMETER.test(key))) continue;
        if (!hosts.has(url.hostname)) hosts.set(url.hostname, directoryCardWebsiteHost(url.hostname, sourceDomain));
        domain = hosts.get(url.hostname);
        if (!domain || SHORT_LINK_DOMAINS.has(domain)) continue;
      }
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
  reason?:
    | 'not_inspected'
    | 'inspection_budget'
    | 'no_cards'
    | 'no_bound_website'
    | 'low_coverage'
    | 'unselected_list'
    | 'segment_limit'
    | 'person_names_majority'
    | 'non_directory_titles';
  cards: number;
  externalDomains: number;
  coveredDomains: number;
  boundCards: number;
  unnamedCards?: number;
  ctaOnlyCards?: number;
  strayNamed?: number;
  /** Enhanced mode only: records when a page entered cards path via structural detail gate rather than website gate. */
  admittedBy?: 'detail_gate';
  websiteGateReason?: 'no_bound_website' | 'low_coverage' | 'unselected_list' | 'segment_limit';
};

export interface DirectoryCardDetailGateResult {
  readonly reliable: boolean;
  readonly reason:
    | 'reliable'
    | 'budget_exceeded'
    | 'too_few_cards'
    | 'incomplete_cards'
    | 'unselected_list'
    | 'low_name_uniqueness'
    | 'person_names_majority'
    | 'non_directory_titles'
    | 'self_domain_emails'
    | 'insufficient_details'
    | 'uncovered_member_websites';
}

/**
 * Decoupled structural-reliability gate for deterministic card detail extraction.
 * Evaluates whether the recognised card structure is a trustworthy member directory
 * and will not drop member lists or websites compared to the legacy path.
 */
export function directoryCardDetailGate(listing: DirectoryListingEvidence): DirectoryCardDetailGateResult {
  if (listing.coverage.budgetExceeded) return { reliable: false, reason: 'budget_exceeded' };
  const cardsCount = listing.cards.length;
  if (cardsCount < 2) return { reliable: false, reason: 'too_few_cards' };
  if (!listing.complete) return { reliable: false, reason: 'incomplete_cards' };
  if ((listing.coverage.strayNamed ?? 0) >= 5 && (listing.coverage.strayNamed ?? 0) > cardsCount / 10) {
    return { reliable: false, reason: 'unselected_list' };
  }

  const uniqueNames = listing.coverage.uniqueNamedCards ?? new Set(listing.cards.map(c => directoryNameKey(c.name))).size;
  if (uniqueNames / cardsCount < 0.7) {
    return { reliable: false, reason: 'low_name_uniqueness' };
  }

  const personLikeNamed = listing.coverage.personLikeNamedCards ?? listing.cards.filter(c => looksLikePersonCardName(c.name)).length;
  if (personLikeNamed >= Math.ceil(cardsCount * 0.5)) {
    return { reliable: false, reason: 'person_names_majority' };
  }

  const datedOrNumbered = listing.coverage.datedOrNumberedTitleCards ?? listing.cards.filter(
    c => !LEGAL_FORM_ANYWHERE_RE.test(c.name) && NON_DIRECTORY_TITLE_RE.test(c.name),
  ).length;
  if (datedOrNumbered >= Math.ceil(cardsCount * 0.5)) {
    return { reliable: false, reason: 'non_directory_titles' };
  }

  const selfDomainEmails = listing.coverage.selfDomainEmailCards ?? 0;
  const cardsWithAnyEmail = listing.coverage.cardsWithAnyEmail ?? 0;
  if (
    listing.coverage.boundCards === 0 &&
    selfDomainEmails >= 2 &&
    selfDomainEmails >= Math.ceil(Math.max(1, cardsWithAnyEmail) * 0.8)
  ) {
    return { reliable: false, reason: 'self_domain_emails' };
  }

  const cardsWithDetail = listing.coverage.cardsWithDetail ?? listing.cards.filter(card =>
    !card.detailRejection && Boolean(card.address || card.contacts?.length || card.channels?.length),
  ).length;
  const ext = listing.coverage.externalDomains;
  if (ext === 0 && cardsCount < 3) {
    return { reliable: false, reason: 'too_few_cards' };
  }
  const minDetailCards = (ext === 0 || listing.coverage.boundCards === 0)
    ? Math.max(2, Math.ceil(cardsCount * 0.5))
    : (cardsCount >= 4 ? Math.max(2, Math.ceil(cardsCount * 0.25)) : 1);
  if (cardsWithDetail < minDetailCards) {
    return { reliable: false, reason: 'insufficient_details' };
  }

  if (ext === 0) return { reliable: true, reason: 'reliable' };
  const outsideCardExt = listing.coverage.outsideCardExternalDomains ?? Math.max(0, ext - listing.coverage.coveredDomains);
  const unboundCardExt = listing.coverage.unboundCardExternalDomains ?? 0;
  // Tight outside-link tolerance (provably non-member sponsor/ad/banner links are excluded before counting).
  const outsideTolerance = Math.min(4, Math.max(2, Math.floor(cardsCount * 0.05)));
  const unboundTolerance = Math.max(2, Math.floor(cardsCount * 0.15));
  if (outsideCardExt <= outsideTolerance && unboundCardExt <= unboundTolerance) {
    return { reliable: true, reason: 'reliable' };
  }
  return { reliable: false, reason: 'uncovered_member_websites' };
}

/**
 * DOM only, before any model call. `neutral` pages carry nothing either path could use;
 * one `fail` anywhere in a query sends the whole query down the flag-off path.
 * When `DIRECTORY_MEMBER_CONTACT_ADDRESS_ENABLED=1`, pages failing website-specific checks
 * may still enter deterministic cards path if `directoryCardDetailGate` confirms reliable structure.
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
  if (listing.structuredB2bSource && listing.complete && counts.cards > 0) {
    return { page: 'pass', ...counts };
  }
  if (!counts.cards) return textLength < 200 ? { page: 'neutral', ...counts } : { page: 'fail', reason: 'no_cards', ...counts };

  let websiteFailReason: 'no_bound_website' | 'low_coverage' | 'unselected_list' | 'segment_limit' | undefined;
  if (!counts.boundCards) {
    websiteFailReason = 'no_bound_website';
  } else if (counts.coveredDomains < DIRECTORY_CARD_MIN_LINK_COVERAGE * counts.externalDomains) {
    websiteFailReason = 'low_coverage';
  } else if ((counts.strayNamed ?? 0) >= 5 && (counts.strayNamed ?? 0) > counts.cards / 10) {
    websiteFailReason = 'unselected_list';
  } else if (!listing.complete && [...directoryCardSegments(listing)].length > DIRECTORY_CARD_MAX_MODEL_SEGMENTS) {
    websiteFailReason = 'segment_limit';
  }

  if (!websiteFailReason) {
    if (directoryMemberContactAddressEnabled() && counts.cards >= 2) {
      const personLikeNamed = listing.coverage.personLikeNamedCards ?? listing.cards.filter(c => looksLikePersonCardName(c.name)).length;
      if (personLikeNamed >= Math.ceil(counts.cards * 0.5)) {
        return { page: 'fail', reason: 'person_names_majority', ...counts };
      }
      const datedOrNumbered = listing.coverage.datedOrNumberedTitleCards ?? listing.cards.filter(
        c => !LEGAL_FORM_ANYWHERE_RE.test(c.name) && NON_DIRECTORY_TITLE_RE.test(c.name),
      ).length;
      if (datedOrNumbered >= Math.ceil(counts.cards * 0.5)) {
        return { page: 'fail', reason: 'non_directory_titles', ...counts };
      }
    }
    return { page: 'pass', ...counts };
  }
  if (directoryMemberContactAddressEnabled() && directoryCardDetailGate(listing).reliable) {
    return {
      page: 'pass',
      ...counts,
      admittedBy: 'detail_gate',
      websiteGateReason: websiteFailReason,
    };
  }
  return { page: 'fail', reason: websiteFailReason, ...counts };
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
