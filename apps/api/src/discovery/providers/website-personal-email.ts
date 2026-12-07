import { parseHTML } from 'linkedom';
import { cleanEmail, cleanPhone } from '../../acquisition/clean';
import { extractPublicContacts } from '../../adapters/contact-extractor';
import { personNameParts } from '../../enrichment/finders/email-enrichment-provider';
import {
  isBusinessRoleMailbox,
  isCompanyRoleAlias,
  isRecruitmentMailbox,
} from '../contact-classifier';
import { decodeObfuscatedEmails } from '../email-deobfuscation';
import { normalizeCompanyName } from '../identity';
import { normalizePhone, stripHtml } from '../impressum/impressum-extract';
import { extractStatutoryDirectorsFromHtml } from '../impressum/statutory-director-extract';
import { canonicalizeSuppressionValue } from '../suppression-value';
import { cleanPersonName, looksLikeOrganizationName } from './contact-extraction';
import { isJunkContactCandidate, isPlaceholderContact } from './contact-quality-filter';
import { cleanDiscoveredContactTitle, extractStructuredTeamPageText, inferTitleFromPageContext } from './team-context-title';

/**
 * 官网个人邮箱归属与反推纯逻辑（PR-3，零外部调用、无数据库迁移）：
 *  - v5 口径：本地部分去变音符与分隔符后，在候选人集合里唯一命中 6 种形式之一
 *    （名首字母+姓、姓+名首字母、名首字母+中间名首字母+姓、名+姓连写、姓+名连写、名+姓首字母），
 *    名和姓均 >= 3 字母且不在公司名词表内，带数字的不算；
 *  - v3 口径：兜底单段姓名匹配与家族姓氏同名公司（如 thomas.mueller@mueller-gmbh.de）；
 *  - 同卡/同页/跨页人物与职务确定性抽取（JSON-LD Person、Impressum 法定代表人、局部 DOM 卡片、标题/标签行）；
 *  - 无匹配人名时，对清晰个人形态邮箱反推待核姓名（沿用 #1315 `identityReview: 'PENDING'` 口径）。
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
  readonly sourcePage: string;
  /** 明确来自 JSON-LD Person 或紧邻单人卡片的精确邮箱提示。 */
  readonly boundEmails?: readonly string[];
}

const HONORIFIC_AND_SUFFIX_TOKENS = new Set([
  'mr', 'mrs', 'ms', 'miss', 'herr', 'frau', 'mme', 'mlle', 'dhr', 'mevr', 'sig', 'sigra',
  'sr', 'sra', 'dr', 'prof', 'univ', 'dipl', 'ing', 'eng', 'dott', 'dottssa', 'avv', 'mag',
  'ir', 'drs', 'jr', 'sr', 'ii', 'iii', 'iv', 'phd', 'mba', 'msc', 'bsc', 'llm', 'med', 'rer', 'nat',
]);

const SURNAME_PARTICLES = new Set([
  'von', 'van', 'vom', 'zum', 'zur', 'zu', 'de', 'del', 'della', 'delle', 'dei',
  'der', 'den', 'di', 'da', 'do', 'dos', 'das', 'du', 'des', 'la', 'le', 'les',
  'el', 'al', 'af', 'av', 'ter', 'ten', 'te', 'op', 'ben', 'bin', 'ibn', 'st',
]);

const SHORT_FUNCTION_LOCALS = new Set(['dpo', 'it', 'pr', 'qs', 'ek', 'gf', 'hq', 'hr', 'qa', 'qc', 'ir', 'cs']);

const TWO_LETTER_CODES = new Set([
  'uk', 'gb', 'au', 'eu', 'us', 'de', 'br', 'es', 'pt', 'fr', 'it', 'nl', 'be', 'at', 'ch', 'tr',
  'ca', 'ie', 'pl', 'se', 'no', 'dk', 'fi', 'cz', 'hu', 'ro', 'gr', 'bg', 'hr', 'sk', 'si', 'lt',
  'lv', 'ee', 'lu', 'mt', 'cy', 'sg', 'my', 'tw', 'cn', 'jp', 'kr', 'in', 'za', 'nz', 'mx', 'ar',
  'cl', 'co', 'pe', 'ae', 'sa', 'il', 'ua', 'ru', 'hk', 'id', 'th', 'vn', 'ph',
  'inc', 'ltd', 'plc', 'llc', 'ag', 'kg', 'bv', 'nv', 'sl', 'oy', 'as', 'aps', 'pty',
]);

const NON_NAME_EMAIL_WORDS = new Set([
  'info', 'sales', 'contact', 'contato', 'contacto', 'contatto', 'kontakt', 'iletisim', 'center', 'centre',
  'service', 'services', 'support', 'suporte', 'soporte', 'destek', 'marketing', 'mkt', 'comercial',
  'commercial', 'commerciale', 'vendas', 'ventas', 'ventes', 'vendite', 'vertrieb', 'verkauf', 'einkauf',
  'procurement', 'purchasing', 'compras', 'achats', 'acquisti', 'satis', 'atendimento', 'corporativo',
  'corporate', 'kurumsal', 'recrutamento', 'selecao', 'recruitment', 'careers', 'jobs', 'hr', 'rh',
  'personal', 'comunicacao', 'communication', 'communications', 'presse', 'press', 'media', 'pr',
  'consultoria', 'consulting', 'advisory', 'adm', 'admin', 'administration', 'administracao', 'verwaltung',
  'office', 'bureau', 'zentrale', 'central', 'headquarters', 'hq', 'team', 'equipe', 'quotations', 'quotes',
  'orcamento', 'anfrage', 'enquiries', 'inquiries', 'enquiry', 'inquiry', 'orders', 'order', 'accounts',
  'accounting', 'billing', 'finance', 'finanzen', 'financeiro', 'muhasebe', 'treasury', 'legal', 'juridico',
  'compliance', 'privacy', 'datenschutz', 'impressum', 'imprint', 'secretariat', 'sekretariat', 'secretary',
  'general', 'geral', 'allgemein', 'post', 'mail', 'email', 'postmaster', 'webmaster', 'noreply', 'auto',
  'system', 'portal', 'member', 'members', 'membership', 'partner', 'partners', 'customer', 'customers',
  'customercare', 'customerservice', 'client', 'clients', 'cliente', 'engineering', 'engenharia', 'tech',
  'technical', 'technology', 'technologies', 'solutions', 'systems', 'group', 'grupo', 'global',
  'international', 'worldwide', 'holding', 'holdings', 'industrial', 'industries', 'manufacturing',
  'logistics', 'export', 'import', 'trade', 'trading', 'projects', 'project', 'institute', 'institut',
  'university', 'academy', 'foundation', 'association', 'federation', 'council', 'society', 'network',
  'cluster', 'alliance', 'chamber', 'agency', 'authority', 'board', 'ministry', 'department', 'division',
  'unit', 'branch', 'filial', 'matriz', 'factory', 'works', 'latam', 'emea', 'apac', 'nordics', 'benelux',
  'dach', 'iberia', 'europe', 'europa', 'asia', 'africa', 'america', 'americas', 'north', 'south', 'east',
  'west', 'midlands', 'scotland', 'wales', 'london', 'yorkshire', 'ireland',
  'ceo', 'cfo', 'cto', 'coo', 'cmo', 'cio', 'md', 'vp', 'director', 'president', 'manager', 'head',
  'chief', 'lead', 'leader', 'leitung', 'geschaeftsfuehrung', 'geschaeftsleitung', 'vorstand', 'operations',
  'production', 'quality', 'safety', 'sustainability', 'research', 'innovation', 'digital', 'software',
  'hardware', 'data', 'cloud', 'security', 'bilgi', 'teknik', 'fabrika', 'merkez', 'ihracat', 'ithalat',
  'estimates', 'estimate', 'plaza', 'mall', 'shop', 'store', 'depot', 'warehouse', 'booking', 'bookings',
  'reservations', 'reception', 'dispatch', 'shipping', 'parts', 'spares', 'warranty', 'claims', 'returns',
  'helpdesk', 'webshop', 'eshop', 'newsletter', 'web', 'online', 'aftersales', 'presales', 'uksales',
  'biuro', 'prasowe', 'zarzad', 'kancelaria', 'recepcja', 'centrala', 'izba', 'rekrutacja',
  'handel', 'sprzedaz', 'ksiegowosc', 'amministrazione', 'segreteria', 'direzione', 'ufficio', 'oficina',
  'administracion', 'direccion', 'secretaria', 'secretariaat', 'kansli', 'kontor', 'styrelse', 'kundservice',
  'toimisto', 'asiakaspalvelu', 'vedeni', 'obchod', 'yonetim', 'preventivi', 'assistenza', 'pec',
]);

/** 常见国际个人名（仅用于无分隔符单段邮箱在无同页真名时辨识 clearly-personal 邮箱，避免把部门词当人名）。 */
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
  } else if (companyDomain?.trim()) {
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

/**
 * v5 口径单人邮箱归属判定：
 * - 邮箱本地部分带数字的一律不算；
 * - 去掉变音符和分隔符（`.` / `_` / `-`）后与候选人的以下 6 种形式之一精确相等：
 *   1) 名首字母 + 姓
 *   2) 姓 + 名首字母
 *   3) 名首字母 + 中间名首字母 + 姓
 *   4) 名 + 姓连写
 *   5) 姓 + 名连写
 *   6) 名 + 姓首字母
 * - 名和姓均要求至少 3 个字母，且不能是公司名里的词。
 */
export function emailMatchesPersonV5(
  email: string,
  fullName: string,
  companyName?: string,
  companyDomain?: string,
): boolean {
  if (isBusinessRoleMailbox(email) || isRecruitmentMailbox(email)) return false;
  const atIdx = email.indexOf('@');
  if (atIdx <= 0) return false;
  const localRaw = email.slice(0, atIdx).trim();
  if (!localRaw || /\d/u.test(localRaw)) return false;
  if (isCompanyRoleAlias(localRaw) || SHORT_FUNCTION_LOCALS.has(localRaw.toLowerCase())) return false;
  const localFolded = foldLatinAscii(localRaw);
  if (!localFolded || !/^[a-z._-]+$/u.test(localFolded)) return false;
  const lpNorm = localFolded.replace(/[._-]+/gu, '');
  if (!lpNorm) return false;

  const tokens = parseNameTokensForAttribution(fullName);
  if (tokens.length < 2) return false;

  const companyWords = buildCompanyWordSet(companyName, companyDomain);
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
        if (
          lpNorm === fi + sur ||
          lpNorm === sur + fi ||
          (midInits.length > 0 && lpNorm === fi + midInits + sur) ||
          lpNorm === first + sur ||
          lpNorm === sur + first ||
          lpNorm === first + si
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * v3 口径补充归属判定：
 * 覆盖两类 v5 刻意收紧、但在官网上常见的高置信归属场景：
 *  1) 家族姓氏同名公司（如 "Müller Pumpen GmbH" 的 "Thomas Müller" 使用 `thomas.mueller@`）：
 *     只要至少一段（如名 `thomas`）>= 3 字母且不在公司名词表内，其余段都是此人的姓名段/首字母；
 *  2) 单段人名邮箱（如 `thomas@acme.de` / `weber@acme.de`）：
 *     整个本地部分精确等于该人 >= 3 字母且不在公司名词表内的名或姓（由调用方保证在候选人里唯一命中）。
 */
export function emailMatchesPersonV3(
  email: string,
  fullName: string,
  companyName?: string,
  companyDomain?: string,
): boolean {
  if (isBusinessRoleMailbox(email) || isRecruitmentMailbox(email)) return false;
  const atIdx = email.indexOf('@');
  if (atIdx <= 0) return false;
  const localRaw = email.slice(0, atIdx).split('+')[0]!.trim();
  if (!localRaw || /\d/u.test(localRaw)) return false;
  if (isCompanyRoleAlias(localRaw) || SHORT_FUNCTION_LOCALS.has(localRaw.toLowerCase())) return false;
  const localFolded = foldLatinAscii(localRaw);
  if (!localFolded || !/^[a-z._-]+$/u.test(localFolded)) return false;

  const segments = localFolded.split(/[._-]+/u).filter(Boolean);
  if (segments.length === 0) return false;

  const tokens = parseNameTokensForAttribution(fullName);
  if (tokens.length < 2) return false;

  const companyWords = buildCompanyWordSet(companyName, companyDomain);
  const qualifyingWords = new Set<string>();
  const companionTokens = new Set<string>();

  for (const token of tokens) {
    const parts = token.raw.includes('-')
      ? [...token.forms, ...token.raw.split('-').flatMap((p) => latinTokenForms(p))]
      : [...token.forms];
    for (const form of parts) {
      if (!form) continue;
      companionTokens.add(form);
      companionTokens.add(form[0]!);
      if (form.length >= 3 && !token.isParticle && !companyWords.has(form) && !NON_NAME_EMAIL_WORDS.has(form)) {
        qualifyingWords.add(form);
      }
    }
  }
  if (qualifyingWords.size === 0) return false;

  // 单段：必须精确命中 >=3 字母的非公司名姓名词
  if (segments.length === 1) {
    return qualifyingWords.has(segments[0]!);
  }

  // 多段（如 thomas.mueller / klaus.von.berg / t.mueller）：至少命中一个 qualifyingWord，且每段都属于此人姓名/首字母
  let hitQualifying = false;
  for (const seg of segments) {
    if (qualifyingWords.has(seg)) {
      hitQualifying = true;
      continue;
    }
    if (!companionTokens.has(seg)) return false;
  }
  return hitQualifying;
}

/**
 * 局部单人卡片容错匹配：仅在同一个紧凑 DOM 卡片/行内恰好只有 1 位具名人时使用，
 * 放开“姓氏与公司同名”（如 `h.mueller@mueller-gmbh.de`）与 2 字母姓名缩写（如 `ds@acme.de` ↔ Dirk Schmidt）。
 */
export function emailMatchesSingleCardPerson(email: string, fullName: string): boolean {
  if (isBusinessRoleMailbox(email) || isRecruitmentMailbox(email)) return false;
  const atIdx = email.indexOf('@');
  if (atIdx <= 0) return false;
  const localRaw = email.slice(0, atIdx).split('+')[0]!.trim();
  if (!localRaw || isCompanyRoleAlias(localRaw) || SHORT_FUNCTION_LOCALS.has(localRaw.toLowerCase())) return false;
  const localNoDigits = localRaw.replace(/\d+$/u, '');
  const localFolded = foldLatinAscii(localNoDigits);
  if (!localFolded || !/^[a-z._-]+$/u.test(localFolded)) return false;
  const lpNorm = localFolded.replace(/[._-]+/gu, '');
  if (!lpNorm) return false;

  const tokens = parseNameTokensForAttribution(fullName);
  if (tokens.length < 2) return false;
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
      const fi = first[0]!;
      for (const sur of surVariants) {
        const si = sur[0]!;
        if (
          lpNorm === fi + si ||
          lpNorm === si + fi ||
          (midInits.length > 0 && lpNorm === fi + midInits + si) ||
          lpNorm === fi + sur ||
          lpNorm === sur + fi ||
          (midInits.length > 0 && lpNorm === fi + midInits + sur) ||
          lpNorm === first + sur ||
          lpNorm === sur + first ||
          lpNorm === first + si ||
          (first.length >= 2 && lpNorm === first) ||
          (sur.length >= 2 && lpNorm === sur)
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/** 判断邮箱本地部分是否属于明确的公司职能/部门/地区/品牌公共信箱（应入 company_contact_channel 而非虚构人名）。 */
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
  if (domRoot.length >= 3 && local.replace(/[^a-z0-9]/gu, '') === domRoot) return true;

  const segments = local.split(/[._-]+/u).filter(Boolean);
  if (segments.length === 1) {
    const seg = segments[0]!;
    if (domTokens.includes(seg) && !COMMON_GIVEN_NAMES.has(seg)) return true;
  }
  if (segments.length >= 2) {
    const strippedSegs = segments.map((s) => s.replace(/\d+$/u, '')).filter(Boolean);
    if (strippedSegs.some((s) => NON_NAME_EMAIL_WORDS.has(s) || isCompanyRoleAlias(s))) return true;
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
  if (TWO_LETTER_CODES.has(seg) || NON_NAME_EMAIL_WORDS.has(seg) || isCompanyRoleAlias(seg)) return false;
  if (!/[aeiouy]/u.test(seg)) return false;
  if (IMPOSSIBLE_ONSET_RE.test(seg)) return false;
  return true;
}

/**
 * 沿用 #1315「推测姓名·待核」口径，为未能对上页面真名的清晰个人邮箱反推候选姓名：
 * - `first.last@` / `first_last@` / `first-last@` → `"First Last"`
 * - `f.last@` / `f_last@` / `f-last@` → `"F. Last"`
 * - `first.l@` / `first_l@` / `first-l@` → `"First L."`
 * - `f.m.last@` / `first.m.last@` / `klaus.von.berg@` → `"F. M. Last"` / `"First M. Last"` / `"Klaus von Berg"`
 * - 单段常见个人名（如 `thomas@acme.de`，非职能词/非公司名/非域根）→ `"Thomas"`
 *
 * 无法安全反推人名的单段缩写/部门别名/地区邮箱返回 `undefined`（交由 `company_contact_channel` 保底留存，绝不丢弃）。
 */
export function derivePendingNameFromPersonalEmail(
  email: string,
  companyDomain?: string,
  companyName?: string,
): string | undefined {
  const cleaned = cleanEmail(email)?.value;
  if (!cleaned) return undefined;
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
    // first.last
    if (a.length >= 2 && b.length >= 2) {
      if (!isPlausibleNameSegment(a) || !isPlausibleNameSegment(b)) return undefined;
      return `${capitalizeWord(a)} ${capitalizeWord(b)}`;
    }
    // f.last
    if (a.length === 1 && b.length >= 3) {
      if (!isPlausibleNameSegment(b)) return undefined;
      return `${a.toUpperCase()}. ${capitalizeWord(b)}`;
    }
    // first.l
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

  // 单段常见个人名（如 thomas@acme.de）
  if (segments.length === 1) {
    const word = segments[0]!;
    if (word.length >= 3 && COMMON_GIVEN_NAMES.has(word)) {
      if (!FREE_MAIL_DOMAINS.has(dom) && domRoot.length >= 3 && word === domRoot) return undefined;
      return capitalizeWord(word);
    }
  }

  return undefined;
}

const LABELED_PERSON_RE =
  /^(?:contact(?:\s*(?:person|name))?|ansprechpartner(?:in)?|kontaktperson|representative|key\s*contact|referente|interlocuteur|respons[áa]vel|yetkili(?:\s*ki[şs]i)?)\s*[:\-–—]\s*(.+)$/iu;

const HONORIFIC_LINE_RE =
  /^(?:(?:univ\.?\s*-\s*prof\.?|prof\.?|dr\.?(?:\s*-\s*ing\.?|\s*rer\.?\s*nat\.?)?|dipl\.?\s*-\s*(?:ing|kfm|wirt\.?-?ing)\.?|mr\.?|mrs\.?|ms\.?|miss|herr|frau|mme\.?|dott\.?(?:ssa)?|sig\.?(?:ra)?)\s+)+(.+)$/iu;

const NON_NAME_LINE_WORDS = new Set([
  ...NON_NAME_EMAIL_WORDS,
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
]);

const VALID_NAME_WORD_RE = /^[\p{Lu}][\p{Ll}'’-]{1,24}(?:-[\p{Lu}][\p{Ll}'’-]{1,24})?$/u;
const INITIAL_NAME_WORD_RE = /^[\p{Lu}]\.?$/u;
const ALLCAPS_NAME_WORD_RE = /^[\p{Lu}]{2,20}(?:-[\p{Lu}]{2,20})?$/u;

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
  }
  if (nonInitialCount < 2) return undefined;
  if (properCount === 0 && words.some((w) => w.length <= 2)) return undefined;
  if (personNameParts(cleaned) === null) return undefined;

  if (companyName?.trim()) {
    const a = normalizeCompanyName(cleaned);
    const b = normalizeCompanyName(companyName);
    if (a && b && a === b) return undefined;
  }
  return cleaned;
}

function extractJsonLdPeopleFromHtml(
  html: string,
  pageUrl: string,
  companyDomain: string,
  companyName?: string,
): WebsitePersonCandidate[] {
  const out: WebsitePersonCandidate[] = [];
  const normDomain = canonicalizeSuppressionValue('domain', companyDomain);
  for (const match of html.matchAll(/<script\b[^>]*type=["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/giu)) {
    const body = match[1]?.trim();
    if (!body || body.length > 500_000) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(body);
    } catch {
      continue;
    }
    const queue: unknown[] = [parsed];
    let visited = 0;
    while (queue.length > 0 && visited < 200) {
      visited += 1;
      const node = queue.shift();
      if (!node || typeof node !== 'object') continue;
      if (Array.isArray(node)) {
        for (const item of node) queue.push(item);
        continue;
      }
      const rec = node as Record<string, unknown>;
      const rawType = rec['@type'];
      const types = Array.isArray(rawType) ? rawType : [rawType];
      const isPerson = types.some((t) => typeof t === 'string' && t.toLowerCase() === 'person');
      if (isPerson && typeof rec.name === 'string') {
        const fullName = cleanWebsitePersonCandidate(rec.name, companyName);
        if (fullName) {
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
          const title = cleanDiscoveredContactTitle(rawTitle, fullName);
          const phone = typeof rec.telephone === 'string' ? (cleanPhone(rec.telephone) ?? undefined) : undefined;
          out.push({
            fullName,
            ...(title ? { title } : {}),
            ...(email ? { email, boundEmails: [email] } : {}),
            ...(phone ? { phone } : {}),
            sourcePage: pageUrl,
          });
        }
      }
      for (const value of Object.values(rec)) {
        if (value && typeof value === 'object') queue.push(value);
      }
    }
  }
  return out;
}

function extractInlineNameAndTitleFromLine(
  line: string,
  company: { name?: string; domain?: string },
): { fullName: string; title?: string } | undefined {
  const plain = line.replace(/^#+\s*/u, '').trim();
  if (!plain || plain.length < 4 || plain.length > 160) return undefined;
  if (/@|https?:\/\/|www\./iu.test(plain)) return undefined;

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

  // Split "Name – Title" / "Name | Title" / "Name, Title" / "Title: Name"
  const colonIdx = plain.indexOf(':');
  if (colonIdx > 2 && colonIdx < 60) {
    const left = plain.slice(0, colonIdx).trim();
    const right = plain.slice(colonIdx + 1).trim();
    const rightName = cleanWebsitePersonCandidate(right, company.name);
    if (rightName) {
      const title = cleanDiscoveredContactTitle(left, rightName);
      return { fullName: rightName, ...(title && title.length <= 80 ? { title } : {}) };
    }
  }

  const parts = plain.split(/\s*[|·]\s*|\s+[–—-]\s+|,\s+/u).map((p) => p.trim()).filter(Boolean);
  if (parts.length >= 2 && parts.length <= 4) {
    const firstAsName = cleanWebsitePersonCandidate(parts[0]!, company.name);
    if (firstAsName) {
      const rawTitle = parts.slice(1).join(', ');
      const title = cleanDiscoveredContactTitle(rawTitle, firstAsName);
      return { fullName: firstAsName, ...(title && title.length <= 80 ? { title } : {}) };
    }
  }

  const bare = cleanWebsitePersonCandidate(plain, company.name);
  if (bare) return { fullName: bare };
  return undefined;
}

const COMPACT_CARD_TAGS = new Set(['tr', 'li', 'article', 'div', 'section', 'p', 'dd', 'td', 'figure', 'address']);

function extractCardPeopleNearEmailsInHtml(
  html: string,
  pageUrl: string,
  companyEmails: ReadonlySet<string>,
  company: { name?: string; domain: string },
): WebsitePersonCandidate[] {
  if (!html || companyEmails.size === 0) return [];
  const bounded = html.slice(0, 600_000);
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

    // Walk up 1..4 ancestors to find the tightest compact card container holding this email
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
        // Only treat container as a single-person card if it has <= 1 company personal email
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
    for (const line of lines) {
      const parsed = extractInlineNameAndTitleFromLine(line, company);
      if (!parsed) continue;
      const key = foldLatinAscii(parsed.fullName);
      if (seenNames.has(key)) continue;
      seenNames.add(key);
      const title =
        parsed.title ?? inferTitleFromPageContext(parsed.fullName, cardStructured, company);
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

/**
 * 从已抓回的官网页面（HTML + 纯文本）确定性抽取候选人物（姓名、职务、局部绑定邮箱、来源页）。
 * 零 LLM 成本，按以下来源合并去重：
 *  1) HTML `<script type="application/ld+json">` 中的 `Person` 对象；
 *  2) Impressum/法定声明页的法定代表人（`extractStatutoryDirectorsFromHtml`）；
 *  3) 紧邻个人邮箱的紧凑 DOM 卡片；
 *  4) 页面结构化文本中的人物行（带标签、带称谓、姓名+职务行、以及能被同页/跨页个人邮箱佐证的裸人名行），
 *     并用 `inferTitleFromPageContext` 从卡片副标题或最近分组标题补全职务。
 */
export function extractWebsitePagePeople(
  pages: readonly WebsitePageInput[],
  companyEmails: ReadonlySet<string>,
  company: { name?: string; domain: string },
): WebsitePersonCandidate[] {
  const byName = new Map<
    string,
    {
      fullName: string;
      title?: string;
      email?: string;
      phone?: string;
      sourcePage: string;
      boundEmails: Set<string>;
    }
  >();

  const upsertPerson = (candidate: WebsitePersonCandidate): void => {
    const key = foldLatinAscii(candidate.fullName);
    if (!key) return;
    const existing = byName.get(key);
    if (!existing) {
      byName.set(key, {
        fullName: candidate.fullName,
        ...(candidate.title ? { title: candidate.title } : {}),
        ...(candidate.email ? { email: candidate.email } : {}),
        ...(candidate.phone ? { phone: candidate.phone } : {}),
        sourcePage: candidate.sourcePage,
        boundEmails: new Set(candidate.boundEmails ?? []),
      });
      return;
    }
    if (!existing.title && candidate.title) existing.title = candidate.title;
    if (!existing.email && candidate.email) existing.email = candidate.email;
    if (!existing.phone && candidate.phone) existing.phone = candidate.phone;
    for (const e of candidate.boundEmails ?? []) existing.boundEmails.add(e);
  };

  const emailList = [...companyEmails];

  for (const page of pages) {
    if (page.html) {
      for (const person of extractJsonLdPeopleFromHtml(page.html, page.url, company.domain, company.name)) {
        upsertPerson(person);
      }
      for (const director of extractStatutoryDirectorsFromHtml(page.html, page.url)) {
        upsertPerson({
          fullName: director.name,
          title: director.role,
          sourcePage: director.sourceUrl,
        });
      }
      for (const person of extractCardPeopleNearEmailsInHtml(page.html, page.url, companyEmails, company)) {
        upsertPerson(person);
      }
    }

    const structuredText = page.html
      ? extractStructuredTeamPageText(page.html) || page.text
      : page.text;
    const lines = structuredText
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .filter(Boolean);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (line.length < 4 || line.length > 160) continue;
      const isLabeled = LABELED_PERSON_RE.test(line) || HONORIFIC_LINE_RE.test(line);
      const parsed = extractInlineNameAndTitleFromLine(line, company);
      if (!parsed) continue;

      const inferredTitle =
        parsed.title ?? inferTitleFromPageContext(parsed.fullName, structuredText, company);

      // 仅收有明确信号的人物：带标签/称谓、带合理职务、或被本站个人邮箱匹配佐证
      // （无标题裸行仅接受 v5 或多段 v3 佐证，防止单段产品/品牌词如 stampi@ 把服务短语误判为人名）
      const corroboratedByEmail = emailList.some((e) => {
        if (emailMatchesPersonV5(e, parsed.fullName, company.name, company.domain)) return true;
        const lp = e.slice(0, e.indexOf('@'));
        return /[._-]/u.test(lp) && emailMatchesPersonV3(e, parsed.fullName, company.name, company.domain);
      });
      if (!isLabeled && !inferredTitle && !corroboratedByEmail) continue;

      // 若人物紧邻 1..3 行内恰好出现 1 个本站个人邮箱，作为局部卡片候选提示
      const nearbyEmails = new Set<string>();
      for (let offset = -2; offset <= 3; offset += 1) {
        const nearLine = lines[i + offset];
        if (!nearLine) continue;
        for (const found of extractPublicContacts([{ url: page.url, text: nearLine }], 5)) {
          if (found.type === 'email' && companyEmails.has(found.value.toLowerCase())) {
            nearbyEmails.add(found.value.toLowerCase());
          }
        }
      }
      const singleNearEmail = nearbyEmails.size === 1 ? [...nearbyEmails][0]! : undefined;
      const boundEmails =
        singleNearEmail && emailMatchesSingleCardPerson(singleNearEmail, parsed.fullName)
          ? [singleNearEmail]
          : undefined;

      upsertPerson({
        fullName: parsed.fullName,
        ...(inferredTitle ? { title: inferredTitle } : {}),
        ...(boundEmails ? { boundEmails } : {}),
        sourcePage: page.url,
      });
    }
  }

  return [...byName.values()].map((p) => ({
    fullName: p.fullName,
    ...(p.title ? { title: p.title } : {}),
    ...(p.email ? { email: p.email } : {}),
    ...(p.phone ? { phone: p.phone } : {}),
    sourcePage: p.sourcePage,
    ...(p.boundEmails.size > 0 ? { boundEmails: [...p.boundEmails] } : {}),
  }));
}

/**
 * 为一条官网个人邮箱按确定性优先级匹配归属人：
 *  1) JSON-LD Person / 紧凑单人卡片精确绑定（`boundEmails`）；
 *  2) 同页候选人中唯一命中 v5，再唯一命中 v3；
 *  3) 跨页候选人中唯一命中 v5，再唯一命中 v3；
 *  4) 同页或跨页可见文本（去邮箱后）直接包含 `first.last` 拼出的全名（兼容既有 `buildPublicContacts` 行为，零丢失）。
 */
export function matchWebsitePersonalEmailToPerson(args: {
  readonly email: string;
  readonly sourceUrl: string;
  readonly people: readonly WebsitePersonCandidate[];
  readonly pages: readonly WebsitePageInput[];
  readonly company: { name?: string; domain: string };
}): WebsitePersonCandidate | undefined {
  const { email, sourceUrl, people, pages, company } = args;

  // 1) 显式/局部卡片绑定（优先同页）
  const functionalEmail = isCompanyFunctionalMailbox(email, company.domain, company.name);
  const boundMatches = people.filter(
    (p) =>
      (p.email === email || p.boundEmails?.includes(email)) &&
      (emailMatchesPersonV5(email, p.fullName, company.name, company.domain) ||
        emailMatchesPersonV3(email, p.fullName, company.name, company.domain) ||
        ((!functionalEmail || Boolean(p.title)) && emailMatchesSingleCardPerson(email, p.fullName))),
  );
  if (boundMatches.length === 1) return boundMatches[0];
  const samePageBound = boundMatches.filter((p) => p.sourcePage === sourceUrl);
  if (samePageBound.length === 1) return samePageBound[0];

  // 2) 同页唯一 v5 / v3 归属
  const samePagePeople = people.filter((p) => p.sourcePage === sourceUrl);
  const samePageV5 = samePagePeople.filter((p) =>
    emailMatchesPersonV5(email, p.fullName, company.name, company.domain),
  );
  if (samePageV5.length === 1) return samePageV5[0];
  if (samePageV5.length > 1) return undefined;

  const samePageV3 = samePagePeople.filter((p) =>
    emailMatchesPersonV3(email, p.fullName, company.name, company.domain),
  );
  if (samePageV3.length === 1) return samePageV3[0];
  if (samePageV3.length > 1) return undefined;

  // 3) 跨页唯一 v5 / v3 归属
  const crossPageV5 = people.filter((p) =>
    emailMatchesPersonV5(email, p.fullName, company.name, company.domain),
  );
  if (crossPageV5.length === 1) return crossPageV5[0];
  if (crossPageV5.length > 1) return undefined;

  const crossPageV3 = people.filter((p) =>
    emailMatchesPersonV3(email, p.fullName, company.name, company.domain),
  );
  if (crossPageV3.length === 1) return crossPageV3[0];
  if (crossPageV3.length > 1) return undefined;

  // 4) 兼容兜底：双段 first.last@ 在同页或跨页正文中出现字面全名
  const local = email.slice(0, email.lastIndexOf('@'));
  if (/^[a-z]{2,20}[._-][a-z]{2,24}$/iu.test(local)) {
    const parts = local.split(/[._-]/u);
    const literalName = parts.map(capitalizeWord).join(' ');
    const foldedNeedle = foldLatinAscii(literalName);
    const orderedPages = [
      ...pages.filter((p) => p.url === sourceUrl),
      ...pages.filter((p) => p.url !== sourceUrl),
    ];
    for (const page of orderedPages) {
      const plainText = page.text || (page.html ? stripHtml(page.html) : '');
      const visible = foldLatinAscii(
        plainText.replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu, ' '),
      );
      if (visible.includes(foldedNeedle)) {
        const structured = page.html ? extractStructuredTeamPageText(page.html) || plainText : plainText;
        const title = inferTitleFromPageContext(literalName, structured, company);
        return {
          fullName: literalName,
          ...(title ? { title } : {}),
          sourcePage: page.url,
        };
      }
    }
  }

  return undefined;
}

const YEAR_RANGE_RE = /\b(?:19|20)\d{2}\s*[-–—]\s*(?:19|20)\d{2}\b/gu;
const FAX_SEGMENT_RE = /\b(?:tele)?fax\s*[:\-–—]?\s*\+?\d[\d\s()./-]{5,24}\d/giu;
const LABELED_PHONE_RE =
  /(?:^|[\s|·•,;(\n])(?:(?:tel\.?(?:ephone|efon)?|phone|mobile|mobil|direct(?:\s*dial)?|cell|call)\s*[:\-–—]?\s*)(\+?\d[\d\s()./-]{6,22}\d)/giu;

function dialCountryFor(country: string | undefined): 'DE' | 'AT' | 'CH' | undefined {
  const iso = (country ?? '').trim().toUpperCase();
  return iso === 'DE' || iso === 'AT' || iso === 'CH' ? iso : undefined;
}

function normalizeSocialPhoneCandidate(raw: string, country: string | undefined): string | null {
  const dial = dialCountryFor(country);
  const viaImpressum = normalizePhone(raw, dial);
  if (viaImpressum && /^\+\d{7,15}$/u.test(viaImpressum)) return viaImpressum;
  const digits = raw.trim().replace(/[ ()./-]/gu, '');
  if (/^(?:GB|UK|GBR|United Kingdom)$/iu.test(country ?? '') && /^0[12378]\d{9}$/u.test(digits)) {
    return `+44${digits.slice(1)}`;
  }
  if (raw.trim().startsWith('+')) {
    const cleaned = cleanPhone(raw);
    if (cleaned && /^\+\d{7,15}$/u.test(cleaned)) return cleaned;
  }
  return null;
}

/**
 * 从社媒搜索结果（标题、摘要、高亮片段）解析公开邮箱与直线电话：
 * - 邮箱严格校验公司域名（第三方邮箱绝不挂到公司名下），且若出现明显属于他人的双段人名邮箱则不误挂；
 * - 电话排除任职起止年份（如 `2019 - 2024`）和传真，支持国际 `+` 号码及带明确电话标签的号码。
 */
export function extractSocialSnippetContacts(
  texts: readonly (string | undefined)[],
  fullName: string,
  company: { name: string; domain?: string; country?: string },
  sourceUrl: string,
): { email?: string; phone?: string } {
  const combined = texts
    .map((t) => (t ?? '').trim())
    .filter(Boolean)
    .join('\n');
  if (!combined) return {};

  // 1) Email extraction (strictly company-domain only)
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
      seen.add(cleaned.value);
      companyPersonalEmails.push(cleaned.value);
    }

    if (companyPersonalEmails.length > 0) {
      const v5 = companyPersonalEmails.filter((e) =>
        emailMatchesPersonV5(e, fullName, company.name, companyDomain),
      );
      if (v5.length === 1) {
        email = v5[0];
      } else {
        const v3 = companyPersonalEmails.filter((e) =>
          emailMatchesPersonV3(e, fullName, company.name, companyDomain),
        );
        if (v3.length === 1) {
          email = v3[0];
        } else if (companyPersonalEmails.length === 1) {
          const sole = companyPersonalEmails[0]!;
          const cardMatch = emailMatchesSingleCardPerson(sole, fullName);
          const derivedOther = derivePendingNameFromPersonalEmail(sole, companyDomain, company.name);
          // 单人社媒卡片里唯一公司域个人邮箱：若未明显指向另一全名则归属给此人
          if (cardMatch || !derivedOther) {
            email = sole;
          }
        }
      }
    }
  }

  // 2) Direct phone extraction
  let phone: string | undefined;
  const withoutNoise = combined
    .replace(FAX_SEGMENT_RE, ' ')
    .replace(YEAR_RANGE_RE, ' ')
    .replace(/https?:\/\/[^\s]+/giu, ' ')
    .replace(/[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu, ' ');

  // First check international + phones via extractPublicContacts
  for (const found of extractPublicContacts([{ url: sourceUrl, text: withoutNoise }], 10)) {
    if (found.type !== 'phone') continue;
    const normalized = normalizeSocialPhoneCandidate(found.value, company.country);
    if (normalized) {
      phone = normalized;
      break;
    }
  }

  // Fallback: explicitly labeled phone numbers (Tel / Phone / Mobile / Direct)
  if (!phone) {
    LABELED_PHONE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = LABELED_PHONE_RE.exec(withoutNoise)) !== null) {
      const normalized = normalizeSocialPhoneCandidate(m[1]!, company.country);
      if (normalized) {
        phone = normalized;
        break;
      }
    }
  }

  return {
    ...(email ? { email } : {}),
    ...(phone ? { phone } : {}),
  };
}
