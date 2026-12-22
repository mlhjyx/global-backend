import { parseHTML } from 'linkedom';
import { cleanEmail, cleanPhone } from '../../acquisition/clean';
import { extractPublicContacts } from '../../adapters/contact-extractor';
import { classifyContactBuyingRole } from '../../enrichment/buying-committee';
import { personNameParts } from '../../enrichment/finders/email-enrichment-provider';
import {
  classifyContactEmail,
  isBusinessRoleMailbox,
  isCompanyRoleAlias,
  isRecruitmentMailbox,
} from '../contact-classifier';
import { decodeObfuscatedEmails } from '../email-deobfuscation';
import { normalizeCompanyName } from '../identity';
import { isCompanyWebsitePageUrl } from '../impressum/find-legal-pages';
import { normalizePhone, stripHtml } from '../impressum/impressum-extract';
import { extractStatutoryDirectorsFromHtml } from '../impressum/statutory-director-extract';
import { canonicalizeSuppressionValue } from '../suppression-value';
import type { ContactPhoneType } from '../contact-channel-types';
import type { NumberLabelStatus, NumberPageLocation } from '../number-attribution';
import {
  classifyPersonalSocialOrImUrl,
  extractEligibleJsonLdPersonNodesFromHtml,
  extractExplicitWhatsAppFromText,
  extractStructuredChannelsAndPeopleFromHtml,
  extractWhatsappFromUrl,
  parsePhoneWithMetadata,
  type PersonAdditionalPointType,
  type StructuredPersonPhone,
} from '../shared-contact-channel-extractor';
import type { PageContactExtractionOutcome } from '../page-person-contact-model-extractor';
import {
  enforceWhitelistFallbackContacts,
  hasInPagePersonChannelConflict,
  normEvalName,
} from '../page-person-contact-verifier';
import { cleanPersonName, looksLikeOrganizationName } from './contact-extraction';
import { isJunkContactCandidate, isPlaceholderContact } from './contact-quality-filter';
import { hasRoleEvidence } from './social-role-lexicon';
import { cleanDiscoveredContactTitle, extractStructuredTeamPageText } from './team-context-title';

/**
 * 官网个人邮箱归属与反推纯逻辑（PR-3，零外部调用、无数据库迁移）：
 *  - 分层判定（v3 整词优先于 v5，严格互斥不取并集）：
 *    1) v3 整词：本地部分各段均精确等于候选人的完整名或完整姓（或姓氏粒子），至少一段 >= 3 字母且非公司名词；
 *    2) 仅当 v3 整词层 0 命中时才进 v5：无数字，名和姓均 >= 3 字母且不在公司名词表内；
 *       - 同卡/同页允许全部 6 种形式（G[0]+S、S+G[0]、G[0]+M[0]+S、G+S、S+G、G+S[0]）；
 *       - 跨页仅允许 4 种高区分度形式（G[0]+S、S+G[0]、G+S、S+G）及 v3 整词，且须在全站具名人里恰好唯一命中 1 人；
 *       - 字面全名兜底（first.last 出现在去邮箱正文中）仅限同页。
 *  - 同卡/同页/跨页人物与职务确定性抽取（线性 O(N) 扫描 JSON-LD Person、Impressum 法定代表人、
 *    紧邻邮箱的紧凑 DOM 卡片、带角色信号或邮箱佐证的结构化行），避免大名录页平方级 CPU 阻塞；
 *  - 无匹配人名时，排除占位邮箱与部门/地区职能邮箱后，对清晰个人形态邮箱按 #1315 推导待核姓名
 *    （单名待核须在页面正文中出现过），其余非占位/非职能的 personal 邮箱保留为未归属待核个人邮箱，绝不静默丢弃。
 */

export interface WebsitePageInput {
  readonly url: string;
  readonly text: string;
  readonly html?: string;
}

export interface WebsitePersonCandidate {
  readonly fullName: string;
  readonly title?: string;
  readonly email?: string;
  readonly phone?: string;
  readonly phoneType?: ContactPhoneType;
  readonly phoneExt?: string;
  readonly phoneAlsoCompanyHotline?: boolean;
  readonly phonePageLocation?: NumberPageLocation;
  readonly phoneLabelStatus?: NumberLabelStatus;
  readonly phoneRawLabel?: string;
  readonly additionalPhones?: readonly StructuredPersonPhone[];
  readonly whatsapp?: string;
  readonly whatsappAlsoCompanyHotline?: boolean;
  readonly whatsappPageLocation?: NumberPageLocation;
  readonly whatsappLabelStatus?: NumberLabelStatus;
  readonly whatsappRawLabel?: string;
  readonly linkedin?: string;
  readonly xing?: string;
  readonly additionalPoints?: ReadonlyArray<{
    readonly type: PersonAdditionalPointType;
    readonly value: string;
    readonly alsoCompanyHotline?: boolean;
    readonly pageLocation?: NumberPageLocation;
    readonly labelStatus?: NumberLabelStatus;
    readonly rawLabel?: string;
  }>;
  readonly sourcePage: string;
  /** 明确来自 JSON-LD Person 或紧邻单人卡片的精确邮箱提示。 */
  readonly boundEmails?: readonly string[];
  /** 标记来自高置信结构化人员卡（DOM 卡或 JSON-LD Person），支持无邮箱人员直接产出。 */
  readonly fromStructuredCard?: boolean;
  /** N2M：标记该候选人携带来自「模型识别 + R0–R5 规则核对」的渠道或身份。 */
  readonly fromModelVerified?: boolean;
}

export type V5MatchScope = 'same_page' | 'cross_page';

const MAX_HTML_SCAN_BYTES = 600_000;
const MAX_PAGE_PEOPLE_UNCORROBORATED = 300;
const MAX_LOCAL_PART_SCAN_CHARS = 128;

const HONORIFIC_AND_SUFFIX_TOKENS = new Set([
  'mr', 'mrs', 'ms', 'miss', 'herr', 'frau', 'mme', 'mlle', 'dhr', 'mevr', 'sig', 'sigra',
  'sr', 'sra', 'dr', 'prof', 'univ', 'dipl', 'ing', 'eng', 'dott', 'dottssa', 'avv', 'mag',
  'ir', 'drs', 'jr', 'ii', 'iii', 'iv', 'phd', 'mba', 'msc', 'bsc', 'llm', 'med', 'rer', 'nat',
]);

const SURNAME_PARTICLES = new Set([
  'von', 'van', 'vom', 'zum', 'zur', 'zu', 'de', 'del', 'della', 'delle', 'dei',
  'der', 'den', 'di', 'da', 'do', 'dos', 'das', 'du', 'des', 'la', 'le', 'les',
  'el', 'al', 'af', 'av', 'ter', 'ten', 'te', 'op', 'ben', 'bin', 'ibn', 'st',
]);

const SHORT_FUNCTION_LOCALS = new Set(['dpo', 'it', 'pr', 'qs', 'ek', 'gf', 'hq', 'hr', 'qa', 'qc', 'ir', 'cs', 'sav']);

const TWO_LETTER_CODES = new Set([
  'uk', 'gb', 'au', 'eu', 'us', 'de', 'br', 'es', 'pt', 'fr', 'it', 'nl', 'be', 'at', 'ch', 'tr',
  'ca', 'ie', 'pl', 'se', 'no', 'dk', 'fi', 'cz', 'hu', 'ro', 'gr', 'bg', 'hr', 'sk', 'si', 'lt',
  'lv', 'ee', 'lu', 'mt', 'cy', 'sg', 'my', 'tw', 'cn', 'jp', 'kr', 'in', 'za', 'nz', 'mx', 'ar',
  'cl', 'co', 'pe', 'ae', 'sa', 'il', 'ua', 'ru', 'hk', 'id', 'th', 'vn', 'ph',
  'inc', 'ltd', 'plc', 'llc', 'ag', 'kg', 'bv', 'nv', 'sl', 'oy', 'as', 'aps', 'pty',
]);

const PLACEHOLDER_EXACT_LOCALS = new Set([
  'firstname.lastname', 'first.last', 'vorname.nachname', 'max.mustermann', 'erika.mustermann',
  'lieschen.mueller', 'otto.normalverbraucher', 'john.doe', 'jane.doe', 'your.name', 'ihr.name',
  'ihre.name', 'name.surname', 'test.user', 'demo.user', 'sample.user', 'example.user',
  'user.name', 'mario.rossi', 'nome.cognome', 'prenom.nom', 'nombre.apellido', 'jean.dupont',
  'juan.perez', 'jan.kowalski', 'jan.novak', 'my.name', 'mein.name', 'email.address',
]);

const PLACEHOLDER_NAME_SEGMENTS = new Set([
  'firstname', 'lastname', 'first', 'last', 'vorname', 'nachname', 'mustermann', 'musterfrau',
  'muster', 'doe', 'your', 'ihr', 'ihre', 'name', 'surname', 'test', 'testing', 'user',
  'sample', 'example', 'beispiel', 'demo', 'dummy', 'placeholder', 'nome', 'cognome',
  'prenom', 'nom', 'nombre', 'apellido', 'noreply', 'donotreply', 'anonymous', 'unknown',
  'nobody', 'someone', 'anyone', 'myname', 'username',
]);

const EMAIL_FORMAT_EXAMPLE_RE =
  /(?:e-?mail[\s-]*(?:format|adresse|schema|muster|pattern)|format\s*[:：]|schema\s*[:：]|\bz\.\s*b\.|\bzum\s+beispiel\b|\bfor\s+example\b|\be\.\s*g\.|\besempio\b|\bexemple\b|\bpor\s+ejemplo\b)/iu;

const NON_NAME_EMAIL_WORDS = new Set([
  'info', 'sales', 'contact', 'contato', 'contacto', 'contatto', 'kontakt', 'iletisim', 'center', 'centre',
  'service', 'services', 'support', 'suporte', 'soporte', 'destek', 'marketing', 'mkt', 'comercial',
  'commercial', 'commerciale', 'vendas', 'ventas', 'ventes', 'vendite', 'vertrieb', 'verkauf', 'einkauf',
  'procurement', 'purchasing', 'compras', 'achats', 'acquisti', 'satis', 'atendimento', 'corporativo',
  'corporate', 'kurumsal', 'recrutamento', 'selecao', 'recruitment', 'careers', 'jobs', 'hr', 'rh',
  'personal', 'comunicacao', 'communication', 'communications', 'presse', 'press', 'media', 'pr',
  'consultoria', 'consulting', 'advisory', 'adm', 'admin', 'administration', 'administracao', 'verwaltung',
  'office', 'bureau', 'zentrale', 'central', 'zentral', 'headquarters', 'hq', 'team', 'equipe', 'quotations', 'quotes',
  'orcamento', 'anfrage', 'enquiries', 'inquiries', 'enquiry', 'inquiry', 'orders', 'order', 'accounts',
  'accounting', 'billing', 'finance', 'finanzen', 'financeiro', 'muhasebe', 'treasury', 'legal', 'juridico',
  'compliance', 'privacy', 'datenschutz', 'dsgvo', 'gdpr', 'impressum', 'imprint', 'secretariat', 'sekretariat', 'secretary',
  'general', 'geral', 'allgemein', 'post', 'mail', 'email', 'postmaster', 'webmaster', 'noreply', 'auto',
  'system', 'portal', 'member', 'members', 'membership', 'partner', 'partners', 'customer', 'customers',
  'customercare', 'customerservice', 'client', 'clients', 'cliente', 'clienti', 'clientes', 'engineering', 'engenharia', 'tech',
  'technical', 'technology', 'technologies', 'solutions', 'systems', 'group', 'grupo', 'global',
  'international', 'worldwide', 'holding', 'holdings', 'industrial', 'industries', 'manufacturing',
  'logistics', 'logistik', 'logistica', 'export', 'import', 'trade', 'trading', 'projects', 'project', 'institute', 'institut',
  'university', 'academy', 'foundation', 'association', 'federation', 'council', 'society', 'network',
  'cluster', 'alliance', 'chamber', 'agency', 'authority', 'board', 'ministry', 'department', 'division',
  'unit', 'branch', 'filial', 'filiale', 'niederlassung', 'standort', 'matriz', 'factory', 'works', 'plant', 'site',
  'latam', 'emea', 'apac', 'nordics', 'benelux', 'dach', 'iberia', 'europe', 'europa', 'asia', 'africa', 'america', 'americas',
  'ceo', 'cfo', 'cto', 'coo', 'cmo', 'cio', 'md', 'vp', 'director', 'president', 'manager', 'head',
  'chief', 'lead', 'leader', 'leitung', 'geschaeftsfuehrung', 'geschaeftsleitung', 'vorstand', 'operations',
  'production', 'produktion', 'produzione', 'quality', 'qualitaet', 'qualitat', 'qualita', 'calidad', 'safety',
  'sustainability', 'research', 'innovation', 'digital', 'software', 'hardware', 'data', 'cloud', 'security',
  'bilgi', 'teknik', 'fabrika', 'merkez', 'ihracat', 'ithalat', 'estimates', 'estimate', 'plaza', 'mall',
  'shop', 'store', 'depot', 'warehouse', 'booking', 'bookings', 'reservations', 'reception', 'empfang',
  'switchboard', 'hotline', 'dispatch', 'shipping', 'parts', 'spares', 'warranty', 'claims', 'returns',
  'helpdesk', 'webshop', 'eshop', 'newsletter', 'web', 'online', 'aftersales', 'presales', 'uksales',
  'biuro', 'prasowe', 'zarzad', 'kancelaria', 'recepcja', 'centrala', 'izba', 'rekrutacja',
  'handel', 'sprzedaz', 'ksiegowosc', 'amministrazione', 'segreteria', 'direzione', 'ufficio', 'oficina',
  'administracion', 'direccion', 'secretaria', 'secretariaat', 'kansli', 'kontor', 'styrelse', 'kundservice',
  'toimisto', 'asiakaspalvelu', 'vedeni', 'obchod', 'yonetim', 'preventivi', 'assistenza', 'pec',
  // M1: 德/意/法/西常见部门、车间、仓配、技术与业务场所词
  'technik', 'technisch', 'tecnico', 'tecnica', 'versand', 'lager', 'werk', 'werke', 'werkstatt',
  'kundendienst', 'kundenservice', 'buchhaltung', 'rechnungen', 'rechnung', 'labor', 'laboratorium',
  'chemie', 'planung', 'bau', 'montage', 'fertigung', 'ersatzteile', 'reparatur', 'wartung',
  'instandhaltung', 'konstruktion', 'entwicklung', 'bestellung', 'bestellungen', 'angebot', 'angebote',
  'auftrag', 'auftraege', 'reklamation', 'aussendienst', 'innendienst',
  'servizio', 'servizi', 'fabbrica', 'magazzino', 'officina', 'stabilimento', 'spedizioni', 'ordini', 'ricambi',
  'atelier', 'usine', 'entrepot', 'commandes', 'livraison', 'sav', 'facturation', 'comptabilite', 'accueil', 'agence',
  'taller', 'fabrica', 'almacen', 'pedidos', 'envios', 'repuestos', 'atencion', 'facturacion',
  'unsubscribe', 'optout', 'bounce', 'mailer', 'daemon', 'abuse', 'hostmaster',
]);

/** 仅用于阻止把部门+地区/城市邮箱（如 technik.sued@、lager.hamburg@）反推成待核假人；不影响真名 v5/v3 归属。 */
const DIRECTION_AND_CITY_EMAIL_WORDS = new Set([
  // 方位与区域
  'nord', 'sued', 'sud', 'ost', 'west', 'mitte', 'zentral', 'central', 'centro',
  'north', 'south', 'east', 'norte', 'sur', 'este', 'oeste', 'ouest', 'est',
  'nordost', 'nordwest', 'suedost', 'suedwest', 'sudost', 'sudwest',
  'midlands', 'scotland', 'wales', 'ireland', 'yorkshire',
  // 欧洲及全球主要工业城市
  'berlin', 'hamburg', 'muenchen', 'munchen', 'munich', 'koeln', 'koln', 'cologne',
  'frankfurt', 'stuttgart', 'duesseldorf', 'dusseldorf', 'dortmund', 'essen', 'leipzig',
  'bremen', 'dresden', 'hannover', 'nuernberg', 'nurnberg', 'duisburg', 'bochum',
  'wuppertal', 'bielefeld', 'bonn', 'muenster', 'karlsruhe', 'mannheim', 'augsburg',
  'wiesbaden', 'aachen', 'kiel', 'chemnitz', 'magdeburg', 'freiburg', 'luebeck',
  'erfurt', 'rostock', 'mainz', 'kassel', 'saarbruecken', 'potsdam', 'regensburg',
  'ulm', 'heilbronn', 'wuerzburg', 'ingolstadt',
  'paris', 'lyon', 'marseille', 'toulouse', 'nice', 'nantes', 'strasbourg', 'montpellier', 'bordeaux', 'lille', 'rennes',
  'milano', 'milan', 'roma', 'rome', 'napoli', 'naples', 'torino', 'turin', 'palermo',
  'genova', 'genoa', 'bologna', 'firenze', 'florence', 'bari', 'catania', 'venezia',
  'venice', 'verona', 'padova', 'brescia', 'bergamo', 'modena', 'parma',
  'madrid', 'barcelona', 'valencia', 'sevilla', 'seville', 'zaragoza', 'malaga', 'bilbao', 'alicante', 'murcia',
  'london', 'manchester', 'birmingham', 'leeds', 'glasgow', 'liverpool', 'bristol', 'sheffield', 'edinburgh', 'cardiff', 'belfast',
  'amsterdam', 'rotterdam', 'utrecht', 'eindhoven', 'tilburg', 'groningen', 'antwerp', 'antwerpen', 'brussels', 'bruxelles', 'gent',
  'vienna', 'wien', 'graz', 'linz', 'salzburg', 'innsbruck', 'zurich', 'zuerich', 'geneva', 'geneve', 'basel', 'bern', 'lausanne',
  'warsaw', 'warszawa', 'krakow', 'gdansk', 'wroclaw', 'poznan', 'prague', 'praha', 'brno', 'budapest', 'lisbon', 'lisboa', 'porto',
  'dublin', 'copenhagen', 'stockholm', 'gothenburg', 'oslo', 'helsinki', 'istanbul', 'ankara', 'izmir', 'bursa',
  'shanghai', 'beijing', 'shenzhen', 'guangzhou', 'tokyo', 'osaka', 'seoul', 'singapore', 'sydney', 'melbourne',
  'toronto', 'chicago', 'houston', 'dallas', 'atlanta', 'boston', 'seattle', 'miami', 'denver', 'detroit',
]);

/** 常见国际个人名（用于单段邮箱在页面正文出现该名字时反推单名待核，避免把部门词当人名）。 */
const COMMON_GIVEN_NAMES = new Set([
  'aaron', 'adam', 'adrian', 'alan', 'albert', 'alec', 'alex', 'alexander', 'alice', 'alison',
  'alistair', 'allan', 'allen', 'amanda', 'amy', 'andrew', 'angela', 'ann', 'anna', 'anne',
  'anthony', 'arthur', 'ashley', 'barbara', 'barry', 'ben', 'benjamin', 'bernard', 'beth',
  'brad', 'bradley', 'brenda', 'brett', 'brian', 'bruce', 'bryan', 'callum', 'cameron', 'carl',
  'carol', 'caroline', 'catherine', 'charles', 'charlie', 'cheryl', 'chloe', 'chris', 'christine',
  'christopher', 'claire', 'clara', 'clare', 'clive', 'colin', 'connor', 'craig', 'damian',
  'daniel', 'danielle', 'darren', 'dave', 'david', 'dawn', 'deborah', 'declan', 'denis', 'dennis',
  'derek', 'diana', 'diane', 'dominic', 'donald', 'donna', 'douglas', 'duncan', 'dylan', 'edward',
  'eileen', 'elaine', 'eleanor', 'elizabeth', 'ellen', 'elliot', 'elliott', 'elias', 'ella',
  'emil', 'emily', 'emma', 'eric', 'erica', 'eugene', 'evan', 'evelyn', 'finn', 'fiona', 'frances',
  'francis', 'fred', 'frederick', 'gareth', 'garry', 'gary', 'gavin', 'geoff', 'geoffrey', 'george',
  'gerald', 'gerard', 'gillian', 'gordon', 'graham', 'greg', 'gregory', 'guy', 'hannah', 'harold',
  'harriet', 'harry', 'harvey', 'hayley', 'heather', 'helen', 'henry', 'hillary', 'holly', 'howard',
  'hugh', 'ian', 'irene', 'isabel', 'isabelle', 'ivan', 'jack', 'jacob', 'jacqueline', 'jaime',
  'jake', 'james', 'jamie', 'jane', 'janet', 'janice', 'jared', 'jason', 'jean', 'jeff', 'jeffrey',
  'jennifer', 'jenny', 'jeremy', 'jerome', 'jessica', 'jill', 'jim', 'joan', 'joanna', 'joanne',
  'joe', 'joel', 'john', 'jon', 'jonathan', 'jordan', 'joseph', 'josh', 'joshua', 'judith', 'judy',
  'julia', 'julian', 'julie', 'justin', 'karen', 'karl', 'kate', 'katherine', 'kathleen', 'kathryn',
  'katie', 'kay', 'keith', 'kelly', 'ken', 'kenneth', 'kerry', 'kevin', 'kieran', 'kim', 'kirsty',
  'kristen', 'kristin', 'kyle', 'laura', 'lauren', 'laurence', 'lawrence', 'leah', 'leon', 'lesley',
  'leslie', 'lewis', 'liam', 'linda', 'lindsay', 'lisa', 'lloyd', 'lorraine', 'louis', 'louise',
  'lucas', 'lucy', 'luke', 'lydia', 'lynne', 'malcolm', 'mandy', 'marcus', 'margaret', 'maria',
  'marie', 'marilyn', 'marion', 'marjorie', 'mark', 'martin', 'marvin', 'mary', 'matthew', 'maureen',
  'maurice', 'megan', 'melanie', 'melissa', 'michael', 'michele', 'michelle', 'mike', 'mia', 'mila',
  'milo', 'miriam', 'molly', 'monica', 'morgan', 'murray', 'nadia', 'nancy', 'naomi', 'natalie',
  'nathan', 'neil', 'nicholas', 'nick', 'nicola', 'nicole', 'nigel', 'noah', 'noel', 'norma',
  'norman', 'oliver', 'olivia', 'owen', 'pamela', 'patricia', 'patrick', 'paul', 'paula', 'pauline',
  'penny', 'peter', 'phil', 'philip', 'phillip', 'phyllis', 'rachel', 'ralph', 'ray', 'raymond',
  'rebecca', 'reginald', 'rhys', 'richard', 'rick', 'rita', 'rob', 'robert', 'roberta', 'robin',
  'rodney', 'roger', 'roland', 'ron', 'ronald', 'rosemary', 'ross', 'roy', 'ruth', 'ryan', 'sally',
  'sam', 'samantha', 'samuel', 'sandra', 'sara', 'sarah', 'scott', 'sean', 'sebastian', 'shane',
  'sharon', 'shaun', 'shawn', 'sheila', 'shirley', 'simon', 'sophia', 'sophie', 'stacey', 'stanley',
  'stephanie', 'stephen', 'steve', 'steven', 'stewart', 'stuart', 'sue', 'susan', 'suzanne', 'sylvia',
  'tania', 'tanya', 'ted', 'terence', 'teresa', 'terry', 'theresa', 'thomas', 'tim', 'timothy',
  'tina', 'toby', 'todd', 'tom', 'tony', 'tracey', 'tracy', 'trevor', 'troy', 'valerie', 'vanessa',
  'vera', 'veronica', 'vicky', 'vincent', 'vivian', 'walter', 'wayne', 'wendy', 'wesley', 'will',
  'william', 'yvonne', 'zoe', 'max', 'leo', 'matt', 'dan', 'bob', 'bill',
  // German / Dutch / Nordic
  'achim', 'andrea', 'andreas', 'anja', 'anke', 'annette', 'antje', 'armin', 'astrid', 'axel',
  'bastian', 'beate', 'bernd', 'bettina', 'birgit', 'bjorn', 'bjoern', 'boris', 'bram', 'brigitte',
  'britta', 'bruno', 'carsten', 'christa', 'christiane', 'christina', 'christoph', 'claudia', 'claus',
  'cornelia', 'daan', 'dagmar', 'daniela', 'detlef', 'dieter', 'dirk', 'doris', 'dorothee', 'eberhard',
  'eckhard', 'edith', 'elena', 'elke', 'erich', 'erika', 'ernst', 'erwin', 'esther', 'eva', 'fabian',
  'felix', 'ferdinand', 'florian', 'frank', 'franz', 'franziska', 'frederik', 'friedrich', 'gabriele',
  'georg', 'gerd', 'gerhard', 'gernot', 'gisela', 'gudrun', 'guido', 'gunter', 'guenter', 'gunther',
  'guenther', 'hagen', 'hannes', 'hans', 'harald', 'hartmut', 'heike', 'heiko', 'heinrich', 'heinz',
  'helga', 'helmut', 'hendrik', 'henk', 'henning', 'herbert', 'hermann', 'holger', 'horst', 'hubert',
  'ilona', 'ina', 'ines', 'ingo', 'ingrid', 'jaap', 'jakob', 'jan', 'jana', 'janine', 'jens', 'jeroen',
  'joachim', 'jochen', 'johann', 'johanna', 'johannes', 'jonas', 'joost', 'jorg', 'joerg', 'joris',
  'josef', 'jurgen', 'juergen', 'kai', 'karin', 'karina', 'karla', 'karsten', 'katharina', 'kathrin',
  'katja', 'katrin', 'kees', 'kerstin', 'kirsten', 'klara', 'klaus', 'koen', 'konrad', 'kristina',
  'kurt', 'lars', 'lea', 'lena', 'lothar', 'ludwig', 'lukas', 'maarten', 'manfred', 'manuel',
  'manuela', 'marc', 'marcel', 'marco', 'mareike', 'maren', 'margit', 'marina', 'mario', 'marita',
  'marius', 'markus', 'marlene', 'marta', 'martha', 'martijn', 'martina', 'mathias', 'matthias',
  'maximilian', 'meike', 'michaela', 'michiel', 'monika', 'moritz', 'nadine', 'nico', 'nicolas',
  'niels', 'nils', 'nina', 'norbert', 'olaf', 'oskar', 'otto', 'pascal', 'petra', 'philipp', 'pia',
  'piet', 'pieter', 'rainer', 'regina', 'reinhard', 'reiner', 'remco', 'renate', 'rene', 'roel',
  'rolf', 'roman', 'rudiger', 'ruediger', 'ruud', 'sabine', 'sabrina', 'sander', 'sascha', 'siegfried',
  'silke', 'silvia', 'simone', 'sjoerd', 'sofia', 'sonja', 'stefan', 'stefanie', 'steffen', 'stephan',
  'susanne', 'sven', 'svenja', 'sybille', 'tanja', 'tatjana', 'thijs', 'thorsten', 'timo', 'tobias',
  'torsten', 'udo', 'ulrich', 'ulrike', 'ursula', 'uta', 'ute', 'verena', 'veronika', 'volker',
  'werner', 'wiebke', 'wilhelm', 'willem', 'willi', 'willy', 'wim', 'winfried', 'wolfgang', 'wouter',
  // French / Italian / Spanish / Portuguese / Turkish
  'alain', 'alessandro', 'alejandro', 'alexandre', 'alfonso', 'alvaro', 'andre', 'andres', 'antoine',
  'antonio', 'arnaud', 'benoit', 'bertrand', 'carlo', 'carlos', 'cedric', 'cecile', 'chantal',
  'christophe', 'claude', 'claudio', 'damien', 'daniele', 'davide', 'didier', 'diego', 'dominique',
  'eduardo', 'emanuele', 'emmanuel', 'enrico', 'enrique', 'etienne', 'fabien', 'fabio', 'fabrice',
  'federico', 'felipe', 'fernando', 'filippo', 'florent', 'francesco', 'francisco', 'francois',
  'frederic', 'gabriel', 'giacomo', 'gianluca', 'gilles', 'giorgio', 'giovanni', 'giuseppe',
  'guillaume', 'guilherme', 'guillermo', 'gustavo', 'hector', 'henri', 'henrique', 'herve', 'hugues',
  'ignacio', 'jacques', 'javier', 'jeremie', 'jesus', 'joao', 'joaquin', 'jorge', 'jose', 'juan',
  'julien', 'julio', 'laurent', 'leandro', 'leonardo', 'loic', 'lorenzo', 'luc', 'luca', 'luigi',
  'luis', 'massimo', 'mateus', 'mathieu', 'matteo', 'matthieu', 'maurizio', 'mauro', 'maxime',
  'michel', 'miguel', 'nathalie', 'olivier', 'pablo', 'paolo', 'patrice', 'paulo', 'pedro', 'philippe',
  'pierre', 'pietro', 'quentin', 'rafael', 'ramon', 'raphael', 'raul', 'remi', 'renaud', 'ricardo',
  'riccardo', 'roberto', 'rodrigo', 'romain', 'ruben', 'salvatore', 'santiago', 'sebastien', 'serge',
  'sergio', 'stefano', 'stephane', 'sylvain', 'thiago', 'thierry', 'tomas', 'tommaso', 'vincenzo',
  'vinicius', 'xavier', 'yann', 'yannick', 'yves',
  'ahmet', 'ali', 'alper', 'aydin', 'ayse', 'baris', 'burak', 'bulent', 'cagri', 'cem', 'cengiz',
  'deniz', 'derya', 'ebru', 'elif', 'emre', 'ercan', 'erdem', 'erkan', 'erol', 'esra', 'fatih',
  'fatma', 'ferhat', 'fikret', 'gokhan', 'hakan', 'halil', 'haluk', 'hasan', 'huseyin', 'ibrahim',
  'ilker', 'ismail', 'kaan', 'kadir', 'kemal', 'kerem', 'levent', 'mahmut', 'mehmet', 'mert',
  'merve', 'metin', 'murat', 'mustafa', 'necati', 'nilufer', 'nuri', 'oguz', 'okan', 'omer', 'onur',
  'orhan', 'osman', 'ozgur', 'ozlem', 'pinar', 'ramazan', 'recep', 'salih', 'sami', 'seda', 'selcuk',
  'selim', 'selin', 'semih', 'serdar', 'serhat', 'serkan', 'sinan', 'suleyman', 'tamer', 'taner',
  'tarik', 'tolga', 'tuncay', 'turgut', 'ufuk', 'ugur', 'umit', 'volkan', 'yasemin', 'yasin',
  'yavuz', 'yilmaz', 'yunus', 'yusuf', 'zafer', 'zehra', 'zeki', 'zeynep',
]);

const IMPOSSIBLE_ONSET_RE =
  /^(?:zg|xz|qx|vq|zj|wq|bx|cj|cv|cx|dx|fq|fx|gq|gx|hx|jb|jc|jd|jf|jg|jh|jk|jl|jm|jn|jp|jq|jr|js|jt|jv|jw|jx|jz)/u;

const FREE_MAIL_DOMAINS = new Set([
  'gmail.com', 'googlemail.com', 'hotmail.com', 'hotmail.co.uk', 'hotmail.com.br', 'outlook.com',
  'live.com', 'yahoo.com', 'yahoo.co.uk', 'yahoo.com.br', 'icloud.com', 'me.com', 'gmx.de', 'gmx.net',
  'web.de', 't-online.de',
]);

const GENERIC_DOMAIN_WORDS = new Set([
  'www', 'com', 'net', 'org', 'co', 'uk', 'de', 'fr', 'it', 'es', 'nl', 'eu', 'info', 'biz',
  'group', 'gruppe', 'gmbh', 'mbh', 'ltd', 'inc', 'llc', 'corp', 'plc', 'srl', 'spa', 'sas', 'bv',
]);

/** 欧洲/土耳其/北欧常见拉丁字符折叠为 ASCII 小写并去变音符。 */
export function foldLatinAscii(raw: string): string {
  return raw
    .replace(/ı/gu, 'i')
    .replace(/İ/gu, 'i')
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

/** 生成单词的去变音符形与德语双字母转写形（ä→ae/ö→oe/ü→ue），用于中欧邮箱与页面真名对齐。 */
function latinTokenForms(raw: string): string[] {
  const stripped = foldLatinAscii(raw).replace(/[^a-z]/gu, '');
  if (!stripped) return [];
  const expanded = raw
    .replace(/ä/gu, 'ae')
    .replace(/Ä/gu, 'ae')
    .replace(/ö/gu, 'oe')
    .replace(/Ö/gu, 'oe')
    .replace(/ü/gu, 'ue')
    .replace(/Ü/gu, 'ue');
  const german = foldLatinAscii(expanded).replace(/[^a-z]/gu, '');
  return german && german !== stripped ? [stripped, german] : [stripped];
}

function buildCompanyWordSet(companyName?: string, companyDomain?: string): Set<string> {
  const words = new Set<string>();
  const addText = (text: string): void => {
    const cleaned = text.replace(/–/gu, '-').replace(/’/gu, "'");
    for (const rawWord of cleaned.split(/[^A-Za-zÀ-ÖØ-öø-ÿĀ-ž0-9]+/u)) {
      if (!rawWord) continue;
      const stripped = foldLatinAscii(rawWord).replace(/[^a-z0-9]/gu, '');
      if (stripped) words.add(stripped);
      for (const form of latinTokenForms(rawWord)) {
        if (form) words.add(form);
      }
    }
  };
  if (companyName?.trim()) {
    addText(companyName);
  }
  if (companyDomain?.trim()) {
    const root = companyDomain.toLowerCase().replace(/^www\./u, '').split('.')[0] ?? '';
    for (const token of root.split(/[^a-z0-9]+/u)) {
      if (token.length >= 3 && !GENERIC_DOMAIN_WORDS.has(token)) {
        words.add(token);
      }
    }
  }
  return words;
}

interface ParsedV5Token {
  readonly raw: string;
  readonly forms: readonly string[];
  readonly isParticle: boolean;
}

function parseNameTokensForAttribution(fullName: string): ParsedV5Token[] {
  const cleaned = fullName
    .replace(/\([^)]*\)/gu, ' ')
    .replace(/–/gu, '-')
    .replace(/’/gu, "'")
    .trim();
  const tokens: ParsedV5Token[] = [];
  for (const rawPart of cleaned.split(/[\s,]+/u)) {
    const part = rawPart.replace(/^[.'"]+|[.'"]+$/gu, '');
    if (!part) continue;
    const subParts = part
      .split('-')
      .map((x) => foldLatinAscii(x.replace(/^\.+|\.+$/gu, '')).replace(/[^a-z]/gu, ''))
      .filter(Boolean);
    if (subParts.length > 0 && subParts.every((x) => HONORIFIC_AND_SUFFIX_TOKENS.has(x))) {
      continue;
    }
    const forms = latinTokenForms(part);
    if (forms.length === 0) continue;
    tokens.push({
      raw: part,
      forms,
      isParticle: SURNAME_PARTICLES.has(forms[0]!),
    });
  }
  return tokens;
}

function collectSplitTokenVariants(tokens: readonly ParsedV5Token[]): string[] {
  const out = new Set<string>();
  const addJoined = (slice: readonly ParsedV5Token[]): void => {
    if (slice.length === 0) return;
    let combos = [''];
    for (const token of slice) {
      const next: string[] = [];
      for (const prefix of combos) {
        for (const form of token.forms) {
          next.push(prefix + form);
        }
      }
      combos = next.slice(0, 8);
    }
    for (const c of combos) {
      if (c) out.add(c);
    }
  };

  addJoined(tokens);
  if (tokens.length > 1) {
    for (const f of tokens[0]!.forms) out.add(f);
    for (const f of tokens[tokens.length - 1]!.forms) out.add(f);
    const withoutParticles = tokens.filter((t) => !t.isParticle);
    if (withoutParticles.length > 0 && withoutParticles.length < tokens.length) {
      addJoined(withoutParticles);
    }
  } else if (tokens.length === 1 && tokens[0]!.raw.includes('-')) {
    const parts = tokens[0]!.raw.split('-').filter(Boolean);
    if (parts.length >= 2) {
      for (const f of latinTokenForms(parts[0]!)) out.add(f);
      for (const f of latinTokenForms(parts[parts.length - 1]!)) out.add(f);
    }
  }
  return [...out];
}

interface PreparedAttributionPerson {
  readonly candidate: WebsitePersonCandidate;
  readonly v3QualifyingWords: ReadonlySet<string>;
  readonly v3AllowedWholeWords: ReadonlySet<string>;
  readonly v5CrossKeys: ReadonlySet<string>;
  readonly v5SamePageOnlyKeys: ReadonlySet<string>;
}

function preparePersonForAttribution(
  candidate: WebsitePersonCandidate,
  companyWords: ReadonlySet<string>,
): PreparedAttributionPerson | null {
  const tokens = parseNameTokensForAttribution(candidate.fullName);
  if (tokens.length < 2) return null;

  const v3QualifyingWords = new Set<string>();
  const v3AllowedWholeWords = new Set<string>();

  for (const token of tokens) {
    const parts = token.raw.includes('-')
      ? [...token.forms, ...token.raw.split('-').flatMap((p) => latinTokenForms(p))]
      : [...token.forms];
    for (const form of parts) {
      if (!form) continue;
      if (token.isParticle) {
        v3AllowedWholeWords.add(form);
        continue;
      }
      if (form.length >= 3) {
        v3AllowedWholeWords.add(form);
        if (!companyWords.has(form) && !NON_NAME_EMAIL_WORDS.has(form)) {
          v3QualifyingWords.add(form);
        }
      }
    }
  }

  const v5CrossKeys = new Set<string>();
  const v5SamePageOnlyKeys = new Set<string>();

  for (let splitIdx = 1; splitIdx < tokens.length; splitIdx += 1) {
    const givenTokens = tokens.slice(0, splitIdx);
    const surTokens = tokens.slice(splitIdx);
    const firstVariants = collectSplitTokenVariants([givenTokens[0]!]);
    const surVariants = collectSplitTokenVariants(surTokens);
    const midInits = givenTokens
      .slice(1)
      .filter((t) => !t.isParticle)
      .map((t) => t.forms[0]![0]!)
      .join('');

    for (const first of firstVariants) {
      if (first.length < 3 || companyWords.has(first)) continue;
      const fi = first[0]!;
      for (const sur of surVariants) {
        if (sur.length < 3 || companyWords.has(sur)) continue;
        const si = sur[0]!;
        v5CrossKeys.add(fi + sur);
        v5CrossKeys.add(sur + fi);
        v5CrossKeys.add(first + sur);
        v5CrossKeys.add(sur + first);
        v5SamePageOnlyKeys.add(first + si);
        if (midInits.length > 0) {
          v5SamePageOnlyKeys.add(fi + midInits + sur);
        }
      }
    }
  }

  return {
    candidate,
    v3QualifyingWords,
    v3AllowedWholeWords,
    v5CrossKeys,
    v5SamePageOnlyKeys,
  };
}

interface ParsedEmailLocalForMatching {
  readonly lpNorm: string;
  readonly segments: readonly string[];
}

function parseEmailLocalForMatching(email: string): ParsedEmailLocalForMatching | null {
  if (isBusinessRoleMailbox(email) || isRecruitmentMailbox(email)) return null;
  const atIdx = email.indexOf('@');
  if (atIdx <= 0 || atIdx > MAX_LOCAL_PART_SCAN_CHARS) return null;
  const localRaw = email.slice(0, atIdx).trim();
  if (!localRaw || /\d/u.test(localRaw)) return null;
  if (isCompanyRoleAlias(localRaw) || SHORT_FUNCTION_LOCALS.has(localRaw.toLowerCase())) return null;
  const localFolded = foldLatinAscii(localRaw);
  if (!localFolded || !/^[a-z._-]+$/u.test(localFolded)) return null;
  const segments = localFolded.split(/[._-]+/u).filter(Boolean);
  if (segments.length === 0) return null;
  const lpNorm = segments.join('');
  if (!lpNorm) return null;
  return { lpNorm, segments };
}

function preparedMatchesV3WholeWord(
  parsed: ParsedEmailLocalForMatching,
  person: PreparedAttributionPerson,
): boolean {
  if (person.v3QualifyingWords.size === 0) return false;
  if (parsed.segments.length === 1) {
    return person.v3QualifyingWords.has(parsed.segments[0]!);
  }
  let hitQualifying = false;
  for (const seg of parsed.segments) {
    // v3 整词层严格要求每段都是完整名/完整姓或姓氏粒子，不接收单字母首字母（首字母走 v5 层）。
    if (person.v3QualifyingWords.has(seg)) {
      hitQualifying = true;
      continue;
    }
    if (!person.v3AllowedWholeWords.has(seg)) return false;
  }
  return hitQualifying;
}

function preparedMatchesV5(
  parsed: ParsedEmailLocalForMatching,
  person: PreparedAttributionPerson,
  scope: V5MatchScope,
): boolean {
  if (person.v5CrossKeys.has(parsed.lpNorm)) return true;
  if (scope === 'same_page' && person.v5SamePageOnlyKeys.has(parsed.lpNorm)) return true;
  return false;
}

/**
 * v5 口径单人邮箱归属判定：
 * - 邮箱本地部分带数字的一律不算；
 * - 名和姓均要求至少 3 个字母，且不能是公司名里的词；
 * - 同页/同卡（默认 `same_page`）允许 6 种形式：`G[0]+S`、`S+G[0]`、`G[0]+M[0]+S`、`G+S`、`S+G`、`G+S[0]`；
 * - 跨页（`cross_page`）只允许 4 种高区分度形式：`G[0]+S`、`S+G[0]`、`G+S`、`S+G`。
 */
export function emailMatchesPersonV5(
  email: string,
  fullName: string,
  companyName?: string,
  companyDomain?: string,
  options?: { readonly scope?: V5MatchScope },
): boolean {
  const parsed = parseEmailLocalForMatching(email);
  if (!parsed) return false;
  const companyWords = buildCompanyWordSet(companyName, companyDomain);
  const prepared = preparePersonForAttribution({ fullName, sourcePage: '' }, companyWords);
  if (!prepared) return false;
  return preparedMatchesV5(parsed, prepared, options?.scope ?? 'same_page');
}

/**
 * v3 整词归属判定（优先级高于 v5）：
 * - 不允许数字、不允许单字母缩写段；
 * - 单段邮箱：本地部分精确等于候选人 >=3 字母且不在公司名词表内的完整名或完整姓；
 * - 多段邮箱（如 `thomas.mueller@mueller-gmbh.de`、`klaus.von.berg@`）：每段均是候选人的完整名/完整姓/姓氏粒子，
 *   且至少一段 >=3 字母且不在公司名词表内。
 */
export function emailMatchesPersonV3(
  email: string,
  fullName: string,
  companyName?: string,
  companyDomain?: string,
): boolean {
  const parsed = parseEmailLocalForMatching(email);
  if (!parsed) return false;
  const companyWords = buildCompanyWordSet(companyName, companyDomain);
  const prepared = preparePersonForAttribution({ fullName, sourcePage: '' }, companyWords);
  if (!prepared) return false;
  return preparedMatchesV3WholeWord(parsed, prepared);
}

/** 识别页面格式说明或占位样例邮箱（如 `firstname.lastname@`、`max.mustermann@`、`john.doe@`）。 */
export function isPlaceholderPersonalEmail(email: string, visibleText?: string): boolean {
  const atIdx = email.indexOf('@');
  if (atIdx <= 0) return true;
  const rawLocal = email.slice(0, atIdx).toLowerCase().split('+')[0]!.replace(/\d+$/u, '');
  if (!rawLocal) return true;
  const dotted = rawLocal.replace(/[._-]+/gu, '.').replace(/^\.+|\.+$/gu, '');
  if (PLACEHOLDER_EXACT_LOCALS.has(dotted)) return true;
  const segments = dotted.split('.').filter(Boolean);
  if (segments.some((seg) => PLACEHOLDER_NAME_SEGMENTS.has(seg))) return true;

  if (visibleText) {
    const lowerEmail = email.toLowerCase();
    const lowerText = visibleText.toLowerCase();
    const idx = lowerText.indexOf(lowerEmail);
    if (idx >= 0) {
      const window = visibleText.slice(Math.max(0, idx - 100), idx + lowerEmail.length + 60);
      if (EMAIL_FORMAT_EXAMPLE_RE.test(window)) return true;
    }
  }
  return false;
}

/** 判断邮箱本地部分是否属于明确的公司职能/部门/地区/品牌公共信箱（不应反推成待核假人）。 */
export function isCompanyFunctionalMailbox(
  email: string,
  companyDomain?: string,
  companyName?: string,
): boolean {
  if (isBusinessRoleMailbox(email) || isRecruitmentMailbox(email)) return true;
  const atIdx = email.indexOf('@');
  if (atIdx <= 0) return true;
  const local = email.slice(0, atIdx).toLowerCase().split('+')[0]!;
  const domain = (companyDomain ?? email.slice(atIdx + 1)).toLowerCase().replace(/^www\./u, '');
  const domRawRoot = domain.split('.')[0] ?? '';
  const domRoot = domRawRoot.replace(/[^a-z0-9]/gu, '');
  const domTokens = domRawRoot
    .split(/[^a-z0-9]+/u)
    .filter((t) => t.length >= 3 && !GENERIC_DOMAIN_WORDS.has(t));

  if (isCompanyRoleAlias(local) || SHORT_FUNCTION_LOCALS.has(local)) return true;
  if (NON_NAME_EMAIL_WORDS.has(local) || TWO_LETTER_CODES.has(local)) return true;
  if (DIRECTION_AND_CITY_EMAIL_WORDS.has(local)) return true;
  if (domRoot.length >= 3 && local.replace(/[^a-z0-9]/gu, '') === domRoot) return true;

  const segments = local.split(/[._-]+/u).filter(Boolean);
  if (segments.length === 1) {
    const seg = segments[0]!;
    if (domTokens.includes(seg) && !COMMON_GIVEN_NAMES.has(seg)) return true;
  }
  if (segments.length >= 2) {
    const strippedSegs = segments.map((s) => s.replace(/\d+$/u, '')).filter(Boolean);
    if (strippedSegs.some((s) => NON_NAME_EMAIL_WORDS.has(s) || isCompanyRoleAlias(s))) return true;
    if (strippedSegs.some((s) => DIRECTION_AND_CITY_EMAIL_WORDS.has(s))) return true;
    if (strippedSegs.every((s) => TWO_LETTER_CODES.has(s))) return true;
  }

  if (companyName?.trim()) {
    const compWords = buildCompanyWordSet(companyName);
    if (local.length >= 3 && compWords.has(foldLatinAscii(local).replace(/[^a-z0-9]/gu, ''))) {
      return true;
    }
  }
  return false;
}

function capitalizeWord(word: string): string {
  if (!word) return '';
  return word[0]!.toUpperCase() + word.slice(1).toLowerCase();
}

function isPlausibleNameSegment(seg: string): boolean {
  if (seg.length < 2 || seg.length > 24) return false;
  if (
    TWO_LETTER_CODES.has(seg) ||
    NON_NAME_EMAIL_WORDS.has(seg) ||
    DIRECTION_AND_CITY_EMAIL_WORDS.has(seg) ||
    PLACEHOLDER_NAME_SEGMENTS.has(seg) ||
    isCompanyRoleAlias(seg)
  ) {
    return false;
  }
  if (!/[aeiouy]/u.test(seg)) return false;
  if (IMPOSSIBLE_ONSET_RE.test(seg)) return false;
  return true;
}

function pageTextContainsStandaloneWord(visibleText: string | undefined, word: string): boolean {
  if (!visibleText || !word) return false;
  const cleaned = visibleText
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu, ' ')
    .replace(/https?:\/\/[^\s]+/giu, ' ');
  const folded = ` ${foldLatinAscii(cleaned).replace(/[^a-z]+/gu, ' ')} `;
  return folded.includes(` ${word} `);
}

/**
 * 沿用 #1315「推测姓名·待核」口径，为未能对上页面真名的清晰个人邮箱反推候选姓名：
 * - 先拦截占位邮箱（M1）、页面格式示例上下文（M1）与部门/地区/品牌职能邮箱（M1）；
 * - `first.last@` / `first_last@` / `first-last@` → `"First Last"`
 * - `f.last@` / `f_last@` / `f-last@` → `"F. Last"`
 * - `first.l@` / `first_l@` / `first-l@` → `"First L."`
 * - `f.m.last@` / `first.m.last@` / `klaus.von.berg@` → `"F. M. Last"` / `"First M. Last"` / `"Klaus von Berg"`
 * - 单段常见个人名（如 `thomas@acme.de`）：按 S3 仅当页面正文（去邮箱/URL 后）确实出现过该名时才反推 `"Thomas"`。
 */
export function derivePendingNameFromPersonalEmail(
  email: string,
  companyDomain?: string,
  companyName?: string,
  options?: { readonly visibleText?: string },
): string | undefined {
  const cleaned = cleanEmail(email)?.value;
  if (!cleaned) return undefined;
  if (isPlaceholderPersonalEmail(cleaned, options?.visibleText)) return undefined;
  if (isCompanyFunctionalMailbox(cleaned, companyDomain, companyName)) return undefined;

  const atIdx = cleaned.lastIndexOf('@');
  if (atIdx <= 0) return undefined;
  const rawLocal = cleaned.slice(0, atIdx).split('+')[0]!;
  const dom = cleaned.slice(atIdx + 1);
  const domRoot = (companyDomain ?? dom).toLowerCase().replace(/^www\./u, '').split('.')[0] ?? '';

  // 去掉可选尾部数字（如 john.smith2@ → john.smith），避免纯数字伪装人名
  const local = rawLocal.replace(/\d+$/u, '');
  if (!local || !/^[a-z._-]+$/u.test(local)) return undefined;

  const segments = local.split(/[._-]+/u).filter(Boolean);
  if (segments.length === 2) {
    const [a, b] = segments as [string, string];
    if (!FREE_MAIL_DOMAINS.has(dom) && domRoot.length >= 4 && a === domRoot) return undefined;
    if (a.length >= 2 && b.length >= 2) {
      if (!isPlausibleNameSegment(a) || !isPlausibleNameSegment(b)) return undefined;
      return `${capitalizeWord(a)} ${capitalizeWord(b)}`;
    }
    if (a.length === 1 && b.length >= 3) {
      if (!isPlausibleNameSegment(b)) return undefined;
      return `${a.toUpperCase()}. ${capitalizeWord(b)}`;
    }
    if (a.length >= 3 && b.length === 1) {
      if (!isPlausibleNameSegment(a)) return undefined;
      return `${capitalizeWord(a)} ${b.toUpperCase()}.`;
    }
    return undefined;
  }

  if (segments.length === 3) {
    const [a, m, b] = segments as [string, string, string];
    if (!FREE_MAIL_DOMAINS.has(dom) && domRoot.length >= 4 && a === domRoot) return undefined;
    if (b.length < 3 || !isPlausibleNameSegment(b)) return undefined;
    if (a.length === 1 && m.length === 1) {
      return `${a.toUpperCase()}. ${m.toUpperCase()}. ${capitalizeWord(b)}`;
    }
    if (a.length >= 2 && isPlausibleNameSegment(a)) {
      if (m.length === 1) {
        return `${capitalizeWord(a)} ${m.toUpperCase()}. ${capitalizeWord(b)}`;
      }
      if (SURNAME_PARTICLES.has(m)) {
        return `${capitalizeWord(a)} ${m.toLowerCase()} ${capitalizeWord(b)}`;
      }
      if (m.length >= 2 && isPlausibleNameSegment(m)) {
        return `${capitalizeWord(a)} ${capitalizeWord(m)} ${capitalizeWord(b)}`;
      }
    }
    return undefined;
  }

  // S3：单段常见个人名仅在页面正文确实出现过该名时才反推待核
  if (segments.length === 1) {
    const word = segments[0]!;
    if (word.length >= 3 && COMMON_GIVEN_NAMES.has(word)) {
      if (!FREE_MAIL_DOMAINS.has(dom) && domRoot.length >= 3 && word === domRoot) return undefined;
      if (options?.visibleText !== undefined && !pageTextContainsStandaloneWord(options.visibleText, word)) {
        return undefined;
      }
      return capitalizeWord(word);
    }
  }

  return undefined;
}

/**
 * S2：对分类为 `personal`、但既非占位/职能又无法拼出常规姓名（如 `m.k@`、`j.smith2@`、`a.b.c.d@`）的个人邮箱，
 * 生成简洁可核对的未归属待核标识落入 `canonical_contact`（`identityReview: 'PENDING'`），
 * 确保不静默丢弃也不绕过 `COMPANY_CHANNEL_PERSONAL_EMAIL_REFUSED` 塞进公司渠道层。
 */
export function formatUnassignedPersonalEmailName(
  email: string,
  companyDomain?: string,
  companyName?: string,
  visibleText?: string,
): string | undefined {
  const cleaned = cleanEmail(email)?.value;
  if (!cleaned) return undefined;
  if (classifyContactEmail(cleaned).emailType !== 'personal') return undefined;
  if (isPlaceholderPersonalEmail(cleaned, visibleText)) return undefined;
  if (isCompanyFunctionalMailbox(cleaned, companyDomain, companyName)) return undefined;
  const local = cleaned.slice(0, cleaned.lastIndexOf('@')).split('+')[0] ?? '';
  const segments = local
    .split(/[._-]+/u)
    .map((s) => s.replace(/\d+$/u, ''))
    .filter(Boolean);
  if (segments.length === 0) return undefined;
  const formatted = segments
    .slice(0, 4)
    .map((s) => (s.length === 1 ? `${s.toUpperCase()}.` : capitalizeWord(s)))
    .join(' ');
  return formatted.length >= 2 ? formatted : undefined;
}

const LABELED_PERSON_RE =
  /^(?:contact(?:\s*(?:person|name))?|ansprechpartner(?:in)?|kontaktperson|representative|key\s*contact|referente|interlocuteur|respons[áa]vel|yetkili(?:\s*ki[şs]i)?)\s*[:\-–—]\s*(.+)$/iu;

const HONORIFIC_LINE_RE =
  /^(?:(?:univ\.?\s*-\s*prof\.?|prof\.?|dr\.?(?:\s*-\s*ing\.?|\s*rer\.?\s*nat\.?)?|dipl\.?\s*-\s*(?:ing|kfm|wirt\.?-?ing)\.?|mr\.?|mrs\.?|ms\.?|miss|herr|frau|mme\.?|dott\.?(?:ssa)?|sig\.?(?:ra)?)\s+)+(.+)$/iu;

/** 明显属于品牌/产品系列/营销词的词表（S3 / A8：防止 "Blue Ocean"、"Max Power" 被误判为实名自然人）。 */
const BRAND_OR_PRODUCT_WORDS = new Set([
  'blue', 'ocean', 'power', 'serie', 'series', 'premium', 'ultra', 'turbo', 'eco',
  'aqua', 'thermo', 'hydro', 'aero', 'mega', 'super', 'apex', 'nexus', 'quantum',
  'fusion', 'crystal', 'horizon', 'summit', 'vertex', 'matrix', 'pulse', 'spark',
  'wave', 'flow', 'cloud', 'swift', 'rapid', 'smart', 'prime', 'next', 'pure', 'flex',
  'plus', 'pro', 'cyber', 'techno', 'micro', 'macro', 'multi', 'omni', 'opti', 'poly',
  'star', 'gold', 'silver', 'solar', 'laser', 'fiber', 'fibre', 'compact', 'modular',
]);

const NON_NAME_LINE_WORDS = new Set([
  ...NON_NAME_EMAIL_WORDS,
  ...PLACEHOLDER_NAME_SEGMENTS,
  'street', 'road', 'avenue', 'lane', 'drive', 'way', 'close', 'court', 'place', 'square',
  'park', 'estate', 'house', 'tower', 'strasse', 'weg', 'platz', 'allee', 'ring', 'gasse',
  'rue', 'boulevard', 'via', 'viale', 'piazza', 'calle', 'straat', 'postfach', 'germany',
  'deutschland', 'france', 'italy', 'italia', 'spain', 'england', 'scotland', 'kingdom',
  'united', 'about', 'home', 'products', 'product', 'news', 'events', 'menu', 'login',
  'cookie', 'cookies', 'policy', 'terms', 'copyright', 'reserved', 'more', 'details',
  'read', 'click', 'visit', 'download', 'brochure', 'catalogue', 'catalog', 'back', 'next',
  'previous', 'search', 'filter', 'call', 'send', 'submit', 'phone', 'telephone', 'telefon',
  'fax', 'telefax', 'website', 'homepage', 'address', 'anschrift', 'location', 'locations',
  'industrial', 'compressor', 'compressors', 'chiller', 'chillers', 'pump', 'pumps', 'valve',
  'valves', 'inverter', 'inverters', 'motor', 'motors', 'drive', 'drives', 'solar', 'energy',
  'plastic', 'plastics', 'packaging', 'machine', 'machines', 'machinery', 'equipment',
  'automation', 'hydraulic', 'hydraulics', 'pneumatic', 'cooling', 'heating', 'air', 'oil',
  'lubricated', 'screw', 'piston', 'rotary', 'variable', 'speed', 'power', 'electric',
  'refrigeration', 'finiture', 'stampi', 'lavaggio', 'stampaggio', 'officina', 'meccanica',
  'plastica', 'impianti', 'servizi', 'azienda', 'contatti', 'prodotti', 'soluzioni', 'sistemi',
  'macchine', 'attrezzature', 'componenti', 'ricambi', 'manutenzione', 'automazione',
  'climatizzazione', 'riscaldamento', 'condizionamento', 'ventilazione', 'refrigerazione',
  'filtrazione', 'trattamento', 'lavorazioni', 'rivestimenti', 'carpenteria', 'fonderia',
  'pavimentazioni', 'molding', 'moulding', 'machining', 'welding', 'fabrication', 'filtration',
  'ventilation', 'conditioning', 'electronics', 'electrical', 'mechanical', 'plumbing',
  'robotics', 'distribution', 'wholesale', 'components', 'controls', 'instrumentation',
  'installation', 'maintenance', 'calibration', 'testing', 'inspection', 'certification',
  'managing', 'executive', 'senior', 'junior', 'sales', 'commercial', 'technical', 'financial',
  'operating', 'regional', 'national', 'international', 'export', 'import', 'buying',
  'purchasing', 'procurement', 'customer', 'client', 'account', 'business', 'development',
  'project', 'engineering', 'operations', 'production', 'quality', 'director', 'manager',
  'officer', 'president', 'chairman', 'founder', 'owner', 'partner', 'specialist', 'engineer',
  'coordinator', 'supervisor', 'assistant', 'consultant', 'advisor', 'representative',
  'geschaeftsfuehrer', 'geschaeftsfuehrerin', 'vertriebsleiter', 'einkaufsleiter', 'prokurist',
  'inhaber', 'inhaberin', 'amministratore', 'direttore', 'responsabile', 'directeur', 'gerant',
  'referenzen', 'kundenstimmen', 'kontaktformular', 'ansprechpartner', 'ansprechpartnerin',
]);

const VALID_NAME_WORD_RE = /^[\p{Lu}][\p{Ll}'’-]{1,24}(?:-[\p{Lu}][\p{Ll}'’-]{1,24})?$/u;
const INITIAL_NAME_WORD_RE = /^[\p{Lu}]\.?$/u;
const ALLCAPS_NAME_WORD_RE = /^[\p{Lu}]{2,20}(?:-[\p{Lu}]{2,20})?$/u;

/** M5：法律声明、引号/感叹号证言、通用栏目标题一律拒收，不得充当职务。 */
const INVALID_TITLE_NOISE_RE =
  /[§„“”«»"!?]|i\.?\s*s\.?\s*d\.?|\b(?:mstv|tmg|rstv|mdstv|ddg|verantwortlich|inhaltlich|vertreten\s+durch|registergericht|amtsgericht|handelsregister|umsatzsteuer|ust-?id|impressum|datenschutz|haftungsausschluss|kontaktformular|referenzen|kundenstimmen|testimonials?)\b/iu;

const GENERIC_SECTION_TITLE_RE =
  /^(?:(?:ihr[er]?|unser[er]?|your|our)\s+)?(?:ansprechpartner(?:in|innen)?|kontakt(?:person(?:en)?|formular|daten|e)?|contact(?:\s+(?:person|us|form|details))?|team|mitarbeiter(?:innen)?|people|staff|about(?:\s+us)?|über\s+uns|home|startseite|produkte|products|service|services|karriere|careers?|referenzen|kundenstimmen|testimonials?)$/iu;

const EXPLICIT_ROLE_TITLE_RE =
  /\b(?:geschäftsführ\p{L}*|geschaeftsfuehr\p{L}*|geschäftsleitung|geschaeftsleitung|vorstand|prokurist(?:in)?|inhaber(?:in)?|vertrieb\p{L}*|einkauf\p{L}*|beschaffung|projektleit\p{L}*|betriebsleit\p{L}*|werksleit\p{L}*|abteilungsleit\p{L}*|teamleit\p{L}*|bereichsleit\p{L}*|technische\p{L}*\s+leit\p{L}*|kaufmännische\p{L}*\s+leit\p{L}*|direttore|amministratore|responsabile|directeur|gérant|gerant|presidente|director|manager|head\s+of|chief|ceo|cfo|cto|coo|cmo|cio|vp|vice\s+president|president|founder|co-founder|owner|partner|managing|executive|leadership|sales|commercial|commerciale|vendite|ventas|ventes|procurement|purchasing|sourcing|supply\s+chain|marketing|engineering|engineer|operations|production|quality|logistics|finance|controlling|account|key\s+account|business\s+development|export|import|product\s+line|specialist|coordinator|supervisor|consultant|advisor|representative|assistenz|assistant)\b/iu;

const TESTIMONIAL_LINE_RE =
  /[„“”«»"]|\b(?:kunde|customer\s+quote|testimonial|kundenstimme|referenz)\b/iu;

/** 严格校验官网职务字符串（M5 + S3）：去噪音、拒法律声明/栏目标题/证言，且必须带有明确角色信号。 */
export function validateWebsiteContactTitle(
  rawTitle: string | undefined,
  fullName: string,
  company: { name?: string; domain?: string },
): string | undefined {
  if (!rawTitle) return undefined;
  const trimmed = rawTitle.replace(/^#+\s*/u, '').replace(/[:：]\s*$/u, '').trim();
  if (!trimmed || trimmed.length < 2 || trimmed.length > 80) return undefined;
  if (INVALID_TITLE_NOISE_RE.test(trimmed)) return undefined;
  if (GENERIC_SECTION_TITLE_RE.test(trimmed)) return undefined;
  if (/@|https?:\/\/|www\.|mailto:|tel:|^\+?\d[\d\s()./-]{5,}$/iu.test(trimmed)) return undefined;
  const cleaned = cleanDiscoveredContactTitle(trimmed, fullName);
  if (!cleaned || cleaned.length < 2 || cleaned.length > 80) return undefined;
  if (INVALID_TITLE_NOISE_RE.test(cleaned) || GENERIC_SECTION_TITLE_RE.test(cleaned)) return undefined;
  if (looksLikeOrganizationName(cleaned)) {
    // 允许如 "CFO der Acme GmbH" 但拒收纯公司名
    if (classifyContactBuyingRole(cleaned).track === 'other' && !EXPLICIT_ROLE_TITLE_RE.test(cleaned)) {
      return undefined;
    }
  }
  const hasRole =
    classifyContactBuyingRole(cleaned).track !== 'other' ||
    EXPLICIT_ROLE_TITLE_RE.test(cleaned) ||
    hasRoleEvidence(cleaned, fullName, { name: company.name ?? '', domain: company.domain });
  if (!hasRole) return undefined;
  return cleaned;
}

function cleanWebsitePersonCandidate(
  raw: string,
  companyName?: string,
): string | undefined {
  const trimmed = raw
    .replace(/^#+\s*/u, '')
    .replace(/\s+/gu, ' ')
    .replace(/^[,;:\-–—•·|\s]+|[,;:\-–—•·|\s]+$/gu, '')
    .trim();
  if (!trimmed || trimmed.length < 4 || trimmed.length > 72) return undefined;
  if (/[\d@/\\:;[\]<>"“”„«»?!*®™©+=%$€£&|]/u.test(trimmed)) return undefined;
  const cleaned = cleanPersonName(trimmed);
  if (!cleaned) return undefined;
  if (looksLikeOrganizationName(cleaned)) return undefined;
  if (isPlaceholderContact({ fullName: cleaned }) || isJunkContactCandidate({ fullName: cleaned })) {
    return undefined;
  }

  const words = cleaned.split(/\s+/u).filter(Boolean);
  if (words.length < 2 || words.length > 5) return undefined;
  let nonInitialCount = 0;
  let properCount = 0;
  let brandWordCount = 0;
  for (let i = 0; i < words.length; i += 1) {
    const w = words[i]!;
    const folded = foldLatinAscii(w).replace(/[^a-z-]/gu, '');
    if (!folded) return undefined;
    const isParticle = i > 0 && i < words.length - 1 && SURNAME_PARTICLES.has(folded);
    if (isParticle) continue;
    if (VALID_NAME_WORD_RE.test(w)) {
      properCount += 1;
      nonInitialCount += 1;
    } else if (ALLCAPS_NAME_WORD_RE.test(w) && words.length <= 3) {
      nonInitialCount += 1;
    } else if (INITIAL_NAME_WORD_RE.test(w) && i > 0 && i < words.length - 1) {
      // Middle initial allowed
    } else {
      return undefined;
    }
    if (NON_NAME_LINE_WORDS.has(folded)) return undefined;
    if (folded.includes('-') && folded.split('-').some((sub) => NON_NAME_LINE_WORDS.has(sub))) {
      return undefined;
    }
    if (BRAND_OR_PRODUCT_WORDS.has(folded)) {
      brandWordCount += 1;
    }
  }
  if (nonInitialCount < 2) return undefined;
  // S3/A8：若所有非首字母词均为品牌/产品系列词（如 "Blue Ocean"、"Max Power"），拒收为实名自然人
  if (brandWordCount >= nonInitialCount) return undefined;
  // 若含明显产品系列词（ocean/power/serie/turbo/ultra/premium）且另一词不在常见人名表内，同样拒收
  if (
    brandWordCount >= 1 &&
    words.every((w) => {
      const f = foldLatinAscii(w).replace(/[^a-z]/gu, '');
      return BRAND_OR_PRODUCT_WORDS.has(f) || !COMMON_GIVEN_NAMES.has(f);
    })
  ) {
    return undefined;
  }
  if (properCount === 0 && words.some((w) => w.length <= 2)) return undefined;
  if (personNameParts(cleaned) === null) return undefined;

  if (companyName?.trim()) {
    const a = normalizeCompanyName(cleaned);
    const b = normalizeCompanyName(companyName);
    if (a && b && a === b) return undefined;
  }
  return cleaned;
}

/**
 * 线性 O(N) 扫描 HTML 里的 `<script type="application/ld+json">` 块（M4）：
 * 先截断至 600KB，再用 `indexOf` 扫描；若无 `</script` 立即 `break`，
 * 彻底杜绝未闭合标签触发正则平方级回溯。
 */
function extractJsonLdPeopleFromHtml(
  html: string,
  pageUrl: string,
  companyDomain: string,
  companyName?: string,
  countryHint?: string,
): WebsitePersonCandidate[] {
  if (!html) return [];
  const bounded = html.slice(0, MAX_HTML_SCAN_BYTES);
  const out: WebsitePersonCandidate[] = [];
  const normDomain = canonicalizeSuppressionValue('domain', companyDomain);
  const companyInfo = { name: companyName, domain: companyDomain };

  // M5：复用共享 JSON-LD 角色图判定，仅收 Organization.employee/founder/member、ContactPoint
  // 或团队/联系页非 author Person；博客文章作者不建在职员工。
  const eligibleNodes = extractEligibleJsonLdPersonNodesFromHtml(bounded, pageUrl);
  for (const rec of eligibleNodes) {
    if (typeof rec.name !== 'string') continue;
    const fullName = cleanWebsitePersonCandidate(rec.name, companyName);
    if (!fullName) continue;
    const rawEmail = typeof rec.email === 'string' ? rec.email.replace(/^mailto:/iu, '').trim() : undefined;
    const cleanedEmail = rawEmail ? cleanEmail(rawEmail)?.value : undefined;
    const emailHost = cleanedEmail ? canonicalizeSuppressionValue('domain', cleanedEmail.split('@')[1] ?? '') : null;
    const email =
      cleanedEmail &&
      normDomain &&
      emailHost &&
      (emailHost === normDomain || emailHost.endsWith(`.${normDomain}`)) &&
      !isBusinessRoleMailbox(cleanedEmail) &&
      !isRecruitmentMailbox(cleanedEmail)
        ? cleanedEmail
        : undefined;
    const rawTitle = typeof rec.jobTitle === 'string' ? rec.jobTitle : undefined;
    const title = validateWebsiteContactTitle(rawTitle, fullName, companyInfo);

    // N2M 红线（取舍 #1/#3）：JSON-LD Person 旧分支不再直接写 telephone / whatsapp / 非职业 IM，
    // 只保留确定性自标识字段（fullName / title / email / linkedin / xing），电话与 IM 统一走模型核对通道。
    const rawSameAs =
      typeof rec.sameAs === 'string'
        ? [rec.sameAs]
        : Array.isArray(rec.sameAs)
          ? rec.sameAs.filter((v): v is string => typeof v === 'string')
          : [];
    let linkedin: string | undefined;
    let xing: string | undefined;
    for (const link of rawSameAs) {
      const social = classifyPersonalSocialOrImUrl(link, {
        allowOwnSiteEntertainment: true,
        countryHint,
      });
      if (!social) continue;
      if (social.type === 'linkedin' && !linkedin) linkedin = social.value;
      else if (social.type === 'xing' && !xing) xing = social.value;
    }

    out.push({
      fullName,
      ...(title ? { title } : {}),
      ...(email ? { email, boundEmails: [email] } : {}),
      ...(linkedin ? { linkedin } : {}),
      ...(xing ? { xing } : {}),
      sourcePage: pageUrl,
      fromStructuredCard: true,
    });
  }
  return out;
}

function extractInlineNameAndTitleFromLine(
  line: string,
  company: { name?: string; domain?: string },
): { fullName: string; title?: string; isTestimonial?: boolean } | undefined {
  const plain = line.replace(/^#+\s*/u, '').trim();
  if (!plain || plain.length < 4 || plain.length > 160) return undefined;
  if (/@|https?:\/\/|www\./iu.test(plain)) return undefined;

  // M5：客户证言/带引号句子（如 „Top Service!" – Anna Keller, Einkaufsleiterin, Kunde Beta AG）不把引文当职务，也不把客户方人物误抽成目标公司员工
  if (TESTIMONIAL_LINE_RE.test(plain)) return undefined;

  const labeled = LABELED_PERSON_RE.exec(plain);
  if (labeled) {
    const val = labeled[1]!.trim();
    const direct = cleanWebsitePersonCandidate(val, company.name);
    if (direct) return { fullName: direct };
  }

  const honorific = HONORIFIC_LINE_RE.exec(plain);
  if (honorific) {
    const direct = cleanWebsitePersonCandidate(plain, company.name);
    if (direct) return { fullName: direct };
  }

  // "Title: Name"（严格校验冒号左边必须通过 validateWebsiteContactTitle，M5 拦截 "Verantwortlich i.S.d. § 18 Abs. 2 MStV:"）
  const colonIdx = plain.indexOf(':');
  if (colonIdx > 2 && colonIdx < 80) {
    const left = plain.slice(0, colonIdx).trim();
    const right = plain.slice(colonIdx + 1).trim();
    const rightName = cleanWebsitePersonCandidate(right, company.name);
    if (rightName) {
      const title = validateWebsiteContactTitle(left, rightName, company);
      return { fullName: rightName, ...(title ? { title } : {}) };
    }
  }

  const parts = plain.split(/\s*[|·]\s*|\s+[–—-]\s+|,\s+/u).map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2 && parts.length <= 4) {
    const firstAsName = cleanWebsitePersonCandidate(parts[0]!, company.name);
    if (firstAsName) {
      const rawTitle = parts.slice(1).join(', ');
      const title = validateWebsiteContactTitle(rawTitle, firstAsName, company);
      return { fullName: firstAsName, ...(title ? { title } : {}) };
    }
  }

  const bare = cleanWebsitePersonCandidate(plain, company.name);
  if (bare) return { fullName: bare };
  return undefined;
}

/** O(1) 邻近行职务推断（不扫全文，彻底消除 M4 平方级 CPU，同时正确处理 A3 职务在姓名上方的布局）。 */
function inferLocalTitleFromStructuredLines(
  lines: readonly string[],
  personIndex: number,
  fullName: string,
  company: { name?: string; domain?: string },
  currentSectionHeading: string | undefined,
  claimedTitleLines: Set<number>,
): string | undefined {
  const prevIdx = personIndex - 1;
  const nextIdx = personIndex + 1;
  const prevLine = prevIdx >= 0 ? lines[prevIdx] : undefined;
  const nextLine = nextIdx < lines.length ? lines[nextIdx] : undefined;
  const nextNextLine = personIndex + 2 < lines.length ? lines[personIndex + 2] : undefined;

  const prevTitle =
    prevLine && !/^#{1,4}\s+/u.test(prevLine) && !claimedTitleLines.has(prevIdx)
      ? validateWebsiteContactTitle(prevLine, fullName, company)
      : undefined;
  const nextTitle =
    nextLine && !/^#{1,4}\s+/u.test(nextLine) && !claimedTitleLines.has(nextIdx)
      ? validateWebsiteContactTitle(nextLine, fullName, company)
      : undefined;

  // 若上方是未认领的有效职务，且下方不是职务或下方职务紧跟着另一位人物/标题（A3：职务在姓名上方），优先取上方职务
  const nextTitlePrecedesAnotherHeadingOrPerson = Boolean(
    nextTitle &&
      nextNextLine &&
      (/^#{1,4}\s+/u.test(nextNextLine) || Boolean(cleanWebsitePersonCandidate(nextNextLine, company.name))),
  );
  if (prevTitle && (!nextTitle || nextTitlePrecedesAnotherHeadingOrPerson)) {
    claimedTitleLines.add(prevIdx);
    return prevTitle;
  }
  if (nextTitle) {
    claimedTitleLines.add(nextIdx);
    return nextTitle;
  }
  if (prevTitle) {
    claimedTitleLines.add(prevIdx);
    return prevTitle;
  }
  // 向下再看 1 行（例如名称后隔了一行部门副标）
  const next2Idx = personIndex + 2;
  const next2Line = next2Idx < lines.length ? lines[next2Idx] : undefined;
  if (
    nextLine &&
    !/^#{1,4}\s+/u.test(nextLine) &&
    !cleanWebsitePersonCandidate(nextLine, company.name) &&
    next2Line &&
    !/^#{1,4}\s+/u.test(next2Line) &&
    !claimedTitleLines.has(next2Idx)
  ) {
    const next2Title = validateWebsiteContactTitle(next2Line, fullName, company);
    if (next2Title) {
      claimedTitleLines.add(next2Idx);
      return next2Title;
    }
  }
  return currentSectionHeading;
}

const COMPACT_CARD_TAGS = new Set(['tr', 'li', 'article', 'div', 'section', 'p', 'dd', 'td', 'figure', 'address']);

function extractCardPeopleNearEmailsInHtml(
  html: string,
  pageUrl: string,
  companyEmails: ReadonlySet<string>,
  company: { name?: string; domain: string },
): WebsitePersonCandidate[] {
  if (!html || companyEmails.size === 0) return [];
  const bounded = html.slice(0, MAX_HTML_SCAN_BYTES);
  const out: WebsitePersonCandidate[] = [];
  let doc: Document;
  try {
    doc = parseHTML(bounded).document as unknown as Document;
  } catch {
    return [];
  }

  const processedContainers = new Set<Element>();
  const anchors = Array.from(doc.querySelectorAll('a[href^="mailto:" i]'));
  for (const anchor of anchors) {
    const rawHref = (anchor.getAttribute('href') ?? '').replace(/^mailto:\s*/iu, '').split(/[?#]/u, 1)[0] ?? '';
    let decoded = rawHref;
    try {
      decoded = decodeURIComponent(rawHref);
    } catch {
      // keep raw
    }
    const email = cleanEmail(decoded)?.value;
    if (!email || !companyEmails.has(email)) continue;

    let container: Element | null = anchor.parentElement;
    let bestCard: Element | null = null;
    for (let depth = 0; depth < 5 && container; depth += 1) {
      const tag = (container.localName ?? '').toLowerCase();
      if (tag === 'body' || tag === 'html' || tag === 'main') break;
      const text = (container.textContent ?? '').replace(/\s+/gu, ' ').trim();
      if (text.length > 700) break;
      if (COMPACT_CARD_TAGS.has(tag) && text.length >= 12) {
        const cardEmails = new Set(
          extractPublicContacts([{ url: pageUrl, text }], 10)
            .filter((c) => c.type === 'email')
            .map((c) => c.value.toLowerCase()),
        );
        for (const a of Array.from(container.querySelectorAll('a[href^="mailto:" i]'))) {
          const h = (a.getAttribute('href') ?? '').replace(/^mailto:\s*/iu, '').split(/[?#]/u, 1)[0] ?? '';
          const ce = cleanEmail(h)?.value;
          if (ce && companyEmails.has(ce)) cardEmails.add(ce);
        }
        const personalCardEmails = [...cardEmails].filter((e) => companyEmails.has(e));
        if (personalCardEmails.length <= 1) {
          bestCard = container;
          const probeLines = extractStructuredTeamPageText(`<body>${container.innerHTML}</body>`)
            .split(/\r?\n/u)
            .map((l) => l.trim())
            .filter(Boolean);
          if (probeLines.some((line) => Boolean(extractInlineNameAndTitleFromLine(line, company)))) {
            break;
          }
        } else {
          break;
        }
      }
      container = container.parentElement;
    }

    if (!bestCard || processedContainers.has(bestCard)) continue;
    processedContainers.add(bestCard);

    const cardStructured = extractStructuredTeamPageText(`<body>${bestCard.innerHTML}</body>`);
    const lines = cardStructured
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .filter(Boolean);
    const cardPeople: Array<{ fullName: string; title?: string }> = [];
    const seenNames = new Set<string>();
    const claimedTitleLines = new Set<number>();
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      const parsed = extractInlineNameAndTitleFromLine(line, company);
      if (!parsed) continue;
      const key = foldLatinAscii(parsed.fullName);
      if (seenNames.has(key)) continue;
      seenNames.add(key);
      const title =
        parsed.title ??
        inferLocalTitleFromStructuredLines(lines, i, parsed.fullName, company, undefined, claimedTitleLines);
      cardPeople.push({ fullName: parsed.fullName, ...(title ? { title } : {}) });
    }
    if (cardPeople.length === 1) {
      const person = cardPeople[0]!;
      out.push({
        fullName: person.fullName,
        ...(person.title ? { title: person.title } : {}),
        boundEmails: [email],
        sourcePage: pageUrl,
      });
    } else {
      for (const person of cardPeople) {
        out.push({
          fullName: person.fullName,
          ...(person.title ? { title: person.title } : {}),
          sourcePage: pageUrl,
        });
      }
    }
  }
  return out;
}

/** 预构建本站邮箱的 O(1) 快速佐证索引（用于 M4 线性扫描大名录页时零回溯判断某人是否被邮箱佐证）。 */
function buildEmailCorroborationSets(companyEmails: ReadonlySet<string>): {
  lpNorms: Set<string>;
  multiSegmentWords: Set<string>;
} {
  const lpNorms = new Set<string>();
  const multiSegmentWords = new Set<string>();
  for (const email of companyEmails) {
    const parsed = parseEmailLocalForMatching(email);
    if (!parsed) continue;
    lpNorms.add(parsed.lpNorm);
    if (parsed.segments.length >= 2) {
      for (const seg of parsed.segments) {
        if (seg.length >= 3) multiSegmentWords.add(seg);
      }
    }
  }
  return { lpNorms, multiSegmentWords };
}

function isCandidateCorroboratedByEmailsO1(
  prepared: PreparedAttributionPerson,
  emailIndex: { lpNorms: ReadonlySet<string>; multiSegmentWords: ReadonlySet<string> },
): boolean {
  for (const key of prepared.v5CrossKeys) {
    if (emailIndex.lpNorms.has(key)) return true;
  }
  for (const key of prepared.v5SamePageOnlyKeys) {
    if (emailIndex.lpNorms.has(key)) return true;
  }
  for (const word of prepared.v3QualifyingWords) {
    if (emailIndex.multiSegmentWords.has(word)) return true;
  }
  return false;
}

/**
 * 从已抓回的官网页面（HTML + 纯文本）确定性抽取候选人物（姓名、职务、局部绑定邮箱、来源页）。
 * 线性 O(L + E) 实现，大名录页与坏 HTML 均保持在百毫秒内：
 *  1) HTML `<script type="application/ld+json">` 中的 `Person` 对象（线性 `indexOf` 扫描）；
 *  2) Impressum/法定声明页的法定代表人（`extractStatutoryDirectorsFromHtml`）；
 *  3) 紧邻个人邮箱的紧凑 DOM 卡片；
 *  4) 页面结构化文本中的人物行（S3：无邮箱佐证时必须带有效角色信号职务；单页无邮箱佐证候选上限 300 人）。
 */
/** 线性 O(N) 剥离 script/style/noscript/svg/template 块，避免传给法定代表人正则时遇未闭合标签触发平方级回溯（M4 / R2）。 */
function stripHiddenHtmlBlocksLinear(html: string): string {
  const bounded = html.slice(0, MAX_HTML_SCAN_BYTES);
  const lower = bounded.toLowerCase();
  const skipTags = ['script', 'style', 'noscript', 'svg', 'template'];
  const out: string[] = [];
  let cursor = 0;
  while (cursor < bounded.length) {
    const lt = bounded.indexOf('<', cursor);
    if (lt === -1) {
      out.push(bounded.slice(cursor));
      break;
    }
    if (lt > cursor) out.push(bounded.slice(cursor, lt));
    const gt = bounded.indexOf('>', lt + 1);
    if (gt === -1) {
      out.push(bounded.slice(lt));
      break;
    }
    let matchedTag: string | undefined;
    for (const tag of skipTags) {
      if (lower.startsWith(`<${tag}`, lt)) {
        const ch = lower[lt + 1 + tag.length];
        if (ch === '>' || ch === '/' || ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r') {
          matchedTag = tag;
          break;
        }
      }
    }
    if (!matchedTag) {
      out.push(bounded.slice(lt, gt + 1));
      cursor = gt + 1;
      continue;
    }
    const closeNeedle = `</${matchedTag}`;
    const closeIdx = lower.indexOf(closeNeedle, gt + 1);
    if (closeIdx === -1) {
      // 未闭合隐藏块：直接截断跳过剩余隐藏文本（O(N)）
      out.push(' ');
      break;
    }
    const closeGt = lower.indexOf('>', closeIdx + closeNeedle.length);
    out.push(' ');
    cursor = closeGt === -1 ? bounded.length : closeGt + 1;
  }
  return out.join('');
}

export function extractWebsitePagePeople(
  pages: readonly WebsitePageInput[],
  companyEmails: ReadonlySet<string>,
  company: { name?: string; domain: string; country?: string },
  options?: {
    readonly verifiedOrigins?: readonly string[];
    readonly precomputedPageExtractions?: ReadonlyMap<string, PageContactExtractionOutcome>;
  },
): WebsitePersonCandidate[] {
  interface MutableWebsitePerson {
    fullName: string;
    title?: string;
    email?: string;
    phone?: string;
    phoneType?: ContactPhoneType;
    phoneExt?: string;
    phoneAlsoCompanyHotline?: boolean;
    phonePageLocation?: NumberPageLocation;
    phoneLabelStatus?: NumberLabelStatus;
    phoneRawLabel?: string;
    additionalPhones: StructuredPersonPhone[];
    whatsapp?: string;
    whatsappAlsoCompanyHotline?: boolean;
    whatsappPageLocation?: NumberPageLocation;
    whatsappLabelStatus?: NumberLabelStatus;
    whatsappRawLabel?: string;
    linkedin?: string;
    xing?: string;
    additionalPoints: Array<{
      type: PersonAdditionalPointType;
      value: string;
      alsoCompanyHotline?: boolean;
      pageLocation?: NumberPageLocation;
      labelStatus?: NumberLabelStatus;
      rawLabel?: string;
    }>;
    sourcePage: string;
    boundEmails: Set<string>;
    fromStructuredCard: boolean;
    fromModelVerified: boolean;
  }

  const byName = new Map<string, MutableWebsitePerson[]>();

  const upsertPerson = (candidate: WebsitePersonCandidate): void => {
    const key = normEvalName(candidate.fullName);
    if (!key) return;
    let bucket = byName.get(key);
    if (!bucket) {
      bucket = [];
      byName.set(key, bucket);
    }
    // 缺口 1 防撞：同名候选用共享冲突检查判定，带不同分机/手机/直拨座机/邮箱/IM 时绝不合并
    const existing = bucket.find((entry) => !hasInPagePersonChannelConflict(entry, candidate));
    if (!existing) {
      bucket.push({
        fullName: candidate.fullName,
        ...(candidate.title ? { title: candidate.title } : {}),
        ...(candidate.email ? { email: candidate.email } : {}),
        ...(candidate.phone ? { phone: candidate.phone } : {}),
        ...(candidate.phoneType ? { phoneType: candidate.phoneType } : {}),
        ...(candidate.phoneExt ? { phoneExt: candidate.phoneExt } : {}),
        ...(candidate.phoneAlsoCompanyHotline ? { phoneAlsoCompanyHotline: true } : {}),
        ...(candidate.phonePageLocation ? { phonePageLocation: candidate.phonePageLocation } : {}),
        ...(candidate.phoneLabelStatus ? { phoneLabelStatus: candidate.phoneLabelStatus } : {}),
        ...(candidate.phoneRawLabel ? { phoneRawLabel: candidate.phoneRawLabel } : {}),
        additionalPhones: [...(candidate.additionalPhones ?? [])],
        ...(candidate.whatsapp ? { whatsapp: candidate.whatsapp } : {}),
        ...(candidate.whatsappAlsoCompanyHotline ? { whatsappAlsoCompanyHotline: true } : {}),
        ...(candidate.whatsappPageLocation ? { whatsappPageLocation: candidate.whatsappPageLocation } : {}),
        ...(candidate.whatsappLabelStatus ? { whatsappLabelStatus: candidate.whatsappLabelStatus } : {}),
        ...(candidate.whatsappRawLabel ? { whatsappRawLabel: candidate.whatsappRawLabel } : {}),
        ...(candidate.linkedin ? { linkedin: candidate.linkedin } : {}),
        ...(candidate.xing ? { xing: candidate.xing } : {}),
        additionalPoints: [...(candidate.additionalPoints ?? [])],
        sourcePage: candidate.sourcePage,
        boundEmails: new Set(candidate.boundEmails ?? []),
        fromStructuredCard: Boolean(candidate.fromStructuredCard),
        fromModelVerified: Boolean(candidate.fromModelVerified),
      });
      return;
    }
    if (!existing.title && candidate.title) existing.title = candidate.title;
    if (!existing.email && candidate.email) existing.email = candidate.email;
    if (!existing.phone && candidate.phone) {
      existing.phone = candidate.phone;
      existing.phoneType = candidate.phoneType;
      existing.phoneExt = candidate.phoneExt;
      existing.phoneAlsoCompanyHotline = candidate.phoneAlsoCompanyHotline;
      existing.phonePageLocation = candidate.phonePageLocation;
      existing.phoneLabelStatus = candidate.phoneLabelStatus;
      existing.phoneRawLabel = candidate.phoneRawLabel;
    } else if (candidate.phone) {
      const seenPhones = new Set<string>([
        `${existing.phone}|${existing.phoneExt ?? ''}`,
        ...existing.additionalPhones.map((p) => `${p.value}|${p.phoneExt ?? ''}`),
      ]);
      const candKey = `${candidate.phone}|${candidate.phoneExt ?? ''}`;
      if (`${existing.phone}|${existing.phoneExt ?? ''}` === candKey && candidate.phoneAlsoCompanyHotline) {
        existing.phoneAlsoCompanyHotline = true;
      } else if (!seenPhones.has(candKey)) {
        existing.additionalPhones.push({
          value: candidate.phone,
          phoneType: candidate.phoneType ?? 'unknown',
          ...(candidate.phoneExt ? { phoneExt: candidate.phoneExt } : {}),
          isDirectOrMobile: candidate.phoneType === 'mobile' || Boolean(candidate.phoneExt),
          ...(candidate.phoneAlsoCompanyHotline ? { alsoCompanyHotline: true } : {}),
          ...(candidate.phonePageLocation ? { pageLocation: candidate.phonePageLocation } : {}),
          ...(candidate.phoneLabelStatus ? { labelStatus: candidate.phoneLabelStatus } : {}),
          ...(candidate.phoneRawLabel ? { rawLabel: candidate.phoneRawLabel } : {}),
        });
      }
    }
    if (candidate.additionalPhones?.length) {
      const seenPhones = new Set<string>([
        ...(existing.phone ? [`${existing.phone}|${existing.phoneExt ?? ''}`] : []),
        ...existing.additionalPhones.map((p) => `${p.value}|${p.phoneExt ?? ''}`),
      ]);
      for (const ap of candidate.additionalPhones) {
        const apKey = `${ap.value}|${ap.phoneExt ?? ''}`;
        if (!seenPhones.has(apKey)) {
          seenPhones.add(apKey);
          existing.additionalPhones.push(ap);
        }
      }
    }
    if (!existing.whatsapp && candidate.whatsapp) {
      existing.whatsapp = candidate.whatsapp;
      existing.whatsappAlsoCompanyHotline = candidate.whatsappAlsoCompanyHotline;
      existing.whatsappPageLocation = candidate.whatsappPageLocation;
      existing.whatsappLabelStatus = candidate.whatsappLabelStatus;
      existing.whatsappRawLabel = candidate.whatsappRawLabel;
    } else if (
      existing.whatsapp &&
      candidate.whatsapp &&
      candidate.whatsappAlsoCompanyHotline &&
      existing.whatsapp.toLowerCase() === candidate.whatsapp.toLowerCase()
    ) {
      existing.whatsappAlsoCompanyHotline = true;
    }
    if (!existing.linkedin && candidate.linkedin) existing.linkedin = candidate.linkedin;
    if (!existing.xing && candidate.xing) existing.xing = candidate.xing;
    if (candidate.additionalPoints?.length) {
      const seenPts = new Set(existing.additionalPoints.map((p) => `${p.type}:${p.value.toLowerCase()}`));
      for (const pt of candidate.additionalPoints) {
        const ptKey = `${pt.type}:${pt.value.toLowerCase()}`;
        if (!seenPts.has(ptKey)) {
          seenPts.add(ptKey);
          existing.additionalPoints.push(pt);
        }
      }
    }
    if (candidate.fromStructuredCard) existing.fromStructuredCard = true;
    if (candidate.fromModelVerified) existing.fromModelVerified = true;
    for (const e of candidate.boundEmails ?? []) existing.boundEmails.add(e);
  };

  const companyWords = buildCompanyWordSet(company.name, company.domain);
  const emailIndex = buildEmailCorroborationSets(companyEmails);

  for (const page of pages) {
    // All evidence on this page, including text-only and precomputed people, shares its origin.
    if (!isCompanyWebsitePageUrl(page.url, company.domain, options?.verifiedOrigins)) continue;
    if (page.html) {
      for (const person of extractJsonLdPeopleFromHtml(
        page.html,
        page.url,
        company.domain,
        company.name,
        company.country,
      )) {
        upsertPerson(person);
      }
      // N2M（方式 A / 取舍 #1、#3）：优先读取协调入口预计算结果；未预计算（如同步离线直调）时，
      // 强制走 5 类白名单安全回退，严禁将规则抽取器的个人电话/WhatsApp/IM 直接落库。
      const precomputed = options?.precomputedPageExtractions?.get(page.url);
      const cardPeople = precomputed
        ? precomputed.people
        : enforceWhitelistFallbackContacts({
            ruleResult: extractStructuredChannelsAndPeopleFromHtml({
              html: page.html,
              pageUrl: page.url,
              companyName: company.name,
              companyDomain: company.domain,
              verifiedOrigins: options?.verifiedOrigins,
              countryHint: company.country,
              sourceOrigin: 'own_website',
            }),
          }).people;
      const pageFromModel = precomputed?.mode === 'model_verified';
      for (const card of cardPeople) {
        const validEmail =
          card.email && companyEmails.has(card.email) ? card.email : undefined;
        const cardHasModelChannels = Boolean(
          pageFromModel &&
            (card.phone ||
              card.additionalPhones?.length ||
              card.whatsapp ||
              card.additionalPoints?.length),
        );
        upsertPerson({
          fullName: card.fullName,
          ...(card.title ? { title: card.title } : {}),
          ...(validEmail ? { email: validEmail, boundEmails: [validEmail] } : {}),
          ...(card.phone ? { phone: card.phone, phoneType: card.phoneType } : {}),
          ...(card.phoneExt ? { phoneExt: card.phoneExt } : {}),
          ...(card.phoneAlsoCompanyHotline ? { phoneAlsoCompanyHotline: true } : {}),
          ...(card.phonePageLocation ? { phonePageLocation: card.phonePageLocation } : {}),
          ...(card.phoneLabelStatus ? { phoneLabelStatus: card.phoneLabelStatus } : {}),
          ...(card.phoneRawLabel ? { phoneRawLabel: card.phoneRawLabel } : {}),
          ...(card.additionalPhones?.length ? { additionalPhones: card.additionalPhones } : {}),
          ...(card.whatsapp ? { whatsapp: card.whatsapp } : {}),
          ...(card.whatsappAlsoCompanyHotline ? { whatsappAlsoCompanyHotline: true } : {}),
          ...(card.whatsappPageLocation ? { whatsappPageLocation: card.whatsappPageLocation } : {}),
          ...(card.whatsappLabelStatus ? { whatsappLabelStatus: card.whatsappLabelStatus } : {}),
          ...(card.whatsappRawLabel ? { whatsappRawLabel: card.whatsappRawLabel } : {}),
          ...(card.linkedin ? { linkedin: card.linkedin } : {}),
          ...(card.xing ? { xing: card.xing } : {}),
          ...(card.additionalPoints?.length ? { additionalPoints: card.additionalPoints } : {}),
          sourcePage: card.sourcePage,
          fromStructuredCard: true,
          ...(cardHasModelChannels ? { fromModelVerified: true } : {}),
        });
      }
      const cleanHtmlForDirectors = stripHiddenHtmlBlocksLinear(page.html);
      for (const director of extractStatutoryDirectorsFromHtml(cleanHtmlForDirectors, page.url)) {
        const validRole = validateWebsiteContactTitle(director.role, director.name, company);
        upsertPerson({
          fullName: director.name,
          ...(validRole ? { title: validRole } : {}),
          sourcePage: director.sourceUrl,
        });
      }
      for (const person of extractCardPeopleNearEmailsInHtml(page.html, page.url, companyEmails, company)) {
        upsertPerson(person);
      }
    }

    const structuredText = page.html
      ? extractStructuredTeamPageText(page.html.slice(0, MAX_HTML_SCAN_BYTES)) || page.text
      : page.text;
    const lines = structuredText
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .filter(Boolean);

    let currentSectionHeading: string | undefined;
    const claimedTitleLines = new Set<number>();
    let uncorroboratedAddedOnPage = 0;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (line.length < 2 || line.length > 160) continue;

      if (/^#{1,4}\s+/u.test(line)) {
        const headingText = line.replace(/^#+\s*/u, '').trim();
        const headingAsPerson = extractInlineNameAndTitleFromLine(line, company);
        if (!headingAsPerson) {
          currentSectionHeading = validateWebsiteContactTitle(headingText, '', company);
          continue;
        }
      }

      if (line.length < 4) continue;
      const parsed = extractInlineNameAndTitleFromLine(line, company);
      if (!parsed) continue;

      const prepared = preparePersonForAttribution(
        { fullName: parsed.fullName, sourcePage: page.url },
        companyWords,
      );
      const corroboratedByEmail = Boolean(
        prepared && emailIndex.lpNorms.size > 0 && isCandidateCorroboratedByEmailsO1(prepared, emailIndex),
      );

      // M4：超过每页 300 位无邮箱佐证候选后，只保留被邮箱佐证的人物，防止超大名录页拖慢同步 CPU
      if (!corroboratedByEmail && uncorroboratedAddedOnPage >= MAX_PAGE_PEOPLE_UNCORROBORATED) {
        continue;
      }

      const inferredTitle =
        parsed.title ??
        inferLocalTitleFromStructuredLines(
          lines,
          i,
          parsed.fullName,
          company,
          currentSectionHeading,
          claimedTitleLines,
        );

      // S3：无邮箱佐证的人名行必须有明确角色信号（inferredTitle 已过 validateWebsiteContactTitle 角色校验）
      if (!inferredTitle && !corroboratedByEmail) continue;
      if (!corroboratedByEmail) uncorroboratedAddedOnPage += 1;

      upsertPerson({
        fullName: parsed.fullName,
        ...(inferredTitle ? { title: inferredTitle } : {}),
        sourcePage: page.url,
      });
    }
  }

  const flattened: WebsitePersonCandidate[] = [];
  for (const bucket of byName.values()) {
    for (const p of bucket) {
      flattened.push({
        fullName: p.fullName,
        ...(p.title ? { title: p.title } : {}),
        ...(p.email ? { email: p.email } : {}),
        ...(p.phone ? { phone: p.phone } : {}),
        ...(p.phoneType ? { phoneType: p.phoneType } : {}),
        ...(p.phoneExt ? { phoneExt: p.phoneExt } : {}),
        ...(p.phoneAlsoCompanyHotline ? { phoneAlsoCompanyHotline: true } : {}),
        ...(p.phonePageLocation ? { phonePageLocation: p.phonePageLocation } : {}),
        ...(p.phoneLabelStatus ? { phoneLabelStatus: p.phoneLabelStatus } : {}),
        ...(p.phoneRawLabel ? { phoneRawLabel: p.phoneRawLabel } : {}),
        ...(p.additionalPhones.length > 0 ? { additionalPhones: p.additionalPhones } : {}),
        ...(p.whatsapp ? { whatsapp: p.whatsapp } : {}),
        ...(p.whatsappAlsoCompanyHotline ? { whatsappAlsoCompanyHotline: true } : {}),
        ...(p.whatsappPageLocation ? { whatsappPageLocation: p.whatsappPageLocation } : {}),
        ...(p.whatsappLabelStatus ? { whatsappLabelStatus: p.whatsappLabelStatus } : {}),
        ...(p.whatsappRawLabel ? { whatsappRawLabel: p.whatsappRawLabel } : {}),
        ...(p.linkedin ? { linkedin: p.linkedin } : {}),
        ...(p.xing ? { xing: p.xing } : {}),
        ...(p.additionalPoints.length > 0 ? { additionalPoints: p.additionalPoints } : {}),
        sourcePage: p.sourcePage,
        ...(p.boundEmails.size > 0 ? { boundEmails: [...p.boundEmails] } : {}),
        ...(p.fromStructuredCard ? { fromStructuredCard: true } : {}),
        ...(p.fromModelVerified ? { fromModelVerified: true } : {}),
      });
    }
  }
  return flattened;
}

/** 预构建官网人物归属索引（一次构建 O(N)，每个邮箱匹配 O(1)）。 */
export interface WebsiteAttributionIndex {
  readonly prepared: readonly PreparedAttributionPerson[];
  readonly byPage: ReadonlyMap<string, readonly PreparedAttributionPerson[]>;
  readonly crossV3SingleIndex: ReadonlyMap<string, readonly PreparedAttributionPerson[]>;
  readonly crossV5Index: ReadonlyMap<string, readonly PreparedAttributionPerson[]>;
  readonly samePageV3SingleIndex: ReadonlyMap<string, ReadonlyMap<string, readonly PreparedAttributionPerson[]>>;
  readonly samePageV5Index: ReadonlyMap<string, ReadonlyMap<string, readonly PreparedAttributionPerson[]>>;
  readonly boundByEmail: ReadonlyMap<string, readonly PreparedAttributionPerson[]>;
  readonly visibleFoldedByPage: ReadonlyMap<string, string>;
  readonly structuredLinesByPage: ReadonlyMap<string, readonly string[]>;
  readonly company: { name?: string; domain: string };
}

function pushMapList<K, V>(map: Map<K, V[]>, key: K, val: V): void {
  const list = map.get(key);
  if (list) list.push(val);
  else map.set(key, [val]);
}

function pushNestedMapList<K1, K2, V>(map: Map<K1, Map<K2, V[]>>, k1: K1, k2: K2, val: V): void {
  let inner = map.get(k1);
  if (!inner) {
    inner = new Map<K2, V[]>();
    map.set(k1, inner);
  }
  pushMapList(inner, k2, val);
}

export function buildWebsiteAttributionIndex(args: {
  readonly people: readonly WebsitePersonCandidate[];
  readonly pages: readonly WebsitePageInput[];
  readonly company: { name?: string; domain: string };
}): WebsiteAttributionIndex {
  const companyWords = buildCompanyWordSet(args.company.name, args.company.domain);
  const prepared: PreparedAttributionPerson[] = [];
  const byPage = new Map<string, PreparedAttributionPerson[]>();
  const crossV3SingleIndex = new Map<string, PreparedAttributionPerson[]>();
  const crossV5Index = new Map<string, PreparedAttributionPerson[]>();
  const samePageV3SingleIndex = new Map<string, Map<string, PreparedAttributionPerson[]>>();
  const samePageV5Index = new Map<string, Map<string, PreparedAttributionPerson[]>>();
  const boundByEmail = new Map<string, PreparedAttributionPerson[]>();

  for (const person of args.people) {
    const p = preparePersonForAttribution(person, companyWords);
    if (!p) continue;
    prepared.push(p);
    pushMapList(byPage, person.sourcePage, p);

    for (const w of p.v3QualifyingWords) {
      pushMapList(crossV3SingleIndex, w, p);
      pushNestedMapList(samePageV3SingleIndex, person.sourcePage, w, p);
    }
    for (const k of p.v5CrossKeys) {
      pushMapList(crossV5Index, k, p);
      pushNestedMapList(samePageV5Index, person.sourcePage, k, p);
    }
    for (const k of p.v5SamePageOnlyKeys) {
      pushNestedMapList(samePageV5Index, person.sourcePage, k, p);
    }
    const bound = new Set<string>([
      ...(person.email ? [person.email.toLowerCase()] : []),
      ...(person.boundEmails ?? []).map((e) => e.toLowerCase()),
    ]);
    for (const email of bound) {
      pushMapList(boundByEmail, email, p);
    }
  }

  const visibleFoldedByPage = new Map<string, string>();
  const structuredLinesByPage = new Map<string, readonly string[]>();
  for (const page of args.pages) {
    const plainText = page.text || (page.html ? stripHtml(page.html.slice(0, MAX_HTML_SCAN_BYTES)) : '');
    visibleFoldedByPage.set(
      page.url,
      foldLatinAscii(plainText.replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu, ' ')),
    );
  }

  return {
    prepared,
    byPage,
    crossV3SingleIndex,
    crossV5Index,
    samePageV3SingleIndex,
    samePageV5Index,
    boundByEmail,
    visibleFoldedByPage,
    structuredLinesByPage,
    company: args.company,
  };
}

function findV3WholeWordMatches(
  parsed: ParsedEmailLocalForMatching,
  singleWordIndex: ReadonlyMap<string, readonly PreparedAttributionPerson[]> | undefined,
  pool: readonly PreparedAttributionPerson[],
): PreparedAttributionPerson[] {
  if (parsed.segments.length === 1) {
    return [...(singleWordIndex?.get(parsed.segments[0]!) ?? [])];
  }
  // 多段：先用任一 >=3 字母段缩小候选池（O(1) 命中候选），再逐段精确校验
  const narrowed = new Set<PreparedAttributionPerson>();
  if (singleWordIndex) {
    for (const seg of parsed.segments) {
      if (seg.length < 3) continue;
      for (const cand of singleWordIndex.get(seg) ?? []) narrowed.add(cand);
    }
  }
  const candidates = narrowed.size > 0 ? [...narrowed] : pool;
  return candidates.filter((p) => preparedMatchesV3WholeWord(parsed, p));
}

function uniquePeopleByName(list: readonly PreparedAttributionPerson[]): PreparedAttributionPerson[] {
  const seen = new Set<string>();
  const out: PreparedAttributionPerson[] = [];
  for (const item of list) {
    const key = foldLatinAscii(item.candidate.fullName);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

/**
 * 按 B3 + S2 严格分层规则为单条官网个人邮箱匹配归属人（基于预建索引 O(1) 查询）：
 *  1) 局部单人卡片 / JSON-LD 精确绑定（仅认严格 v3 整词优先 → 同页 v5，严禁宽松缩写或去数字规则）；
 *  2) 同页层级：先 v3 整词（唯一命中返回，多人命中停）；仅当 v3 为 0 时进同页 v5（6 种形式，唯一返回，多人停）；
 *  3) 跨页层级：先全站 v3 整词（唯一返回，多人停）；仅当 v3 为 0 时进跨页 v5（仅 4 种形式 G[0]+S/S+G[0]/G+S/S+G，唯一返回，多人停）；
 *  4) 同页字面全名兜底（仅限同页，且全名必须过 `cleanWebsitePersonCandidate`，拦截品牌/产品名）。
 */
export function matchWebsitePersonalEmailWithIndex(args: {
  readonly email: string;
  readonly sourceUrl: string;
  readonly index: WebsiteAttributionIndex;
  readonly pages: readonly WebsitePageInput[];
}): WebsitePersonCandidate | undefined {
  const { email, sourceUrl, index, pages } = args;
  const parsed = parseEmailLocalForMatching(email);

  if (parsed) {
    // 1) 同页/单人卡片显式绑定（严格按 v3 整词优先 → 同页 v5，且同页所有候选里无其他 v3 整词竞争者）
    const boundPool = index.boundByEmail.get(email.toLowerCase()) ?? [];
    if (boundPool.length > 0) {
      const boundV3 = uniquePeopleByName(boundPool.filter((p) => preparedMatchesV3WholeWord(parsed, p)));
      if (boundV3.length === 1) {
        // 确保全站 v3 整词不存在其他同名/同词冲突者（例如 A4 同页双人，A6 正文 vs JSON-LD）
        const samePageV3All = uniquePeopleByName(
          findV3WholeWordMatches(parsed, index.samePageV3SingleIndex.get(sourceUrl), index.byPage.get(sourceUrl) ?? []),
        );
        if (samePageV3All.length <= 1) return boundV3[0]!.candidate;
        return undefined;
      }
      if (boundV3.length > 1) return undefined;

      const samePageV3Check = uniquePeopleByName(
        findV3WholeWordMatches(parsed, index.samePageV3SingleIndex.get(sourceUrl), index.byPage.get(sourceUrl) ?? []),
      );
      if (samePageV3Check.length === 1) return samePageV3Check[0]!.candidate;
      if (samePageV3Check.length > 1) return undefined;

      const boundV5 = uniquePeopleByName(
        boundPool.filter((p) => p.candidate.sourcePage === sourceUrl && preparedMatchesV5(parsed, p, 'same_page')),
      );
      if (boundV5.length === 1) {
        const samePageV5All = uniquePeopleByName(index.samePageV5Index.get(sourceUrl)?.get(parsed.lpNorm) ?? []);
        if (samePageV5All.length <= 1) return boundV5[0]!.candidate;
        return undefined;
      }
    }

    // 2) 同页层级：v3 整词优先，0 命中才进同页 v5（6 种形式）
    const samePagePool = index.byPage.get(sourceUrl) ?? [];
    const samePageV3 = uniquePeopleByName(
      findV3WholeWordMatches(parsed, index.samePageV3SingleIndex.get(sourceUrl), samePagePool),
    );
    if (samePageV3.length === 1) return samePageV3[0]!.candidate;
    if (samePageV3.length > 1) return undefined;

    // 若同页无 v3 命中，但全站存在 v3 整词命中（例如 A1：paula@ 在 /contact，Paula Schmidt 在 /about，Paul Adams 在 /team），
    // v3 整词层优先级高于 v5，直接先查全站 v3 整词！
    const crossPageV3 = uniquePeopleByName(
      findV3WholeWordMatches(parsed, index.crossV3SingleIndex, index.prepared),
    );
    if (crossPageV3.length === 1) return crossPageV3[0]!.candidate;
    if (crossPageV3.length > 1) return undefined;

    // 3) 整词层全站均 0 命中，才进入同页 v5（全部 6 种形式）
    const samePageV5 = uniquePeopleByName(index.samePageV5Index.get(sourceUrl)?.get(parsed.lpNorm) ?? []);
    if (samePageV5.length === 1) return samePageV5[0]!.candidate;
    if (samePageV5.length > 1) return undefined;

    // 4) 跨页 v5（仅允许 4 种高区分度形式 G[0]+S / S+G[0] / G+S / S+G，且全站恰好 1 人命中）
    const crossPageV5 = uniquePeopleByName(index.crossV5Index.get(parsed.lpNorm) ?? []);
    if (crossPageV5.length === 1) return crossPageV5[0]!.candidate;
    if (crossPageV5.length > 1) return undefined;
  }

  // 5) S2：字面全名兜底仅限同页，且须通过 cleanWebsitePersonCandidate（防品牌/产品名误判为已核实）
  const local = email.slice(0, email.lastIndexOf('@'));
  if (/^[a-z]{2,20}[._-][a-z]{2,24}$/iu.test(local)) {
    const parts = local.split(/[._-]/u);
    const rawLiteral = parts.map(capitalizeWord).join(' ');
    const literalName = cleanWebsitePersonCandidate(rawLiteral, index.company.name);
    if (literalName) {
      const foldedNeedle = foldLatinAscii(literalName);
      const visible = index.visibleFoldedByPage.get(sourceUrl);
      if (visible && visible.includes(foldedNeedle)) {
        // 仅在同页尝试 O(L) 找一次职务，避免把非人名段落当职务
        const page = pages.find((p) => p.url === sourceUrl);
        let title: string | undefined;
        if (page) {
          const structured = page.html
            ? extractStructuredTeamPageText(page.html.slice(0, MAX_HTML_SCAN_BYTES)) || page.text
            : page.text;
          const lines = structured
            .split(/\r?\n/u)
            .map((l) => l.trim())
            .filter(Boolean);
          const claimed = new Set<number>();
          for (let i = 0; i < lines.length; i += 1) {
            if (!foldLatinAscii(lines[i]!).includes(foldedNeedle)) continue;
            if (TESTIMONIAL_LINE_RE.test(lines[i]!)) continue;
            const inline = extractInlineNameAndTitleFromLine(lines[i]!, index.company);
            title =
              inline?.title ??
              inferLocalTitleFromStructuredLines(lines, i, literalName, index.company, undefined, claimed);
            if (title) break;
          }
        }
        return {
          fullName: literalName,
          ...(title ? { title } : {}),
          sourcePage: sourceUrl,
        };
      }
    }
  }

  return undefined;
}

/** 便捷单条调用入口（保留原签名兼容外部脚本与单测）。 */
export function matchWebsitePersonalEmailToPerson(args: {
  readonly email: string;
  readonly sourceUrl: string;
  readonly people: readonly WebsitePersonCandidate[];
  readonly pages: readonly WebsitePageInput[];
  readonly company: { name?: string; domain: string };
}): WebsitePersonCandidate | undefined {
  const index = buildWebsiteAttributionIndex({
    people: args.people,
    pages: args.pages,
    company: args.company,
  });
  return matchWebsitePersonalEmailWithIndex({
    email: args.email,
    sourceUrl: args.sourceUrl,
    index,
    pages: args.pages,
  });
}

// ── 社媒摘要联系方式抽取（B1 + M2 + S7） ────────────────────────────────────

const YEAR_RANGE_RE = /\b(?:19|20)\d{2}\s*[-–—]\s*(?:19|20)\d{2}\b/gu;

/** M2：覆盖 Fax.: / Fax (+49) / Telefax-Nr. / F +49 等传真变体（全部有界量化，线性无 ReDoS）。 */
const FAX_SEGMENT_RE =
  /(?:^|[\s|·•,;(\n])(?:(?:tele)?fax(?:\s*[-–—]?\s*nr\.?)?\.?|f\.?(?=\s*[:.(]?\s*\+?\d))\s*[:\-–—.]?\s*\(?\+?\d[\d\s()./-]{5,24}\d/giu;

/** S7：总机/前台/热线标签号码不当个人直线电话。 */
const SWITCHBOARD_SEGMENT_RE =
  /(?:^|[\s|·•,;(\n])(?:zentrale(?:\s*\/\s*empfang)?|empfang|switchboard|main(?:\s*(?:line|office|number|tel\.?|phone))?|hotline|reception|headquarters|hq|office|central(?:e|a)?|vermittlung|telefonzentrale)\s*[:\-–—.]?\s*\(?\+?\d[\d\s()./-]{5,24}\d/giu;

/** M2：号码前 24 字符内出现订单/营收/货币/传真/总机词，一律不当直线电话。 */
const NON_PHONE_PREFIX_RE =
  /(?:\border\b|\bbestell\p{L}*|\bauftrag\p{L}*|\brevenue\b|\bumsatz\p{L}*|\binvoice\b|\brechnung\p{L}*|\bpo\b|\bref(?:erence)?\b|\bart\.?\s*nr|\bvat\b|\bust\b|\biban\b|\bhrb\b|\bregister\b|\bfax\b|\btelefax\b|\bzentrale\b|\bempfang\b|\bswitchboard\b|\bhotline\b|\bmain\b|[€$£¥]|\b(?:eur|usd|gbp|chf)\b)/iu;

const NON_PHONE_SUFFIX_RE = /^\s*(?:[€$£¥]|\b(?:eur|usd|gbp|chf|mio|mn|bn|pcs|units?)\b)/iu;

const LABELED_PHONE_RE =
  /(?:^|[\s|·•,;(\n])(?:(?:tel\.?(?:ephone|efon)?|phone|mobile|mobil|direct(?:\s*dial)?|cell|call)\s*[:\-–—.]?\s*)(\(?\+?\d[\d\s()./-]{6,22}\d)/giu;

const INTL_PLUS_PHONE_RE = /(?<![\p{L}\p{N}])(\+\d[\d\s()./-]{6,22}\d)(?!\p{N})/gu;

const VALID_CC_2 = new Set([
  '20', '27', '30', '31', '32', '33', '34', '36', '39', '40', '41', '43', '44', '45', '46', '47', '48', '49',
  '51', '52', '53', '54', '55', '56', '57', '58', '60', '61', '62', '63', '64', '65', '66',
  '81', '82', '84', '86', '90', '91', '92', '93', '94', '95', '98',
]);

const VALID_CC_3 = new Set([
  '211', '212', '213', '216', '218', '220', '221', '222', '223', '224', '225', '226', '227', '228', '229',
  '230', '231', '232', '233', '234', '235', '236', '237', '238', '239', '240', '241', '242', '243', '244',
  '245', '246', '248', '249', '250', '251', '252', '253', '254', '255', '256', '257', '258', '260', '261',
  '262', '263', '264', '265', '266', '267', '268', '269', '290', '291', '297', '298', '299',
  '350', '351', '352', '353', '354', '355', '356', '357', '358', '359',
  '370', '371', '372', '373', '374', '375', '376', '377', '378', '380', '381', '382', '383', '385', '386', '387', '389',
  '420', '421', '423',
  '500', '501', '502', '503', '504', '505', '506', '507', '508', '509',
  '590', '591', '592', '593', '594', '595', '596', '597', '598', '599',
  '670', '672', '673', '674', '675', '676', '677', '678', '679', '680', '681', '682', '683', '685', '686', '687', '688', '689', '690', '691', '692',
  '850', '852', '853', '855', '856', '880', '886',
  '960', '961', '962', '963', '964', '965', '966', '967', '968', '970', '971', '972', '973', '974', '975', '976', '977',
  '992', '993', '994', '995', '996', '998',
]);

/** 校验 E.164 国际号码的国家码与长度合理性（总位数 8–15，拒收 +12345678 / +471120240815 等伪号）。 */
function isValidE164Phone(normalized: string): boolean {
  if (!/^\+\d{8,15}$/u.test(normalized)) return false;
  const digits = normalized.slice(1);
  if (digits[0] === '0') return false;
  if (digits[0] === '1') {
    // NANP 固定 11 位 +1NXXNXXXXXX（第二位 2..9）
    return digits.length === 11 && /[2-9]/u.test(digits[1]!);
  }
  if (digits[0] === '7') {
    return digits.length === 11;
  }
  const cc2 = digits.slice(0, 2);
  if (VALID_CC_2.has(cc2)) {
    // 挪威 (+47) / 丹麦 (+45) 固定 8 位本地号（共 10 位）
    if ((cc2 === '47' || cc2 === '45') && digits.length !== 10) return false;
    return digits.length >= 9 && digits.length <= 15;
  }
  const cc3 = digits.slice(0, 3);
  if (VALID_CC_3.has(cc3)) {
    return digits.length >= 9 && digits.length <= 15;
  }
  return false;
}

function dialCountryFor(country: string | undefined): 'DE' | 'AT' | 'CH' | undefined {
  const iso = (country ?? '').trim().toUpperCase();
  return iso === 'DE' || iso === 'AT' || iso === 'CH' ? iso : undefined;
}

function normalizeSocialPhoneCandidate(raw: string, country: string | undefined): string | null {
  const unwrapped = raw.trim().replace(/^\(\+(\d{1,3})\)/u, '+$1');
  const dial = dialCountryFor(country);
  const viaImpressum = normalizePhone(unwrapped, dial);
  if (viaImpressum && isValidE164Phone(viaImpressum)) return viaImpressum;
  const digits = unwrapped.replace(/[ ()./-]/gu, '');
  if (/^(?:GB|UK|GBR|United Kingdom)$/iu.test(country ?? '') && /^0[12378]\d{9}$/u.test(digits)) {
    const uk = `+44${digits.slice(1)}`;
    return isValidE164Phone(uk) ? uk : null;
  }
  if (unwrapped.startsWith('+')) {
    const cleaned = cleanPhone(unwrapped);
    if (cleaned && isValidE164Phone(cleaned)) return cleaned;
  }
  return null;
}

function normalizePhoneDigitsKey(phone: string): string {
  return phone.replace(/\D+/gu, '');
}

/**
 * 从社媒搜索结果（标题、摘要、高亮片段）解析公开邮箱与直线电话（B1 + M2 + S7）：
 * - 邮箱严格校验公司域名，且只认 v3 整词优先 → v5 唯一命中本人（彻底删除“单邮箱兜底”，绝不把他人邮箱挂给本人）；
 * - 电话排除各类传真写法、总机/前台/热线标签、公司渠道总机号、任职年份、订单/营收/货币数字，并校验合法 ITU-T 国家码与 8–15 位长度。
 */
export function extractSocialSnippetContacts(
  texts: readonly (string | undefined)[],
  fullName: string,
  company: { name: string; domain?: string; country?: string },
  sourceUrl: string,
  options?: { readonly companyPhones?: readonly string[] },
): {
  email?: string;
  phone?: string;
  phoneType?: ContactPhoneType;
  phoneExt?: string;
  whatsapp?: string;
} {
  const combined = texts
    .map((t) => (t ?? '').trim())
    .filter(Boolean)
    .join('\n');
  if (!combined) return {};

  // 1) 邮箱抽取（严格公司域 + B1 仅认 v3 整词优先 → v5 唯一命中本人）
  let email: string | undefined;
  const companyDomain = company.domain ? canonicalizeSuppressionValue('domain', company.domain) : null;
  if (companyDomain) {
    const rawCandidates = [
      ...extractPublicContacts([{ url: sourceUrl, text: combined }], 20)
        .filter((c) => c.type === 'email')
        .map((c) => c.value),
      ...decodeObfuscatedEmails(combined, 20),
    ];
    const companyPersonalEmails: string[] = [];
    const seen = new Set<string>();
    for (const raw of rawCandidates) {
      const cleaned = cleanEmail(raw);
      if (!cleaned || seen.has(cleaned.value)) continue;
      const host = canonicalizeSuppressionValue('domain', cleaned.value.split('@')[1] ?? '');
      if (!host || (host !== companyDomain && !host.endsWith(`.${companyDomain}`))) continue;
      if (isBusinessRoleMailbox(cleaned.value) || isRecruitmentMailbox(cleaned.value)) continue;
      if (isCompanyFunctionalMailbox(cleaned.value, companyDomain, company.name)) continue;
      if (isPlaceholderPersonalEmail(cleaned.value)) continue;
      seen.add(cleaned.value);
      companyPersonalEmails.push(cleaned.value);
    }

    if (companyPersonalEmails.length > 0) {
      // B3：v3 整词层优先；整词层 0 命中时才进 v5
      const v3 = companyPersonalEmails.filter((e) =>
        emailMatchesPersonV3(e, fullName, company.name, companyDomain),
      );
      if (v3.length === 1) {
        email = v3[0];
      } else if (v3.length === 0) {
        const v5 = companyPersonalEmails.filter((e) =>
          emailMatchesPersonV5(e, fullName, company.name, companyDomain, { scope: 'same_page' }),
        );
        if (v5.length === 1) {
          email = v5[0];
        }
      }
    }
  }

  // 2) 直线电话抽取（M2 + S7）
  const companyPhoneKeys = new Set(
    (options?.companyPhones ?? [])
      .map((p) => normalizePhoneDigitsKey(p))
      .filter((k) => k.length >= 7),
  );
  // 2) 显式 WhatsApp 抽取（wa.me / api.whatsapp.com / 文本显式 WhatsApp: 标签，排除公司公共号码）
  let whatsapp: string | undefined;
  for (const urlMatch of combined.matchAll(/https?:\/\/(?:www\.)?(?:wa\.me|api\.whatsapp\.com|web\.whatsapp\.com)[^\s<>"')]+/giu)) {
    const wa = extractWhatsappFromUrl(urlMatch[0], company.country);
    if (!wa) continue;
    const digitsKey = wa.startsWith('+') ? normalizePhoneDigitsKey(wa) : '';
    if (digitsKey && companyPhoneKeys.has(digitsKey)) continue;
    whatsapp = wa;
    break;
  }
  const waTextHits = extractExplicitWhatsAppFromText(combined, company.country);
  let waDualPhone: { value: string; phoneType?: ContactPhoneType; phoneExt?: string } | undefined;
  const waOnlyDigits = new Set<string>();
  for (const hit of waTextHits) {
    const digitsKey = hit.value.startsWith('+') ? normalizePhoneDigitsKey(hit.value) : '';
    if (digitsKey && companyPhoneKeys.has(digitsKey)) continue;
    if (!whatsapp) whatsapp = hit.value;
    if (hit.dualPhone && hit.phone && !waDualPhone) {
      waDualPhone = {
        value: hit.phone.e164,
        phoneType: hit.phone.phoneType,
        ...(hit.phone.phoneExt ? { phoneExt: hit.phone.phoneExt } : {}),
      };
    } else if (digitsKey) {
      waOnlyDigits.add(digitsKey);
    }
  }

  // 3) 直线电话抽取（M2 + S7 + phoneType/phoneExt 补算）
  let phone: string | undefined = waDualPhone?.value;
  let phoneType: ContactPhoneType | undefined = waDualPhone?.phoneType;
  let phoneExt: string | undefined = waDualPhone?.phoneExt;
  const withoutNoise = combined
    .replace(FAX_SEGMENT_RE, ' ')
    .replace(SWITCHBOARD_SEGMENT_RE, ' ')
    .replace(YEAR_RANGE_RE, ' ')
    .replace(/https?:\/\/[^\s]+/giu, ' ')
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu, ' ');

  const acceptPhoneMatch = (
    rawCandidate: string,
    matchStart: number,
    matchEnd: number,
  ): { value: string; phoneType?: ContactPhoneType; phoneExt?: string } | undefined => {
    const prefix = withoutNoise.slice(Math.max(0, matchStart - 24), matchStart);
    const suffix = withoutNoise.slice(matchEnd, matchEnd + 16);
    if (NON_PHONE_PREFIX_RE.test(prefix) || NON_PHONE_SUFFIX_RE.test(suffix)) return undefined;
    const normalized = normalizeSocialPhoneCandidate(rawCandidate, company.country);
    if (!normalized) return undefined;
    const digitsKey = normalizePhoneDigitsKey(normalized);
    if (companyPhoneKeys.has(digitsKey) || waOnlyDigits.has(digitsKey)) return undefined;
    const parsedMeta = parsePhoneWithMetadata(rawCandidate, {
      countryHint: company.country,
      labelContext: `${prefix} ${suffix}`,
      stripSwitchboardExt: true,
    });
    return {
      value: parsedMeta?.e164 ?? normalized,
      ...(parsedMeta ? { phoneType: parsedMeta.phoneType } : {}),
      ...(parsedMeta?.phoneExt ? { phoneExt: parsedMeta.phoneExt } : {}),
    };
  };

  if (!phone) {
    // 先扫描国际 `+` 号码
    INTL_PLUS_PHONE_RE.lastIndex = 0;
    let plusMatch: RegExpExecArray | null;
    while ((plusMatch = INTL_PLUS_PHONE_RE.exec(withoutNoise)) !== null) {
      const rawNum = plusMatch[1]!;
      const hit = acceptPhoneMatch(rawNum, plusMatch.index, plusMatch.index + rawNum.length);
      if (hit) {
        phone = hit.value;
        phoneType = hit.phoneType;
        phoneExt = hit.phoneExt;
        break;
      }
    }
  }

  // 再扫描带明确个人电话标签的本地/国际号码（Tel / Phone / Mobile / Direct）
  if (!phone) {
    LABELED_PHONE_RE.lastIndex = 0;
    let labeledMatch: RegExpExecArray | null;
    while ((labeledMatch = LABELED_PHONE_RE.exec(withoutNoise)) !== null) {
      const rawNum = labeledMatch[1]!;
      const numOffset = labeledMatch.index + labeledMatch[0].indexOf(rawNum);
      const hit = acceptPhoneMatch(rawNum, numOffset, numOffset + rawNum.length);
      if (hit) {
        phone = hit.value;
        phoneType = hit.phoneType;
        phoneExt = hit.phoneExt;
        break;
      }
    }
  }

  return {
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
    ...(phone && phoneType ? { phoneType } : {}),
    ...(phone && phoneExt ? { phoneExt } : {}),
    ...(whatsapp ? { whatsapp } : {}),
  };
}
