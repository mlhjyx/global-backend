import { createHash } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import { decryptPii, encryptPii, PII_PURPOSE } from '../compliance/pii-crypto';
import { findAssociationDirectoryByDomain } from './association-directory-catalog';
import { isBusinessRoleMailbox, isRecruitmentMailbox } from './contact-classifier';
import { readDirectoryAddress, type DirectoryAddress } from './directory-address-contract';
import {
  classifyDirectoryLabel,
  getDirectoryTableHeaderCells,
  isMultilingualFaxLabel,
  splitInlineMultilingualFields,
} from './directory-multilingual-labels';
import type { DirectoryCardTrace } from './directory-card-evidence';
import type { DirectoryPageReceipt } from './directory-page-receipts';
import type { RawResultDisposition } from './discovery-provider-result-diagnostics';
import { normalizeCompanyName, normalizeDomain } from './identity';
import type { DiscoveryProviderResultItem, ProviderCompanyRecord } from './provider-contract';
import { isJunkContactCandidate, isPlaceholderContact } from './providers/contact-quality-filter';
import { cleanDiscoveredContactTitle } from './providers/team-context-title';
import { lockWorkspaceSuppressionPolicy } from './suppression-policy-lock';
import { canonicalizeSuppressionValue, canonicalizeSuppressionValues } from './suppression-value';
import {
  buildDomDeobfuscationContext,
  decodeCfEmail,
  decodeCfEmailElement,
  decodeHtmlEntities,
  decodeObfuscatedEmails,
  extractObfuscatedEmailsFromElementsReadOnly,
  type DomDeobfuscationContext,
} from './email-deobfuscation';
import { personNameParts } from '../enrichment/finders/email-enrichment-provider';
import { hasSkSecretToken } from './raw-source-provider-normalizer';
import type { CompanyContactChannelKind, ContactPhoneType } from './contact-channel-types';
import {
  classifyCompanyChannelUrl,
  classifyPersonalSocialOrImUrl,
  extractExplicitWhatsAppFromText,
  extractTextImHandles,
  hasBroadPersonNameInText,
  isShareOrActionSocialUrl,
  lineHasPersonContext,
  parsePhoneWithMetadata,
  splitPhoneAndExtension,
  type PersonAdditionalPointType,
  type StructuredPersonPhone,
} from './shared-contact-channel-extractor';

export const MAX_DIRECTORY_CARD_CONTACTS = 50;
export const MAX_DIRECTORY_CARD_CHANNELS = 50;
export const MAX_DIRECTORY_CARD_CIPHERTEXT_BYTES = 65_536;

export interface DirectoryCardContact {
  fullName: string;
  title?: string;
  email?: string;
  phone?: string;
  phoneType?: ContactPhoneType;
  phoneExt?: string;
  additionalPhones?: readonly StructuredPersonPhone[];
  whatsapp?: string;
  linkedin?: string;
  xing?: string;
  additionalPoints?: ReadonlyArray<{
    readonly type: PersonAdditionalPointType;
    readonly value: string;
  }>;
  identityReview?: 'PENDING';
}

export interface DirectoryCardChannel {
  channel: CompanyContactChannelKind;
  value: string;
  phoneType?: ContactPhoneType;
  phoneExt?: string;
  subjectVerified?: boolean;
}

export interface DirectoryCardContactsPayload {
  contacts: DirectoryCardContact[];
  channels: DirectoryCardChannel[];
}

export interface SecretariatContactExclusions {
  readonly domains: ReadonlySet<string>;
  readonly phoneDigits: ReadonlySet<string>;
}

export interface ExtractDirectoryCardContactsOptions {
  node: Element;
  extraRoots?: readonly Element[];
  pageUrl: string;
  owned: (el: Element) => boolean;
  ownedElements?: readonly Element[];
  ownedAnchors?: readonly Element[];
  companyName: string;
  companyNorm?: string;
  nameSource?: Element;
  secretariat?: SecretariatContactExclusions;
  tableHeadersCache?: WeakMap<Element, readonly string[]>;
  domDeobfCtx?: DomDeobfuscationContext;
  checkBudget?: () => void;
}

export interface ExtractedDirectoryCardContactsResult {
  contacts: DirectoryCardContact[];
  channels: DirectoryCardChannel[];
  detailUrl?: string;
  phoneCountryHint?: string;
  ownedElements?: readonly Element[];
  rejection?: 'detail.contact_cap_exceeded' | 'detail.channel_cap_exceeded';
}

// Mirrors raw_source_text_secret_safe_v2 for detail_url plaintext safety.
const SQL_EMAIL_GUARD = /[\p{L}\p{Nd}._%+-]+@[\p{L}\p{Nd}-]+(?:\.[\p{L}\p{Nd}-]+)*\.\p{L}{2,}/iu;
const SQL_SECRET_WORD_GUARD = new RegExp(
  '(?:^|[^\\p{L}\\p{Nd}])(?:bearer|basic auth|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret|password|passwd' +
    '|private[_ -]?key|first[_ -]?name|last[_ -]?name|full[_ -]?name|contact[_ -]?name|personal data|jane doe|john doe' +
    '|john smith|alice van smith)(?:$|[^\\p{L}\\p{Nd}])',
  'iu',
);

const WORD_CHARS = String.raw`\p{Script=Latin}\p{M}\p{N}`;
const APOSTROPHES = String.raw`\u0027\u2019\u02BC\u00B4\u2018\u0060\uFF07`;
const FORMAT = String.raw`\p{Cf}*`;
// Negative lookahead prevents truncating an email whose top-level domain has fewer than 2 letters.
const STRICT_EMAIL_RE = new RegExp(
  String.raw`(?<![${WORD_CHARS}._%+-]${FORMAT})(?<![${WORD_CHARS}]${FORMAT}[${APOSTROPHES}]${FORMAT})` +
    String.raw`([A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24})(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])`,
  'gu',
);
const ASSET_OR_BAD_EMAIL_RE = /\.(?:png|jpe?g|gif|svg|webp|css|js|pdf|eps|ico)$|^[0-9.]+@|%[0-9a-f]{2}|^\./iu;

const PHONE_SHAPE_RE = /^\+?[0-9()/ -]{5,32}$/u;

const PERSON_LABEL_RE =
  /^(?:contact(?:\s*(?:person|name))?|company\s+contacts?|member\s+contacts?|additional\s+contacts?|representative|key\s*contact|member\s*representative|primary\s*contact|ansprechpartner(?:in)?(?:\s*\/\s*kontakt)?|kontaktperson|contato|respons[áa]vel|representante|contactpersoon|vertegenwoordiger|yetkili(?:\s*kişi)?|iletişim\s*kişisi|temsilci|nom\s*du\s*contact|interlocuteur|referente|persona\s*de\s*contacto)\s*[:\-–—]?$/iu;

const ROLE_LABEL_RE =
  /^(?:(?:job\s*)?title|role|position|designation|funktion|position\s*\/\s*funktion|cargo|fun[çc][ãa]o|functie|poste|fonction|g[öo]rev(?:i)?|[üu]nvan(?:[ıi])?|pozisyon|ruolo)\s*[:\-–—]?$/iu;

const EMAIL_LABEL_RE =
  /^(?:e-?mail(?:\s*(?:address|p[úu]blico|corporativo|comercial|general|de\s+contacto))?|mail|correo(?:\s*electr[óo]nico)?|courriel|e-?posta|emailadres)\s*[:\-–—]?$/iu;

const PHONE_LABEL_RE =
  /^(?:phone(?:\s*(?:number|no\.?))?|tel\.?(?:ephone|efon|efone|efoon|[ée]fono)?|t[ée]l\.?(?:[ée]phone)?|direct(?:\s*dial)?|switchboard|mobil(?:e)?|cell|gsm|cep(?:\s*tel(?:efonu)?)?|santral|fone|secondary(?:\s*phone)?|alt(?:ernate)?\s*phone|toll(?:\s*-\s*|\s*)free)\s*[:\-–—]?$/iu;

const COMBINED_CONTACT_COL_RE =
  /^(?:contact(?:\s*(?:details|info(?:rmation)?|data|channels?))?|contacts|kontakt(?:daten|informationen)?|contacto|datos\s+de\s+contacto|contato|dados\s+de\s+contato|coordonn[ée]es|contatti|contactgegevens|ileti[şs]im(?:\s+bilgileri)?|tel\.?\s*\/\s*e-?mail|phone\s*\/\s*e-?mail|e-?mail\s*\/\s*(?:phone|tel\.?)|telefon\s*\/\s*e-?mail)\s*[:\-–—]?$/iu;

const FAX_LABEL_RE = /^(?:fax|telefax|faks|belgege[çc]er|facsimile)\b/iu;
const INLINE_PERSON_LINE_RE =
  /(?:^|[\n;|•])[^\S\n]*(?:contact(?:\s*(?:person|name))?|representative|key\s*contact|member\s*representative|primary\s*contact|ansprechpartner(?:in)?(?:\s*\/\s*kontakt)?|kontaktperson|contato|respons[áa]vel|representante|contactpersoon|vertegenwoordiger|yetk[iİı]l[iİı](?:\s*ki[şs][iİı])?|[iİı]leti[şs][iİı]m\s*ki[şs][iİı]s[iİı]|tems[iİı]lc[iİı]|nom\s*du\s*contact|[iİı]nterlocuteur|referente|persona\s*de\s*contacto)\s*[:\-–—]\s*([^\n<;|•]{3,100})/giu;
const INLINE_PHONE_LINE_RE =
  /(?:^|[\n;|•·])[^\S\n]*(?:(?:phone(?:\s*(?:number|no\.?))?|tel\.?(?:ephone|efon|efone|efoon|[ée]fono)?|t[ée]l\.?(?:[ée]phone)?|tlf\.?|tfn\.?|puh\.?|gsm|cep(?:\s*tel(?:efonu)?)?|mob[iİı]l(?:e)?|switchboard|santral|fone|secondary(?:\s*phone)?|alt(?:ernate)?\s*phone|toll(?:\s*-\s*|\s*)free)(?:\s*[:.\-–—]\s*|\s+(?=[\d(+]))|t\s+(?=\+\d))([^\n<;|•·]{5,64})/giu;
const INLINE_EMAIL_LINE_RE =
  /(?:^|[\n;|•])[^\S\n]*(?:e-?mail(?:\s*address)?|mail|e-?posta|correo|courriel)\s*[:.\-–—]\s*([^\n<;|•]{5,120})/giu;

const HONORIFIC_PREFIX_RE =
  /^(?:(?:univ\.?\s*-\s*prof\.?|univ\.?|prof\.?|dr\.?(?:\s*-\s*ing\.?|\s*rer\.?\s*nat\.?|\s*[öo]ğr\.?\s*[üu]yesi)?|med\.?|habil\.?|do[çc]\.?|dipl\.?\s*-\s*(?:ing|kfm|wirt\.?-?ing|volksw|phys|chem|math|inf)\.?(?:\s*\((?:fh|tu|th)\))?|dipl\.?(?:\s*\((?:fh|tu|th)\))?|y[üu]k\.?|m[üu]h\.?|av\.?|avukat|ing\.?|eng\.?|arq\.?|dott\.?(?:ssa)?|mr\.?|mrs\.?|ms\.?|miss|herr|frau|mme\.?|mlle\.?|dhr\.?|mevr\.?|sig\.?(?:ra)?|sn\.?|say[ıi]n|sr\.?|sra\.?|ir\.?|drs\.?|mag\.?|dkfm\.?|m\.?sc\.?|b\.?sc\.?|mba)\s+){1,6}/iu;
const UNLABELED_HONORIFIC_PREFIX_RE =
  /^(?:univ\.?\s*-\s*prof\.?|prof\.?|dr\.?(?:\s*-\s*ing\.?|\s*rer\.?\s*nat\.?)?|dipl\.?\s*-\s*(?:ing|kfm|wirt\.?-?ing)\.?|mr\.?|mrs\.?|ms\.?|miss|herr|frau|mme\.?|mlle\.?|dhr\.?|mevr\.?|dott\.?(?:ssa)?|sig\.?(?:ra)?|sr\.?|sra\.?)\s+/iu;
const HONORIFIC_SUFFIX_RE =
  /(?:[,\s]+(?:m\.?sc\.?|b\.?sc\.?|mba|ph\.?d\.?|ll\.?m\.?|meng|beng|ceng|fiet|fimmm)){1,5}$/iu;
const PURE_HONORIFIC_RE =
  /^(?:prof\.?|dr\.?|ing\.?|dipl\.?-?ing\.?|av\.?|avukat|m[üu]h\.?|dott\.?(?:ssa)?|mr\.?|mrs\.?|ms\.?|miss|herr|frau|mme\.?|mlle\.?|dhr\.?|mevr\.?|sig\.?(?:ra)?|sn\.?|say[ıi]n|sr\.?|sra\.?|m\.?sc\.?|b\.?sc\.?|mba)$/iu;

const CORPORATE_LEGAL_TOKEN_RE =
  /\b(?:gmbh|mbh|ag|kg|ohg|ug|e\.?\s?k\.?|e\.?\s?v\.?|inc\.?|ltd\.?|limited|llc|llp|plc|corp\.?|corporation|b\.?\s?v\.?|n\.?\s?v\.?|s\.?\s?a\.?|s\.?\s?r\.?\s?l\.?|s\.?\s?p\.?\s?a\.?|sas|sasu|sarl|eurl|ltda\.?|eireli|a\.?\s?ş\.?|ltd\.?\s*şti\.?|şti\.?|pty|sdn|bhd)\b/iu;

const INLINE_ROLE_TAIL_RE =
  /\s+\(?(CEO|CFO|CTO|COO|CMO|CIO|CSO|Managing\s+Director|Geschäftsführer(?:in)?|Vorstand|Inhaber(?:in)?|Partner|Founder|President|Director)\)?$/iu;

const NON_NAME_EMAIL_WORDS = new Set([
  'info', 'sales', 'contact', 'contato', 'contacto', 'contatto', 'kontakt', 'iletisim', 'center', 'centre',
  'service', 'services', 'support', 'suporte', 'soporte', 'destek', 'marketing', 'mkt', 'comercial',
  'commercial', 'vendas', 'ventas', 'ventes', 'vendite', 'vertrieb', 'verkauf', 'einkauf', 'procurement',
  'purchasing', 'compras', 'achats', 'acquisti', 'satis', 'atendimento', 'corporativo', 'corporate',
  'kurumsal', 'recrutamento', 'selecao', 'recruitment', 'careers', 'jobs', 'hr', 'rh', 'personal',
  'comunicacao', 'communication', 'communications', 'presse', 'press', 'media', 'pr', 'consultoria',
  'consulting', 'advisory', 'adm', 'admin', 'administration', 'administracao', 'verwaltung', 'office',
  'bureau', 'zentrale', 'central', 'headquarters', 'hq', 'team', 'equipe', 'quotations', 'quotes',
  'orcamento', 'anfrage', 'enquiries', 'inquiries', 'enquiry', 'inquiry', 'orders', 'accounts',
  'accounting', 'billing', 'finance', 'finanzen', 'financeiro', 'muhasebe', 'treasury', 'legal',
  'juridico', 'compliance', 'privacy', 'datenschutz', 'secretariat', 'sekretariat', 'secretary',
  'general', 'geral', 'allgemein', 'post', 'mail', 'postmaster', 'webmaster', 'noreply', 'auto',
  'system', 'portal', 'member', 'members', 'membership', 'associado', 'associados', 'partner',
  'partners', 'parceiros', 'customer', 'customers', 'customercare', 'customerservice', 'client',
  'clients', 'cliente', 'engineering', 'engenharia', 'tech', 'technical', 'technology', 'technologies',
  'solutions', 'systems', 'group', 'grupo', 'global', 'international', 'worldwide', 'holding', 'holdings',
  'industrial', 'industries', 'manufacturing', 'logistics', 'export', 'import', 'trade', 'trading',
  'projects', 'project', 'projeto', 'projetos', 'institute', 'institut', 'instituto', 'university',
  'academy', 'foundation', 'association', 'federation', 'council', 'society', 'network', 'cluster',
  'alliance', 'chamber', 'agency', 'authority', 'board', 'ministry', 'department', 'division', 'unit',
  'branch', 'filial', 'matriz', 'factory', 'works', 'latam', 'emea', 'apac', 'nordics', 'benelux',
  'dach', 'iberia', 'europe', 'europa', 'asia', 'africa', 'america', 'americas',
  'ceo', 'cfo', 'cto', 'coo', 'cmo', 'cio', 'md', 'vp', 'director', 'diretor', 'diretora', 'direktion',
  'president', 'presidente', 'manager', 'gerente', 'gestor', 'head', 'chief', 'lead', 'leader', 'leitung',
  'geschaeftsfuehrung', 'geschaeftsleitung', 'vorstand', 'operations', 'operacoes', 'produccion',
  'producao', 'production', 'quality', 'qualidade', 'safety', 'sustainability', 'sustentabilidade',
  'research', 'innovation', 'digital', 'software', 'hardware', 'data', 'cloud', 'security',
  'bilgi', 'teknik', 'fabrika', 'merkez', 'ihracat', 'ithalat',
  'estimates', 'estimate', 'plaza', 'mall', 'shop', 'store', 'depot', 'warehouse',
  'booking', 'bookings', 'reservations', 'reception', 'dispatch', 'shipping', 'parts',
  'warranty', 'claims', 'returns', 'helpdesk', 'webshop', 'eshop', 'newsletter',
  'biuro', 'prasowe', 'zarzad', 'kancelaria', 'recepcja', 'centrala', 'izba', 'rekrutacja',
  'handel', 'sprzedaz', 'ksiegowosc', 'amministrazione', 'segreteria', 'direzione', 'commerciale',
  'ufficio', 'oficina', 'administracion', 'direccion', 'secretaria', 'secretariaat', 'kansli',
  'kontor', 'styrelse', 'kundservice', 'toimisto', 'asiakaspalvelu', 'vedeni', 'obchod', 'yonetim',
]);

const TWO_LETTER_CODES = new Set([
  'uk', 'gb', 'au', 'eu', 'us', 'de', 'br', 'es', 'pt', 'fr', 'it', 'nl', 'be', 'at', 'ch', 'tr',
  'ca', 'ie', 'pl', 'se', 'no', 'dk', 'fi', 'cz', 'hu', 'ro', 'gr', 'bg', 'hr', 'sk', 'si', 'lt',
  'lv', 'ee', 'lu', 'mt', 'cy', 'sg', 'my', 'tw', 'cn', 'jp', 'kr', 'in', 'za', 'nz', 'mx', 'ar',
  'cl', 'co', 'pe', 'ae', 'sa', 'il', 'ua', 'ru', 'hk', 'id', 'th', 'vn', 'ph',
  'sp', 'rj', 'mg', 'rs', 'pr', 'sc', 'ba', 'ce', 'go', 'df', 'mt', 'ms', 'pa', 'am', 'ma', 'pb',
  'rn', 'al', 'pi', 'ro', 'to', 'ac', 'ap', 'rr', 'nsw', 'vic', 'qld', 'wa', 'nt', 'tas', 'act',
  'on', 'qc', 'bc', 'ab', 'mb', 'ns', 'nb', 'inc', 'ltd', 'plc', 'llc', 'ag', 'kg', 'bv', 'nv',
  'sl', 'oy', 'as', 'aps', 'pty',
]);

const FREE_MAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'hotmail.com', 'hotmail.co.uk', 'hotmail.com.br', 'outlook.com',
  'live.com', 'yahoo.com', 'yahoo.co.uk', 'yahoo.com.br', 'icloud.com', 'me.com', 'uol.com.br',
  'bol.com.br', 'terra.com.br', 'globo.com', 'ig.com.br', 'gmx.de', 'gmx.net', 'web.de', 't-online.de',
]);

const DIAL_CODE_COUNTRY: ReadonlyArray<readonly [string, string]> = [
  ['351', 'PT'], ['352', 'LU'], ['353', 'IE'], ['358', 'FI'], ['359', 'BG'],
  ['385', 'HR'], ['386', 'SI'], ['420', 'CZ'], ['421', 'SK'], ['886', 'TW'],
  ['90', 'TR'], ['49', 'DE'], ['44', 'GB'], ['39', 'IT'], ['31', 'NL'], ['32', 'BE'],
  ['33', 'FR'], ['34', 'ES'], ['43', 'AT'], ['41', 'CH'], ['61', 'AU'], ['55', 'BR'],
  ['65', 'SG'], ['60', 'MY'], ['48', 'PL'], ['46', 'SE'], ['47', 'NO'], ['45', 'DK'],
  ['36', 'HU'], ['30', 'GR'], ['40', 'RO'], ['64', 'NZ'], ['81', 'JP'], ['82', 'KR'],
  ['86', 'CN'], ['91', 'IN'], ['52', 'MX'],
];

/** True person-role head words (folded ASCII, lowercase). Excludes generic department/sector nouns. */
const PERSON_ROLE_HEAD_WORDS = new Set([
  // Acronyms (whole-token only)
  'ceo', 'cfo', 'cto', 'coo', 'cio', 'cmo', 'cpo', 'cro', 'cso', 'cco', 'cdo', 'chro',
  'md', 'vp', 'svp', 'evp', 'avp', 'gm', 'pdg', 'dg', 'dga', 'vd',
  // English
  'director', 'directors', 'manager', 'managers', 'officer', 'officers',
  'president', 'presidents', 'vice-president', 'vice-presidents',
  'chairman', 'chairwoman', 'chairperson', 'chair', 'vice-chairman',
  'founder', 'founders', 'cofounder', 'co-founder', 'owner', 'owners', 'proprietor',
  'principal', 'superintendent', 'treasurer', 'treasurers', 'secretary', 'secretaries',
  'trustee', 'governor', 'delegate', 'delegates', 'representative', 'representatives',
  'spokesperson', 'controller', 'comptroller', 'counsel', 'coordinator', 'coordinators',
  'supervisor', 'administrator', 'buyer', 'purchaser', 'analyst',
  // German
  'geschaeftsfuehrer', 'geschaeftsfuehrerin', 'geschaeftsfuehrung',
  'geschaftsfuhrer', 'geschaftsfuhrerin', 'geschaftsfuhrung',
  'geschaeftsleiter', 'geschaeftsleiterin', 'geschaeftsleitung',
  'geschaftsleiter', 'geschaftsleiterin', 'geschaftsleitung',
  'vorstand', 'vorstandin', 'vorstaendin', 'vorstandsvorsitzender', 'vorstandsvorsitzende',
  'vorstandsmitglied', 'vorsitzender', 'vorsitzende', 'inhaber', 'inhaberin',
  'gesellschafter', 'gesellschafterin', 'prokurist', 'prokuristin',
  'gruender', 'gruenderin', 'grunder', 'grunderin', 'mitgruender', 'mitgrunder',
  'direktor', 'direktorin', 'leiter', 'leiterin', 'leitung',
  'schatzmeister', 'schatzmeisterin', 'schriftfuehrer', 'schriftfuhrer',
  'generalsekretaer', 'generalsekretar', 'hauptgeschaeftsfuehrer', 'hauptgeschaftsfuhrer',
  'bevollmaechtigter', 'bevollmachtigter', 'ansprechpartner', 'ansprechpartnerin',
  'einkaeufer', 'einkaeuferin', 'einkaufer', 'einkauferin',
  'referent', 'referentin',
  // French
  'presidente', 'presidentes', 'vice-presidente', 'vice-presidentes',
  'directeur', 'directrice', 'directeurs', 'directrices',
  'gerant', 'gerante', 'cogerant', 'co-gerant',
  'secretaire', 'secretaires', 'tresorier', 'tresoriere', 'tresoriers',
  'delegue', 'deleguee', 'delegues', 'fondateur', 'fondatrice', 'cofondateur',
  'associe', 'associee', 'responsable', 'administrateur', 'administratrice',
  'acheteur', 'acheteuse', 'coordinateur', 'coordinatrice',
  // Italian
  'vicepresidente', 'amministratore', 'amministratrice', 'direttore', 'direttrice',
  'titolare', 'fondatore', 'socio', 'socia', 'responsabile', 'segretario', 'segretaria',
  'tesoriere', 'procuratore', 'dirigente',
  // Spanish & Portuguese
  'presidenta', 'vicepresidenta', 'directora', 'gerente', 'administrador', 'administradora',
  'apoderado', 'apoderada', 'fundador', 'fundadora', 'secretario', 'secretaria',
  'tesorero', 'tesorera', 'jefe', 'jefa', 'encargado', 'coordinador', 'coordinadora',
  'diretor', 'diretora', 'tesoureiro', 'tesoureira',
  'responsavel', 'coordenador', 'coordenadora',
  // Dutch
  'bestuurder', 'eigenaar', 'oprichter', 'medeoprichter', 'vennoot',
  'voorzitter', 'vice-voorzitter', 'secretaris', 'penningmeester',
  'bedrijfsleider', 'vestigingsleider', 'inkoper',
  // Turkish (folded)
  'mudur', 'muduru', 'baskan', 'baskani', 'kurucu', 'ortak', 'sekreter', 'sayman',
  'koordinator', 'direktoru', 'sorumlu', 'sorumlusu', 'temsilci', 'yetkili',
  // Polish / Nordic / Czech
  'prezes', 'wiceprezes', 'dyrektor', 'kierownik', 'wlasciciel',
  'toimitusjohtaja', 'jednatel', 'reditel', 'styrelseordforande',
]);

/** German/Dutch compound role suffixes (only matched when token length >= suffix.length + 3). */
const COMPOUND_ROLE_SUFFIXES: readonly string[] = [
  'geschaeftsfuehrer', 'geschaeftsfuehrerin', 'geschaftsfuhrer', 'geschaftsfuhrerin',
  'leiter', 'leiterin', 'leitung', 'vorsitzender', 'vorsitzende', 'direktor', 'direktorin',
  'manager', 'managerin',
  'referent', 'referentin', 'koordinator', 'koordinatorin', 'assistent', 'assistentin',
  'beauftragter', 'beauftragte', 'verantwortlicher', 'verantwortliche',
  'prokurist', 'prokuristin', 'meister', 'meisterin', 'directeur', 'bestuurder', 'leider',
];

/** External service-provider / company-category roles whose values are usually third-party firms rather than member staff. */
const SERVICE_PROVIDER_ROLE_RE =
  /\b(?:auditor|architect|consultant|advisor|adviser|bank(?:er)?|lawyer|solicitor|attorney|notary|notar|accountant|broker|insurer|underwriter|steuerberater|wirtschaftspr[üu]fer|rechtsanwalt|anwalt|unternehmensberater|avocat|notaire|abogado|avvocato|supplier|manufacturer|distributor|wholesaler|retailer|contractor|vendor|provider|agency)\b/iu;

const NON_PERSON_TABLE_HEADER_RE =
  /^(?:company|member|business|organisation|organization|firm|name|address|anschrift|adresse|direcci[óo]n|city|ort|stadt|town|ville|localidad|localit[ée]|location|region|state|province|provincia|county|country|land|pays|postcode|postal\s*code|plz|zip|c\.?p\.?|web(?:site)?|url|homepage|sector|category|industry|branche|activity|actividad|services?|products?|member(?:ship)?\s*(?:type|tier|level|status)|tier|status|description|notes?|e-?mail|phone|tel(?:ephone|efon)?|fax)$/iu;

const MULTIWORD_ROLE_PHRASE_RE =
  /\b(?:head\s+of\b|chef\s+d[eu']|charg[ée]e?\s+d[eu']|hoofd\s+(?:van\b|\p{L}{3,})|chief\s+(?:executive|operating|financial|technology|commercial|marketing|information|revenue|procurement|strategy)\b|managing\s+partner\b|senior\s+partner\b|founding\s+partner\b|general\s+partner\b|board\s+member\b|cz[łl]onek\s+zarz[ąa]du\b|membre\s+du\s+(?:bureau|conseil)\b|consejero\s+delegado\b|daglig\s+leder\b|(?:team|tech|technical|project|sales|engineering)\s+lead\b|executive\s+assistant\b|personal\s+assistant\b)/iu;

const NON_ROLE_OFFICE_OR_TIER_RE =
  /\b(?:head\s+office|headquarters|registered\s+office|branch\s+office|main\s+office|sales\s+office|office\s+park|post\s+office|business\s+name|company\s+name|member\s+name|contact\s+details|kontaktdaten|(?:gold|silver|bronze|platinum|premium|associate|affiliate|official|corporate|industry|network|strategic|global|national|regional|channel|media|event)\s+(?:partner|member|sponsor)s?)\b/iu;

const ROLE_PROSE_OR_ADDRESS_RE =
  /(?:@|https?:\/\/|www\.|\d{4,}|[“”„«»]|\b(?:is\s+a|are\s+a|we\s+(?:provide|offer|are|have|manufacture)|our\s+(?:company|members|mission|products)|founded\s+in|established\s+in|speciali[sz](?:es|ing)\s+in|appointed|announces?|announced|joins?|joined|welcomes?|welcomed|named\s+as|promoted|retired|steps?\s+down|former|bietet\b|herstellung\s+von|entwickelt\b|est\s+une?\b|propose\b|street|road|avenue|straße|strasse|str\.|rue\b|via\b|calle\b|industrial\s+(?:park|estate)|business\s+park)\b)/iu;

const SURNAME_PARTICLES = new Set([
  'von', 'van', 'vom', 'zum', 'zur', 'zu', 'de', 'del', 'della', 'delle', 'dei',
  'der', 'den', 'di', 'da', 'do', 'dos', 'das', 'du', 'des', 'la', 'le', 'les',
  'el', 'al', 'af', 'av', 'ter', 'ten', 'te', 'op', 'ben', 'bin', 'ibn', 'st',
]);

const SHORT_NON_NAME_ACRONYMS = new Set([
  'uk', 'us', 'eu', 'de', 'fr', 'gb', 'au', 'ca', 'tr', 'it', 'es', 'nl', 'be', 'at', 'ch',
  'ie', 'pl', 'pt', 'se', 'no', 'dk', 'fi', 'cz', 'sk', 'hu', 'ro', 'gr', 'nz', 'sg', 'br',
  'ag', 'kg', 'se', 'ug', 'bv', 'nv', 'sa', 'sl', 'oy', 'ab', 'as', 'ltd', 'inc', 'plc',
  'llc', 'llp', 'pty', 'sas', 'ceo', 'cfo', 'cto', 'coo', 'cio', 'cmo', 'cpo', 'cro', 'cso',
  'md', 'vp', 'gm', 'hr', 'it', 'pr', 'qa', 'qc', 'pdg', 'dg', 'vd',
  'cnc', 'oem', 'odm', 'cad', 'cam', 'led', 'lcd', 'pvc', 'pet', 'abs', 'iso', 'din', 'tuv',
  'vde', 'ce', 'ul', 'fda', 'gmp', 'erp', 'crm', 'api', 'sdk', 'iot', 'ai', 'ml', 'ev', 'pv',
  'ac', 'dc', 'rf', 'hv', 'lv', 'mw', 'kw', 'gw', 'eur', 'usd', 'gbp', 'chf', 'aud', 'cad',
  'brl', 'try', 'fax', 'tel', 'mob', 'ext', 'vat', 'tax', 'abn', 'acn', 'hrb', 'hra', 'osb',
  'zac', 'bp', 'cs', 'ot', 'st', 'rd', 'ln', 'dr', 'av', 'bd', 'sk', 'cd', 'mh', 'no', 'nr',
  'nsw', 'vic', 'qld', 'wa', 'nt', 'tas', 'act', 'usa', 'uae',
]);

/** Words that never belong inside an unlabeled person name (roles, industries, places, UI, addresses). */
const UNLABELED_PERSON_NON_NAME_WORDS = new Set([
  ...NON_NAME_EMAIL_WORDS,
  ...PERSON_ROLE_HEAD_WORDS,
  // Extra role modifiers & non-person titles
  'managing', 'executive', 'senior', 'junior', 'deputy', 'assistant', 'associate', 'interim',
  'acting', 'general', 'generale', 'generales', 'adjoint', 'adjointe', 'vice', 'chair',
  'chief', 'strategic', 'commercial', 'commerciale', 'technical', 'technique', 'financial',
  'operating', 'operational', 'national', 'regional', 'international', 'global', 'group',
  'stellvertretender', 'stellvertretende', 'technischer', 'technische', 'kaufmaennischer',
  'kaufmannischer', 'algemeen', 'commercieel', 'technisch', 'financieel', 'genel', 'yonetim',
  'kurulu', 'yardimcisi',
  // Industry, manufacturing & business descriptors
  'company', 'business', 'enterprise', 'enterprises', 'firm', 'corporation', 'incorporated',
  'limited', 'packaging', 'plastics', 'plastic', 'polymer', 'polymers', 'materials', 'material',
  'electronics', 'electronic', 'electrical', 'electric', 'mechanical', 'mechanics', 'energy',
  'power', 'solar', 'thermal', 'heating', 'cooling', 'ventilation', 'filtration', 'surface',
  'coating', 'coatings', 'treatment', 'treatments', 'metal', 'metals', 'steel', 'aluminium',
  'aluminum', 'concrete', 'cement', 'chemical', 'chemicals', 'transport', 'distribution',
  'supply', 'equipment', 'machinery', 'machine', 'machines', 'tool', 'tools', 'tooling',
  'precision', 'component', 'components', 'parts', 'control', 'controls', 'instrument',
  'instruments', 'sensor', 'sensors', 'valve', 'valves', 'pump', 'pumps', 'motor', 'motors',
  'fastener', 'fasteners', 'cable', 'cables', 'pipe', 'pipes', 'tube', 'tubes', 'seal', 'seals',
  'bearing', 'bearings', 'welding', 'casting', 'forging', 'moulding', 'molding', 'printing',
  'college', 'syndicat', 'verband', 'gesellschaft', 'unternehmen', 'technik', 'technologie',
  'maschinenbau', 'verpackung', 'verpackungen', 'kunststoff', 'kunststoffe', 'werkzeug',
  'anlagenbau', 'fertigung', 'handel', 'bau', 'energie', 'wasser', 'umwelt', 'sicherheit',
  'qualitaet', 'qualitat', 'forschung', 'entwicklung', 'beratung', 'dienstleistung',
  'dienstleistungen', 'industrie', 'systeme', 'loesungen', 'losungen', 'komponenten',
  'produkte', 'geraete', 'gerate', 'apparate', 'stahl', 'glas', 'papier', 'holz', 'textil',
  'elektronik', 'elektrotechnik', 'messtechnik', 'regeltechnik', 'antriebstechnik',
  'steuerungstechnik', 'oberflaechentechnik', 'oberflachentechnik', 'waermetechnik',
  'warmetechnik', 'kaeltetechnik', 'kaltetechnik', 'klimatechnik', 'lueftungstechnik',
  'luftungstechnik', 'foerdertechnik', 'fordertechnik', 'lagertechnik', 'verpackungstechnik',
  'medizintechnik', 'sicherheitstechnik', 'daten', 'performance',
  'committee', 'studio', 'capital', 'ventures', 'products', 'product', 'process', 'processes',
  'automation', 'robotics', 'optics', 'photonics', 'aerospace', 'automotive', 'defense',
  'defence', 'marine', 'rail', 'mining', 'construction', 'building', 'buildings', 'real',
  'estimates', 'depot', 'warehouse', 'store', 'shop', 'desk', 'plant',
  'brothers', 'sons', 'associates', 'clinic', 'lab', 'labs', 'etiketten', 'labels', 'brands', 'brand',
  'foods', 'drinks', 'pharma', 'cosmetics', 'retail', 'wholesale',
  'supplier', 'suppliers', 'manufacturer', 'manufacturers', 'distributor', 'distributors',
  'contractor', 'contractors', 'provider', 'providers', 'vendor', 'vendors',
  'exporter', 'importer', 'installer', 'fabricator', 'builder', 'builders',
  // Address, street, building & geographic words
  'street', 'road', 'avenue', 'lane', 'drive', 'way', 'close', 'court', 'place', 'square',
  'park', 'estate', 'house', 'tower', 'towers', 'plaza', 'campus', 'mill', 'mills', 'yard',
  'wharf', 'quay', 'suite', 'floor', 'level', 'block', 'blok', 'strasse', 'weg', 'platz',
  'allee', 'ring', 'damm', 'gasse', 'chaussee', 'rue', 'boulevard', 'chemin', 'cours',
  'via', 'viale', 'piazza', 'corso', 'calle', 'avenida', 'straat', 'laan', 'mahallesi',
  'caddesi', 'sokak', 'postfach', 'standort', 'werk', 'niederlassung', 'hauptsitz',
  'london', 'paris', 'berlin', 'munich', 'muenchen', 'munchen', 'hamburg', 'frankfurt',
  'stuttgart', 'koeln', 'koln', 'cologne', 'duesseldorf', 'dusseldorf', 'vienna', 'wien',
  'zurich', 'zuerich', 'amsterdam', 'brussels', 'milan', 'milano', 'rome', 'roma', 'madrid',
  'barcelona', 'istanbul', 'ankara', 'izmir', 'sydney', 'melbourne', 'brisbane', 'perth',
  'adelaide', 'toronto', 'vancouver', 'montreal', 'birmingham', 'manchester', 'leeds',
  'glasgow', 'edinburgh', 'bristol', 'coventry', 'sheffield', 'liverpool', 'newcastle',
  'nottingham', 'cardiff', 'belfast', 'north', 'south', 'east', 'west', 'greater', 'new',
  'old', 'county', 'shire', 'valley', 'hills', 'heights', 'gardens', 'view', 'point',
  'bridge', 'cross', 'green', 'gate', 'england', 'scotland', 'wales', 'britain', 'united',
  'kingdom', 'germany', 'deutschland', 'france', 'australia', 'australian', 'canada',
  'canadian', 'american', 'italy', 'italia', 'spain', 'espana', 'netherlands', 'nederland',
  'belgium', 'belgie', 'austria', 'oesterreich', 'osterreich', 'switzerland', 'schweiz',
  'suisse', 'turkey', 'turkiye', 'brazil', 'brasil', 'ireland', 'poland', 'sweden', 'norway',
  'denmark', 'finland', 'yorkshire', 'midlands', 'hampshire', 'lancashire', 'cheshire',
  'essex', 'kent', 'surrey', 'sussex', 'devon', 'dorset', 'cornwall', 'somerset',
  // UI / navigation / document words
  'more', 'information', 'details', 'contacts', 'kontaktdaten', 'email', 'phone', 'telephone',
  'telefon', 'telefax', 'fax', 'website', 'webseite', 'homepage', 'profile', 'directory',
  'search', 'filter', 'back', 'top', 'next', 'previous', 'read', 'visit', 'click', 'learn',
  'download', 'brochure', 'catalogue', 'catalog', 'policy', 'terms', 'imprint', 'impressum',
  'copyright', 'reserved', 'home', 'about', 'news', 'events', 'menu', 'login', 'register',
  'sign', 'submit', 'send', 'call', 'open', 'close', 'show', 'hide', 'all', 'our', 'your',
  'the', 'and', 'for', 'with', 'from', 'into', 'over', 'under', 'und', 'oder', 'fuer', 'fur',
  'mit', 'bei', 'aus', 'nach', 'ueber', 'uber', 'pour', 'avec', 'dans', 'sur', 'par', 'les',
  'une', 'aux', 'per', 'con', 'nel', 'nella', 'para', 'por', 'los', 'las', 'una',
]);

/** Curated international personal given names used ONLY as a safety gate for role-less, label-less bare names. */
const COMMON_GIVEN_NAMES = new Set([
  // English / International
  'aaron', 'adam', 'adrian', 'alan', 'albert', 'alec', 'alex', 'alexander', 'alice', 'alison',
  'alistair', 'allan', 'allen', 'amanda', 'amy', 'andrew', 'angela', 'ann', 'anna', 'anne',
  'anthony', 'arthur', 'ashley', 'barbara', 'barry', 'ben', 'benjamin', 'bernard', 'beth',
  'beverley', 'brad', 'bradley', 'brenda', 'brett', 'brian', 'bruce', 'bryan', 'callum',
  'cameron', 'carl', 'carol', 'caroline', 'catherine', 'charles', 'charlie', 'cheryl', 'chloe',
  'chris', 'christine', 'christopher', 'claire', 'clara', 'clare', 'clive', 'colin', 'connor', 'craig',
  'damian', 'daniel', 'danielle', 'darren', 'dave', 'david', 'dawn', 'debbie', 'deborah',
  'declan', 'denis', 'dennis', 'derek', 'diana', 'diane', 'dominic', 'donald', 'donna',
  'douglas', 'duncan', 'dylan', 'edward', 'eileen', 'elaine', 'eleanor', 'elizabeth', 'ellen',
  'elliot', 'elliott', 'elias', 'ella', 'emil', 'emily', 'emma', 'eric', 'erica', 'eugene', 'evan', 'evelyn', 'finn', 'fiona',
  'frances', 'francis', 'fred', 'frederick', 'gareth', 'garry', 'gary', 'gavin', 'geoff',
  'geoffrey', 'george', 'gerald', 'gerard', 'gillian', 'gordon', 'graham', 'greg', 'gregory',
  'guy', 'hannah', 'harold', 'harriet', 'harry', 'harvey', 'hayley', 'heather', 'helen',
  'henry', 'hillary', 'holly', 'howard', 'hugh', 'ian', 'irene', 'isabel', 'isabelle', 'ivan',
  'jack', 'jackie', 'jacob', 'jacqueline', 'jaime', 'jake', 'james', 'jamie', 'jane', 'janet',
  'janice', 'jared', 'jason', 'jean', 'jeff', 'jeffrey', 'jennifer', 'jenny', 'jeremy',
  'jerome', 'jessica', 'jill', 'jim', 'joan', 'joanna', 'joanne', 'jodie', 'joe', 'joel',
  'john', 'jon', 'jonathan', 'jordan', 'joseph', 'josh', 'joshua', 'judith', 'judy', 'julia',
  'julian', 'julie', 'justin', 'karen', 'karl', 'kate', 'katherine', 'kathleen', 'kathryn',
  'katie', 'kay', 'keith', 'kelly', 'ken', 'kenneth', 'kerry', 'kevin', 'kieran', 'kim',
  'kirsty', 'kristen', 'kristin', 'kyle', 'laura', 'lauren', 'laurence', 'lawrence', 'leah',
  'leon', 'lesley', 'leslie', 'lewis', 'liam', 'linda', 'lindsay', 'lisa', 'lloyd', 'lorraine',
  'louis', 'louise', 'lucas', 'lucy', 'luke', 'lydia', 'lynne', 'malcolm', 'mandy', 'marcus',
  'margaret', 'maria', 'marie', 'marilyn', 'marion', 'marjorie', 'mark', 'martin', 'marvin',
  'mary', 'matthew', 'maureen', 'maurice', 'megan', 'melanie', 'melissa', 'michael', 'michele',
  'michelle', 'mike', 'mia', 'mila', 'milo', 'miriam', 'molly', 'monica', 'morgan', 'murray', 'nadia', 'nancy',
  'naomi', 'natalie', 'nathan', 'neil', 'nicholas', 'nick', 'nicola', 'nicole', 'nigel',
  'noah', 'noel', 'norma', 'norman', 'oliver', 'olivia', 'owen', 'pamela', 'patricia', 'patrick',
  'paul', 'paula', 'pauline', 'penny', 'peter', 'phil', 'philip', 'phillip', 'phyllis',
  'rachel', 'ralph', 'ray', 'raymond', 'rebecca', 'reginald', 'rhys', 'richard', 'rick', 'rita',
  'rob', 'robert', 'roberta', 'robin', 'rodney', 'roger', 'roland', 'ron', 'ronald', 'rosemary', 'ross',
  'roy', 'ruth', 'ryan', 'sally', 'sam', 'samantha', 'samuel', 'sandra', 'sara', 'sarah',
  'scott', 'sean', 'sebastian', 'shane', 'sharon', 'shaun', 'shawn', 'sheila', 'shirley',
  'simon', 'sophia', 'sophie', 'stacey', 'stanley', 'stephanie', 'stephen', 'steve', 'steven', 'stewart',
  'stu', 'stuart', 'sue', 'susan', 'suzanne', 'sylvia', 'tania', 'tanya', 'ted', 'terence', 'teresa',
  'terry', 'theresa', 'thomas', 'tim', 'timothy', 'tina', 'toby', 'todd', 'tom', 'tony',
  'tracey', 'tracy', 'trevor', 'troy', 'valerie', 'vanessa', 'vera', 'veronica', 'vicky',
  'vincent', 'vivian', 'walter', 'wayne', 'wendy', 'wesley', 'will', 'william', 'yvonne', 'zoe',
  'al', 'bill', 'bob', 'dan', 'don', 'ed', 'leo', 'liz', 'matt', 'max', 'meg', 'pat',
  // German / Dutch / Nordic
  'achim', 'andrea', 'andreas', 'anja', 'anke', 'annette', 'antje', 'armin', 'astrid', 'axel',
  'bastian', 'beate', 'bernd', 'bettina', 'birgit', 'bjorn', 'bjoern', 'boris', 'bram',
  'brigitte', 'britta', 'bruno', 'carsten', 'christa', 'christiane', 'christina', 'christoph',
  'claudia', 'claus', 'cornelia', 'daan', 'dagmar', 'daniela', 'detlef', 'dieter', 'dirk',
  'doris', 'dorothee', 'eberhard', 'eckhard', 'edith', 'elena', 'elke', 'erich', 'erika',
  'ernst', 'erwin', 'esther', 'eva', 'fabian', 'felix', 'ferdinand', 'florian', 'frank',
  'franz', 'franziska', 'frederik', 'friedrich', 'gabriele', 'georg', 'gerd', 'gerhard',
  'gernot', 'gisela', 'gudrun', 'guido', 'gunter', 'guenter', 'gunther', 'guenther', 'hagen',
  'hannes', 'hans', 'harald', 'harm', 'hartmut', 'heike', 'heiko', 'heinrich', 'heinz',
  'helga', 'helmut', 'hendrik', 'henk', 'henning', 'herbert', 'hermann', 'holger', 'horst',
  'hubert', 'ilona', 'ina', 'ines', 'ingo', 'ingrid', 'jaap', 'jakob', 'jan', 'jana', 'janine',
  'jens', 'jeroen', 'joachim', 'jochen', 'johann', 'johanna', 'johannes', 'jonas', 'joost',
  'jorg', 'joerg', 'joris', 'josef', 'jürgen', 'jurgen', 'juergen', 'kai', 'karin', 'karina',
  'karla', 'karsten', 'kasper', 'katharina', 'kathrin', 'katja', 'katrin', 'kees', 'kerstin', 'kirsten',
  'klara', 'klaus', 'koen', 'konrad', 'kristina', 'kurt', 'lars', 'lea', 'lena', 'lothar',
  'ludwig', 'lukas', 'maarten', 'manfred', 'manuel', 'manuela', 'marc', 'marcel', 'marco',
  'mareike', 'maren', 'margit', 'marina', 'mario', 'marita', 'marius', 'markus', 'marlene',
  'marta', 'martha', 'martijn', 'martina', 'mathias', 'matthias', 'maximilian', 'meike',
  'meinolf', 'mette', 'michaela', 'michiel', 'mikkel', 'monika', 'moritz', 'morten', 'nadine', 'nico', 'nicolas', 'niels',
  'nils', 'nina', 'norbert', 'olaf', 'oskar', 'otto', 'pascal', 'pernille', 'petra', 'philipp', 'pia',
  'piet', 'pieter', 'rainer', 'rasmus', 'regina', 'reinhard', 'reiner', 'remco', 'renate', 'rene',
  'roel', 'rolf', 'roman', 'rudiger', 'ruediger', 'ruud', 'sabine', 'sabrina', 'sander',
  'sascha', 'siegfried', 'silke', 'silvia', 'simone', 'sjoerd', 'sofia', 'sofie', 'sonja', 'soren', 'soeren', 'stefan',
  'stefanie', 'steffen', 'stephan', 'stine', 'susanne', 'sven', 'svenja', 'sybille', 'tanja', 'tatjana',
  'camilla', 'freja', 'ida',
  'thijs', 'thorsten', 'timo', 'tobias', 'torsten', 'udo', 'ulrich', 'ulrike', 'ursula', 'uta',
  'ute', 'verena', 'veronika', 'volker', 'waltraud', 'werner', 'wiebke', 'wilhelm', 'willem',
  'willi', 'willy', 'wim', 'winfried', 'wolfgang', 'wouter',
  // French / Italian / Spanish / Portuguese / Turkish
  'alain', 'alessandro', 'alejandro', 'alexandre', 'alfonso', 'alvaro', 'andre',
  'andres', 'antoine', 'antonio', 'arnaud', 'benoit', 'bertrand', 'carlo', 'carlos', 'cedric',
  'cecile', 'chantal', 'christophe', 'claude', 'claudio', 'damien', 'daniele', 'davide',
  'didier', 'diego', 'dominique', 'eduardo', 'emanuele', 'emmanuel', 'enrico',
  'enrique', 'etienne', 'fabien', 'fabio', 'fabrice', 'federico', 'felipe', 'fernando',
  'filippo', 'florent', 'francesco', 'francisco', 'francois', 'frederic', 'gabriel', 'gerard',
  'giacomo', 'gianluca', 'gilles', 'giorgio', 'giovanni', 'giuseppe', 'guillaume',
  'guilherme', 'guillermo', 'gustavo', 'hector', 'henri', 'henrique', 'herve',
  'hugues', 'ignacio', 'jacques', 'javier', 'jeremie', 'jesus', 'joao', 'joaquin', 'jorge',
  'jose', 'juan', 'julien', 'julio', 'laurent', 'leandro', 'leonardo', 'loic', 'lorenzo',
  'luc', 'luca', 'luigi', 'luis', 'massimo', 'mateus', 'mathieu', 'matteo', 'matthieu',
  'maurizio', 'mauro', 'maxime', 'michel', 'miguel', 'nathalie', 'nicola', 'olivier', 'pablo',
  'paolo', 'patrice', 'paulo', 'pedro', 'philippe', 'pierre', 'pietro', 'quentin',
  'rafael', 'ramon', 'raphael', 'raul', 'remi', 'renaud', 'ricardo', 'riccardo', 'roberto',
  'rodrigo', 'romain', 'ruben', 'salvatore', 'santiago', 'sebastien', 'serge', 'sergio',
  'stefano', 'stephane', 'sylvain', 'thiago', 'thierry', 'tomas', 'tommaso', 'vincenzo',
  'vinicius', 'xavier', 'yann', 'yannick', 'yves',
  'ahmet', 'ali', 'alper', 'aydin', 'ayse', 'baris', 'burak', 'bulent', 'cagri', 'cem',
  'cengiz', 'deniz', 'derya', 'ebru', 'elif', 'emre', 'ercan', 'erdem', 'erkan', 'erol',
  'esra', 'fatih', 'fatma', 'ferhat', 'fikret', 'gokhan', 'hakan', 'halil', 'haluk', 'hasan',
  'huseyin', 'ibrahim', 'ilker', 'ismail', 'kaan', 'kadir', 'kemal', 'kerem', 'levent',
  'mahmut', 'mehmet', 'mert', 'merve', 'metin', 'murat', 'mustafa', 'necati', 'nilufer',
  'nuri', 'oguz', 'okan', 'omer', 'onur', 'orhan', 'osman', 'ozgur', 'ozlem', 'pinar',
  'ramazan', 'recep', 'salih', 'sami', 'seda', 'selcuk', 'selim', 'selin', 'semih', 'serdar',
  'serhat', 'serkan', 'sinan', 'suleyman', 'tamer', 'taner', 'tarik', 'tolga', 'tuncay',
  'turgut', 'ufuk', 'ugur', 'umit', 'volkan', 'yasemin', 'yasin', 'yavuz', 'yilmaz', 'yunus',
  'yusuf', 'zafer', 'zehra', 'zeki', 'zeynep',
]);

const CONTACT_BLOCK_HEADER_RE =
  /^(?:kontaktdaten|kontakt|contact\s*(?:details|info(?:rmation)?)?|coordonn[ée]es|contatti|datos\s+de\s+contacto|dados\s+de\s+contato|contactgegevens|ileti[şs]im\s+bilgileri)\s*:?$/iu;

const STREET_OR_POSTCODE_LINE_HINT_RE =
  /(?:\b\d{4,5}\s\p{Lu}|\b(?:[A-PR-UWYZ]\d\d?|[A-PR-UWYZ][A-HK-Y]\d\d?)\s?\d[ABD-HJLNP-UW-Z]{2}\b|(?<=[\p{L}]{2})(?:straße|strasse|str\.)|(?<![\p{L}])(?:straße|strasse|str\.|weg|allee|platz|ring|damm|gasse|street|road|rd\.?|lane|drive|avenue|way|close|court|rue|boulevard|via|calle|straat|laan)(?![\p{L}])|\s\d{1,5}[A-Za-z]?(?:\s?[-–—/+&]\s?\d{1,5}[A-Za-z]?)?$)/iu;

function canonicalJsonForDigest(value: unknown): string {
  if (value === null || value === undefined) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean' || typeof value === 'number') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJsonForDigest).join(',')}]`;
  }
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).filter((k) => record[k] !== undefined).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonForDigest(record[k])}`).join(',')}}`;
}

/** Exact TypeScript mirror of SQL public.directory_card_detail_digest_v1. */
export function computeDirectoryCardDetailDigest(input: {
  cardKey: string;
  detailUrl?: string | null;
  addressJson?: DirectoryAddress | null;
  contactsCiphertext?: string | null;
  contactCount: number;
  channelCount: number;
}): string {
  const canonical = canonicalJsonForDigest([
    input.cardKey,
    input.detailUrl ?? null,
    input.addressJson ?? null,
    input.contactsCiphertext ?? null,
    input.contactCount,
    input.channelCount,
  ]);
  return createHash('sha256').update(canonical).digest('hex');
}

export function encryptDirectoryCardContacts(
  payload: DirectoryCardContactsPayload,
  workspaceId: string,
): string {
  return encryptPii(JSON.stringify(payload), {
    workspaceId,
    purpose: PII_PURPOSE.DIRECTORY_CARD_DETAIL_CONTACTS,
    deterministic: false,
  });
}

export function decryptDirectoryCardContacts(
  ciphertext: string,
  workspaceId: string,
): DirectoryCardContactsPayload {
  const raw = decryptPii(ciphertext, {
    workspaceId,
    purpose: PII_PURPOSE.DIRECTORY_CARD_DETAIL_CONTACTS,
    allowLegacyPlaintext: false,
  });
  const parsed = JSON.parse(raw) as DirectoryCardContactsPayload;
  return {
    contacts: Array.isArray(parsed.contacts) ? parsed.contacts : [],
    channels: Array.isArray(parsed.channels) ? parsed.channels : [],
  };
}

/**
 * Strict allowlist of pure member-record identifier query parameter names.
 * All session, auth, signature, tracking, or arbitrary parameters (token, sid, X-Amz-*,
 * key, auth, signature, expires, jwt, nonce, code, utm_*, etc.) are stripped so credentials
 * and ephemeral tokens can never be persisted in plaintext.
 */
const ALLOWED_DETAIL_QUERY_KEYS = new Set([
  'id', 'member', 'member_id', 'memberid', 'company', 'company_id', 'companyid',
  'firm', 'org', 'organisation', 'organization', 'slug', 'p', 'page_id', 'post_id',
  'uid', 'cid', 'mid',
]);
const SAFE_DETAIL_QUERY_VALUE_RE = /^(?:[1-9]\d{0,9}|[A-Za-z0-9][A-Za-z0-9_-]{1,79})$/u;
const HEX_OR_JWT_VALUE_RE = /^(?:[0-9a-f]{16,}|eyJ[A-Za-z0-9_-]{5,})$/iu;
const GENERIC_DETAIL_ENDPOINT_PATH_RE =
  /^(?:.*\/)?(?:profile|member|members|detail|details|view|show|item|company|directory|index)(?:\.(?:php|aspx?|jsp|html?))?\/?$/iu;

/** Exact TypeScript mirror of SQL directory_detail_url_same_site_v1 + query-parameter allowlist + plaintext checks. */
export function validateDirectoryDetailUrl(detailRaw: string | undefined, pageUrl: string): string | undefined {
  if (!detailRaw) return undefined;
  let parsed: URL;
  try {
    parsed = new URL(detailRaw, pageUrl);
  } catch {
    return undefined;
  }
  if (parsed.protocol !== 'https:' || parsed.username || parsed.password || parsed.port) return undefined;
  parsed.hash = '';

  const hadOriginalQuery = parsed.search.length > 1;
  if (hadOriginalQuery) {
    const keptEntries: Array<[string, string]> = [];
    for (const [rawKey, rawVal] of parsed.searchParams.entries()) {
      const keyLower = rawKey.trim().toLowerCase();
      const val = rawVal.trim();
      if (!ALLOWED_DETAIL_QUERY_KEYS.has(keyLower)) continue;
      if (!SAFE_DETAIL_QUERY_VALUE_RE.test(val) || HEX_OR_JWT_VALUE_RE.test(val)) continue;
      keptEntries.push([rawKey.trim(), val]);
      if (keptEntries.length >= 2) break;
    }
    parsed.search = '';
    for (const [k, v] of keptEntries) {
      parsed.searchParams.append(k, v);
    }
    if (keptEntries.length === 0 && GENERIC_DETAIL_ENDPOINT_PATH_RE.test(parsed.pathname)) {
      return undefined;
    }
  }

  const detail = parsed.toString();
  const detailHostMatch = /^https:\/\/([a-z0-9](?:[a-z0-9.-]{0,251}[a-z0-9])?)(?:\/|\?|$)/u.exec(detail);
  const pageHostMatch = /^https:\/\/([A-Za-z0-9.-]+)(?::443)?(?:\/|\?|$)/u.exec(pageUrl);
  if (!detailHostMatch || !pageHostMatch) return undefined;
  const detailHost = detailHostMatch[1]!;
  const pageBase = pageHostMatch[1]!.toLowerCase().replace(/^www\./u, '');
  if (!pageBase.includes('.')) return undefined;
  const sameSite =
    detailHost.replace(/^www\./u, '') === pageBase ||
    detailHost.endsWith('.' + pageBase);
  if (!sameSite) return undefined;
  if (parsed.pathname === '/' && !parsed.search) return undefined;
  const pageParsed = URL.parse(pageUrl);
  if (pageParsed && parsed.origin === pageParsed.origin && parsed.pathname.replace(/\/$/u, '') === pageParsed.pathname.replace(/\/$/u, '') && parsed.search === pageParsed.search) {
    return undefined;
  }
  if (detail.normalize('NFKC') !== detail) return undefined;
  const byteLen = Buffer.byteLength(detail, 'utf8');
  if (byteLen < 9 || byteLen > 2048) return undefined;
  if (/[\s\p{Cc}#@]/u.test(detail) || /%(?:25|40)/iu.test(detail)) return undefined;
  if (SQL_SECRET_WORD_GUARD.test(detail) || hasSkSecretToken(detail) || (detail.includes('@') && SQL_EMAIL_GUARD.test(detail))) {
    return undefined;
  }
  return detail;
}

function foldLabelForMatch(raw: string): string {
  const cleaned = raw.replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '').replace(/\u2011/gu, '-');
  if (!/[^\x20-\x7e]/u.test(cleaned)) return cleaned;
  return cleaned
    .normalize('NFKC')
    .replace(/İ/gu, 'i')
    .replace(/I/gu, 'i')
    .replace(/ı/gu, 'i');
}

function foldAsciiForms(value: string): string[] {
  // Fast ASCII path when input contains only printable ASCII characters
  if (!/[^\x20-\x7e]/u.test(value)) {
    const clean = value.toLowerCase().replace(/[^a-z0-9]+/gu, ' ').trim();
    return clean ? [clean] : [];
  }
  const base = value
    .normalize('NFKC')
    .replace(/İ/gu, 'i')
    .replace(/I/gu, 'i')
    .replace(/ı/gu, 'i')
    .replace(/ø/gu, 'o')
    .replace(/Ø/gu, 'o')
    .replace(/æ/gu, 'ae')
    .replace(/Æ/gu, 'ae')
    .replace(/ł/gu, 'l')
    .replace(/Ł/gu, 'l')
    .toLowerCase();
  const stripped = base
    .replace(/ß/gu, 's')
    .replace(/ş/gu, 's')
    .replace(/ğ/gu, 'g')
    .replace(/ç/gu, 'c')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim();
  const strippedKeepSharpS = base
    .replace(/ß/gu, 'ss')
    .replace(/ş/gu, 's')
    .replace(/ğ/gu, 'g')
    .replace(/ç/gu, 'c')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim();
  const german = base
    .replace(/ß/gu, 'ss')
    .replace(/ä/gu, 'ae')
    .replace(/ö/gu, 'oe')
    .replace(/ü/gu, 'ue')
    .replace(/ş/gu, 's')
    .replace(/ğ/gu, 'g')
    .replace(/ç/gu, 'c')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[^a-z0-9]+/gu, ' ')
    .trim();
  return [...new Set([strippedKeepSharpS, german, stripped].filter(Boolean))];
}

function phoneComparisonDigits(raw: string): string[] {
  const digits = raw.replace(/\D/gu, '');
  if (digits.length < 6) return [];
  const keys = new Set<string>([digits]);
  // Normalize +CC (0) XXX vs 0XXX vs +CC XXX via trailing 9 digits when >= 9 digits
  if (digits.length >= 9) keys.add('tail9:' + digits.slice(-9));
  return [...keys];
}

/** Decode Cloudflare email-protection XOR hex payload via the shared deobfuscation module. */
export function decodeCloudflareEmail(hex: string): string | undefined {
  return decodeCfEmail(hex) ?? undefined;
}

/** Decode locally-obfuscated text emails (`[at]`/`(at)`/`{at}`/`[dot]`/`(dot)`/entities) via the shared deobfuscation module. */
export function decodeObfuscatedEmailsFromText(
  text: string,
  secretariat?: SecretariatContactExclusions,
): string[] {
  if (!text) return [];
  const decoded = decodeObfuscatedEmails(text, 60);
  if (decoded.length === 0) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  for (const rawCandidate of decoded) {
    const cleaned = cleanCandidateEmail(rawCandidate, secretariat);
    if (!cleaned || seen.has(cleaned)) continue;
    seen.add(cleaned);
    out.push(cleaned);
  }
  return out;
}

export function extractSecretariatContactExclusions(
  elements: Iterable<Element>,
  pageUrl: string,
): SecretariatContactExclusions {
  const domains = new Set<string>();
  const phoneDigits = new Set<string>();
  const sourceDomain = normalizeDomain(pageUrl);
  if (sourceDomain) {
    domains.add(sourceDomain);
    const entry = findAssociationDirectoryByDomain(sourceDomain);
    for (const d of entry?.selfRelatedDomains ?? []) domains.add(d.toLowerCase());
  }
  const seenRoots = new Set<Element>();
  for (const el of elements) {
    const tag = el.localName;
    const isChrome =
      (tag === 'footer' && !el.closest('article')) ||
      (tag === 'header' && !el.closest('article')) ||
      el.getAttribute('role') === 'contentinfo' ||
      el.classList.contains('site-footer') ||
      el.classList.contains('site-header');
    if (!isChrome) continue;
    if ([...seenRoots].some((r) => r.contains(el))) continue;
    seenRoots.add(el);
    for (const a of el.querySelectorAll('a[href]')) {
      const href = a.getAttribute('href') ?? '';
      if (/^tel:/iu.test(href)) {
        for (const k of phoneComparisonDigits(href)) phoneDigits.add(k);
      }
    }
    const text = el.textContent ?? '';
    for (const m of text.matchAll(/(?:tel\.?|phone|telefon|t[ée]l\.?)\s*(?:[:.]\s*)?(\+?[\d ()\-./]{7,24}\d)/giu)) {
      for (const k of phoneComparisonDigits(m[1]!)) phoneDigits.add(k);
    }
  }
  return { domains, phoneDigits };
}

function isExcludedSecretariatEmail(email: string, secretariat?: SecretariatContactExclusions): boolean {
  if (!secretariat) return false;
  const domain = normalizeDomain(email.split('@')[1]);
  if (!domain) return true;
  for (const blocked of secretariat.domains) {
    if (domain === blocked || domain.endsWith('.' + blocked)) return true;
  }
  return false;
}

function isExcludedSecretariatPhone(phone: string, secretariat?: SecretariatContactExclusions): boolean {
  if (!secretariat || secretariat.phoneDigits.size === 0) return false;
  return phoneComparisonDigits(phone).some((k) => secretariat.phoneDigits.has(k));
}

function cleanCandidateEmail(raw: string, secretariat?: SecretariatContactExclusions): string | undefined {
  let text = decodeHtmlEntities(raw.replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, ''))
    .normalize('NFKC')
    .replace(/^["'\s<]+|["'\s>,.;:)]+$/gu, '')
    .replace(/^(?:mailto\s*:\s*){1,4}/iu, '')
    .split('?')[0]!
    .trim();
  if (!text || text.includes('[email') || text.includes('email-protection') || /%25/iu.test(text)) {
    return undefined;
  }
  try {
    if (/%[0-9a-f]{2}/iu.test(text)) text = decodeURIComponent(text);
  } catch {
    return undefined;
  }
  if (ASSET_OR_BAD_EMAIL_RE.test(text)) return undefined;
  // Require a complete 2..24 letter TLD across the full string so truncated 1-letter TLDs are rejected.
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}$/u.test(text)) {
    return undefined;
  }
  const canonical = canonicalizeSuppressionValue('email', text);
  if (!canonical) return undefined;
  const tld = canonical.split('.').pop() ?? '';
  if (!/^[a-z]{2,24}$/u.test(tld)) return undefined;
  if (isExcludedSecretariatEmail(canonical, secretariat)) return undefined;
  return canonical;
}

function extractEmailsFromText(text: string, secretariat?: SecretariatContactExclusions): string[] {
  const prepared = decodeHtmlEntities(text.replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, ''));
  const hasAt = prepared.includes('@');
  const mayHaveObfuscated =
    prepared.includes('[') || prepared.includes('(') || prepared.includes('{') || prepared.includes('&') || /\b(?:dot|punkt)\b/iu.test(prepared);
  if (!hasAt && !mayHaveObfuscated) return [];

  const out: string[] = [];
  const seen = new Set<string>();
  const add = (email: string | undefined) => {
    if (email && !seen.has(email)) {
      seen.add(email);
      out.push(email);
    }
  };

  if (hasAt) {
    if (!/\s/u.test(prepared)) {
      const direct = cleanCandidateEmail(prepared, secretariat);
      if (direct) add(direct);
    }
    const cleanedSource = prepared.normalize('NFKC').replace(/\[email\s*protected\]/giu, ' ');
    STRICT_EMAIL_RE.lastIndex = 0;
    for (const m of cleanedSource.matchAll(STRICT_EMAIL_RE)) {
      add(cleanCandidateEmail(m[1]!, secretariat));
    }
  }
  if (mayHaveObfuscated) {
    for (const email of decodeObfuscatedEmailsFromText(prepared, secretariat)) add(email);
  }
  return out;
}

interface ParsedPhoneItem {
  value: string;
  phoneExt?: string;
  isHotline: boolean;
  isMultiLine: boolean;
  countryHint?: string;
}

function isHotlineNumber(normalizedPhone: string, allowNorthAmericaTollFree = false): boolean {
  const compact = normalizedPhone.replace(/[\s()/-]+/gu, '');
  const withoutPlus = compact.replace(/^(?:\+\d{1,3}|00\d{1,3})/u, '0');
  if (/^(?:0?444\d{4}|444\d{4})$/u.test(withoutPlus) || /^(?:\+90|0090)?0?444\d{4}$/u.test(compact)) return true;
  if (/^0850\d{6,8}$/u.test(withoutPlus) || /^(?:\+90|0090)0?850\d{6,8}$/u.test(compact)) return true;
  if (/^0800\d{5,9}$/u.test(withoutPlus) || /^(?:\+\d{1,3}|00\d{1,3})0?800\d{5,9}$/u.test(compact)) return true;
  if (/^(?:1800|1300)\d{6}$/u.test(compact) || /^13\d{4}$/u.test(compact)) return true;
  // North American toll-free numbers (800/833/844/855/866/877/888) belong to company channels (Rule 7),
  // guarded by +1/1- prefix, NA punctuation "(8XX) NNN-NNNN" / "8XX-NNN-NNNN", or explicit US/CA context
  // so Indian mobiles (8001234567) and Mexican regional numbers (844 123 4567) are not misclassified.
  if (/^(?:\+?1)8(?:00|33|44|55|66|77|88)\d{7}$/u.test(compact)) return true;
  if (/^8(?:00|33|44|55|66|77|88)\d{7}$/u.test(compact)) {
    const trimmed = normalizedPhone.trim();
    const hasNaFormat =
      /^\(8(?:00|33|44|55|66|77|88)\)\s*\d{3}[\s-]\d{4}$/u.test(trimmed) ||
      /^8(?:00|33|44|55|66|77|88)-\d{3}-\d{4}$/u.test(trimmed);
    if (hasNaFormat || allowNorthAmericaTollFree) return true;
  }
  return false;
}

function detectDialCodeCountry(normalizedPhone: string): string | undefined {
  const m = /^(?:\+|00)\s*([1-9]\d{0,2})/u.exec(normalizedPhone.replace(/[\s()-]+/gu, ''));
  if (!m) return undefined;
  const digits = m[1]!;
  for (const [code, iso] of DIAL_CODE_COUNTRY) {
    if (digits.startsWith(code)) return iso;
  }
  return undefined;
}

function parseSinglePhoneCandidate(
  raw: string,
  allowSixDigitHotline: boolean,
  secretariat?: SecretariatContactExclusions,
  allowNorthAmericaTollFree = false,
): ParsedPhoneItem | undefined {
  let text = raw
    .normalize('NFKC')
    .replace(/^["'\s]+|["'\s.,;:]+$/gu, '')
    .replace(/^(?:tel|callto)\s*:\s*/iu, '');
  try {
    if (/%[0-9a-f]{2}/iu.test(text)) text = decodeURIComponent(text);
  } catch {
    // ignore malformed URI sequence
  }
  // Strip leading phone label if present
  text = text.replace(/^(?:phone|tel\.?(?:ephone|efon|efone|efoon|[ée]fono)?|t[ée]l\.?|tlf\.?|tfn\.?|puh\.?|puhelin|gsm|cep|mobil(?:e)?|fone|電話(?:番号)?)(?:\s*[:：.\-–—]\s*|\s*)/iu, '').trim();
  // Cut off if Fax or Email starts on the same line (including glued digit+Label forms such as "1234567Fax:")
  text = text.split(/(?:\b|(?<=\d))(?:fax|telefax|faks|e-?mail|e-?posta|web(?:site)?)\b/iu)[0]!.trim();
  if (text.length > 160) return undefined;

  let isMultiLine = /\b(?:pbx|\d+\s*hat)\b/iu.test(text);
  text = text
    .replace(/\(\s*(?:pbx|\d+\s*hat)\s*\)/giu, '')
    .replace(/\b(?:pbx|\d+\s*hat)\b/giu, '')
    .trim();
  const splitExt = splitPhoneAndExtension(text);
  const extractedExt = splitExt.phoneExt;
  text = splitExt.base
    .replace(/[,;\s]+(?:ext\.?|extension|durchwahl|dw|dahili|interno|ramal|#)(?:\s*[:.-]\s*|\s*)\d{1,6}\s*$/iu, '')
    .trim();

  // Detect consecutive 2-digit switchboard line suffixes (e.g. "... 67 - 68" or "... 67 / 68")
  const rangeMatch = /^(.*?\b(\d{2}))(?:\s*[-/]\s*(\d{2})){1,6}\s*$/u.exec(text);
  if (rangeMatch) {
    const d1 = Number(rangeMatch[2]);
    const d2 = Number(rangeMatch[3]);
    if (d2 === d1 + 1 || (text.includes('/') && rangeMatch[1]!.replace(/\D/gu, '').length >= 10)) {
      isMultiLine = true;
      text = rangeMatch[1]!.trim();
    }
  }

  // Normalize parenthesized international dialing prefixes ("(+34) 954..." -> "+34 954...", "(0049) 211..." -> "+49 211...")
  text = text
    .replace(/^\(\s*\+(\d{1,3})\s*\)/u, '+$1')
    .replace(/^\(\s*00(\d{1,3})\s*\)/u, '+$1');

  // Normalize punctuation to match PHONE_SHAPE (/^\+?[0-9()/ -]{5,32}$/u), preserving balanced leading "(area)"
  text = text
    .replace(/[–—.]/gu, ' ')
    .replace(/(?!^\+)\+/gu, ' ')
    .replace(/[^\d+()/ -]+/gu, ' ')
    .replace(/\s+/gu, ' ')
    .replace(/^[)/ -]+|[/( -]+$/gu, '')
    .trim();
  if (text.startsWith('(') && !text.includes(')')) {
    text = text.replace(/^\(+\s*/u, '').trim();
  }
  if (text.endsWith(')') && !text.includes('(')) {
    text = text.replace(/\s*\)+$/u, '').trim();
  }
  if (!text || text.length < 5 || text.length > 32) return undefined;
  if (!PHONE_SHAPE_RE.test(text)) return undefined;

  const rawDigits = text.replace(/\D/gu, '');
  // Effective E.164 digit count strips leading "00" international access code and redundant "(0)" after country code
  const effectiveDigits = text
    .replace(/^(?:\+|00)\s*\d{1,3}\s*\(0\)/u, (m) => m.replace('(0)', ''))
    .replace(/^00(?=\d{8,})/u, '')
    .replace(/\D/gu, '');

  const isSixDigitAu = allowSixDigitHotline && /^13\d{4}$/u.test(rawDigits);
  if (!isSixDigitAu && (effectiveDigits.length < 7 || effectiveDigits.length > 15)) {
    return undefined;
  }
  if (isExcludedSecretariatPhone(text, secretariat)) return undefined;

  return {
    value: text,
    ...(extractedExt ? { phoneExt: extractedExt } : {}),
    isHotline: isHotlineNumber(text, allowNorthAmericaTollFree),
    isMultiLine,
    countryHint: detectDialCodeCountry(text),
  };
}

function parsePhoneField(
  rawField: string,
  allowSixDigitHotline: boolean,
  secretariat?: SecretariatContactExclusions,
  allowNorthAmericaTollFree = false,
): ParsedPhoneItem[] {
  // Split on ";", "|", "/", or "," ONLY when every side has >= 7 digits (multiple full phone numbers in one field)
  const parts = rawField.split(/\s*[;|,]\s*|\s+\/\s+|(?<=\d{3})\s*\/\s*(?=\+?\d[\d ()-]{6})/u).filter(Boolean);
  if (parts.length > 1 && parts.every((p) => p.replace(/\D/gu, '').length >= 7)) {
    const parsed = parts
      .map((p) => parseSinglePhoneCandidate(p, allowSixDigitHotline, secretariat, allowNorthAmericaTollFree))
      .filter((x): x is ParsedPhoneItem => !!x);
    if (parsed.length > 1) {
      return parsed.map((item) => ({ ...item, isMultiLine: true }));
    }
  }
  const single = parseSinglePhoneCandidate(rawField, allowSixDigitHotline, secretariat, allowNorthAmericaTollFree);
  return single ? [single] : [];
}

function isFaxContext(el: Element, cardRoot: Element): boolean {
  for (let cur: Element | null = el; cur && cur !== cardRoot; cur = cur.parentElement) {
    const cls = (cur.getAttribute('class') ?? '').toLowerCase();
    if (cls.includes('fax')) return true;
    const tag = cur.localName;
    if (tag === 'li' || tag === 'p' || tag === 'div' || tag === 'td' || tag === 'dd') {
      for (let child = cur.firstElementChild; child; child = child.nextElementSibling) {
        if ((child.getAttribute('class') ?? '').toLowerCase().includes('fax')) return true;
      }
      const ownPrefix = (cur.textContent ?? '').replace(/\s+/gu, ' ').trim().slice(0, 24);
      if (FAX_LABEL_RE.test(ownPrefix)) return true;
      if (tag === 'dd' && FAX_LABEL_RE.test((cur.previousElementSibling?.textContent ?? '').trim())) return true;
      break;
    }
  }
  const prev = el.previousSibling?.textContent?.trim() ?? el.previousElementSibling?.textContent?.trim() ?? '';
  return FAX_LABEL_RE.test(prev.slice(-24).trim());
}

function stripHonorifics(raw: string): string {
  let text = raw.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  for (let i = 0; i < 3; i += 1) {
    const next = text.replace(HONORIFIC_PREFIX_RE, '').replace(HONORIFIC_SUFFIX_RE, '').trim();
    if (next === text) break;
    text = next;
  }
  return text.replace(/^[,;:\-–—\s]+|[,;:\-–—\s]+$/gu, '').trim();
}

/** Organizational unit / functional-desk nouns that never belong inside a human person's name. */
const UNMISTAKABLE_ORG_UNIT_WORD_RE =
  /\b(?:department|dept\.?|division|team|desk|headquarters|secretariat|reception|administration|enquiries|inquiries|helpdesk|hotline|committee|council|abteilung|fachbereich|kundenservice|geschäftsstelle|geschaeftsstelle|zentrale|sekretariat|verwaltung|équipe|equipe|departamento|atendimento|ufficio|segreteria|amministrazione|dział|dzial|biuro|departman[ıi]?|birim(?:i)?|müdürlüğü|mudurlugu)\b/iu;

const ORG_UNIT_EXTRA_WORDS = new Set([
  'human', 'resources', 'care', 'relations', 'desk', 'office', 'branch', 'head', 'regional',
  'national', 'international', 'public', 'order', 'help', 'client', 'customer', 'sales',
  'service', 'services', 'support', 'technical', 'general', 'commercial', 'corporate',
  'marketing', 'press', 'media', 'export', 'import', 'contact', 'contacts', 'info',
  'membership', 'member', 'members', 'billing', 'accounts', 'accounting', 'finance', 'legal',
]);

function cleanExplicitPersonName(
  raw: string,
  companyName: string,
  allowSoleProprietorSameName: boolean,
): { fullName: string; inlineTitle?: string } | undefined {
  let working = raw.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!working || working.length > 120) return undefined;

  let inlineTitle: string | undefined;
  const roleTail = INLINE_ROLE_TAIL_RE.exec(working);
  if (roleTail) {
    inlineTitle = roleTail[1]!.trim();
    working = working.slice(0, roleTail.index).trim();
  }

  const stripped = stripHonorifics(working);
  if (!stripped || PURE_HONORIFIC_RE.test(stripped)) return undefined;
  if (CORPORATE_LEGAL_TOKEN_RE.test(stripped) || /[@/:]/u.test(stripped) || /\d/u.test(stripped)) return undefined;
  if (UNMISTAKABLE_ORG_UNIT_WORD_RE.test(stripped)) return undefined;

  const words = stripped.split(/\s+/u).filter(Boolean);
  if (words.length < 2 || words.length > 6) return undefined;
  if (!words.some((w) => /\p{L}{2,}/u.test(w))) return undefined;
  if (
    words.every((w) => {
      const folded = foldRoleToken(w).replace(/[^a-z]/gu, '');
      return !folded || NON_NAME_EMAIL_WORDS.has(folded) || ORG_UNIT_EXTRA_WORDS.has(folded);
    })
  ) {
    return undefined;
  }
  if (personNameParts(stripped) === null) return undefined;
  if (isPlaceholderContact({ fullName: stripped }) || isJunkContactCandidate({ fullName: stripped })) {
    return undefined;
  }
  if (!allowSoleProprietorSameName) {
    const a = normalizeCompanyName(stripped);
    const b = normalizeCompanyName(companyName);
    if (a && b && a === b) return undefined;
  }
  return { fullName: stripped, ...(inlineTitle ? { inlineTitle } : {}) };
}

function cleanPersonTitle(raw: string | undefined, fullName: string, companyName: string): string | undefined {
  if (!raw) return undefined;
  const trimmed = raw.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!trimmed || PURE_HONORIFIC_RE.test(trimmed)) return undefined;
  const cleaned = cleanDiscoveredContactTitle(trimmed, fullName)?.trim();
  if (!cleaned || cleaned.length < 2 || cleaned.length > 95) return undefined;
  if (PURE_HONORIFIC_RE.test(cleaned)) return undefined;
  if (CORPORATE_LEGAL_TOKEN_RE.test(cleaned) && !isPlausibleRolePhrase(cleaned, companyName)) return undefined;
  const lower = cleaned.toLowerCase();
  if (lower === fullName.toLowerCase() || lower === companyName.toLowerCase()) return undefined;
  if (stripHonorifics(cleaned).toLowerCase() === fullName.toLowerCase()) return undefined;
  if (isPlaceholderContact({ fullName, title: cleaned })) return undefined;
  return cleaned;
}

function singularizePluralRoleForMultiPerson(role: string | undefined): string | undefined {
  if (!role) return undefined;
  return role
    .replace(/\b(Vice-?Pr[ée]sident|Pr[ée]sident|President|Director|Directeur|Manager|Founder|Co-?Founder|Owner|Partner|Officer|Member|Secr[ée]taire|Tr[ée]sorier|Treasurer|Leader|Delegate|D[ée]l[ée]gu[ée]|Representative)s\b/giu, '$1')
    .replace(/\b(Secretar)ies\b/giu, '$1y');
}

function extractInlineParenthesizedRole(rawPart: string): { namePart: string; rolePart?: string } {
  const trimmed = rawPart.trim();
  const paren = /^([^()]{3,70}?)\s*\(([^()]{2,50})\)\s*$/u.exec(trimmed);
  if (paren) return { namePart: paren[1]!.trim(), rolePart: paren[2]!.trim() };
  // Leader-dot contact rows (e.g. "Jane Smith………………jsmith@example.com – Vice President")
  const leader = /^([^…\n]{3,60}?)(?:…{2,}|\.{4,})\s*(?:[^\s–—-]+@[^\s–—-]+\s*)?(?:[-–—]\s*(.+))?$/u.exec(trimmed);
  if (leader) return { namePart: leader[1]!.trim(), rolePart: leader[2]?.trim() };
  return { namePart: trimmed };
}

function splitMultiPersonSlot(
  rawName: string,
  rawRole: string | undefined,
  companyName: string,
  allowSoleProprietorSameName: boolean,
  validator: (
    part: string,
    coName: string,
    allowSame: boolean,
  ) => { fullName: string; inlineTitle?: string } | undefined = cleanExplicitPersonName,
): Array<{ fullName: string; title?: string }> {
  const delimRe = /(?:[^\S\n]*[/|;\n]\s*|\s+(?:&|und|and|ve|et|en|y|e)\s+)/iu;
  if (delimRe.test(rawName)) {
    const nameParts = rawName.split(delimRe).map((s) => s.trim()).filter(Boolean);
    if (nameParts.length >= 2) {
      const unpacked = nameParts.map(extractInlineParenthesizedRole);
      const parsedNames = unpacked.map((u) => validator(u.namePart, companyName, allowSoleProprietorSameName));
      if (parsedNames.every((p): p is NonNullable<typeof p> => !!p)) {
        const roleParts = rawRole ? rawRole.split(delimRe).map((s) => s.trim()).filter(Boolean) : [];
        return parsedNames.map((person, idx) => {
          const inlineRole = unpacked[idx]!.rolePart;
          const candidateRole =
            inlineRole ??
            (roleParts.length === parsedNames.length
              ? roleParts[idx]
              : roleParts.length === 1 && (!rawRole || !delimRe.test(rawRole))
                ? singularizePluralRoleForMultiPerson(roleParts[0])
                : person.inlineTitle);
          const title = cleanPersonTitle(candidateRole ?? person.inlineTitle, person.fullName, companyName);
          return { fullName: person.fullName, ...(title ? { title } : {}) };
        });
      }
    }
  }
  if (rawName.includes(',') && !HONORIFIC_SUFFIX_RE.test(rawName)) {
    const commaParts = rawName.split(/\s*,\s*/u).map((s) => s.trim()).filter(Boolean);
    if (commaParts.length >= 2 && commaParts.every((p) => p.split(/\s+/u).length >= 2)) {
      // Every comma-separated item must pass strict unlabeled person validation so location/office qualifiers never become people
      const unpacked = commaParts.map(extractInlineParenthesizedRole);
      const parsedComma = unpacked.map((u) => cleanUnlabeledPersonName(u.namePart, companyName, allowSoleProprietorSameName));
      if (parsedComma.every((p): p is NonNullable<typeof p> => !!p && !isPlausibleRolePhrase(p.fullName, companyName))) {
        const singleRole = singularizePluralRoleForMultiPerson(rawRole);
        return parsedComma.map((person, idx) => {
          const inlineRole = unpacked[idx]!.rolePart;
          const title = cleanPersonTitle(inlineRole ?? singleRole ?? person.inlineTitle, person.fullName, companyName);
          return { fullName: person.fullName, ...(title ? { title } : {}) };
        });
      }
      // Handle "<Person Name>, <Location/Office/Branch Qualifier>" in a labeled contact field by keeping only the person
      const firstPerson = parsedComma[0] ?? validator(commaParts[0]!, companyName, allowSoleProprietorSameName);
      const trailingAreQualifiers = commaParts.slice(1).every((part) =>
        /\b(?:office|branch|plant|division|department|dept\.?|unit|hq|headquarters|center|centre|desk|team|store|depot|warehouse|site|works|factory|region|sales|service)\b/iu.test(part),
      );
      if (firstPerson && trailingAreQualifiers) {
        const title = cleanPersonTitle(rawRole ?? firstPerson.inlineTitle, firstPerson.fullName, companyName);
        return [{ fullName: firstPerson.fullName, ...(title ? { title } : {}) }];
      }
    }
  }
  const singleUnpacked = extractInlineParenthesizedRole(rawName);
  const single = validator(singleUnpacked.namePart, companyName, allowSoleProprietorSameName);
  if (!single) return [];
  const title = cleanPersonTitle(singleUnpacked.rolePart ?? rawRole ?? single.inlineTitle, single.fullName, companyName);
  return [{ fullName: single.fullName, ...(title ? { title } : {}) }];
}

function foldRoleToken(raw: string): string {
  return raw
    .normalize('NFKC')
    .replace(/İ/gu, 'i')
    .replace(/I/gu, 'i')
    .replace(/ı/gu, 'i')
    .replace(/ß/gu, 'ss')
    .replace(/ş/gu, 's')
    .replace(/Ş/gu, 's')
    .replace(/ğ/gu, 'g')
    .replace(/Ğ/gu, 'g')
    .replace(/ç/gu, 'c')
    .replace(/Ç/gu, 'c')
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase();
}

function isCompoundRoleToken(token: string): boolean {
  if (token.length < 8) return false;
  for (const suffix of COMPOUND_ROLE_SUFFIXES) {
    if (token.length >= suffix.length + 3 && token.endsWith(suffix)) return true;
  }
  return false;
}

function roleMentionsForeignEntity(roleRaw: string, companyName: string): boolean {
  const trimmed = roleRaw.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!trimmed) return false;
  const companyNorm = normalizeCompanyName(companyName);
  const compTokens = new Set(foldRoleToken(companyName).split(/[^a-z0-9]+/u).filter((t) => t.length >= 3));
  const matchesOwnCompany = (phrase: string): boolean => {
    const phraseNorm = normalizeCompanyName(phrase);
    if (companyNorm && phraseNorm && (phraseNorm === companyNorm || phraseNorm.includes(companyNorm) || companyNorm.includes(phraseNorm))) {
      return true;
    }
    const toks = foldRoleToken(phrase).split(/[^a-z0-9]+/u).filter((t) => t.length >= 3);
    return toks.length > 0 && compTokens.size > 0 && toks.some((t) => compTokens.has(t));
  };

  if (CORPORATE_LEGAL_TOKEN_RE.test(trimmed)) {
    const afterComma = trimmed.includes(',') ? trimmed.slice(trimmed.lastIndexOf(',') + 1).trim() : trimmed;
    if (!matchesOwnCompany(afterComma) && !matchesOwnCompany(trimmed)) return true;
  }

  const atOrg = /\b(?:at|bei|chez|for)\s+([\p{Lu}][\p{L}\p{N}&.'’-]{1,32}(?:\s+[\p{Lu}][\p{L}\p{N}&.'’-]{1,32}){0,4})$/u.exec(trimmed);
  if (atOrg && !matchesOwnCompany(atOrg[1]!)) {
    return true;
  }

  const commaIdx = trimmed.indexOf(',');
  if (commaIdx > 2 && commaIdx < trimmed.length - 3) {
    const tail = trimmed.slice(commaIdx + 1).trim();
    const tailWords = tail.split(/\s+/u).filter(Boolean);
    if (
      tailWords.length >= 2 &&
      tailWords.length <= 6 &&
      tailWords.every((w) => /^[\p{Lu}]/u.test(w) || /^(?:&|of|and|the|de|du|des|la|le|und|et)$/iu.test(w)) &&
      !isPlausibleRolePhrase(tail, companyName) &&
      !matchesOwnCompany(tail)
    ) {
      return true;
    }
  }
  return false;
}

/** True when a compact phrase carries genuine person-role evidence (multilingual) without prose/address/service-provider noise. */
function isPlausibleRolePhrase(raw: string | undefined, companyName: string): boolean {
  if (!raw) return false;
  const trimmed = raw
    .normalize('NFKC')
    .replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '')
    .replace(/\u00A0/gu, ' ')
    .replace(/\s+/gu, ' ')
    .replace(/^[,;:\-–—|\s]+|[,;:\-–—|\s]+$/gu, '')
    .trim();
  if (trimmed.length < 2 || trimmed.length > 95) return false;
  if (PURE_HONORIFIC_RE.test(trimmed)) return false;
  if (NON_ROLE_OFFICE_OR_TIER_RE.test(trimmed)) return false;
  if (SERVICE_PROVIDER_ROLE_RE.test(trimmed)) return false;
  if (ROLE_PROSE_OR_ADDRESS_RE.test(trimmed)) return false;
  if (trimmed.toLowerCase() === companyName.trim().toLowerCase()) return false;

  const words = trimmed.split(/\s+/u).filter(Boolean);
  const maxWords = /\b(?:and|&|und|et|e|y)\b/iu.test(trimmed) ? 12 : 8;
  if (words.length === 0 || words.length > maxWords) return false;
  if (/[.!?]$/u.test(trimmed) && words.length > 4 && !/\b(?:ltd|inc|corp|gmbh|ag|kg|llp|llc|plc|s\.a|b\.v)\.?$/iu.test(trimmed)) {
    return false;
  }

  if (MULTIWORD_ROLE_PHRASE_RE.test(trimmed)) return true;

  const foldedTokens = foldRoleToken(trimmed)
    .split(/[^a-z0-9-]+/u)
    .filter(Boolean);
  if (foldedTokens.length === 0) return false;

  for (const tok of foldedTokens) {
    if (PERSON_ROLE_HEAD_WORDS.has(tok) || isCompoundRoleToken(tok)) return true;
    if (tok.includes('-')) {
      const subParts = tok.split('-').filter(Boolean);
      if (subParts.some((sub) => PERSON_ROLE_HEAD_WORDS.has(sub) || isCompoundRoleToken(sub))) return true;
    }
  }
  return false;
}

function isStrongRoleTableHeader(header: string): boolean {
  const clean = header.replace(/[:\-–—\s]+$/u, '').trim();
  if (!clean || clean.length > 40) return false;
  if (PERSON_LABEL_RE.test(clean) || ROLE_LABEL_RE.test(clean) || EMAIL_LABEL_RE.test(clean) || PHONE_LABEL_RE.test(clean) || FAX_LABEL_RE.test(clean)) {
    return false;
  }
  if (NON_PERSON_TABLE_HEADER_RE.test(clean)) {
    return false;
  }
  return isPlausibleRolePhrase(clean, '');
}

const PROPER_NAME_SUBPART_RE = /^(?:\p{Lu}(?:[\p{Ll}\p{M}]+|['’]\p{Lu}[\p{Ll}\p{M}]+|c\p{Lu}[\p{Ll}\p{M}]+|ac\p{Lu}[\p{Ll}\p{M}]+)|\p{Lu}\.)$/u;
const ALL_CAPS_NAME_SUBPART_RE = /^\p{Lu}{2,24}$/u;

function isValidUnlabeledNameWord(word: string, index: number, totalWords: number): 'proper' | 'allcaps' | 'particle' | false {
  const clean = word.replace(/^['’]+|['’]+$/gu, '');
  if (!clean) return false;
  const lower = foldRoleToken(clean).replace(/[^a-z]/gu, '');
  if (!lower) return false;

  if (index > 0 && index < totalWords - 1 && SURNAME_PARTICLES.has(lower)) {
    if (clean === clean.toLowerCase() || clean === clean.toUpperCase() || /^\p{Lu}\p{Ll}+$/u.test(clean)) {
      return 'particle';
    }
  }

  const subParts = clean.split('-');
  if (subParts.some((p) => !p)) return false;

  if (subParts.every((p) => PROPER_NAME_SUBPART_RE.test(p))) {
    return 'proper';
  }
  if (subParts.every((p) => ALL_CAPS_NAME_SUBPART_RE.test(p))) {
    if (SHORT_NON_NAME_ACRONYMS.has(lower)) return false;
    if (clean.length <= 3 && !/[aeiouyäöüàáâãåèéêëìíîïòóôõøùúûýİi]/iu.test(clean)) return false;
    return 'allcaps';
  }
  return false;
}

/**
 * Strict person-name validator for unlabeled DOM contexts:
 * enforces proper capitalization / surname particles, rejects corporate/industry/product/role/place terms
 * and own company name, and optionally requires a common given name for role-less bare lines.
 */
function cleanUnlabeledPersonName(
  raw: string,
  companyName: string,
  allowSoleProprietorSameName: boolean,
  options?: { requireGivenName?: boolean; requireNoCompanyOverlap?: boolean },
): { fullName: string; inlineTitle?: string } | undefined {
  const working = raw
    .normalize('NFKC')
    .replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '')
    .replace(/\u00A0/gu, ' ')
    .replace(/\s+/gu, ' ')
    .replace(/^[,;:\-–—•·\s]+|[,;:\-–—•·\s]+$/gu, '')
    .trim();
  if (!working || working.length < 4 || working.length > 80) return undefined;
  if (/[\d@/\\:;()[\]<>"“”„«»?!*®™©+=%$€£&|]/u.test(working)) return undefined;
  if (CORPORATE_LEGAL_TOKEN_RE.test(working)) return undefined;

  const stripped = stripHonorifics(working);
  if (!stripped || PURE_HONORIFIC_RE.test(stripped)) return undefined;
  if (CORPORATE_LEGAL_TOKEN_RE.test(stripped)) return undefined;

  const words = stripped.split(/\s+/u).filter(Boolean);
  if (words.length < 2 || words.length > 5) return undefined;
  if (options?.requireGivenName && words.length > 3) return undefined;

  let properCount = 0;
  let allCapsCount = 0;
  let nonInitialCount = 0;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    const shape = isValidUnlabeledNameWord(w, i, words.length);
    if (!shape) return undefined;
    if (shape === 'proper') properCount += 1;
    else if (shape === 'allcaps') allCapsCount += 1;
    if (w.replace(/\./gu, '').length >= 2) nonInitialCount += 1;

    if (shape !== 'particle') {
      const folded = foldRoleToken(w).replace(/[^a-z-]/gu, '');
      if (!folded) return undefined;
      if (UNLABELED_PERSON_NON_NAME_WORDS.has(folded)) return undefined;
      if (folded.includes('-')) {
        const subs = folded.split('-').filter(Boolean);
        if (subs.some((sub) => UNLABELED_PERSON_NON_NAME_WORDS.has(sub))) return undefined;
      }
      if (isCompoundRoleToken(folded)) return undefined;
    }
  }
  if (nonInitialCount < 2) return undefined;
  // Disallow all-caps multi-word banners unless a proper-cased given name is present OR short 2-word uppercase name
  if (properCount === 0 && (allCapsCount > 2 || words.some((w) => w.length <= 3))) return undefined;

  if (personNameParts(stripped) === null) return undefined;
  if (isPlaceholderContact({ fullName: stripped }) || isJunkContactCandidate({ fullName: stripped })) {
    return undefined;
  }

  if (!allowSoleProprietorSameName) {
    const a = normalizeCompanyName(stripped);
    const b = normalizeCompanyName(companyName);
    if (a && b && a === b) return undefined;
    const compTokens = new Set(foldRoleToken(companyName).split(/[^a-z0-9]+/u).filter((t) => t.length >= 3));
    const nameTokens = foldRoleToken(stripped).split(/[^a-z0-9]+/u).filter((t) => t.length >= 2);
    if (nameTokens.length > 0 && nameTokens.every((t) => compTokens.has(t))) return undefined;
    if (options?.requireNoCompanyOverlap && nameTokens.some((t) => t.length >= 3 && compTokens.has(t))) {
      return undefined;
    }
  }

  if (options?.requireGivenName) {
    const firstFolded = foldRoleToken(words[0]!).split('-')[0]!.replace(/[^a-z]/gu, '');
    if (!COMMON_GIVEN_NAMES.has(firstFolded)) return undefined;
  }

  return { fullName: stripped };
}

/** True when a card heading strongly resembles an individual person's name rather than a company or org name. */
export function looksLikePersonCardName(raw: string): boolean {
  return Boolean(cleanUnlabeledPersonName(raw, '', false, { requireGivenName: true }));
}

/** Rule 4: Infer "First Last" from clear Latin two-segment `first.last@` emails only. */
export function inferNameFromPersonalEmail(email: string): string | undefined {
  const m = /^([a-z]{2,20})\.([a-z]{2,24})@([a-z0-9-]+(?:\.[a-z0-9-]+)*\.[a-z]{2,24})$/iu.exec(email.trim());
  if (!m) return undefined;
  if (isBusinessRoleMailbox(email) || isRecruitmentMailbox(email)) return undefined;
  const a = m[1]!.toLowerCase();
  const b = m[2]!.toLowerCase();
  const dom = m[3]!.toLowerCase();
  if (TWO_LETTER_CODES.has(a) || TWO_LETTER_CODES.has(b)) return undefined;
  if (NON_NAME_EMAIL_WORDS.has(a) || NON_NAME_EMAIL_WORDS.has(b)) return undefined;
  if (!/[aeiouy]/u.test(a) || !/[aeiouy]/u.test(b)) return undefined;
  const impossibleOnset = /^(?:zg|xz|qx|vq|zj|wq|bx|cj|cv|cx|dx|fq|fx|gq|gx|hx|jb|jc|jd|jf|jg|jh|jk|jl|jm|jn|jp|jq|jr|js|jt|jv|jw|jx|jz)/u;
  if (impossibleOnset.test(a) || impossibleOnset.test(b)) return undefined;
  if (!FREE_MAIL_DOMAINS.has(dom)) {
    const domRoot = dom.split('.')[0] ?? '';
    if (domRoot.length >= 4 && a === domRoot) return undefined;
  }
  const cap = (s: string) => s.charAt(0).toUpperCase() + s.slice(1).toLowerCase();
  return `${cap(a)} ${cap(b)}`;
}

function tokenIsPartOfCompanyName(token: string, companyForms: readonly string[]): boolean {
  for (const form of companyForms) {
    const words = form.split(/\s+/u).filter(Boolean);
    if (words.includes(token)) return true;
    if (token.length >= 4 && words.some((w) => w.includes(token))) return true;
  }
  return false;
}

const V5_HONORIFIC_AND_SUFFIX_TOKENS = new Set([
  'mr', 'mrs', 'ms', 'miss', 'dr', 'prof', 'jr', 'sr', 'ii', 'iii', 'iv',
  'phd', 'mba', 'dipl', 'ing',
]);

function foldV5Ascii(raw: string): string {
  return raw
    .replace(/İ/gu, 'i')
    .replace(/ı/gu, 'i')
    .replace(/ß/gu, 'ss')
    .replace(/ẞ/gu, 'ss')
    .replace(/ø/gu, 'o')
    .replace(/Ø/gu, 'o')
    .replace(/æ/gu, 'ae')
    .replace(/Æ/gu, 'ae')
    .replace(/å/gu, 'a')
    .replace(/Å/gu, 'a')
    .replace(/ł/gu, 'l')
    .replace(/Ł/gu, 'l')
    .replace(/ğ/gu, 'g')
    .replace(/Ğ/gu, 'g')
    .replace(/ş/gu, 's')
    .replace(/Ş/gu, 's')
    .replace(/ç/gu, 'c')
    .replace(/Ç/gu, 'c')
    .replace(/[đðĐÐ]/gu, 'd')
    .replace(/œ/gu, 'oe')
    .replace(/Œ/gu, 'oe')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/gu, '');
}

function companyWordsForV5(companyName: string): Set<string> {
  const words = new Set<string>();
  const folded = foldV5Ascii(companyName.replace(/–/gu, '-').replace(/’/gu, "'"));
  for (const w of folded.split(/[^a-z0-9]+/u)) {
    if (w) words.add(w);
  }
  if (folded.includes("'")) {
    for (const w of folded.replace(/'/gu, '').split(/[^a-z0-9]+/u)) {
      if (w) words.add(w);
    }
  }
  return words;
}

function parseV5NameTokens(fullName: string): Array<{ raw: string; folded: string }> {
  const cleaned = fullName
    .replace(/\([^)]*\)/gu, ' ')
    .replace(/–/gu, '-')
    .replace(/’/gu, "'")
    .trim();
  const tokens: Array<{ raw: string; folded: string }> = [];
  for (const rawPart of cleaned.split(/[\s,]+/u)) {
    const part = rawPart.replace(/^[.'"]+|[.'"]+$/gu, '');
    if (!part) continue;
    const subParts = part.split('-').map((x) => foldV5Ascii(x.replace(/^\.+|\.+$/gu, ''))).filter(Boolean);
    if (subParts.length > 0 && subParts.every((x) => V5_HONORIFIC_AND_SUFFIX_TOKENS.has(x))) {
      continue;
    }
    const folded = foldV5Ascii(part).replace(/[^a-z]/gu, '');
    if (!folded) continue;
    tokens.push({ raw: part, folded });
  }
  return tokens;
}

/**
 * v5 email attribution rule (applies to any card when EXACTLY ONE named contact matches,
 * after the v3 whole-word rule takes priority):
 * - Reject role/recruitment mailboxes and any local-part containing digits or non-letter/separator characters.
 * - Fold lowercase + diacritics (ı→i, ß→ss, ø→o, æ→ae, å→a, ł→l, ğ→g, ş→s, ç→c, then NFD) + drop '.', '_', '-'.
 * - Extract given name G (first word), middle initial(s) M, and surname S (default last word;
 *   compound surnames accept: all surname words joined, first surname word, or last word).
 * - Accept exact equality to: G[0]+S, S+G[0], G[0]+M+S, G+S, S+G, G+S[0].
 * - Constraints: S >= 3 letters and not a word in companyName; for forms using full G
 *   (G+S, S+G, G+S[0]), G >= 3 letters and not a word in companyName.
 */
export function emailMatchesPersonV5(email: string, fullName: string, companyName: string): boolean {
  if (isBusinessRoleMailbox(email) || isRecruitmentMailbox(email)) return false;
  const atIdx = email.indexOf('@');
  if (atIdx <= 0) return false;
  const localRaw = email.slice(0, atIdx);
  if (/\d/u.test(localRaw)) return false;
  const localFolded = foldV5Ascii(localRaw);
  if (!localFolded || !/^[a-z._-]+$/u.test(localFolded)) return false;
  const lpNorm = localFolded.replace(/[._-]+/gu, '');
  if (!lpNorm) return false;

  const tokens = parseV5NameTokens(fullName);
  if (tokens.length < 2) return false;

  const companyWords = companyWordsForV5(companyName);
  const givenFull = tokens[0]!.folded;
  const firstInit = givenFull[0]!;
  const fullGivenValid = givenFull.length >= 3 && !companyWords.has(givenFull);

  for (let splitIdx = 1; splitIdx < tokens.length; splitIdx += 1) {
    const givenTokens = tokens.slice(0, splitIdx);
    const surTokens = tokens.slice(splitIdx);
    // A single-letter middle initial (e.g. "A." in "John A. Smith") never starts a compound surname.
    if (surTokens.length > 1 && surTokens[0]!.folded.length === 1) continue;

    const surnameSet = new Set<string>([surTokens.map((t) => t.folded).join('')]);
    if (surTokens.length > 1) {
      surnameSet.add(surTokens[0]!.folded);
      surnameSet.add(surTokens[surTokens.length - 1]!.folded);
    }
    const lastSurRaw = surTokens[surTokens.length - 1]!.raw;
    if (lastSurRaw.includes('-')) {
      const hyParts = lastSurRaw
        .split('-')
        .map((p) => foldV5Ascii(p).replace(/[^a-z]/gu, ''))
        .filter(Boolean);
      if (hyParts.length >= 2) {
        surnameSet.add(hyParts[0]!);
        surnameSet.add(hyParts[hyParts.length - 1]!);
      }
    }
    const midInits = givenTokens.slice(1).map((t) => t.folded[0]!).join('');
    for (const sur of surnameSet) {
      if (sur.length < 3 || companyWords.has(sur)) continue;
      if (lpNorm === firstInit + sur || lpNorm === sur + firstInit) return true;
      if (midInits && lpNorm === firstInit + midInits + sur) return true;
      if (fullGivenValid) {
        if (lpNorm === givenFull + sur || lpNorm === sur + givenFull || lpNorm === givenFull + sur[0]!) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * Rule 4 (v3 whole-word): An email belongs to an explicit person ONLY when its local-part segments
 * match that person's whole given/surname words (with optional compositions when allowCompositions=true)
 * with at least one >= 3-letter word not in the company name, and never by arbitrary substring.
 */
function emailMatchesPerson(
  email: string,
  fullName: string,
  companyForms: readonly string[],
  allowCompositions = false,
): boolean {
  if (isBusinessRoleMailbox(email) || isRecruitmentMailbox(email)) return false;
  const localRaw = email.toLowerCase().split('@')[0]!.split('+')[0]!;
  const rawSegments = localRaw
    .split(/[._-]+/u)
    .map((s) => s.replace(/\d+$/u, '').trim())
    .filter((s) => /[a-z\p{L}]/iu.test(s));
  if (rawSegments.length === 0) return false;

  const rawParts = stripHonorifics(fullName).split(/[\s-]+/u).filter(Boolean);
  if (rawParts.length === 0) return false;

  const partWords: string[][] = [];
  const partInitials: string[][] = [];
  const partQualifies: boolean[] = [];

  for (const rawPart of rawParts) {
    const rawLetters = rawPart.normalize('NFKC').replace(/[^\p{L}]/gu, '');
    const forms = new Set<string>();
    const inits = new Set<string>();
    for (const folded of foldAsciiForms(rawPart)) {
      const letters = folded.replace(/[^a-z]/gu, '');
      if (!letters) continue;
      forms.add(letters);
      inits.add(letters[0]!);
      if (/(?:ae|oe|ue)/u.test(letters)) {
        const collapsed = letters.replace(/ae/gu, 'a').replace(/oe/gu, 'o').replace(/ue/gu, 'u');
        if (collapsed) {
          forms.add(collapsed);
          inits.add(collapsed[0]!);
        }
      }
    }
    if (forms.size === 0) continue;
    const qualifies =
      rawLetters.length >= 3 &&
      [...forms].some((w) => w.length >= 3 && !tokenIsPartOfCompanyName(w, companyForms));
    partWords.push([...forms]);
    partInitials.push([...inits]);
    partQualifies.push(qualifies);
  }

  if (!partQualifies.some(Boolean)) return false;

  const validQualifyingSegments = new Set<string>();
  const allowedCompanionSegments = new Set<string>();

  const n = partWords.length;
  for (let i = 0; i < n; i += 1) {
    for (const init of partInitials[i]!) allowedCompanionSegments.add(init);
    for (const w of partWords[i]!) {
      allowedCompanionSegments.add(w);
      if (partQualifies[i] && w.length >= 3 && !tokenIsPartOfCompanyName(w, companyForms)) {
        validQualifyingSegments.add(w);
      }
    }
  }

  // Structured initial + word, word + initial, and multi-word compositions (only when allowCompositions=true)
  if (allowCompositions) {
    for (let i = 0; i < n; i += 1) {
      for (let j = 0; j < n; j += 1) {
        if (i === j) continue;
        if (partQualifies[j]) {
          for (const init of partInitials[i]!) {
            for (const w of partWords[j]!) {
              if (w.length >= 3 && !tokenIsPartOfCompanyName(w, companyForms)) {
                validQualifyingSegments.add(init + w);
                validQualifyingSegments.add(w + init);
              }
            }
          }
        }
        if (partQualifies[i] || partQualifies[j]) {
          for (const w1 of partWords[i]!) {
            for (const w2 of partWords[j]!) {
              validQualifyingSegments.add(w1 + w2);
            }
          }
        }
        for (const i1 of partInitials[i]!) {
          for (const i2 of partInitials[j]!) {
            allowedCompanionSegments.add(i1 + i2);
          }
        }
      }
    }

    // 3-part ordered compositions (i0+i1+w2 and w0+w1+w2)
    if (n >= 3) {
      for (let k = 2; k < n; k += 1) {
        if (partQualifies[k]) {
          for (const i0 of partInitials[0]!) {
            for (const i1 of partInitials[1]!) {
              for (const w2 of partWords[k]!) {
                if (w2.length >= 3 && !tokenIsPartOfCompanyName(w2, companyForms)) {
                  validQualifyingSegments.add(i0 + i1 + w2);
                }
              }
            }
          }
        }
      }
      if (partQualifies[0] || partQualifies[1] || partQualifies[2]) {
        for (const w0 of partWords[0]!) {
          for (const w1 of partWords[1]!) {
            for (const w2 of partWords[2]!) {
              validQualifyingSegments.add(w0 + w1 + w2);
            }
          }
        }
      }
    }
  }

  let matchedQualifying = false;
  for (const rawSeg of rawSegments) {
    const segForms = new Set<string>();
    for (const f of foldAsciiForms(rawSeg)) {
      const letters = f.replace(/[^a-z]/gu, '');
      if (!letters) continue;
      segForms.add(letters);
      if (/(?:ae|oe|ue)/u.test(letters)) {
        segForms.add(letters.replace(/ae/gu, 'a').replace(/oe/gu, 'o').replace(/ue/gu, 'u'));
      }
    }
    if (segForms.size === 0) continue;
    const isQualifyingHit = [...segForms].some((sf) => validQualifyingSegments.has(sf));
    if (isQualifyingHit) {
      matchedQualifying = true;
      continue;
    }
    const minLen = Math.min(...[...segForms].map((sf) => sf.length));
    if (minLen >= 2) {
      const isCompanion = [...segForms].some((sf) => allowedCompanionSegments.has(sf) || NON_NAME_EMAIL_WORDS.has(sf));
      if (!isCompanion) return false;
    } else {
      const isInit = allowCompositions && [...segForms].some((sf) => allowedCompanionSegments.has(sf));
      if (!isInit) return false;
    }
  }
  return matchedQualifying;
}

function readElementWithBreaks(el: Element, owned?: (el: Element) => boolean): string {
  const parts: string[] = [];
  const walk = (n: Node) => {
    if (n.nodeType === 3) {
      parts.push(n.textContent ?? '');
      return;
    }
    if (n.nodeType !== 1) return;
    const elem = n as Element;
    const tag = elem.localName;
    if (CONTACT_SKIP_TAGS.has(tag)) return;
    if (elem !== el && owned && !owned(elem)) return;
    if (tag === 'br') {
      parts.push('\n');
      return;
    }
    const isBlock = CONTACT_BLOCK_TAGS.has(tag);
    if (isBlock && parts.length > 0) parts.push('\n');
    for (let c = elem.firstChild; c; c = c.nextSibling) walk(c);
    if (isBlock) parts.push('\n');
  };
  walk(el);
  return parts
    .join('')
    .split('\n')
    .map((line) => line.replace(/\s+/gu, ' ').trim())
    .filter(Boolean)
    .join('\n');
}

function readLabelValueText(labelEl: Element, cardRoot: Element, owned?: (el: Element) => boolean): string | undefined {
  if (labelEl.localName === 'dt') {
    const dd = labelEl.nextElementSibling;
    return dd?.localName === 'dd' && (!owned || owned(dd)) ? readElementWithBreaks(dd, owned) : undefined;
  }
  if (labelEl.localName === 'th') {
    const td = labelEl.nextElementSibling;
    return td?.localName === 'td' && (!owned || owned(td)) ? readElementWithBreaks(td, owned) : undefined;
  }
  const parent = labelEl.parentElement;
  if (!parent || (owned && parent !== cardRoot && !owned(parent))) return undefined;
  if (parent === cardRoot) {
    const nextSib = labelEl.nextElementSibling;
    return nextSib && cardRoot.contains(nextSib) && (!owned || owned(nextSib))
      ? readElementWithBreaks(nextSib, owned)
      : undefined;
  }
  const parts: string[] = [];
  const walk = (n: Node) => {
    if (n === labelEl) return;
    if (n.nodeType === 3) {
      parts.push(n.textContent ?? '');
      return;
    }
    if (n.nodeType === 1) {
      const elem = n as Element;
      if (owned && !owned(elem)) return;
      if (elem.localName === 'br') {
        parts.push('\n');
        return;
      }
      for (const c of elem.childNodes) walk(c);
    }
  };
  walk(parent);
  const inline = parts
    .join(' ')
    .split('\n')
    .map((l) => l.replace(/\s+/gu, ' ').trim())
    .filter(Boolean)
    .join('\n')
    .replace(/^[:\-–—\s]+/u, '');
  if (inline) return inline;
  const sib = parent.nextElementSibling;
  return sib && cardRoot.contains(sib) && (!owned || owned(sib)) ? readElementWithBreaks(sib, owned) : undefined;
}

const CONTACT_SKIP_TAGS = new Set(['script', 'style', 'noscript', 'template', 'svg']);
const CONTACT_BLOCK_TAGS = new Set(['p', 'div', 'li', 'tr', 'dt', 'dd', 'td', 'th', 'section', 'pre', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6']);
const CONTACT_LABEL_TAGS = new Set(['dt', 'th', 'strong', 'b', 'label', 'span']);
const PHONE_ICON_CLASS_RE = /(?:icon-call|icon-phone|icon-tel|fa[srbl]?-phone|phone-alt|phone-icon|bi-telephone)/iu;
const PERSON_BLOCK_CLASS_RE = /(?:^|\s)(?:person|contact-person|member-contact|representative)(?=$|\s)/u;
const PERSON_NAME_CLASS_RE = /(?:^|\s)(?:fullname|person-name|contact-name)(?=$|\s)/u;
const PERSON_ROLE_CLASS_RE = /(?:^|\s)(?:role|position|job-title|contact-role|contact-title)(?=$|\s)/u;
const PHONE_BOX_CLASS_RE = /(?:^|\s)(?:phone|tel|telephone)(?=$|\s)/u;
const MAIL_BOX_CLASS_RE = /email|(?:^|\s)mail(?=$|\s)/iu;

function isCfEmailElement(el: Element): boolean {
  const cls = el.getAttribute('class');
  return Boolean((cls && cls.includes('__cf_email__')) || el.hasAttribute('data-cfemail'));
}

/**
 * Detect zero-content invisible email anchors left behind by WYSIWYG editors
 * (e.g. `<a href="/cdn-cgi/l/email-protection#..."></a>` or `<a ...><br/></a>`),
 * while preserving icon-only email buttons that carry a class, title, aria-label, or icon element.
 */
function isEmptyGhostEmailAnchor(el: Element): boolean {
  if (el.localName !== 'a') return false;
  if (el.hasAttribute('data-cfemail')) return false;
  const href = (el.getAttribute('href') ?? '').trim();
  if (!/^(?:mailto:|[^#]*\/cdn-cgi\/l\/email-protection#)/iu.test(href)) return false;
  if ((el.textContent ?? '').replace(/[\s\u00A0\u200B-\u200D\uFEFF]+/gu, '') !== '') return false;
  if (el.getAttribute('aria-label')?.trim() || el.getAttribute('title')?.trim() || el.getAttribute('class')?.trim()) {
    return false;
  }
  for (let child = el.firstElementChild; child; child = child.nextElementSibling) {
    if (child.localName !== 'br') return false;
  }
  return true;
}

const NON_MEMBER_CONTACT_BLOCK_CLASS_RE =
  /(?:^|[\s_-])(?:quote|blockquote|testimonial|testimonials|review|reviews|endorsement|customer-quote|client-quote|news|press-release)(?=$|[\s_-])/iu;
const QUOTE_BOUNDARY_SENTINEL = '\u0000QUOTE_BOUNDARY\u0000';
const THIRD_PARTY_INTRO_LINE_RE =
  /^(?:supplier\s+to|brands?|clients?|customers?|partners?|(?:exclusive\s+(?:[\p{L}]+\s+){0,2})?(?:agent|distributor|representative|dealer|reseller|stockist|importer)\s+(?:for|of)|(?:general)?vertretung\s+f[üu]r|vertrieb\s+f[üu]r|repr[ée]sentant(?:\s+exclusif)?\s+(?:de|du|d'|pour)|distributeur(?:\s+exclusif)?\s+(?:de|du|d'|pour)|distributore(?:\s+esclusivo)?\s+(?:di|per))\b/iu;

function isCompactContactElement(el: Element, maxChars: number, maxNodes: number): boolean {
  let chars = 0;
  let nodes = 0;
  const stack: Array<{ node: Node; depth: number }> = [{ node: el, depth: 0 }];
  while (stack.length > 0) {
    const { node, depth } = stack.pop()!;
    if (depth > 20) return false;
    for (let child = node.firstChild; child; child = child.nextSibling) {
      nodes += 1;
      if (nodes > maxNodes) return false;
      if (child.nodeType === 3) {
        chars += (child.nodeValue ?? '').length;
        if (chars > maxChars) return false;
      } else if (child.nodeType === 1) {
        const tag = (child as Element).localName;
        if (CONTACT_SKIP_TAGS.has(tag)) continue;
        stack.push({ node: child, depth: depth + 1 });
      }
    }
  }
  return chars > 0;
}

const INLINE_HIDDEN_CONTACT_TAGS = new Set(['span', 'small', 'em', 'i', 'b', 'strong', 'label']);
const INLINE_HIDDEN_CONTACT_STYLE_RE = /(?:^|;)\s*(?:display\s*:\s*none|visibility\s*:\s*hidden)\b/iu;

function isInlineHiddenContactTag(el: Element): boolean {
  return (
    INLINE_HIDDEN_CONTACT_TAGS.has(el.localName) &&
    !el.firstElementChild &&
    (el.hasAttribute('hidden') || INLINE_HIDDEN_CONTACT_STYLE_RE.test(el.getAttribute('style') ?? '')) &&
    (el.textContent ?? '').length <= 48
  );
}

const MAX_LABELED_TEXT_CHARS = 16_000;

function buildCardTextForLabeledLines(
  root: Element,
  cardHasCfEmail: boolean,
  owned: (el: Element) => boolean,
  skipNonMemberBlocks = false,
  checkBudget?: () => void,
): string {
  const chunks: string[] = [];
  let visited = 0;
  let totalChars = 0;
  let needWordSep = false;
  const pushChunk = (text: string) => {
    if (!text || totalChars >= MAX_LABELED_TEXT_CHARS) return;
    const prev = chunks[chunks.length - 1] ?? '';
    if (text === ' ' && (prev.endsWith(' ') || prev.endsWith('\n'))) return;
    const remaining = MAX_LABELED_TEXT_CHARS - totalChars;
    const slice = text.length > remaining ? text.slice(0, remaining) : text;
    chunks.push(slice);
    totalChars += slice.length;
  };
  const walk = (n: Node, inPre: boolean) => {
    if (totalChars >= MAX_LABELED_TEXT_CHARS) return;
    visited += 1;
    if (checkBudget && (visited & 127) === 0) checkBudget();
    if (n.nodeType === 3) {
      const raw = n.nodeValue ?? '';
      if (!raw) return;
      if (raw === '\u00A0' || raw === ' ' || raw === '\t' || raw === '\r' || raw === '\n') {
        pushChunk(inPre && raw === '\n' ? '\n' : ' ');
        return;
      }
      const base = raw
        .replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '')
        .replace(/[\u2028\u2029]/gu, '\n')
        .replace(/\u00A0/gu, ' ');
      // Collapse horizontal whitespace runs before emitting so pathological padding stays O(n) and bounded.
      const cleaned = inPre
        ? base.replace(/\r\n?/gu, '\n').replace(/[ \t\f\v]+/gu, ' ')
        : base.replace(/[\r\n\t\f\v ]+/gu, ' ');
      if (cleaned) {
        if (needWordSep) {
          if (/^[\p{L}\p{N}]/u.test(cleaned)) pushChunk(' ');
          needWordSep = false;
        }
        pushChunk(cleaned);
      }
      return;
    }
    if (n.nodeType !== 1) return;
    const el = n as Element;
    const tag = el.localName;
    if (CONTACT_SKIP_TAGS.has(tag)) return;
    if (skipNonMemberBlocks) {
      if (tag === 'blockquote') {
        pushChunk(`\n${QUOTE_BOUNDARY_SENTINEL}\n`);
        needWordSep = false;
        return;
      }
      if (tag === 'figure' && el.querySelector('blockquote')) {
        pushChunk(`\n${QUOTE_BOUNDARY_SENTINEL}\n`);
        needWordSep = false;
        return;
      }
      const cls = el.getAttribute('class') ?? '';
      const id = el.getAttribute('id') ?? '';
      if ((cls && NON_MEMBER_CONTACT_BLOCK_CLASS_RE.test(cls)) || (id && NON_MEMBER_CONTACT_BLOCK_CLASS_RE.test(id))) {
        pushChunk(`\n${QUOTE_BOUNDARY_SENTINEL}\n`);
        needWordSep = false;
        return;
      }
    }
    if (el !== root && !owned(el)) return;
    if (el !== root && isInlineHiddenContactTag(el)) return;
    if (cardHasCfEmail && isCfEmailElement(el)) return;
    if (tag === 'br') {
      pushChunk('\n');
      needWordSep = false;
      return;
    }
    const isBlock =
      CONTACT_BLOCK_TAGS.has(tag) ||
      (tag === 'span' && /\bd-block\b/u.test(el.getAttribute('class') ?? ''));
    const nextInPre = inPre || tag === 'pre';
    if (isBlock) {
      pushChunk('\n');
      needWordSep = false;
    } else if (tag === 'strong' || tag === 'b' || tag === 'label' || tag === 'a') {
      // Prevent adjacent inline label/link tags from gluing onto a preceding email TLD
      // (e.g. "info@ex.it<strong>Partita IVA:</strong>" or "<a href='mailto:...'>a@b.com</a><a ...>Website</a>").
      const prevChunk = chunks[chunks.length - 1] ?? '';
      if (prevChunk && (tag === 'a' ? /[\p{L}\p{N}]$/u.test(prevChunk) : !/[\s\n]$/u.test(prevChunk))) {
        pushChunk(' ');
      }
      needWordSep = false;
    }
    const lenBefore = chunks.length;
    for (let c = el.firstChild; c; c = c.nextSibling) {
      walk(c, nextInPre);
      if (totalChars >= MAX_LABELED_TEXT_CHARS) break;
    }
    if (isBlock) {
      pushChunk('\n');
      needWordSep = false;
    } else if (tag === 'a' && chunks.length > lenBefore) {
      const lastChunk = chunks[chunks.length - 1] ?? '';
      if (/[\p{L}\p{N}]$/u.test(lastChunk)) needWordSep = true;
    }
  };
  walk(root, false);
  return chunks.join('');
}

const LINE_NOISE_OR_CHANNEL_RE =
  /^(?:(?:tel|phone|telefon|telefone|telefoon|t[ée]l|gsm|cep|mob(?:ile)?|fax|telefax|faks|e-?mail|mail|e-?posta|web(?:site|seite)?|site|url|homepage|address|adresse|anschrift)\b\s*[:.\-–—]?|(?:https?:\/\/|www\.)\S+|\+?[\d ()\-./]{6,}$)/iu;
const ROLE_CONTINUATION_TAIL_RE = /(?:\b(?:and|und|et|e|y|of|for|de|du|des|der|für)|[&,])(?=$)/iu;
const ROLE_CONTINUATION_HEAD_RE = /^(?:and|&|und|et|e|y|of|for)\b/iu;

function hasGivenNameOrEmailMatch(
  fullName: string,
  personalEmails: readonly string[],
  companyForms: readonly string[],
  companyName: string,
): boolean {
  const firstWord = stripHonorifics(fullName).split(/\s+/u)[0] ?? '';
  const firstFolded = foldRoleToken(firstWord).split('-')[0]!.replace(/[^a-z]/gu, '');
  if (COMMON_GIVEN_NAMES.has(firstFolded)) return true;
  return personalEmails.some(
    (e) =>
      emailMatchesPerson(e, fullName, companyForms, false) ||
      emailMatchesPersonV5(e, fullName, companyName),
  );
}

function isPrecededByQuoteOrForeignIntro(lines: readonly string[], idx: number): boolean {
  if (idx <= 0) return false;
  const prev = lines[idx - 1]!;
  if (prev === QUOTE_BOUNDARY_SENTINEL) return true;
  if (/^[“„«"]|[”"»]$/u.test(prev)) return true;
  if (THIRD_PARTY_INTRO_LINE_RE.test(prev)) return true;
  return false;
}

function extractUnlabeledContactsFromLineList(
  lines: readonly string[],
  companyName: string,
  companyForms: readonly string[],
  personalEmails: readonly string[],
  addPersons: (persons: Array<{ fullName: string; title?: string }>, container?: Element) => void,
  container?: Element,
): void {
  if (lines.length === 0) return;
  const consumed = new Set<number>();

  // Pass A: Same-line Role:Person, Person:Role, Person (Role), Person –/| Role, Person, Role
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (line === QUOTE_BOUNDARY_SENTINEL) {
      consumed.add(i);
      continue;
    }
    if (isPrecededByQuoteOrForeignIntro(lines, i)) {
      consumed.add(i);
      continue;
    }
    if (line.length < 4 || line.length > 150) continue;
    if (/@|https?:\/\/|www\./iu.test(line) || LINE_NOISE_OR_CHANNEL_RE.test(line)) continue;

    // A1) Colon-separated ("Role : Person(s)" or "Person : Role")
    const colonIdx = line.indexOf(':');
    if (colonIdx >= 2 && colonIdx <= 65 && !/^(?:no|nr|kat|daire|d|k|pk|tel|fax|mob|gsm|cep|mail|web|url)$/iu.test(line.slice(0, colonIdx).trim())) {
      const left = line.slice(0, colonIdx).trim();
      const right = line.slice(colonIdx + 1).trim();
      if (isPlausibleRolePhrase(left, companyName) && !roleMentionsForeignEntity(left, companyName)) {
        if (right) {
          const persons = splitMultiPersonSlot(right, left, companyName, false, cleanUnlabeledPersonName);
          if (persons.length > 0) {
            addPersons(persons, container);
            consumed.add(i);
            continue;
          }
        } else {
          // Empty role line (e.g. "Secrétaire :") must never absorb the next line as a person
          consumed.add(i);
          continue;
        }
      } else if (right && isPlausibleRolePhrase(right, companyName) && !roleMentionsForeignEntity(right, companyName)) {
        const person = cleanUnlabeledPersonName(left, companyName, false);
        if (person && hasGivenNameOrEmailMatch(person.fullName, personalEmails, companyForms, companyName)) {
          const title = cleanPersonTitle(right, person.fullName, companyName);
          addPersons([{ fullName: person.fullName, ...(title ? { title } : {}) }], container);
          consumed.add(i);
          continue;
        }
      }
    }

    // A2) "Person (Role)"
    if (line.endsWith(')') && line.includes('(')) {
      const openIdx = line.lastIndexOf('(');
      if (openIdx >= 4 && openIdx < line.length - 3) {
        const left = line.slice(0, openIdx).trim();
        const inside = line.slice(openIdx + 1, -1).trim();
        if (isPlausibleRolePhrase(inside, companyName) && !roleMentionsForeignEntity(inside, companyName)) {
          const person = cleanUnlabeledPersonName(left, companyName, false);
          if (person && hasGivenNameOrEmailMatch(person.fullName, personalEmails, companyForms, companyName)) {
            const title = cleanPersonTitle(inside, person.fullName, companyName);
            addPersons([{ fullName: person.fullName, ...(title ? { title } : {}) }], container);
            consumed.add(i);
            continue;
          }
        }
      }
    }

    // A3) Dash / pipe separated ("Person – Role", "Person | Role", "Role – Person")
    const sepParts = line.split(/\s+[–—-]\s+|\s*\|\s*/u).map((s) => s.trim()).filter(Boolean);
    if (sepParts.length === 2) {
      const [p0, p1] = sepParts as [string, string];
      if (isPlausibleRolePhrase(p1, companyName) && !roleMentionsForeignEntity(p1, companyName)) {
        const person = cleanUnlabeledPersonName(p0, companyName, false);
        if (person && hasGivenNameOrEmailMatch(person.fullName, personalEmails, companyForms, companyName)) {
          const title = cleanPersonTitle(p1, person.fullName, companyName);
          addPersons([{ fullName: person.fullName, ...(title ? { title } : {}) }], container);
          consumed.add(i);
          continue;
        }
      }
      if (isPlausibleRolePhrase(p0, companyName) && !roleMentionsForeignEntity(p0, companyName)) {
        const persons = splitMultiPersonSlot(p1, p0, companyName, false, cleanUnlabeledPersonName).filter((p) =>
          hasGivenNameOrEmailMatch(p.fullName, personalEmails, companyForms, companyName),
        );
        if (persons.length > 0) {
          addPersons(persons, container);
          consumed.add(i);
          continue;
        }
      }
    }

    // A4) Comma separated ("Person, Role")
    const commaIdx = line.indexOf(',');
    if (commaIdx >= 4 && commaIdx <= 55 && commaIdx < line.length - 3) {
      const left = line.slice(0, commaIdx).trim();
      const right = line.slice(commaIdx + 1).trim();
      if (isPlausibleRolePhrase(right, companyName) && !roleMentionsForeignEntity(right, companyName)) {
        const person = cleanUnlabeledPersonName(left, companyName, false);
        if (person && hasGivenNameOrEmailMatch(person.fullName, personalEmails, companyForms, companyName)) {
          const title = cleanPersonTitle(right, person.fullName, companyName);
          addPersons([{ fullName: person.fullName, ...(title ? { title } : {}) }], container);
          consumed.add(i);
          continue;
        }
      }
    }
  }

  // Pass B: Multi-line paired Person + Role (supports wrapped multi-line roles) and Role + Person
  for (let i = 0; i < lines.length - 1; i += 1) {
    if (consumed.has(i)) continue;
    const cur = lines[i]!;
    if (cur === QUOTE_BOUNDARY_SENTINEL || isPrecededByQuoteOrForeignIntro(lines, i)) continue;
    if (cur.length < 2 || cur.length > 95 || /@|https?:\/\/|www\./iu.test(cur) || LINE_NOISE_OR_CHANNEL_RE.test(cur)) {
      continue;
    }

    // B1) Person on line i, Role on line i+1 (plus wrapped continuation lines)
    const nameCandidate = cleanUnlabeledPersonName(cur.replace(/,\s*$/u, ''), companyName, false);
    if (
      nameCandidate &&
      !consumed.has(i + 1) &&
      hasGivenNameOrEmailMatch(nameCandidate.fullName, personalEmails, companyForms, companyName)
    ) {
      const next1 = lines[i + 1]!;
      if (next1 !== QUOTE_BOUNDARY_SENTINEL && next1.length >= 2 && next1.length <= 80 && !/@|https?:\/\/|www\./iu.test(next1) && !LINE_NOISE_OR_CHANNEL_RE.test(next1)) {
        const roleLines = [next1];
        let lastIdx = i + 1;
        for (let k = i + 2; k <= Math.min(lines.length - 1, i + 3); k += 1) {
          if (consumed.has(k)) break;
          const cont = lines[k]!;
          if (cont === QUOTE_BOUNDARY_SENTINEL || cont.length < 2 || cont.length > 70 || /@|https?:\/\/|www\./iu.test(cont) || LINE_NOISE_OR_CHANNEL_RE.test(cont)) {
            break;
          }
          const prevLine = roleLines[roleLines.length - 1]!;
          const explicitlyJoined = ROLE_CONTINUATION_TAIL_RE.test(prevLine) || ROLE_CONTINUATION_HEAD_RE.test(cont);
          if (explicitlyJoined) {
            roleLines.push(cont);
            lastIdx = k;
            continue;
          }
          const nextAfterContIsPerson =
            k + 1 < lines.length &&
            !consumed.has(k + 1) &&
            Boolean(cleanUnlabeledPersonName(lines[k + 1]!.replace(/,\s*$/u, ''), companyName, false));
          if (!nextAfterContIsPerson && isPlausibleRolePhrase(cont, companyName) && !cleanUnlabeledPersonName(cont, companyName, false)) {
            roleLines.push(cont);
            lastIdx = k;
            continue;
          }
          break;
        }
        const joinedRole = roleLines.join(' ').replace(/\s+/gu, ' ').trim();
        if (isPlausibleRolePhrase(joinedRole, companyName) && !roleMentionsForeignEntity(joinedRole, companyName)) {
          const title = cleanPersonTitle(joinedRole, nameCandidate.fullName, companyName);
          addPersons([{ fullName: nameCandidate.fullName, ...(title ? { title } : {}) }], container);
          for (let j = i; j <= lastIdx; j += 1) consumed.add(j);
          i = lastIdx;
          continue;
        }
      }
    }

    // B2) Role on line i, Person(s) on line i+1
    if (!consumed.has(i) && !consumed.has(i + 1) && isPlausibleRolePhrase(cur, companyName) && !roleMentionsForeignEntity(cur, companyName) && !cur.endsWith(':')) {
      const next = lines[i + 1]!;
      if (next !== QUOTE_BOUNDARY_SENTINEL && next.length >= 4 && next.length <= 120 && !/@|https?:\/\/|www\./iu.test(next) && !LINE_NOISE_OR_CHANNEL_RE.test(next) && !isPlausibleRolePhrase(next, companyName)) {
        const persons = splitMultiPersonSlot(next, cur, companyName, false, cleanUnlabeledPersonName).filter((p) =>
          hasGivenNameOrEmailMatch(p.fullName, personalEmails, companyForms, companyName),
        );
        if (persons.length > 0) {
          addPersons(persons, container);
          consumed.add(i);
          consumed.add(i + 1);
          i += 1;
        }
      }
    }
  }
}

function getTableHeaders(node: Element, cache?: WeakMap<Element, readonly string[]>): readonly string[] {
  const table = node.closest('table');
  if (!table) return [];
  const cached = cache?.get(table);
  if (cached) return cached;
  const headerEls = getDirectoryTableHeaderCells(table);
  if (headerEls.some((h) => Number(h.getAttribute('colspan') || 1) > 1)) {
    cache?.set(table, []);
    return [];
  }
  const headers = headerEls.map((h) => foldLabelForMatch((h.textContent ?? '').replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '').replace(/\s+/gu, ' ').trim()));
  cache?.set(table, headers);
  return headers;
}

function ancestorHasClass(el: Element, root: Element, predicate: (cls: string, cur: Element) => boolean): boolean {
  for (let cur: Element | null = el; cur && cur !== root; cur = cur.parentElement) {
    const cls = cur.getAttribute('class');
    if (cls && predicate(cls, cur)) return true;
  }
  return false;
}

const COMBINED_COL_FOREIGN_START_RE =
  /^(?:(?:our\s+)?(?:agent|distributor|representative|partner|dealer|reseller|press|media|pr\s+contact|parent\s+company|subsidiary)\s*[:\-–—]|(?:sales|enquiries|inquiries)\s+via\s+(?:our\s+)?(?:partner|agent|distributor))/iu;

const COMBINED_COL_NON_PHONE_LINE_RE =
  /\b(?:iso|din|iec|astm|en\s+\d|reg\.?(?:\s*no\.?)?|registration|vat|ust\.?-?id|hrb|hra|siret|siren|kvk|abn|acn|cnpj|cpf|est\.?|established|founded|since|mon(?:day)?\s*[-–—]\s*(?:fri|sat|sun)|open\s+24\s*\/\s*7|opening\s+hours|hours|branches?\s+in)\b|\b(?:[01]?\d|2[0-3]):?[0-5]\d\s*[-–—]\s*(?:[01]?\d|2[0-3]):?[0-5]\d\b/iu;

const COMBINED_COL_NON_PERSON_LINE_RE =
  /^(?:sales\s+team|customer\s+(?:service|support|care)|order\s+desk|service\s+desk|help\s*desk|support\s+team|technical\s+support|general\s+enquiries|head\s+office|branches?|open\s+24\s*\/\s*7|emergency\s+line|mon\s*[-–—]|est\.|iso\b|reg\.)/iu;

/** Deterministically extract member contacts, company channels, and same-site detail_url within a card. */
export function extractDirectoryCardContacts(
  options: ExtractDirectoryCardContactsOptions,
): ExtractedDirectoryCardContactsResult {
  const { node, pageUrl, owned, companyName, nameSource, secretariat, checkBudget } = options;
  const pageHost = URL.parse(pageUrl)?.hostname?.toLowerCase() ?? '';
  const pageTldMatch = /\.([a-z]{2})$/u.exec(pageHost);
  const pageTld = pageTldMatch ? pageTldMatch[1]!.toUpperCase() : '';
  const pageLang = node.ownerDocument?.documentElement?.getAttribute('lang')?.trim().toLowerCase() ?? '';
  const isPtOrBr = pageLang.startsWith('pt') || pageTld === 'BR' || pageTld === 'PT';
  const allowNorthAmericaTollFree =
    /\.(?:us|ca)$/u.test(pageHost) ||
    pageLang === 'en-us' ||
    pageLang === 'en-ca' ||
    pageLang === 'fr-ca';
  const companyForms = foldAsciiForms(companyName);
  let cachedCompanyNorm = options.companyNorm;
  const getCompanyNorm = () => (cachedCompanyNorm ??= normalizeCompanyName(companyName));

  let cardHasCfEmail = false;
  const ownedEls: readonly Element[] = options.ownedElements ?? (() => {
    const acc: Element[] = [];
    const walk = (cur: Element) => {
      if (checkBudget && (acc.length & 63) === 0) checkBudget();
      for (let child = cur.firstElementChild; child; child = child.nextElementSibling) {
        if (CONTACT_SKIP_TAGS.has(child.localName)) continue;
        if (!cardHasCfEmail && isCfEmailElement(child)) cardHasCfEmail = true;
        if (owned(child)) acc.push(child);
        walk(child);
      }
    };
    walk(node);
    return acc;
  })();
  if (options.ownedElements) {
    cardHasCfEmail = ownedEls.some(isCfEmailElement);
  }
  if (checkBudget) checkBudget();

  const explicitContacts: Array<{
    fullName: string;
    title?: string;
    email?: string;
    phone?: string;
    phoneType?: ContactPhoneType;
    phoneExt?: string;
    whatsapp?: string;
    linkedin?: string;
    xing?: string;
    additionalPoints?: Array<{ type: PersonAdditionalPointType; value: string }>;
    container?: Element;
  }> = [];
  const GENERIC_CONTACT_SLOT_TITLE_RE =
    /^(?:contact(?:\s*(?:person|name))?|key\s*contact|primary\s*contact|member\s*contact|ansprechpartner(?:in)?|kontakt(?:person)?|interlocuteur|referente|contato|yetkili(?:\s*ki[şs]i)?)$/iu;
  const seenPersonByKey = new Map<string, (typeof explicitContacts)[number]>();
  const addPersons = (persons: Array<{ fullName: string; title?: string }>, container?: Element) => {
    for (const p of persons) {
      const key = foldAsciiForms(p.fullName)[0] ?? p.fullName.toLowerCase();
      const existing = seenPersonByKey.get(key);
      if (existing) {
        if (
          p.title &&
          !GENERIC_CONTACT_SLOT_TITLE_RE.test(p.title) &&
          (!existing.title || GENERIC_CONTACT_SLOT_TITLE_RE.test(existing.title))
        ) {
          existing.title = p.title;
        }
        continue;
      }
      const entry = { ...p, container };
      seenPersonByKey.set(key, entry);
      explicitContacts.push(entry);
    }
  };

  const rowCells = node.localName === 'tr'
    ? [...node.children].filter((c) => c.localName === 'td' || c.localName === 'th')
    : [];
  const rowHasColspan = rowCells.some((c) => Number(c.getAttribute('colspan') || 1) > 1);
  const tableHeaders = node.localName === 'tr' && !rowHasColspan
    ? getTableHeaders(node, options.tableHeadersCache)
    : [];

  // 1) Extract explicit named contacts from table columns, semantic person blocks, or labeled fields
  if (tableHeaders.length > 0) {
    const personIdx = tableHeaders.findIndex((h) => PERSON_LABEL_RE.test(h) || classifyDirectoryLabel(h, { tableHeader: true, pageLangHint: pageLang, pageTldCountryHint: pageTld }) === 'person');
    const roleIdx = tableHeaders.findIndex((h) => ROLE_LABEL_RE.test(h) || classifyDirectoryLabel(h, { tableHeader: true, pageLangHint: pageLang, pageTldCountryHint: pageTld }) === 'title');
    const personCell = personIdx >= 0 ? rowCells[personIdx] : undefined;
    if (personCell && owned(personCell)) {
      const isCombinedCol = COMBINED_CONTACT_COL_RE.test(tableHeaders[personIdx]!);
      const roleCell = roleIdx >= 0 ? rowCells[roleIdx] : undefined;
      const rawRole = roleCell && owned(roleCell) ? (roleCell.textContent ?? '').trim() : undefined;
      if (isCombinedCol) {
        const cellLines = buildCardTextForLabeledLines(personCell, cardHasCfEmail, owned, false, checkBudget)
          .split('\n')
          .map((l) => l.replace(/\s+/gu, ' ').trim())
          .filter(Boolean);
        let inForeignBlock = false;
        const combinedPersons: Array<{ fullName: string; title?: string }> = [];
        for (let ci = 0; ci < cellLines.length; ci += 1) {
          const line = cellLines[ci]!;
          if (COMBINED_COL_FOREIGN_START_RE.test(line)) {
            inForeignBlock = true;
            continue;
          }
          if (inForeignBlock) continue;
          if (
            /@|https?:\/\/|www\./iu.test(line) ||
            FAX_LABEL_RE.test(line) ||
            LINE_NOISE_OR_CHANNEL_RE.test(line) ||
            COMBINED_COL_NON_PHONE_LINE_RE.test(line) ||
            COMBINED_COL_NON_PERSON_LINE_RE.test(line) ||
            /\d/u.test(line) ||
            line.includes(':')
          ) {
            continue;
          }
          const cleaned = cleanUnlabeledPersonName(line, companyName, false);
          if (!cleaned) continue;
          let title = cleaned.inlineTitle ?? rawRole;
          if (!title && ci + 1 < cellLines.length) {
            const nextLine = cellLines[ci + 1]!;
            if (
              !COMBINED_COL_FOREIGN_START_RE.test(nextLine) &&
              !/@|https?:\/\/|www\.|\d/iu.test(nextLine) &&
              isPlausibleRolePhrase(nextLine, companyName)
            ) {
              title = nextLine;
              ci += 1;
            }
          }
          combinedPersons.push({ fullName: cleaned.fullName, ...(title ? { title } : {}) });
        }
        if (combinedPersons.length > 0) addPersons(combinedPersons, node);
      } else {
        const rawName = (personCell.textContent ?? '').trim();
        if (rawName) addPersons(splitMultiPersonSlot(rawName, rawRole, companyName, true), node);
      }
    }
  }

  // Semantic person containers (.person, .contact-person, .member-contact, .representative, [itemprop="employee"])
  for (let bi = 0; bi < ownedEls.length; bi += 1) {
    if (checkBudget && (bi & 63) === 0) checkBudget();
    const block = ownedEls[bi]!;
    const bCls = block.getAttribute('class');
    const isPersonBlock =
      (bCls && PERSON_BLOCK_CLASS_RE.test(bCls)) ||
      block.getAttribute('itemprop') === 'employee' ||
      (block.getAttribute('itemtype') ?? '').endsWith('/Person');
    if (!isPersonBlock) continue;
    let nameEl: Element | undefined;
    let roleEl: Element | undefined;
    const scanPerson = (cur: Element) => {
      for (let sub = cur.firstElementChild; sub; sub = sub.nextElementSibling) {
        if (!owned(sub)) continue;
        const sCls = sub.getAttribute('class');
        if (!nameEl && ((sCls && PERSON_NAME_CLASS_RE.test(sCls)) || sub.getAttribute('itemprop') === 'name')) {
          nameEl = sub;
        }
        if (!roleEl && ((sCls && PERSON_ROLE_CLASS_RE.test(sCls)) || sub.getAttribute('itemprop') === 'jobTitle')) {
          roleEl = sub;
        }
        if (!nameEl || !roleEl) scanPerson(sub);
      }
    };
    scanPerson(block);
    // B5：语义人员子容器（如 `<div class="person"><b>Juan Pérez</b> Gerente de Compras <a href="wa.me/...">`）
    // 无 `.name` 类名时，允许回退到前导 `b`/`strong`/`h4`–`h6` 节点识别该子容器归属人名
    if (!nameEl) {
      for (let sub = block.firstElementChild; sub; sub = sub.nextElementSibling) {
        if (!owned(sub) || sub === nameSource) continue;
        if (!['b', 'strong', 'h3', 'h4', 'h5', 'h6'].includes(sub.localName)) continue;
        const candTxt = (sub.textContent ?? '').replace(/\s+/gu, ' ').trim();
        if (candTxt && cleanUnlabeledPersonName(candTxt, companyName, false)) {
          nameEl = sub;
          break;
        }
      }
    }
    if (nameEl && nameEl !== nameSource) {
      const rawName = (nameEl.textContent ?? '').trim();
      const rawRole = roleEl ? (roleEl.textContent ?? '').trim() : undefined;
      addPersons(splitMultiPersonSlot(rawName, rawRole, companyName, true), block);
    }
  }

  // Explicit labeled key-value pairs (Yetkili:, Ansprechpartner:, Contact Person:, Company Contacts, Additional Contacts, 2-cell KV <td>, Cognome/Nome, ...)
  if (explicitContacts.length === 0) {
    const pendingNames: Array<{ text: string; container: Element }> = [];
    let pendingFirstName: { text: string; container: Element } | undefined;
    let pendingLastName: { text: string; container: Element } | undefined;
    let pendingRole: string | undefined;
    for (let li = 0; li < ownedEls.length; li += 1) {
      if (checkBudget && (li & 63) === 0) checkBudget();
      const label = ownedEls[li]!;
      const tag = label.localName;
      const isKvTd = tag === 'td' && node.localName !== 'tr' && label.parentElement?.children.length === 2 && label.parentElement.firstElementChild === label;
      if (!CONTACT_LABEL_TAGS.has(tag) && !isKvTd) continue;
      if (label === nameSource) continue;
      if (label.firstElementChild?.nextElementSibling && !isKvTd) continue;
      if (!isCompactContactElement(label, 128, 16)) continue;
      const rawLabelTxt = (label.textContent ?? '').replace(/\s+/gu, ' ').trim();
      const labelText = foldLabelForMatch(rawLabelTxt);
      if (!labelText || labelText.length > 44) continue;
      const mlKind = classifyDirectoryLabel(rawLabelTxt, {
        pageLangHint: pageLang,
        pageTldCountryHint: pageTld,
        allowItalianNameParts: true,
      });
      const readVal = () => (
        isKvTd
          ? (label.nextElementSibling && owned(label.nextElementSibling)
              ? readElementWithBreaks(label.nextElementSibling, owned)
              : undefined)
          : readLabelValueText(label, node, owned)
      );
      if (PERSON_LABEL_RE.test(labelText) || mlKind === 'person') {
        const val = readVal();
        if (val) pendingNames.push({ text: val, container: label.parentElement ?? node });
      } else if (!pendingFirstName && mlKind === 'firstName') {
        const val = readVal();
        if (val && val.length <= 48) pendingFirstName = { text: val, container: label.parentElement ?? node };
      } else if (!pendingLastName && mlKind === 'lastName') {
        const val = readVal();
        if (val && val.length <= 48) pendingLastName = { text: val, container: label.parentElement ?? node };
      } else if (!pendingRole && (ROLE_LABEL_RE.test(labelText) || mlKind === 'title' || /^[üu]nvan/iu.test(labelText))) {
        const val = readVal();
        if (val) {
          const isUnvanLabel = /^[üu]nvan/iu.test(labelText);
          if (!isUnvanLabel || classifyDirectoryLabel(rawLabelTxt, { pageLangHint: pageLang, pageTldCountryHint: pageTld, valueHint: val }) === 'title') {
            pendingRole = val;
          }
        }
      }
    }
    if (pendingNames.length > 0) {
      for (const pn of pendingNames) {
        addPersons(splitMultiPersonSlot(pn.text, pendingNames.length === 1 ? pendingRole : undefined, companyName, true), pn.container);
      }
    } else if (pendingFirstName && pendingLastName) {
      const combined = `${pendingFirstName.text} ${pendingLastName.text}`.replace(/\s+/gu, ' ').trim();
      addPersons(splitMultiPersonSlot(combined, pendingRole, companyName, true), pendingFirstName.container);
    }
  }

  let lazyCardLines: string | undefined;
  const getCardLines = () => {
    if (lazyCardLines === undefined) {
      const parts = [buildCardTextForLabeledLines(node, cardHasCfEmail, owned, false, checkBudget)];
      if (options.extraRoots) {
        for (const extra of options.extraRoots) {
          parts.push(buildCardTextForLabeledLines(extra, cardHasCfEmail, owned, false, checkBudget));
        }
      }
      lazyCardLines = parts.filter(Boolean).join('\n');
    }
    return lazyCardLines;
  };
  let lazyFoldedLines: string | undefined;
  const getFoldedLines = () => {
    if (lazyFoldedLines === undefined) lazyFoldedLines = foldLabelForMatch(getCardLines());
    return lazyFoldedLines;
  };

  // Inline multilingual multi-label parser (lazy: only evaluated when card actually needs labeled contact/email/phone extraction)
  let lazyInlineMultilingualFields: ReturnType<typeof splitInlineMultilingualFields> | undefined;
  const getInlineMultilingualFields = () => {
    if (lazyInlineMultilingualFields === undefined) {
      const txt = getCardLines();
      lazyInlineMultilingualFields = /[:：]/u.test(txt)
        ? splitInlineMultilingualFields(txt, {
            pageLangHint: pageLang,
            pageTldCountryHint: pageTld,
            allowItalianNameParts: true,
          })
        : [];
    }
    return lazyInlineMultilingualFields;
  };
  if (explicitContacts.length === 0) {
    const inlineMultilingualFields = getInlineMultilingualFields();
    if (inlineMultilingualFields.length > 0) {
      let inlineFirst: string | undefined;
      let inlineLast: string | undefined;
      let inlineRole: string | undefined;
      for (const f of inlineMultilingualFields) {
        if (f.kind === 'title' && !inlineRole && f.value.length <= 80) inlineRole = f.value;
        else if (f.kind === 'firstName' && !inlineFirst && f.value.length <= 48) inlineFirst = f.value;
        else if (f.kind === 'lastName' && !inlineLast && f.value.length <= 48) inlineLast = f.value;
      }
      for (const f of inlineMultilingualFields) {
        if (f.kind !== 'person') continue;
        addPersons(splitMultiPersonSlot(f.value, inlineRole, companyName, true), node);
      }
      if (explicitContacts.length === 0 && inlineFirst && inlineLast) {
        const combined = `${inlineFirst} ${inlineLast}`.replace(/\s+/gu, ' ').trim();
        addPersons(splitMultiPersonSlot(combined, inlineRole, companyName, true), node);
      }
    }
  }

  if (explicitContacts.length === 0 &&
      /(?:contact|representative|ansprechpartner|kontaktperson|contato|contacto|respons|representante|contactpersoon|vertegenwoordiger|yetkili|iletisim|iletişim|temsilci|interlocuteur|referente)[^\n:]{0,18}[:\-–—]/iu.test(getFoldedLines())) {
    INLINE_PERSON_LINE_RE.lastIndex = 0;
    for (const m of getCardLines().matchAll(INLINE_PERSON_LINE_RE)) {
      // 剥离同行尾随的 IM/WhatsApp/电话/邮箱片段（如 "Contact: Zhang Min, Sales Director, WeChat: zhangmin_sz"）
      const candidateText = m[1]!
        .replace(
          /(?:\s*[,|·•;]\s*|\s+[-–—]\s+)(?:whats\s*app|wechat|weixin|微信号?|telegram|line(?:\s*id)?|zalo|viber|kakao(?:talk)?|tel\.?|phone|e-?mail)\s*[:：].*$/iu,
          '',
        )
        .trim();
      const splitComma = /^([^,–—-]{4,50}?)(?:\s*,\s*|\s+[-–—]\s+)([^,–—-]{2,60})$/u.exec(candidateText);
      if (splitComma && !HONORIFIC_SUFFIX_RE.test(candidateText)) {
        const p1 = cleanExplicitPersonName(splitComma[1]!, companyName, true);
        const p2 = cleanExplicitPersonName(splitComma[2]!, companyName, true);
        if (p1 && !p2) {
          const role = cleanPersonTitle(splitComma[2]!, p1.fullName, companyName);
          addPersons([{ fullName: p1.fullName, ...(role ? { title: role } : {}) }], node);
          continue;
        }
      }
      addPersons(splitMultiPersonSlot(candidateText, undefined, companyName, true), node);
    }
  }

  // 1b) Generalized unlabeled named-contact extraction (role headers, role-value labels, Role:Name & Name+Role pairs)
  const hasNonMemberBlockInCard = (): boolean => {
    if (options.extraRoots && options.extraRoots.length > 0) return true;
    const checkEl = (el: Element): boolean => {
      const t = el.localName;
      if (t === 'blockquote' || t === 'figure') return true;
      const cls = el.getAttribute('class') ?? '';
      if (cls && NON_MEMBER_CONTACT_BLOCK_CLASS_RE.test(cls)) return true;
      const id = el.getAttribute('id') ?? '';
      if (id && NON_MEMBER_CONTACT_BLOCK_CLASS_RE.test(id)) return true;
      return false;
    };
    if (checkEl(node)) return true;
    for (let i = 0; i < ownedEls.length; i += 1) {
      if (checkEl(ownedEls[i]!)) return true;
    }
    return false;
  };
  let lazyUnlabeledLines: string[] | undefined;
  const getUnlabeledLines = () => {
    if (lazyUnlabeledLines === undefined) {
      if (!hasNonMemberBlockInCard()) {
        lazyUnlabeledLines = getCardLines()
          .split('\n')
          .map((line) => line.replace(/\s+/gu, ' ').trim())
          .filter(Boolean);
      } else {
        const parts = [buildCardTextForLabeledLines(node, cardHasCfEmail, owned, true, checkBudget)];
        if (options.extraRoots) {
          for (const extra of options.extraRoots) {
            parts.push(buildCardTextForLabeledLines(extra, cardHasCfEmail, owned, true, checkBudget));
          }
        }
        lazyUnlabeledLines = parts
          .join('\n')
          .split('\n')
          .map((line) => line.replace(/\s+/gu, ' ').trim())
          .filter(Boolean);
      }
    }
    return lazyUnlabeledLines;
  };

  // Partition owned anchors once
  const ownedAnchors: readonly Element[] =
    options.ownedAnchors ?? ownedEls.filter((el) => el.localName === 'a' && el.hasAttribute('href'));

  // 2) Collect all card emails (both visible email text and mailto: href when distinct, per Rule 1)
  const emails: string[] = [];
  const seenEmails = new Set<string>();
  const pushEmail = (candidate: string | undefined) => {
    if (candidate && !seenEmails.has(candidate)) {
      seenEmails.add(candidate);
      emails.push(candidate);
    }
  };

  for (let ai = 0; ai < ownedAnchors.length; ai += 1) {
    if (checkBudget && (ai & 31) === 0) checkBudget();
    const anchor = ownedAnchors[ai]!;
    if (isEmptyGhostEmailAnchor(anchor)) continue;
    const rawHref = (anchor.getAttribute('href') ?? '').trim().replace(/^["']+|["']+$/gu, '');
    const href = decodeHtmlEntities(rawHref).replace(/[\u00AD\u200B-\u200D\uFEFF]/gu, '');
    const cfDecoded = decodeCfEmailElement(anchor);
    if (cfDecoded) {
      pushEmail(cleanCandidateEmail(cfDecoded, secretariat));
      continue;
    }
    if (/\/cdn-cgi\/l\/email-protection/iu.test(href)) {
      continue;
    }
    const isMailto = /^mailto:/iu.test(href);
    const inMailField = !isMailto && ancestorHasClass(anchor, node, (cls) => MAIL_BOX_CLASS_RE.test(cls));
    if (!isMailto && !inMailField) continue;

    const visibleText = (anchor.textContent ?? '').replace(/\s+/gu, ' ').trim();
    const visibleEmails = extractEmailsFromText(visibleText, secretariat);
    for (const e of visibleEmails) pushEmail(e);
    if (isMailto) {
      pushEmail(cleanCandidateEmail(href, secretariat));
    }
  }

  // 2a) Shared read-only DOM deobfuscation (CF, TYPO3 data-mailto-token, EAE/EEB, Joomla, SpamSpan, RTL, inline hidden decoys, data-* attrs, CSS pseudo) + per-token soft-hyphen recovery
  const domDeobfCtx =
    options.domDeobfCtx ??
    (node.ownerDocument ? buildDomDeobfuscationContext(node.ownerDocument) : undefined);
  if (domDeobfCtx && ownedEls.length > 0) {
    for (const email of extractObfuscatedEmailsFromElementsReadOnly(ownedEls, domDeobfCtx, {
      cap: 60,
      emailOpts: { rejectWwwHost: true },
      allowedElement: (el) => owned(el) && !isEmptyGhostEmailAnchor(el),
      checkBudget,
    })) {
      pushEmail(cleanCandidateEmail(email, secretariat));
    }
  }
  for (let ei = 0; ei < ownedEls.length; ei += 1) {
    if (checkBudget && (ei & 63) === 0) checkBudget();
    const el = ownedEls[ei]!;
    if (el.hasAttribute('data-cfemail')) {
      const cfDecoded = decodeCfEmail(el.getAttribute('data-cfemail') ?? '');
      if (cfDecoded) pushEmail(cleanCandidateEmail(cfDecoded, secretariat));
    }
    if (isCompactContactElement(el, 512, 32) && !el.firstElementChild) {
      const leafText = el.textContent ?? '';
      if (leafText.includes('@') && /[\u00AD\u200B-\u200D\uFEFF]/u.test(leafText)) {
        // Only recover an individual @-token when the zero-width/soft-hyphen character sits inside that token itself
        for (const tokMatch of leafText.matchAll(/[^\s<>"'()[\]{},;]+@[^\s<>"'()[\]{},;]+/gu)) {
          const tok = tokMatch[0]!;
          if (!/[\u00AD\u200B-\u200D\uFEFF]/u.test(tok)) continue;
          for (const e of extractEmailsFromText(tok, secretariat)) pushEmail(e);
        }
      }
    }
  }

  // Table email column & combined contact column (when row has no colspan misalignment)
  if (tableHeaders.length > 0) {
    tableHeaders.forEach((h, idx) => {
      if (
        !EMAIL_LABEL_RE.test(h) &&
        !COMBINED_CONTACT_COL_RE.test(h) &&
        classifyDirectoryLabel(h, { tableHeader: true, pageLangHint: pageLang, pageTldCountryHint: pageTld }) !== 'email'
      ) {
        return;
      }
      const cell = rowCells[idx];
      if (!cell || !owned(cell)) return;
      for (const e of extractEmailsFromText(cell.textContent ?? '', secretariat)) pushEmail(e);
    });
  }

  // Labeled email rows / 2-cell KV <td> / inline multilingual fields (catches plain-text & locally-obfuscated emails without <a href="mailto:">)
  for (let li = 0; li < ownedEls.length; li += 1) {
    if (checkBudget && (li & 63) === 0) checkBudget();
    const label = ownedEls[li]!;
    const cls = label.getAttribute('class');
    const isMailContainer = Boolean(cls && MAIL_BOX_CLASS_RE.test(cls));
    const isKvTd = label.localName === 'td' && node.localName !== 'tr' && label.parentElement?.children.length === 2 && label.parentElement.firstElementChild === label;
    if (!CONTACT_LABEL_TAGS.has(label.localName) && !isMailContainer && !isKvTd) continue;
    if (label.firstElementChild?.nextElementSibling && !isMailContainer && !isKvTd) continue;
    if (!isCompactContactElement(label, 512, 48)) continue;
    const rawTxt = buildCardTextForLabeledLines(label, cardHasCfEmail, owned, false, checkBudget).replace(/\s+/gu, ' ').trim();
    const foldedTxt = foldLabelForMatch(rawTxt);
    if (EMAIL_LABEL_RE.test(foldedTxt) || classifyDirectoryLabel(rawTxt, { pageLangHint: pageLang, pageTldCountryHint: pageTld }) === 'email') {
      const val = isKvTd
        ? (label.nextElementSibling && owned(label.nextElementSibling) ? (label.nextElementSibling.textContent ?? '').trim() : undefined)
        : readLabelValueText(label, node, owned);
      if (val) for (const e of extractEmailsFromText(val, secretariat)) pushEmail(e);
    } else if (isMailContainer) {
      for (const e of extractEmailsFromText(rawTxt, secretariat)) pushEmail(e);
    }
  }
  if (/(?:e-?mail|mail|posta|correo|courriel|メール|이메일|邮箱|(?<![\p{L}])e)\s*(?:\.\s*)?[:：]/iu.test(getCardLines())) {
    for (const f of getInlineMultilingualFields()) {
      if (f.kind === 'email') {
        for (const e of extractEmailsFromText(f.value, secretariat)) pushEmail(e);
      }
    }
  }
  if (/(?:mail|posta|correo|courriel)\s*[:.\-–—]/iu.test(getFoldedLines())) {
    INLINE_EMAIL_LINE_RE.lastIndex = 0;
    for (const m of getCardLines().matchAll(INLINE_EMAIL_LINE_RE)) {
      for (const e of extractEmailsFromText(m[1]!, secretariat)) pushEmail(e);
    }
  }

  // 2b) Unlabeled text-obfuscated & plain-text emails in owned card lines (guarded against quote/foreign-intro lines)
  {
    const rawCardLines = getCardLines();
    if (emails.length === 0 && rawCardLines.includes('@')) {
      const cardLinesForMail = getUnlabeledLines();
      for (let li = 0; li < cardLinesForMail.length; li += 1) {
        const line = cardLinesForMail[li]!;
        if (line === QUOTE_BOUNDARY_SENTINEL || isPrecededByQuoteOrForeignIntro(cardLinesForMail, li)) continue;
        if (COMBINED_COL_FOREIGN_START_RE.test(line)) continue;
        if (line.includes('@')) {
          for (const e of extractEmailsFromText(line, secretariat)) pushEmail(e);
        }
      }
    }
    if (emails.length === 0 || /\[at\]|\(at\)|&#64;|%40|\sat\s/iu.test(rawCardLines)) {
      for (const e of decodeObfuscatedEmailsFromText(rawCardLines, secretariat)) {
        pushEmail(e);
      }
    }
  }

  // 1b) Generalized unlabeled named-contact extraction (runs after email collection so personal emails can corroborate names)
  const cardPersonalEmails = emails.filter((e) => !isBusinessRoleMailbox(e) && !isRecruitmentMailbox(e));
  if (explicitContacts.length === 0) {
    // 1b-i) Table columns headed by a specific job title or headerless adjacent (Person, Role) cells
    if (node.localName === 'tr' && !rowHasColspan && rowCells.length >= 2) {
      if (tableHeaders.length > 0) {
        tableHeaders.forEach((h, idx) => {
          if (!isStrongRoleTableHeader(h)) return;
          const cell = rowCells[idx];
          if (!cell || cell === nameSource || !owned(cell)) return;
          const val = (cell.textContent ?? '').replace(/\s+/gu, ' ').trim();
          if (!val) return;
          addPersons(splitMultiPersonSlot(val, h.replace(/[:\-–—\s]+$/u, '').trim(), companyName, false, cleanUnlabeledPersonName), cell);
        });
      }
      // Only try adjacent cell pairing when the table has NO column headers at all
      if (explicitContacts.length === 0 && tableHeaders.length === 0 && rowCells.length >= 3) {
        const cellTexts = rowCells.map((c) =>
          c !== nameSource && owned(c) ? (c.textContent ?? '').replace(/\s+/gu, ' ').trim() : '',
        );
        for (let i = 0; i < cellTexts.length - 1; i += 1) {
          const a = cellTexts[i]!;
          const b = cellTexts[i + 1]!;
          if (!a || !b) continue;
          if (isPlausibleRolePhrase(b, companyName) && !roleMentionsForeignEntity(b, companyName)) {
            const persons = splitMultiPersonSlot(a, b, companyName, false, cleanUnlabeledPersonName).filter((p) =>
              hasGivenNameOrEmailMatch(p.fullName, cardPersonalEmails, companyForms, companyName),
            );
            if (persons.length > 0) {
              addPersons(persons, rowCells[i]);
              i += 1;
              continue;
            }
          }
          if (isPlausibleRolePhrase(a, companyName) && !roleMentionsForeignEntity(a, companyName)) {
            const persons = splitMultiPersonSlot(b, a, companyName, false, cleanUnlabeledPersonName).filter((p) =>
              hasGivenNameOrEmailMatch(p.fullName, cardPersonalEmails, companyForms, companyName),
            );
            if (persons.length > 0) {
              addPersons(persons, rowCells[i + 1]);
              i += 1;
            }
          }
        }
      }
    }

    // 1b-ii) Tagged role-as-label key-value pairs (<dt>CEO</dt><dd>Name</dd>, <strong>Président:</strong> Name)
    if (explicitContacts.length === 0) {
      for (let li = 0; li < ownedEls.length; li += 1) {
        if (checkBudget && (li & 63) === 0) checkBudget();
        const label = ownedEls[li]!;
        if (!CONTACT_LABEL_TAGS.has(label.localName) || label === nameSource) continue;
        if (label.firstElementChild?.nextElementSibling) continue;
        if (!isCompactContactElement(label, 128, 16)) continue;
        const rawLabel = (label.textContent ?? '').replace(/\s+/gu, ' ').trim();
        if (!rawLabel || rawLabel.length > 50) continue;
        const cleanLabel = rawLabel.replace(/[:\-–—\s]+$/u, '').trim();
        if (!isPlausibleRolePhrase(cleanLabel, companyName) || roleMentionsForeignEntity(cleanLabel, companyName)) continue;
        const val = readLabelValueText(label, node, owned);
        if (!val || val.length > 150) continue;
        addPersons(splitMultiPersonSlot(val, cleanLabel, companyName, false, cleanUnlabeledPersonName), label.parentElement ?? node);
      }
    }

    // 1b-iii) Inline "Role : Name", "Name – Role", "Name, Role", and multi-line paired Name + Role lines
    if (explicitContacts.length === 0) {
      extractUnlabeledContactsFromLineList(
        getUnlabeledLines(),
        companyName,
        companyForms,
        cardPersonalEmails,
        addPersons,
        node,
      );
    }
  } else if (getCardLines().includes(':')) {
    // Even when a primary labeled contact already exists (e.g. "Ansprechpartner: A"), also collect
    // explicit "ExecutiveRole: Person" lines (e.g. "Geschäftsführer: B") in the same card and deduplicate via addPersons.
    const lines = getUnlabeledLines();
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (line === QUOTE_BOUNDARY_SENTINEL || isPrecededByQuoteOrForeignIntro(lines, i)) continue;
      if (line.length < 6 || line.length > 150 || /@|https?:\/\/|www\./iu.test(line) || LINE_NOISE_OR_CHANNEL_RE.test(line)) continue;
      const colonIdx = line.indexOf(':');
      if (colonIdx < 3 || colonIdx > 55) continue;
      const left = line.slice(0, colonIdx).trim();
      const right = line.slice(colonIdx + 1).trim();
      if (!right || /^(?:no|nr|kat|daire|d|k|pk|tel|fax|mob|gsm|cep|mail|web|url)$/iu.test(left)) continue;
      if (isPlausibleRolePhrase(left, companyName) && !roleMentionsForeignEntity(left, companyName)) {
        addPersons(splitMultiPersonSlot(right, left, companyName, false, cleanUnlabeledPersonName), node);
      }
    }
  }

  // 3) Collect all card phones (excluding Fax rows/icons, never deleting valid Tel numbers that match Fax)
  const phones: ParsedPhoneItem[] = [];
  const seenPhoneKeys = new Set<string>();
  const pushPhone = (item: ParsedPhoneItem) => {
    const dedupeKey = item.value.replace(/\D/gu, '');
    if (!seenPhoneKeys.has(dedupeKey)) {
      seenPhoneKeys.add(dedupeKey);
      phones.push(item);
    }
  };

  // 3a) <a href="tel:..."> and links inside explicit .phone containers
  for (const anchor of ownedAnchors) {
    if (isFaxContext(anchor, node)) continue;
    const rawHref = (anchor.getAttribute('href') ?? '').trim().replace(/^["']+|["']+$/gu, '');
    const isTel = /^tel:/iu.test(rawHref);
    const inPhoneBox = !isTel && ancestorHasClass(anchor, node, (cls) => PHONE_BOX_CLASS_RE.test(cls));
    if (!isTel && !inPhoneBox) continue;
    if (/^(?:mailto:|https?:|javascript:|#)/iu.test(rawHref)) continue;

    const visibleText = (anchor.textContent ?? '').replace(/\s+/gu, ' ').trim();
    const fromVisible = parsePhoneField(visibleText, isTel, secretariat, allowNorthAmericaTollFree);
    if (fromVisible.length > 0) {
      for (const ph of fromVisible) pushPhone(ph);
    } else {
      for (const ph of parsePhoneField(rawHref, true, secretariat, allowNorthAmericaTollFree)) pushPhone(ph);
    }
  }

  // 3b) Table phone column & combined contact column (extract unlabeled non-Fax phones inside Kontakt / Contact cells)
  if (tableHeaders.length > 0) {
    tableHeaders.forEach((h, idx) => {
      if (FAX_LABEL_RE.test(h) || isMultilingualFaxLabel(h, true)) return;
      if (isPtOrBr && /^cep\s*[:\-–—]?$/iu.test(h)) return;
      const isPhoneCol = PHONE_LABEL_RE.test(h) || classifyDirectoryLabel(h, { tableHeader: true, pageLangHint: pageLang, pageTldCountryHint: pageTld }) === 'phone';
      const isCombinedCol = !isPhoneCol && COMBINED_CONTACT_COL_RE.test(h);
      if (!isPhoneCol && !isCombinedCol) return;
      const cell = rowCells[idx];
      if (!cell || !owned(cell)) return;
      if (isPhoneCol) {
        for (const ph of parsePhoneField(cell.textContent ?? '', true, secretariat, allowNorthAmericaTollFree)) pushPhone(ph);
      } else {
        const cellLines = buildCardTextForLabeledLines(cell, cardHasCfEmail, owned, false, checkBudget)
          .split('\n')
          .map((l) => l.replace(/\s+/gu, ' ').trim())
          .filter(Boolean);
        let inForeignBlock = false;
        for (const line of cellLines) {
          if (COMBINED_COL_FOREIGN_START_RE.test(line)) {
            inForeignBlock = true;
            continue;
          }
          if (inForeignBlock) continue;
          if (FAX_LABEL_RE.test(line) || /@|https?:\/\/|www\./iu.test(line)) continue;
          if (COMBINED_COL_NON_PHONE_LINE_RE.test(line)) continue;
          if (!/\d{3}/u.test(line)) continue;
          if (isPtOrBr && /^cep\b(?!\s*tel)/iu.test(line)) continue;
          const hasExplicitPhoneLabel =
            /^(?:phone|tel\.?(?:ephone|efon|efone|efoon|[ée]fono)?|t[ée]l\.?|gsm|cep|mobil(?:e)?|fone|emergency\s+line|hotline|call)\b/iu.test(line);
          const candidateText = line.replace(/^(?:emergency\s+line|hotline|call)(?:\s*[:.\-–—]\s*|\s*)/iu, '').trim();
          const looksLikePhone =
            hasExplicitPhoneLabel ||
            /^(?:\+|00)\s*\d/u.test(candidateText) ||
            /^0\d{2,4}[\s()-]\d{2,4}(?:[\s()-]\d{2,4})+$/u.test(candidateText) ||
            /^\(\d{2,5}\)\s*\d{2,4}[\s-]\d{2,4}/u.test(candidateText);
          if (!looksLikePhone) continue;
          for (const ph of parsePhoneField(candidateText, true, secretariat, allowNorthAmericaTollFree)) pushPhone(ph);
        }
      }
    });
  }

  // 3c) Phone icon items (e.g. <i class="icon-call"></i> ..., excluding fax icons)
  for (const icon of ownedEls) {
    const cls = icon.getAttribute('class') ?? '';
    if (!cls || !PHONE_ICON_CLASS_RE.test(cls)) continue;
    if (isFaxContext(icon, node)) continue;
    let host: Element | null = null;
    for (let cur: Element | null = icon.parentElement; cur && cur !== node; cur = cur.parentElement) {
      const t = cur.localName;
      if (t === 'li' || t === 'p' || t === 'div' || t === 'td' || t === 'dd') { host = cur; break; }
    }
    host ??= icon.parentElement;
    if (!host || host === node || !owned(host) || isFaxContext(host, node)) continue;
    for (const ph of parsePhoneField(host.textContent ?? '', true, secretariat, allowNorthAmericaTollFree)) pushPhone(ph);
  }

  // 3d) Labeled phone elements, 2-cell KV <td> & inline multilingual labeled lines ("Tel: ...", "Tlf. ...", "Telefon: ...", excluding Fax)
  for (let li = 0; li < ownedEls.length; li += 1) {
    if (checkBudget && (li & 63) === 0) checkBudget();
    const label = ownedEls[li]!;
    const isKvTd = label.localName === 'td' && node.localName !== 'tr' && label.parentElement?.children.length === 2 && label.parentElement.firstElementChild === label;
    if (!CONTACT_LABEL_TAGS.has(label.localName) && !isKvTd) continue;
    if (label.firstElementChild?.nextElementSibling && !isKvTd) continue;
    if (!isCompactContactElement(label, 128, 16)) continue;
    if (isFaxContext(label, node)) continue;
    const rawTxt = (label.textContent ?? '').replace(/\s+/gu, ' ').trim();
    const txt = foldLabelForMatch(rawTxt);
    if (FAX_LABEL_RE.test(txt) || isMultilingualFaxLabel(rawTxt)) continue;
    if (isPtOrBr && /^cep\s*[:\-–—]?$/iu.test(txt)) continue;
    if (PHONE_LABEL_RE.test(txt) || classifyDirectoryLabel(rawTxt, { pageLangHint: pageLang, pageTldCountryHint: pageTld }) === 'phone') {
      const val = isKvTd
        ? (label.nextElementSibling && owned(label.nextElementSibling) ? (label.nextElementSibling.textContent ?? '').trim() : undefined)
        : readLabelValueText(label, node, owned);
      if (val) for (const ph of parsePhoneField(val, true, secretariat, allowNorthAmericaTollFree)) pushPhone(ph);
    }
  }
  if (/(?:phone|tel|t[ée]l|tlf|tfn|puh|mob|gsm|cep|telefon|fone|direkt|switchboard|santral|kom|電話|전화|电话|(?<![\p{L}])t)\s*(?:\.\s*)?[:：]/iu.test(getCardLines())) {
    for (const f of getInlineMultilingualFields()) {
      if (f.kind === 'phone') {
        for (const ph of parsePhoneField(f.value, true, secretariat, allowNorthAmericaTollFree)) pushPhone(ph);
      }
    }
  }
  if (/(?:(?:phone|tel|t[ée]l|tlf|tfn|puh|gsm|cep|mobil|switchboard|santral|fone|secondary|toll(?:\s*-\s*|\s*)free)[^\n:]{0,12}(?:[:.\-–—]|\s[\d(+])|(?:^|[\n;|•·])\s*t\s+\+\d)/imu.test(getFoldedLines())) {
    INLINE_PHONE_LINE_RE.lastIndex = 0;
    for (const m of getCardLines().matchAll(INLINE_PHONE_LINE_RE)) {
      const matchedHead = m[0]!;
      const isBareCep = /^[\n;|•·\s]*cep(?:\s*[:.\-–—]|\s+[\d(+])/iu.test(matchedHead) && !/^[\n;|•·\s]*cep\s*tel/iu.test(matchedHead);
      if (isBareCep && (isPtOrBr || /^\d{2}\.?\d{3}-\d{3}(?!\d)/u.test(m[1]!.trim()))) continue;
      // Truncate before any same-line Fax label (including glued digit+Fax) so "Tel: ...Fax: ..." never leaks fax numbers into phone
      const beforeFax = m[1]!.split(/(?:\b|(?<=\d))(?:fax|telefax|faks|t[ée]l[ée]copie|faksi|belgege[çc]er)\b/iu)[0] ?? '';
      for (const ph of parsePhoneField(beforeFax, true, secretariat, allowNorthAmericaTollFree)) pushPhone(ph);
    }
  }
  // Standalone formatted phone line in compact owned elements (non-table cards only, guarded against foreign-entity blocks):
  // covers international "+34 915550100", French 10-digit "01 42 55 01 01" / "0800 555 000", and SVG-accompanied 9-digit phones ("210 555 123").
  if (node.localName !== 'tr' && phones.length === 0) {
    const linesForPhone = getUnlabeledLines();
    let inForeignPhoneBlock = false;
    for (let li = 0; li < linesForPhone.length; li += 1) {
      const trimmed = linesForPhone[li]!;
      if (trimmed === QUOTE_BOUNDARY_SENTINEL) { inForeignPhoneBlock = false; continue; }
      if (COMBINED_COL_FOREIGN_START_RE.test(trimmed)) { inForeignPhoneBlock = true; continue; }
      if (inForeignPhoneBlock || isPrecededByQuoteOrForeignIntro(linesForPhone, li)) continue;
      if (FAX_LABEL_RE.test(trimmed)) continue;
      const isStandaloneIntl = /^\+\d{1,3}[\s.-]?\(?\d{1,4}\)?[\s.-]?\d[\d\s.-]{5,15}$/u.test(trimmed);
      const isFrPage = pageLang.startsWith('fr') || /\.fr(?:[/:]|$)/iu.test(pageUrl);
      const isStandaloneFr =
        /^(?:0[1-9](?:[\s.-]\d{2}){4}|0800[\s.-]\d{3}[\s.-]\d{3})$/u.test(trimmed) ||
        (isFrPage && /^0[1-9]\d{8}$/u.test(trimmed));
      const isStandaloneSpaced9 =
        /^\d{3}\s\d{3}\s\d{3}$/u.test(trimmed) &&
        (pageLang.startsWith('pt') || pageLang.startsWith('es') || pageLang.startsWith('pl') || /\.(?:pt|es|pl)(?:[/:]|$)/iu.test(pageUrl));
      if (isStandaloneIntl || isStandaloneFr || isStandaloneSpaced9) {
        for (const ph of parsePhoneField(trimmed, true, secretariat, allowNorthAmericaTollFree)) pushPhone(ph);
      }
    }
  }

  // 3e) Role-less high-confidence unlabeled person anchors (only when no contacts found yet)
  if (explicitContacts.length === 0) {
    const unlabeledLines = getUnlabeledLines();

    // 3e-i) Standalone honorific-prefixed person line (require common given name & reject post-quote / third-party brand lines)
    for (let li = 0; li < unlabeledLines.length; li += 1) {
      const line = unlabeledLines[li]!;
      if (line === QUOTE_BOUNDARY_SENTINEL || isPrecededByQuoteOrForeignIntro(unlabeledLines, li)) continue;
      if (!UNLABELED_HONORIFIC_PREFIX_RE.test(line)) continue;
      if (STREET_OR_POSTCODE_LINE_HINT_RE.test(line) || LINE_NOISE_OR_CHANNEL_RE.test(line)) continue;
      const person = cleanUnlabeledPersonName(line, companyName, false, {
        requireGivenName: true,
        requireNoCompanyOverlap: true,
      });
      if (person) addPersons([person], node);
    }

    // 3e-ii) Bare person line corroborated by a matching non-role email in the same card
    if (explicitContacts.length === 0 && cardPersonalEmails.length > 0) {
      for (let li = 0; li < unlabeledLines.length; li += 1) {
        const line = unlabeledLines[li]!;
        if (line === QUOTE_BOUNDARY_SENTINEL || isPrecededByQuoteOrForeignIntro(unlabeledLines, li)) continue;
        if (line.length < 4 || line.length > 65 || STREET_OR_POSTCODE_LINE_HINT_RE.test(line) || LINE_NOISE_OR_CHANNEL_RE.test(line)) {
          continue;
        }
        const person = cleanUnlabeledPersonName(line, companyName, false);
        if (
          person &&
          cardPersonalEmails.some(
            (e) =>
              emailMatchesPerson(e, person.fullName, companyForms, false) ||
              emailMatchesPersonV5(e, person.fullName, companyName),
          )
        ) {
          addPersons([person], node);
        }
      }
    }

    // 3e-iii) Contact-details block sandwiched bare name (between company line and street/postcode line, guarded by common given name)
    if (explicitContacts.length === 0) {
      for (let oi = 0; oi < ownedEls.length; oi += 1) {
        if (checkBudget && (oi & 31) === 0) checkBudget();
        const el = ownedEls[oi]!;
        const tag = el.localName;
        if (tag !== 'p' && tag !== 'div' && tag !== 'li' && tag !== 'dd' && tag !== 'td') continue;
        // Skip deep single-child wrappers and oversized subtrees in O(1) so pathological nesting never explodes
        if (tag === 'div' && el.children.length === 1 && el.firstElementChild?.localName === 'div') continue;
        if (!isCompactContactElement(el, 600, 64)) continue;
        const blockLines = buildCardTextForLabeledLines(el, cardHasCfEmail, owned, true, checkBudget)
          .split('\n')
          .map((l) => l.replace(/\s+/gu, ' ').trim())
          .filter(Boolean);
        if (blockLines.length < 4 || blockLines.length > 10 || !CONTACT_BLOCK_HEADER_RE.test(blockLines[0]!)) {
          continue;
        }
        for (let i = 1; i < blockLines.length - 1; i += 1) {
          const cand = blockLines[i]!;
          const next = blockLines[i + 1]!;
          if (!STREET_OR_POSTCODE_LINE_HINT_RE.test(next)) continue;
          if (STREET_OR_POSTCODE_LINE_HINT_RE.test(cand) || LINE_NOISE_OR_CHANNEL_RE.test(cand)) continue;
          const person = cleanUnlabeledPersonName(cand, companyName, false, {
            requireGivenName: true,
            requireNoCompanyOverlap: true,
          });
          if (person) {
            addPersons([person], el);
            break;
          }
        }
        if (explicitContacts.length > 0) break;
      }
    }
  }

  // 4) Pair emails & phones to contacts vs company channels (Rules 4 & 5)
  const channels: DirectoryCardChannel[] = [];
  const pendingEmailContacts: DirectoryCardContact[] = [];

  for (const email of emails) {
    // v3 whole-word rule takes priority over v5
    const v3Matches = explicitContacts.filter((c) =>
      emailMatchesPerson(email, c.fullName, companyForms, false),
    );
    if (v3Matches.length === 1) {
      if (!v3Matches[0]!.email) {
        v3Matches[0]!.email = email;
        continue;
      }
      channels.push({ channel: 'email', value: email });
      continue;
    }
    if (v3Matches.length >= 2) {
      channels.push({ channel: 'email', value: email });
      continue;
    }

    // v5 rule: attribute iff EXACTLY ONE named contact on the card matches (single- or multi-person cards)
    const v5Matches = explicitContacts.filter((c) =>
      emailMatchesPersonV5(email, c.fullName, companyName),
    );
    if (v5Matches.length === 1) {
      if (!v5Matches[0]!.email) {
        v5Matches[0]!.email = email;
        continue;
      }
      channels.push({ channel: 'email', value: email });
      continue;
    }

    if (v5Matches.length === 0) {
      const inferredName = inferNameFromPersonalEmail(email);
      if (inferredName) {
        pendingEmailContacts.push({
          fullName: inferredName,
          email,
          identityReview: 'PENDING',
        });
        continue;
      }
    }
    channels.push({ channel: 'email', value: email });
  }

  const cardCountryHint = phones.map((p) => p.countryHint).find(Boolean) ?? (pageTld.length === 2 ? pageTld : undefined);
  const ordinaryPhones = phones.filter((p) => !p.isHotline && !p.isMultiLine);
  const channelPhones = phones.filter((p) => p.isHotline || p.isMultiLine);
  for (const ph of channelPhones) {
    const parsedMeta = parsePhoneWithMetadata(
      ph.phoneExt ? `${ph.value} ext. ${ph.phoneExt}` : ph.value,
      { countryHint: ph.countryHint ?? cardCountryHint },
    );
    channels.push({
      channel: 'phone',
      value: ph.value,
      ...(parsedMeta ? { phoneType: parsedMeta.phoneType } : {}),
      ...(ph.phoneExt ? { phoneExt: ph.phoneExt } : {}),
    });
  }

  if (explicitContacts.length === 1 && ordinaryPhones.length === 1) {
    const ph = ordinaryPhones[0]!;
    const parsedMeta = parsePhoneWithMetadata(
      ph.phoneExt ? `${ph.value} ext. ${ph.phoneExt}` : ph.value,
      { countryHint: ph.countryHint ?? cardCountryHint, stripSwitchboardExt: true },
    );
    explicitContacts[0]!.phone = parsedMeta?.e164 ?? ph.value;
    if (parsedMeta) explicitContacts[0]!.phoneType = parsedMeta.phoneType;
    if (parsedMeta?.phoneExt ?? ph.phoneExt) {
      explicitContacts[0]!.phoneExt = parsedMeta?.phoneExt ?? ph.phoneExt;
    }
  } else {
    for (const ph of ordinaryPhones) {
      const parsedMeta = parsePhoneWithMetadata(
        ph.phoneExt ? `${ph.value} ext. ${ph.phoneExt}` : ph.value,
        { countryHint: ph.countryHint ?? cardCountryHint },
      );
      channels.push({
        channel: 'phone',
        value: ph.value,
        ...(parsedMeta ? { phoneType: parsedMeta.phoneType } : {}),
        ...(ph.phoneExt ? { phoneExt: ph.phoneExt } : {}),
      });
    }
  }

  // PR-2（含 B5 / M6 返修）：名录卡片内的 WhatsApp、职业主页与公司级社媒/区域 IM 归属规则：
  //  1) 位于某位联系人专属子容器（c.container !== node）内的 WhatsApp / IM / 领英 / XING → 严格归属该人（支持多人卡各自归属）；
  //  2) 与某位联系人姓名位于同一行的 WhatsApp / IM → 仅当唯一命中该人且无公司标签时归属该人；
  //  3) 扁平单人/无人卡（不在人员子容器、不与人名同行、本行无人员上下文）→ WhatsApp / IM 默认进公司渠道（M6）；
  //  4) 扁平多人卡或任何带人员姓名/职位上下文却归属不清的 WhatsApp / IM → 宁可丢弃，绝不写进公司渠道（B5）。
  const seenExtraChannels = new Set<string>(
    channels.map((ch) => `${ch.channel}:${ch.value.toLowerCase()}`),
  );
  const pushCardChannel = (ch: DirectoryCardChannel) => {
    const k = `${ch.channel}:${ch.channel === 'youtube' ? ch.value : ch.value.toLowerCase()}`;
    if (seenExtraChannels.has(k)) return;
    seenExtraChannels.add(k);
    channels.push(ch);
  };
  const COMPANY_WA_EXPLICIT_RE =
    /\b(?:company|corporate|office|sales|ventas|atenci[óo]n|soporte|support|oficina|empresa|hotline|general)\s+(?:whats\s*app|wechat|telegram|line|zalo|viber|kakao)|\b(?:whats\s*app|wechat|telegram|line|zalo|viber|kakao)\s+(?:company|corporate|office|sales|ventas|atenci[óo]n|soporte|support|oficina|empresa|general|oficial|official)\b/iu;

  const findSubContainerOwner = (el: Element): (typeof explicitContacts)[number] | undefined => {
    const matching = explicitContacts.filter(
      (c) => c.container && c.container !== node && c.container.contains(el),
    );
    return matching.length === 1 ? matching[0] : undefined;
  };
  const isInsideAnyPersonSubBlock = (el: Element): boolean => {
    for (let cur: Element | null = el; cur && cur !== node; cur = cur.parentElement) {
      const cls = cur.getAttribute('class') ?? '';
      if (
        (cls && PERSON_BLOCK_CLASS_RE.test(cls)) ||
        cur.getAttribute('itemprop') === 'employee' ||
        (cur.getAttribute('itemtype') ?? '').endsWith('/Person')
      ) {
        return true;
      }
    }
    return false;
  };
  const attachImPointToContact = (
    contact: (typeof explicitContacts)[number],
    type: PersonAdditionalPointType,
    value: string,
  ) => {
    const k = `${type}:${value.toLowerCase()}`;
    if (!contact.additionalPoints) contact.additionalPoints = [];
    if (!contact.additionalPoints.some((p) => `${p.type}:${p.value.toLowerCase()}` === k)) {
      contact.additionalPoints.push({ type, value });
    }
  };
  const normContactNameForLine = (s: string) =>
    s
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/gu, '')
      .toLowerCase()
      .replace(/\s+/gu, ' ')
      .trim();

  const singleContact = explicitContacts.length === 1 ? explicitContacts[0] : undefined;
  const subContainerConsumedWa = new Set<string>();
  const subContainerConsumedIm = new Set<string>();

  for (const anchor of ownedAnchors) {
    const rawHref = (anchor.getAttribute('href') ?? '').trim();
    if (!rawHref || rawHref.startsWith('#') || /^(?:mailto|tel|callto|javascript):/iu.test(rawHref)) {
      continue;
    }
    let resolvedHref = rawHref;
    if (!/^(?:whatsapp|tg|viber):/iu.test(rawHref)) {
      try {
        resolvedHref = new URL(rawHref, pageUrl).href;
      } catch {
        continue;
      }
    }
    if (isShareOrActionSocialUrl(resolvedHref)) continue;

    const ownerContact = findSubContainerOwner(anchor);
    const targetPersonalContact = ownerContact ?? singleContact;
    if (targetPersonalContact) {
      const personalSocial = classifyPersonalSocialOrImUrl(resolvedHref, {
        allowOwnSiteEntertainment: false,
        countryHint: cardCountryHint,
      });
      if (personalSocial?.type === 'linkedin' && !targetPersonalContact.linkedin) {
        targetPersonalContact.linkedin = personalSocial.value;
        continue;
      }
      if (personalSocial?.type === 'xing' && !targetPersonalContact.xing) {
        targetPersonalContact.xing = personalSocial.value;
        continue;
      }
    }

    const companySocial = classifyCompanyChannelUrl(resolvedHref, {
      countryHint: cardCountryHint,
    });
    if (companySocial) {
      const isMessaging =
        companySocial.channel === 'whatsapp' ||
        companySocial.channel === 'wechat' ||
        companySocial.channel === 'telegram' ||
        companySocial.channel === 'line' ||
        companySocial.channel === 'zalo' ||
        companySocial.channel === 'viber' ||
        companySocial.channel === 'kakao';

      if (isMessaging && ownerContact) {
        if (companySocial.channel === 'whatsapp') {
          if (!ownerContact.whatsapp) ownerContact.whatsapp = companySocial.value;
          subContainerConsumedWa.add(companySocial.value.toLowerCase());
        } else {
          attachImPointToContact(ownerContact, companySocial.channel, companySocial.value);
          subContainerConsumedIm.add(`${companySocial.channel}:${companySocial.value.toLowerCase()}`);
        }
        continue;
      }
      if (isMessaging) {
        // 检查锚点所在子块是否处于未成卡人员子块或含人员上下文（B5 防个人号进公司渠道）
        const parentBlockText =
          anchor.parentElement && anchor.parentElement !== node
            ? (anchor.parentElement.textContent ?? '').replace(/\s+/gu, ' ').trim()
            : '';
        if (
          isInsideAnyPersonSubBlock(anchor) ||
          (parentBlockText && parentBlockText.length <= 240 && lineHasPersonContext(parentBlockText))
        ) {
          if (companySocial.channel === 'whatsapp') {
            subContainerConsumedWa.add(companySocial.value.toLowerCase());
          } else {
            subContainerConsumedIm.add(`${companySocial.channel}:${companySocial.value.toLowerCase()}`);
          }
          continue;
        }
        if (explicitContacts.length >= 2 && !COMPANY_WA_EXPLICIT_RE.test(parentBlockText)) {
          // 扁平多人卡归属不清 → 丢弃，不进公司渠道
          continue;
        }
      }
      pushCardChannel({
        channel: companySocial.channel,
        value: companySocial.value,
        subjectVerified: !companySocial.ambiguousSubject,
      });
    }
  }

  // 先对每个拥有独立子容器的联系人抽取其子容器内文本 WhatsApp / IM（支持多人卡各自归属）
  for (const contact of explicitContacts) {
    if (!contact.container || contact.container === node) continue;
    const subText = (contact.container.textContent ?? '').replace(/\s+/gu, ' ').trim();
    if (!subText) continue;
    for (const waHit of extractExplicitWhatsAppFromText(subText, cardCountryHint)) {
      if (!COMPANY_WA_EXPLICIT_RE.test(subText)) {
        if (!contact.whatsapp) contact.whatsapp = waHit.value;
        subContainerConsumedWa.add(waHit.value.toLowerCase());
      }
    }
    for (const im of extractTextImHandles(subText, { countryHint: cardCountryHint })) {
      attachImPointToContact(contact, im.channel, im.value);
      subContainerConsumedIm.add(`${im.channel}:${im.value.toLowerCase()}`);
    }
  }

  // 按行扫描整卡文本 WhatsApp 与 IM（M6：扁平卡默认进公司，仅人员子容器内或与人名同行才挂人；B5：多人/人名行归属不清丢弃）
  const cardLinesArr = getCardLines()
    .split(/\r?\n/u)
    .map((l) => l.replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
  const personNameLineCount = cardLinesArr.filter((l) => hasBroadPersonNameInText(l)).length;
  const isFlatMultiPersonCard = explicitContacts.length >= 2 || personNameLineCount >= 2;

  for (const line of cardLinesArr) {
    const lineNorm = normContactNameForLine(line);
    const sameLineOwners = explicitContacts.filter((c) => {
      const cname = normContactNameForLine(c.fullName);
      return cname.length >= 3 && lineNorm.includes(cname);
    });
    const lineHasPerson = lineHasPersonContext(line);
    const lineIsExplicitCompany = COMPANY_WA_EXPLICIT_RE.test(line);

    for (const waHit of extractExplicitWhatsAppFromText(line, cardCountryHint)) {
      if (subContainerConsumedWa.has(waHit.value.toLowerCase())) continue;
      if (sameLineOwners.length === 1 && !lineIsExplicitCompany) {
        if (!sameLineOwners[0]!.whatsapp) sameLineOwners[0]!.whatsapp = waHit.value;
        continue;
      }
      if (lineHasPerson && !lineIsExplicitCompany) {
        // 行内含自然人名或职位词但无法唯一归属 → 丢弃，绝不写进公司渠道（B5）
        continue;
      }
      if (isFlatMultiPersonCard && !lineIsExplicitCompany) {
        // 扁平多人卡归属不清 → 丢弃（B5）
        continue;
      }
      // 扁平单人/无人卡且未与人名同行 → 默认进公司渠道（M6）
      pushCardChannel({ channel: 'whatsapp', value: waHit.value, subjectVerified: true });
    }

    for (const im of extractTextImHandles(line, { countryHint: cardCountryHint })) {
      const imKey = `${im.channel}:${im.value.toLowerCase()}`;
      if (subContainerConsumedIm.has(imKey)) continue;
      if (sameLineOwners.length === 1 && !lineIsExplicitCompany) {
        attachImPointToContact(sameLineOwners[0]!, im.channel, im.value);
        continue;
      }
      if (lineHasPerson && !lineIsExplicitCompany) {
        continue;
      }
      if (isFlatMultiPersonCard && !lineIsExplicitCompany) {
        continue;
      }
      pushCardChannel({ channel: im.channel, value: im.value, subjectVerified: true });
    }
  }

  const finalContacts: DirectoryCardContact[] = [
    ...explicitContacts.map(({ fullName, title, email, phone, phoneType, phoneExt, whatsapp, linkedin, xing, additionalPoints }) => ({
      fullName,
      ...(title ? { title } : {}),
      ...(email ? { email } : {}),
      ...(phone ? { phone } : {}),
      ...(phone && phoneType ? { phoneType } : {}),
      ...(phone && phoneExt ? { phoneExt } : {}),
      ...(whatsapp ? { whatsapp } : {}),
      ...(linkedin ? { linkedin } : {}),
      ...(xing ? { xing } : {}),
      ...(additionalPoints?.length ? { additionalPoints } : {}),
    })),
    ...pendingEmailContacts,
  ];

  // 5) Extract same-site detail_url from owned <a href> anchors
  let detailUrl: string | undefined;
  const pageBaseHost = /^https:\/\/([A-Za-z0-9.-]+)(?::443)?(?:\/|\?|$)/u.exec(pageUrl)?.[1]?.toLowerCase().replace(/^www\./u, '');
  const detailCandidates: Array<{ url: string; priority: number }> = [];
  for (const anchor of ownedAnchors) {
    const rawHref = (anchor.getAttribute('href') ?? '').trim();
    if (!rawHref || /^(?:mailto|tel|callto|sms|whatsapp|javascript|#):|^http:\/\//iu.test(rawHref) || rawHref.startsWith('#') || /\/cdn-cgi\/l\/email-protection/iu.test(rawHref)) {
      continue;
    }
    if (pageBaseHost && /^https?:\/\//iu.test(rawHref) && !rawHref.toLowerCase().includes(pageBaseHost)) {
      continue;
    }
    const validUrl = validateDirectoryDetailUrl(rawHref, pageUrl);
    if (!validUrl) continue;
    // Skip obvious taxonomy/filter/pagination links
    const validPathname = new URL(validUrl).pathname;
    if (/\/(?:category|categories|tag|tags|sector|sectors|page|filter)\b/iu.test(validPathname)) {
      continue;
    }
    const label = (anchor.textContent ?? '').replace(/\s+/gu, ' ').trim();
    const directNameMatch =
      anchor === nameSource ||
      Boolean(nameSource && (anchor.contains(nameSource) || (nameSource.contains(anchor) && label === companyName)));
    const matchesName = directNameMatch || (Boolean(label) && Boolean(getCompanyNorm()) && normalizeCompanyName(label) === getCompanyNorm());
    const isProfilePath = !matchesName && /\/(?:members?|mitglieder|uyeler(?:imiz)?|associados|leden|directory|profile|company|empresa|firma)\//iu.test(
      validPathname,
    );
    const isProfileLabel = !matchesName && !isProfilePath && /^(?:view\s+profile|profile|member\s+profile|details?|more\s+details|read\s+more|mehr\s+erfahren|detay(?:lar)?|ver\s+perfil)$/iu.test(
      label,
    );
    if (matchesName) detailCandidates.push({ url: validUrl, priority: 1 });
    else if (isProfilePath || isProfileLabel) detailCandidates.push({ url: validUrl, priority: 2 });
  }
  detailCandidates.sort((a, b) => a.priority - b.priority);
  const uniqueDetailUrls = [...new Set(detailCandidates.map((d) => d.url))];
  if (uniqueDetailUrls.length === 1) {
    detailUrl = uniqueDetailUrls[0];
  } else if (detailCandidates[0]?.priority === 1) {
    const p1 = [...new Set(detailCandidates.filter((d) => d.priority === 1).map((d) => d.url))];
    if (p1.length === 1) detailUrl = p1[0];
  }

  const phoneCountryHint = phones.map((p) => p.countryHint).find(Boolean);

  // Enforce anomaly cap of 50 without silent truncation (§7.3.3)
  if (finalContacts.length > MAX_DIRECTORY_CARD_CONTACTS) {
    return { contacts: [], channels: [], phoneCountryHint, ownedElements: ownedEls, rejection: 'detail.contact_cap_exceeded' };
  }
  if (channels.length > MAX_DIRECTORY_CARD_CHANNELS) {
    return { contacts: [], channels: [], phoneCountryHint, ownedElements: ownedEls, rejection: 'detail.channel_cap_exceeded' };
  }

  return {
    contacts: finalContacts,
    channels,
    ownedElements: ownedEls,
    ...(detailUrl ? { detailUrl } : {}),
    ...(phoneCountryHint ? { phoneCountryHint } : {}),
  };
}

const ISO_DIAL_PREFIX: Readonly<Record<string, string>> = {
  GB: '44', DE: '49', TR: '90', BR: '55', AU: '61', CA: '1', US: '1',
  NL: '31', BE: '32', FR: '33', ES: '34', IT: '39', AT: '43', CH: '41',
  IE: '353', SG: '65', TW: '886', PL: '48', PT: '351', SE: '46', NO: '47', DK: '45',
};

const DETAIL_MAX_WINDOW_MS = 14 * 86_400_000;
const DIRECTORY_MODEL_VERIFIED_PARSER_VERSION = 'directory-listing-model-verified/v1';

function isStageableDirectoryCardTrace(
  record: ProviderCompanyRecord | undefined,
  trace: DirectoryCardTrace | undefined,
): trace is DirectoryCardTrace & { readonly card: NonNullable<DirectoryCardTrace['card']> } {
  if (!record || !trace?.card || trace.card.detailRejection) return false;
  if (trace.method === 'deterministic') return true;
  return (
    trace.method === 'model' &&
    record.provenance?.parserVersion === DIRECTORY_MODEL_VERIFIED_PARSER_VERSION
  );
}

export function candidateE164Phones(raw: string, countryIso?: string): string[] {
  const out = new Set<string>();
  const direct = canonicalizeSuppressionValue('phone', raw);
  if (direct) out.add(direct);
  const cc = countryIso ? ISO_DIAL_PREFIX[countryIso.toUpperCase()] : undefined;
  if (cc && !raw.trim().startsWith('+') && !raw.trim().startsWith('00')) {
    const digits = raw.replace(/\D/gu, '');
    const national = digits.startsWith('0') && countryIso !== 'IT' ? digits.slice(1) : digits;
    if (national.length >= 6 && national.length + cc.length <= 15) {
      const withCc = canonicalizeSuppressionValue('phone', `+${cc}${national}`);
      if (withCc) out.add(withCc);
    }
  }
  return [...out];
}

export async function prepareDirectoryCardDetailBatch(
  tx: Prisma.TransactionClient,
  args: {
    workspaceId: string;
    runId: string;
    operationId: string;
    records: readonly ProviderCompanyRecord[];
    observations?: readonly DiscoveryProviderResultItem[];
    traces?: readonly (DirectoryCardTrace | undefined)[];
    dispositions: readonly RawResultDisposition[];
    acceptedIndexes: ReadonlySet<number>;
    pages: readonly DirectoryPageReceipt[];
    sourceAllowed: (url: string) => boolean;
    retentionDaysFor: (url: string) => number | undefined;
  },
): Promise<Prisma.DirectoryCardDetailCreateManyInput[]> {
  if (!args.records.length || !args.traces?.length) return [];

  const items: readonly DiscoveryProviderResultItem[] =
    args.observations ??
    args.records.map((_, recordIndex) => ({ requestOrdinal: 1, requestRank: recordIndex + 1, recordIndex }));
  const hasAnyPiiCandidates = items.some((item) => {
    const idx = item.recordIndex;
    if (idx === undefined || !args.acceptedIndexes.has(idx)) return false;
    const record = args.records[idx];
    const trace = args.traces?.[idx];
    return Boolean(
      isStageableDirectoryCardTrace(record, trace) &&
      ((trace.card.contacts?.length ?? 0) > 0 || (trace.card.channels?.length ?? 0) > 0),
    );
  });

  let suppressedDomains = new Set<string>();

  if (hasAnyPiiCandidates) {
    await lockWorkspaceSuppressionPolicy(tx, args.workspaceId);
    const suppressions = await tx.suppressionRecord.findMany({
      where: {
        type: 'domain',
        revokedAt: null,
      },
      select: { value: true },
    });
    suppressedDomains = canonicalizeSuppressionValues(
      'domain',
      suppressions.map((r) => r.value),
    );
  }

  const [{ now: dbNow }] = await tx.$queryRaw<[{ now: Date }]>`SELECT statement_timestamp() AS now`;
  const stagedRows: Prisma.DirectoryCardDetailCreateManyInput[] = [];
  const stagedRawIds = new Set<string>();

  for (const item of items) {
    const idx = item.recordIndex;
    if (idx === undefined) continue;
    const record = args.records[idx];
    const trace = args.traces[idx];
    const disposition = args.dispositions[idx];
    if (!isStageableDirectoryCardTrace(record, trace)) continue;
    if (!disposition?.rawRecordId || (disposition.failedClauses?.length ?? 0) > 0 || !args.acceptedIndexes.has(idx)) {
      continue;
    }

    const page = args.pages.find((p) => p.ordinal === trace.pageOrdinal);
    const projectionCard = page?.listingProjection?.cards.find((c) => c.key === trace.card!.key);
    const pageUrl = page?.canonicalUrl || page?.url || record.provenance?.sourceUrl;
    if (!page || !projectionCard || !pageUrl || !args.sourceAllowed(pageUrl)) continue;

    // 单邮箱/电话/WhatsApp 禁联只拦发信和联系，不拦名录卡片暂存收录；仍拦域名级禁联。
    const filteredContacts = (trace.card.contacts ?? []).filter((contact) => {
      if (contact.email) {
        const email = canonicalizeSuppressionValue('email', contact.email);
        const emailDom = email ? canonicalizeSuppressionValue('domain', email.split('@')[1]) : null;
        if (!email || (emailDom !== null && suppressedDomains.has(emailDom))) {
          return false;
        }
      }
      return true;
    });

    const filteredChannels = (trace.card.channels ?? []).filter((ch) => {
      if (ch.channel === 'email') {
        const email = canonicalizeSuppressionValue('email', ch.value);
        const emailDom = email ? canonicalizeSuppressionValue('domain', email.split('@')[1]) : null;
        return Boolean(email && (emailDom === null || !suppressedDomains.has(emailDom)));
      }
      return true;
    });

    const rawSourceUrl = record.provenance?.sourceUrl ?? pageUrl;
    const detailUrl = validateDirectoryDetailUrl(trace.card.detailUrl, rawSourceUrl) ?? null;
    const addressJson = trace.card.address ? (readDirectoryAddress(trace.card.address) ?? null) : null;
    const hasContactsPayload = filteredContacts.length > 0 || filteredChannels.length > 0;
    const contactsCiphertext = hasContactsPayload
      ? encryptDirectoryCardContacts({ contacts: filteredContacts, channels: filteredChannels }, args.workspaceId)
      : null;

    if (contactsCiphertext && Buffer.byteLength(contactsCiphertext, 'utf8') > MAX_DIRECTORY_CARD_CIPHERTEXT_BYTES) {
      (page.cardRejections ??= []).push({
        ordinal: item.requestRank,
        cardKey: trace.card.key,
        clause: 'detail.ciphertext_too_large',
      });
      continue;
    }

    if (!detailUrl && !addressJson && !contactsCiphertext) continue;

    const detailDigest = computeDirectoryCardDetailDigest({
      cardKey: trace.card.key,
      detailUrl,
      addressJson,
      contactsCiphertext,
      contactCount: filteredContacts.length,
      channelCount: filteredChannels.length,
    });
    projectionCard.detailDigest = detailDigest;

    if (disposition.rawInserted && !stagedRawIds.has(disposition.rawRecordId)) {
      stagedRawIds.add(disposition.rawRecordId);
      const retentionDays = Math.min(14, Math.max(1, args.retentionDaysFor(pageUrl) ?? 14));
      const maxWindow = dbNow.getTime() + DETAIL_MAX_WINDOW_MS - 1_000;
      const desiredExpiry = Math.min(
        dbNow.getTime() + retentionDays * 86_400_000 - 1_000,
        disposition.expiresAt ? disposition.expiresAt.getTime() : maxWindow,
        maxWindow,
      );
      const expiresAt = new Date(Math.max(dbNow.getTime() + 60_000, desiredExpiry));
      stagedRows.push({
        workspaceId: args.workspaceId,
        rawRecordId: disposition.rawRecordId,
        runId: args.runId,
        directoryQueryOperationId: args.operationId,
        cardKey: trace.card.key,
        detailUrl,
        ...(addressJson ? { addressJson: addressJson as unknown as Prisma.InputJsonValue } : {}),
        contactsCiphertext,
        contactCount: filteredContacts.length,
        channelCount: filteredChannels.length,
        detailDigest,
        expiresAt,
      });
    }
  }

  return stagedRows;
}
