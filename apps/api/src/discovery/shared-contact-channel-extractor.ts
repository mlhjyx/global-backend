import { parseHTML } from 'linkedom';
import {
  parsePhoneNumberFromString,
  type CountryCode,
  type PhoneNumberType,
} from 'libphonenumber-js/max';
import {
  hasWhitelistPersonNameEvidence,
  isBroadEastAsianPersonName,
  isBroadSingleGivenName,
  isBroadThaiPersonName,
  isBroadVietnamesePersonName,
  isKnownGivenNameToken,
  isRejectedNonPersonEntity,
  isVerifiedCjkPersonName,
  NON_PERSON_FIELD_CLASS_RE,
  NON_PERSON_FIELD_LABEL_RE,
  transliterateCyrillicToLatin,
} from '../common/person-name-evidence';
import { personNameParts } from '../enrichment/finders/email-enrichment-provider';
import {
  classifyPhoneFactForRouting,
  evaluateCompanyChannelPhone,
  hasFaxPhoneLabel,
  hasPersonRoleTitle,
  hasStrongCorporateSwitchboardLabel,
  looksLikePersonNameText,
  normalizePhoneBaseForParsing,
  parseNormalizedPhoneNumber,
  resolveCompanyPhoneCountryHint,
  splitPhoneAndExtension,
  stripBrazilianPostalCodes,
  type CompanyChannelPhoneSourceContext,
} from './company-channel-phone-guard';
export { splitPhoneAndExtension };
import {
  canonicalizeNumberValueForKey,
  computeCredibilityForScope,
  extractCanonicalE164FromNumberChannel,
  isNumberChannelKind,
  isPhoneNumberBearingChannelValue,
  mapMessagingSourceContextToPageLocation,
  mapPhoneSourceContextToPageLocation,
  sanitizePlaintextCompanyLabel,
  sanitizeRawLabel,
  type NumberAttributionMethod,
  type NumberChannelKind,
  type NumberCredibilityTier,
  type NumberLabelStatus,
  type NumberPageLocation,
  type NumberUnassignedReason,
} from './number-attribution';
import {
  normalizeContactPhoneExt,
  type CompanyContactChannelKind,
  type ContactPhoneType,
  type PersonalContactPointType,
} from './contact-channel-types';
import {
  classifyContactEmail,
  isBusinessRoleMailbox,
  isRecruitmentMailbox,
  type ContactEmailType,
} from './contact-classifier';
import {
  decodeCfEmail,
  decodeHtmlEntities,
  decodeObfuscatedEmails,
} from './email-deobfuscation';
import { normalizeCompanyName } from './identity';
import { isCompanyWebsiteEvidenceUrl } from '../adapters/same-site-redirect';
import { isHomepageOrLocaleRootPath } from './web-origin/web-origin-contract';
import { isStrictContactPageUrl, isStatutoryDisclosurePageUrl } from './impressum/find-legal-pages';
import { cleanPersonName, looksLikeOrganizationName } from './providers/contact-extraction';
import { isJunkContactCandidate, isPlaceholderContact } from './providers/contact-quality-filter';
import { hasRoleEvidence } from './providers/social-role-lexicon';
import { cleanDiscoveredContactTitle } from './providers/team-context-title';
import { canonicalizeSuppressionValue } from './suppression-value';

/**
 * 联系方式全覆盖共享抽取器（纯函数、线性扫描、零网络/数据库 I/O）。
 *
 * 覆盖：
 *  1. 电话号码规整、分机提取（显式关键词 / RFC 3966 `;ext=` / openFDA 四段式 / 德奥瑞连字符直拨）、
 *     传真与非电话数字串剔除、`phone_type` 确定性映射；
 *  2. WhatsApp 显式信号（链接型 `wa.me` / `api.whatsapp.com` / `web.whatsapp.com` / `whatsapp://`
 *     与紧邻标签/图标型，严格防范 `Seattle, WA 98101` 州名误报，支持 `Tel / WhatsApp` 双标双产）；
 *  3. 表驱动 15 平台社媒与区域 IM URL 及文本句柄提取（100% 对齐 `company_contact_channel` 与
 *     `contact_point` DB CHECK 约束，隔离分享/登录/短链与个人主页）；
 *  4. 两阶段 HTML 归属状态机：阶段一结构化人员卡片（不依赖 `mailto:`，硬门槛保证错挂人率 = 0），
 *     阶段二非人员块公司级公共渠道（保持 `#1349` 绝不把无主裸手机号写入公司渠道）。
 */

export type ExtractorSourceOrigin = 'own_website' | 'directory' | 'trade_fair' | 'other';

export type CompanyChannelMessagingSourceContext =
  | 'document_footer'
  | 'impressum'
  | 'json_ld_org'
  | 'corporate_channel_label'
  | 'floating_widget'
  | 'shared_across_cards'
  | 'generic_page_text'
  | 'unknown';

const CORPORATE_MESSAGING_CACHE_CONTEXTS: ReadonlySet<CompanyChannelMessagingSourceContext> =
  new Set([
    'document_footer',
    'impressum',
    'json_ld_org',
    'corporate_channel_label',
    'floating_widget',
    'shared_across_cards',
  ]);

const COMPANY_MESSAGING_CHANNEL_KINDS: ReadonlySet<CompanyContactChannelKind> = new Set([
  'whatsapp',
  'wechat',
  'telegram',
  'line',
  'zalo',
  'viber',
  'kakao',
]);

export function isVerifiedCorporateMessagingContext(
  ctx: CompanyChannelMessagingSourceContext | undefined,
): boolean {
  return Boolean(ctx && CORPORATE_MESSAGING_CACHE_CONTEXTS.has(ctx));
}

export interface ParsedPhoneMetadata {
  readonly e164: string;
  readonly display: string;
  readonly phoneType: ContactPhoneType;
  readonly phoneExt?: string;
  readonly country?: CountryCode | null;
  readonly isMobile: boolean;
  readonly isTollFree: boolean;
  readonly isValid?: boolean;
}

export interface ExtractedWhatsAppTextHit {
  readonly value: string;
  readonly dualPhone: boolean;
  readonly phone?: ParsedPhoneMetadata;
}

export interface ClassifiedCompanySocialOrIm {
  readonly channel: Exclude<CompanyContactChannelKind, 'email' | 'phone'>;
  readonly value: string;
  readonly ambiguousSubject: boolean;
}

export interface ClassifiedPersonalSocialOrIm {
  readonly type: Exclude<PersonalContactPointType, 'email' | 'phone'>;
  readonly value: string;
  readonly isEntertainmentSocial: boolean;
}

export interface StructuredPersonPhone {
  readonly value: string;
  readonly phoneType: ContactPhoneType;
  readonly phoneExt?: string;
  readonly isDirectOrMobile: boolean;
  /** 2026-12-10 负责人决定第 1 条：单人手机同时出现在公司热线位置（页脚/悬浮按钮/JSON-LD 等）。 */
  readonly alsoCompanyHotline?: boolean;
  readonly pageLocation?: NumberPageLocation;
  readonly labelStatus?: NumberLabelStatus;
  readonly rawLabel?: string;
}

export type PersonAdditionalPointType = Exclude<
  PersonalContactPointType,
  'email' | 'phone' | 'whatsapp' | 'linkedin' | 'xing'
>;

export interface StructuredPersonCard {
  readonly fullName: string;
  readonly title?: string;
  /** 当职位来自同容器栏目/部门标题（非单人卡片显式直写）时为 true，供持久化记为 CONTEXT_INFERRED。 */
  readonly titleFromSectionContext?: boolean;
  readonly email?: string;
  readonly phone?: string;
  readonly phoneType?: ContactPhoneType;
  readonly phoneExt?: string;
  /** 主电话同时出现在公司热线位置（2026-12-10 负责人决定第 1 条）。 */
  readonly phoneAlsoCompanyHotline?: boolean;
  readonly phonePageLocation?: NumberPageLocation;
  readonly phoneLabelStatus?: NumberLabelStatus;
  readonly phoneRawLabel?: string;
  readonly additionalPhones?: readonly StructuredPersonPhone[];
  readonly whatsapp?: string;
  /** 个人 WhatsApp 同时出现在公司热线位置（2026-12-10 负责人决定第 1 条）。 */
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
  readonly sourceKind: 'json_ld' | 'dom_card';
}

export interface StructuredCompanyChannel {
  readonly channel: CompanyContactChannelKind;
  readonly value: string;
  readonly emailType?: Exclude<ContactEmailType, 'personal'>;
  readonly phoneType?: ContactPhoneType;
  readonly phoneExt?: string;
  readonly subjectVerified: boolean;
  readonly phoneSourceContext?: CompanyChannelPhoneSourceContext;
  readonly messagingSourceContext?: CompanyChannelMessagingSourceContext;
  readonly sourceUrl?: string;
  /** N5 7 项归属元数据。 */
  readonly labelStatus?: NumberLabelStatus;
  readonly rawLabel?: string;
  readonly pageLocation?: NumberPageLocation;
  readonly attributionMethod?: NumberAttributionMethod;
  readonly credibilityTier?: NumberCredibilityTier;
  readonly confidence?: number;
}

/**
 * N5 PR-A：抽取器第三路输出——进加密表 `company_contact_number` 的「官网公布号码」栏候选
 * （`COMPANY_HOTLINE` 公司热线 / `UNVERIFIED` 未核实），每一条均完整带齐 7 项归属元数据。
 */
export interface StructuredPublishedNumberCandidate {
  readonly channel: NumberChannelKind;
  readonly value: string;
  readonly phoneType?: ContactPhoneType;
  readonly phoneExt?: string;
  readonly attributionScope: 'COMPANY_HOTLINE' | 'UNVERIFIED';
  readonly unassignedReason: NumberUnassignedReason;
  readonly labelStatus: NumberLabelStatus;
  readonly rawLabel?: string;
  readonly pageLocation: NumberPageLocation;
  readonly attributionMethod: NumberAttributionMethod;
  readonly credibilityTier: NumberCredibilityTier;
  readonly confidence: number;
  readonly sourceUrl?: string;
  readonly phoneSourceContext?: CompanyChannelPhoneSourceContext;
  readonly messagingSourceContext?: CompanyChannelMessagingSourceContext;
}

export interface StructuredHtmlContactExtractionInput {
  readonly html: string;
  readonly pageUrl: string;
  readonly companyName?: string | null;
  readonly companyDomain?: string | null;
  readonly countryHint?: string | null;
  readonly sourceOrigin: ExtractorSourceOrigin;
  readonly verifiedOrigins?: readonly string[];
  readonly pageKind?: 'impressum' | 'contact_page' | 'homepage' | 'team_page' | 'directory' | 'other';
  /** 可选单页抽取耗时预算上限（毫秒，默认 3_000 ms）；超出即安全中止并返回空结果。 */
  readonly maxElapsedMs?: number;
  /** 可选单页抽取工作量预算上限（步数，默认 600_000）；超出即安全中止并返回空结果。 */
  readonly maxWorkUnits?: number;
  /**
   * 是否默认收紧公司级 IM（whatsapp/wechat/telegram/line/zalo/viber/kakao）到白名单位置
   * （document_footer / impressum / json_ld_org / corporate_channel_label / floating_widget / shared_across_cards）。
   * 默认 `true`（堵死 L1 流式与无模型回退路径正文个人 IM 泄漏）；模型协调层可显式传 `false` 获取完整候选。
   */
  readonly enforceMessagingWhitelist?: boolean;
  /** 可选原始 HTML（供 DOM 解析前提取 Chaty / Joinchat / Click-to-Chat 等悬浮客服插件脚本配置）。 */
  readonly rawHtmlForPluginConfig?: string;
}

export interface StructuredHtmlExtractionResult {
  readonly people: StructuredPersonCard[];
  readonly companyChannels: StructuredCompanyChannel[];
  /** N5 PR-A：加密「官网公布号码」栏候选（含公司热线手机、按手机号开的 WhatsApp/Zalo/Viber 及正文未核实号码/IM）。 */
  readonly publishedNumbers?: readonly StructuredPublishedNumberCandidate[];
  readonly companyWhatsapp?: string;
  /** 本页具备正面公司证据的全部官方 WhatsApp（含已加密分流至 `publishedNumbers` 的号码型热线，供模型核对器做 `alsoCompanyHotline` 与 R1 核验）。 */
  readonly companyWhitelistedWhatsapps?: readonly string[];
  readonly companySocialLinks: string[];
  readonly companyJsonLdSocialLinks?: readonly string[];
  readonly profileCoverage?: { readonly examined: number; readonly limitReached: boolean };
  readonly unverifiedCompanySocialLinks: string[];
  readonly supplierPortalUrls: string[];
  readonly formUrls: string[];
  /** 落在已消费人员卡或模糊人员区内的 WhatsApp 值（供流式抽取等下游排除可见文本误入公司渠道）。 */
  readonly personalOrAmbiguousWhatsapps?: readonly string[];
  /** 落在人员上下文或由个人号码派生的社媒/IM 值（供流式抽取等下游排除裸 href 扫回公司渠道）。 */
  readonly personalOrAmbiguousImValues?: readonly string[];
  /** 仅出现在人员上下文或被人员上下文拦截、且不在公司总机/多人共用集合中的 E.164 号码。 */
  readonly personalOrDroppedPhoneE164s?: readonly string[];
  /** 全页公司热线位置（页脚/Impressum/JSON-LD/悬浮拨号按钮/明确公司标签）收集到的全部 E.164 号码（含手机号，供核对器标记 alsoCompanyHotline，但绝不绕过 #1349 写入公司明文渠道）。 */
  readonly companyHotlinePhoneE164s?: readonly string[];
}

// ---------------------------------------------------------------------------
// 常量与词表（无回溯风险的线性有界正则）
// ---------------------------------------------------------------------------

const MAX_HTML_SCAN_CHARS = 1_500_000;
const MAX_DOM_ELEMENTS = 12_000;
const MAX_PERSON_CARD_TEXT_LEN = 650;
const MAX_PERSON_CARDS_PER_PAGE = 80;
const MAX_COMPANY_CHANNELS_PER_PAGE = 128;
const DEFAULT_MAX_EXTRACT_ELAPSED_MS = 3_000;
const DEFAULT_MAX_EXTRACT_WORK_UNITS = 600_000;
const DEFAULT_DOM_TEXT_CACHE_CAP = 1_600;
const DIRECTORY_DOM_TEXT_CACHE_CAP = 4_600;
const MAX_LINE_PERSON_CONTEXT_CACHE_SIZE = 8_192;

const SKIP_DOM_TAGS = new Set([
  'script',
  'style',
  'noscript',
  'template',
  'iframe',
  'canvas',
  'audio',
  'video',
  'meta',
  'link',
  'title',
  'base',
]);

const DIAL_CODE_BY_COUNTRY: Readonly<Record<string, string>> = Object.freeze({
  US: '1', CA: '1', GB: '44', UK: '44', DE: '49', FR: '33', IT: '39', ES: '34',
  NL: '31', BE: '32', AT: '43', CH: '41', PL: '48', SE: '46', NO: '47', DK: '45',
  FI: '358', IE: '353', PT: '351', CZ: '420', HR: '385', HU: '36', RO: '40', GR: '30',
  TR: '90', RU: '7', UA: '380', CN: '86', JP: '81', KR: '82', TW: '886', HK: '852',
  SG: '65', MY: '60', TH: '66', VN: '84', ID: '62', PH: '63', IN: '91', AU: '61',
  NZ: '64', IL: '972', AE: '971', SA: '966', ZA: '27', BR: '55', MX: '52', AR: '54',
  CL: '56', CO: '57', PE: '51',
});

/** openFDA 固定四段位电话格式：`<country>-<area>-<local>-<ext>`（含无连字符本地段，缺失段用 `x` 占位）。 */
const OPENFDA_FOUR_SEGMENT_RE =
  /^(x+|\d{1,4})-(x+|\d{1,6})-(x+|\d{3,12})-(x+|\d{1,8})$/iu;

/** openFDA / 美加五段式 `<cc>-<area>-<prefix>-<line>-<ext>` 或四段式无国家码 `<area>-<prefix>-<line>-<ext>`。 */
const OPENFDA_NANP_FIVE_SEGMENT_RE =
  /^(1)-([2-9]\d{2})-(\d{3})-(\d{4})-(x+|\d{1,8})$/iu;
const OPENFDA_NANP_FOUR_SEGMENT_RE =
  /^([2-9]\d{2})-(\d{3})-(\d{4})-(x+|\d{1,8})$/iu;

/** 紧跟在 `<a href="tel:...">` 闭合标签或号码节点后的尾随分机（如 `</a> w. 37` / `<span>x 3400</span>` / `ext. 66`）。 */
const TRAILING_EXT_AFTER_TEL_ANCHOR_RE =
  /^\s*[,;/]?\s*(?:\(\s*)?(?:exts?\.?|extension|ex\.?|et\.|durchwahl|dw\.?|app\.?|int\.?|interno|ramal|dahili|dah\.?|wew\.?|w\.|poste|доб\.?|ต่อ|m[áa]y\s*l[ẻe]|nh[áa]nh|内线|分机|x|#)\s*[:.\-–—]?\s*([0-9]{1,8})\b/iu;

/** 独立单元格或独立节点里的纯分机值（如 `<td>x 3400</td>` / `<p>Ext: 3400</p>` / `<div>(x3400)</div>`）。 */
const STANDALONE_EXT_VALUE_RE =
  /^\s*(?:\(\s*)?(?:exts?\.?|extension|ex\.?|et\.|durchwahl|dw\.?|app\.?|int\.?|interno|ramal|dahili|dah\.?|wew\.?|w\.|poste|доб\.?|ต่อ|m[áa]y\s*l[ẻe]|nh[áa]nh|内线|分机|x|#)(?:\s*(?:no\.?|number|nr\.?))?\s*[:.\-–—]?\s*([0-9]{1,8})\s*\)?\s*$/iu;

/** 表格表头或 `<dt>` 里的分机列标签（配合下一单元格纯数字 `3400` 还原分机）。 */
const EXTENSION_COLUMN_HEADER_RE =
  /^(?:exts?\.?(?:\s*(?:no\.?|number|nr\.?))?|extension(?:\s*(?:no\.?|number))?|durchwahl|dw\.?|app\.?|int\.?|interno|ramal|dahili|dah\.?|wew\.?|poste|доб\.?|ต่อ|m[áa]y\s*l[ẻe]|nh[áa]nh|内线|分机)\s*[:：]?$/iu;

/** 仅允许合法电话基础字符集（剥离分机后）。 */
const CLEAN_PHONE_BASE_RE = /^\+?[0-9()\s.\-–—/]{5,36}$/u;

/** 明确手机前导/尾随标签。 */
const EXPLICIT_MOBILE_LABEL_RE =
  /(?<![\p{L}\p{N}_])(?:mobile|mobil(?:telefon)?|mobiel|mob\.?|cell(?:ular|ulaire|ulare)?|celular|cel\.?|handy|gsm|portable|cep(?:\s*tel(?:efonu)?)?|m[óo]vil|telem[óo]vel|kom[óo]rk(?:a|owy)?|tel\.?\s*kom\.?|手机|移动电话|携帯)(?![\p{L}\p{N}_])/iu;

/** 明确座机/总机/直线前导标签（用于 FIXED_LINE_OR_MOBILE 归类）。 */
const EXPLICIT_LANDLINE_LABEL_RE =
  /(?<![\p{L}\p{N}_])(?:switchboard|main(?:\s*(?:line|office|number|tel))?|zentrale|festnetz|landline|offices?(?:\s*(?:phone|tel|line))?|headquarters|head\s*office|oficinas?|b[üu]ro|buero|ufficio|bureau|biuro|ofis|sede|matriz|sucursal|business\s*phone|direct(?:\s*(?:dial|line|phone))?|reservations?|front\s*desk|durchwahl|dw|desk|reception|empfang|santral|central(?:ita)?|conmutador|pabx|pbx|fixo|fijo|hotline|customer\s*(?:service|support)|tel\.?(?:ephone|efon|efone|efoon|[ée]fono)?|t[ée]l\.?(?:[ée]phone)?|座机|固定电话)(?![\p{L}\p{N}_])/iu;

/** 明确免费热线标签。 */
const EXPLICIT_TOLL_FREE_LABEL_RE =
  /(?<![\p{L}\p{N}_])(?:toll[\s-]*free|free[\s-]*phone|geb[üu]hrenfrei|num[ée]ro\s*vert|gratuita?)(?![\p{L}\p{N}_])/iu;

/** 明确公司总机/前台标签（人员卡片内若同时出现公司总机与个人直线/手机，应把总机路由到公司渠道）。 */
const CARD_SWITCHBOARD_LABEL_RE =
  /(?<![\p{L}\p{N}_])(?:switchboard|main\s*(?:office|line|number|switchboard)|headquarters|\bhq\b|zentrale|empfang|reception|santral|conmutador|centralita|pabx|pbx|central\s*office|general\s*(?:inquiries|line|office)|company\s*(?:phone|tel|line)|vermittlung)(?![\p{L}\p{N}_])/iu;

/** 明确个人直线/手机标签（人员卡片内优先级高于通用 Tel）。 */
const CARD_PERSONAL_DIRECT_LABEL_RE =
  /(?<![\p{L}\p{N}_])(?:direct(?:\s*(?:dial|line|phone|tel))?|durchwahl|direktwahl|dw\.?|mobile|mobil|mob\.?|handy|cell(?:ular)?|cel\.?|gsm|portable|cep|m[óo]vil|telem[óo]vel|personal|private|privat|whatsapp|手机|直线)(?![\p{L}\p{N}_])/iu;

/** 明确的公司/部门/地点电话标签（三分法正面公司证据之一，严禁把泛化的裸 `Tel:` / `Phone:` 算作公司证据）。 */
const EXPLICIT_CORPORATE_OR_DEPT_PHONE_LABEL_RE =
  /(?<![\p{L}\p{N}_])(?:switchboard|main(?:\s*(?:office|line|number|tel(?:ephone)?|phone|switchboard|desk))?|headquarters|head\s*quarters|head\s*offices?|\bhq\b|corporate(?:\s*(?:office|phone|tel|line|hq))?|company(?:\s*(?:phone|tel|line|number))?|business\s*phone|offices?(?:\s*(?:phone|tel|line|number))?|front\s*desk|help\s*desk|helpdesk|service\s*desk|order\s*desk|reception|recepcja|recepci[óo]n|recep[çc][ãa]o|empfang|accueil|standard|zentrale|telefonzentrale|vermittlung|santral|conmutador|centralita|centralino|centrala|pabx|pbx|si[eè]ge(?:\s*social)?|general\s*(?:inquiries|enquiries|info|line|office|contact)|customer\s*(?:service|support|care)|tech(?:nical)?\s*support|support|hotline|helpline|toll[\s-]*free|freephone|sans\s*frais|geb[üu]hrenfrei|n[úu]mero\s*gratuito|sales(?:\s*(?:office|team|dept|department|desk|line|hotline))?|vertrieb(?:steam)?|verkauf|einkauf(?:sabteilung)?|kundenservice|kundendienst|buchhaltung|personalabteilung|technik|abteilung|b[üu]ro|buero|biuro|oficinas?|ofis|ofisi|ufficio|bureau|kantoor|hoofdkantoor|receptie|verkoop|inkoop|klantenservice|administratie|niederlassung|filiale?|standort|hauptsitz|gesch[äa]ftsstelle|verwaltung|poststelle|b[üu]rgerb[üu]ro|rathaus|werk|lager|versand|branch(?:\s*office)?|branches|showroom|demo\s*room|display\s*center|warehouse|depot|factory|plant|billing|shipping|delivery|dispatch|orders?|parts|spares|procurement|purchasing|reservations?|bookings?|admissions|administration|secr[ée]tariat|sekretariat|direction|achats|ventes|service\s*client|sav|comptabilit[ée]|agence|succursale|usine|comercial|ventas|vendas|compras|atendimento|atenci[óo]n(?:\s+al\s+cliente)?|soporte|suporte|servicio(?:\s+al\s+cliente)?|facturaci[óo]n|faturamento|cobranza|sucursal|matriz|sede|almac[ée]n|cotizaciones|pedidos|vendite|acquisti|assistenza|servizio\s*clienti|amministrazione|segreteria|stabilimento|magazzino|dzia[łl]|sprzeda[żz]|handel|zakupy|obs[łl]uga|serwis|administracja|ksi[ęe]gowo[śs][ćc]|oddzia[łl]|siedziba|magazyn|merkez|genel\s*m[üu]d[üu]rl[üu]k|[şs]ube|fabrika|sat[ıi][şs]|sat[ıi]nalma|m[üu][şs]teri\s*hizmetleri|teknik\s*destek|destek|muhasebe|y[öo]netim|dan[ıi][şs]ma|depo|офис|при[её]мная|отдел\s*(?:продаж|закупок|кадров)|бухгалтерия|техподдержка|техническая\s*поддержка|поддержка|сервис|диспетчерская|справочная|склад|филиал|горячая\s*линия|колл-?центр|call\s+our\s+office|rufen\s+sie\s+uns\s+an)(?![\p{L}\p{N}_])|(?:总机|公司电话|客服(?:热线|中心)?|客户服务|服务热线|咨询热线|销售部|采购部|市场部|技术支持|售后|财务部|办公室|前台|总部|分公司|代表番号|総合受付|お問い合わせ|お問合せ|営業部|購買部|総務部|お客様相談室|サポート|本社|支店|대표번호|대표전화|고객센터|상담실|영업부|구매부|본사|지사|สำนักงานใหญ่|สำนักงาน|สาขา|ฝ่ายขาย|ฝ่ายจัดซื้อ|ฝ่ายบริการลูกค้า|แผนก|ศูนย์บริการ|ประชาสัมพันธ์|ติดต่อสอบถาม|โทรศัพท์บริษัท|t[ổo]ng\s*đ[àa]i|tr[ụu]\s*s[ởo]|v[ăa]n\s*ph[òo]ng|chi\s*nh[áa]nh|ph[òo]ng\s*(?:kinh\s*doanh|mua\s*h[àa]ng|k[ếe]\s*to[áa]n|k[ỹy]\s*thu[ậa]t)|ch[ăa]m\s*s[óo]c\s*kh[áa]ch\s*h[àa]ng|l[ễe]\s*t[âa]n)/iu;

export function hasExplicitCorporateOrDepartmentPhoneLabel(text: string): boolean {
  if (!text) return false;
  return (
    hasStrongCorporateSwitchboardLabel(text) ||
    EXPLICIT_CORPORATE_OR_DEPT_PHONE_LABEL_RE.test(text)
  );
}

/** 传真起始词（行内截断传真段用，覆盖多语种 `Fax Number` / `Fax No.` / `Faks(Fax)` / `Số Fax` / `传真` 等）。 */
const FAX_SEGMENT_START_RE =
  /(?:^|[\n|·•;,]|\s{2,})(?:(?:tele)?(?:fax|faks)(?:\s*\(\s*fax\s*\))?(?:\s*(?:number|no\.?|nr\.?|num(?:ber|éro|ero)?|line|tel\.?|phone|numaras[ıi]))?|facs[ií]mile|t[ée]l[ée]copie(?:ur)?|belgege[çc]er|s[ốo]\s*fax|fx\.?|f\.?\s*:|传真(?:号码)?|ファックス|ＦＡＸ|팩스(?:번호)?|แฟกซ์|แฟ็กซ์|факс)\s*[:.\-–—]?\s*/giu;

/** 文本内非电话数字串（税号、工商号、银行号、日期区间、标准号）。 */
const NON_PHONE_NOISE_RES: readonly RegExp[] = [
  /(?<![\p{L}\p{N}])(?:ust[\s-]*id(?:nr\.?)?|vat(?:\s*(?:id|no\.?|number|reg\.?))?|p\.?\s*iva|tva|btw|nif|cif|rfc|cnpj|cpf|siret|siren|hrb|hra|reg(?:istration)?\.?\s*(?:no\.?|nr\.?|id)|iban|bic|blz|konto(?:nr\.?)?|steuer[\s-]*nr\.?|uid[\s-]*nr\.?|handelsregister|postfach|p\.?\s*o\.?\s*box)\s*[:.#\-–—]?\s*[A-Z]{0,4}[\s.-]?[0-9][0-9A-Z\s./-]{4,28}/giu,
  /(?<![\p{L}\p{N}])(?:DIN[ /-]EN[ /-]ISO|DIN[ /-]EN|EN[ /-]ISO|ISO|DIN|EN|ASTM|IEC|ANSI|ASME|IEEE|VDI|VDE|SAE|JIS)[ .-]+[A-Z]?[1-9][0-9]{0,5}(?:[.:/-][0-9]{1,4}){0,2}(?![\p{L}\p{N}])/gu,
  /(?<![0-9])(?:0?[1-9]|[12][0-9]|3[01])[./-](?:0?[1-9]|1[0-2])[./-](?:19|20)[0-9]{2}(?:\s*[-–—~]\s*(?:0?[1-9]|[12][0-9]|3[01])[./-](?:0?[1-9]|1[0-2])[./-](?:19|20)[0-9]{2})?(?![0-9])/gu,
  /(?<![0-9])(?:19|20)[0-9]{2}[./-](?:0?[1-9]|1[0-2])[./-](?:0?[1-9]|[12][0-9]|3[01])(?![0-9])/gu,
  /(?<![0-9])(?:19|20)[0-9]{2}\s*[-–—~]\s*(?:19|20)[0-9]{2}(?![0-9])/gu,
  /(?<![0-9])24\s*\/\s*7(?![0-9])/gu,
];

const ADDRESS_STREET_SUFFIX_OR_LABEL_BEFORE_RE =
  /(?:stra[sß]e|strasse|str\.|weg|platz|allee|gasse|ring|damm|ufer|chaussee|stieg|kamp|pfad|postfach|adresse|anschrift|standort|street|st\.|road|rd\.|avenue|ave\.|boulevard|blvd\.|lane|ln\.|drive|dr\.|way|court|ct\.|suite|ste\.|apt\.|floor|p\.?\s*o\.?\s*box|address|rue|chemin|all[ée]e|impasse|cours|quai|route|via|viale|piazza|corso|strada|vicolo|largo|indirizzo|calle|avenida|paseo|carretera|direcci[óo]n|rua|pra[çc]a|estrada|rodovia|endere[çc]o|straat|laan|plein|gracht|kade|ulica|ul\.|aleja|al\.|ulice|caddesi|cad\.|sokak|sok\.|mahallesi|mah\.|bulvar[ıi]|gatan|gade|v[äa]gen|vejen|vej|plads|улица|ул\.|проспект|пр\.|переулок|пер\.|дом|д\.)\s*[,.:;\-–—]?\s*$/iu;

const ADDRESS_STREET_PREFIX_BEFORE_RE =
  /(?:^|[\s,;|·•])(?:via|viale|piazza|corso|strada|vicolo|largo|rue|avenue|boulevard|place|chemin|all[ée]e|impasse|route|calle|avenida|av\.|paseo|carretera|rua|pra[çc]a|estrada|rodovia|ul\.|ulica|al\.|aleja|ул\.|улица|пр\.|проспект|am|im|an\s+der|bei\s+der|auf\s+dem)\s+(?:[\p{L}.'’-]+\s+){1,4}$/iu;

const PHONE_LABEL_IMMEDIATELY_BEFORE_RE =
  /(?:tel\.?(?:ephone|efon|efono|efone)?|t[ée]l\.?|phone|fon|telefon|mob(?:il|ile)?|handy|cell(?:ular)?|cel\.?|call|hotline|zentrale|fax|telefax|faks|whats\s*app|wa|direct|durchwahl|dw|связь|тел\.?|телефон|电话|座机|手机|โทร|điện\s*thoại|sđt)\s*[:.#\-–—]?\s*$/iu;

/**
 * 识别地址中的「门牌号 + 邮编」无标签数字串（如 `Musterstraße 12 10115 Musterstadt`、`Via Esempio 12 20100 Milano`），
 * 防止把相邻门牌号与邮编误判为本地固定电话（如 `+491210115`）。
 */
export function isAddressHouseAndPostalSpan(
  fullText: string,
  matchStart: number,
  matchEnd: number,
  rawSpan: string,
): boolean {
  const trimmed = rawSpan.trim();
  if (!trimmed) return false;
  if (/^[+(]|^0/u.test(trimmed)) return false;

  const housePostalMatch =
    /^([1-9]\d{0,3})[\s,]+(?:[A-Z]{1,2}\s*-\s*)?(\d{4,5})$/u.exec(trimmed);
  if (!housePostalMatch) return false;

  const before = fullText.slice(Math.max(0, matchStart - 48), matchStart);
  if (PHONE_LABEL_IMMEDIATELY_BEFORE_RE.test(before)) return false;

  if (
    ADDRESS_STREET_SUFFIX_OR_LABEL_BEFORE_RE.test(before) ||
    ADDRESS_STREET_PREFIX_BEFORE_RE.test(before)
  ) {
    return true;
  }

  const after = fullText.slice(matchEnd, Math.min(fullText.length, matchEnd + 40));
  if (
    /^\s+\p{Lu}[\p{L}-]{2,}/u.test(after) &&
    /\p{L}{2,}\.?\s*$/u.test(before) &&
    !/^\s+(?:Tel|Phone|Telefon|Fax|Mobil|Mobile|Email|Mail|Web|Uhr|Hrs|Ext)\b/iu.test(after)
  ) {
    return true;
  }

  return false;
}

/**
 * 文本中显式 WhatsApp 标签（M1 严守边界，零州名/地名误判）：
 *  - 明确词：`WhatsApp` / `WhatsApp Business` / `Whats App`（可与 Tel/Phone/Fax/Line/Viber/Zalo/Mobile/Cel 多渠道斜杠并列，
 *    如 `Telefono/FAX/WHATSAPP 0818234671`、`Whatsapp/Line/Phone: (+84) 899.215.218/+84862 535 199`）；
 *  - 缩写 `WA`（绝不匹配带点 `W.A.` 如西澳州）仅认两种形态：
 *    1) 前置电话词组合：`Tel/WA:`、`Phone & WA:`（冒号必选）；
 *    2) 位于行首或硬分隔符（`| · • ; (`）之后的独立标签 `WA:` 或 `WA / Tel:`（冒号必选），
 *       前面紧挨地名/单词/逗号（如 `Seattle, WA:`、`Kent, WA / Phone:`、`Spokane WA / Tel:`）一律拒收。
 */
const MULTI_CHANNEL_LABEL_PART =
  '(?:tel\\.?|telefono|tel[ée]fono|telefone|telephone|telefon|phone|t[ée]l\\.?|mob(?:il|ile)?|cel(?:ular)?|cell|m[óo]vil|fax|telefax|line|viber|zalo|wechat|hotline)';
const WHATSAPP_FULL_WORD_PREFIX_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:(?:${MULTI_CHANNEL_LABEL_PART}\\s*(?:\\/|&|\\+|and|und|y|e)\\s*){0,3}whats\\s*app(?:\\s+business)?(?:\\s*(?:\\/|&|\\+|and|und|y|e)\\s*${MULTI_CHANNEL_LABEL_PART}){0,3})\\s*(?:[:：.\\-–—]\\s*)?,?\\s*((?:\\(?\\+?\\s*[0-9][0-9()\\s.\\-–—]{5,24}[0-9](?:\\s*(?:exts?\\.?|extension|dw\\.?|wew\\.?|x|#)\\s*[0-9]{1,8})?)(?:\\s*\\/\\s*\\(?\\+?\\s*[0-9][0-9()\\s.\\-–—]{5,24}[0-9])*)`,
  'giu',
);

const WHATSAPP_ABBREV_WA_PREFIX_RE =
  /(?:(?<![\p{L}\p{N}_])(?:tel\.?|phone|telefon|t[ée]l\.?|mob(?:il|ile)?|cel(?:ular)?|cell|m[óo]vil)\s*(?:\/|&|\+)\s*wa\s*[:：]|(?:^|[\r\n|·•;(])\s*wa(?:\s*(?:\/|&|\+)\s*(?:tel\.?|phone|telefon|t[ée]l\.?|mob(?:il|ile)?|cel(?:ular)?|cell|m[óo]vil))?\s*[:：])\s*(\+?[0-9][0-9()\s.\-–—/]{5,28}[0-9](?:\s*(?:ext\.?|extension|dw\.?|x|#)\s*[0-9]{1,8})?)/giu;

/** 同一标签同时标出 Tel/WhatsApp 与 Fax 共用单个号码（如 `Tel./Fax/WhatsApp: 0818234671`），不等价于纯传真行。 */
const COMBINED_TEL_OR_WA_AND_FAX_LABEL_RE =
  /(?<![\p{L}\p{N}_])(?:(?:tel\.?(?:ephone|efon|efono|efone)?|t[ée]l\.?|phone|whats\s*app)\s*\/\s*(?:tele)?(?:fax|faks)|(?:tele)?(?:fax|faks)\s*\/\s*(?:tel\.?(?:ephone|efon|efono|efone)?|t[ée]l\.?|phone|whats\s*app))(?![\p{L}\p{N}_])/iu;

/** 尾随 `(WhatsApp)` 或 `(Tel / WhatsApp)` 形态，如 `+52 55 1234 5678 (WhatsApp)`。 */
const WHATSAPP_TRAILING_PAREN_RE =
  /(\+?[0-9][0-9()\s.\-–—/]{5,28}[0-9])\s*\(\s*([^()]{0,32}whats\s*app[^()]{0,20})\s*\)/giu;

/**
 * 明确标示公司级 WhatsApp / 官方即时通讯渠道的标签词（B3 / B5 + M4 按类别补全）：
 * 1) 明确官方账号/OA/频道写法（WhatsApp Business/Oficial、LINE Official/OA/公式LINE、Zalo OA、Kakao 채널、企业微信等）；
 * 2) 明确公司/部门/职能标签（Ventas/Vendas/Exportação/Cobranza/SAC/Support/Müşteri Hizmetleri/Teklif/Tư vấn/Kinh doanh/Chi nhánh/ฝ่ายขาย/고객센터/客服等）。
 * 不含泛化裸 `WhatsApp:` / `Zalo:` / `LINE:` / `Tel:`。
 */
const COMPANY_WHATSAPP_LABEL_RE =
  /(?<![\p{L}\p{N}_])(?:ventas|sales|atenci[óo]n(?:\s+al\s+cliente)?|soporte|support|service|servicio(?:\s+al\s+cliente)?|servi[çc]o\s+de\s+atendimento(?:\s+ao\s+consumidor)?|\bsac\b|oficina|office|empresa|empresas|company|corporate|comercial|commercial|general|pedidos|orders?|cotizaciones|quotes?|clientes|customer(?:\s+(?:service|support|care))?|atendimento|vendas|suporte|exporta[çc][ãa]o|exportaci[óo]n|export|importa[çc][ãa]o|importaci[óo]n|import|cobranza|faturamento|facturaci[óo]n|zentrale|vertrieb|kundenservice|hotline|accueil|service\s+client|assistenza|vendite|official|oficial|business|whatsapp\s+(?:business|official|oficial|alterno)|line\s+(?:official|oa)|zalo\s+(?:official|oa)|kakao(?:talk)?\s+channel|telegram\s+(?:official|channel)|wechat\s+official|teklif|sipari[şs]|destek|sat[ıi][şs]|ileti[şs]im|m[üu][şs]teri\s+hizmetleri|t[ưu]\s*v[ấa]n|kinh\s*doanh|h[ỗo]\s*tr[ợo]|cskh|chi\s*nh[áa]nh|loja|sucursal|matriz|sede|branch(?:es)?|reception|reservations?|bookings?|chatta\s+con\s+noi|whatsapp[’']?tan\s+yaz[ıi]n|saniyeler\s+i[çc]inde|официальн\p{L}*|отдел\s*(?:продаж|закупок)|поддержк\p{L}*|консультац\p{L}*|офис|филиал)(?![\p{L}\p{N}_])|(?:line\s*@|公式\s*line|line\s*公式|ライン公式|ไลน์ทางการ|ไลน์ออฟฟิเชียล|ติดต่อทางไลน์|ฝ่ายขาย|ติดต่อสอบถาม|สอบถาม|บริษัท|ศูนย์บริการ|카카오(?:톡)?\s*채널|kakao\s*채널|고객센터|상담실|영업부|企业微信|官方微信|微信客服|官方频道|客服|官方|公司|总机|企业|お問い合わせ|お客様相談室|営業部)/iu;

/** 判断文本是否携带明确的公司/部门/官方 IM 标签（供 L1、回退态、核对器共用）。 */
export function hasExplicitCorporateMessagingLabel(text: string): boolean {
  if (!text) return false;
  return (
    COMPANY_WHATSAPP_LABEL_RE.test(text) ||
    hasExplicitCorporateOrDepartmentPhoneLabel(text)
  );
}

/** 美国华盛顿州邮编地址形态：`Seattle, WA 98101` / `, WA 98101-1234`（绝不误判为 WhatsApp）。 */
const US_WA_STATE_ZIP_RE = /,\s*WA\s+\d{5}(?:-\d{4})?\b/u;

/** 通用文本电话候选扫描（有界、非嵌套量词，线性时间；兼容 `(+CC)` 与巴西/拉美 2 位区号 `(11)`）。 */
const TEXT_PHONE_CANDIDATE_RE =
  /(?:(?<![0-9A-Za-z])(?:\+|00|\(\+\s*)[1-9][0-9]{0,2}\)?[\s().\-–—/]{0,3}(?:\(0\)[\s.\-–—/]?)?(?:[0-9][\s().\-–—/]{0,3}){6,14}[0-9]|(?<![0-9A-Za-z])(?:\(?0[0-9]{1,5}\)?[\s.\-–—/]{1,2}|\([1-9][0-9]{1,2}\)[\s.\-–—/]?)(?:[0-9][\s().\-–—/]{0,2}){5,11}[0-9]|(?<![0-9A-Za-z])[2-9][0-9]{2}[-.\s][0-9]{3}[-.\s][0-9]{4}(?![0-9]))(?:\s*(?:[,;/]?\s*(?:(?:exts?\.?|extension|et\.|durchwahl|dw\.?|app\.?|int\.?|interno|ramal|dahili|dah\.?|wew\.?|w\.|poste|доб\.?|ต่อ|m[áa]y\s*l[ẻe]|nh[áa]nh|内线|分机)\s*[:.-]?\s*|x\s*[:.-]?\s*|#\s*)[0-9]{1,8}(?:\s*[,/]\s*[0-9]{1,8})*|\(\s*(?:exts?\.?|dw\.?|durchwahl|wew\.?|x)\s*[:.-]?\s*[0-9]{1,8}\s*\)))?/giu;

/** 通用文本邮箱提取。 */
const STRICT_EMAIL_RE =
  /(?<![A-Za-z0-9._%+-])([A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24})(?![A-Za-z0-9_-]|\.[A-Za-z0-9_-])/gu;
const BAD_EMAIL_RE = /\.(?:png|jpe?g|gif|svg|webp|css|js|pdf|eps|ico|woff2?)$|^[0-9.]+@|%[0-9a-f]{2}|^\./iu;

/** 社媒与区域 IM 路径校验表（与 PR-1 `company_contact_channel_value_check` 逐字对齐）。 */
const LINKEDIN_COMPANY_PATH_RE = /^\/(?:mwlite\/)?(company|showcase|school)\/([^/?#]+)/iu;
const LINKEDIN_PERSONAL_PATH_RE = /^\/(in|pub)\/([^/?#]+)/iu;
const XING_COMPANY_PATH_RE = /^\/(pages|companies)\/([^/?#]+)/iu;
const XING_PERSONAL_PATH_RE = /^\/profile\/([^/?#]+)/iu;
const FACEBOOK_DISALLOWED_COMPANY_RE =
  /^\/(?:sharer(?:\.php)?|share(?:\.php)?|dialog|login(?:\.php)?|home(?:\.php)?|search|hashtag|groups|events|watch|reel|plugins|tr|policies|privacy|help|legal)(?:\/|$)/iu;
const FACEBOOK_DISALLOWED_PERSONAL_RE =
  /^\/(?:sharer(?:\.php)?|share(?:\.php)?|dialog|login(?:\.php)?|home(?:\.php)?|search|hashtag|groups|events|watch|reel|plugins|tr|policies|privacy|help|legal)(?:\/|$)/iu;
const X_DISALLOWED_RE =
  /^\/(?:intent|share|home|search|explore|i|hashtag|compose|login|signup|settings|notifications|messages|tos|privacy|about|help|jobs|lists|widgets)(?:\/|$)/iu;
const INSTAGRAM_DISALLOWED_RE =
  /^\/(?:explore|accounts|login|signup|search|share|p|reel|stories|direct|tv|about|legal|developer)(?:\/|$)/iu;
const YOUTUBE_DISALLOWED_RE =
  /^\/(?:watch|embed|shorts|results|feed|playlist|account|signin|redirect|t|about|howyoutubeworks|channel_switcher)(?:\/|$)/iu;
const TIKTOK_DISALLOWED_RE =
  /^\/(?:discover|explore|tag|login|signup|upload|music|search|video|about|legal)(?:\/|$)/iu;
const VK_DISALLOWED_COMPANY_RE =
  /^\/(?:id[0-9]+|share\.php|share|login|feed|im|search|video|wall(?:[-0-9_/]|$)|friends|groups|settings|join|restore)(?:\/|$)/iu;
const TELEGRAM_DISALLOWED_RE =
  /^\/(?:c|share|addstickers|joinchat|proxy|socks|setlanguage|login|iv|addtheme|bg)(?:\/|$)/iu;
const LINE_DISALLOWED_RE =
  /^\/(?:share|login|download|r\/msg\/text)(?:\/|$)/iu;
const ZALO_DISALLOWED_RE =
  /^\/(?:share|login|download)(?:\/|$)/iu;
const KAKAO_DISALLOWED_RE =
  /^\/(?:share|login)(?:\/|$)/iu;

const SUPPLIER_PORTAL_URL_RE =
  /(?:^|\/)(?:suppliers?|vendors?|partners?|procurement|purchasing|b2b[-_]?portal|vendor[-_]?tender[-_]?documents?|registro[-_]?contacto[-_]?proveedor(?:[-_a-z0-9]*)|becom(?:e|ing)[-_]?(?:a[-_]?)?(?:supplier|vendor)|supplier[-_]?(?:portal|registration|onboarding|register|signup)|vendor[-_]?(?:portal|registration|onboarding)|lieferant(?:en)?(?:[-_]?(?:werden|portal|registrierung))?|fournisseurs?|proveedores?|fornecedores?)(?:\/|$|\.)/iu;

const EXTERNAL_SUPPLIER_PORTAL_ANCHOR_RE =
  /^(?:vendors?|suppliers?|e-?tendering|e-?procurement|bids?\s*portal|vergabeportal|lieferantenportal|proveedores|fornecedores|tender\s+documents?)$|(?<![\p{L}\p{N}_])(?:vendor\s+portal|supplier\s+portal|procurement\s+portal|e-?tendering(?:\s+portal)?|e-?procurement(?:\s+portal)?|bids?\s+portal|tenders?\s+portal|b2b\s+(?:connect|portal)|become\s+a\s+(?:supplier|vendor)|new\s+supplier\s+registration(?:\s+form)?|register\s+(?:as\s+a\s+|your\s+(?:company|business)\s+as\s+a\s+)?(?:supplier|vendor|bidder)|(?:supplier|vendor|bidder)\s+(?:registration|onboarding|sign[\s-]?up|enrollment|portal|application)|bidders?\s+list|(?:all\s+)?(?:current|open|active)\s+(?:tender|bid|procurement)\s+opportunities|submit\s+a\s+(?:bid|tender|proposal)|(?:als\s+|neu\s+registrieren\s+als\s+)?lieferant(?:en)?(?:\s*werden|\s*portal|\s*registrier(?:ung|en))|vergabeportal|bieterportal|e-?vergabe|espace\s+fournisseurs?|portail\s+(?:des\s+)?(?:fournisseurs?|march[ée]s\s+publics)|devenir\s+fournisseur|portal\s+de\s+(?:proveedores?|licitaciones?|compras)|registro\s+de\s+proveedores?|(?:iniciar\s+sesi[óo]n\s+en|ingresar\s+a|plataforma)\s+b2m|obt[ée]n\s+tus\s+credenciales|plataforma\s+de\s+mesa\s+de\s+servicios|portal\s+(?:de|do)\s+(?:fornecedores?|compras)|cadastro\s+de\s+fornecedores?|portale\s+(?:fornitori|gare|acquisti)|albo\s+fornitori|platforma\s+zakupowa|portal\s+przetargowy|tedarik[çc]i\s+portal[ıi]|ihale\s+portal[ıi])(?![\p{L}\p{N}_])|(?:調達ポータル|入札参加資格|取引先登録|供应商(?:注册|门户|平台)|招投标平台|采购门户)/iu;

const PROCUREMENT_OR_TENDER_PAGE_HINT_RE =
  /(?:procurement|purchasing|tender(?:ing|s)?|bids?|bidding|vendors?|suppliers?|vergabe|lieferant|licitaci[óo]n|proveedores|fornecedores|march[ée]s[-_\s]?publics|przetarg|ihale|調達|采购|招标)/iu;

const EXTERNAL_SUPPLIER_GENERIC_CTA_RE =
  /^(?:register(?:\s+here|\s+now)?|registration\s+link|sign\s*up(?:\s+here|\s+now)?|apply(?:\s+here|\s+now)?|portal|login|log\s+in|portal\s+log\s*in|access\s+(?:the\s+)?portal|view\s+(?:all\s+)?opportunities|current\s+opportunities|registrieren|zur\s+registrierung|s['’]inscrire|registrarse|cadastrar-?se)$/iu;

const EXTERNAL_SUPPLIER_CONTEXT_HINT_RE =
  /(?<![\p{L}\p{N}_])(?:e-?tendering|e-?procurement|supplier\s+(?:portal|network)|vendor\s+(?:portal|registration)|procurement\s+portal|bidders?\s+list|buyer\s+profile|bid(?:ding)?\s+(?:opportunities|portal)|tender\s+(?:opportunities|portal|documentation)|register\s+(?:as\s+a\s+)?(?:vendor|supplier|bidder)|become\s+a\s+(?:vendor|supplier)|vergabeportal|lieferantenportal|auf\s+unserem\s+portal\s+einzuloggen|portal\s+de\s+(?:proveedores|licitaciones)|portail\s+(?:des\s+)?(?:fournisseurs|march[ée]s))(?![\p{L}\p{N}_])|(?:供应商注册|招投标平台|調達ポータル)/iu;

const EXTERNAL_SUPPLIER_PORTAL_HOST_OR_PATH_RE =
  /^https?:\/\/(?:(?:isupplier|supplier)\.|[^/]*\.sourcing\.ariba\.com\/|[^/]*\.onventis\.com\/)|\/(?:b2b-portal|suppliers\/register|registro-contacto-proveedor[^/?#]*)(?:\/|$)/iu;

const SUPPLIER_PORTAL_EXCLUDED_URL_RE =
  /\.(?:pdf|docx?|xlsx?|pptx?|csv|zip|rar|png|jpe?g|gif|svg|webp|mp4)$|(?:^|\/)(?:user[-_]?guide|how[-_]?guides?|guidance|faq|privacy|cookie|terms|policy|help|accessibility)(?:\/|$|\.)/iu;

const YOUTUBE_CHANNEL_SUBTAB_RE =
  /^(?:featured|videos|shorts|streams|live|podcasts|releases|playlists|community|posts|channels|about|store|search|membership|home)$/iu;

const CONTACT_FORM_URL_RE =
  /(?:^|\/)(?:contact(?:-us)?|kontakt|contacto|contato|contatti|nous-contacter|inquiry|inquiries|enquiry|enquiries|request[-_]?quote|rfq|get[-_]?in[-_]?touch|iletisim)(?:\/|$|\.html?$)/iu;

/** 文本内显式 IM 句柄（WeChat / Telegram / LINE / Zalo / Viber / KakaoTalk，支持空格分隔号码 ID 并拒绝多词展示名）。 */
const TEXT_WECHAT_RE =
  /(?<![\p{L}\p{N}_])(?:wechat(?:\s*(?:id|no\.?|official))?|weixin|微信号?|微信客服)\s*[:：\-–—]\s*((?:\+?[0-9][0-9\s().-]{6,20}[0-9])|(?:[A-Za-z][A-Za-z0-9_-]{4,31}))(?![A-Za-z0-9_-])/giu;
const TEXT_TELEGRAM_RE =
  /(?<![\p{L}\p{N}_])(?:telegram(?:\s*(?:id|channel|handle))?|tg|телеграм)\s*[:：]\s*@?([A-Za-z][A-Za-z0-9_]{3,31})(?![A-Za-z0-9_./])/giu;
const TEXT_LINE_RE =
  /(?<![\p{L}\p{N}_])(?:line(?:\s*(?:id|official(?:\s*account)?|oa))?|line\s*官方|ไอดีไลน์|ไลน์ไอดี|ไลน์)(?:\s*[:：\-–—]\s*((?:\+?[0-9][0-9\s().-]{6,20}[0-9])|(?:@?[A-Za-z0-9._-]{3,40}))|\s+(@[A-Za-z0-9._-]{3,40}))(?![A-Za-z0-9._-])/giu;
const TEXT_LINE_MULTI_PHONE_RE = new RegExp(
  `(?<![\\p{L}\\p{N}_])(?:(?:${MULTI_CHANNEL_LABEL_PART}|whats\\s*app)\\s*(?:\\/|&|\\+)\\s*){0,2}line(?:\\s*(?:\\/|&|\\+)\\s*(?:${MULTI_CHANNEL_LABEL_PART}|whats\\s*app)){1,2}\\s*[:：]\\s*((?:\\(?\\+?\\s*[0-9][0-9()\\s.\\-–—]{5,24}[0-9])(?:\\s*\\/\\s*\\(?\\+?\\s*[0-9][0-9()\\s.\\-–—]{5,24}[0-9])*)`,
  'giu',
);
const TEXT_ZALO_RE =
  /(?<![\p{L}\p{N}_])(?:(?:hotline|[đd]t|tel\.?|phone)\s*\/\s*)?zalo(?:\s*(?:oa|id|official|hotline))?(?:\s*[:：\-–—]\s*|\s+(?=\+?[0-9]))(\+?[0-9][0-9\s().-]{7,18}[0-9]|[A-Za-z][A-Za-z0-9._-]{2,40})(?![A-Za-z0-9._-])/giu;
const TEXT_VIBER_RE =
  /(?<![\p{L}\p{N}_])viber(?:\s*(?:id|no\.?))?\s*[:：\-–—]\s*(\+?[0-9][0-9\s().-]{6,22}[0-9])(?![0-9])/giu;
const TEXT_KAKAO_RE =
  /(?<![\p{L}\p{N}_])(?:kakao(?:talk)?(?:\s*(?:id|channel|talk))?|카카오톡?(?:\s*id)?)\s*[:：\-–—]\s*((?:\+?[0-9][0-9\s().-]{6,20}[0-9])|(?:@?[A-Za-z0-9._-]{2,40}))(?![A-Za-z0-9._-])/giu;

/** 正文内未加超链接的官方社媒/IM 裸 URL（覆盖全平台，含 `liff.line.me`、`page.line.me`、`line.me`、`zalo.me` 等）。 */
const PLAIN_TEXT_SOCIAL_IM_URL_RE =
  /(?<![\p{L}\p{N}_@./-])(?:https?:\/\/)?(?:(?:www|m|mobile)\.)?(?:(?:[a-z]{2}(?:-[a-z]{2})?\.)?facebook\.com|fb\.com|fb\.me|m\.me|instagram\.com|instagr\.am|linkedin\.com\/(?:company|showcase|school)|xing\.com\/(?:pages|companies)|x\.com|twitter\.com|youtube\.com\/(?:@|channel\/|c\/|user\/)|tiktok\.com\/(?:@|%40)|t\.me|telegram\.me|telegram\.dog|vk\.com|zalo\.me|oa\.zalo\.me|wa\.me|api\.whatsapp\.com|lin\.ee|pf\.kakao\.com|open\.kakao\.com\/o|page\.line\.me|liff\.line\.me|line\.me\/(?:R\/)?ti\/p|invite\.viber\.com|chats\.viber\.com)\/[A-Za-z0-9._/@%+?=&-]{2,140}/giu;

/** DOM 人员卡片语义类名。 */
const PERSON_CARD_CLASS_RE =
  /(?:^|[\s_-])(?:team(?:[-_]?member|[-_]?card|[-_]?item)?|staff(?:[-_]?member|[-_]?card)?|member(?:[-_]?card|[-_]?item)?|person(?:[-_]?card)?|contact[-_]?person|ansprechpartner|employee|leader(?:ship)?|executive|director|management|vcard|h-card|bio[-_]?card|profile[-_]?card|sales[-_]?rep|account[-_]?manager|representative)(?:$|[\s_-])/iu;

/** 人员卡片内部子区块类名（如 member-info / card-header / card-body）：不应阻断其外层完整单人卡片。 */
const PERSON_CARD_SUBPART_CLASS_RE =
  /(?:^|[\s_-])(?:info|header|head|meta|title|name|bio|body|top|left|text|details|content|summary|caption)(?:$|[\s_-])/iu;

/** 明确标示全公司/通用联系区的容器类名（单人卡片绝不向外扩张吞并此类兄弟块；排除 card-footer/member-footer）。 */
const COMPANY_GENERAL_CONTACT_CLASS_RE =
  /(?:^|[\s_-])(?:general[-_]?contact|company[-_]?contact|company[-_]?social|company[-_]?info|office[-_]?info|headquarters|site[-_]?footer|page[-_]?footer|main[-_]?footer|contact[-_]?info|contact[-_]?details)(?:$|[\s_-])|^footer$/iu;

/** 文本行前导人名槽位标签（如 "Ansprechpartner: Markus Weber" / "Contact Person: John Smith" / "Yetkili: Celil Mutlu" / "担当：浅井"）。 */
const PERSON_SLOT_PREFIX_RE =
  /^(?:contact(?:\s*person)?|ansprechpartner(?:in)?|kontakt(?:person)?|personne\s+[àa]\s+contacter|persona\s+de\s+contacto|pessoa\s+de\s+contato|respons[áa]vel|interlocuteur|referente|contatto|representative|vertreter(?:in)?|yetk[iİı]l[iİı](?:\s*ki[şs][iİı])?|tems[iİı]lc[iİı]|[iİı]leti[şs][iİı]m\s*ki[şs][iİı]s[iİı]|ng[ưươ][ờo]i\s+li[êe]n\s+h[ệe]|ph[ụu]\s+tr[áa]ch|联系人|负责人|业务员|客户经理|ご?担当(?:者)?|담당(?:자)?|ผู้ติดต่อ|ผู้ประสานงาน)\s*[:：]\s*(.+)$/iu;

const NON_PERSON_COLON_PREFIX_RE =
  /^(?:tel\.?|phone|telefon|t[ée]l\.?|fax|telefax|mob(?:il|ile)?|cell|cel\.?|e-?mail|mail|whats\s*app|w\.?a\.?|wechat|weixin|telegram|tg|line(?:\s*id)?|zalo|viber|kakao(?:talk)?|linkedin|xing|address|adresse|direcci[óo]n|location|standort|company|firma|office|hours|opening|website|web|url|vat|iban|hrb|siret|cep|gsm|โทร(?:ศัพท์)?|อีเมล|電話|携帯|전화|휴대폰|연락처|điện\s*thoại|sđt|đt|di\s*động|тел\.?|телефон|моб\.?)\s*[:：]/iu;

const PERSON_NAME_CLASS_RE =
  /(?:^|[\s_-])(?:name|full[-_]?name|person[-_]?name|member[-_]?name|staff[-_]?name|fn|card[-_]?title|author)(?:$|[\s_-])/iu;

const PERSON_TITLE_CLASS_RE =
  /(?:^|[\s_-])(?:job[-_]?title|role|position|designation|funktion|cargo|poste|subtitle|member[-_]?role|team[-_]?role|staff[-_]?title)(?:$|[\s_-])/iu;

const NON_PERSON_NAME_PHRASE_RE =
  /\b(?:contact\s+us|get\s+in\s+touch|about\s+us|our\s+team|meet\s+the\s+team|head\s+office|main\s+office|sales\s+office|customer\s+service|customer\s+support|technical\s+support|sales\s+team|export\s+department|purchasing\s+department|procurement\s+office|corporate\s+department|legal\s+notice|privacy\s+policy|imprint|impressum|follow\s+us|connect\s+with|send\s+message|request\s+quote|working\s+hours|opening\s+hours|business\s+hours|all\s+rights|fale\s+conosco|entre\s+em\s+contato|noch\s+fragen|whats\s*app|correo\s+electr[óo]nico|dzia[łl]\s+handlowy|h[ỗo]\s+tr[ợo]|li[êe]n\s+h[ệe]|managing\s+director|chief\s+executive|vice\s+president|sales\s+director|sales\s+manager|export\s+manager|general\s+manager|account\s+manager|geschäftsführer|vertriebsleiter|einkaufsleiter|ansprechpartner|kontaktperson|contact\s+person)\b/iu;

/** 绝不可能是自然人姓名的平台/交互/渠道/部门/场所/地理行政区词。 */
const NON_PERSON_SINGLE_TOKEN_RE =
  /\b(?:whatsapp|wechat|weixin|telegram|kakaotalk|kakao|viber|zalo|linkedin|xing|facebook|instagram|youtube|tiktok|twitter|snapchat|skype|signal|chat|call|click|visit|follow|share|tweet|download|portal|login|register|signup|submit|send|email|mail|phone|mobile|cell|fax|tel|hotline|switchboard|zentrale|office|ofis|ofisi|support|service|sales|marketing|contact|kontakt|contacto|contato|contatti|inquiry|enquiry|inquiries|enquiries|quote|address|location|hours|impressum|imprint|privacy|terms|cookie|copyright|official|channel|message|help|info|information|details|news|blog|home|menu|search|department|dept|division|dzia[łl]|abteilung|booking|workshops?|courses?|advocacy|wellbeing|corporate|hotel|albergo|motel|resort|spa|clinic|hospital|auto|metal|end[üu]stri|g[üu]mr[üu]k|havaliman[ıi]|airport|trading|logistics|engineering|technology|technologies|industries|industrial|solutions|systems|services|consulting|automation|hydraulik|technik|maschinen|foundation|institute|association|chamber|ministry|municipality|stadt|avenida|avenue|prolongaci[óo]n|calle|stra[sß]e|street|road|boulevard|highway|plaza|square|city|district|sector|branch|branches|showroom|warehouse|depot|factory|building|tower|seller|buyer|vendor|supplier|exhibitor|presence|uae|usa|india|china|germany|mexico|brazil|turkey|poland|russia|thailand|vietnam|dubai|europe|asia|africa|global|estado|ciudad|provincia|baja|quintana|yucat[áa]n|zacatecas|aguascalientes|puebla|oaxaca|sinaloa|sonora|veracruz|chiapas|chihuahua|coahuila|durango|guanajuato|guerrero|hidalgo|michoac[áa]n|morelos|nayarit|quer[ée]taro|tabasco|tamaulipas|tlaxcala|colima|jalisco|campeche|california|seattle|seahawks|stadium|field|soporte|ventas|cobranza|ll[áa]manos|inicio|iniciar|sesi[óo]n|cfdi|n[óo]mina|correo|electr[óo]nico|direcci[óo]n|fragen)\b/iu;

const CORPORATE_LEGAL_SUFFIX_RE =
  /\b(?:gmbh|mbh|ag|kg|ohg|ug|e\.?\s?k\.?|e\.?\s?v\.?|inc\.?|ltd\.?|limited|llc|llp|plc|corp\.?|corporation|b\.?\s?v\.?|n\.?\s?v\.?|s\.?\s?a\.?|s\.?\s?r\.?\s?l\.?|s\.?\s?p\.?\s?a\.?|sas|sasu|sarl|ltda\.?|pty|sdn|bhd|co\.\s*kg|dmcc|fze|fzco|sp\.?\s*z\s*o\.?\s*o\.?|a\.?\s*[şs]\.?|ltd\.?\s*[şs]ti\.?|[şs]ti\.?|s\.?r\.?o\.?|kft\.?|jsc|pjsc|pte\.?|kk)\b/iu;

/** 西方/拉美姓名中允许全小写的贵族/连接介词（其余全小写词一律视为非人名短语，如 "Whats app booking" / "Parents in Mind" / "Hỗ trợ liên hệ"）。 */
const LATIN_NAME_PARTICLES = new Set([
  'de', 'del', 'dela', 'da', 'do', 'dos', 'das', 'di', 'du', 'des',
  'la', 'le', 'los', 'las', 'van', 'von', 'der', 'den', 'ter', 'ten',
  'zu', 'zur', 'zum', 'al', 'el', 'bin', 'binti', 'ibn', 'y', 'e', 'st', 'san',
]);

/** 常见不带入纯人名部分的拉丁/南亚职业或礼貌前缀（如墨西哥 C.P.、印度 Shri/Smt.）。 */
const EXTRA_PERSON_TITLE_PREFIX_RE =
  /^(?:(?:c\.?\s*p\.?|lic\.?|ing\.?|arq\.?|shri|smt\.?|adv\.?)\s+)+/iu;

function hasDisallowedLowercaseOrAllCapsShape(text: string): boolean {
  // 全大写多词标题（如 "FALE CONOSCO"、"HOTEL ARISTON"、"SIT AUTO"、"ELECTRAN METAL"）绝不当作自然人姓名；
  // "YAMADA Taro" 不触发（因 "Taro" 含小写字母）。
  if (text === text.toUpperCase() && text !== text.toLowerCase()) {
    return true;
  }
  const tokens = text.split(/\s+/u).filter(Boolean);
  for (const tok of tokens) {
    const cleanTok = tok.replace(/^['’`-]+|['’`.,-]+$/gu, '');
    if (!cleanTok) continue;
    const firstChar = cleanTok[0]!;
    if (firstChar === firstChar.toLowerCase() && firstChar !== firstChar.toUpperCase()) {
      const folded = cleanTok
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/gu, '')
        .toLowerCase();
      if (!LATIN_NAME_PARTICLES.has(folded)) {
        return true;
      }
    }
  }
  return false;
}

const SOCIAL_LINK_CHANNELS: ReadonlySet<CompanyContactChannelKind> = new Set([
  'linkedin',
  'xing',
  'telegram',
  'line',
  'zalo',
  'kakao',
  'instagram',
  'facebook',
  'x',
  'tiktok',
  'youtube',
  'vk',
]);

function isPublicProfile(ch: Pick<StructuredCompanyChannel, 'channel' | 'value'>): boolean {
  return (SOCIAL_LINK_CHANNELS.has(ch.channel) ||
    (ch.channel === 'whatsapp' && ch.value.startsWith('https://wa.me/message/'))) &&
    ch.value.startsWith('https://') && !isPhoneNumberBearingChannelValue(ch.channel, ch.value);
}

const AMBIGUOUS_COMPANY_SOCIAL_CHANNELS: ReadonlySet<CompanyContactChannelKind> = new Set([
  'instagram',
  'tiktok',
  'x',
  'telegram',
  'vk',
]);

// ---------------------------------------------------------------------------
// 1. 电话、分机、传真与 WhatsApp 确定性解析
// ---------------------------------------------------------------------------

export function isAmbiguousCompanySocialChannel(channel: CompanyContactChannelKind): boolean {
  return AMBIGUOUS_COMPANY_SOCIAL_CHANNELS.has(channel);
}

export function isSubjectVerifiedByOrigin(
  channel: CompanyContactChannelKind,
  sourceOrigin: ExtractorSourceOrigin,
): boolean {
  if (sourceOrigin === 'own_website') return true;
  return !AMBIGUOUS_COMPANY_SOCIAL_CHANNELS.has(channel);
}

/** 剥离文本中的税号/工商号/银行号/标准号/日期/巴西邮编，按行处理保留换行边界，防误抽成电话与跨行标签污染。 */
export function stripNonPhoneNumericNoise(text: string): string {
  return text
    .normalize('NFKC')
    .split(/\r?\n/u)
    .map((line) => {
      let cleaned = stripBrazilianPostalCodes(line);
      for (const re of NON_PHONE_NOISE_RES) {
        cleaned = cleaned.replace(re, ' ');
      }
      return cleaned;
    })
    .join('\n');
}

/** 剥离传真段（如 `Tel: +49 89 12345-0 | Fax: +49 89 12345-99` 只留非传真部分；但保留 `Tel./Fax/WhatsApp: 0818234671` 这类同号多标签）。 */
export function stripFaxSegments(text: string): string {
  if (!text) return '';
  const lines = text.split(/\r?\n/u);
  const keptLines: string[] = [];
  for (const rawLine of lines) {
    const parts = rawLine.split(/\s*[|·•;]\s*/u);
    const keptParts: string[] = [];
    for (const part of parts) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      if (COMBINED_TEL_OR_WA_AND_FAX_LABEL_RE.test(trimmed)) {
        keptParts.push(trimmed);
        continue;
      }
      // 先将 `Fax Phone:` / `Fax Tel:` / `Fax Number:` / `Faks(Fax):` 中的 `Phone`/`Tel` 脱敏再判是否含非传真电话词
      const faxWordNormalized = trimmed.replace(
        /(?:tele)?(?:fax|faks)(?:\s*\(\s*fax\s*\))?\s*(?:number|no\.?|nr\.?|num(?:ber|éro|ero)?|line|tel\.?|phone|numaras[ıi])/giu,
        'Fax',
      );
      if (
        hasFaxPhoneLabel(faxWordNormalized) &&
        !/(?:tel\.?|phone|mob(?:il|ile)?|cell|cel\.?|handy|direct|whats\s*app|wa\s*:)/iu.test(
          faxWordNormalized,
        )
      ) {
        continue;
      }
      // 同一子段内若 `Tel: ... Fax Number: ...` 共存，截断 Fax 之后的内容（直到下一个明确电话/邮箱/WhatsApp 标签）
      FAX_SEGMENT_START_RE.lastIndex = 0;
      const faxCut = trimmed.replace(
        /(?:^|\s)(?:(?:tele)?(?:fax|faks)(?:\s*\(\s*fax\s*\))?(?:\s*(?:number|no\.?|nr\.?|num(?:ber|éro|ero)?|line|tel\.?|phone|numaras[ıi]))?|facs[ií]mile|t[ée]l[ée]copie(?:ur)?|belgege[çc]er|s[ốo]\s*fax|fx\.?|f\.?\s*:|传真(?:号码)?|ファックス|ＦＡＸ|팩스(?:번호)?|แฟกซ์|แฟ็กซ์|факс)\s*[:.\-–—]?\s*\+?[0-9][0-9()\s.\-–—/]{4,32}(?:\s*(?:ext\.?|dw\.?|x|#)\s*[0-9]{1,8})?/giu,
        ' ',
      );
      if (faxCut.trim()) keptParts.push(faxCut.trim());
    }
    if (keptParts.length > 0) keptLines.push(keptParts.join(' | '));
  }
  return keptLines.join('\n');
}

export function isFaxLabeledContext(prefix: string): boolean {
  if (COMBINED_TEL_OR_WA_AND_FAX_LABEL_RE.test(prefix)) return false;
  return hasFaxPhoneLabel(prefix);
}

function mapLibPhoneTypeWithLabel(
  detected: PhoneNumberType | undefined,
  opts: {
    labelContext?: string;
    hasExt: boolean;
    allowSwitchboardExt?: boolean;
  },
): ContactPhoneType {
  if (detected === 'MOBILE') return 'mobile';
  if (detected === 'FIXED_LINE' || detected === 'UAN' || detected === 'SHARED_COST') return 'landline';
  if (detected === 'VOIP') return 'voip';
  if (detected === 'TOLL_FREE') return 'toll_free';

  const label = opts.labelContext ?? '';
  if (label && EXPLICIT_TOLL_FREE_LABEL_RE.test(label)) return 'toll_free';
  if (label && EXPLICIT_MOBILE_LABEL_RE.test(label)) return 'mobile';
  if (label && EXPLICIT_LANDLINE_LABEL_RE.test(label)) return 'landline';
  if (opts.hasExt) return 'landline';
  return 'unknown';
}

function normalizePhoneBaseForLib(base: string): string {
  return normalizePhoneBaseForParsing(base);
}

/**
 * 统一解析常规电话，输出规范 E.164、`phoneType` 与可选 `phoneExt`。
 * 与公司电话守卫、模型核对器共用 `normalizePhoneBaseForParsing` + `parseNormalizedPhoneNumber`：
 * - 去掉国际写法里的国内长途前缀 `(0)`（含 `+49 (0) 821 …` 与缺 `+` 的 `49 (0) 821 …`）；
 * - 号码自带 `+` 国家码严格照用，不参考页面 `countryHint`；
 * - 兼容 `++`、US/CA 页面上的 2 位括号国际码（如 `(65) 6844 2504`）与墨西哥历史 `+52 1 <10位>`。
 */
export function parsePhoneWithMetadata(
  raw: string,
  opts?: {
    countryHint?: string | null;
    labelContext?: string;
    stripSwitchboardExt?: boolean;
  },
): ParsedPhoneMetadata | null {
  if (!raw || raw.length > 160) return null;
  const { base, phoneExt: rawExt, isDurchwahlExt } = splitPhoneAndExtension(raw);
  const cleaned = normalizePhoneBaseForLib(base);
  if (!cleaned || !CLEAN_PHONE_BASE_RE.test(cleaned)) return null;

  const digitsOnly = cleaned.replace(/\D/gu, '');
  if (digitsOnly.length < 7 || digitsOnly.length > 15) return null;

  const countryHint = resolveCompanyPhoneCountryHint({ country: opts?.countryHint });
  let parsed = parseNormalizedPhoneNumber(cleaned, countryHint);

  if (!parsed || !parsed.isPossible() || !parsed.number) return null;
  let effectiveExt = rawExt;

  // 德奥瑞 Durchwahl/DW 是直拨座机（DID），应拼成完整可直拨 E.164 而非拆成主号+分机
  const parsedCountry = parsed.country ?? countryHint;
  if (
    effectiveExt &&
    isDurchwahlExt &&
    (parsedCountry === 'DE' || parsedCountry === 'AT' || parsedCountry === 'CH')
  ) {
    const stemBase = /[-–—/]\s*0\s*$/u.test(cleaned)
      ? cleaned.replace(/[-–—/]\s*0\s*$/u, '')
      : cleaned;
    const recombined = parseNormalizedPhoneNumber(`${stemBase}-${effectiveExt}`, countryHint);
    if (recombined && recombined.isPossible() && recombined.number) {
      parsed = recombined;
      effectiveExt = undefined;
    }
  }

  const e164 = parsed.number;
  if (!/^\+[1-9][0-9]{6,14}$/u.test(e164)) return null;

  // B8 护栏：若本地上下文明确是公司总机/前台/传真，不将分机视为个人分机
  const isSwitchboardCtx = Boolean(
    opts?.stripSwitchboardExt &&
      opts?.labelContext &&
      (CARD_SWITCHBOARD_LABEL_RE.test(opts.labelContext) || hasFaxPhoneLabel(opts.labelContext)),
  );
  const phoneExt = isSwitchboardCtx ? undefined : effectiveExt;
  const detected = parsed.getType();
  const effectiveDetected: PhoneNumberType | undefined =
    detected === 'PREMIUM_RATE' &&
    parsed.country === 'GB' &&
    /^8(?:4[345]|7[0123])\d{7}$/u.test(parsed.nationalNumber)
      ? 'FIXED_LINE'
      : detected;
  const phoneType = mapLibPhoneTypeWithLabel(effectiveDetected, {
    labelContext: opts?.labelContext,
    hasExt: Boolean(phoneExt),
  });

  return {
    e164,
    display: e164,
    phoneType,
    ...(phoneExt ? { phoneExt } : {}),
    country: parsed.country ?? countryHint ?? null,
    isMobile: phoneType === 'mobile',
    isTollFree: phoneType === 'toll_free',
    isValid: parsed.isValid(),
  };
}

/**
 * 解析 openFDA 四段式（`country-area-local-ext`）或常规监管/招投标电话，
 * 保留第 4 段或 `ext.` 为 `phoneExt` 并计算 `phoneType`。
 */
export function parseOpenFdaPhoneWithMetadata(
  raw: string | null | undefined,
  defaultCountryCode?: string | null,
  labelContext?: string,
): ParsedPhoneMetadata | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;

  const country = (defaultCountryCode ?? '').trim().toUpperCase();
  const dialCode = country ? DIAL_CODE_BY_COUNTRY[country] : undefined;

  const buildOpenFdaResult = (
    cc: string,
    national: string,
    rawExtSeg: string,
  ): ParsedPhoneMetadata | null => {
    const fullDigits = `${cc}${national}`;
    if (fullDigits.length < 7 || fullDigits.length > 15) return null;
    const e164 = canonicalizeSuppressionValue('phone', `+${fullDigits}`);
    if (!e164) return null;
    const extClean = /^x+$/iu.test(rawExtSeg) ? undefined : normalizeContactPhoneExt(rawExtSeg);
    const phoneExt = extClean && !/^0+$/u.test(extClean) ? extClean : undefined;
    const parsed = parsePhoneNumberFromString(e164);
    const detected = parsed?.getType();
    const phoneType = mapLibPhoneTypeWithLabel(detected, {
      labelContext,
      hasExt: Boolean(phoneExt),
    });
    return {
      e164,
      display: e164,
      phoneType,
      ...(phoneExt ? { phoneExt } : {}),
      country: parsed?.country ?? resolveCompanyPhoneCountryHint({ country }) ?? null,
      isMobile: phoneType === 'mobile',
      isTollFree: phoneType === 'toll_free',
    };
  };

  const nanpFive = OPENFDA_NANP_FIVE_SEGMENT_RE.exec(trimmed);
  if (nanpFive) {
    return buildOpenFdaResult('1', `${nanpFive[2]}${nanpFive[3]}${nanpFive[4]}`, nanpFive[5]!);
  }
  const nanpFour = OPENFDA_NANP_FOUR_SEGMENT_RE.exec(trimmed);
  if (nanpFour && (!country || country === 'US' || country === 'CA')) {
    return buildOpenFdaResult('1', `${nanpFour[1]}${nanpFour[2]}${nanpFour[3]}`, nanpFour[4]!);
  }

  const fourPart = OPENFDA_FOUR_SEGMENT_RE.exec(trimmed);
  if (fourPart) {
    const [, rawCc, rawArea, rawLocal, rawExtSeg] = fourPart;
    const ccDigits = /^x+$/iu.test(rawCc!) ? '' : rawCc!.replace(/^0+/u, '');
    const resolvedCc = ccDigits || dialCode;
    if (!resolvedCc || !/^\d{1,3}$/u.test(resolvedCc)) return null;

    const areaDigits = /^x+$/iu.test(rawArea!) ? '' : rawArea!.replace(/\D/gu, '');
    const localDigits = /^x+$/iu.test(rawLocal!) ? '' : rawLocal!.replace(/\D/gu, '');
    if (!localDigits) return null;

    let nationalDigits = `${areaDigits}${localDigits}`;
    // S3：意大利（+39）与圣马力诺（+378）采用闭号方案，地理号段开头的 0 属于号码本身，绝不可剥离。
    if (
      resolvedCc !== '1' &&
      resolvedCc !== '39' &&
      resolvedCc !== '378' &&
      nationalDigits.startsWith('0')
    ) {
      nationalDigits = nationalDigits.replace(/^0+/u, '');
    }
    if (!nationalDigits) return null;
    if (resolvedCc === '1' && nationalDigits.length !== 10) return null;

    return buildOpenFdaResult(resolvedCc, nationalDigits, rawExtSeg!);
  }

  return parsePhoneWithMetadata(trimmed, {
    countryHint: country || undefined,
    labelContext,
  });
}

/** 将 WhatsApp 数字串规整为合法 E.164（支持墨西哥历史 `521` 前缀与国家提示补区号）。 */
export function normalizeWhatsappDigits(
  raw: string,
  countryHint?: string | null,
): string | null {
  const trimmed = normalizePhoneBaseForParsing(raw);
  if (!trimmed) return null;
  const resolvedCountry = resolveCompanyPhoneCountryHint({ country: countryHint });
  // 缺 `+` 但写作 `<CC> (0) <rest>` 或带 `+` / NANP 2位括号国际码时优先走统一规范化
  if (trimmed.startsWith('+') || /^[1-9]\d{0,2}[\s.\-–—/]*\(\s*0\s*\)/u.test(trimmed)) {
    const unified = parseNormalizedPhoneNumber(trimmed, resolvedCountry);
    if (unified && unified.isPossible() && unified.number && /^\+[1-9][0-9]{6,14}$/u.test(unified.number)) {
      return unified.number;
    }
  }
  let digits = trimmed.replace(/\D/gu, '');
  if (trimmed.startsWith('00') && digits.startsWith('00')) {
    digits = digits.slice(2);
  }
  if (digits.length < 7 || digits.length > 15) return null;

  // 若带国家提示且为本地号（如 0901234567 或 10 位本地号），先走 libphonenumber-js
  if (!trimmed.startsWith('+') && digits.startsWith('0')) {
    const resolvedCountry = resolveCompanyPhoneCountryHint({ country: countryHint });
    if (!resolvedCountry) return null;
    const localParsed = parsePhoneNumberFromString(trimmed, resolvedCountry);
    if (localParsed && localParsed.isPossible() && localParsed.number) {
      return /^\+[1-9][0-9]{6,14}$/u.test(localParsed.number) ? localParsed.number : null;
    }
    return null;
  }

  // 若无 `+` / `00` 且提供了 countryHint，且数字不以本国国际码开头（如墨西哥城 55 xxxx xxxx 易被误当巴西 +55、瓦哈卡 951 易被误当缅甸 +95），
  // 优先按本国本地号码校验（isValid），通过则归属本国，否则再按国际直拨解析。
  if (!trimmed.startsWith('+') && !trimmed.startsWith('00')) {
    const resolvedCountry = resolveCompanyPhoneCountryHint({ country: countryHint });
    const countryDial = resolvedCountry ? DIAL_CODE_BY_COUNTRY[resolvedCountry] : undefined;
    if (resolvedCountry && (!countryDial || !digits.startsWith(countryDial))) {
      const localParsed = parsePhoneNumberFromString(digits, resolvedCountry);
      if (localParsed && localParsed.isValid() && localParsed.number) {
        return /^\+[1-9][0-9]{6,14}$/u.test(localParsed.number) ? localParsed.number : null;
      }
    }
  }

  // 直接按国际号解析
  if (!digits.startsWith('0')) {
    const direct = `+${digits}`;
    const parsed = parsePhoneNumberFromString(direct);
    if (parsed && parsed.isPossible() && parsed.number) {
      return /^\+[1-9][0-9]{6,14}$/u.test(parsed.number) ? parsed.number : null;
    }
    // 墨西哥旧版 wa.me/521<10位> → +52<10位>
    const legacyMx = /^521([1-9][0-9]{9})$/u.exec(digits);
    if (legacyMx) {
      const mxE164 = `+52${legacyMx[1]}`;
      const mxParsed = parsePhoneNumberFromString(mxE164);
      if (mxParsed && mxParsed.isPossible() && mxParsed.number) {
        return mxParsed.number;
      }
    }
  }

  // 兜底：无 `+` 的纯本地号 + countryHint
  if (!trimmed.startsWith('+')) {
    const resolvedCountry = resolveCompanyPhoneCountryHint({ country: countryHint });
    if (resolvedCountry) {
      const localParsed = parsePhoneNumberFromString(digits, resolvedCountry);
      if (localParsed && localParsed.isPossible() && localParsed.number) {
        return /^\+[1-9][0-9]{6,14}$/u.test(localParsed.number) ? localParsed.number : null;
      }
    }
  }
  return null;
}

/**
 * 信号 A（链接型）：解析 `wa.me/<digits>`、`wa.me/message/<code>`、`api.whatsapp.com/send?phone=`、
 * `web.whatsapp.com/send?phone=`、`whatsapp://send?phone=`。
 */
export function extractWhatsappFromUrl(
  rawUrl: string,
  countryHint?: string | null,
): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;

  // whatsapp://send?phone=...
  if (/^whatsapp:\/\//iu.test(trimmed)) {
    const phoneMatch = /[?&]phone=([^&#]+)/iu.exec(trimmed);
    if (!phoneMatch) return null;
    let decoded = phoneMatch[1]!;
    try {
      decoded = decodeURIComponent(decoded);
    } catch {
      // keep raw
    }
    return normalizeWhatsappDigits(decoded, countryHint);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;

  const host = parsed.hostname.toLowerCase().replace(/^(?:www|m)\./u, '').replace(/\.$/u, '');
  const path = parsed.pathname.replace(/\/+/gu, '/').replace(/\/$/u, '');
  let decodedPath = path;
  try {
    if (/%[0-9a-f]{2}/iu.test(decodedPath)) decodedPath = decodeURIComponent(decodedPath);
  } catch {
    // keep raw
  }

  if (host === 'wa.me') {
    const messageMatch = /^\/message\/([A-Za-z0-9_-]{4,128})$/u.exec(path);
    if (messageMatch) {
      return `https://wa.me/message/${messageMatch[1]}`;
    }
    const catalogMatch = /^\/c\/(\+?[0-9][0-9\s\-().]{5,28})$/u.exec(decodedPath);
    if (catalogMatch) {
      return normalizeWhatsappDigits(catalogMatch[1]!, countryHint);
    }
    const digitsMatch = /^\/(\+?[0-9][0-9\s\-().]{5,28})$/u.exec(decodedPath);
    if (digitsMatch) {
      return normalizeWhatsappDigits(digitsMatch[1]!, countryHint);
    }
    const qPhone = parsed.searchParams.get('phone');
    if (qPhone) return normalizeWhatsappDigits(qPhone, countryHint);
    return null;
  }

  if (host === 'whatsapp.com' || host.endsWith('.whatsapp.com')) {
    const qPhone = parsed.searchParams.get('phone');
    if (qPhone) {
      return normalizeWhatsappDigits(qPhone, countryHint);
    }
  }
  return null;
}

/**
 * 信号 B（文本标签型）：提取紧邻 `WhatsApp` / `WhatsApp Business` / `WA:`（防范 `Seattle, WA 98101`）的号码；
 * 若标签同时包含 `Tel / WhatsApp` 或 `Mobile & WhatsApp`，标记 `dualPhone = true`。
 */
export function extractExplicitWhatsAppFromText(
  text: string,
  countryHint?: string | null,
): ExtractedWhatsAppTextHit[] {
  if (!text) return [];
  const cleanText = stripFaxSegments(stripNonPhoneNumericNoise(text));
  if (!/(?:whats\s*app|\bwa\b)/iu.test(cleanText)) return [];

  const results: ExtractedWhatsAppTextHit[] = [];
  const seen = new Set<string>();

  const pushHit = (
    rawPhone: string,
    fullMatch: string,
    matchStart: number,
    dualPhone: boolean,
  ) => {
    const windowBefore = cleanText.slice(Math.max(0, matchStart - 24), matchStart + fullMatch.length);
    if (US_WA_STATE_ZIP_RE.test(windowBefore)) return;

    const { base } = splitPhoneAndExtension(rawPhone);
    const e164 = normalizeWhatsappDigits(base, countryHint);
    if (!e164 || seen.has(e164)) return;
    seen.add(e164);

    const parsedPhone = dualPhone
      ? parsePhoneWithMetadata(rawPhone, {
          countryHint,
          labelContext: fullMatch,
        }) ?? undefined
      : undefined;

    results.push({
      value: e164,
      dualPhone,
      ...(parsedPhone ? { phone: parsedPhone } : {}),
    });
  };

  let m: RegExpExecArray | null;
  WHATSAPP_FULL_WORD_PREFIX_RE.lastIndex = 0;
  while ((m = WHATSAPP_FULL_WORD_PREFIX_RE.exec(cleanText)) !== null) {
    const full = m[0];
    const rawGroup = m[1]!;
    const labelPart = full.slice(0, full.length - rawGroup.length);
    const dualPhone =
      /(?:tel\.?|telefono|tel[ée]fono|telefone|telephone|telefon|phone|t[ée]l\.?|mob(?:il|ile)?|cel(?:ular)?|cell|m[óo]vil)/iu.test(
        labelPart,
      );
    const parts = rawGroup.split(/\s*\/\s*/u).map((p) => p.trim()).filter(Boolean);
    for (const rawPhone of parts) {
      pushHit(rawPhone, full, m.index, dualPhone);
    }
  }

  WHATSAPP_ABBREV_WA_PREFIX_RE.lastIndex = 0;
  while ((m = WHATSAPP_ABBREV_WA_PREFIX_RE.exec(cleanText)) !== null) {
    const full = m[0];
    const rawPhone = m[1]!;
    const labelPart = full.slice(0, full.length - rawPhone.length);
    const dualPhone =
      /(?:tel\.?|phone|telefon|t[ée]l\.?|mob(?:il|ile)?|cel(?:ular)?|cell|m[óo]vil)/iu.test(labelPart);
    pushHit(rawPhone, full, m.index, dualPhone);
  }

  WHATSAPP_TRAILING_PAREN_RE.lastIndex = 0;
  while ((m = WHATSAPP_TRAILING_PAREN_RE.exec(cleanText)) !== null) {
    const full = m[0];
    const rawPhone = m[1]!;
    const parenContent = m[2]!;
    const before = cleanText.slice(Math.max(0, m.index - 24), m.index);
    const dualPhone =
      /(?:tel\.?|phone|telefon|t[ée]l\.?|mob(?:il|ile)?|cel(?:ular)?|cell|m[óo]vil)/iu.test(
        `${before} ${parenContent}`,
      );
    pushHit(rawPhone, full, m.index, dualPhone);
  }

  return results;
}

// ---------------------------------------------------------------------------
// 2. 表驱动 15 平台社媒与区域 IM URL / 文本句柄提取（对齐 DB CHECK）
// ---------------------------------------------------------------------------

/** 判断是否为社媒分享/弹窗/登录/静态资源链接。 */
export function isShareOrActionSocialUrl(rawUrl: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return false;
  }
  const host = parsed.hostname.toLowerCase().replace(/^(?:www|m|mobile)\./u, '');
  const path = parsed.pathname.toLowerCase();
  if (/\.(?:js|css|png|jpe?g|gif|svg|webp|ico|woff2?|pdf)$/iu.test(path)) return true;
  if (host === 'facebook.com' || host === 'fb.com') {
    if (
      (path === '/plugins/page.php' || path === '/plugins/likebox.php') &&
      Boolean(parsed.searchParams.get('href'))
    ) {
      return false;
    }
    return /^\/(?:sharer(?:\.php)?|share(?:\.php)?|dialog|login(?:\.php)?|plugins)(?:\/|$)/u.test(path);
  }
  if (host === 'twitter.com' || host === 'x.com') {
    return /^\/(?:intent|share|home|login|signup|widgets)(?:\/|$)/u.test(path);
  }
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
    return /^\/(?:share|sharing|feed|uas|login|cws)(?:\/|$)/u.test(path);
  }
  if (host === 't.me' || host === 'telegram.me') {
    return /^\/(?:share|addstickers|proxy|socks|login|iv)(?:\/|$)/u.test(path);
  }
  if (host === 'vk.com') {
    return /^\/(?:share\.php|share|login)(?:\/|$)/u.test(path);
  }
  return false;
}

/**
 * 将 Zalo 纯数字/带分隔符号码段规范化为一致形式：
 * - 先安全 `decodeURIComponent`（兼容 `%20`/`%2B`/`%28`/`%29` 与不换行空格），去掉点/横杠/括号/空格；
 * - 兼容 `+84 (0) 900 111 222` 与 11 位 `84` 开头号码，规整为国内 `0` 开头写法（`0900111222`）。
 */
export function canonicalizeZaloNumericSegment(raw: string): string | null {
  let decoded = raw;
  try {
    if (/%[0-9a-f]{2}/iu.test(decoded)) decoded = decodeURIComponent(decoded);
  } catch {
    // keep raw
  }
  const trimmed = decoded
    .normalize('NFKC')
    .replace(/[\u00A0\u200B-\u200D\u2060\uFEFF]/gu, ' ')
    .trim();
  if (!/^\+?[0-9][0-9.\-\s()]{6,26}[0-9]$/u.test(trimmed)) return null;
  const noTrunkZero = trimmed.replace(/^(\+?84)[\s.\-–—/]*\(\s*0\s*\)[\s.\-–—/]*/u, '$1');
  const digits = noTrunkZero.replace(/\D/gu, '');
  if (digits.length < 8 || digits.length > 24) return null;
  if (digits.length === 11 && /^84[1-9][0-9]{8}$/u.test(digits)) {
    return `0${digits.slice(2)}`;
  }
  return digits;
}

const PHONE_BASED_IM_URL_SPACE_TOLERANT_RE =
  /^https?:\/\/(?:(?:www|m|mobile|oa|chat)\.)?(?:zalo\.me|wa\.me|t\.me|telegram\.me)\//iu;

/** 剥离句柄前导的所有 `@` 或 URL 编码 `%40` 前缀（仅锚定头部，不误删中间字符）。 */
function stripLeadingAtPrefix(raw: string): string {
  let out = raw;
  while (out.startsWith('@') || out.startsWith('%40')) {
    out = out.startsWith('@') ? out.slice(1) : out.slice(3);
  }
  return out;
}

/**
 * 将 URL 分类并规范化为符合 `company_contact_channel` CHECK 约束的公司级渠道。
 * 严格排除个人领英 `/in/`、XING `/profile/`、VK `/id<digits>`、分享/登录/短链。
 */
export function classifyCompanyChannelUrl(
  rawUrl: unknown,
  opts?: {
    hint?: 'supplier_portal' | 'form_url';
    countryHint?: string | null;
  },
): ClassifiedCompanySocialOrIm | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;

  // 自定义协议：whatsapp:// / tg:// / viber:// / line://
  if (/^whatsapp:\/\//iu.test(trimmed)) {
    const wa = extractWhatsappFromUrl(trimmed, opts?.countryHint);
    return wa ? { channel: 'whatsapp', value: wa, ambiguousSubject: false } : null;
  }
  if (/^tg:\/\/resolve\?/iu.test(trimmed)) {
    const domMatch = /[?&]domain=([A-Za-z][A-Za-z0-9_]{3,63})(?:&|$)/iu.exec(trimmed);
    if (domMatch) {
      return {
        channel: 'telegram',
        value: `https://t.me/${domMatch[1]!.toLowerCase()}`,
        ambiguousSubject: true,
      };
    }
    return null;
  }
  if (/^line:\/\/ti\/p\/(?:@|%40)([A-Za-z0-9._-]{2,64})/iu.test(trimmed)) {
    const lineMatch = /^line:\/\/ti\/p\/(?:@|%40)([A-Za-z0-9._-]{2,64})/iu.exec(trimmed);
    if (lineMatch) {
      return {
        channel: 'line',
        value: `https://line.me/ti/p/@${lineMatch[1]!}`,
        ambiguousSubject: false,
      };
    }
    return null;
  }
  if (/^viber:\/\/(?:chat|add)\?/iu.test(trimmed)) {
    const numMatch = /[?&]number=([^&#]+)/iu.exec(trimmed);
    if (numMatch) {
      let decoded = numMatch[1]!;
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        // keep raw
      }
      const e164 = normalizeWhatsappDigits(decoded, opts?.countryHint);
      if (e164) return { channel: 'viber', value: e164, ambiguousSubject: false };
    }
    return null;
  }
  if (/^viber:\/\/(?:pa|public)\?/iu.test(trimmed)) {
    const uriMatch = /[?&](?:chatURI|id)=([A-Za-z0-9._-]{3,64})(?:&|$)/iu.exec(trimmed);
    if (uriMatch) {
      return { channel: 'viber', value: `viber:${uriMatch[1]!.toLowerCase()}`, ambiguousSubject: false };
    }
    return null;
  }

  // 允许查询串中存在未转义空格（如 `?text=Hello world`），并容忍路径段前导多余空格（如 `facebook.com/ slug`）
  // 以及基于电话号码的 IM 链接路径空格（如 `zalo.me/0900 111 222`、`wa.me/49 170 0000001`、`t.me/+49 170 0000001`），规范化输出值时严守无空白与无残余 `%20` 校验
  const sanitizedUrl = trimmed.replace(/(\/)\s+(?=[^\s?#])/gu, '$1');
  const queryIdx = sanitizedUrl.indexOf('?');
  const pathPart = queryIdx >= 0 ? sanitizedUrl.slice(0, queryIdx) : sanitizedUrl;
  if (/\s/u.test(pathPart) && !PHONE_BASED_IM_URL_SPACE_TOLERANT_RE.test(pathPart)) return null;

  let parsed: URL;
  try {
    parsed = new URL(sanitizedUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;

  // 解包 Facebook/Instagram 外链跳转中转与 Facebook 官方 Page Plugin 嵌入链接
  const rawHostLower = parsed.hostname.toLowerCase().replace(/\.$/u, '');
  if (
    ((rawHostLower === 'l.facebook.com' || rawHostLower === 'lm.facebook.com') &&
      parsed.pathname === '/l.php') ||
    rawHostLower === 'l.instagram.com'
  ) {
    const target = parsed.searchParams.get('u')?.trim();
    if (
      target &&
      /^https?:\/\//iu.test(target) &&
      !/^https?:\/\/(?:(?:l|lm)\.facebook\.com|l\.instagram\.com)\//iu.test(target)
    ) {
      return classifyCompanyChannelUrl(target, opts);
    }
    return null;
  }
  if (
    (rawHostLower === 'www.facebook.com' || rawHostLower === 'facebook.com') &&
    (parsed.pathname === '/plugins/page.php' || parsed.pathname === '/plugins/likebox.php')
  ) {
    const target = parsed.searchParams.get('href')?.trim();
    if (target && /^https?:\/\//iu.test(target) && !target.includes('/plugins/')) {
      return classifyCompanyChannelUrl(target, opts);
    }
    return null;
  }

  if (opts?.hint === 'supplier_portal') {
    if (trimmed.includes('#') || parsed.hash) return null;
    const value = parsed.protocol === 'http:' ? trimmed.replace(/^http:\/\//iu, 'https://') : trimmed;
    if (value.length < 8 || value.length > 512 || !value.startsWith('https://') || /[\s#]/u.test(value)) {
      return null;
    }
    return { channel: 'supplier_portal', value, ambiguousSubject: false };
  }
  if (opts?.hint === 'form_url') {
    if (trimmed.includes('?') || trimmed.includes('#') || parsed.search || parsed.hash) return null;
    const value = parsed.protocol === 'http:' ? trimmed.replace(/^http:\/\//iu, 'https://') : trimmed;
    if (value.length < 8 || value.length > 512 || !value.startsWith('https://') || /[\s?#]/u.test(value)) {
      return null;
    }
    return { channel: 'form_url', value, ambiguousSubject: false };
  }

  // 仅当剥离后仍含至少一个子域点号时才剥离 www./m./mobile.，避免把 m.me 误剥成 me
  const host = rawHostLower.replace(/^(?:www|m|mobile)\.(?=[^.]+\.)/u, '');
  const cleanPath = parsed.pathname
    .replace(/\/(?:%20)+/giu, '/')
    .replace(/\/+/gu, '/')
    .replace(/\/$/u, '');

  // 1) WhatsApp
  if (host === 'wa.me' || host === 'whatsapp.com' || host.endsWith('.whatsapp.com')) {
    const wa = extractWhatsappFromUrl(trimmed, opts?.countryHint);
    return wa ? { channel: 'whatsapp', value: wa, ambiguousSubject: false } : null;
  }

  // 2) LinkedIn（仅公司页 /company、/showcase、/school）
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
    const match = LINKEDIN_COMPANY_PATH_RE.exec(cleanPath);
    if (!match) return null;
    const value = `https://www.linkedin.com/${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}`;
    return value.length <= 512 && !/[\s#]/u.test(value)
      ? { channel: 'linkedin', value, ambiguousSubject: false }
      : null;
  }

  // 3) XING（仅企业页 /pages、/companies）
  if (host === 'xing.com' || host.endsWith('.xing.com')) {
    const match = XING_COMPANY_PATH_RE.exec(cleanPath);
    if (!match) return null;
    const value = `https://www.xing.com/${match[1]!.toLowerCase()}/${match[2]!.toLowerCase()}`;
    return value.length <= 512 && !/[\s#]/u.test(value)
      ? { channel: 'xing', value, ambiguousSubject: false }
      : null;
  }

  // 4) X / Twitter
  if (host === 'x.com' || host === 'twitter.com') {
    if (!cleanPath || cleanPath === '/' || X_DISALLOWED_RE.test(cleanPath)) return null;
    const segments = cleanPath.slice(1).split('/').filter(Boolean);
    if (segments.length === 0 || (segments.length > 1 && segments[1]?.toLowerCase() === 'status')) {
      return null;
    }
    const handle = segments[0]!.replace(/^@/u, '').toLowerCase();
    if (!/^[a-z0-9_]{1,30}$/u.test(handle)) return null;
    return { channel: 'x', value: `https://x.com/${handle}`, ambiguousSubject: true };
  }

  // 5) Facebook（主页路径小写归一；按澄清（二）第 2 条允许数字 ID 型 profile.php?id= 与新版企业主页 /people/<slug>）
  if (
    host === 'facebook.com' ||
    (host.endsWith('.facebook.com') &&
      !/^(?:l|lm|developers|help|static|graph|connect|pixel|lookaside|scontent)\./u.test(host)) ||
    host === 'fb.com' ||
    host === 'fb.me' ||
    host === 'm.me'
  ) {
    if (!cleanPath || cleanPath === '/' || FACEBOOK_DISALLOWED_COMPANY_RE.test(cleanPath)) {
      return null;
    }
    if (/^\/profile\.php$/iu.test(cleanPath)) {
      const fbId = parsed.searchParams.get('id')?.trim();
      if (!fbId || !/^[0-9]{5,24}$/u.test(fbId)) return null;
      return {
        channel: 'facebook',
        value: `https://www.facebook.com/profile.php?id=${fbId}`,
        ambiguousSubject: true,
      };
    }
    if (/^\/people(?:\/|$)/iu.test(cleanPath)) {
      const segs = cleanPath.slice(1).split('/').filter(Boolean);
      if (segs.length < 2) return null;
      const value = `https://www.facebook.com${cleanPath.toLowerCase()}`;
      return value.length <= 512 && !/[\s#]/u.test(value)
        ? { channel: 'facebook', value, ambiguousSubject: true }
        : null;
    }
    const value = `https://www.facebook.com${cleanPath.toLowerCase()}`;
    return value.length <= 512 && !/[\s#]/u.test(value)
      ? { channel: 'facebook', value, ambiguousSubject: false }
      : null;
  }

  // 6) Instagram（兼容 instagr.am 与常见前导 @ 写法）
  if (host === 'instagram.com' || host === 'instagr.am') {
    if (!cleanPath || cleanPath === '/' || INSTAGRAM_DISALLOWED_RE.test(cleanPath)) return null;
    const rawSeg = cleanPath.slice(1).split('/')[0];
    const handle = rawSeg ? stripLeadingAtPrefix(rawSeg).toLowerCase() : '';
    if (!handle || !/^[a-z0-9._]{1,64}$/u.test(handle)) return null;
    return { channel: 'instagram', value: `https://www.instagram.com/${handle}`, ambiguousSubject: true };
  }

  // 7) YouTube（保留 /channel/UC... 原大小写；把 /videos /featured /about /playlists 等频道子路径归一到频道根）
  if (host === 'youtube.com' || host === 'youtu.be') {
    if (host === 'youtu.be') return null;
    if (!cleanPath || cleanPath === '/' || YOUTUBE_DISALLOWED_RE.test(cleanPath)) return null;
    const segs = cleanPath.slice(1).split('/').filter(Boolean);
    if (segs.length === 0) return null;
    const firstLower = segs[0]!.toLowerCase();
    let canonicalPath = cleanPath;
    if (firstLower === 'channel' || firstLower === 'c' || firstLower === 'user') {
      if (!segs[1]) return null;
      canonicalPath = `/${firstLower}/${segs[1]}`;
    } else if (segs[0]!.startsWith('@') || firstLower.startsWith('%40')) {
      const handle = stripLeadingAtPrefix(segs[0]!);
      if (!handle) return null;
      canonicalPath = `/@${handle}`;
    } else if (segs.length >= 2 && YOUTUBE_CHANNEL_SUBTAB_RE.test(segs[1]!)) {
      canonicalPath = `/${segs[0]}`;
    }
    const value = `https://www.youtube.com${canonicalPath}`;
    return value.length <= 512 && !/[\s#]/u.test(value)
      ? { channel: 'youtube', value, ambiguousSubject: false }
      : null;
  }

  // 8) TikTok（兼容 %40 编码）
  if (host === 'tiktok.com') {
    if (!cleanPath || cleanPath === '/' || TIKTOK_DISALLOWED_RE.test(cleanPath)) return null;
    const rawSeg = cleanPath.slice(1).split('/')[0]?.replace(/^%40/iu, '@');
    if (!rawSeg || !rawSeg.startsWith('@') || rawSeg.length < 3) return null;
    const value = `https://www.tiktok.com/${rawSeg.toLowerCase()}`;
    return value.length <= 512 && !/[\s#]/u.test(value)
      ? { channel: 'tiktok', value, ambiguousSubject: true }
      : null;
  }

  // 9) VK（拦截 /id<digits>、/wall* 与分享链接；M2 纳入模糊主体集合）
  if (host === 'vk.com') {
    if (!cleanPath || cleanPath === '/' || VK_DISALLOWED_COMPANY_RE.test(cleanPath)) return null;
    const slug = cleanPath.slice(1).split('/')[0]?.toLowerCase();
    if (!slug || /^id[0-9]+$/u.test(slug) || /^wall(?:[-0-9_]|$)/u.test(slug)) return null;
    const value = `https://vk.com/${slug}`;
    return value.length <= 512 && !/[\s#]/u.test(value)
      ? { channel: 'vk', value, ambiguousSubject: true }
      : null;
  }

  // 10) Telegram（M2 纳入模糊主体集合；排除 /c/ 私有群消息与分享/邀请链接；兼容 telegram.dog 与前导 @）
  if (host === 't.me' || host === 'telegram.me' || host === 'telegram.dog') {
    if (!cleanPath || cleanPath === '/' || TELEGRAM_DISALLOWED_RE.test(cleanPath)) return null;
    const segments = cleanPath.slice(1).split('/').filter(Boolean);
    const rawHandle = (segments[0]?.toLowerCase() === 's' ? segments[1] : segments[0]) ?? '';
    const handle = stripLeadingAtPrefix(rawHandle).toLowerCase();
    if (!handle || handle.startsWith('+') || !/^[a-z0-9_]{3,64}$/u.test(handle)) return null;
    return { channel: 'telegram', value: `https://t.me/${handle}`, ambiguousSubject: true };
  }

  // 11) LINE（统一归一：liff.line.me/?accountId= 与 page.line.me/<账号> 归一为 `line:@<账号>` 对齐 PR-1 CHECK；
  //     line.me/(R/)?ti/p/@... 与 lin.ee/... 保持原规范 URL；严格拒收 ~ 个人账号；把 %40 规整为 @）
  if (host === 'liff.line.me') {
    const rawAcc = parsed.searchParams.get('accountId')?.trim() ?? '';
    if (!rawAcc) return null;
    let decoded = rawAcc;
    try {
      decoded = decodeURIComponent(rawAcc);
    } catch {
      // keep raw
    }
    const cleanId = decoded.replace(/^@+/u, '').trim();
    if (!cleanId || /^~/u.test(cleanId) || !/^[A-Za-z0-9._-]{3,64}$/u.test(cleanId)) return null;
    return { channel: 'line', value: `line:@${cleanId}`, ambiguousSubject: false };
  }
  if (host === 'page.line.me') {
    const seg = cleanPath.slice(1).split('/')[0]?.replace(/^%40/iu, '@');
    if (!seg || /^~|%7e/iu.test(seg) || !/^@?[A-Za-z0-9._-]{3,64}$/u.test(seg)) return null;
    const cleanId = seg.replace(/^@+/u, '');
    if (/^(?:share|login|download|home|terms|privacy)$/iu.test(cleanId)) return null;
    return { channel: 'line', value: `line:@${cleanId}`, ambiguousSubject: false };
  }
  if (host === 'line.me' || host === 'lin.ee') {
    if (!cleanPath || cleanPath === '/' || LINE_DISALLOWED_RE.test(cleanPath)) return null;
    if (host === 'line.me') {
      if (/^\/(?:r\/)?ti\/p\/(?:~|%7e)/iu.test(cleanPath)) return null;
      if (!/^\/(?:r\/)?ti\/p\/(?:(?:@|%40)[^/?#]+|[A-Za-z0-9._-]{6,64})$/iu.test(cleanPath)) {
        return null;
      }
    }
    const normalizedPath = host === 'line.me' ? cleanPath.replace(/%40/giu, '@') : cleanPath;
    const value = `https://${host}${normalizedPath}`;
    return value.length <= 512 && !/[\s#]/u.test(value)
      ? { channel: 'line', value, ambiguousSubject: false }
      : null;
  }

  // 12) Zalo（DB CHECK 要求 https://zalo.me/%；保留 /g/<群ID> 与 /s/<slug> 路径，兼容 chat.zalo.me/?phone=... 并规整点号分隔号码与越南 84->0）
  if (host === 'chat.zalo.me') {
    const phoneParam = parsed.searchParams.get('phone')?.trim();
    if (!phoneParam) return null;
    const canonDigits = canonicalizeZaloNumericSegment(phoneParam);
    if (!canonDigits || canonDigits.length > 15) return null;
    return { channel: 'zalo', value: `https://zalo.me/${canonDigits}`, ambiguousSubject: false };
  }
  if (host === 'zalo.me' || host === 'oa.zalo.me') {
    if (!cleanPath || cleanPath === '/' || ZALO_DISALLOWED_RE.test(cleanPath)) return null;
    const segs = cleanPath.slice(1).split('/').filter(Boolean);
    if (segs.length === 0) return null;
    const firstSeg = segs[0]!.toLowerCase();
    let canonicalTail: string;
    if ((firstSeg === 'g' || firstSeg === 's') && segs[1]) {
      canonicalTail = `${firstSeg}/${segs[1]!.toLowerCase()}`;
    } else if (firstSeg === 'g' || firstSeg === 's') {
      return null;
    } else {
      const numericCanon = canonicalizeZaloNumericSegment(segs[0]!);
      if (numericCanon) {
        canonicalTail = numericCanon;
      } else {
        let decSeg = firstSeg;
        try {
          if (/%[0-9a-f]{2}/iu.test(decSeg)) decSeg = decodeURIComponent(decSeg);
        } catch {
          // keep raw
        }
        if (/\s|%20/iu.test(decSeg) || /%20/iu.test(firstSeg)) return null;
        canonicalTail = firstSeg;
      }
    }
    const value = `https://zalo.me/${canonicalTail}`;
    return value.length <= 512 && !/[\s#]/u.test(value)
      ? { channel: 'zalo', value, ambiguousSubject: false }
      : null;
  }

  // 13) Viber
  if (host === 'invite.viber.com' || host === 'chats.viber.com' || host === 'vb.me') {
    if (!cleanPath || cleanPath === '/') return null;
    const value = `https://${host}${cleanPath}`;
    return value.length <= 512 && !/[\s#]/u.test(value)
      ? { channel: 'viber', value, ambiguousSubject: false }
      : null;
  }

  // 14) KakaoTalk（M2：公司级放行 pf.kakao.com、open.kakao.com/o/ 与官方 plus.kakao.com/home/@handle，拒收 open.kakao.com/me/ 个人页）
  if (host === 'plus.kakao.com') {
    const plusMatch = /^\/home\/(?:@|%40)([A-Za-z0-9._-]{2,64})/iu.exec(cleanPath);
    if (plusMatch) {
      return { channel: 'kakao', value: `kakao:@${plusMatch[1]!}`, ambiguousSubject: false };
    }
    return null;
  }
  if (host === 'pf.kakao.com' || host === 'open.kakao.com') {
    if (!cleanPath || cleanPath === '/' || KAKAO_DISALLOWED_RE.test(cleanPath)) return null;
    if (host === 'open.kakao.com' && !/^\/o\/[^/?#]+/iu.test(cleanPath)) return null;
    const value = `https://${host}${cleanPath}`;
    return value.length <= 512 && !/[\s#]/u.test(value)
      ? { channel: 'kakao', value, ambiguousSubject: false }
      : null;
  }

  return null;
}

/**
 * 将单人卡片内出现的 URL 分类为个人联系点（符合 D1=B 范围约束）：
 *  - 始终收录：个人 `linkedin` (`/in/`、`/pub/`)、个人 `xing` (`/profile/`)、`whatsapp`、
 *    商务 IM（`telegram` / `line` / `zalo` / `viber` / `kakao`）；
 *  - 仅在 `allowOwnSiteEntertainment === true`（官网单人高管/团队卡内显式出现）时，
 *    允许收录 `x` / `instagram` / `facebook`（PR-3 展示为只读参考）；绝不把 `tiktok` / `youtube` / `vk` 挂到个人。
 */
export function classifyPersonalSocialOrImUrl(
  rawUrl: unknown,
  opts?: {
    allowOwnSiteEntertainment?: boolean;
    countryHint?: string | null;
  },
): ClassifiedPersonalSocialOrIm | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 2048) return null;

  if (/^whatsapp:\/\//iu.test(trimmed)) {
    const wa = extractWhatsappFromUrl(trimmed, opts?.countryHint);
    return wa ? { type: 'whatsapp', value: wa, isEntertainmentSocial: false } : null;
  }
  if (/^tg:\/\/resolve\?/iu.test(trimmed)) {
    const domMatch = /[?&]domain=([A-Za-z][A-Za-z0-9_]{3,63})(?:&|$)/iu.exec(trimmed);
    if (domMatch) {
      return {
        type: 'telegram',
        value: `https://t.me/${domMatch[1]!.toLowerCase()}`,
        isEntertainmentSocial: false,
      };
    }
    return null;
  }
  if (/^viber:\/\/(?:chat|add)\?/iu.test(trimmed)) {
    const numMatch = /[?&]number=([^&#]+)/iu.exec(trimmed);
    if (numMatch) {
      let decoded = numMatch[1]!;
      try {
        decoded = decodeURIComponent(decoded);
      } catch {
        // keep raw
      }
      const e164 = normalizeWhatsappDigits(decoded, opts?.countryHint);
      if (e164) return { type: 'viber', value: e164, isEntertainmentSocial: false };
    }
    return null;
  }

  const sanitizedUrl = trimmed.replace(/(\/)\s+(?=[^\s?#])/gu, '$1');
  const queryIdx = sanitizedUrl.indexOf('?');
  const pathPart = queryIdx >= 0 ? sanitizedUrl.slice(0, queryIdx) : sanitizedUrl;
  if (/\s/u.test(pathPart) && !PHONE_BASED_IM_URL_SPACE_TOLERANT_RE.test(pathPart)) return null;

  let parsed: URL;
  try {
    parsed = new URL(sanitizedUrl);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
  if (parsed.username || parsed.password) return null;

  const host = parsed.hostname.toLowerCase().replace(/^(?:www|m|mobile)\.(?=[^.]+\.)/u, '').replace(/\.$/u, '');
  const cleanPath = parsed.pathname.replace(/\/+/gu, '/').replace(/\/$/u, '');

  // LinkedIn personal
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) {
    const match = LINKEDIN_PERSONAL_PATH_RE.exec(cleanPath);
    if (!match) return null;
    const slug = match[2]!.replace(/\/+$/u, '');
    if (!slug || slug.length > 200) return null;
    return {
      type: 'linkedin',
      value: `https://www.linkedin.com/${match[1]!.toLowerCase()}/${slug.toLowerCase()}`,
      isEntertainmentSocial: false,
    };
  }

  // XING personal
  if (host === 'xing.com' || host.endsWith('.xing.com')) {
    const match = XING_PERSONAL_PATH_RE.exec(cleanPath);
    if (!match) return null;
    const slug = match[1]!.replace(/\/+$/u, '');
    if (!slug || slug.length > 200) return null;
    return {
      type: 'xing',
      value: `https://www.xing.com/profile/${slug}`,
      isEntertainmentSocial: false,
    };
  }

  // WhatsApp
  if (host === 'wa.me' || host === 'whatsapp.com' || host.endsWith('.whatsapp.com')) {
    const wa = extractWhatsappFromUrl(trimmed, opts?.countryHint);
    return wa ? { type: 'whatsapp', value: wa, isEntertainmentSocial: false } : null;
  }

  // Telegram（个人档案除用户名外亦允许纯数字电话直链 t.me/+<8-15位数字>，兼容 %20/空格/%2B，仍拒收带字母的私有群邀请链接）
  if (host === 't.me' || host === 'telegram.me') {
    if (!cleanPath || cleanPath === '/' || TELEGRAM_DISALLOWED_RE.test(cleanPath)) return null;
    const segments = cleanPath.slice(1).split('/').filter(Boolean);
    const rawSeg = segments[0]?.toLowerCase() === 's' ? segments[1] : segments[0];
    if (!rawSeg) return null;
    let decodedSeg = rawSeg;
    try {
      if (/%[0-9a-f]{2}/iu.test(decodedSeg)) decodedSeg = decodeURIComponent(decodedSeg);
    } catch {
      // keep raw
    }
    const decodedTrimmed = decodedSeg.normalize('NFKC').trim();
    if (/^\+[0-9][0-9.\-\s()]{6,26}[0-9]$/u.test(decodedTrimmed)) {
      const normalizedTelPhone = normalizePhoneBaseForParsing(decodedTrimmed).replace(/[^\d+]/gu, '');
      if (/^\+[1-9][0-9]{7,14}$/u.test(normalizedTelPhone)) {
        return { type: 'telegram', value: `https://t.me/${normalizedTelPhone}`, isEntertainmentSocial: false };
      }
      return null;
    }
    const handle = decodedTrimmed.toLowerCase();
    if (!handle || handle.startsWith('+') || !/^[a-z0-9_]{3,64}$/u.test(handle)) return null;
    return { type: 'telegram', value: `https://t.me/${handle}`, isEntertainmentSocial: false };
  }

  // LINE
  if (host === 'line.me' || host === 'lin.ee') {
    if (!cleanPath || cleanPath === '/' || LINE_DISALLOWED_RE.test(cleanPath)) return null;
    if (host === 'line.me' && !/^\/(?:r\/)?ti\/p\/[^/?#]+/iu.test(cleanPath)) return null;
    const value = `https://${host}${cleanPath}`;
    return value.length <= 512 && !/[\s#]/u.test(value)
      ? { type: 'line', value, isEntertainmentSocial: false }
      : null;
  }

  // Zalo
  if (host === 'chat.zalo.me') {
    const phoneParam = parsed.searchParams.get('phone')?.trim();
    if (!phoneParam) return null;
    const canonDigits = canonicalizeZaloNumericSegment(phoneParam);
    if (!canonDigits || canonDigits.length > 15) return null;
    return { type: 'zalo', value: `https://zalo.me/${canonDigits}`, isEntertainmentSocial: false };
  }
  if (host === 'zalo.me' || host === 'oa.zalo.me') {
    if (!cleanPath || cleanPath === '/' || ZALO_DISALLOWED_RE.test(cleanPath)) return null;
    const id = cleanPath.slice(1).split('/')[0];
    if (!id) return null;
    const numericId = canonicalizeZaloNumericSegment(id);
    if (numericId) {
      return { type: 'zalo', value: `https://zalo.me/${numericId}`, isEntertainmentSocial: false };
    }
    let decId = id;
    try {
      if (/%[0-9a-f]{2}/iu.test(decId)) decId = decodeURIComponent(decId);
    } catch {
      // keep raw
    }
    if (/\s|%20/iu.test(decId) || /%20/iu.test(id)) return null;
    return { type: 'zalo', value: `https://zalo.me/${id.toLowerCase()}`, isEntertainmentSocial: false };
  }

  // Viber
  if (host === 'invite.viber.com' || host === 'chats.viber.com') {
    if (!cleanPath || cleanPath === '/') return null;
    const value = `https://${host}${cleanPath}`;
    return value.length <= 512 && !/[\s#]/u.test(value)
      ? { type: 'viber', value, isEntertainmentSocial: false }
      : null;
  }

  // KakaoTalk（个人名片允许 pf.kakao.com、open.kakao.com/o/ 与 open.kakao.com/me/）
  if (host === 'pf.kakao.com' || host === 'open.kakao.com') {
    if (!cleanPath || cleanPath === '/' || KAKAO_DISALLOWED_RE.test(cleanPath)) return null;
    if (host === 'open.kakao.com' && !/^\/(?:o|me)\/[^/?#]+/iu.test(cleanPath)) return null;
    const value = `https://${host}${cleanPath}`;
    return value.length <= 512 && !/[\s#]/u.test(value)
      ? { type: 'kakao', value, isEntertainmentSocial: false }
      : null;
  }

  // D1=B: 仅官网高管/团队单人卡片显式附带的 x / instagram / facebook
  if (!opts?.allowOwnSiteEntertainment) return null;

  if (host === 'x.com' || host === 'twitter.com') {
    if (!cleanPath || cleanPath === '/' || X_DISALLOWED_RE.test(cleanPath)) return null;
    const segments = cleanPath.slice(1).split('/').filter(Boolean);
    if (segments.length === 0 || (segments.length > 1 && segments[1]?.toLowerCase() === 'status')) {
      return null;
    }
    const handle = segments[0]!.replace(/^@/u, '').toLowerCase();
    if (!/^[a-z0-9_]{1,30}$/u.test(handle)) return null;
    return { type: 'x', value: `https://x.com/${handle}`, isEntertainmentSocial: true };
  }

  if (host === 'instagram.com') {
    if (!cleanPath || cleanPath === '/' || INSTAGRAM_DISALLOWED_RE.test(cleanPath)) return null;
    const handle = cleanPath.slice(1).split('/')[0]?.toLowerCase();
    if (!handle || !/^[a-z0-9._]{1,64}$/u.test(handle)) return null;
    return {
      type: 'instagram',
      value: `https://www.instagram.com/${handle}`,
      isEntertainmentSocial: true,
    };
  }

  if (host === 'facebook.com' || host === 'fb.com') {
    if (!cleanPath || cleanPath === '/' || FACEBOOK_DISALLOWED_PERSONAL_RE.test(cleanPath)) return null;
    if (/^\/profile\.php$/iu.test(cleanPath)) {
      const fbId = parsed.searchParams.get('id')?.trim();
      if (!fbId || !/^[0-9]{5,24}$/u.test(fbId)) return null;
      return {
        type: 'facebook',
        value: `https://www.facebook.com/profile.php?id=${fbId}`,
        isEntertainmentSocial: true,
      };
    }
    const value = `https://www.facebook.com${cleanPath.toLowerCase()}`;
    return value.length <= 512 && !/[\s#]/u.test(value)
      ? { type: 'facebook', value, isEntertainmentSocial: true }
      : null;
  }

  return null;
}

/** 从显式文本标签提取区域 IM 句柄（WeChat / Telegram / LINE / Zalo / Viber / KakaoTalk）。 */
export function extractTextImHandles(
  text: string,
  opts?: { countryHint?: string | null },
): Array<{
  readonly channel: 'wechat' | 'telegram' | 'line' | 'zalo' | 'viber' | 'kakao';
  readonly value: string;
}> {
  if (!text) return [];
  const out: Array<{
    readonly channel: 'wechat' | 'telegram' | 'line' | 'zalo' | 'viber' | 'kakao';
    readonly value: string;
  }> = [];
  const seen = new Set<string>();
  const push = (
    channel: 'wechat' | 'telegram' | 'line' | 'zalo' | 'viber' | 'kakao',
    value: string,
  ) => {
    const key = `${channel}:${value.toLowerCase()}`;
    if (seen.has(key)) return;
    seen.add(key);
    out.push({ channel, value });
  };

  // 拒绝把多词展示名首词误截成句柄（如 `Kakaotalk Channel: Her Spa Nha Trang`、`WeChat ID: Her Spa Nha Trang`）：
  // 当非号码句柄后面紧跟空格 + 普通英文/拉丁词（且不是另一渠道标签、连接词或标点边界）时，视为多词名称而非单 token ID。
  const NEXT_CHANNEL_OR_DELIM_WORD_RE =
    /^(?:tel\.?|phone|fax|email|e-?mail|mail|whats\s*app|wa|wechat|weixin|telegram|tg|line|zalo|viber|kakao(?:talk)?|facebook|fb|instagram|ig|youtube|tiktok|twitter|linkedin|website|web|address|hours|hotline|mobile|cell|office|contact|or|and|und|et|y|e|o|oder|id|oa)\b/iu;
  const isTruncatedMultiWordDisplayName = (matchEnd: number, rawToken: string): boolean => {
    if (/^\+?[0-9\s().-]+$/u.test(rawToken)) return false;
    const after = text.slice(matchEnd);
    const nextWord = /^[ \t]+([A-Za-z\u00C0-\u024F\u1E00-\u1EFF]{2,})/u.exec(after);
    if (!nextWord) return false;
    return !NEXT_CHANNEL_OR_DELIM_WORD_RE.test(nextWord[1]!);
  };
  const compactPhoneStyleId = (rawVal: string): string => {
    const digits = rawVal.replace(/\D/gu, '');
    if (digits.length < 7 || digits.length > 15) return '';
    return rawVal.trim().startsWith('+') ? `+${digits}` : digits;
  };

  let m: RegExpExecArray | null;
  TEXT_WECHAT_RE.lastIndex = 0;
  while ((m = TEXT_WECHAT_RE.exec(text)) !== null) {
    const rawId = m[1]!.trim();
    const matchEnd = m.index + m[0].length;
    if (/^\+?[0-9]/u.test(rawId)) {
      const compacted = compactPhoneStyleId(rawId);
      if (compacted) push('wechat', `wechat:${compacted}`);
    } else if (
      !isTruncatedMultiWordDisplayName(matchEnd, rawId) &&
      !/^(?:official|account|service|support|group|qr|code|scan|channel)$/iu.test(rawId)
    ) {
      push('wechat', `wechat:${rawId}`);
    }
  }

  TEXT_TELEGRAM_RE.lastIndex = 0;
  while ((m = TEXT_TELEGRAM_RE.exec(text)) !== null) {
    const handle = m[1]!.trim().toLowerCase();
    const matchEnd = m.index + m[0].length;
    if (
      !isTruncatedMultiWordDisplayName(matchEnd, handle) &&
      !/^(?:official|channel|group|support|chat|link|share)$/u.test(handle)
    ) {
      push('telegram', `https://t.me/${handle}`);
    }
  }

  TEXT_LINE_RE.lastIndex = 0;
  while ((m = TEXT_LINE_RE.exec(text)) !== null) {
    const rawId = (m[1] ?? m[2] ?? '').trim();
    const matchEnd = m.index + m[0].length;
    if (!rawId) continue;
    if (/^\+?[0-9]/u.test(rawId)) {
      const compacted = compactPhoneStyleId(rawId);
      if (compacted) push('line', `line:${compacted}`);
    } else if (
      !isTruncatedMultiWordDisplayName(matchEnd, rawId) &&
      !/^(?:official|account|support|chat|link|id|number|phone|direct|channel)$/iu.test(rawId.replace(/^@/u, ''))
    ) {
      push('line', `line:${rawId}`);
    }
  }

  TEXT_LINE_MULTI_PHONE_RE.lastIndex = 0;
  while ((m = TEXT_LINE_MULTI_PHONE_RE.exec(text)) !== null) {
    const parts = m[1]!.split(/\s*\/\s*/u).map((p) => p.trim()).filter(Boolean);
    for (const rawNum of parts) {
      const e164 = normalizeWhatsappDigits(rawNum, opts?.countryHint);
      if (e164) push('line', `line:${e164}`);
    }
  }

  TEXT_ZALO_RE.lastIndex = 0;
  while ((m = TEXT_ZALO_RE.exec(text)) !== null) {
    const rawVal = m[1]!.trim();
    const matchEnd = m.index + m[0].length;
    if (/^\+?[0-9]/u.test(rawVal)) {
      const canonDigits = canonicalizeZaloNumericSegment(rawVal);
      if (canonDigits && canonDigits.length <= 15) {
        push('zalo', `https://zalo.me/${canonDigits}`);
      } else {
        const e164 = normalizeWhatsappDigits(rawVal, opts?.countryHint ?? 'VN');
        if (e164) {
          const tail = canonicalizeZaloNumericSegment(e164.slice(1)) ?? e164.slice(1);
          push('zalo', `https://zalo.me/${tail}`);
        }
      }
    } else if (
      !isTruncatedMultiWordDisplayName(matchEnd, rawVal) &&
      !/^(?:official|chat|support|contact|channel)$/iu.test(rawVal)
    ) {
      push('zalo', `https://zalo.me/${rawVal.toLowerCase()}`);
    }
  }

  TEXT_VIBER_RE.lastIndex = 0;
  while ((m = TEXT_VIBER_RE.exec(text)) !== null) {
    const e164 = normalizeWhatsappDigits(m[1]!, opts?.countryHint);
    if (e164) push('viber', e164);
  }

  TEXT_KAKAO_RE.lastIndex = 0;
  while ((m = TEXT_KAKAO_RE.exec(text)) !== null) {
    const rawId = m[1]!.trim();
    const matchEnd = m.index + m[0].length;
    if (/^\+?[0-9]/u.test(rawId)) {
      const compacted = compactPhoneStyleId(rawId);
      if (compacted) push('kakao', `kakao:${compacted}`);
    } else if (
      !isTruncatedMultiWordDisplayName(matchEnd, rawId) &&
      !/^(?:official|channel|talk|chat|id|support)$/iu.test(rawId.replace(/^@/u, ''))
    ) {
      push('kakao', `kakao:${rawId}`);
    }
  }

  return out;
}

// ---------------------------------------------------------------------------
// 3. 自然人姓名与职务校验（0% 错挂人护栏）
// ---------------------------------------------------------------------------

function normalizeCandidateEmail(raw: string): string | undefined {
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
  if (BAD_EMAIL_RE.test(text)) return undefined;
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,24}$/u.test(text)) {
    return undefined;
  }
  const canonical = canonicalizeSuppressionValue('email', text);
  if (!canonical) return undefined;
  return canonical;
}

function isRoleOrFunctionalEmail(email: string): {
  isRole: boolean;
  emailType: Exclude<ContactEmailType, 'personal'>;
  skipCompanyChannel?: boolean;
} {
  const classified = classifyContactEmail(email).emailType;
  if (classified !== 'personal' && classified !== 'other') {
    return { isRole: true, emailType: classified };
  }
  if (isRecruitmentMailbox(email)) {
    return { isRole: true, emailType: 'role', skipCompanyChannel: true };
  }
  if (isBusinessRoleMailbox(email)) {
    return { isRole: true, emailType: 'role' };
  }
  return { isRole: false, emailType: 'other' };
}

function isCapitalizedCyrillicPersonShape(text: string): boolean {
  const words = text.split(/\s+/u).filter(Boolean);
  if (words.length < 2 || words.length > 4) return false;
  return words.every((w) => /^[\u0400-\u04FF][\u0400-\u04FF'-]{1,28}$/u.test(w) && /^\p{Lu}\p{Ll}/u.test(w));
}

function validateCardPersonName(
  raw: string,
  companyNorm: string | null,
  opts?: {
    structuredSource?: 'json_ld_org_person' | 'hcard_fn' | 'personal_email_match' | null;
    companyDomain?: string | null;
  },
): string | undefined {
  const collapsed = decodeHtmlEntities(raw)
    .normalize('NFKC')
    .replace(/\s+/gu, ' ')
    .replace(/^[-–—•·:\s]+|[-–—•·:\s]+$/gu, '')
    .trim();
  if (!collapsed || collapsed.length < 4 || collapsed.length > 80) return undefined;
  if (/[@/\\|<>0-9?!&+=*#%$€£()[\],]/u.test(collapsed)) return undefined;
  if (collapsed.includes(':')) return undefined;
  if (NON_PERSON_NAME_PHRASE_RE.test(collapsed) || NON_PERSON_SINGLE_TOKEN_RE.test(collapsed)) {
    return undefined;
  }
  if (CORPORATE_LEGAL_SUFFIX_RE.test(collapsed)) return undefined;
  if (
    /\b(?:reports?\s+to|reporting\s+to|managed\s+by|assistant\s+to|deputy\s+(?:of|to)|vertreten\s+durch)\b/iu.test(
      collapsed,
    )
  ) {
    return undefined;
  }
  const strippedPrefix = collapsed.replace(EXTRA_PERSON_TITLE_PREFIX_RE, '').trim();
  if (!strippedPrefix || strippedPrefix.length < 4) return undefined;
  if (hasDisallowedLowercaseOrAllCapsShape(strippedPrefix)) return undefined;
  if (
    (hasPersonRoleTitle(strippedPrefix) ||
      EXTENDED_PERSON_ROLE_RE.test(strippedPrefix) ||
      hasRoleEvidence(strippedPrefix, '', { name: '' })) &&
    !/\b(?:dr\.?|prof\.?|dipl\.?-?ing\.?|mr\.?|mrs\.?|ms\.?|herr|frau)\b/iu.test(strippedPrefix)
  ) {
    return undefined;
  }

  // 西里尔字母自然人名路径（2–4 词首字母大写，经转写核验 Wikidata CC0 白名单）
  if (/[\u0400-\u04FF]/u.test(strippedPrefix)) {
    if (!isCapitalizedCyrillicPersonShape(strippedPrefix)) return undefined;
    if (
      !hasWhitelistPersonNameEvidence(strippedPrefix, {
        structuredSource: opts?.structuredSource,
        companyDomain: opts?.companyDomain,
      })
    ) {
      return undefined;
    }
    if (companyNorm) {
      const candidateNorm = normalizeCompanyName(strippedPrefix);
      if (candidateNorm && candidateNorm === companyNorm) return undefined;
    }
    return strippedPrefix;
  }

  const cleaned = cleanPersonName(strippedPrefix);
  if (!cleaned || cleaned.length < 4 || cleaned.length > 72) return undefined;
  if (hasDisallowedLowercaseOrAllCapsShape(cleaned)) return undefined;
  if (NON_PERSON_NAME_PHRASE_RE.test(cleaned)) return undefined;
  if (CORPORATE_LEGAL_SUFFIX_RE.test(cleaned)) return undefined;
  if (looksLikeOrganizationName(cleaned)) return undefined;
  if (isPlaceholderContact({ fullName: cleaned }) || isJunkContactCandidate({ fullName: cleaned })) {
    return undefined;
  }
  if (personNameParts(cleaned) === null) return undefined;

  const words = cleaned.split(/\s+/u).filter(Boolean);
  if (words.length < 2 || words.length > 5) return undefined;

  // 准确优先白名单强证据：必须命中 Wikidata CC0 常用名表（或 JSON-LD Organization / hCard 结构化源），
  // 并通过地名/城市/国家/GLEIF ELF/ROR 机构/CTA/部门岗位否定表。
  if (
    !hasWhitelistPersonNameEvidence(cleaned, {
      structuredSource: opts?.structuredSource,
      companyDomain: opts?.companyDomain,
    })
  ) {
    return undefined;
  }

  if (companyNorm) {
    const candidateNorm = normalizeCompanyName(cleaned);
    if (candidateNorm && candidateNorm === companyNorm) return undefined;
  }
  return cleaned;
}

function validateCardTitle(
  raw: string | undefined,
  fullName: string,
  companyName: string | null | undefined,
): string | undefined {
  if (!raw) return undefined;
  const collapsed = decodeHtmlEntities(raw).normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!collapsed || collapsed.length < 2 || collapsed.length > 96) return undefined;
  if (/[@]|https?:\/\/|\+?\d[\d\s()-]{5,}/iu.test(collapsed)) return undefined;
  const cleaned = cleanDiscoveredContactTitle(collapsed, fullName)?.trim();
  if (!cleaned || cleaned.length < 2 || cleaned.length > 90) return undefined;
  if (cleaned.toLowerCase() === fullName.toLowerCase()) return undefined;
  if (companyName && cleaned.toLowerCase() === companyName.trim().toLowerCase()) return undefined;
  if (isPlaceholderContact({ fullName, title: cleaned })) return undefined;
  if (
    !hasRoleEvidence(cleaned, fullName, { name: companyName ?? '' }) &&
    !hasPersonRoleTitle(cleaned) &&
    !EXTENDED_PERSON_ROLE_RE.test(cleaned)
  ) {
    return undefined;
  }
  return cleaned;
}

function nameDedupeKey(name: string): string {
  return name
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

const LEADING_OWNER_HONORIFIC_TOKENS = new Set([
  'mr', 'mrs', 'ms', 'miss', 'mx', 'dr', 'dra', 'prof', 'profa', 'herr', 'herrn', 'frau',
  'hr', 'fr', 'dhr', 'mevr', 'mme', 'mlle', 'monsieur', 'madame', 'sr', 'sra', 'srta',
  'don', 'dona', 'lic', 'ing', 'arq', 'dott', 'dottssa', 'sig', 'sigra', 'avv', 'pan', 'pani',
  'mgr', 'inz', 'khun', 'shri', 'smt', 'sayin', 'sn', 'bapak', 'bpk', 'ibu', 'encik', 'puan', 'cik',
  'anh', 'chi', 'ong', 'ba', 'co', 'chu', 'thay',
]);

/**
 * 同页自然人身份去重键（用于共用号按真实人计数，避免同一人在多模板/多区块重复渲染被误计为多人）：
 * 统一去除音标并折叠常见非分解拉丁字母，仅在剥离前导称谓后仍保留 >=2 个姓名段时剥称谓
 * （"Mr. Alan Example" 与 "Alan Example" 归一；"Mr. Smith" 与 "Ms. Smith" 保持分立）。
 */
function canonicalPersonOwnerKey(rawName: string): string {
  const base = rawName
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .replace(/[đĐ]/gu, 'd')
    .replace(/[łŁ]/gu, 'l')
    .replace(/[øØ]/gu, 'o')
    .replace(/ß/gu, 'ss')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
  if (!base) return '';
  const tokens = base.split(/\s+/u).filter(Boolean);
  let idx = 0;
  while (idx < tokens.length - 2 && LEADING_OWNER_HONORIFIC_TOKENS.has(tokens[idx]!)) {
    idx += 1;
  }
  return tokens.slice(idx).join(' ');
}

// ---------------------------------------------------------------------------
// 4. DOM 辅助函数（文档级页脚/地址判定、人员上下文、传真/WhatsApp 图标、JSON-LD 角色图）
// ---------------------------------------------------------------------------

/** 卡片内部页脚类名（绝不当成全站文档级页脚）。 */
const CARD_INTERNAL_FOOTER_CLASS_RE =
  /(?:^|[\s_-])(?:card|member|person|staff|team|author|post|entry|article|modal|panel|box|profile|bio)[-_]?footer(?:$|[\s_-])/iu;

/** 祖先命中此类名时，其内部 `<footer>` / `<address>` 属人员或卡片级，绝不视作公司全站页脚。 */
const PERSON_OR_CARD_ANCESTOR_CLASS_RE =
  /(?:^|[\s_-])(?:team(?:[-_]?member|[-_]?card|[-_]?item|[-_]?grid)?|staff(?:[-_]?member|[-_]?card)?|member(?:[-_]?card|[-_]?item)?|person(?:[-_]?card)?|contact[-_]?person|ansprechpartner|employee|leader(?:ship)?|executive|director|vcard|h-card|bio[-_]?card|profile[-_]?card|sales[-_]?rep|account[-_]?manager|author|exhibitor[-_]?contact)(?:$|[\s_-])/iu;

const FOREIGN_PROFILE_CONTAINER_RE = /(?:^|[\s_-])(?:partners?|suppliers?|sponsors?|vendors?|clients?|brands|brand[-_ ]?logos?|share|sharing|author|staff|team|person|credits?)(?:$|[\s_:-])/iu;
const LOCAL_FOOTER_CONTAINERS = new Set([
  'article', 'section', 'aside', 'nav', 'blockquote', 'figure', 'li', 'tr', 'td', 'dd', 'dl',
]);

const otherGroup = /^(?:our\s+)?(?:partners?|suppliers?|sponsors?|vendors?|clients?|brands?|credits?)\s*[:：]?$/iu;
function hasThirdPartyLabel(el: Element): boolean {
  if (otherGroup.test(el.getAttribute('aria-label')?.trim() ?? '')) return true;
  const heading = el.previousElementSibling;
  return !!heading && isHeadingTagName(heading.localName) &&
    otherGroup.test(getNormTextBounded(heading, 100) ?? '');
}

function isLocalFooter(el: Element, cls: string, id: string): boolean {
  return CARD_INTERNAL_FOOTER_CLASS_RE.test(cls) || FOREIGN_PROFILE_CONTAINER_RE.test(cls + ' ' + id) ||
    hasThirdPartyLabel(el);
}

// A section footer describes that section. Apply the same scope to both
// the indexed extractor and the standalone footer capture.
function blocksDocumentFooter(el: Element, cls: string, id: string, itemTypeLower: string): boolean {
  if (LOCAL_FOOTER_CONTAINERS.has(el.localName) || itemTypeLower.endsWith('/person') ||
      PERSON_OR_CARD_ANCESTOR_CLASS_RE.test(cls) || PERSON_OR_CARD_ANCESTOR_CLASS_RE.test(id) ||
      hasThirdPartyLabel(el)) return true;
  if (!cls && !id) return false;
  const labels = (cls + ' ' + id).replace(/([a-z])([A-Z])/gu, '$1 $2');
  if (!FOREIGN_PROFILE_CONTAINER_RE.test(labels)) return false;
  // A layout can wrap the main landmark at arbitrary depth. Resolve the
  // document's main ancestry once, even if it contains many nested wrappers.
  const cache = getStandaloneDocCache(el);
  if (!cache) return true;
  if (!cache.mainAncestors) {
    cache.mainAncestors = new Set<Element>();
    const main = el.ownerDocument.querySelector('main:not([hidden]), [role="main" i]:not([hidden])');
    if (main && !main.closest('[hidden], [aria-hidden="true" i], template')) {
      for (let parent = main.parentElement; parent; parent = parent.parentElement) {
        cache.mainAncestors.add(parent);
      }
    }
  }
  return !cache.mainAncestors.has(el);
}

/** 扩展人员职务/联系人称谓词表（供阶段二与人员卡「姓名+职位或角色」通用多语种判定，避免漏拦个人行与个人社媒卡）。 */
const EXTENDED_PERSON_ROLE_RE =
  /(?<![\p{L}\p{N}_])(?:asesor(?:a)?|consultor(?:a)?|consultant|ejecutiv[oa](?:\s+de\s+[\p{L}]+)?|representante|vendedor(?:a)?|comercial\s+de\s+cuenta|encargad[oa]|jefe(?:\s+de)?|contador(?:\s+p[úu]blico)?|coordinador(?:a)?|coordinat(?:eur|rice)|direct(?:eur|rice)|diretor(?:a)?|secr[ée]taire|cadre\s+de\s+sant[ée]|psychomotricien(?:ne)?|ergoth[ée]rapeute|kin[ée]sith[ée]rapeute|psychologue|di[ée]t[ée]ticien(?:ne)?|infirmier(?:e)?|m[ée]decin|animateur|animatrice|supervisor(?:a)?|especialista|asistente|assistenz|teamleitung|ansprechpartnerin|sachbearbeiter(?:in)?|kaufmann|kauffrau|projektleiter(?:in)?|vertreter(?:in)?|mentor(?:a)?|coach|palestrante|professor(?:a)?|estrategista|engenheir[oa]|arquitet[oa]|advogad[oa]|m[ée]dic[oa]|psic[óo]log[oa]|fundador(?:a)?|s[óo]ci[oa]|gestor(?:a)?|l[íi]der|analista|treinador(?:a)?|instrutor(?:a)?|gerente|coordenador(?:a)?|speaker|trainer|founder|co-?founder|partner|counsel|associate|architect|designer|developer|scientist|researcher|doctor|physician|dentist|orthodontist|therapist|pharmacist|broker|realtor|agent|auditor|account\s*rep|sales\s*(?:advisor|specialist)|purchasing\s*(?:agent|specialist)|export\s*(?:director|specialist)|import\s*manager|business\s*development|country\s*manager|area\s*manager|procurement\s*specialist|principal|vice\s*principal|assistant\s*principal|superintendent|registrar|librarian|counselor|counsellor|teacher|instructor|lecturer|receptionist|secretary|nurse|engineer|technician|analyst|attorney|lawyer|accountant|head\s+of\s+[\p{L}]+|chief\s+[\p{L}]+\s+officer|dyrektor|prezes|kierownik|specjalista|handlowiec|w[łl]a[śs]ciciel|sorumlu(?:su)?|m[üu]d[üu]r(?:[üu])?|yetkili(?:si)?|консультант|директор|менеджер|руководитель|специалист|начальник|основатель|управляющий|gi[áa]m\s*đ[ốo]c|ph[óo]\s*gi[áa]m\s*đ[ốo]c|tr[ươ]ng\s*ph[òo]ng|nh[âa]n\s*vi[êe]n|chuy[êe]n\s*vi[êe]n|t[ư]?\s*v[ấa]n\s*vi[êe]n|ph[ụu]\s*tr[áa]ch)(?![\p{L}\p{N}_])|(?:联系人|负责人|采购经理|采购总监|采购主管|采购专员|销售经理|销售总监|销售主管|销售代表|业务经理|业务代表|外贸经理|总经理|副总经理|董事长|営業部長|営業担当|購買担当|代表取締役|取締役|部長|課長|係長|担当者?|매니저|팀장|실장|부장|과장|대표이사|담당자?|ผู้จัดการ|ผู้อำนวยการ|เจ้าหน้าที่|พนักงานขาย|หัวหน้าฝ่าย)/iu;

/**
 * 多语种称谓 + 姓/单名/首字母/昵称（按语族归类整理，用于竞争槽位与防个人号/IM 泄漏）：
 * - 英语：Mr / Mrs / Ms / Miss / Mx
 * - 德/荷语：Herr / Hr. / Frau / Fr. / Dhr. / Mevr.
 * - 罗曼语（西/葡/法/意）：Sr / Sra / Srta / Don / Doña / Lic. / Ing. / Arq. / M. / Mme / Mlle / Sig. / Sig.ra / Dott. / Dott.ssa / Avv. / Profa.
 * - 学术称谓：Dr. / Dra. / Prof.
 * - 波兰/斯拉夫：Pan / Pani / Mgr / Inż.
 * - 土耳其语：Sayın / Sn.
 * - 越/泰/南亚/东南亚：Anh / Chị / Ông / Bà / Cô / Chú / Thầy / Khun / Shri / Smt. / Bapak / Bpk. / Ibu / Encik / Puan / Cik
 */
const HONORIFIC_SURNAME_RE =
  /(?:^|[\s|·•;,:：(（])(?:(?:(?:[Mm]rs?\.|MRS?\.|[Mm]s\.|MS\.)\s*|(?:[Hh]errn?|HERRN?|[Ff]rau|FRAU|[Hh]r\.|[Dd]hr\.|[Mm]evr\.|[Mm]rs?|MRS?|[Mm]s|MS|[Mm]iss|MISS|[Mm]x\.?|[Pp]rof(?:a)?\.?|PROF(?:A)?\.?|[Mm]me\.?|MME\.?|[Mm]lle\.?|MLLE\.?|M\.|[Mm]onsieur|[Mm]adame|[Ss]r(?:a|ta)?\.?|SR(?:A|TA)?\.?|[Dd]on|[Dd]o[ñn]a|[Ll]ic\.?|[Aa]rq\.?|[Ss]ig\.?(?:\s*ra)?|[Dd]ott\.?(?:ssa)?|[Aa]vv\.?|[Ii]ng\.?|[Pp]an|[Pp]ani|[Mm]gr\.?|[Ii]n[żz]\.?|[Kk]hun|[Ss]hri|[Ss]mt\.?|[Ss]ay[ıi]n|[Ss]n\.|[Bb]apak|[Bb]pk\.?|[Ii]bu|[Ee]ncik|[Pp]uan|[Cc]ik|Anh|Ch[ịi]|Ông|Bà|Cô|Chú|Th[ầa]y)\s+)(?:(\p{Lu}[\p{L}'’-]{0,28}\.?(?:\s+\p{Lu}[\p{L}'’-]{0,28}\.?)?)|([\u4E00-\u9FFF]{1,4}))|(?:[Dd]r(?:a)?\.?|DR(?:A)?\.?)\s+(\p{Lu}[\p{L}'’-]{1,28}(?:\s+\p{Lu}[\p{L}'’-]{1,28})?))/u;

/** 显式敬称+完整姓名在长句中直接前导号码（如德语页脚举报通道 "an Herrn Thomas Weber unter +49..."）。 */
export function hasExplicitHonorificNamedPersonNearEnd(rawText: string): boolean {
  if (!rawText) return false;
  const tail = rawText.slice(-120).replace(/\s+/gu, ' ').trim();
  if (!tail) return false;
  const clauses = tail.split(/[.!?。\n]+/u).map((s) => s.trim()).filter(Boolean);
  const lastClause = clauses[clauses.length - 1] ?? tail;
  if (!lastClause || CORPORATE_LEGAL_SUFFIX_RE.test(lastClause)) return false;
  return /(?:^|[\s,;:：(（])(?:[Hh]errn?|HERRN?|[Ff]rau|FRAU|[Mm]onsieur|[Mm]adame|[Mm]rs?\.|[Mm]s\.|[Mm]iss)\s+\p{Lu}[\p{L}'’-]{1,28}(?:\s+\p{Lu}[\p{L}'’-]{1,28})?(?:\s+(?:unter|under|at|on|via|by))?(?:\s+(?:tel\.?|telefon|phone))?\s*[:：]?\s*$/iu.test(
    lastClause,
  );
}

/** 尾随称谓（土耳其语 Bey/Hanım、日语 さん/様/さま/氏、韩语 씨/님、中文 先生/女士/小姐）。 */
const TRAILING_HONORIFIC_NAME_RE =
  /(?:(?<![\p{L}\p{N}_])\p{Lu}\p{Ll}{1,22}\s+(?:Bey|Han[ıi]m)(?![\p{L}\p{N}_])|(?:^|[\s,:：|·•\-–—(（])(?:[\u4E00-\u9FFF\u3040-\u309F\u30A0-\u30FF]{1,6}(?:さん|様|さま|氏)|[\u4E00-\u9FFF]{1,3}(?:先生|女士|小姐)|[\uAC00-\uD7A3]{1,4}\s*(?:님|씨))(?:$|[\s,:：|·•\-–—)）]))/u;

/** 行内前导 `Asesor Carlos` / `Contact: Carlos` 仅含名字的个人提示。 */
const ROLE_PLUS_FIRST_NAME_RE =
  /^(?:[Aa]sesor(?:a)?|[Cc]onsultor(?:a)?|[Vv]endedor(?:a)?|[Ee]jecutiv[oa]|[Cc]ontact(?:\s*[Pp]erson)?|[Cc]ontacto|[Cc]ontato|[Aa]nsprechpartner(?:in)?|[Rr]ep(?:resentative)?)\s*[:：]?\s*(\p{Lu}\p{Ll}{1,22})(?:\s*[-–—|,:（(]|$)/u;

/** 绝不视作拉丁人名的渠道词、企业词与常见栏目词（防 "WhatsApp Business" / "Company WhatsApp" / "Chat WhatsApp" 误判为人名）。 */
const NON_PERSON_CHANNEL_OR_ORG_WORD_RE =
  /(?<![\p{L}\p{N}_])(?:whats\s*app|wechat|weixin|telegram|viber|zalo|kakao(?:talk)?|line|signal|skype|chat|message|business|company|corporate|official|enterprise|trading|group|holding|solutions|systems|industrial|industries|international|global|customer|service|support|hotline|helpline|reception|switchboard|zentrale|empfang|oficina|oficinas|empresa|contacto|atenci[óo]n|ventas|compras|pedidos|cotizaciones|soporte|suporte|vendas|atendimento|conmutador|centralita|direct|toll|free|office|headquarters|branch|warehouse|factory|shipping|billing|orders?|inquiries|enquiries|hours|address|location|locations|imprint|impressum|privacy|legal|terms|copyright|rights|reserved|share|tweet|follow|subscribe)(?![\p{L}\p{N}_])/iu;

/** 卡片内部指向其他自然人的汇报/协作句（防把 `Reports to Mary Jones` 里的链接/电话误挂给卡主）。 */
const THIRD_PARTY_RELATION_SUBBLOCK_RE =
  /(?<![\p{L}\p{N}_])(?:reports?\s+to|reporting\s+to|managed\s+by|assistant\s+to|supported\s+by|vertreten\s+durch|stellvertreter(?:in)?\s*:?)(?![\p{L}\p{N}_])/iu;

function looksLikeBroadLatinPersonName(raw: string): boolean {
  const s = raw.trim().replace(EXTRA_PERSON_TITLE_PREFIX_RE, '').trim();
  if (!s || s.length < 4 || s.length > 64) return false;
  if (/[@/\\|<>0-9?!&+=*#%$€£()[\],]/u.test(s)) return false;
  if (hasDisallowedLowercaseOrAllCapsShape(s)) return false;
  if (NON_PERSON_NAME_PHRASE_RE.test(s) || NON_PERSON_SINGLE_TOKEN_RE.test(s)) return false;
  if (CORPORATE_LEGAL_SUFFIX_RE.test(s)) return false;
  if (NON_PERSON_CHANNEL_OR_ORG_WORD_RE.test(s)) return false;
  if (looksLikeOrganizationName(s)) return false;
  if (hasPersonRoleTitle(s) || EXTENDED_PERSON_ROLE_RE.test(s)) return false;
  if (/[\u0400-\u04FF]/u.test(s)) {
    return isCapitalizedCyrillicPersonShape(s) && hasWhitelistPersonNameEvidence(s);
  }
  return looksLikePersonNameText(s) && hasWhitelistPersonNameEvidence(s);
}

/** 法律/法定披露区块提示（避免把德法 Impressum 里的法定代表人行误当整个容器的模糊人员区）。 */
const LEGAL_IMPRESSUM_BLOCK_RE =
  /(?<![\p{L}\p{N}_])(?:impressum|imprint|mentions\s+l[eé]gales|handelsregister|amtsgericht|ust[\s-]*id|umsatzsteuer|registergericht|aviso\s+legal|note\s+legali|dati\s+societari)(?![\p{L}\p{N}_])/iu;

/** 绝不当作自然人名片的非人名部门/热线/服务子块标题（B1 防把 Customer Service / Hotline / Vertrieb 电话挂给同容器销售）。 */
const NON_PERSON_ENTITY_HEADING_RE =
  /(?<![\p{L}\p{N}_])(?:customer\s*(?:service|support|care)|kundenservice|service\s*(?:hotline|center|desk|client)|hotline|helpline|help\s*desk|tech(?:nical)?\s*support|support(?:\s*(?:team|desk|line))?|sales(?:\s*(?:team|office|department|desk|line|hotline))?|vertrieb(?:steam)?|verkauf|einkauf|zentrale|telefonzentrale|switchboard|reception|empfang|accueil|main\s*(?:office|line|number)|head\s*(?:office|quarters)|headquarters|general\s*(?:inquiries|enquiries|contact|info)|atenci[óo]n(?:\s+al\s+cliente)?|servicio(?:\s+al\s+cliente)?|soporte|ventas|oficina(?:\s+central)?|central(?:ita)?|assistenza|servizio\s+clienti|vendite|atendimento|suporte|vendas|billing|shipping|orders?|order\s*desk|parts\s*department|warehouse|branch\s*office|niederlassung|filiale|abteilung|department|inquiries|enquiries|office\s*hours)(?![\p{L}\p{N}_])|(?:客服|客户服务|服务热线|咨询热线|技术支持|售后|销售部|采购部|总机|お問い合わせ|カスタマーサポート|고객센터)/iu;

/** 卡片内部 WhatsApp 若带以下公司/部门词，视为公司级 WhatsApp，不挂人（B3）。 */
const CARD_COMPANY_WHATSAPP_LABEL_RE =
  /(?<![\p{L}\p{N}_])(?:ventas|sales|atenci[óo]n(?:\s+al\s+cliente)?|soporte|support|service|servicio(?:\s+al\s+cliente)?|oficina|office|empresa|company|corporate|general|pedidos|orders?|cotizaciones|quotes?|clientes|customer(?:\s+(?:service|support|care))?|atendimento|vendas|suporte|zentrale|vertrieb|kundenservice|hotline|accueil|service\s+client|assistenza|vendite|客服|官方|公司|总机|企业)(?![\p{L}\p{N}_])/iu;

/** 剥离人员职位词后再判断 WhatsApp 自身是否带公司标签（防止 "Sales Manager" / "Gerente de Ventas" 误伤个人 WhatsApp）。 */
const STRIP_PERSON_ROLE_FOR_WA_LABEL_RE =
  /(?<![\p{L}\p{N}_])(?:(?:regional|export|import|international|national|key\s*account|senior|junior|area|country)?\s*(?:sales|purchasing|procurement|commercial|export|customer\s*success|account)\s*(?:manager|director|lead|rep(?:resentative)?|executive|engineer|specialist|coordinator|advisor)|gerente\s+de\s+(?:ventas|compras|comercial)|director(?:a)?\s+(?:comercial|de\s+ventas|de\s+compras)|leiter(?:in)?\s+(?:vertrieb|einkauf|verkauf)|vertriebsleiter(?:in)?|einkaufsleiter(?:in)?|head\s+of\s+(?:sales|procurement|purchasing|support|service))(?![\p{L}\p{N}_])/giu;

/** 客户评价/引文区块类名（绝不建为目标公司员工）。 */
const TESTIMONIAL_CARD_CLASS_RE =
  /(?:^|[\s_-])(?:testimonial|review[-_]?card|customer[-_]?quote|client[-_]?quote|quote[-_]?card)(?:$|[\s_-])/iu;

/** 电商/产品目录卡片类名（非语义人员卡时绝不当作独立员工卡片或共用号计数容器）。 */
const PRODUCT_CARD_CLASS_RE =
  /(?:^|[\s_-])(?:type-product|product-type-|woocommerce-loop-product|product[-_]?card|product[-_]?item|catalog[-_]?item|shop[-_]?item)(?:$|[\s_-])/iu;

/** 明确部门/热线/技术支持类名（无自然人姓名与个人邮箱时不当作独立员工卡片参与多人共用计数）。 */
const NON_PERSON_DEPT_OR_HOTLINE_CLASS_RE =
  /(?:^|[\s_-])(?:hotline|helpline|technical|tech[-_]?support|customer[-_]?support|support[-_]?desk|service[-_]?desk|switchboard|reception|office[-_]?hours|general[-_]?contact)(?:$|[\s_-])/iu;

/** 单主体键值联系表首列字段标签（区分单人键值表 `Tel | ...` / `WeChat | ...` 与多人花名册表）。 */
const KV_CONTACT_FIELD_LABEL_RE =
  /^(?:(?:tel(?:ephone|efon|efono|efone)?|phone|mob(?:il|ile)?|cell(?:ular)?|cel|gsm|cep|hotline|fax|e-?mail|mail|whats\s*app|wechat|weixin|zalo|viber|line|telegram|kakao|skype|qq|address|add|location|web(?:site)?|url|homepage|company|firm|organization|office|zip|postcode|postal\s*code|contact(?:\s*(?:person|name|us|no\.?|number))?|name|full\s*name|hours|opening\s*hours|working\s*hours|电话|手机|移动电话|联系电话|传真|邮箱|电子邮件|微信|微信号|地址|公司|网站|网址|联系人|姓名|负责人|邮编|電話|携帯|メール|住所|担当者?|전화|휴대폰|팩스|이메일|주소|담당자?|điện\s*thoại|di\s*động|sđt|đt|địa\s*chỉ|liên\s*hệ|โทร(?:ศัพท์)?|อีเมล|ที่อยู่|тел(?:ефон)?|моб(?:ильный)?|факс|адрес|почта)(?:\s*(?:no\.?|number|#|id))?)\s*[:：]?$/iu;

const STRIP_PHONE_AND_CHANNEL_TOKENS_RE =
  /(?:https?:\/\/\S+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}|\+?[0-9][0-9\s().\-–—/]{5,}[0-9]|\b(?:tel|telephone|telefon|phone|mobile|cell|hotline|fax|whatsapp|zalo|viber|wechat|weixin|telegram|line|kakao|email|e-?mail|mail|call|chat|contact|sms|ext|extension)\b)/giu;

function isKeyValueFieldLabelCellText(txt: string): boolean {
  const cleaned = txt.replace(/\s+/gu, ' ').trim();
  if (!cleaned || cleaned.length > 48) return false;
  return KV_CONTACT_FIELD_LABEL_RE.test(cleaned) || NON_PERSON_FIELD_LABEL_RE.test(cleaned);
}

function isKeyValueContactTable(table: Element): boolean {
  let kvRows = 0;
  for (const tr of collectDescendantsFast(table, (n) => n.localName === 'tr')) {
    const trTable = closestByTag(tr, 'table');
    if (trTable !== table) continue;
    const cells: Element[] = [];
    for (let c = tr.firstElementChild; c; c = c.nextElementSibling) {
      if (c.localName === 'td' || c.localName === 'th') cells.push(c);
    }
    if (cells.length < 2 || cells.length > 3) continue;
    const firstTxt = getNormTextBounded(cells[0]!, 64) ?? '';
    if (isKeyValueFieldLabelCellText(firstTxt)) {
      kvRows += 1;
      if (kvRows >= 2) return true;
    }
  }
  return false;
}

function isLikelyCjkPersonName(raw: string): boolean {
  return isVerifiedCjkPersonName(decodeHtmlEntities(raw));
}

/**
 * 宽口径竞争人名检测（只用于「排除模糊容器 / 阻止个人号误入公司渠道」，绝不直接放宽建卡收录）。
 * 覆盖：严格自然人名、多语种「称谓 + 单名/姓/昵称」、「号码 (称谓 名字)」、「名字 (昵称) | 电话」、
 * 非拉丁文字姓名（泰/越/日/韩/中/西里尔）、「联系人/负责人/担当：XXX」、「Asesor + 名」。
 */
export function hasBroadPersonNameInText(rawLine: string): boolean {
  const line = decodeHtmlEntities(rawLine).normalize('NFC').replace(/\s+/gu, ' ').trim();
  if (!line || line.length < 2 || line.length > 260) return false;

  const isHonorificNameFragment = (frag: string): boolean => {
    const f = frag.trim();
    if (!f || f.length > 64) return false;
    if (CORPORATE_LEGAL_SUFFIX_RE.test(f)) return false;
    const hon = HONORIFIC_SURNAME_RE.exec(f);
    const honVal = hon?.[1] ?? hon?.[2] ?? hon?.[3];
    if (
      honVal &&
      !NON_PERSON_NAME_PHRASE_RE.test(f) &&
      !NON_PERSON_SINGLE_TOKEN_RE.test(honVal) &&
      (honVal.replace(/\./gu, '').length === 1 || !isRejectedNonPersonEntity(honVal))
    ) {
      return true;
    }
    if (isBroadEastAsianPersonName(f)) return true;
    if (TRAILING_HONORIFIC_NAME_RE.test(f) && !/^(?:お客様|皆様|会員様|ご担当者様|고객님|회원님|방문자님|선생님|사장님|客户先生|客户女士)$/u.test(f)) {
      return true;
    }
    return false;
  };

  // 先剥离尾部联系方式片段（电话/邮箱/WhatsApp/WeChat/URL，含泰/越/日/韩/俄多语种电话标签与紧贴人名的本地号码如 `Ms. Phương0947.66.2016`、`张三 13800138000`）
  const contactSplit =
    /(?:(?:\s*[|·•]\s*|\s+[-–—]\s+|,\s+|\s+)(?:(?:tel\.?|phone|telefon|t[ée]l\.?|fax|mob(?:il|ile)?|cell|cel\.?|gsm|cep|e-?mail|mail|whats\s*app|w\.?a\.?|wechat|weixin|微信号?|telegram|tg|line(?:\s*id)?|zalo|viber|kakao(?:talk)?|手机|电话|โทร(?:ศัพท์)?|อีเมล|電話|携帯|전화|휴대폰|연락처|điện\s*thoại|sđt|đt|di\s*động|тел\.?|телефон|моб\.?)\s*[:：]?|\[图标:[^\]]+\]|\+|00\d|\([1-9]\d{1,2}\)|[A-Za-z0-9._%+-]+@|https?:\/\/|0[0-9][0-9\s.\-–—/]{5,18}[0-9]|[1-9][0-9]{2,3}[\s.\-–—/][0-9]{2,4}[-–—][0-9]{1,4}|[1-9][0-9]{2,3}[\s.\-–—/]?[0-9]{3,4}[\s.\-–—/]?[0-9]{3,4})|(?<=[\p{L}])(?:0[0-9]{2,3}[.\-\s]?[0-9]{2,4}[.\-\s]?[0-9]{2,4}|[1-9][0-9]{7,13}))/iu.exec(
      line,
    );
  const head =
    contactSplit && contactSplit.index >= 2
      ? line.slice(0, contactSplit.index).replace(/[-–—|,:;\s]+$/u, '').trim()
      : line;
  const headNoParen = head.replace(/\s*[(（][^()（）]{1,28}[)）]\s*$/u, '').trim();

  // 1) 显式联系人槽位前缀（"联系人：张伟"、"Contacto: Juan Pérez"、"Ansprechpartner: Frau Schmidt"、"担当：浅井"）
  if (head) {
    const slotMatch = PERSON_SLOT_PREFIX_RE.exec(head);
    if (slotMatch) {
      const val = slotMatch[1]!.split(/[,|·•–—]/u)[0]!.trim();
      if (
        val &&
        (looksLikeBroadLatinPersonName(val) ||
          isHonorificNameFragment(val) ||
          isLikelyCjkPersonName(val) ||
          isBroadThaiPersonName(val) ||
          isBroadVietnamesePersonName(val) ||
          /^[\u4E00-\u9FFF\u3040-\u309F\u30A0-\u30FF\uAC00-\uD7A3]{1,6}$/u.test(val) ||
          /^\p{Lu}\p{Ll}{0,22}$/u.test(val))
      ) {
        return true;
      }
    }

    // 2) 部门/标签前缀后跟人名（兼容 ASCII `:` 与全角 `：`："Ventas: María López"、"Tư vấn mua hàng: Ms. Phương"、"购物咨询：Ms. 某某"、"销售部：张三"）
    const colonMatch = /[:：]/u.exec(head);
    const colonIdx = colonMatch ? colonMatch.index : -1;
    if (colonIdx > 1 && colonIdx < 48) {
      const left = head.slice(0, colonIdx).trim();
      const right = head.slice(colonIdx + 1).trim();
      if (!NON_PERSON_COLON_PREFIX_RE.test(head) && right) {
        const rightHead = right.split(/[,|·•–—]/u)[0]!.trim();
        const rightNoParen = rightHead.replace(/\s*[(（][^()（）]{1,28}[)）]\s*$/u, '').trim();
        if (
          looksLikeBroadLatinPersonName(rightNoParen) ||
          isHonorificNameFragment(rightHead) ||
          isLikelyCjkPersonName(rightNoParen) ||
          isBroadThaiPersonName(rightHead) ||
          isBroadVietnamesePersonName(rightHead) ||
          isBroadSingleGivenName(rightNoParen)
        ) {
          if (!CORPORATE_LEGAL_SUFFIX_RE.test(rightHead) && left.length <= 40) {
            return true;
          }
        }
      }
    }

    // 3) 整段或去括号昵称后符合自然人名 / 称谓+单名或姓 / Asesor+名 / 中日韩 / 泰语 / 越南语 / 联系行前导单名
    if (looksLikeBroadLatinPersonName(head) || (headNoParen && looksLikeBroadLatinPersonName(headNoParen))) {
      return true;
    }
    if (isHonorificNameFragment(head) || (headNoParen && isHonorificNameFragment(headNoParen))) {
      return true;
    }
    const roleFirstMatch = ROLE_PLUS_FIRST_NAME_RE.exec(head);
    if (roleFirstMatch && isKnownGivenNameToken(roleFirstMatch[1]!)) return true;
    if (isLikelyCjkPersonName(head) || isBroadEastAsianPersonName(head)) return true;
    if (isBroadThaiPersonName(head)) return true;
    if (isBroadVietnamesePersonName(head)) return true;
    if (isBroadSingleGivenName(headNoParen || head) && (Boolean(contactSplit) || line === head)) return true;

    // 4) 行内分段检查（如 "Juan Pérez – Gerente de Ventas" / "王伟 销售总监" / "鈴木 花子 購買担当" / "Deepa – +91..." / "Name (Nickname) | Tel"）
    const firstSeg = head.split(/\s*(?:[-–—|·•,]|\/)\s*/u)[0]?.trim() ?? '';
    const firstSegNoParen = firstSeg.replace(/\s*[(（][^()（）]{1,28}[)）]\s*$/u, '').trim();
    if (firstSeg && firstSeg !== head) {
      if (
        looksLikeBroadLatinPersonName(firstSegNoParen || firstSeg) ||
        isHonorificNameFragment(firstSeg) ||
        isLikelyCjkPersonName(firstSegNoParen || firstSeg) ||
        isBroadThaiPersonName(firstSeg) ||
        isBroadVietnamesePersonName(firstSeg) ||
        isBroadSingleGivenName(firstSegNoParen || firstSeg)
      ) {
        return true;
      }
    }
    const cjkWithRoleMatch = /^([\u4E00-\u9FFF]{2,4}|[\u4E00-\u9FFF]{1,2}\s+[\u4E00-\u9FFF]{1,2}|[\uAC00-\uD7A3]{2,4})\s+(.+)$/u.exec(
      headNoParen || head,
    );
    if (cjkWithRoleMatch && isLikelyCjkPersonName(cjkWithRoleMatch[1]!)) {
      const rest = cjkWithRoleMatch[2]!;
      if (EXTENDED_PERSON_ROLE_RE.test(rest) || hasPersonRoleTitle(rest)) {
        return true;
      }
    }
  }

  // 5) 含号码的整行或分片内检查「号码 (称谓 名字)」「号码 (名字)」「号码 - 称谓 名字」（支持同一行多个 `|` 项如 `0971.500.765 (Ms. Tuyền) | 0987.029.502 (Ms. Châu)`）
  if (/\d{4,}/u.test(line)) {
    const segments = line.split(/[|;•·]/u).map((s) => s.trim()).filter(Boolean);
    for (const seg of segments) {
      if (!/\d{4,}/u.test(seg)) continue;
      // 5a) 括号内称谓/人名/单名（ASCII `(...)` 与全角 `（...）` 均支持）
      const parenRe = /[(（]\s*([^()（）]{2,44})\s*[)）]/gu;
      let pm: RegExpExecArray | null;
      while ((pm = parenRe.exec(seg)) !== null) {
        const inner = pm[1]!.trim();
        if (!inner) continue;
        if (hasExplicitCorporateOrDepartmentPhoneLabel(inner) || hasFaxPhoneLabel(inner)) continue;
        if (
          isHonorificNameFragment(inner) ||
          isBroadThaiPersonName(inner) ||
          isBroadVietnamesePersonName(inner) ||
          isLikelyCjkPersonName(inner) ||
          looksLikeBroadLatinPersonName(inner) ||
          isBroadSingleGivenName(inner)
        ) {
          return true;
        }
      }
      // 5b) 尾随 `- / 空格` + 称谓/人名/单名（如 `Tel./WhatsApp: (11) ... - Edson`、`094-956-4444 คุณนุช`、`080-1234-5678 田中さん`）
      const trailNameMatch =
        /(?:\s+[-–—]\s+|\s+)(\p{Lu}\p{Ll}{2,22})\s*$/u.exec(seg);
      if (
        trailNameMatch &&
        isKnownGivenNameToken(trailNameMatch[1]!) &&
        !NON_PERSON_SINGLE_TOKEN_RE.test(trailNameMatch[1]!) &&
        !isRejectedNonPersonEntity(trailNameMatch[1]!)
      ) {
        return true;
      }
      const trailAfterNum = seg.replace(/^.*?[0-9][0-9()\s.\-–—/+]{5,}/u, '').replace(/^[\s\-–—,:：]+/u, '').trim();
      if (
        trailAfterNum &&
        trailAfterNum.length <= 44 &&
        !hasExplicitCorporateOrDepartmentPhoneLabel(trailAfterNum) &&
        (isHonorificNameFragment(trailAfterNum) ||
          isBroadThaiPersonName(trailAfterNum) ||
          isBroadVietnamesePersonName(trailAfterNum) ||
          isLikelyCjkPersonName(trailAfterNum) ||
          looksLikeBroadLatinPersonName(trailAfterNum))
      ) {
        return true;
      }
    }
  }
  return false;
}

const STRIP_EMAIL_OR_URL_FOR_ROLE_RE =
  /https?:\/\/\S+|[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/giu;

function stripEmailsAndUrlsForRoleCheck(raw: string): string {
  return raw.replace(STRIP_EMAIL_OR_URL_FOR_ROLE_RE, ' ').replace(/\s+/gu, ' ').trim();
}

/**
 * B5：判断单行是否存在人员上下文（规格 §4.2.2：像人名 **或** 有个人职位词）。
 * 绝不要求「人名且职位」同时命中，避免无职位全名（"Ventas: María López"）或中文/西语顾问行漏判；
 * 检测职位词前先剥离邮箱与 URL，防止 `gestora.sao@...`、`director@...` 等职能邮箱地址误触发职位判定。
 */
export function lineHasPersonContext(rawLine: string): boolean {
  const line = decodeHtmlEntities(rawLine).normalize('NFC').replace(/\s+/gu, ' ').trim();
  if (!line || line.length < 2) return false;
  const roleText = stripEmailsAndUrlsForRoleCheck(line);
  if (roleText && (hasPersonRoleTitle(roleText) || EXTENDED_PERSON_ROLE_RE.test(roleText))) return true;
  if (hasBroadPersonNameInText(line)) return true;
  return false;
}

/** 法定代表人披露前缀（用于区分 Impressum 法务页脚与页脚内嵌员工个人联系块）。 */
const STATUTORY_LEGAL_REP_PREFIX_RE =
  /(?<![\p{L}\p{N}_])(?:gesch[äa]ftsf[üu]hr(?:er(?:in)?|ung)|vertreten\s+durch|vertretungsberechtigt|inhaber(?:in)?|vorstand|prokurist|directeur\s+de\s+la\s+publication|responsable\s+de\s+publication|representante\s+legal|rappresentante\s+legale|managing\s+director\s*:)(?![\p{L}\p{N}_])|(?:代表取締役|法定代表人)/iu;

/**
 * 判定文档级页脚内部的某行/紧凑子块是否属于「页脚内嵌员工联系条目」（而非公司总机或法务 Impressum 页脚）：
 * 1) 当前行自身含宽口径人名/称谓（如 `0971 500 765 (Ms. Tuyền)`、`Tel./WA ... - Edson`）且无明确公司/总机标签；
 * 2) 或当前节点是紧凑自包含子块（`p`/`li`/`tr`/`dd`/叶 `div`，长度 <= 280，不含法务/Impressum/公司法定后缀/公司总机标签），
 *    且同块 ±2 行内存在非「法定代表人披露」的自然人名行（如页脚员工卡 `<p>泰文名 (คุณส้ม)<br>โทรศัพท์ +66 ...<br>อีเมล ...</p>`）。
 */
const FOOTER_COMPACT_NON_LEAF_TAGS = new Set(['div', 'section', 'article', 'table', 'ul', 'ol']);
const FOOTER_CARD_ANCESTOR_TAGS = new Set(['div', 'li', 'article', 'section', 'td', 'dl', 'dd']);
const FOOTER_STOP_ANCESTOR_TAGS = new Set(['footer', 'header', 'body', 'main', 'html', 'nav']);

function hasDescendantWithTags(el: Element, tags: ReadonlySet<string>): boolean {
  const stack: Element[] = [];
  for (let c = el.lastElementChild; c; c = c.previousElementSibling) stack.push(c);
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (tags.has(cur.localName)) return true;
    for (let c = cur.lastElementChild; c; c = c.previousElementSibling) stack.push(c);
  }
  return false;
}

export function isFooterLineOrBlockInPersonContext(
  el: Element,
  lines: readonly string[],
  lineIdx: number,
  blockText: string,
): boolean {
  const curLine = lines[lineIdx] ?? '';
  // 人员上下文优先于部门标签（如「Phòng kinh doanh Ms Thọ」「Tư vấn mua hàng: Ms. Phương」「销售部：张三」）：
  // 只要当前行本身有具名人员（且非纯总机词/法务披露），优先判为人员条目，不被部门标题吞成公司渠道。
  if (
    curLine &&
    !hasStrongCorporateSwitchboardLabel(curLine) &&
    !LEGAL_IMPRESSUM_BLOCK_RE.test(curLine) &&
    !STATUTORY_LEGAL_REP_PREFIX_RE.test(curLine) &&
    hasBroadPersonNameInText(curLine)
  ) {
    return true;
  }
  const tag = el.localName;
  const isCompactUnit =
    tag === 'p' ||
    tag === 'li' ||
    tag === 'tr' ||
    tag === 'dd' ||
    ((tag === 'div' || tag === 'section') &&
      !hasDescendantWithTags(el, FOOTER_COMPACT_NON_LEAF_TAGS));
  if (
    isCompactUnit &&
    blockText.length <= 280 &&
    !LEGAL_IMPRESSUM_BLOCK_RE.test(blockText) &&
    !CORPORATE_LEGAL_SUFFIX_RE.test(blockText) &&
    !(curLine && hasStrongCorporateSwitchboardLabel(curLine))
  ) {
    for (let d = 1; d <= 2; d += 1) {
      for (const idx of [lineIdx - d, lineIdx + d]) {
        if (idx < 0 || idx >= lines.length) continue;
        const peer = lines[idx]!;
        if (STATUTORY_LEGAL_REP_PREFIX_RE.test(peer)) continue;
        if (hasBroadPersonNameInText(peer)) return true;
      }
    }
  }

  // 多标签页脚联系人卡片（如 `<div><h4>Ihr Ansprechpartner in ...</h4><p>Herr ...</p><p>Telefon: ...</p><p>Mobil: ...</p></div>`）：
  // 当前节点仅是单个 `<p>` 或嵌套子 `<div>` 时，向上检查至多两层紧凑卡片容器的兄弟行（绝不越过 `<footer>` 或公司法务块，零 querySelectorAll）。
  if (curLine && hasStrongCorporateSwitchboardLabel(curLine)) return false;
  let anc = el.parentElement;
  for (let depth = 0; depth < 2 && anc; depth += 1, anc = anc.parentElement) {
    const ancTag = anc.localName;
    if (!ancTag || FOOTER_STOP_ANCESTOR_TAGS.has(ancTag)) break;
    if (!FOOTER_CARD_ANCESTOR_TAGS.has(ancTag)) continue;
    const rawAncText = anc.textContent ?? '';
    if (rawAncText.length > 520) break;
    const ancText = rawAncText.replace(/\s+/gu, ' ').trim();
    if (!ancText || ancText.length > 420) break;
    if (
      LEGAL_IMPRESSUM_BLOCK_RE.test(ancText) ||
      CORPORATE_LEGAL_SUFFIX_RE.test(ancText) ||
      STATUTORY_LEGAL_REP_PREFIX_RE.test(ancText) ||
      hasStrongCorporateSwitchboardLabel(ancText)
    ) {
      continue;
    }
    for (let child = anc.firstElementChild; child; child = child.nextElementSibling) {
      if (child === el) continue;
      const cTag = child.localName;
      if (
        FOOTER_COMPACT_NON_LEAF_TAGS.has(cTag) &&
        hasDescendantWithTags(child, FOOTER_COMPACT_NON_LEAF_TAGS)
      ) {
        continue;
      }
      const sibText = (child.textContent ?? '').replace(/\s+/gu, ' ').trim();
      if (!sibText || sibText.length > 160) continue;
      if (
        STATUTORY_LEGAL_REP_PREFIX_RE.test(sibText) ||
        LEGAL_IMPRESSUM_BLOCK_RE.test(sibText) ||
        hasStrongCorporateSwitchboardLabel(sibText)
      ) {
        continue;
      }
      if (hasBroadPersonNameInText(sibText)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * B5：在多行文本中检查第 `lineIdx` 行及其上下各 `radius`（默认 2）行是否存在人员上下文。
 * 若命中强公司/总机独立标题行则在该方向止步（不跨公司栏目误伤）。
 */
export function hasPersonContextInLines(
  lines: readonly string[],
  lineIdx: number,
  radius = 2,
): boolean {
  if (lineIdx < 0 || lineIdx >= lines.length) return false;
  if (lineHasPersonContext(lines[lineIdx]!)) return true;
  for (let d = 1; d <= radius; d += 1) {
    const prevIdx = lineIdx - d;
    if (prevIdx >= 0) {
      const prevLine = lines[prevIdx]!;
      if (lineHasPersonContext(prevLine)) return true;
    }
    const nextIdx = lineIdx + d;
    if (nextIdx < lines.length) {
      const nextLine = lines[nextIdx]!;
      if (lineHasPersonContext(nextLine)) return true;
    }
  }
  return false;
}

/** S4：在纯文本（如流式 `visibleText`）中检查某条 URL/号码 token 所在行及上下 2 行是否处于人员上下文。 */
export function hasPersonContextAroundTokenInText(text: string, token: string): boolean {
  if (!text || !token) return false;
  const needle = token.trim().toLowerCase();
  const digitsNeedle = needle.replace(/\D/gu, '');
  const lines = text
    .split(/\r?\n/u)
    .map((l) => l.replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
  for (let i = 0; i < lines.length; i += 1) {
    const lower = lines[i]!.toLowerCase();
    const matched =
      lower.includes(needle) ||
      (digitsNeedle.length >= 7 && lines[i]!.replace(/\D/gu, '').includes(digitsNeedle));
    if (matched && hasPersonContextInLines(lines, i, 2)) {
      return true;
    }
  }
  return false;
}

// ---------------------------------------------------------------------------
// 4B. 单页预算护栏、安全 DOM 解析与单趟 O(N) DOM 性能索引
// ---------------------------------------------------------------------------

function emptyStructuredExtractionResult(): StructuredHtmlExtractionResult {
  return {
    people: [],
    companyChannels: [],
    companySocialLinks: [],
    unverifiedCompanySocialLinks: [],
    supplierPortalUrls: [],
    formUrls: [],
  };
}

function sanitizeHostForLog(pageUrl: string): string {
  try {
    return new URL(pageUrl).hostname.toLowerCase() || 'unknown_host';
  } catch {
    return 'invalid_url';
  }
}

function logExtractorSafetyAbort(
  kind: 'budget_exceeded' | 'parse_empty_root' | 'parse_error' | 'runtime_error',
  details: Record<string, string | number>,
): void {
  console.warn(
    `[shared-contact-extractor] ${kind} (empty result returned): ${JSON.stringify(details)}`,
  );
}

class ExtractionBudgetExceededError extends Error {
  readonly reason: 'time_budget' | 'work_budget';
  readonly phase: string;
  readonly elapsedMs: number;
  readonly workUnits: number;

  constructor(
    reason: 'time_budget' | 'work_budget',
    phase: string,
    elapsedMs: number,
    workUnits: number,
  ) {
    super(`Extraction ${reason} exceeded at ${phase}`);
    this.name = 'ExtractionBudgetExceededError';
    this.reason = reason;
    this.phase = phase;
    this.elapsedMs = elapsedMs;
    this.workUnits = workUnits;
  }
}

class ExtractionBudgetGuard {
  readonly startMs = performance.now();
  readonly maxElapsedMs: number;
  readonly maxWorkUnits: number;
  workUnits = 0;

  constructor(maxElapsedMs: number, maxWorkUnits: number) {
    this.maxElapsedMs = maxElapsedMs;
    this.maxWorkUnits = maxWorkUnits;
  }

  tick(phase: string, units = 1): void {
    this.workUnits += units;
    if (this.workUnits > this.maxWorkUnits) {
      throw new ExtractionBudgetExceededError(
        'work_budget',
        phase,
        performance.now() - this.startMs,
        this.workUnits,
      );
    }
    if ((this.workUnits & 0x7f) === 0 || units >= 128) {
      this.checkTime(phase);
    }
  }

  checkTime(phase: string): void {
    const elapsed = performance.now() - this.startMs;
    if (elapsed > this.maxElapsedMs) {
      throw new ExtractionBudgetExceededError('time_budget', phase, elapsed, this.workUnits);
    }
  }
}

function parseHtmlDocumentSafe(
  html: string,
  pageUrl: string,
  htmlChars: number,
): Document | null {
  try {
    const parsed = parseHTML(html);
    const doc = parsed?.document as unknown as Document | undefined;
    if (!doc || !doc.documentElement) {
      logExtractorSafetyAbort('parse_empty_root', {
        host: sanitizeHostForLog(pageUrl),
        htmlChars,
      });
      return null;
    }
    return doc;
  } catch (err) {
    logExtractorSafetyAbort('parse_error', {
      host: sanitizeHostForLog(pageUrl),
      htmlChars,
      errorName: err instanceof Error ? err.name : 'UnknownError',
    });
    return null;
  }
}

function isJsRegexWhitespace(code: number): boolean {
  if (code <= 0x20) {
    return code === 0x20 || (code >= 0x09 && code <= 0x0d);
  }
  if (code < 0xa0) return false;
  return (
    code === 0xa0 ||
    code === 0xfeff ||
    code === 0x3000 ||
    (code >= 0x2000 && code <= 0x200a) ||
    code === 0x2028 ||
    code === 0x2029 ||
    code === 0x202f ||
    code === 0x205f ||
    code === 0x1680
  );
}

interface TextSummary {
  readonly text: string;
  readonly leadWs: boolean;
  readonly trailWs: boolean;
  readonly overflow: boolean;
  readonly rawLen: number;
}

const EMPTY_TEXT_SUMMARY: TextSummary = Object.freeze({
  text: '',
  leadWs: false,
  trailWs: false,
  overflow: false,
  rawLen: 0,
});

function summarizeRawTextBounded(raw: string, cap: number): TextSummary {
  const len = raw.length;
  if (len === 0) return EMPTY_TEXT_SUMMARY;
  const rawLen = len > cap ? cap + 1 : len;
  const leadWs = isJsRegexWhitespace(raw.charCodeAt(0));
  let i = 0;
  while (i < len && isJsRegexWhitespace(raw.charCodeAt(i))) i += 1;
  if (i === len) {
    return { text: '', leadWs: true, trailWs: true, overflow: false, rawLen };
  }
  const parts: string[] = [];
  let outLen = 0;
  let needSpace = false;
  while (i < len) {
    const segStart = i;
    while (i < len && !isJsRegexWhitespace(raw.charCodeAt(i))) i += 1;
    const segLen = i - segStart;
    if (segLen > 0) {
      if (needSpace) {
        outLen += 1;
        if (outLen > cap) {
          return { text: '', leadWs, trailWs: false, overflow: true, rawLen: cap + 1 };
        }
        parts.push(' ');
        needSpace = false;
      }
      if (outLen + segLen > cap) {
        return { text: '', leadWs, trailWs: false, overflow: true, rawLen: cap + 1 };
      }
      parts.push(segStart === 0 && i === len ? raw : raw.slice(segStart, i));
      outLen += segLen;
    }
    const wsStart = i;
    while (i < len && isJsRegexWhitespace(raw.charCodeAt(i))) i += 1;
    if (i > wsStart && i < len) {
      needSpace = true;
    }
  }
  const trailWs = isJsRegexWhitespace(raw.charCodeAt(len - 1));
  return {
    text: parts.length === 1 ? parts[0]! : parts.join(''),
    leadWs,
    trailWs,
    overflow: false,
    rawLen,
  };
}

function hasCssClassToken(cls: string, token: string): boolean {
  if (!cls) return false;
  let idx = cls.indexOf(token);
  while (idx >= 0) {
    const beforeOk = idx === 0 || isJsRegexWhitespace(cls.charCodeAt(idx - 1));
    const end = idx + token.length;
    const afterOk = end === cls.length || isJsRegexWhitespace(cls.charCodeAt(end));
    if (beforeOk && afterOk) return true;
    idx = cls.indexOf(token, idx + 1);
  }
  return false;
}

const BIT_BLOCKQUOTE = 1 << 0;
const BIT_MAIN_OR_NAV = 1 << 1;
const BIT_HEADER = 1 << 2;
const BIT_DOC_FOOTER = 1 << 3;
const BIT_COMP_GENERAL_CLASS = 1 << 4;
const BIT_ADDRESS = 1 << 5;
const BIT_FAX_ICON = 1 << 6;
const BIT_TEL_ANCHOR = 1 << 7;
const BIT_DIRECT_CHANNEL_EL = 1 << 8;
const BIT_SOCIAL_PROFILE_LINK = 1 << 9;
const BIT_MAILTO_OR_CFEMAIL = 1 << 10;
const BIT_NAME_CANDIDATE = 1 << 11;
const BIT_TITLE_CANDIDATE = 1 << 12;
const BIT_HEADING_EL = 1 << 13;
const BIT_SUBBLOCK_TAG = 1 << 14;
const BIT_TABLE = 1 << 15;
const BIT_THEAD = 1 << 16;

interface DomNodeInfo {
  readonly tag: string;
  readonly inHeaderOrNav: boolean;
  readonly isDocFooter: boolean;
  readonly inDocFooter: boolean;
  readonly inMicrodataOrg: boolean;
  readonly nearestTable: Element | null;
  readonly colStart: number;
  selfMask: number;
  descMask: number;
  descAnchorCount: number;
  descWrapperCount: number;
  descLayoutWrapperCount: number;
  text: TextSummary;
}

interface TableHeaderInfo {
  readonly headerRow: Element | null;
  readonly colHeaders: readonly string[];
  isStaffTable?: boolean;
}

interface DomPerfIndex {
  readonly textCap: number;
  readonly pageBaseUrl: URL | undefined;
  readonly nodes: Map<Element, DomNodeInfo>;
  readonly allElements: Element[];
  readonly allElementSet: Set<Element>;
  readonly footerCandidates: Element[];
  readonly headerFooterLandmarks: Element[];
  readonly tables: Element[];
  readonly allAnchorsWithHref: Element[];
  readonly parsedAnchorUrls: Map<Element, URL>;
  readonly stage2LinkElements: Element[];
  readonly personProfileElements: Element[];
  readonly microdataUrls: Map<Element, Element[]>;
  readonly jsonLdScripts: Element[];
  readonly titleEl: Element | null;
  readonly bodyEl: Element | null;
  readonly tableHeaderCache: Map<Element, TableHeaderInfo>;
  readonly faxSubtreeCache: Map<Element, boolean>;
  readonly insideFaxSubtreeCache: Map<Element, boolean>;
  readonly companyAddressCache: Map<Element, boolean>;
  readonly companyAddressSet: Set<Element>;
  readonly ancestorsOfCompanyAddress: Set<Element>;
  readonly linePersonContextCache: Map<string, boolean>;
  readonly elementHasPersonLineCache: Map<Element, boolean>;
  readonly neighborPersonContextCache: Map<Element, boolean>;
  readonly budget: ExtractionBudgetGuard;
}

interface StandaloneDocCache {
  mainAncestors?: Set<Element>;
  readonly tableHeaderCache: Map<Element, TableHeaderInfo>;
  readonly faxSubtreeCache: Map<Element, boolean>;
  readonly docFooterCache: Map<Element, boolean>;
  readonly companyAddressCache: Map<Element, boolean>;
  readonly faxIconSubtreeCache: Map<Element, boolean>;
}

const activeDocIndexMap = new WeakMap<object, DomPerfIndex>();
const standaloneDocCacheMap = new WeakMap<object, StandaloneDocCache>();

function getActiveDomIndex(el: Element | null | undefined): DomPerfIndex | undefined {
  const ownerDoc = el?.ownerDocument as unknown as object | null | undefined;
  return ownerDoc ? activeDocIndexMap.get(ownerDoc) : undefined;
}

function getStandaloneDocCache(el: Element | null | undefined): StandaloneDocCache | undefined {
  const ownerDoc = el?.ownerDocument as unknown as object | null | undefined;
  if (!ownerDoc) return undefined;
  let cache = standaloneDocCacheMap.get(ownerDoc);
  if (!cache) {
    cache = {
      tableHeaderCache: new Map(),
      faxSubtreeCache: new Map(),
      docFooterCache: new Map(),
      companyAddressCache: new Map(),
      faxIconSubtreeCache: new Map(),
    };
    standaloneDocCacheMap.set(ownerDoc, cache);
  }
  return cache;
}

/** 迭代式有界归一化文本读取：命中单趟索引 O(1)，独立调用则在超限时立即止步，绝不扫描整棵大子树。 */
function getNormTextBounded(el: Element | null | undefined, maxLen: number): string | null {
  if (!el) return '';
  const idx = getActiveDomIndex(el);
  if (idx) {
    const info = idx.nodes.get(el);
    if (info) {
      if (!info.text.overflow) {
        return info.text.text.length <= maxLen ? info.text.text : null;
      }
      if (maxLen <= idx.textCap) return null;
    }
  }
  // 独立调用或 maxLen > textCap：迭代扫描子节点并在超出 maxLen 时立即返回 null
  const stack: Node[] = [];
  for (let c = el.lastChild; c; c = c.previousSibling) stack.push(c);
  const parts: string[] = [];
  let outLen = 0;
  let seenNonWs = false;
  let pendingSpace = false;
  while (stack.length > 0) {
    const node = stack.pop()!;
    const nt = node.nodeType;
    if (nt === 3 || nt === 4) {
      const raw = node.textContent ?? '';
      const len = raw.length;
      if (len === 0) continue;
      let i = 0;
      if (isJsRegexWhitespace(raw.charCodeAt(0))) {
        while (i < len && isJsRegexWhitespace(raw.charCodeAt(i))) i += 1;
        if (seenNonWs) pendingSpace = true;
      }
      while (i < len) {
        const segStart = i;
        while (i < len && !isJsRegexWhitespace(raw.charCodeAt(i))) i += 1;
        const segLen = i - segStart;
        if (segLen > 0) {
          if (pendingSpace) {
            outLen += 1;
            if (outLen > maxLen) return null;
            parts.push(' ');
            pendingSpace = false;
          }
          if (outLen + segLen > maxLen) return null;
          parts.push(segStart === 0 && i === len ? raw : raw.slice(segStart, i));
          outLen += segLen;
          seenNonWs = true;
        }
        const wsStart = i;
        while (i < len && isJsRegexWhitespace(raw.charCodeAt(i))) i += 1;
        if (i > wsStart) pendingSpace = true;
      }
    } else if (nt === 1) {
      for (let c = (node as Element).lastChild; c; c = c.previousSibling) stack.push(c);
    }
  }
  return parts.length === 0 ? '' : parts.length === 1 ? parts[0]! : parts.join('');
}

function getNormTextFullOrCached(el: Element): string {
  const idx = getActiveDomIndex(el);
  if (idx) {
    const info = idx.nodes.get(el);
    if (info && !info.text.overflow) return info.text.text;
  }
  return (el.textContent ?? '').replace(/\s+/gu, ' ').trim();
}

function getRawTextLenBounded(el: Element, cap: number): number {
  const idx = getActiveDomIndex(el);
  if (idx) {
    const info = idx.nodes.get(el);
    if (info) {
      if (info.text.rawLen <= idx.textCap || cap <= idx.textCap) {
        return Math.min(cap + 1, info.text.rawLen);
      }
    }
  }
  const stack: Node[] = [];
  for (let c = el.lastChild; c; c = c.previousSibling) stack.push(c);
  let total = 0;
  while (stack.length > 0) {
    const node = stack.pop()!;
    const nt = node.nodeType;
    if (nt === 3 || nt === 4) {
      total += (node.textContent ?? '').length;
      if (total > cap) return cap + 1;
    } else if (nt === 1) {
      for (let c = (node as Element).lastChild; c; c = c.previousSibling) stack.push(c);
    }
  }
  return total;
}

function hasNonWhitespaceElementText(el: Element): boolean {
  const idx = getActiveDomIndex(el);
  if (idx) {
    const info = idx.nodes.get(el);
    if (info) return info.text.overflow || info.text.text.length > 0;
  }
  const stack: Node[] = [];
  for (let c = el.lastChild; c; c = c.previousSibling) stack.push(c);
  while (stack.length > 0) {
    const node = stack.pop()!;
    const nt = node.nodeType;
    if (nt === 3 || nt === 4) {
      const raw = node.textContent ?? '';
      for (let i = 0; i < raw.length; i += 1) {
        if (!isJsRegexWhitespace(raw.charCodeAt(i))) return true;
      }
    } else if (nt === 1) {
      for (let c = (node as Element).lastChild; c; c = c.previousSibling) stack.push(c);
    }
  }
  return false;
}

/** 从节点尾部反向读取最多 `tailChars` 个去尾白字符（替代 `previousSibling.textContent.trim().slice(-N)` 避免读超大兄弟子树）。 */
function readTrailingTrimmedText(node: Node | null | undefined, tailChars: number): string {
  if (!node) return '';
  if (node.nodeType === 3 || node.nodeType === 4) {
    const raw = node.textContent ?? '';
    let end = raw.length;
    while (end > 0 && isJsRegexWhitespace(raw.charCodeAt(end - 1))) end -= 1;
    if (end === 0) return '';
    let start = Math.max(0, end - tailChars);
    while (start < end && isJsRegexWhitespace(raw.charCodeAt(start)) && end - start === end) {
      start += 1;
    }
    const trimmed = raw.slice(0, end).trimStart();
    return trimmed.length > tailChars ? trimmed.slice(-tailChars) : trimmed;
  }
  if (node.nodeType !== 1) return '';
  const el = node as Element;
  const idx = getActiveDomIndex(el);
  const info = idx?.nodes.get(el);
  if (info && !info.text.overflow && info.text.rawLen <= 256) {
    const t = (el.textContent ?? '').trim();
    return t.length > tailChars ? t.slice(-tailChars) : t;
  }
  const stack: Node[] = [];
  for (let c = el.firstChild; c; c = c.nextSibling) stack.push(c);
  const revChunks: string[] = [];
  let collected = 0;
  let seenNonWs = false;
  while (stack.length > 0 && collected < tailChars) {
    const cur = stack.pop()!;
    const nt = cur.nodeType;
    if (nt === 3 || nt === 4) {
      let raw = cur.textContent ?? '';
      if (!seenNonWs) {
        let end = raw.length;
        while (end > 0 && isJsRegexWhitespace(raw.charCodeAt(end - 1))) end -= 1;
        if (end === 0) continue;
        raw = raw.slice(0, end);
        seenNonWs = true;
      }
      if (!raw) continue;
      const need = tailChars - collected;
      if (raw.length >= need) {
        revChunks.push(raw.slice(raw.length - need));
        collected = tailChars;
      } else {
        revChunks.push(raw);
        collected += raw.length;
      }
    } else if (nt === 1) {
      for (let c = (cur as Element).firstChild; c; c = c.nextSibling) stack.push(c);
    }
  }
  if (revChunks.length === 0) return '';
  const combined = revChunks.reverse().join('');
  return combined.length < tailChars ? combined.trimStart() : combined;
}

/** 在超大块元素（`overflow`）内局部回溯 `el` 之前最多 `maxChars` 个归一化字符，防止 `elementIsInFaxContext` 对整页外框做全文扫描。 */
function readPrecedingNormContextWithin(el: Element, container: Element, maxChars: number): string {
  const chunks: string[] = [];
  let collected = 0;
  let cur: Node | null = el;
  while (cur && cur !== container && collected < maxChars) {
    for (let sib = cur.previousSibling; sib && collected < maxChars; sib = sib.previousSibling) {
      const t = readTrailingTrimmedText(sib, maxChars - collected).replace(/\s+/gu, ' ');
      if (t) {
        chunks.push(t);
        collected += t.length;
      }
    }
    cur = cur.parentElement;
  }
  return chunks.reverse().join(' ').replace(/\s+/gu, ' ').trim().slice(-maxChars);
}

function getDescAnchorCount(el: Element): number {
  const idx = getActiveDomIndex(el);
  if (idx) {
    const info = idx.nodes.get(el);
    if (info) return info.descAnchorCount;
  }
  let count = 0;
  const stack: Element[] = [];
  for (let c = el.lastElementChild; c; c = c.previousElementSibling) stack.push(c);
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (cur.localName === 'a') {
      count += 1;
      if (count > 1) return count;
    }
    for (let c = cur.lastElementChild; c; c = c.previousElementSibling) stack.push(c);
  }
  return count;
}

function closestByTags(el: Element, tags: ReadonlySet<string>): Element | null {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    if (tags.has(cur.localName)) return cur;
  }
  return null;
}

function closestByTag(el: Element, tag: string): Element | null {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    if (cur.localName === tag) return cur;
  }
  return null;
}

const CLOSEST_FOOTER_UNIT_TAGS = new Set(['p', 'li', 'tr', 'dd', 'td']);
const CLOSEST_FOOTER_UNIT_DIV_TAGS = new Set(['p', 'li', 'tr', 'dd', 'td', 'div']);
const CLOSEST_HEADING_BLOCK_TAGS = new Set(['p', 'li', 'dd', 'td', 'div', 'section']);
const CLOSEST_NEIGHBOR_BLOCK_TAGS = new Set(['p', 'li', 'dd', 'td', 'address']);
const CLOSEST_LIST_TAGS = new Set(['ul', 'ol']);
const CLOSEST_PROCUREMENT_CTX_TAGS = new Set(['p', 'li', 'dd', 'td']);
const STAGE2_NESTED_BLOCK_CHILD_TAGS = new Set([
  'div',
  'section',
  'article',
  'ul',
  'ol',
  'table',
  'p',
  'address',
  'dl',
  'header',
  'footer',
]);
const WRAPPER_COUNT_TAGS = new Set(['div', 'section', 'ul', 'li', 'tr', 'article']);
const LAYOUT_WRAPPER_COUNT_TAGS = new Set(['div', 'section', 'ul']);
const SUBBLOCK_TAGS = new Set(['p', 'li', 'div', 'section', 'tr', 'dd']);
const CLOSEST_P_LI_DIV_TAGS = new Set(['p', 'li', 'div']);
const STAGE2_LINK_DATA_ATTRS = [
  'data-href',
  'data-url',
  'data-link',
  'data-social',
  'data-whatsapp',
  'data-number',
  'data-phone',
  'data-tel',
  'data-wa-number',
  'data-whatsapp-number',
  'data-oaid',
  'data-settings',
  'data-ctc',
  'data-chaty',
  'data-joinchat',
  'onclick',
] as const;

function isHeadingTagName(tag: string): boolean {
  return (
    tag.length === 2 &&
    tag.charCodeAt(0) === 0x68 &&
    tag.charCodeAt(1) >= 0x31 &&
    tag.charCodeAt(1) <= 0x36
  );
}

const DIRECT_CHANNEL_HOSTS = [
  'wa.me',
  'whatsapp.com',
  't.me',
  'zalo.me',
  'line.me',
  'lin.ee',
] as const;

const SOCIAL_PROFILE_HOSTS = [
  'instagram.com',
  'instagr.am',
  'x.com',
  'twitter.com',
  'facebook.com',
  'fb.com',
  'tiktok.com',
  'vk.com',
] as const;

function parseBaseUrlSafe(pageUrl: string | undefined): URL | undefined {
  if (!pageUrl) return undefined;
  try {
    return new URL(pageUrl);
  } catch {
    return undefined;
  }
}

function normalizeUrlHostname(hostname: string): string {
  return hostname.toLowerCase().replace(/\.$/u, '');
}

function hostnameMatchesDomain(hostname: string, domain: string): boolean {
  return hostname === domain || hostname.endsWith(`.${domain}`);
}

function hostnameMatchesAnyDomain(hostname: string, domains: readonly string[]): boolean {
  for (let i = 0; i < domains.length; i += 1) {
    const domain = domains[i]!;
    if (hostname === domain || hostname.endsWith(`.${domain}`)) return true;
  }
  return false;
}

function parseAnchorHrefUrl(rawHref: string | null, pageBaseUrl: URL | undefined): URL | null {
  if (!rawHref) return null;
  const trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('#')) return null;
  const candidate = pageBaseUrl ? resolveHrefSafe(trimmed, pageBaseUrl.href) : trimmed;
  if (!candidate) return null;
  try {
    return new URL(candidate);
  } catch {
    return null;
  }
}

function matchesDirectChannelParsedUrl(parsed: URL): boolean {
  if (
    parsed.protocol === 'mailto:' ||
    parsed.protocol === 'tel:' ||
    parsed.protocol === 'whatsapp:'
  ) {
    return true;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = normalizeUrlHostname(parsed.hostname);
  if (!host) return false;
  if (hostnameMatchesAnyDomain(host, DIRECT_CHANNEL_HOSTS)) return true;
  const pathLower = parsed.pathname.toLowerCase();
  if (hostnameMatchesDomain(host, 'linkedin.com') && pathLower.startsWith('/in/')) return true;
  if (hostnameMatchesDomain(host, 'xing.com') && pathLower.startsWith('/profile/')) return true;
  return false;
}

function matchesDirectChannelSelector(
  tag: string,
  href: string | null,
  el: Element,
  pageBaseUrl?: URL,
  preParsedUrl?: URL | null,
): boolean {
  if (el.getAttribute('data-cfemail') !== null) return true;
  if (tag !== 'a' || href === null) return false;
  const parsed = preParsedUrl !== undefined ? preParsedUrl : parseAnchorHrefUrl(href, pageBaseUrl);
  if (!parsed) return false;
  return matchesDirectChannelParsedUrl(parsed);
}

function matchesSocialProfileParsedUrl(parsed: URL): boolean {
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  if (parsed.username || parsed.password) return false;
  const host = normalizeUrlHostname(parsed.hostname);
  if (!host) return false;
  return hostnameMatchesAnyDomain(host, SOCIAL_PROFILE_HOSTS);
}

function matchesSocialProfileSelector(
  tag: string,
  href: string | null,
  pageBaseUrl?: URL,
  preParsedUrl?: URL | null,
): boolean {
  if (tag !== 'a' || href === null) return false;
  const parsed = preParsedUrl !== undefined ? preParsedUrl : parseAnchorHrefUrl(href, pageBaseUrl);
  if (!parsed) return false;
  return matchesSocialProfileParsedUrl(parsed);
}

function isFaxIconElementAttrs(el: Element): boolean {
  const attrs = [
    el.getAttribute('class') ?? '',
    el.getAttribute('aria-label') ?? '',
    el.getAttribute('alt') ?? '',
    el.getAttribute('title') ?? '',
    el.getAttribute('src') ?? '',
    el.getAttribute('data-icon') ?? '',
    el.getAttribute('data-channel') ?? '',
  ].join(' ');
  return (
    /(?:^|[\s_./-])(?:tele)?(?:fax|faks)(?:$|[\s_./-])/iu.test(attrs) ||
    /(?:icon|fa|bi|mdi|glyph)[-_]?fax/iu.test(attrs)
  );
}

function buildDomPerfIndex(
  document: Document,
  pageUrl: string,
  textCap: number,
  budget: ExtractionBudgetGuard,
): DomPerfIndex {
  const pageBaseUrl = parseBaseUrlSafe(pageUrl);
  const nodes = new Map<Element, DomNodeInfo>();
  const allElements: Element[] = [];
  const allElementSet = new Set<Element>();
  const footerCandidates: Element[] = [];
  const headerFooterLandmarks: Element[] = [];
  const tables: Element[] = [];
  const allAnchorsWithHref: Element[] = [];
  const parsedAnchorUrls = new Map<Element, URL>();
  const stage2LinkElements: Element[] = [];
  const personProfileElements: Element[] = [];
  const microdataUrls = new Map<Element, Element[]>();
  const jsonLdScripts: Element[] = [];
  let titleEl: Element | null = null;
  let bodyEl: Element | null = null;

  const preOrder: Element[] = [];

  interface WalkFrame {
    el: Element;
    inHeaderOrNav: boolean;
    hasFooterBlocker: boolean;
    inDocFooter: boolean;
    inMicrodataOrg: boolean;
    inPersonScope: boolean;
    scope: Element | null;
    nearestTable: Element | null;
    colStart: number;
    insideSkipDomTag: boolean;
  }

  const stack: WalkFrame[] = [];
  const topRoots = Array.from(document.children ?? []);
  if (topRoots.length === 0 && document.documentElement) {
    topRoots.push(document.documentElement);
  }
  for (let i = topRoots.length - 1; i >= 0; i -= 1) {
    stack.push({
      el: topRoots[i]!,
      inHeaderOrNav: false,
      hasFooterBlocker: false,
      inDocFooter: false,
      inMicrodataOrg: false,
      inPersonScope: false,
      scope: null,
      nearestTable: null,
      colStart: 0,
      insideSkipDomTag: false,
    });
  }

  while (stack.length > 0) {
    const frame = stack.pop()!;
    const el = frame.el;
    if (nodes.has(el)) continue;
    budget.tick('dom_index_topdown');

    const tag = el.localName;
    const roleRaw = el.getAttribute('role') ?? '';
    const roleLower = roleRaw.toLowerCase();
    const cls = el.getAttribute('class') ?? '';
    const id = el.getAttribute('id') ?? '';
    const itemTypeRaw = el.getAttribute('itemtype') ?? '';
    const itemTypeLower = itemTypeRaw.toLowerCase();
    const itemProp = el.getAttribute('itemprop') ?? '';
    const href = tag === 'a' || tag === 'link' ? el.getAttribute('href') : null;

    if (tag === 'title' && !titleEl) titleEl = el;
    if (tag === 'body' && !bodyEl) bodyEl = el;
    if (tag === 'table') tables.push(el);
    if (tag === 'footer' || tag === 'header') headerFooterLandmarks.push(el);
    if (tag === 'script' && el.getAttribute('type') === 'application/ld+json') {
      jsonLdScripts.push(el);
    }

    if (
      tag === 'footer' ||
      tag === 'address' ||
      roleRaw === 'contentinfo' ||
      id === 'footer' ||
      (cls !== '' &&
        (hasCssClassToken(cls, 'site-footer') ||
          hasCssClassToken(cls, 'page-footer') ||
          hasCssClassToken(cls, 'main-footer')))
    ) {
      footerCandidates.push(el);
    }

    let parsedAnchorUrl: URL | null = null;
    if (tag === 'a' && href !== null) {
      allAnchorsWithHref.push(el);
      parsedAnchorUrl = parseAnchorHrefUrl(href, pageBaseUrl);
      if (parsedAnchorUrl) parsedAnchorUrls.set(el, parsedAnchorUrl);
    }

    let isStage2Link =
      tag === 'a' ||
      tag === 'area' ||
      (tag === 'link' && href !== null) ||
      (tag === 'iframe' && el.getAttribute('src') !== null) ||
      (tag.includes('-') && el.getAttribute('href') !== null);
    if (!isStage2Link) {
      for (let ai = 0; ai < STAGE2_LINK_DATA_ATTRS.length; ai += 1) {
        if (el.getAttribute(STAGE2_LINK_DATA_ATTRS[ai]!) !== null) {
          isStage2Link = true;
          break;
        }
      }
    }
    if (isStage2Link) stage2LinkElements.push(el);

    const isSkipTag = SKIP_DOM_TAGS.has(tag);
    const nextInsideSkip = frame.insideSkipDomTag || isSkipTag;
    if (!nextInsideSkip && allElements.length < MAX_DOM_ELEMENTS) {
      allElements.push(el);
      allElementSet.add(el);
    }

    const inHeaderOrNav =
      frame.inHeaderOrNav || tag === 'header' || tag === 'nav' || roleRaw === 'navigation';

    const isFooterLike =
      tag === 'footer' ||
      roleLower === 'contentinfo' ||
      (cls !== '' && /(?:^|[\s_-])(?:site|page|main|global)[-_]?footer(?:$|[\s_-])/iu.test(cls)) ||
      (id !== '' && /^footer$/iu.test(id));
    const isDocFooter =
      !frame.hasFooterBlocker &&
      isFooterLike &&
      !isLocalFooter(el, cls, id);
    const inDocFooter = frame.inDocFooter || isDocFooter;

    const scope = el.hasAttribute('itemscope') ? el : frame.scope;
    // A nested item owns its properties (e.g. a Person's worksFor Organization).
    const inPersonScope = scope === el
      ? /(?:^|[\s/])person(?:$|\s)/iu.test(itemTypeRaw)
      : frame.inPersonScope;
    if (inPersonScope && isStage2Link) personProfileElements.push(el);
    if (scope && scope !== el && el.getAttribute('itemprop')?.split(/\s+/u).includes('url')) {
      const properties = microdataUrls.get(scope) ?? [];
      properties.push(el);
      microdataUrls.set(scope, properties);
    }
    let inMicrodataOrg = frame.inMicrodataOrg;
    const trimmedItemType = itemTypeRaw.trim();
    if (trimmedItemType) {
      for (const rawT of trimmedItemType.split(/\s+/u)) {
        const normT = rawT.toLowerCase().replace(/^https?:\/\/schema\.org\//iu, '');
        if (normT === 'person') {
          inMicrodataOrg = false;
          break;
        }
        if (normT === 'contactpoint' || isJsonLdOrganizationType(normT)) {
          inMicrodataOrg = true;
          break;
        }
      }
    }

    const selfBlocksFooter = blocksDocumentFooter(el, cls, id, itemTypeLower);
    const childHasFooterBlocker =
      tag === 'body' || tag === 'html' ? false : frame.hasFooterBlocker || selfBlocksFooter;

    let selfMask = 0;
    if (tag === 'blockquote') selfMask |= BIT_BLOCKQUOTE;
    if (tag === 'main' || tag === 'nav') selfMask |= BIT_MAIN_OR_NAV;
    if (tag === 'header') selfMask |= BIT_HEADER;
    if (isDocFooter) selfMask |= BIT_DOC_FOOTER;
    if (
      (tag === 'section' || tag === 'div') &&
      cls !== '' &&
      COMPANY_GENERAL_CONTACT_CLASS_RE.test(cls)
    ) {
      selfMask |= BIT_COMP_GENERAL_CLASS;
    }
    if (tag === 'address') selfMask |= BIT_ADDRESS;
    if (tag === 'a' && href !== null && /^tel:/iu.test(href)) selfMask |= BIT_TEL_ANCHOR;
    if (matchesDirectChannelSelector(tag, href, el, pageBaseUrl, parsedAnchorUrl)) {
      selfMask |= BIT_DIRECT_CHANNEL_EL;
    }
    if (matchesSocialProfileSelector(tag, href, pageBaseUrl, parsedAnchorUrl)) {
      selfMask |= BIT_SOCIAL_PROFILE_LINK;
    }
    if (
      (tag === 'a' && href !== null && (href.startsWith('mailto:') || href.startsWith('MAILTO:'))) ||
      el.getAttribute('data-cfemail') !== null
    ) {
      selfMask |= BIT_MAILTO_OR_CFEMAIL;
    }
    const isH = isHeadingTagName(tag);
    if (
      itemProp === 'name' ||
      isH ||
      tag === 'strong' ||
      tag === 'b' ||
      tag === 'dt' ||
      (cls !== '' &&
        (hasCssClassToken(cls, 'name') || hasCssClassToken(cls, 'fn') || cls.includes('name')))
    ) {
      selfMask |= BIT_NAME_CANDIDATE;
    }
    if (
      itemProp === 'jobTitle' ||
      (cls !== '' &&
        (cls.includes('title') ||
          cls.includes('role') ||
          cls.includes('position') ||
          cls.includes('funktion')))
    ) {
      selfMask |= BIT_TITLE_CANDIDATE;
    }
    if (isH || tag === 'strong' || tag === 'b' || tag === 'dt' || tag === 'legend') {
      selfMask |= BIT_HEADING_EL;
    }
    if (SUBBLOCK_TAGS.has(tag)) selfMask |= BIT_SUBBLOCK_TAG;
    if (tag === 'table') selfMask |= BIT_TABLE;
    if (tag === 'thead') selfMask |= BIT_THEAD;

    const info: DomNodeInfo = {
      tag,
      inHeaderOrNav,
      isDocFooter,
      inDocFooter,
      inMicrodataOrg,
      nearestTable: tag === 'table' ? el : frame.nearestTable,
      colStart: frame.colStart,
      selfMask,
      descMask: 0,
      descAnchorCount: 0,
      descWrapperCount: 0,
      descLayoutWrapperCount: 0,
      text: EMPTY_TEXT_SUMMARY,
    };
    nodes.set(el, info);
    preOrder.push(el);

    const childNearestTable = tag === 'table' ? el : frame.nearestTable;
    if (tag === 'tr') {
      const trChildren: Array<{ el: Element; colStart: number }> = [];
      let colCursor = 0;
      for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
        trChildren.push({ el: c, colStart: colCursor });
        if (c.localName === 'td' || c.localName === 'th') {
          colCursor += getCellColSpan(c);
        }
      }
      for (let i = trChildren.length - 1; i >= 0; i -= 1) {
        const entry = trChildren[i]!;
        stack.push({
          el: entry.el,
          inHeaderOrNav,
          hasFooterBlocker: childHasFooterBlocker,
          inDocFooter,
          inMicrodataOrg,
          inPersonScope,
          scope,
          nearestTable: childNearestTable,
          colStart: entry.colStart,
          insideSkipDomTag: nextInsideSkip,
        });
      }
    } else {
      for (let c = el.lastElementChild; c; c = c.previousElementSibling) {
        stack.push({
          el: c,
          inHeaderOrNav,
          hasFooterBlocker: childHasFooterBlocker,
          inDocFooter,
          inMicrodataOrg,
          inPersonScope,
          scope,
          nearestTable: childNearestTable,
          colStart: 0,
          insideSkipDomTag: nextInsideSkip,
        });
      }
    }
  }

  // 自底向上一次聚合：归一化文本 monoid + 后代位掩码 + 计数（严格 O(N)）
  for (let i = preOrder.length - 1; i >= 0; i -= 1) {
    const el = preOrder[i]!;
    const info = nodes.get(el)!;
    budget.tick('dom_index_bottomup');

    let descMask = 0;
    let descAnchorCount = 0;
    let descWrapperCount = 0;
    let descLayoutWrapperCount = 0;

    let overflow = false;
    let rawLen = 0;
    let leadWs = false;
    let trailWs = false;
    let seenAnyChild = false;
    let singleText: string | null = null;
    let textParts: string[] | null = null;
    let textLen = 0;

    for (let child = el.firstChild; child; child = child.nextSibling) {
      const nt = child.nodeType;
      let s: TextSummary | null = null;
      if (nt === 3 || nt === 4) {
        if (!overflow) {
          const raw = child.textContent ?? '';
          if (raw.length > 0) {
            s = summarizeRawTextBounded(raw, textCap);
          }
        }
      } else if (nt === 1) {
        const cEl = child as Element;
        const cInfo = nodes.get(cEl);
        if (!cInfo) continue;
        descMask |= cInfo.selfMask | cInfo.descMask;
        if (descAnchorCount < 2) {
          descAnchorCount = Math.min(
            2,
            descAnchorCount + (cInfo.tag === 'a' ? 1 : 0) + cInfo.descAnchorCount,
          );
        }
        if (descWrapperCount < 3) {
          descWrapperCount = Math.min(
            3,
            descWrapperCount + (WRAPPER_COUNT_TAGS.has(cInfo.tag) ? 1 : 0) + cInfo.descWrapperCount,
          );
        }
        if (descLayoutWrapperCount < 3) {
          descLayoutWrapperCount = Math.min(
            3,
            descLayoutWrapperCount +
              (LAYOUT_WRAPPER_COUNT_TAGS.has(cInfo.tag) ? 1 : 0) +
              cInfo.descLayoutWrapperCount,
          );
        }
        if (!overflow) {
          s = cInfo.text;
        }
      }
      if (s !== null) {
        rawLen = rawLen + s.rawLen > textCap ? textCap + 1 : rawLen + s.rawLen;
        if (overflow || s.overflow) {
          overflow = true;
          rawLen = textCap + 1;
          singleText = null;
          textParts = null;
        } else if (s.text.length === 0) {
          if (s.leadWs) {
            if (!seenAnyChild) {
              leadWs = true;
              trailWs = true;
              seenAnyChild = true;
            } else {
              trailWs = true;
            }
          }
        } else if (!seenAnyChild) {
          leadWs = s.leadWs;
          trailWs = s.trailWs;
          singleText = s.text;
          textLen = s.text.length;
          seenAnyChild = true;
        } else if (textLen === 0) {
          // 此前仅有空白子节点
          leadWs = true;
          trailWs = s.trailWs;
          singleText = s.text;
          textLen = s.text.length;
        } else {
          const needSep = trailWs || s.leadWs;
          const nextLen = textLen + (needSep ? 1 : 0) + s.text.length;
          if (nextLen > textCap) {
            overflow = true;
            rawLen = textCap + 1;
            singleText = null;
            textParts = null;
          } else {
            if (!textParts) {
              textParts = [singleText!];
              singleText = null;
            }
            if (needSep) textParts.push(' ');
            textParts.push(s.text);
            textLen = nextLen;
            trailWs = s.trailWs;
          }
        }
      }
    }

    const finalText: TextSummary = overflow
      ? { text: '', leadWs, trailWs: false, overflow: true, rawLen: textCap + 1 }
      : textLen === 0
        ? seenAnyChild
          ? { text: '', leadWs: true, trailWs: true, overflow: false, rawLen }
          : EMPTY_TEXT_SUMMARY
        : {
            text: textParts ? textParts.join('') : (singleText ?? ''),
            leadWs,
            trailWs,
            overflow: false,
            rawLen,
          };

    info.text = finalText;
    info.descMask = descMask;
    info.descAnchorCount = descAnchorCount;
    info.descWrapperCount = descWrapperCount;
    info.descLayoutWrapperCount = descLayoutWrapperCount;

    const tag = info.tag;
    if (
      (tag === 'i' || tag === 'svg' || tag === 'img' || (tag === 'span' && !finalText.overflow && finalText.text.length === 0)) &&
      isFaxIconElementAttrs(el)
    ) {
      info.selfMask |= BIT_FAX_ICON;
    }
  }

  return {
    textCap,
    pageBaseUrl,
    nodes,
    allElements,
    allElementSet,
    footerCandidates,
    headerFooterLandmarks,
    tables,
    allAnchorsWithHref,
    parsedAnchorUrls,
    stage2LinkElements,
    personProfileElements,
    microdataUrls,
    jsonLdScripts,
    titleEl,
    bodyEl,
    tableHeaderCache: new Map(),
    faxSubtreeCache: new Map(),
    insideFaxSubtreeCache: new Map(),
    companyAddressCache: new Map(),
    companyAddressSet: new Set(),
    ancestorsOfCompanyAddress: new Set(),
    linePersonContextCache: new Map(),
    elementHasPersonLineCache: new Map(),
    neighborPersonContextCache: new Map(),
    budget,
  };
}

function lineHasPersonContextCached(rawLine: string, idx?: DomPerfIndex): boolean {
  if (!idx) return lineHasPersonContext(rawLine);
  const cached = idx.linePersonContextCache.get(rawLine);
  if (cached !== undefined) return cached;
  const res = lineHasPersonContext(rawLine);
  if (idx.linePersonContextCache.size < MAX_LINE_PERSON_CONTEXT_CACHE_SIZE) {
    idx.linePersonContextCache.set(rawLine, res);
  }
  return res;
}

/**
 * B5 共享文档级页脚判定（抽取器阶段 0、`footer-contact-capture` 与流式解析器共用同一口径）：
 * 只认文档级页脚（`body > footer`、`[role="contentinfo"]`、`.site-footer`、`#footer` 等），
 * 严格排除位于 `<article>` / 人员卡 / `.team*` / `.staff*` / `<li>` / `<tr>` 内部的卡片级 `<footer>`。
 */
export function isDocumentLevelFooterElement(el: Element): boolean {
  const idx = getActiveDomIndex(el);
  if (idx) {
    const info = idx.nodes.get(el);
    if (info) return info.isDocFooter;
  }
  const standalone = !idx ? getStandaloneDocCache(el) : undefined;
  const cached = standalone?.docFooterCache.get(el);
  if (cached !== undefined) return cached;

  const tag = el.localName;
  const role = (el.getAttribute('role') ?? '').toLowerCase();
  const cls = el.getAttribute('class') ?? '';
  const id = el.getAttribute('id') ?? '';
  const isFooterLike =
    tag === 'footer' ||
    role === 'contentinfo' ||
    /(?:^|[\s_-])(?:site|page|main|global)[-_]?footer(?:$|[\s_-])/iu.test(cls) ||
    /^footer$/iu.test(id);
  if (!isFooterLike || isLocalFooter(el, cls, id)) {
    standalone?.docFooterCache.set(el, false);
    return false;
  }

  let result = true;
  for (let anc = el.parentElement; anc; anc = anc.parentElement) {
    const aTag = anc.localName;
    if (aTag === 'body' || aTag === 'html') break;
    if (blocksDocumentFooter(anc, anc.getAttribute('class') ?? '', anc.getAttribute('id') ?? '',
        (anc.getAttribute('itemtype') ?? '').toLowerCase())) {
      result = false;
      break;
    }
  }
  standalone?.docFooterCache.set(el, result);
  return result;
}

/**
 * B5 共享公司级 `<address>` 判定：
 * 排除 hCard / vcard 个人名片、位于人员/团队容器内的 `<address>`，以及内容含自然人名或个人职位词的 `<address>`。
 */
export function isCompanyAddressElement(el: Element): boolean {
  if (el.localName !== 'address') return false;
  const idx = getActiveDomIndex(el);
  if (idx) {
    const cached = idx.companyAddressCache.get(el);
    if (cached !== undefined) return cached;
  }
  const standalone = !idx ? getStandaloneDocCache(el) : undefined;
  const standaloneCached = standalone?.companyAddressCache.get(el);
  if (standaloneCached !== undefined) return standaloneCached;

  const cacheResult = (res: boolean): boolean => {
    if (idx) {
      idx.companyAddressCache.set(el, res);
      if (res) {
        idx.companyAddressSet.add(el);
        for (let anc = el.parentElement; anc; anc = anc.parentElement) {
          idx.ancestorsOfCompanyAddress.add(anc);
        }
      }
    } else {
      standalone?.companyAddressCache.set(el, res);
    }
    return res;
  };

  const cls = el.getAttribute('class') ?? '';
  const id = el.getAttribute('id') ?? '';
  const itemType = (el.getAttribute('itemtype') ?? '').toLowerCase();
  if (
    PERSON_OR_CARD_ANCESTOR_CLASS_RE.test(cls) ||
    PERSON_OR_CARD_ANCESTOR_CLASS_RE.test(id) ||
    itemType.endsWith('/person')
  ) {
    return cacheResult(false);
  }
  for (let anc = el.parentElement; anc; anc = anc.parentElement) {
    const aTag = anc.localName;
    if (aTag === 'body' || aTag === 'html') break;
    if (aTag === 'footer' && isDocumentLevelFooterElement(anc)) break;
    const aCls = anc.getAttribute('class') ?? '';
    const aId = anc.getAttribute('id') ?? '';
    const aItemType = (anc.getAttribute('itemtype') ?? '').toLowerCase();
    if (
      PERSON_OR_CARD_ANCESTOR_CLASS_RE.test(aCls) ||
      PERSON_OR_CARD_ANCESTOR_CLASS_RE.test(aId) ||
      aItemType.endsWith('/person')
    ) {
      return cacheResult(false);
    }
  }
  // 检查内部是否出现个人名片语义节点（.fn / [itemprop="name"]）或人名/职位行
  for (const nameNode of el.querySelectorAll('.fn, [itemprop="name"], .title, [itemprop="jobTitle"]')) {
    const txt = getNormTextFullOrCached(nameNode);
    if (txt && lineHasPersonContextCached(txt, idx)) return cacheResult(false);
  }
  const lines = readElementLines(el);
  if (lines.some((line) => lineHasPersonContextCached(line, idx))) {
    return cacheResult(false);
  }
  return cacheResult(true);
}

function isInsideDocumentFooter(el: Element): boolean {
  const idx = getActiveDomIndex(el);
  if (idx) {
    const info = idx.nodes.get(el);
    if (info) return info.inDocFooter;
  }
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    if (isDocumentLevelFooterElement(cur)) return true;
  }
  return false;
}

function isInsideDocumentFooterOrCompanyAddress(el: Element): boolean {
  const idx = getActiveDomIndex(el);
  if (idx) {
    const info = idx.nodes.get(el);
    if (info?.inDocFooter) return true;
    if (idx.companyAddressSet.size === 0) return false;
    for (let cur: Element | null = el; cur; cur = cur.parentElement) {
      if (idx.companyAddressSet.has(cur)) return true;
    }
    return false;
  }
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    if (isDocumentLevelFooterElement(cur) || isCompanyAddressElement(cur)) return true;
  }
  return false;
}

function isFaxIconElement(el: Element): boolean {
  const idx = getActiveDomIndex(el);
  if (idx) {
    const info = idx.nodes.get(el);
    if (info) return (info.selfMask & BIT_FAX_ICON) !== 0;
  }
  const tag = el.localName;
  if (tag !== 'i' && tag !== 'svg' && tag !== 'img' && tag !== 'span') return false;
  if (tag === 'span' && hasNonWhitespaceElementText(el)) return false;
  return isFaxIconElementAttrs(el);
}

function elementContainsFaxIcon(el: Element): boolean {
  const idx = getActiveDomIndex(el);
  if (idx) {
    const info = idx.nodes.get(el);
    if (info) return ((info.selfMask | info.descMask) & BIT_FAX_ICON) !== 0;
  }
  const standalone = !idx ? getStandaloneDocCache(el) : undefined;
  const cached = standalone?.faxIconSubtreeCache.get(el);
  if (cached !== undefined) return cached;
  let found = isFaxIconElement(el);
  if (!found) {
    const stack: Element[] = [];
    for (let c = el.lastElementChild; c; c = c.previousElementSibling) stack.push(c);
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (isFaxIconElement(cur)) {
        found = true;
        break;
      }
      for (let c = cur.lastElementChild; c; c = c.previousElementSibling) stack.push(c);
    }
  }
  standalone?.faxIconSubtreeCache.set(el, found);
  return found;
}

function findPrecedingDtForDd(dd: Element): Element | null {
  for (let prev = dd.previousElementSibling; prev; prev = prev.previousElementSibling) {
    if (prev.localName === 'dt') return prev;
    if (prev.localName !== 'dd') break;
  }
  return null;
}

/** 获取 `<td>`/`<th>` 的 colspan（缺省 1，限制上界防恶意大数）。 */
function getCellColSpan(cell: Element): number {
  const raw = cell.getAttribute('colspan');
  if (!raw) return 1;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 1 && n <= 20 ? n : 1;
}

/** 表格首行 `<td>` 启发式表头词表（覆盖无 `<thead>`/`<th>` 的普通表格）。 */
const TABLE_HEADER_CELL_KEYWORD_RE =
  /^(?:name|full\s*name|staff|employee|person|contact(?:\s*(?:person|name))?|title|job\s*title|position|role|designation|department|dept\.?|office|division|branch|location|phone(?:\s*(?:number|no\.?))?|tel\.?(?:ephone|efon|[ée]fono|efone)?|t[ée]l\.?|fax(?:\s*(?:number|no\.?|nr\.?))?|telefax|faks|exts?\.?|extension|dw\.?|durchwahl|wew\.?|e-?mail|mail|room|building|address|ansprechpartner|mitarbeiter|funktion|nom|pr[ée]nom|poste|fonction|nombre|nome|cargo|tel[ée]fono|imi[ęe]|nazwisko|stanowisko|ad\s*soyad|yetkili|g[öo]rev|фио|сотрудник|должность|телефон|факс|ชื่อ(?:\s*-\s*(?:สกุล|นามสกุล))?|ตำแหน่ง|โทร(?:ศัพท์)?|แฟกซ์|ต่อ|h[ọo]\s*(?:v[àa]\s*)?t[êe]n|ch[ứu]c\s*v[ụu]|đ[ịi]a\s*ch[ỉi]|đ[ịi][ệe]n\s*tho[ạa]i|m[áa]y\s*l[ẻe]|姓名|职位|职务|电话|传真|分机|邮箱|氏名|役職|電話番号|성명|직책|전화번호)\s*[:：]?$/iu;

function getTableHeaderInfo(table: Element): TableHeaderInfo {
  const idx = getActiveDomIndex(table);
  const cache = idx ? idx.tableHeaderCache : getStandaloneDocCache(table)?.tableHeaderCache;
  const cached = cache?.get(table);
  if (cached) return cached;

  let headerRow: Element | null = null;
  const info = idx?.nodes.get(table);
  const hasThead = info ? (info.descMask & BIT_THEAD) !== 0 : true;
  const hasNestedTable = info ? (info.descMask & BIT_TABLE) !== 0 : true;

  if (hasThead) {
    if (!hasNestedTable) {
      let lastTheadTr: Element | null = null;
      for (let c = table.firstElementChild; c; c = c.nextElementSibling) {
        if (c.localName === 'thead') {
          for (let tr = c.firstElementChild; tr; tr = tr.nextElementSibling) {
            if (tr.localName === 'tr') lastTheadTr = tr;
          }
        }
      }
      if (lastTheadTr) headerRow = lastTheadTr;
    } else {
      const theadRows = Array.from(table.querySelectorAll('thead > tr'));
      if (theadRows.length > 0) headerRow = theadRows[theadRows.length - 1]!;
    }
  }

  if (!headerRow) {
    let firstRow: Element | null = null;
    for (let child = table.firstElementChild; child && !firstRow; child = child.nextElementSibling) {
      if (child.localName === 'tr') {
        firstRow = child;
      } else if (child.localName === 'tbody') {
        for (let tr = child.firstElementChild; tr; tr = tr.nextElementSibling) {
          if (tr.localName === 'tr') {
            firstRow = tr;
            break;
          }
        }
      }
    }
    if (!firstRow) firstRow = table.querySelector('tr');
    if (firstRow) {
      const cells: Element[] = [];
      for (let c = firstRow.firstElementChild; c; c = c.nextElementSibling) {
        if (c.localName === 'th' || c.localName === 'td') cells.push(c);
      }
      if (cells.length >= 2) {
        const hasTh = cells.some((c) => c.localName === 'th');
        if (
          hasTh &&
          !cells.some((c) => /\d{6,}/u.test(getNormTextFullOrCached(c).replace(/\D/gu, '')))
        ) {
          headerRow = firstRow;
        } else {
          let keywordHits = 0;
          let invalid = false;
          for (const c of cells) {
            const t = getNormTextBounded(c, 48);
            if (t === null) {
              invalid = true;
              break;
            }
            if (!t) continue;
            if (/@/u.test(t) || /\d{5,}/u.test(t.replace(/\D/gu, ''))) {
              invalid = true;
              break;
            }
            if (TABLE_HEADER_CELL_KEYWORD_RE.test(t)) keywordHits += 1;
          }
          if (!invalid && keywordHits >= 2) headerRow = firstRow;
        }
      }
    }
  }

  const colHeaders: string[] = [];
  if (headerRow) {
    for (let sib = headerRow.firstElementChild; sib; sib = sib.nextElementSibling) {
      if (sib.localName !== 'th' && sib.localName !== 'td') continue;
      const span = getCellColSpan(sib);
      const txt = getNormTextFullOrCached(sib);
      for (let s = 0; s < span; s += 1) {
        colHeaders.push(txt);
      }
    }
  }

  const result: TableHeaderInfo = { headerRow, colHeaders };
  cache?.set(table, result);
  return result;
}

/** 定位表格表头行：优先 `thead` 末行，其次首个含 `<th>` 的行，最后检查首行全为短无号码表头词的 `<td>` 行。 */
function findTableHeaderRow(table: Element): Element | null {
  return getTableHeaderInfo(table).headerRow;
}

function tableColumnHeaderTextForCell(cell: Element): string {
  const tr = cell.parentElement;
  if (!tr || tr.localName !== 'tr') return '';
  const idx = getActiveDomIndex(cell);
  const cellInfo = idx?.nodes.get(cell);
  const table = cellInfo ? cellInfo.nearestTable : closestByTag(tr, 'table');
  if (!table) return '';
  const headerInfo = getTableHeaderInfo(table);
  if (!headerInfo.headerRow || headerInfo.headerRow === tr) return '';
  let colStart: number;
  if (cellInfo) {
    colStart = cellInfo.colStart;
  } else {
    colStart = 0;
    for (let sib = tr.firstElementChild; sib; sib = sib.nextElementSibling) {
      if (sib === cell) break;
      if (sib.localName === 'td' || sib.localName === 'th') {
        colStart += getCellColSpan(sib);
      }
    }
  }
  return headerInfo.colHeaders[colStart] ?? '';
}

/** 人员/员工目录表格表头列识别（多语种，排除公司/门店/部门名录表）。 */
const STAFF_TABLE_PERSON_COL_RE =
  /^(?:full\s*name|name|staff(?:\s*(?:name|member))?|employee(?:\s*name)?|person(?:\s*name)?|contact\s*(?:person|name)|representative|faculty|teacher|doctor|advisor|agent|member|officer|ansprechpartner(?:in)?|mitarbeiter(?:in)?|vorname|nachname|kontaktperson|sachbearbeiter(?:in)?|nom(?:\s+et\s+pr[ée]nom)?|pr[ée]nom|interlocuteur|collaborateur|personnel|nombre(?:\s+completo)?|nome(?:\s+completo)?|persona|referente|imi[ęe](?:\s+i\s+nazwisko)?|nazwisko|osoba(?:\s+kontaktowa)?|pracownik|ad\s*soyad|ad[ıi](?:\s+soyad[ıi])?|yetkili(?:\s*ki[şs]i)?|personel|фио|ф\.?\s*и\.?\s*о\.?|имя|фамилия|сотрудник|контактное\s+лицо|ชื่อ(?:\s*-\s*(?:สกุล|นามสกุล))?|ผู้ติดต่อ|เจ้าหน้าที่|พนักงาน|h[ọo]\s*(?:v[àa]\s*)?t[êe]n|ng[ươ][ờo]i\s*li[êe]n\s*h[ệe]|nh[âa]n\s*vi[êe]n|姓名|联系人|负责人|员工|氏名|担当者?|성명|이름|담당자?)\s*[:：]?$/iu;

const STAFF_TABLE_ROLE_COL_RE =
  /^(?:(?:job\s*)?title|position|role|designation|rank|grade|funktion|poste|fonction|cargo|funzione|stanowisko|g[öo]rev(?:i)?|[üu]nvan(?:[ıi])?|должность|ตำแหน่ง|ch[ứu]c\s*v[ụu]|职位|职务|役職|직책|직위)\s*[:：]?$/iu;

const COMPANY_OR_BRANCH_TABLE_COL_RE =
  /^(?:company(?:\s*name)?|firm|organization|organisation|business(?:\s*name)?|branch(?:\s*name)?|location|office(?:\s*name)?|department(?:\s*name)?|division|store|shop|clinic|hospital|service(?:\s*name)?|product|abteilung|standort|filiale|niederlassung|sucursal|oficina|sede|[şs]ube|b[öo]l[üu]m|dzia[łl]|отдел|แผนก|สาขา|ph[òo]ng\s*ban|chi\s*nh[áa]nh|公司|企业|部门|门店|支店)\s*[:：]?$/iu;

/** 判断一个 `<table>` 按表头语义是否属于人员/员工目录表格（用于三分法隔离未通过强证据的人名行）。 */
export function isStaffDirectoryTableByHeader(table: Element): boolean {
  const headerInfo = getTableHeaderInfo(table);
  if (headerInfo.isStaffTable !== undefined) return headerInfo.isStaffTable;
  const headerRow = headerInfo.headerRow;
  if (!headerRow) {
    headerInfo.isStaffTable = false;
    return false;
  }
  const headers: string[] = [];
  for (let c = headerRow.firstElementChild; c; c = c.nextElementSibling) {
    if (c.localName !== 'th' && c.localName !== 'td') continue;
    const t = getNormTextFullOrCached(c);
    if (t) headers.push(t);
  }
  if (headers.length < 2) {
    headerInfo.isStaffTable = false;
    return false;
  }
  const hasPersonCol = headers.some((h) => STAFF_TABLE_PERSON_COL_RE.test(h));
  const hasRoleCol = headers.some((h) => STAFF_TABLE_ROLE_COL_RE.test(h));
  let res = false;
  if (hasPersonCol || hasRoleCol) {
    // 若首列明确为「Company Name / Branch / Department」且无显式人员列/职位列，不误判为人员表
    const firstHeader = headers[0]!;
    if (COMPANY_OR_BRANCH_TABLE_COL_RE.test(firstHeader) && !hasPersonCol && !hasRoleCol) {
      res = false;
    } else {
      res = true;
    }
  }
  headerInfo.isStaffTable = res;
  return res;
}

/** 查找同 `<tr>` 内当前 `<td>` 前面最近的有效标签单元格（自动跳过纯冒号/破折号分隔列如 `<td>:</td>`）。 */
function findPrecedingLabelCellForTd(td: Element): Element | null {
  let prev = td.previousElementSibling;
  for (let steps = 0; prev && steps < 2; steps += 1, prev = prev.previousElementSibling) {
    if (prev.localName !== 'td' && prev.localName !== 'th') break;
    const txt = getNormTextBounded(prev, 64);
    if (txt === null) return prev;
    if (!txt && !elementContainsFaxIcon(prev)) continue;
    if (/^[:：\-–—|/.\s]+$/u.test(txt)) continue;
    return prev;
  }
  return null;
}

/**
 * 判断一个 DOM 节点整体是否为传真单元格/传真值子树（B4 + fix3 跨单元格传真根因修复）：
 * 覆盖 `<dl>` 的 `<dt>Fax Number</dt><dd>...</dd>`、表格同行 `<th>/<td>Fax Number</td><td>:</td><td>...</td>`、
 * 表格列头 `<th>Fax Number</th>`（含 `colspan` 与首行 `<td>` 表头）、以及紧跟 `<i class="fa fa-fax">` 或独立传真标签的 `<p>/<div>/<li>`。
 */
export function isFaxElementSubtree(el: Element): boolean {
  const idx = getActiveDomIndex(el);
  const cache = idx ? idx.faxSubtreeCache : getStandaloneDocCache(el)?.faxSubtreeCache;
  const cached = cache?.get(el);
  if (cached !== undefined) return cached;

  const finish = (res: boolean): boolean => {
    cache?.set(el, res);
    return res;
  };

  if (isFaxIconElement(el)) return finish(false);
  const tag = el.localName;
  const cls = (el.getAttribute('class') ?? '').toLowerCase();
  if (/(?:^|[\s_-])(?:tele)?(?:fax|faks)(?:$|[\s_-])/iu.test(cls)) {
    const txt = getNormTextFullOrCached(el);
    if (!COMBINED_TEL_OR_WA_AND_FAX_LABEL_RE.test(txt)) return finish(true);
  }
  if (tag === 'dd') {
    const dt = findPrecedingDtForDd(el);
    if (dt) {
      if (elementContainsFaxIcon(dt)) return finish(true);
      const dtTxt = getNormTextFullOrCached(dt);
      if (dtTxt && hasFaxPhoneLabel(dtTxt) && !COMBINED_TEL_OR_WA_AND_FAX_LABEL_RE.test(dtTxt)) {
        return finish(true);
      }
    }
    return finish(false);
  }
  if (tag === 'td') {
    const prevCell = findPrecedingLabelCellForTd(el);
    if (prevCell) {
      if (elementContainsFaxIcon(prevCell)) return finish(true);
      const prevTxt = getNormTextBounded(prevCell, 48);
      if (
        prevTxt &&
        !/\d{6,}/u.test(prevTxt.replace(/\D/gu, '')) &&
        hasFaxPhoneLabel(prevTxt) &&
        !COMBINED_TEL_OR_WA_AND_FAX_LABEL_RE.test(prevTxt)
      ) {
        return finish(true);
      }
    }
    const colHeader = tableColumnHeaderTextForCell(el);
    if (
      colHeader &&
      hasFaxPhoneLabel(colHeader) &&
      !COMBINED_TEL_OR_WA_AND_FAX_LABEL_RE.test(colHeader)
    ) {
      return finish(true);
    }
    return finish(false);
  }
  if (tag === 'p' || tag === 'div' || tag === 'span' || tag === 'li') {
    const prevEl = el.previousElementSibling;
    if (prevEl && getNormTextBounded(el, 120) !== null) {
      if (isFaxIconElement(prevEl)) return finish(true);
      const prevTxt = getNormTextBounded(prevEl, 48);
      if (
        prevTxt &&
        !/\d{6,}/u.test(prevTxt.replace(/\D/gu, '')) &&
        hasFaxPhoneLabel(prevTxt) &&
        !COMBINED_TEL_OR_WA_AND_FAX_LABEL_RE.test(prevTxt)
      ) {
        return finish(true);
      }
    }
  }
  return finish(false);
}

function elementHasWhatsappHint(el: Element): boolean {
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const attrs = [
      cur.getAttribute('class') ?? '',
      cur.getAttribute('id') ?? '',
      cur.getAttribute('aria-label') ?? '',
      cur.getAttribute('title') ?? '',
      cur.getAttribute('alt') ?? '',
      cur.getAttribute('data-channel') ?? '',
    ].join(' ');
    if (/whatsapp|\bwa[-_]?(?:btn|button|chat|widget|float|link)\b/iu.test(attrs)) return true;
    const tag = cur.localName;
    if (tag === 'a' || tag === 'li' || tag === 'p' || tag === 'div' || tag === 'td' || tag === 'dd') {
      // 若块容器含多个并行链接（如 tel: 与 wa.me 并排在 div.member-contact 内），仅检查当前锚点自身子图标，避免把兄弟 wa.me 污染给 tel:
      if (tag !== 'a' && getDescAnchorCount(cur) > 1) {
        break;
      }
      for (let child = cur.firstElementChild; child; child = child.nextElementSibling) {
        if (child !== el && child.localName === 'a') continue;
        const childAttrs = [
          child.getAttribute('class') ?? '',
          child.getAttribute('id') ?? '',
          child.getAttribute('aria-label') ?? '',
          child.getAttribute('alt') ?? '',
          child.getAttribute('title') ?? '',
          child.getAttribute('src') ?? '',
        ].join(' ');
        if (/whatsapp/iu.test(childAttrs)) return true;
      }
      break;
    }
  }
  return false;
}

function elementIsInFaxContext(el: Element, stopAt?: Element): boolean {
  if (elementContainsFaxIcon(el)) return true;
  // B4 + fix3：一路向上检查到 stopAt，不在中间 `<p>`/`<div>` 提前 break，确保嵌套在 `<td>`/`<dd>` 内的 `<a>` 也能命中跨单元格传真标签！
  let checkedInlineBlock = false;
  for (let cur: Element | null = el; cur && cur !== stopAt; cur = cur.parentElement) {
    if (isFaxElementSubtree(cur)) return true;
    const cls = (cur.getAttribute('class') ?? '').toLowerCase();
    if (cls.includes('fax')) {
      const txt = getNormTextFullOrCached(cur);
      if (!COMBINED_TEL_OR_WA_AND_FAX_LABEL_RE.test(txt)) return true;
    }
    const prevEl = cur.previousElementSibling;
    if (prevEl && !checkedInlineBlock) {
      if (elementContainsFaxIcon(prevEl)) return true;
      const prevElText = getNormTextBounded(prevEl, 48);
      if (
        prevElText &&
        !/\d{6,}/u.test(prevElText.replace(/\D/gu, '')) &&
        hasFaxPhoneLabel(prevElText) &&
        !COMBINED_TEL_OR_WA_AND_FAX_LABEL_RE.test(prevElText)
      ) {
        return true;
      }
    }
    const tag = cur.localName;
    if (!checkedInlineBlock && (tag === 'li' || tag === 'p' || tag === 'div' || tag === 'td' || tag === 'dd' || tag === 'span')) {
      const boundedCur = getNormTextBounded(cur, DEFAULT_DOM_TEXT_CACHE_CAP);
      let before: string;
      if (boundedCur !== null) {
        const elTrim = (getNormTextBounded(el, 128) ?? (el.textContent ?? '').trim()).trim();
        const idx = boundedCur.indexOf(elTrim);
        before = idx > 0 ? boundedCur.slice(Math.max(0, idx - 36), idx) : boundedCur.slice(0, 28);
      } else {
        before = readPrecedingNormContextWithin(el, cur, 36);
      }
      if (hasFaxPhoneLabel(before) && !COMBINED_TEL_OR_WA_AND_FAX_LABEL_RE.test(before)) return true;
      if (tag !== 'span') checkedInlineBlock = true;
    }
    if (tag === 'tr' || tag === 'dl' || tag === 'table' || tag === 'article' || tag === 'section') {
      break;
    }
  }
  const prev = readTrailingTrimmedText(el.previousSibling, 44);
  return Boolean(
    prev &&
      hasFaxPhoneLabel(prev.slice(-36)) &&
      !COMBINED_TEL_OR_WA_AND_FAX_LABEL_RE.test(prev.slice(-44)),
  );
}

/** 检测区域 IM 图标（LINE / WeChat / Zalo / Telegram / Viber / KakaoTalk）并返回对应前导标签。 */
function detectImIconPrefix(el: Element): string | null {
  const tag = el.localName;
  if (tag !== 'i' && tag !== 'svg' && tag !== 'img' && tag !== 'span') return null;
  if (tag === 'span' && hasNonWhitespaceElementText(el)) return null;
  const attrs = [
    el.getAttribute('class') ?? '',
    el.getAttribute('aria-label') ?? '',
    el.getAttribute('alt') ?? '',
    el.getAttribute('title') ?? '',
    el.getAttribute('src') ?? '',
    el.getAttribute('data-icon') ?? '',
    el.getAttribute('data-channel') ?? '',
  ].join(' ');
  if (!attrs.trim()) return null;
  if (/whatsapp/iu.test(attrs)) return ' WhatsApp: ';
  if (/(?:^|[\s_./-])(?:fa|fab|bi|mdi|icon)[-_]?line(?:$|[\s_./-])|\bline[-_]?(?:icon|logo|oa|official)\b/iu.test(attrs)) {
    return ' LINE: ';
  }
  if (/(?:^|[\s_./-])(?:wechat|weixin)(?:$|[\s_./-])|(?:fa|fab|bi|mdi|icon)[-_]?(?:wechat|weixin)/iu.test(attrs)) {
    return ' WeChat: ';
  }
  if (/(?:^|[\s_./-])zalo(?:$|[\s_./-])|(?:fa|fab|bi|mdi|icon)[-_]?zalo/iu.test(attrs)) {
    return ' Zalo: ';
  }
  if (/(?:^|[\s_./-])telegram(?:$|[\s_./-])|(?:fa|fab|bi|mdi|icon)[-_]?telegram/iu.test(attrs)) {
    return ' Telegram: ';
  }
  if (/(?:^|[\s_./-])viber(?:$|[\s_./-])|(?:fa|fab|bi|mdi|icon)[-_]?viber/iu.test(attrs)) {
    return ' Viber: ';
  }
  if (/(?:^|[\s_./-])kakao(?:talk)?(?:$|[\s_./-])|(?:fa|fab|bi|mdi|icon)[-_]?kakao/iu.test(attrs)) {
    return ' KakaoTalk: ';
  }
  return null;
}

/**
 * 跨节点、跨单元格分机识别：给定电话锚点或号码元素，查找紧邻后续节点/兄弟元素/相邻单元格中的分机号
 * （如 `</a> <span>x 3400</span>`、`</a><br>x 3400`、`<td>555-1234</td><td>x 3400</td>`、
 * `<th>Ext.</th>` + `<td>3400</td>`、`<dt>Phone</dt><dd>...</dd><dt>Extension</dt><dd>3400</dd>`）。
 */
function findTrailingExtensionForElement(el: Element, stopAt?: Element): string | undefined {
  const tryExtractFromTrailingText = (raw: string): string | undefined => {
    const firstLine = raw.split(/\r?\n/u)[0]?.slice(0, 36) ?? '';
    const m = TRAILING_EXT_AFTER_TEL_ANCHOR_RE.exec(firstLine);
    if (!m?.[1]) return undefined;
    const norm = normalizeContactPhoneExt(m[1]);
    return norm && !/^0+$/u.test(norm) ? norm : undefined;
  };
  const tryExtractStandalone = (raw: string): string | undefined => {
    const trimmed = raw.replace(/\s+/gu, ' ').trim();
    if (!trimmed || trimmed.length > 36) return undefined;
    const m = STANDALONE_EXT_VALUE_RE.exec(trimmed);
    if (!m?.[1]) return undefined;
    const norm = normalizeContactPhoneExt(m[1]);
    return norm && !/^0+$/u.test(norm) ? norm : undefined;
  };

  // 1) 同父节点内紧随其后的文本节点、<br> 后文本或紧凑行内/块兄弟元素（如 `<span>x 3400</span>`）
  const scanFollowingSiblings = (anchorNode: Element): string | undefined => {
    let steps = 0;
    for (let sib = anchorNode.nextSibling; sib && steps < 4; sib = sib.nextSibling) {
      if (sib.nodeType === 3) {
        const txt = sib.textContent ?? '';
        if (!txt.trim()) continue;
        return tryExtractFromTrailingText(txt);
      }
      if (sib.nodeType === 1) {
        const sibEl = sib as Element;
        if (sibEl.localName === 'br') {
          steps += 1;
          continue;
        }
        const sibTxtBounded = getNormTextBounded(sibEl, 256);
        if (sibTxtBounded === '') {
          steps += 1;
          continue;
        }
        // 若兄弟元素本身是另一条电话链接或含完整号码，则停下
        if (sibEl.localName === 'a' && /^(?:tel|callto):/iu.test(sibEl.getAttribute('href') ?? '')) {
          return undefined;
        }
        if (sibTxtBounded === null) {
          // 超大兄弟块：仅检查前 64 字符是否以分机前缀开头，避免全子树 textContent 扫描
          const prefixTxt = getNormTextBounded(sibEl, 64);
          if (!prefixTxt) return undefined;
          return tryExtractFromTrailingText(prefixTxt);
        }
        if (/\d{6,}/u.test(sibTxtBounded.replace(/\D/gu, ''))) return undefined;
        return tryExtractFromTrailingText(sibTxtBounded);
      }
    }
    return undefined;
  };

  const direct = scanFollowingSiblings(el);
  if (direct) return direct;

  // 2) 若 `el` 被包在紧凑容器（`<span>`/`<p>`/`<div>`）内，检查外层包装的下一个兄弟节点（如 `<div>555-1234</div><div>x 3400</div>`）
  let cur: Element | null = el.parentElement;
  for (let depth = 0; cur && cur !== stopAt && depth < 3; depth += 1, cur = cur.parentElement) {
    const tag = cur.localName;
    if (tag === 'td') {
      const nextTd = cur.nextElementSibling;
      if (nextTd && nextTd.localName === 'td') {
        const nextTxt = getNormTextBounded(nextTd, 36);
        if (nextTxt !== null) {
          const explicitExt = tryExtractStandalone(nextTxt);
          if (explicitExt) return explicitExt;
          const nextColHeader = tableColumnHeaderTextForCell(nextTd);
          if (nextColHeader && EXTENSION_COLUMN_HEADER_RE.test(nextColHeader) && /^[0-9]{1,8}$/u.test(nextTxt)) {
            const norm = normalizeContactPhoneExt(nextTxt);
            if (norm && !/^0+$/u.test(norm)) return norm;
          }
        }
      }
      // 键值表格两行写法：`<tr><th>Phone</th><td>555-1234</td></tr><tr><th>Ext</th><td>3400</td></tr>`
      const tr = cur.parentElement;
      if (tr && tr.localName === 'tr') {
        const nextTr = tr.nextElementSibling;
        if (nextTr && nextTr.localName === 'tr') {
          const nextCells: Element[] = [];
          for (let c = nextTr.firstElementChild; c; c = c.nextElementSibling) {
            if (c.localName === 'th' || c.localName === 'td') nextCells.push(c);
          }
          if (nextCells.length === 2) {
            const kTxt = getNormTextBounded(nextCells[0]!, 40);
            const vTxt = getNormTextBounded(nextCells[1]!, 36);
            if (kTxt && vTxt !== null && EXTENSION_COLUMN_HEADER_RE.test(kTxt)) {
              const explicit = tryExtractStandalone(vTxt);
              if (explicit) return explicit;
              if (/^[0-9]{1,8}$/u.test(vTxt)) {
                const norm = normalizeContactPhoneExt(vTxt);
                if (norm && !/^0+$/u.test(norm)) return norm;
              }
            }
          }
        }
      }
      break;
    }
    if (tag === 'dd') {
      const nextDt = cur.nextElementSibling;
      if (nextDt && nextDt.localName === 'dt') {
        const dtTxt = getNormTextBounded(nextDt, 40);
        const nextDd = nextDt.nextElementSibling;
        if (nextDd && nextDd.localName === 'dd' && dtTxt && EXTENSION_COLUMN_HEADER_RE.test(dtTxt)) {
          const ddTxt = getNormTextBounded(nextDd, 36);
          if (ddTxt !== null) {
            const explicit = tryExtractStandalone(ddTxt);
            if (explicit) return explicit;
            if (/^[0-9]{1,8}$/u.test(ddTxt)) {
              const norm = normalizeContactPhoneExt(ddTxt);
              if (norm && !/^0+$/u.test(norm)) return norm;
            }
          }
        }
      }
      break;
    }
    if (tag === 'span' || tag === 'p' || tag === 'div' || tag === 'li') {
      if (getNormTextBounded(cur, 64) !== null) {
        const fromWrap = scanFollowingSiblings(cur);
        if (fromWrap) return fromWrap;
      }
    }
    if (tag === 'tr' || tag === 'dl' || tag === 'article' || tag === 'section') break;
  }
  return undefined;
}

const BLOCK_LINE_TAGS = new Set([
  'div',
  'p',
  'li',
  'tr',
  'td',
  'th',
  'dt',
  'dd',
  'section',
  'article',
  'header',
  'footer',
  'address',
  'ul',
  'ol',
  'table',
  'dl',
  'nav',
]);

function readElementLines(
  root: Element,
  opts?: {
    includeWhatsappIconHints?: boolean;
    includeFaxAndRowHints?: boolean;
    directInlineOnly?: boolean;
    skipElement?: (el: Element) => boolean;
    maxOutputChars?: number;
  },
): string[] {
  const includeWaHints = Boolean(opts?.includeWhatsappIconHints);
  const includeFaxAndRowHints = Boolean(opts?.includeFaxAndRowHints);
  const directInlineOnly = Boolean(opts?.directInlineOnly);
  const maxOutputChars = opts?.maxOutputChars;
  const activeIdx = getActiveDomIndex(root);
  const budget = activeIdx?.budget;

  if (includeFaxAndRowHints && isFaxElementSubtree(root)) {
    return [];
  }

  const parts: string[] = [];
  const boundedLines: string[] = [];
  const curLineParts: string[] = [];
  let curLineRawLen = 0;
  let nextMidlineCheckAt = (maxOutputChars ?? 0) + 2048;
  let emittedBoundedLen = 0;
  let abortedOverflow = false;

  const flushBoundedLine = () => {
    if (curLineParts.length === 0) return;
    const raw = curLineParts.length === 1 ? curLineParts[0]! : curLineParts.join('');
    curLineParts.length = 0;
    curLineRawLen = 0;
    nextMidlineCheckAt = (maxOutputChars ?? 0) + 2048;
    const norm = decodeHtmlEntities(raw).normalize('NFKC').replace(/\s+/gu, ' ').trim();
    if (!norm) return;
    emittedBoundedLen += (boundedLines.length > 0 ? 1 : 0) + norm.length;
    boundedLines.push(norm);
    if (maxOutputChars !== undefined && emittedBoundedLen > maxOutputChars) {
      abortedOverflow = true;
    }
  };

  const pushPart = (str: string) => {
    if (!str || abortedOverflow) return;
    if (maxOutputChars === undefined) {
      parts.push(str);
      return;
    }
    if (str === '\n') {
      flushBoundedLine();
      return;
    }
    if (str.includes('\n')) {
      const segs = str.split(/\r?\n/u);
      for (let i = 0; i < segs.length; i += 1) {
        if (abortedOverflow) return;
        const seg = segs[i]!;
        if (seg) {
          curLineParts.push(seg);
          curLineRawLen += seg.length;
        }
        if (i + 1 < segs.length) {
          flushBoundedLine();
        }
      }
    } else {
      curLineParts.push(str);
      curLineRawLen += str.length;
    }
    if (!abortedOverflow && curLineRawLen >= nextMidlineCheckAt) {
      const tentativeRaw = curLineParts.length === 1 ? curLineParts[0]! : curLineParts.join('');
      const tentativeNormLen = decodeHtmlEntities(tentativeRaw)
        .normalize('NFKC')
        .replace(/\s+/gu, ' ')
        .trim().length;
      if (emittedBoundedLen + (boundedLines.length > 0 ? 1 : 0) + tentativeNormLen > maxOutputChars + 64) {
        abortedOverflow = true;
      } else {
        nextMidlineCheckAt = curLineRawLen + 2048;
      }
    }
  };

  if (includeWaHints) {
    const rootAttrs = [
      root.getAttribute('class') ?? '',
      root.getAttribute('aria-label') ?? '',
      root.getAttribute('data-channel') ?? '',
    ].join(' ');
    if (/(?:^|[\s_-])whatsapp(?:$|[\s_-])/iu.test(rootAttrs)) {
      pushPart('WhatsApp: ');
    }
  }
  if (includeFaxAndRowHints) {
    if (root.localName === 'dd') {
      const dt = findPrecedingDtForDd(root);
      const dtText = getNormTextBounded(dt, 40);
      if (dtText) {
        pushPart(`${dtText}: `);
      }
    } else if (root.localName === 'td') {
      const prevCell = findPrecedingLabelCellForTd(root);
      if (prevCell) {
        const prevTxt = getNormTextBounded(prevCell, 40);
        if (prevTxt && !/\d{6,}/u.test(prevTxt.replace(/\D/gu, ''))) {
          pushPart(`${prevTxt}: `);
        }
      }
    }
  }

  const walk = (node: Node, isRoot = false, suppressLeadingBlockBreak = false) => {
    if (abortedOverflow) return;
    if (node.nodeType === 3) {
      const txt = node.textContent ?? '';
      if (txt) pushPart(txt);
      return;
    }
    if (node.nodeType !== 1) return;
    if (budget) budget.tick('read_element_lines');
    const el = node as Element;
    const tag = el.localName;
    if (SKIP_DOM_TAGS.has(tag)) return;
    if (!isRoot && opts?.skipElement?.(el)) return;
    if (includeFaxAndRowHints && !isRoot && isFaxIconElement(el)) {
      pushPart(' Fax: ');
      if (tag === 'svg' || tag === 'img' || tag === 'i') return;
    }
    if (includeFaxAndRowHints && !isRoot && isFaxElementSubtree(el)) return;
    if (tag === 'br') {
      pushPart('\n');
      return;
    }
    if (includeWaHints && !isRoot) {
      const imHint = detectImIconPrefix(el);
      if (imHint) {
        pushPart(imHint);
        if (tag === 'svg' || tag === 'img' || tag === 'i') return;
      }
    }
    if (includeWaHints && !isRoot && tag === 'a') {
      const aWaAttrs = [
        el.getAttribute('aria-label') ?? '',
        el.getAttribute('title') ?? '',
        el.getAttribute('data-id') ?? '',
        el.getAttribute('data-channel') ?? '',
      ].join(' ');
      if (/whatsapp/iu.test(aWaAttrs)) {
        pushPart(' WhatsApp: ');
      }
    }
    const isBlock = BLOCK_LINE_TAGS.has(tag) || isHeadingTagName(tag);
    if (!isRoot && directInlineOnly && isBlock) {
      pushPart('\n');
      return;
    }
    // B4 + fix3：在传真/行上下文模式下，把 `<dt>/<dd>` 与同行 `<th>/<td>` 保留为同一逻辑行，
    // 跳过已识别传真子树，并把跨单元格分机列（`<td>x 3400</td>` 或 `<th>Ext.</th>` 下的 `<td>3400</td>`）无缝并入同一行。
    if (includeFaxAndRowHints && !isRoot) {
      if (tag === 'dt') {
        pushPart('\n');
        for (let child = el.firstChild; child && !abortedOverflow; child = child.nextSibling) {
          walk(child, false, true);
        }
        const nextSib = el.nextElementSibling;
        if (nextSib && nextSib.localName === 'dd') {
          pushPart(': ');
        } else {
          pushPart('\n');
        }
        return;
      }
      if (tag === 'dd') {
        const prevSib = el.previousElementSibling;
        if (prevSib && prevSib.localName === 'dd') {
          const dt = findPrecedingDtForDd(el);
          const dtText = getNormTextBounded(dt, 40);
          pushPart('\n');
          if (dtText) pushPart(`${dtText}: `);
        }
        let firstChild = true;
        for (let child = el.firstChild; child && !abortedOverflow; child = child.nextSibling) {
          walk(child, false, firstChild);
          if (child.nodeType === 1 || (child.nodeType === 3 && (child.textContent ?? '').trim())) {
            firstChild = false;
          }
        }
        pushPart('\n');
        return;
      }
      if (tag === 'td' || tag === 'th') {
        if (!hasNonWhitespaceElementText(el)) return;
        const ownTxtShort = getNormTextBounded(el, 48);
        const colHeader = tag === 'td' ? tableColumnHeaderTextForCell(el) : '';
        // 跨单元格分机无缝衔接：如 `<td>(555) 123-4567</td><td>x 3400</td>` 或 `<th>Ext.</th>` + `<td>3400</td>`
        if (tag === 'td' && ownTxtShort && STANDALONE_EXT_VALUE_RE.test(ownTxtShort)) {
          pushPart(` ${ownTxtShort}`);
          return;
        }
        if (
          tag === 'td' &&
          colHeader &&
          EXTENSION_COLUMN_HEADER_RE.test(colHeader) &&
          ownTxtShort !== null &&
          /^[0-9]{1,8}$/u.test(ownTxtShort)
        ) {
          pushPart(` ext. ${ownTxtShort}`);
          return;
        }
        const prevCell = el.previousElementSibling;
        if (prevCell && (prevCell.localName === 'td' || prevCell.localName === 'th')) {
          if (ownTxtShort !== null && /^[:：\-–—]+$/u.test(ownTxtShort)) {
            return;
          }
          const prevTxt = getNormTextBounded(prevCell, 40);
          if (prevTxt && !/\d{6,}/u.test(prevTxt.replace(/\D/gu, ''))) {
            pushPart(': ');
          } else {
            pushPart(' | ');
          }
        }
        let firstChild = true;
        for (let child = el.firstChild; child && !abortedOverflow; child = child.nextSibling) {
          walk(child, false, firstChild);
          if (child.nodeType === 1 || (child.nodeType === 3 && (child.textContent ?? '').trim())) {
            firstChild = false;
          }
        }
        return;
      }
    }

    if (isBlock && !isRoot && !suppressLeadingBlockBreak) pushPart('\n');
    for (let child = el.firstChild; child && !abortedOverflow; child = child.nextSibling) {
      walk(child, false, false);
    }
    if (isBlock && !isRoot) pushPart('\n');
  };
  walk(root, true, true);
  if (maxOutputChars !== undefined) {
    if (abortedOverflow) return [];
    flushBoundedLine();
    return abortedOverflow ? [] : boundedLines;
  }
  return parts
    .join('')
    .split(/\r?\n/u)
    .map((line) => decodeHtmlEntities(line).normalize('NFKC').replace(/\s+/gu, ' ').trim())
    .filter(Boolean);
}

/** 裸社媒/IM 域名前缀（缺 `https://` 时在 `resolveHrefSafe` 自动补全，防被误解析为站内相对路径）。 */
const SCHEMELESS_SOCIAL_HOST_RE =
  /^(?:www\.|(?:[a-z]{2}(?:-[a-z]{2})?\.)?(?:facebook\.com|fb\.com|fb\.me|m\.me|instagram\.com|instagr\.am|linkedin\.com|xing\.com|x\.com|twitter\.com|youtube\.com|tiktok\.com|vk\.com|t\.me|telegram\.me|telegram\.dog|wa\.me|api\.whatsapp\.com|web\.whatsapp\.com|line\.me|page\.line\.me|liff\.line\.me|lin\.ee|zalo\.me|oa\.zalo\.me|chat\.zalo\.me|pf\.kakao\.com|open\.kakao\.com|plus\.kakao\.com|invite\.viber\.com|chats\.viber\.com|vb\.me)\/)/iu;

function resolveHrefSafe(rawHref: string | null, pageUrl: string): string | null {
  if (!rawHref) return null;
  let trimmed = rawHref.trim();
  if (!trimmed || trimmed.startsWith('#') || /^(?:javascript|data|blob):/iu.test(trimmed)) {
    return null;
  }
  if (/^(?:mailto|tel|whatsapp|tg|viber|weixin|line):/iu.test(trimmed)) {
    return trimmed;
  }
  if (!/^[a-z][a-z0-9+.-]*:/iu.test(trimmed) && !trimmed.startsWith('//') && SCHEMELESS_SOCIAL_HOST_RE.test(trimmed)) {
    trimmed = `https://${trimmed}`;
  }
  try {
    return new URL(trimmed, pageUrl).href;
  } catch {
    return null;
  }
}

function extractLocalLabelForAnchor(anchor: Element, container: Element | null): string {
  const parts: string[] = [];
  const aria = anchor.getAttribute('aria-label');
  const title = anchor.getAttribute('title');
  const cls = anchor.getAttribute('class');
  if (aria) parts.push(aria);
  if (title) parts.push(title);
  if (cls) parts.push(cls);

  const prev = readTrailingTrimmedText(anchor.previousSibling, 36);
  const prevEl = anchor.previousElementSibling;
  let prevElText = '';
  if (prevEl && prevEl.localName !== 'a') {
    const prevNorm = getNormTextBounded(prevEl, 40);
    if (prevNorm) {
      const candidate =
        getRawTextLenBounded(prevEl, 120) <= 120 ? (prevEl.textContent ?? '').trim() : prevNorm;
      if (candidate && candidate.length <= 40) prevElText = candidate;
    }
  }

  let parentText: string | null = null;
  if (
    anchor.parentElement &&
    anchor.parentElement !== container &&
    getDescAnchorCount(anchor.parentElement) <= 1
  ) {
    parentText = getNormTextBounded(anchor.parentElement, 90);
  }
  const parentNormLow = parentText ? parentText.toLowerCase() : '';
  if (prev && (!parentNormLow || !parentNormLow.includes(prev.toLowerCase()))) {
    parts.push(prev);
  }
  if (prevElText && (!parentNormLow || !parentNormLow.includes(prevElText.toLowerCase()))) {
    parts.push(prevElText);
  }
  if (parentText !== null) parts.push(parentText);
  const ownText = getNormTextBounded(anchor, 60);
  if (ownText !== null && (!parentNormLow || !parentNormLow.includes(ownText.toLowerCase()))) {
    parts.push(ownText);
  }
  return parts.join(' ');
}

const TEAM_OR_CONTACT_PAGE_PATH_RE =
  /(?:^|\/)(?:team|our-team|people|staff|leadership|management|executive|board|about(?:-us)?|who-we-are|contact(?:-us)?|kontakt|ansprechpartner|uber-uns|ueber-uns|impressum|imprint|equipo|quienes-somos|contacto|equipe|qui-sommes-nous|chi-siamo|contatti|contato|sobre-nos|iletisim|hakkimizda|o-nas|o-kompanii)(?:\/|$|\.)/iu;

const ARTICLE_OR_BLOG_PAGE_PATH_RE =
  /(?:^|\/)(?:blog|news|articles?|posts?|press|magazine|journal|insights?|stories|author|tag|category|aktuelles|ratgeber|magazin)(?:\/|$)/iu;

/** 通用 Schema.org 组织/机构/企业/学校/医院/政府/商业实体类型判定（避免遗漏数百种 LocalBusiness/Organization 子类型）。 */
const JSONLD_NON_ORG_TYPES = new Set([
  'person',
  'article',
  'newsarticle',
  'blogposting',
  'webpage',
  'website',
  'aboutpage',
  'contactpage',
  'collectionpage',
  'itempage',
  'searchresultspage',
  'breadcrumblist',
  'listitem',
  'product',
  'offer',
  'aggregateoffer',
  'review',
  'aggregaterating',
  'event',
  'faqpage',
  'question',
  'answer',
  'howto',
  'videoobject',
  'imageobject',
  'postaladdress',
  'geocoordinates',
  'openinghoursspecification',
  'searchaction',
  'readaction',
  'jobposting',
  'creativework',
]);

function isJsonLdOrganizationType(rawType: string): boolean {
  const t = rawType.toLowerCase().replace(/^https?:\/\/schema\.org\//iu, '');
  if (!t || JSONLD_NON_ORG_TYPES.has(t)) return false;
  return /(?:organization|business|corporation|company|store|shop|service|agency|clinic|hospital|school|university|college|hotel|motel|resort|restaurant|bakery|cafe|dealer|contractor|office|government|ngo|library|museum|salon|spa|bank|insur|attorney|lawyer|dentist|physician|pharmacy|manufacturer|wholesaler|airline|publisher|club|studio|center|centre|institute|foundation|association|authority|municipality|cityhall|courthouse|plumber|electrician|locksmith|florist|roofing|moving|hvac|optician|veterinary|nursinghome|civicstructure)$/iu.test(
    t,
  );
}

const JSONLD_ORG_PERSON_REL_KEYS = new Set([
  'employee',
  'employees',
  'founder',
  'founders',
  'member',
  'members',
  'contactpoint',
  'contactpoints',
  'director',
  'directors',
  'boardmember',
]);

const JSONLD_AUTHOR_REL_KEYS = new Set(['author', 'creator', 'editor', 'contributor']);

function isTeamOrContactPageUrl(
  pageUrl: string,
  pageKind?: StructuredHtmlContactExtractionInput['pageKind'],
): boolean {
  if (pageKind === 'team_page' || pageKind === 'contact_page' || pageKind === 'impressum') {
    return true;
  }
  try {
    const pathname = decodeURIComponent(new URL(pageUrl).pathname);
    if (ARTICLE_OR_BLOG_PAGE_PATH_RE.test(pathname)) return false;
    return TEAM_OR_CONTACT_PAGE_PATH_RE.test(pathname);
  } catch {
    return false;
  }
}

function asJsonLdRecords(value: unknown): Record<string, unknown>[] {
  return (Array.isArray(value) ? value : [value]).filter(
    (entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object' && !Array.isArray(entry),
  );
}

function jsonLdTypes(node: Record<string, unknown>): string[] {
  const raw = node['@type'];
  if (typeof raw === 'string') return [raw.toLowerCase()];
  if (Array.isArray(raw)) {
    return raw.filter((v): v is string => typeof v === 'string').map((v) => v.toLowerCase());
  }
  return [];
}

interface CollectedJsonLdGraph {
  readonly rootEntities: ReadonlySet<Record<string, unknown>>;
  readonly allNodes: Record<string, unknown>[];
  readonly eligiblePersonNodes: Record<string, unknown>[];
  readonly orgAffiliatedPersonNodes: ReadonlySet<Record<string, unknown>>;
  readonly orgAndContactPointNodes: Record<string, unknown>[];
  readonly websiteSameAsNodes: Record<string, unknown>[];
}

function collectJsonLdGraphFromDocument(
  document: Document,
  pageUrl: string,
  pageKind?: StructuredHtmlContactExtractionInput['pageKind'],
  precomputedScripts?: readonly Element[],
): CollectedJsonLdGraph {
  const allNodes: Record<string, unknown>[] = [];
  const rootEntities = new Set<Record<string, unknown>>();
  const orgAffiliatedNodes = new Set<Record<string, unknown>>();
  const orgAffiliatedIds = new Set<string>();
  const authorReferencedNodes = new Set<Record<string, unknown>>();
  const authorReferencedIds = new Set<string>();
  const visited = new Set<object>();

  const recordRefTarget = (
    target: unknown,
    nodeSet: Set<Record<string, unknown>>,
    idSet: Set<string>,
  ) => {
    if (!target) return;
    if (typeof target === 'string') {
      const trimmed = target.trim();
      if (trimmed) idSet.add(trimmed);
      return;
    }
    if (Array.isArray(target)) {
      for (const item of target) recordRefTarget(item, nodeSet, idSet);
      return;
    }
    if (typeof target === 'object') {
      const rec = target as Record<string, unknown>;
      nodeSet.add(rec);
      if (typeof rec['@id'] === 'string' && rec['@id'].trim()) {
        idSet.add(rec['@id'].trim());
      }
    }
  };

  const pushNode = (node: unknown, depth = 0, root = false) => {
    if (depth > 8 || !node || allNodes.length >= 250) return;
    if (Array.isArray(node)) {
      for (const item of node) pushNode(item, depth + 1, root);
      return;
    }
    if (typeof node !== 'object') return;
    if (visited.has(node)) return;
    visited.add(node);
    const rec = node as Record<string, unknown>;
    allNodes.push(rec);
    if (root) rootEntities.add(rec);

    const types = jsonLdTypes(rec);
    const isOrgNode = types.some((t) => isJsonLdOrganizationType(t));
    const isContactPointNode = types.includes('contactpoint');

    if (Array.isArray(rec['@graph'])) pushNode(rec['@graph'], depth + 1, root);
    for (const [k, v] of Object.entries(rec)) {
      if (!v || typeof v !== 'object') continue;
      const lowerKey = k.toLowerCase();
      if ((isOrgNode || isContactPointNode) && JSONLD_ORG_PERSON_REL_KEYS.has(lowerKey)) {
        recordRefTarget(v, orgAffiliatedNodes, orgAffiliatedIds);
      }
      if (JSONLD_AUTHOR_REL_KEYS.has(lowerKey)) {
        recordRefTarget(v, authorReferencedNodes, authorReferencedIds);
      }
      if (
        lowerKey === '@graph' ||
        JSONLD_ORG_PERSON_REL_KEYS.has(lowerKey) ||
        JSONLD_AUTHOR_REL_KEYS.has(lowerKey) ||
        lowerKey === 'mainentity' ||
        lowerKey === 'about' ||
        lowerKey === 'publisher' ||
        lowerKey === 'department' ||
        lowerKey === 'suborganization' ||
        lowerKey === 'parentorganization' ||
        lowerKey === 'provider' ||
        lowerKey === 'sourceorganization'
      ) {
        pushNode(v, depth + 1);
      }
    }
  };

  const scripts =
    precomputedScripts ?? Array.from(document.querySelectorAll('script[type="application/ld+json"]'));
  for (const script of scripts) {
    const raw = script.textContent?.trim();
    if (!raw || raw.length > 250_000) continue;
    try {
      pushNode(JSON.parse(raw), 0, true);
    } catch {
      // 忽略非法 JSON-LD
    }
  }

  const pageIsTeamOrContact = isTeamOrContactPageUrl(pageUrl, pageKind);
  const eligiblePersonNodes: Record<string, unknown>[] = [];
  const orgAffiliatedPersonNodes = new Set<Record<string, unknown>>();
  const orgAndContactPointNodes: Record<string, unknown>[] = [];
  const websiteSameAsNodes: Record<string, unknown>[] = [];

  for (const node of allNodes) {
    const types = jsonLdTypes(node);
    const isOrg = types.some((t) => isJsonLdOrganizationType(t));
    const isContactPoint = types.includes('contactpoint');
    const isPerson = types.includes('person');
    const isWebSite = types.includes('website');

    if (isOrg || (isContactPoint && !isPerson)) {
      orgAndContactPointNodes.push(node);
    } else if (isWebSite && !isPerson) {
      websiteSameAsNodes.push(node);
    }
    if (isPerson) {
      const nodeId = typeof node['@id'] === 'string' ? node['@id'].trim() : '';
      const nodeUrl = typeof node.url === 'string' ? node.url.trim() : '';
      const isOrgAffiliated =
        isContactPoint ||
        orgAffiliatedNodes.has(node) ||
        Boolean(nodeId && orgAffiliatedIds.has(nodeId));
      const isAuthorOnly =
        authorReferencedNodes.has(node) ||
        Boolean(nodeId && authorReferencedIds.has(nodeId)) ||
        /\/author\//iu.test(nodeUrl) ||
        /\/author\//iu.test(nodeId);
      // M5：仅当作为 Organization 的 employee/founder/member 或 ContactPoint 出现，
      // 或位于团队/联系页且并非仅作为文章 author 出现时才建人。
      if (isOrgAffiliated || (!isAuthorOnly && pageIsTeamOrContact)) {
        eligiblePersonNodes.push(node);
        if (isOrgAffiliated) orgAffiliatedPersonNodes.add(node);
      }
    }
  }

  return {
    allNodes,
    rootEntities,
    eligiblePersonNodes,
    orgAffiliatedPersonNodes,
    orgAndContactPointNodes,
    websiteSameAsNodes,
  };
}

/** M5 共享入口（供 `website-personal-email.ts` 复用，阻止博客文章 author JSON-LD 误建在职员工）。 */
export function extractEligibleJsonLdPersonNodesFromHtml(
  html: string,
  pageUrl: string,
  pageKind?: StructuredHtmlContactExtractionInput['pageKind'],
): Record<string, unknown>[] {
  if (!html || !html.toLowerCase().includes('ld+json')) return [];
  const bounded =
    html.length > MAX_HTML_SCAN_CHARS ? html.slice(0, MAX_HTML_SCAN_CHARS) : html;
  const document = parseHtmlDocumentSafe(bounded, pageUrl, html.length);
  if (!document) return [];
  try {
    return collectJsonLdGraphFromDocument(document, pageUrl, pageKind).eligiblePersonNodes;
  } catch (err) {
    logExtractorSafetyAbort('runtime_error', {
      host: sanitizeHostForLog(pageUrl),
      htmlChars: html.length,
      errorName: err instanceof Error ? err.name : 'UnknownError',
    });
    return [];
  }
}

function stringListFromUnknown(raw: unknown): string[] {
  if (typeof raw === 'string') return raw.trim() ? [raw.trim()] : [];
  if (Array.isArray(raw)) {
    return raw
      .filter((v): v is string => typeof v === 'string' && v.trim().length > 0)
      .map((v) => v.trim());
  }
  return [];
}

// ---------------------------------------------------------------------------
// 5. 阶段一：结构化人员卡片抽取（JSON-LD Person + DOM 人员块）
// ---------------------------------------------------------------------------

interface CardPhoneCandidate {
  readonly parsed: ParsedPhoneMetadata;
  readonly isSwitchboard: boolean;
  readonly isDirectOrMobile: boolean;
  readonly labelContext: string;
}

interface CardWhatsappCandidate {
  readonly value: string;
  readonly isCompanyLabeled: boolean;
}

function isGermanDashZeroSwitchboard(rawText: string, parsed: ParsedPhoneMetadata): boolean {
  if (parsed.phoneExt) return false;
  if (parsed.phoneType !== 'landline') return false;
  const isDach =
    parsed.country === 'DE' ||
    parsed.country === 'AT' ||
    parsed.country === 'CH' ||
    parsed.e164.startsWith('+49') ||
    parsed.e164.startsWith('+43') ||
    parsed.e164.startsWith('+41');
  if (!isDach) return false;
  return /(?:[-–—/]\s*0)\s*$/u.test(rawText.trim());
}

function isCompanyLabeledWhatsappText(rawLabel: string): boolean {
  if (!rawLabel) return false;
  const stripped = rawLabel.replace(STRIP_PERSON_ROLE_FOR_WA_LABEL_RE, ' ');
  return CARD_COMPANY_WHATSAPP_LABEL_RE.test(stripped);
}

function extractOwnWhatsappLabelForAnchor(anchor: Element, stopAt?: Element): string {
  const parts: string[] = [];
  const ownText = getNormTextBounded(anchor, 60);
  if (ownText) parts.push(ownText);
  const aria = anchor.getAttribute('aria-label');
  const title = anchor.getAttribute('title');
  if (aria) parts.push(aria);
  if (title) parts.push(title);
  const prev = readTrailingTrimmedText(anchor.previousSibling, 36);
  if (prev) parts.push(prev);
  const prevEl = anchor.previousElementSibling;
  if (prevEl && prevEl.localName !== 'a' && !isHeadingTagName(prevEl.localName)) {
    const prevElText = getNormTextBounded(prevEl, 40);
    if (prevElText) parts.push(prevElText);
  }
  const parent = anchor.parentElement;
  if (
    parent &&
    parent !== stopAt &&
    (parent.localName === 'p' || parent.localName === 'li' || parent.localName === 'td' || parent.localName === 'dd' || parent.localName === 'span') &&
    getDescAnchorCount(parent) <= 1
  ) {
    const parentText = getNormTextBounded(parent, 80);
    if (parentText !== null) parts.push(parentText);
  }
  return parts.join(' ');
}

function collectAcrossRootsFast(
  roots: readonly Element[],
  predicate: (el: Element) => boolean,
  requiredSubMask = 0,
): Element[] {
  const out: Element[] = [];
  const seen = new Set<Element>();
  const idx = roots.length > 0 ? getActiveDomIndex(roots[0]) : undefined;
  for (const root of roots) {
    if (requiredSubMask !== 0 && idx) {
      const info = idx.nodes.get(root);
      if (info && ((info.selfMask | info.descMask) & requiredSubMask) === 0) continue;
    }
    const stack: Element[] = [root];
    while (stack.length > 0) {
      const cur = stack.pop()!;
      if (seen.has(cur)) continue;
      seen.add(cur);
      if (predicate(cur)) out.push(cur);
      if (requiredSubMask !== 0 && idx) {
        const cInfo = idx.nodes.get(cur);
        if (cInfo && (cInfo.descMask & requiredSubMask) === 0) continue;
      }
      for (let c = cur.lastElementChild; c; c = c.previousElementSibling) {
        stack.push(c);
      }
    }
  }
  return out;
}

function findFirstDescendantFast(
  root: Element,
  predicate: (el: Element) => boolean,
  requiredSubMask = 0,
): Element | null {
  const idx = getActiveDomIndex(root);
  if (requiredSubMask !== 0 && idx) {
    const info = idx.nodes.get(root);
    if (info && (info.descMask & requiredSubMask) === 0) return null;
  }
  const stack: Element[] = [];
  for (let c = root.lastElementChild; c; c = c.previousElementSibling) stack.push(c);
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (predicate(cur)) return cur;
    if (requiredSubMask !== 0 && idx) {
      const cInfo = idx.nodes.get(cur);
      if (cInfo && (cInfo.descMask & requiredSubMask) === 0) continue;
    }
    for (let c = cur.lastElementChild; c; c = c.previousElementSibling) stack.push(c);
  }
  return null;
}

function collectDescendantsFast(
  root: Element,
  predicate: (el: Element) => boolean,
  requiredSubMask = 0,
): Element[] {
  const idx = getActiveDomIndex(root);
  if (requiredSubMask !== 0 && idx) {
    const info = idx.nodes.get(root);
    if (info && (info.descMask & requiredSubMask) === 0) return [];
  }
  const out: Element[] = [];
  const stack: Element[] = [];
  for (let c = root.lastElementChild; c; c = c.previousElementSibling) stack.push(c);
  while (stack.length > 0) {
    const cur = stack.pop()!;
    if (predicate(cur)) out.push(cur);
    if (requiredSubMask !== 0 && idx) {
      const cInfo = idx.nodes.get(cur);
      if (cInfo && (cInfo.descMask & requiredSubMask) === 0) continue;
    }
    for (let c = cur.lastElementChild; c; c = c.previousElementSibling) stack.push(c);
  }
  return out;
}

function isAnchorWithHref(el: Element): boolean {
  return el.localName === 'a' && el.getAttribute('href') !== null;
}

function isMailtoAnchor(el: Element): boolean {
  if (el.localName !== 'a') return false;
  const href = el.getAttribute('href');
  return href !== null && (href.startsWith('mailto:') || href.startsWith('MAILTO:'));
}

function hasCfEmailAttr(el: Element): boolean {
  return el.getAttribute('data-cfemail') !== null;
}

function isNameSelectorEl(el: Element): boolean {
  const tag = el.localName;
  if (
    isHeadingTagName(tag) ||
    tag === 'strong' ||
    tag === 'b' ||
    tag === 'dt' ||
    el.getAttribute('itemprop') === 'name'
  ) {
    return true;
  }
  const cls = el.getAttribute('class') ?? '';
  return cls !== '' && (hasCssClassToken(cls, 'name') || hasCssClassToken(cls, 'fn') || cls.includes('name'));
}

function isTitleSelectorEl(el: Element): boolean {
  if (el.getAttribute('itemprop') === 'jobTitle') return true;
  const cls = el.getAttribute('class') ?? '';
  return (
    cls !== '' &&
    (cls.includes('title') ||
      cls.includes('role') ||
      cls.includes('position') ||
      cls.includes('funktion'))
  );
}

function isLeadingHeadingTag(el: Element): boolean {
  const tag = el.localName;
  return isHeadingTagName(tag) || tag === 'strong' || tag === 'b' || tag === 'dt';
}

function readLinesAcrossRoots(
  roots: readonly Element[],
  opts?: Parameters<typeof readElementLines>[1],
): string[] {
  const out: string[] = [];
  for (const root of roots) {
    out.push(...readElementLines(root, opts));
  }
  return out;
}

/** 判断一个子块是否以非人名部门/热线/客服标题开头且自身携带联系方式（B1 防把热线挂给同容器销售）。 */
function isNonPersonHeadingContactSubBlock(
  sub: Element,
  companyNorm: string | null,
): boolean {
  const tag = sub.localName;
  if (!SUBBLOCK_TAGS.has(tag)) return false;
  const rawText = getNormTextBounded(sub, 260);
  if (!rawText) return false;
  if (!cardHasDirectContactChannel(sub, rawText)) return false;

  const leadingHeading = findFirstDescendantFast(sub, isLeadingHeadingTag, BIT_HEADING_EL);
  if (!leadingHeading) return false;
  // 标题必须位于子块靠前位置
  const headingText = getNormTextBounded(leadingHeading, 64);
  if (!headingText || headingText.length < 2) return false;
  if (!rawText.startsWith(headingText)) return false;
  // 若该标题本身是合法自然人名、称谓+姓或 CJK 人名，则不是非人名部门标题
  if (validateCardPersonName(headingText, companyNorm)) return false;
  if (HONORIFIC_SURNAME_RE.test(headingText) || isLikelyCjkPersonName(headingText)) return false;
  // 若该标题只是字段标签（如 "Telefon:"、"Phone:"、"Direct:"、"Mobile:"、"WhatsApp:"），不是独立部门/实体标题
  if (NON_PERSON_COLON_PREFIX_RE.test(headingText) || /^(?:tel\.?|phone|telefon|direct|mobile|cell|fax|e-?mail|whatsapp)\s*[:：.]?$/iu.test(headingText)) {
    return false;
  }
  return (
    NON_PERSON_ENTITY_HEADING_RE.test(headingText) ||
    CORPORATE_LEGAL_SUFFIX_RE.test(headingText)
  );
}

/** 表格单行内出现常见职能/部门单元格时，视作存在岗位/角色上下文（兼容 `<tr><td>Einkauf</td><td>Markus Weber</td>...`）。 */
const TABLE_ROW_FUNCTIONAL_DEPT_RE =
  /^(?:einkauf|vertrieb|verkauf|gesch[äa]ftsleitung|buchhaltung|personal|technik|service|support|export|import|purchasing|procurement|sales|marketing|management|administration|finance|accounting|logistics|operations|engineering|ventas|compras|comercial|direction|achats|ventes|acquisti|vendite|sprzeda[żz]|zakupy|handel|sat[ıi][şs]|sat[ıi]nalma)$/iu;

function hasTableRowFunctionalRoleCell(tr: Element): boolean {
  const cells = collectDescendantsFast(tr, (el) => el.localName === 'td' || el.localName === 'th');
  for (const cell of cells) {
    const txt = getNormTextBounded(cell, 40);
    if (txt && TABLE_ROW_FUNCTIONAL_DEPT_RE.test(txt)) {
      return true;
    }
  }
  return false;
}

/** 检测 DOM 节点是否处于按钮或明确非人名字段（Ciudad/City/Category/Address/Fax 等）上下文内。 */
function isElementInsideNonPersonField(el: Element, stopRoots?: ReadonlySet<Element>): boolean {
  // schema.org Person / hCard 显式语义姓名或职位节点绝不因容器类名（如 TYPO3 `address-title`）被跳过
  if (detectStructuredNameSource(el) !== null || el.getAttribute('itemprop') === 'jobTitle') {
    return false;
  }
  for (let cur: Element | null = el; cur; cur = cur.parentElement) {
    const cTag = cur.localName;
    if (cTag === 'button' || cur.getAttribute('role') === 'button') return true;
    if (cTag === 'a') {
      const h = cur.getAttribute('href');
      if (h && (h.startsWith('mailto:') || h.startsWith('tel:'))) return true;
    }
  }
  const ownCls = `${el.getAttribute('class') ?? ''} ${el.getAttribute('id') ?? ''}`.trim();
  if (ownCls && NON_PERSON_FIELD_CLASS_RE.test(ownCls)) return true;

  const prevEl = el.previousElementSibling;
  if (prevEl) {
    const prevTxt = getNormTextBounded(prevEl, 40);
    if (prevTxt && NON_PERSON_FIELD_LABEL_RE.test(prevTxt)) {
      return true;
    }
  }
  if (el.localName === 'dd') {
    const dt = findPrecedingDtForDd(el);
    const dtTxt = getNormTextBounded(dt, 40);
    if (dtTxt && NON_PERSON_FIELD_LABEL_RE.test(dtTxt)) {
      return true;
    }
  }
  const parent = el.parentElement;
  if (parent && (!stopRoots || !stopRoots.has(parent))) {
    const parentCls = `${parent.getAttribute('class') ?? ''} ${parent.getAttribute('id') ?? ''}`.trim();
    if (parentCls && getRawTextLenBounded(parent, 140) <= 140 && NON_PERSON_FIELD_CLASS_RE.test(parentCls)) {
      return true;
    }
  }
  return false;
}

function detectStructuredNameSource(el: Element): 'hcard_fn' | null {
  if (el.getAttribute('itemprop') === 'name') {
    for (let cur: Element | null = el; cur; cur = cur.parentElement) {
      const it = cur.getAttribute('itemtype');
      if (it && (it.endsWith('/Person') || it.endsWith('/person'))) {
        return 'hcard_fn';
      }
    }
  }
  const cls = el.getAttribute('class') ?? '';
  if (cls && /(?:^|\s)(?:fn|p-name)(?:$|\s)/iu.test(cls)) {
    for (let cur: Element | null = el; cur; cur = cur.parentElement) {
      const c = cur.getAttribute('class') ?? '';
      if (c && (hasCssClassToken(c, 'vcard') || hasCssClassToken(c, 'h-card'))) {
        return 'hcard_fn';
      }
    }
  }
  return null;
}

interface CardSlotAnalysis {
  readonly names: string[];
  readonly competingSlotCount: number;
  readonly competingSlots: readonly string[];
  readonly nonPersonHeadingSubBlocks: Element[];
  readonly primaryNameEl?: Element;
  readonly titleCandidate?: string;
  readonly hasExplicitPersonEvidence: boolean;
  readonly hasPersonalEmail: boolean;
  readonly personalEmails: readonly string[];
}

function analyzeCardSlotsAcrossRoots(
  roots: readonly Element[],
  companyNorm: string | null,
  companyDomain?: string | null,
): CardSlotAnalysis {
  const names: string[] = [];
  const seenValid = new Set<string>();
  const competingSlots = new Set<string>();
  const rootSet = new Set<Element>(roots);
  let primaryNameEl: Element | undefined;
  let titleCandidate: string | undefined;
  let hasExplicitPersonEvidence = false;
  let hasPersonalEmail = false;

  // 预收同卡非职能个人邮箱 local-part（为罕见真名提供独立、确定性的同卡个人邮箱佐证，如 `Edny.vandenbroek@mandg.com`）
  const cardPersonalEmailLocals: string[] = [];
  const personalEmailSet = new Set<string>();
  const collectPersonalEmailLocal = (rawEm: string) => {
    const canonical = normalizeCandidateEmail(rawEm);
    if (!canonical) return;
    if (isRoleOrFunctionalEmail(canonical).isRole) return;
    hasPersonalEmail = true;
    personalEmailSet.add(canonical);
    const local = canonical.split('@')[0]?.toLowerCase().replace(/[^a-z0-9]/gu, '') ?? '';
    if (local.length >= 5) cardPersonalEmailLocals.push(local);
  };
  for (const a of collectAcrossRootsFast(roots, isMailtoAnchor, BIT_MAILTO_OR_CFEMAIL)) {
    collectPersonalEmailLocal(a.getAttribute('href') ?? '');
  }
  for (const cf of collectAcrossRootsFast(roots, hasCfEmailAttr, BIT_MAILTO_OR_CFEMAIL)) {
    const decoded = decodeCfEmail(cf.getAttribute('data-cfemail') ?? '');
    if (decoded) collectPersonalEmailLocal(decoded);
  }
  for (const root of roots) {
    const boundedRootTxt = getNormTextBounded(root, 1200);
    const txt = boundedRootTxt !== null ? boundedRootTxt : (root.textContent ?? '').slice(0, 1200);
    if (!txt.includes('@')) continue;
    STRICT_EMAIL_RE.lastIndex = 0;
    for (const m of txt.matchAll(STRICT_EMAIL_RE)) {
      collectPersonalEmailLocal(m[1]!);
    }
  }
  const matchesCardPersonalEmail = (rawName: string): boolean => {
    if (cardPersonalEmailLocals.length === 0) return false;
    const stripped = decodeHtmlEntities(rawName)
      .replace(/\s*[(（][^()（）]{1,28}[)）]\s*/gu, ' ')
      .trim()
      .replace(
        /^(?:(?:prof(?:a)?|dr(?:a)?|mr|mrs|ms|miss|mx|mme|mlle|m|frau|herr|sr|sra|srta|ing|lic|arq|dipl\.?-?ing|dott|dott\.?ssa|sig|sig\.?ra|pan|pani|khun)\.?\s+)+/iu,
        '',
      );
    const folded = stripped
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/gu, '')
      .toLowerCase()
      .replace(/[^a-z\s]+/gu, ' ')
      .trim();
    const toks = folded.split(/\s+/u).filter((t) => t.length >= 2);
    if (toks.length < 2) return false;
    const first = toks[0]!;
    const last = toks[toks.length - 1]!;
    if (first.length < 3 || last.length < 3) return false;
    return cardPersonalEmailLocals.some(
      (loc) =>
        (loc.includes(first) && loc.includes(last)) ||
        (first.length >= 5 && (loc === `${first}${last[0]}` || loc === `${first}${last.slice(0, 2)}`)) ||
        (last.length >= 5 && loc === `${first[0]}${last}`),
    );
  };

  const tryAddName = (raw: string, el?: Element) => {
    const structuredSource =
      (el ? detectStructuredNameSource(el) : null) ??
      (matchesCardPersonalEmail(raw) ? 'personal_email_match' : null);
    const valid = validateCardPersonName(raw, companyNorm, {
      structuredSource,
      companyDomain,
    });
    if (!valid) return false;
    if (
      /\b(?:dr\.?|prof\.?|dipl\.?-?ing\.?|mr\.?|mrs\.?|ms\.?|herr|frau)\b/iu.test(raw) ||
      EXTRA_PERSON_TITLE_PREFIX_RE.test(raw.trim())
    ) {
      hasExplicitPersonEvidence = true;
    }
    const key = nameDedupeKey(valid);
    if (!key || seenValid.has(key)) return true;
    seenValid.add(key);
    competingSlots.add(`valid:${key}`);
    names.push(valid);
    if (!primaryNameEl && el) primaryNameEl = el;
    return true;
  };

  const addCompetingBroadSlot = (raw: string, opts?: { allowSingleGivenName?: boolean }) => {
    const cleaned = decodeHtmlEntities(raw)
      .normalize('NFKC')
      .replace(/\s+/gu, ' ')
      .replace(/^[-–—•·:\s]+|[-–—•·:\s]+$/gu, '')
      .trim();
    if (!cleaned || cleaned.length < 2 || cleaned.length > 80) return;
    if (CORPORATE_LEGAL_SUFFIX_RE.test(cleaned)) return;

    // 若已与严格人名完全对应，跳过重复计数
    const valid = validateCardPersonName(cleaned, companyNorm, { companyDomain });
    if (valid) {
      const k = nameDedupeKey(valid);
      if (k) competingSlots.add(`valid:${k}`);
      return;
    }
    // 1) 称谓 + 姓/单名/首字母（如 "Frau Schmidt"、"Herr Müller"、"Mr. Smith"、"Ms. X"、"Khun Nuch"）
    const hon = HONORIFIC_SURNAME_RE.exec(cleaned);
    const honVal = hon?.[1] ?? hon?.[2];
    if (
      honVal &&
      !NON_PERSON_NAME_PHRASE_RE.test(cleaned) &&
      !NON_PERSON_SINGLE_TOKEN_RE.test(cleaned) &&
      (honVal.replace(/\./gu, '').length === 1 || !isRejectedNonPersonEntity(honVal, { companyDomain }))
    ) {
      const surnameKey = nameDedupeKey(honVal);
      if (surnameKey && ![...seenValid].some((v) => v.includes(surnameKey))) {
        competingSlots.add(`hon:${surnameKey}`);
      }
      return;
    }
    // 1b) 尾随称谓（土耳其语 Bey/Hanım、中日韩 先生/女士/様/さん/님/씨）
    if (isBroadEastAsianPersonName(cleaned)) {
      competingSlots.add(`cjk:${cleaned.replace(/\s+/gu, '')}`);
      return;
    }
    if (TRAILING_HONORIFIC_NAME_RE.test(cleaned)) {
      const tk = nameDedupeKey(cleaned) || cleaned.replace(/\s+/gu, '');
      if (tk) competingSlots.add(`thon:${tk}`);
      return;
    }
    // 2) CJK / 韩文 / 泰文 / 越南文宽口径人名形态（仅用于竞争槽位和三分法丢弃保护，不放松建卡）
    if (isLikelyCjkPersonName(cleaned)) {
      competingSlots.add(`cjk:${cleaned.replace(/\s+/gu, '')}`);
      return;
    }
    if (isBroadThaiPersonName(cleaned)) {
      competingSlots.add(`th:${cleaned.replace(/\s+/gu, '')}`);
      return;
    }
    if (isBroadVietnamesePersonName(cleaned)) {
      const vk = nameDedupeKey(cleaned);
      if (vk) competingSlots.add(`vi:${vk}`);
      return;
    }
    // 3) "Asesor Carlos" / "Contact: Carlos"（仅当首名命中 Wikidata 常用名表）
    const roleFirst = ROLE_PLUS_FIRST_NAME_RE.exec(cleaned);
    if (roleFirst && isKnownGivenNameToken(roleFirst[1]!)) {
      const fk = nameDedupeKey(roleFirst[1]!);
      if (fk && ![...seenValid].some((v) => v.includes(fk))) {
        competingSlots.add(`first:${fk}`);
      }
      return;
    }
    // 4) 仅名无姓（如人员卡标题或表格单元格里的 "Deepa" / "Pooja" / "Edson"）
    if (opts?.allowSingleGivenName && isBroadSingleGivenName(cleaned)) {
      const gk = nameDedupeKey(cleaned);
      if (gk && ![...seenValid].some((v) => v.includes(gk))) {
        competingSlots.add(`given:${gk}`);
      }
    }
  };

  // 1) 优先扫描语义姓名节点与标题节点（同时做宽口径竞争人名检测；跳过按钮与非人名字段）
  const nameSelectors = collectAcrossRootsFast(roots, isNameSelectorEl, BIT_NAME_CANDIDATE);
  for (const el of nameSelectors) {
    if (isElementInsideNonPersonField(el, rootSet)) continue;
    const cls = el.getAttribute('class') ?? '';
    const isStrongNameTag =
      el.getAttribute('itemprop') === 'name' ||
      isHeadingTagName(el.localName) ||
      el.localName === 'strong' ||
      el.localName === 'b' ||
      el.localName === 'dt' ||
      PERSON_NAME_CLASS_RE.test(cls);
    if (!isStrongNameTag) continue;
    const txt = getNormTextBounded(el, 90);
    if (!txt) continue;
    // <strong> / <b> 若是字段标签（以 ":" 结尾或紧跟 ":"）或嵌在正文句子中间（前面已有非空文本/节点），绝不当作人名标题
    if (el.localName === 'strong' || el.localName === 'b') {
      if (txt.endsWith(':')) continue;
      const nextSibTxt = (el.nextSibling?.textContent ?? '').trimStart();
      if (nextSibTxt.startsWith(':')) continue;
      const parent = el.parentElement;
      if (parent && ['p', 'li', 'dd', 'td', 'div', 'span'].includes(parent.localName)) {
        let hasLeadingContent = false;
        for (let sib = parent.firstChild; sib; sib = sib.nextSibling) {
          if (sib === el) break;
          if (
            (sib.nodeType === 3 && (sib.textContent ?? '').trim()) ||
            (sib.nodeType === 1 && hasNonWhitespaceElementText(sib as Element))
          ) {
            hasLeadingContent = true;
            break;
          }
        }
        if (hasLeadingContent) continue;
      }
    }
    // 处理标题内多 <span> 并列形态（如 `<h3><span>Maurine BROUARD</span> <span>Directrice</span></h3>`）
    if (isHeadingTagName(el.localName)) {
      const childSpans: Element[] = [];
      for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
        if (c.localName === 'span') {
          const st = getNormTextBounded(c, 128);
          if (st === null || st.length >= 2) childSpans.push(c);
        }
      }
      if (childSpans.length >= 2) {
        const firstSpanTxt = getNormTextFullOrCached(childSpans[0]!);
        const restSpanTxt = childSpans
          .slice(1)
          .map((c) => getNormTextFullOrCached(c))
          .join(' ');
        if (tryAddName(firstSpanTxt, el)) {
          if (!titleCandidate && restSpanTxt) titleCandidate = restSpanTxt;
          continue;
        }
      }
    }
    // 处理 "<Name> - <Title>" 或 "<Name> (<Title>)" 同行
    const sepMatch = /^([^–—|,(]{2,56}?)\s*(?:[-–—|]\s+|\(\s*)([^()]{2,64})\)?$/u.exec(txt);
    if (sepMatch) {
      if (tryAddName(sepMatch[1]!, el)) {
        if (!titleCandidate) titleCandidate = sepMatch[2]!.trim();
        continue;
      }
      addCompetingBroadSlot(sepMatch[1]!, { allowSingleGivenName: true });
    }
    if (!tryAddName(txt, el)) {
      addCompetingBroadSlot(txt, { allowSingleGivenName: true });
    }
  }

  // 2) 扫描语义职位节点
  const knownTitleLines = new Set<string>();
  const titleEls = collectAcrossRootsFast(roots, isTitleSelectorEl, BIT_TITLE_CANDIDATE);
  for (const el of titleEls) {
    if (el === primaryNameEl) continue;
    if (isElementInsideNonPersonField(el, rootSet)) continue;
    const cls = el.getAttribute('class') ?? '';
    const isSchemaJobTitle = el.getAttribute('itemprop') === 'jobTitle';
    if (!isSchemaJobTitle && !PERSON_TITLE_CLASS_RE.test(cls)) continue;
    const txt = getNormTextBounded(el, 96);
    if (txt && txt.length >= 2) {
      knownTitleLines.add(txt.toLowerCase());
      if (isSchemaJobTitle) hasExplicitPersonEvidence = true;
      if (!titleCandidate) titleCandidate = txt;
    }
  }

  // 3) 逐行补充检测（跳过明确非人名字段与按钮，支持 "<Role/Contact>: <Name>"、同行 "<Name> - Tel: +..."、以及 CJK/泰/越/称谓/单名竞争人名）
  const isTableRowRoot = roots.length === 1 && roots[0]!.localName === 'tr';
  const lines = readLinesAcrossRoots(roots, {
    skipElement: (el) => isElementInsideNonPersonField(el, rootSet),
  });
  for (const rawLine of lines) {
    if (rawLine.length < 2 || rawLine.length > 180) continue;
    if (knownTitleLines.has(rawLine.toLowerCase())) continue;
    if (NON_PERSON_COLON_PREFIX_RE.test(rawLine)) continue;

    // 若行内后半段含电话/邮箱/URL/联系标签，截取前半段作为潜在人名/职位片段检查
    let line = rawLine;
    const contactSplit =
      /(?:\s*[|·•]\s*|\s+[-–—]\s+|,\s+|\s+)(?:(?:tel\.?|phone|telefon|t[ée]l\.?|fax|mob(?:il|ile)?|cell|cel\.?|gsm|cep|e-?mail|mail|whats\s*app|wechat|weixin|微信号?|telegram|line|zalo|viber|kakao|手机|电话|โทร(?:ศัพท์)?|อีเมล|電話|携帯|전화|휴대폰|연락처|điện\s*thoại|sđt|đt|di\s*động|тел\.?|телефон|моб\.?)\s*[:：]?|\+|00\d|\([1-9]\d{1,2}\)|[A-Za-z0-9._%+-]+@|https?:\/\/)/iu.exec(
        rawLine,
      );
    if (contactSplit && contactSplit.index >= 2) {
      line = rawLine.slice(0, contactSplit.index).replace(/[-–—|,:;\s]+$/u, '').trim();
    } else if (/@|https?:\/\/|\+?\d[\d\s().-]{5,}/iu.test(rawLine)) {
      continue;
    }
    if (line.length < 2 || line.length > 120) continue;

    // 3a) "Ansprechpartner: Markus Weber" / "联系人：张伟" / "Yetkili: Celil Mutlu" / "Contact Person : Amitav Behera"
    const slotMatch = PERSON_SLOT_PREFIX_RE.exec(line);
    if (slotMatch) {
      const val = slotMatch[1]!.trim();
      if (tryAddName(val)) {
        hasExplicitPersonEvidence = true;
      } else {
        const beforeSize = competingSlots.size;
        addCompetingBroadSlot(val, { allowSingleGivenName: true });
        // 显式联系人槽位前缀后跟非企业词组时，即便该罕见姓名未收录于 Wikidata 常用名表，
        // 也必须计入竞争人名槽位，防止把他的电话/WhatsApp 误挂给同容器另一位联系人！
        if (
          competingSlots.size === beforeSize &&
          val.length >= 2 &&
          val.length <= 64 &&
          !CORPORATE_LEGAL_SUFFIX_RE.test(val) &&
          !NON_PERSON_NAME_PHRASE_RE.test(val)
        ) {
          const slotKey = nameDedupeKey(val.split(/[,|·•–—]/u)[0]!.trim());
          if (slotKey && !seenValid.has(slotKey)) {
            competingSlots.add(`slot:${slotKey}`);
          }
        }
      }
      continue;
    }

    // 3b) "<Role>: <Name>"（如 "Geschäftsführer: Dr. Karl Bauer" / "Sales Manager: Maria Garcia"）
    const colonIdx = line.indexOf(':');
    if (colonIdx > 2 && colonIdx < 64) {
      const left = line.slice(0, colonIdx).trim();
      const right = line.slice(colonIdx + 1).trim();
      const rightValid = validateCardPersonName(right, companyNorm, { companyDomain });
      if (
        rightValid &&
        (hasPersonRoleTitle(left) ||
          EXTENDED_PERSON_ROLE_RE.test(left) ||
          hasRoleEvidence(left, rightValid, { name: '' }))
      ) {
        tryAddName(rightValid);
        hasExplicitPersonEvidence = true;
        if (!titleCandidate) titleCandidate = left;
        continue;
      }
      if (!rightValid && (hasPersonRoleTitle(left) || EXTENDED_PERSON_ROLE_RE.test(left))) {
        addCompetingBroadSlot(right, { allowSingleGivenName: true });
      }
    }

    // 3c) 拆 "<Name> - <Title>" / "<Name>, <Title>" / "<Name> (<Title>)"（跳过「街道名, 门牌号」如 "Via Roma, 15"）
    const splitMatch = /^([^–—|,()]{2,56}?)\s*([-–—|,]\s+|\(\s*)([^()]{2,64})\)?$/u.exec(line);
    if (splitMatch) {
      const isCommaHouseNumber =
        splitMatch[2]!.startsWith(',') && /^\d{1,5}[a-z]?(?:\b|$)/iu.test(splitMatch[3]!.trim());
      if (!isCommaHouseNumber) {
        const leftValid = validateCardPersonName(splitMatch[1]!, companyNorm, { companyDomain });
        if (leftValid) {
          tryAddName(leftValid);
          if (!titleCandidate) titleCandidate = splitMatch[3]!.trim();
          continue;
        }
        addCompetingBroadSlot(splitMatch[1]!, { allowSingleGivenName: true });
      }
    }

    // 3d) 整行检查（含 CJK 姓名+职位形态，如 "王伟 销售总监"、"鈴木 花子 購買担当"，要求后段含真实职位/角色词）
    const wholeValid = validateCardPersonName(line, companyNorm, { companyDomain });
    if (wholeValid) {
      tryAddName(wholeValid);
    } else {
      const cjkRole = /^([\u4E00-\u9FFF]{2,4}|[\u4E00-\u9FFF]{1,2}\s+[\u4E00-\u9FFF]{1,2}|[\uAC00-\uD7A3]{2,4})\s+(.+)$/u.exec(
        line,
      );
      if (
        cjkRole &&
        isLikelyCjkPersonName(cjkRole[1]!) &&
        (EXTENDED_PERSON_ROLE_RE.test(cjkRole[2]!) || hasPersonRoleTitle(cjkRole[2]!))
      ) {
        addCompetingBroadSlot(cjkRole[1]!);
      } else {
        addCompetingBroadSlot(line, {
          allowSingleGivenName: Boolean(contactSplit) || isTableRowRoot,
        });
      }
      if (
        !titleCandidate &&
        names.length === 1 &&
        (hasRoleEvidence(line, names[0]!, { name: '' }) ||
          hasPersonRoleTitle(line) ||
          EXTENDED_PERSON_ROLE_RE.test(line))
      ) {
        titleCandidate = line;
      }
    }
  }

  // 4) 检测内部以非人名部门/热线标题开头且含联系方式的子块（B1），以及提及他人的汇报/协作句（D3）
  const nonPersonHeadingSubBlocks: Element[] = [];
  for (const root of roots) {
    const subs = collectDescendantsFast(root, (el) => SUBBLOCK_TAGS.has(el.localName), BIT_SUBBLOCK_TAG);
    for (const sub of subs) {
      if (isNonPersonHeadingContactSubBlock(sub, companyNorm)) {
        nonPersonHeadingSubBlocks.push(sub);
        continue;
      }
      const subText = getNormTextBounded(sub, 220);
      if (subText !== null && THIRD_PARTY_RELATION_SUBBLOCK_RE.test(subText)) {
        nonPersonHeadingSubBlocks.push(sub);
      }
    }
  }

  return {
    names,
    competingSlotCount: Math.max(names.length, competingSlots.size),
    competingSlots: [...competingSlots],
    nonPersonHeadingSubBlocks,
    primaryNameEl,
    titleCandidate,
    hasExplicitPersonEvidence,
    hasPersonalEmail,
    personalEmails: [...personalEmailSet],
  };
}

function cardHasSocialProfileLink(el: Element): boolean {
  const idx = getActiveDomIndex(el);
  if (idx) {
    const info = idx.nodes.get(el);
    if (info) return (info.descMask & BIT_SOCIAL_PROFILE_LINK) !== 0;
  }
  const pageBaseUrl = idx?.pageBaseUrl;
  return Boolean(
    findFirstDescendantFast(
      el,
      (cur) =>
        cur.localName === 'a' &&
        matchesSocialProfileSelector('a', cur.getAttribute('href'), pageBaseUrl),
      BIT_SOCIAL_PROFILE_LINK,
    ),
  );
}

const UNVERIFIED_CARD_NAME_HEADING_RE =
  /^\p{Lu}[\p{L}'’.-]{1,24}(?:\s+(?:de|da|do|dos|das|del|della|van|von|der|den|la|le|el|al|bin|binti|\p{Lu}[\p{L}'’.-]{0,24})){1,3}$/u;

/**
 * 通用人员卡识别（仅用于阻断个人号/个人社媒/IM 流入公司渠道，绝不放宽强证据挂人）：
 * 同一紧凑卡片内同时出现「姓名形态标题/加粗节点（排除城市/地名/企业/部门/CTA）」与「任意语种职位或角色描述」，
 * 即便该姓名未收录于常用名白名单，也判定为人员卡，其内部个人社媒、IM 与电话一律不进公司渠道。
 */
function looksLikeUnverifiedPersonRoleCard(
  el: Element,
  rawText: string,
  companyNorm: string | null,
  companyDomain?: string | null,
): boolean {
  if (rawText.length < 10 || rawText.length > MAX_PERSON_CARD_TEXT_LEN) return false;
  if (isNonPersonHeadingContactSubBlock(el, companyNorm)) return false;

  let nameHeadingText = '';
  const nameCands = collectDescendantsFast(
    el,
    (cand) => {
      const tag = cand.localName;
      if (isHeadingTagName(tag) || tag === 'strong' || tag === 'b' || cand.getAttribute('itemprop') === 'name') {
        return true;
      }
      const c = cand.getAttribute('class') ?? '';
      return c !== '' && (hasCssClassToken(c, 'name') || hasCssClassToken(c, 'fn'));
    },
    BIT_NAME_CANDIDATE,
  );
  for (const cand of nameCands) {
    const txt = getNormTextBounded(cand, 64);
    if (!txt || txt.length < 4) continue;
    if (/[0-9@/\\|<>?!&+=*#%$€£]/u.test(txt)) continue;
    const stripped = txt.replace(/\s*[(（][^()（）]{1,24}[)）]\s*$/u, '').trim();
    if (!stripped) continue;
    const isNameShaped =
      hasBroadPersonNameInText(txt) ||
      (UNVERIFIED_CARD_NAME_HEADING_RE.test(stripped) &&
        !isRejectedNonPersonEntity(stripped, { companyDomain }) &&
        !NON_PERSON_NAME_PHRASE_RE.test(stripped) &&
        !CORPORATE_LEGAL_SUFFIX_RE.test(stripped) &&
        !NON_PERSON_CHANNEL_OR_ORG_WORD_RE.test(stripped) &&
        !looksLikeOrganizationName(stripped) &&
        !hasPersonRoleTitle(stripped) &&
        !EXTENDED_PERSON_ROLE_RE.test(stripped));
    if (isNameShaped) {
      nameHeadingText = txt.toLowerCase();
      break;
    }
  }
  if (!nameHeadingText) return false;

  // 检查同卡片内是否存在独立的职位或角色说明行（支持多语种角色词与语义职位节点；先剥离邮箱/URL）
  const roleCands = collectDescendantsFast(el, (roleEl) => {
    const tag = roleEl.localName;
    if (tag === 'p' || tag === 'span' || tag === 'div' || roleEl.getAttribute('itemprop') === 'jobTitle') {
      return true;
    }
    const c = roleEl.getAttribute('class') ?? '';
    return c !== '' && (c.includes('role') || c.includes('position') || c.includes('title'));
  });
  for (const roleEl of roleCands) {
    const rTxt = getNormTextBounded(roleEl, 160);
    if (!rTxt || rTxt.length < 3) continue;
    if (rTxt.toLowerCase() === nameHeadingText) continue;
    if (hasExplicitCorporateOrDepartmentPhoneLabel(rTxt)) continue;
    const roleCheckTxt = stripEmailsAndUrlsForRoleCheck(rTxt);
    if (roleCheckTxt && (hasPersonRoleTitle(roleCheckTxt) || EXTENDED_PERSON_ROLE_RE.test(roleCheckTxt))) {
      return true;
    }
  }
  return false;
}

function cardHasDirectContactChannel(el: Element, text: string): boolean {
  const idx = getActiveDomIndex(el);
  const info = idx?.nodes.get(el);
  if (info) {
    if ((info.descMask & BIT_DIRECT_CHANNEL_EL) !== 0) return true;
  } else if (
    findFirstDescendantFast(
      el,
      (cur) =>
        matchesDirectChannelSelector(cur.localName, cur.getAttribute('href'), cur, idx?.pageBaseUrl),
      BIT_DIRECT_CHANNEL_EL,
    )
  ) {
    return true;
  }
  return /@|whats\s*app|wechat|微信号?|telegram|line\s*id|zalo\s*:|viber\s*:|kakao|(?:\+|00|\(\+\s*)[1-9]\d|\([1-9]\d{1,2}\)\s*\d|[2-9]\d{2}[-.\s]\d{3}[-.\s]\d{4}/iu.test(
    text,
  );
}

function extractPhonesInRoots(
  roots: readonly Element[],
  countryHint: CountryCode | undefined,
  excludedSubBlocks: ReadonlySet<Element>,
): {
  phones: CardPhoneCandidate[];
  whatsapps: CardWhatsappCandidate[];
} {
  const phones: CardPhoneCandidate[] = [];
  const whatsapps: CardWhatsappCandidate[] = [];
  const seenPhoneKeys = new Set<string>();
  const seenWa = new Map<string, number>();
  const waOnlyAnchorNumbers = new Set<string>();
  const primaryStopRoot = roots.length === 1 ? roots[0] : undefined;

  const isExcluded = (el: Element): boolean => {
    if (excludedSubBlocks.size === 0) return false;
    for (let cur: Element | null = el; cur; cur = cur.parentElement) {
      if (excludedSubBlocks.has(cur)) return true;
      if (primaryStopRoot && cur === primaryStopRoot) break;
    }
    return false;
  };

  const pushPhone = (cand: CardPhoneCandidate) => {
    const key = `${cand.parsed.e164}|${cand.parsed.phoneExt ?? ''}`;
    if (seenPhoneKeys.has(key)) return;
    // 若同一主号此前已以无分机入列（且两者皆非总机），现在拿到了带分机版本（如跨节点/跨单元格补齐分机），原地升级而非保留重复无分机项
    if (cand.parsed.phoneExt && !cand.isSwitchboard) {
      const bareKey = `${cand.parsed.e164}|`;
      const bareIdx = phones.findIndex(
        (existing) =>
          existing.parsed.e164 === cand.parsed.e164 &&
          !existing.parsed.phoneExt &&
          !existing.isSwitchboard,
      );
      if (bareIdx >= 0) {
        const prev = phones[bareIdx]!;
        seenPhoneKeys.delete(bareKey);
        seenPhoneKeys.add(key);
        phones[bareIdx] = {
          ...prev,
          parsed: { ...prev.parsed, phoneExt: cand.parsed.phoneExt },
          isDirectOrMobile: true,
        };
        return;
      }
    }
    seenPhoneKeys.add(key);
    phones.push(cand);
  };
  const pushWa = (wa: string, isCompanyLabeled: boolean) => {
    const k = wa.toLowerCase();
    const existingIdx = seenWa.get(k);
    if (existingIdx !== undefined) {
      if (isCompanyLabeled && !whatsapps[existingIdx]!.isCompanyLabeled) {
        whatsapps[existingIdx] = { value: whatsapps[existingIdx]!.value, isCompanyLabeled: true };
      }
      return;
    }
    seenWa.set(k, whatsapps.length);
    whatsapps.push({ value: wa, isCompanyLabeled });
  };

  // 1) DOM tel: 与 wa.me/whatsapp 链接（保真 RFC 3966 ;ext= 与紧邻标签，避免纯 wa.me 链接文字被重复当成 phone）
  for (const a of collectAcrossRootsFast(roots, isAnchorWithHref)) {
    if (isExcluded(a)) continue;
    const href = a.getAttribute('href')?.trim() ?? '';
    if (!href) continue;
    if (/^(?:tel|callto):/iu.test(href)) {
      if (elementIsInFaxContext(a, primaryStopRoot)) continue;
      const labelCtx = extractLocalLabelForAnchor(a, primaryStopRoot ?? a);
      if (hasFaxPhoneLabel(labelCtx)) continue;
      const parsedBase = parsePhoneWithMetadata(href, {
        countryHint,
        labelContext: labelCtx,
        stripSwitchboardExt: true,
      });
      if (!parsedBase) continue;
      // 跨节点/跨单元格分机识别（如 `</a> <span>x 3400</span>`、`</a><br>x 3400`、`<td>555-1234</td><td>x 3400</td>`、`<th>Ext.</th>` + `<td>3400</td>`）
      let parsed = parsedBase;
      if (!parsed.phoneExt) {
        const trailingExt = findTrailingExtensionForElement(a, primaryStopRoot);
        if (trailingExt) {
          parsed = { ...parsed, phoneExt: trailingExt };
        }
      }
      const isWaIcon = elementHasWhatsappHint(a) || /whats\s*app/iu.test(labelCtx);
      const isDual =
        isWaIcon &&
        /(?<![\p{L}\p{N}_])(?:tel\.?|phone|telefon|t[ée]l\.?|mob(?:il|ile)?|cel(?:ular)?|cell|direct(?:\s*(?:dial|line))?|handy)(?![\p{L}\p{N}_])/iu.test(
          labelCtx,
        );
      if (isWaIcon) {
        const waLabel = extractOwnWhatsappLabelForAnchor(a, primaryStopRoot);
        pushWa(parsed.e164, isCompanyLabeledWhatsappText(waLabel));
        if (!isDual) {
          waOnlyAnchorNumbers.add(parsed.e164);
          continue;
        }
      }
      const anchorVisibleText = (a.textContent ?? '').replace(/\s+/gu, ' ').trim();
      const isSwitchboard =
        (CARD_SWITCHBOARD_LABEL_RE.test(labelCtx) && !CARD_PERSONAL_DIRECT_LABEL_RE.test(labelCtx)) ||
        isGermanDashZeroSwitchboard(anchorVisibleText || href, parsed);
      const isDirectOrMobile =
        !isSwitchboard &&
        (parsed.isMobile ||
          Boolean(parsed.phoneExt) ||
          CARD_PERSONAL_DIRECT_LABEL_RE.test(labelCtx));
      pushPhone({ parsed, isSwitchboard, isDirectOrMobile, labelContext: labelCtx });
    } else if (/^(?:whatsapp:\/\/|https?:\/\/(?:www\.)?(?:wa\.me|api\.whatsapp\.com|web\.whatsapp\.com))/iu.test(href)) {
      const wa = extractWhatsappFromUrl(href, countryHint);
      if (!wa) continue;
      const waLabel = extractOwnWhatsappLabelForAnchor(a, primaryStopRoot);
      pushWa(wa, isCompanyLabeledWhatsappText(waLabel));
      const labelCtx = extractLocalLabelForAnchor(a, primaryStopRoot ?? a);
      const isDual =
        /(?<![\p{L}\p{N}_])(?:tel\.?|phone|telefon|t[ée]l\.?|mob(?:il|ile)?|cel(?:ular)?|cell|direct(?:\s*(?:dial|line))?|handy)(?![\p{L}\p{N}_])/iu.test(
          labelCtx,
        );
      if (!isDual && wa.startsWith('+')) {
        waOnlyAnchorNumbers.add(wa);
      }
    }
  }

  // 2) 卡片逐行文本提取（含 WhatsApp 图标与 B4 dt/dd、th/td、传真图标上下文，先剥离传真段和非电话数字串）
  const lines = readLinesAcrossRoots(roots, {
    includeWhatsappIconHints: true,
    includeFaxAndRowHints: true,
    skipElement: excludedSubBlocks.size > 0 ? isExcluded : undefined,
  });
  let lastLinePhoneE164: string | null = null;
  for (let li = 0; li < lines.length; li += 1) {
    const rawLine = lines[li]!;
    // 跨行/跨块独立分机行（如 `<div>(555) 123-4567</div><div>x 3400</div>` 或 `<p>Tel: ...</p><p>Ext: 3400</p>`）
    const standaloneExtMatch = STANDALONE_EXT_VALUE_RE.exec(rawLine);
    if (standaloneExtMatch?.[1] && lastLinePhoneE164) {
      const normExt = normalizeContactPhoneExt(standaloneExtMatch[1]);
      if (normExt && !/^0+$/u.test(normExt)) {
        const idxToUpgrade = phones.findIndex(
          (p) => p.parsed.e164 === lastLinePhoneE164 && !p.parsed.phoneExt,
        );
        if (idxToUpgrade >= 0) {
          const prev = phones[idxToUpgrade]!;
          const oldKey = `${prev.parsed.e164}|`;
          const newKey = `${prev.parsed.e164}|${normExt}`;
          if (!seenPhoneKeys.has(newKey)) {
            seenPhoneKeys.delete(oldKey);
            seenPhoneKeys.add(newKey);
            phones[idxToUpgrade] = {
              ...prev,
              parsed: { ...prev.parsed, phoneExt: normExt },
              isDirectOrMobile: !prev.isSwitchboard,
            };
          }
        }
      }
      lastLinePhoneE164 = null;
      continue;
    }

    const cleanedLine = stripFaxSegments(stripNonPhoneNumericNoise(rawLine));
    if (!cleanedLine) {
      lastLinePhoneE164 = null;
      continue;
    }

    // 显式 WhatsApp 文本行
    const waHits = extractExplicitWhatsAppFromText(cleanedLine, countryHint);
    const waOnlyNumbers = new Set<string>();
    const lineWaCompanyLabeled = isCompanyLabeledWhatsappText(cleanedLine);
    for (const hit of waHits) {
      pushWa(hit.value, lineWaCompanyLabeled);
      if (hit.dualPhone && hit.phone) {
        pushPhone({
          parsed: hit.phone,
          isSwitchboard: false,
          isDirectOrMobile: true,
          labelContext: cleanedLine,
        });
      } else {
        waOnlyNumbers.add(hit.value);
      }
    }

    // 常规电话扫描（严守分隔符边界，防止同行 `Zentrale: ... | Durchwahl: ...` 标签互相串扰）
    let lineAddedExtlessE164: string | null = null;
    TEXT_PHONE_CANDIDATE_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = TEXT_PHONE_CANDIDATE_RE.exec(cleanedLine)) !== null) {
      const rawCand = m[0].trim();
      if (isAddressHouseAndPostalSpan(cleanedLine, m.index, m.index + m[0].length, rawCand)) continue;
      const rawBefore = cleanedLine.slice(Math.max(0, m.index - 36), m.index);
      const rawAfter = cleanedLine.slice(
        m.index + rawCand.length,
        Math.min(cleanedLine.length, m.index + rawCand.length + 24),
      );
      const before = rawBefore.split(/[\r\n|;•·]/u).pop() ?? '';
      const after = rawAfter.split(/[\r\n|;•·]/u)[0] ?? '';
      const localCtx = `${before} ${after}`;
      if (hasFaxPhoneLabel(before)) continue;

      const parsed = parsePhoneWithMetadata(rawCand, {
        countryHint,
        labelContext: localCtx,
        stripSwitchboardExt: true,
      });
      if (!parsed) continue;
      if (waOnlyNumbers.has(parsed.e164) || waOnlyAnchorNumbers.has(parsed.e164)) continue;
      // 跳过已由 `tel:` 捕获到同主号且含分机的冗余纯文本
      if (
        !parsed.phoneExt &&
        phones.some((existing) => existing.parsed.e164 === parsed.e164 && Boolean(existing.parsed.phoneExt))
      ) {
        continue;
      }

      const isSwitchboard =
        (CARD_SWITCHBOARD_LABEL_RE.test(before) && !CARD_PERSONAL_DIRECT_LABEL_RE.test(before)) ||
        isGermanDashZeroSwitchboard(rawCand, parsed);
      const isDirectOrMobile =
        !isSwitchboard &&
        (parsed.isMobile ||
          Boolean(parsed.phoneExt) ||
          CARD_PERSONAL_DIRECT_LABEL_RE.test(localCtx));
      pushPhone({ parsed, isSwitchboard, isDirectOrMobile, labelContext: localCtx });
      if (!parsed.phoneExt) lineAddedExtlessE164 = parsed.e164;
    }
    lastLinePhoneE164 = lineAddedExtlessE164;
  }

  return { phones, whatsapps };
}

function buildPersonCardFromDomRoots(
  roots: readonly Element[],
  fullName: string,
  rawTitle: string | undefined,
  excludedSubBlocks: ReadonlySet<Element>,
  ctx: {
    pageUrl: string;
    companyName?: string | null;
    countryHint?: CountryCode;
    sourceOrigin: ExtractorSourceOrigin;
    isSemanticCard?: boolean;
    hasExplicitPersonEvidence?: boolean;
    companySwitchboardE164s: ReadonlySet<string>;
    companySwitchboardKeys: ReadonlySet<string>;
    companyWhatsappValues: ReadonlySet<string>;
    footerSocialUrls: ReadonlySet<string>;
    pushCompanyChannel: (ch: StructuredCompanyChannel) => void;
    recordPersonalWhatsapp: (wa: string) => void;
    recordObservedCardPhones?: (personName: string, phones: readonly StructuredPersonPhone[]) => void;
  },
): StructuredPersonCard | null {
  const title = validateCardTitle(rawTitle, fullName, ctx.companyName);
  const emails: string[] = [];
  const seenEmails = new Set<string>();
  const primaryStopRoot = roots.length === 1 ? roots[0] : undefined;

  const isExcluded = (el: Element): boolean => {
    if (excludedSubBlocks.size === 0) return false;
    for (let cur: Element | null = el; cur; cur = cur.parentElement) {
      if (excludedSubBlocks.has(cur)) return true;
      if (primaryStopRoot && cur === primaryStopRoot) break;
    }
    return false;
  };

  const addPersonalOrRoleEmail = (rawEmail: string) => {
    const canonical = normalizeCandidateEmail(rawEmail);
    if (!canonical || seenEmails.has(canonical)) return;
    seenEmails.add(canonical);
    const roleCheck = isRoleOrFunctionalEmail(canonical);
    if (roleCheck.isRole) {
      if (!roleCheck.skipCompanyChannel) {
        ctx.pushCompanyChannel({
          channel: 'email',
          value: canonical,
          emailType: roleCheck.emailType,
          subjectVerified: true,
          sourceUrl: ctx.pageUrl,
        });
      }
      return;
    }
    emails.push(canonical);
  };

  // 卡片内邮箱（mailto: + cfemail + 文本）
  for (const a of collectAcrossRootsFast(roots, isMailtoAnchor, BIT_MAILTO_OR_CFEMAIL)) {
    if (isExcluded(a)) continue;
    const href = a.getAttribute('href') ?? '';
    addPersonalOrRoleEmail(href);
  }
  for (const cf of collectAcrossRootsFast(roots, hasCfEmailAttr, BIT_MAILTO_OR_CFEMAIL)) {
    if (isExcluded(cf)) continue;
    const decoded = decodeCfEmail(cf.getAttribute('data-cfemail') ?? '');
    if (decoded) addPersonalOrRoleEmail(decoded);
  }
  const cardText = readLinesAcrossRoots(roots, {
    skipElement: excludedSubBlocks.size > 0 ? isExcluded : undefined,
  }).join('\n');
  STRICT_EMAIL_RE.lastIndex = 0;
  for (const m of cardText.matchAll(STRICT_EMAIL_RE)) {
    addPersonalOrRoleEmail(m[1]!);
  }
  for (const obf of decodeObfuscatedEmails(cardText, 12)) {
    addPersonalOrRoleEmail(obf);
  }

  // 卡片内电话 + 文本/链接 WhatsApp
  const { phones: cardPhones, whatsapps: cardWhatsapps } = extractPhonesInRoots(
    roots,
    ctx.countryHint,
    excludedSubBlocks,
  );

  // B2（规格澄清第 1 条）：明确总机、德国 -0 总机、或与文档页脚/JSON-LD Organization/Impressum 总机相同且无分机的非手机号码，
  // 一律路由至公司渠道，绝不挂到任何人名下；公司上下文手机号留到阶段 3 统一按全页上下文（区分普通企业 vs 单人个体执业者）剥离。
  const personalPhones: StructuredPersonPhone[] = [];
  const seenPersonalPhoneKeys = new Set<string>();
  for (const item of cardPhones) {
    const itemKey = `${item.parsed.e164}|${item.parsed.phoneExt ?? ''}`;
    const matchesCompanySwitchboard =
      ctx.companySwitchboardKeys.has(itemKey) ||
      (!item.parsed.phoneExt && ctx.companySwitchboardE164s.has(item.parsed.e164));
    if (item.isSwitchboard || (matchesCompanySwitchboard && item.parsed.phoneType !== 'mobile')) {
      const verdict = evaluateCompanyChannelPhone(item.parsed.e164, {
        countryHint: ctx.countryHint,
        sourceContext: 'corporate_switchboard_label',
        sourcePath: 'shared_extractor_card_switchboard',
      });
      if (verdict.allowed) {
        ctx.pushCompanyChannel({
          channel: 'phone',
          value: item.parsed.e164,
          phoneType: item.parsed.phoneType,
          ...(item.parsed.phoneExt ? { phoneExt: item.parsed.phoneExt } : {}),
          subjectVerified: true,
          phoneSourceContext: 'corporate_switchboard_label',
          sourceUrl: ctx.pageUrl,
        });
      }
      continue;
    }
    const pKey = `${item.parsed.e164}|${item.parsed.phoneExt ?? ''}`;
    if (seenPersonalPhoneKeys.has(pKey)) continue;
    seenPersonalPhoneKeys.add(pKey);
    personalPhones.push({
      value: item.parsed.e164,
      phoneType: item.parsed.phoneType,
      ...(item.parsed.phoneExt ? { phoneExt: item.parsed.phoneExt } : {}),
      isDirectOrMobile: item.isDirectOrMobile,
    });
  }

  // 排序：优先把个人直线/手机放主 `phone`，其余放 `additionalPhones`
  personalPhones.sort((a, b) => Number(b.isDirectOrMobile) - Number(a.isDirectOrMobile));
  if (personalPhones.length > 0) {
    ctx.recordObservedCardPhones?.(fullName, personalPhones);
  }

  // 准确优先强制职位/称谓门槛：挂电话或 WhatsApp 到自然人名下前，必须具备同卡职位、尊称、显式联系人槽位或表格职能列证据；
  // 缺位时宁可不挂电话/WhatsApp（同时仍把个人 WhatsApp 记入隔离集，防漏进公司渠道）。
  const cardRoleText = stripEmailsAndUrlsForRoleCheck(cardText);
  const hasRoleOrHonorificForPhoneBinding =
    Boolean(title) ||
    Boolean(ctx.hasExplicitPersonEvidence) ||
    (Boolean(cardRoleText) && (hasPersonRoleTitle(cardRoleText) || EXTENDED_PERSON_ROLE_RE.test(cardRoleText))) ||
    (roots.length === 1 && roots[0]!.localName === 'tr' && hasTableRowFunctionalRoleCell(roots[0]!));

  const primaryPhone = hasRoleOrHonorificForPhoneBinding ? personalPhones[0] : undefined;
  const additionalPhones = hasRoleOrHonorificForPhoneBinding ? personalPhones.slice(1) : [];

  // B3：卡内 WhatsApp 与公司 WhatsApp 集合相同或标签含公司词（ventas/sales/atención/soporte/oficina/empresa/company/office 等）→ 只进公司渠道，不挂人！
  let whatsapp: string | undefined;
  for (const waCand of cardWhatsapps) {
    const waLower = waCand.value.toLowerCase();
    if (waCand.isCompanyLabeled || ctx.companyWhatsappValues.has(waLower)) {
      ctx.pushCompanyChannel({
        channel: 'whatsapp',
        value: waCand.value,
        subjectVerified: isSubjectVerifiedByOrigin('whatsapp', ctx.sourceOrigin),
        messagingSourceContext: waCand.isCompanyLabeled
          ? 'corporate_channel_label'
          : 'document_footer',
        sourceUrl: ctx.pageUrl,
      });
      continue;
    }
    if (hasRoleOrHonorificForPhoneBinding && !whatsapp) whatsapp = waCand.value;
    ctx.recordPersonalWhatsapp(waCand.value);
  }

  let linkedin: string | undefined;
  let xing: string | undefined;
  const additionalPoints: Array<{ type: PersonAdditionalPointType; value: string }> = [];
  const seenAdditional = new Set<string>();

  const pushAdditional = (type: PersonAdditionalPointType, value: string) => {
    const key = `${type}:${value.toLowerCase()}`;
    if (seenAdditional.has(key)) return;
    seenAdditional.add(key);
    additionalPoints.push({ type, value });
  };

  const ownerNameKey = nameDedupeKey(fullName);
  const ownerCompanyNorm = ctx.companyName ? normalizeCompanyName(ctx.companyName) : null;
  for (const a of collectAcrossRootsFast(roots, isAnchorWithHref)) {
    if (isExcluded(a)) continue;
    const resolved = resolveHrefSafe(a.getAttribute('href'), ctx.pageUrl);
    if (!resolved || /^(?:mailto|tel):/iu.test(resolved)) continue;
    if (isShareOrActionSocialUrl(resolved)) continue;

    // 若锚点文字本身是另一个不同自然人的姓名（如 "Reports to <a>Mary Jones</a>"），绝不将该链接挂到当前卡主名下
    const anchorVisibleName = validateCardPersonName(a.textContent ?? '', ownerCompanyNorm);
    if (anchorVisibleName && nameDedupeKey(anchorVisibleName) !== ownerNameKey) {
      continue;
    }

    // 先检查是否为明确的公司主页/官方账号链接（LinkedIn /company、XING /pages、YouTube 官方频道、LINE @ 官方号、KakaoTalk 官方频道）→ 路由到公司级，绝不污染个人
    const companySocial = classifyCompanyChannelUrl(resolved, { countryHint: ctx.countryHint });
    const isUnambiguousOfficialChannel = Boolean(
      companySocial &&
        (companySocial.channel === 'linkedin' ||
          companySocial.channel === 'xing' ||
          companySocial.channel === 'youtube' ||
          (companySocial.channel === 'line' &&
            (/\/ti\/p\/@/iu.test(companySocial.value) || /^line:@/iu.test(companySocial.value))) ||
          (companySocial.channel === 'kakao' &&
            /^https:\/\/pf\.kakao\.com\//iu.test(companySocial.value)) ||
          (companySocial.channel === 'zalo' && /zalo\.me\/(?:g|s)\//iu.test(companySocial.value))),
    );
    if (companySocial && isUnambiguousOfficialChannel) {
      ctx.pushCompanyChannel({
        channel: companySocial.channel,
        value: companySocial.value,
        subjectVerified: isSubjectVerifiedByOrigin(companySocial.channel, ctx.sourceOrigin),
        ...(companySocial.channel === 'line' ||
        companySocial.channel === 'kakao' ||
        companySocial.channel === 'zalo'
          ? { messagingSourceContext: 'corporate_channel_label' as const }
          : {}),
        sourceUrl: ctx.pageUrl,
      });
      continue;
    }

    // 若与全站文档级页脚公司社媒完全同链接，说明卡片嵌入了公司社媒图标而非该高管个人号 → 路由到公司级
    if (companySocial && ctx.footerSocialUrls.has(companySocial.value.toLowerCase())) {
      ctx.pushCompanyChannel({
        channel: companySocial.channel,
        value: companySocial.value,
        subjectVerified: isSubjectVerifiedByOrigin(companySocial.channel, ctx.sourceOrigin),
        ...(COMPANY_MESSAGING_CHANNEL_KINDS.has(companySocial.channel)
          ? { messagingSourceContext: 'document_footer' as const }
          : {}),
        sourceUrl: ctx.pageUrl,
      });
      continue;
    }

    const personalSocial = classifyPersonalSocialOrImUrl(resolved, {
      allowOwnSiteEntertainment: ctx.sourceOrigin === 'own_website',
      countryHint: ctx.countryHint,
    });
    if (!personalSocial) continue;
    if (personalSocial.type === 'whatsapp') {
      const waLabel = extractOwnWhatsappLabelForAnchor(a, primaryStopRoot);
      const isCompanyWa =
        isCompanyLabeledWhatsappText(waLabel) ||
        ctx.companyWhatsappValues.has(personalSocial.value.toLowerCase());
      if (isCompanyWa) {
        ctx.pushCompanyChannel({
          channel: 'whatsapp',
          value: personalSocial.value,
          subjectVerified: isSubjectVerifiedByOrigin('whatsapp', ctx.sourceOrigin),
          messagingSourceContext: isCompanyLabeledWhatsappText(waLabel)
            ? 'corporate_channel_label'
            : 'document_footer',
          sourceUrl: ctx.pageUrl,
        });
      } else {
        if (hasRoleOrHonorificForPhoneBinding && !whatsapp) whatsapp = personalSocial.value;
        ctx.recordPersonalWhatsapp(personalSocial.value);
      }
    } else if (personalSocial.type === 'linkedin') {
      // 防 CMS 模板复制遗留的他人 LinkedIn /in/first-last 链接（slug 含 2+ 个英文名段且与当前卡主姓名 0 重叠）
      const slugMatch = /\/(?:in|pub)\/([^/?#]+)/iu.exec(personalSocial.value);
      const slugTokens = (slugMatch?.[1] ?? '')
        .toLowerCase()
        .split(/[-_]+/u)
        .filter((t) => /^[a-z]{3,}$/u.test(t) && !/^(?:com|net|org|inc|llc|ltd|gmbh|mx|de|fr|uk|us|br|ceo|cfo|cto|cpo|vp)$/u.test(t));
      const ownerTokens = ownerNameKey.split(/\s+/u).filter((t) => t.length >= 2);
      const isClearlyAnotherPersonSlug =
        slugTokens.length >= 2 &&
        ownerTokens.length >= 2 &&
        !slugTokens.some((st) =>
          ownerTokens.some(
            (ot) =>
              st.includes(ot) ||
              ot.includes(st) ||
              (st.length >= 3 && ot.length >= 3 && st.slice(0, 3) === ot.slice(0, 3)),
          ),
        );
      if (!isClearlyAnotherPersonSlug && !linkedin) linkedin = personalSocial.value;
    } else if (personalSocial.type === 'xing') {
      if (!xing) xing = personalSocial.value;
    } else {
      pushAdditional(personalSocial.type, personalSocial.value);
    }
  }

  for (const handle of extractTextImHandles(cardText, { countryHint: ctx.countryHint })) {
    pushAdditional(handle.channel, handle.value);
  }

  const primaryEmail = emails[0];
  const hasAnySignal =
    Boolean(primaryEmail) ||
    Boolean(primaryPhone) ||
    Boolean(whatsapp) ||
    Boolean(linkedin) ||
    Boolean(xing) ||
    additionalPoints.length > 0 ||
    Boolean(title);

  if (!hasAnySignal) return null;

  // 非语义通用容器（普通 div/section/p）必须至少命中一项正向人员身份证据，
  // 防止任意营销标题/按钮文案（如 "Pan India Presence"、"Save Listing"）加公司电话被误建为自然人名片
  const hasCorroboratedPersonIdentity =
    Boolean(ctx.isSemanticCard) ||
    Boolean(ctx.hasExplicitPersonEvidence) ||
    Boolean(title) ||
    Boolean(primaryEmail) ||
    Boolean(linkedin) ||
    Boolean(xing) ||
    (Boolean(cardRoleText) && (EXTENDED_PERSON_ROLE_RE.test(cardRoleText) || hasPersonRoleTitle(cardRoleText)));
  if (!hasCorroboratedPersonIdentity) return null;

  return {
    fullName,
    ...(title ? { title } : {}),
    ...(primaryEmail ? { email: primaryEmail } : {}),
    ...(primaryPhone ? { phone: primaryPhone.value, phoneType: primaryPhone.phoneType } : {}),
    ...(primaryPhone?.phoneExt ? { phoneExt: primaryPhone.phoneExt } : {}),
    ...(additionalPhones.length > 0 ? { additionalPhones } : {}),
    ...(whatsapp ? { whatsapp } : {}),
    ...(linkedin ? { linkedin } : {}),
    ...(xing ? { xing } : {}),
    ...(additionalPoints.length > 0 ? { additionalPoints } : {}),
    sourcePage: ctx.pageUrl,
    sourceKind: 'dom_card',
  };
}

/** 尝试按同级标题（h1–h6）把扁平多槽位容器（如 A1）切分为互不重叠的子块。 */
function partitionFlatContainerByHeadings(container: Element): Element[][] | null {
  const children = Array.from(container.children).filter((c) => !SKIP_DOM_TAGS.has(c.localName));
  if (children.length < 2) return null;
  const headingLevels = children
    .map((c) => (/^h([1-6])$/u.exec(c.localName)?.[1] ? Number(c.localName.slice(1)) : null))
    .filter((lvl): lvl is number => lvl !== null);
  if (headingLevels.length < 2) return null;
  const minLevel = Math.min(...headingLevels);
  const splitTag = `h${minLevel}`;
  const splitIndices: number[] = [];
  for (let i = 0; i < children.length; i += 1) {
    if (children[i]!.localName === splitTag) splitIndices.push(i);
  }
  if (splitIndices.length < 2) return null;

  const segments: Element[][] = [];
  for (let s = 0; s < splitIndices.length; s += 1) {
    const start = splitIndices[s]!;
    const end = s + 1 < splitIndices.length ? splitIndices[s + 1]! : children.length;
    segments.push(children.slice(start, end));
  }
  return segments;
}

// ---------------------------------------------------------------------------
// 6. 主入口：三阶段 HTML 归属状态机（JSON-LD + DOM 人员卡 → 公司公共渠道 → 页面级共用号收敛）
// ---------------------------------------------------------------------------

export function extractStructuredChannelsAndPeopleFromDocument(
  document: Document,
  input: Omit<StructuredHtmlContactExtractionInput, 'html'>,
  internalOpts?: {
    readonly budget?: ExtractionBudgetGuard;
    readonly htmlChars?: number;
  },
): StructuredHtmlExtractionResult {
  if (!document || (!document.documentElement && (document.children?.length ?? 0) === 0)) {
    logExtractorSafetyAbort('parse_empty_root', {
      host: sanitizeHostForLog(input.pageUrl),
      htmlChars: internalOpts?.htmlChars ?? 0,
    });
    return emptyStructuredExtractionResult();
  }

  const maxElapsedMs =
    typeof input.maxElapsedMs === 'number' && Number.isFinite(input.maxElapsedMs) && input.maxElapsedMs > 0
      ? input.maxElapsedMs
      : DEFAULT_MAX_EXTRACT_ELAPSED_MS;
  const maxWorkUnits =
    typeof input.maxWorkUnits === 'number' && Number.isFinite(input.maxWorkUnits) && input.maxWorkUnits > 0
      ? input.maxWorkUnits
      : DEFAULT_MAX_EXTRACT_WORK_UNITS;
  const budget = internalOpts?.budget ?? new ExtractionBudgetGuard(maxElapsedMs, maxWorkUnits);
  const htmlChars = internalOpts?.htmlChars ?? 0;
  const isDirectoryInput = input.sourceOrigin === 'directory' || input.pageKind === 'directory';
  const textCap = isDirectoryInput ? DIRECTORY_DOM_TEXT_CACHE_CAP : DEFAULT_DOM_TEXT_CACHE_CAP;
  const docKey = document as unknown as object;

  try {
    const domIndex = buildDomPerfIndex(document, input.pageUrl, textCap, budget);
    activeDocIndexMap.set(docKey, domIndex);
    try {
      return extractStructuredChannelsAndPeopleFromIndexedDocument(document, domIndex, input);
    } finally {
      activeDocIndexMap.delete(docKey);
    }
  } catch (err) {
    if (err instanceof ExtractionBudgetExceededError) {
      logExtractorSafetyAbort('budget_exceeded', {
        reason: err.reason,
        phase: err.phase,
        host: sanitizeHostForLog(input.pageUrl),
        htmlChars,
        elapsedMs: Math.round(err.elapsedMs),
        workUnits: err.workUnits,
      });
      return emptyStructuredExtractionResult();
    }
    logExtractorSafetyAbort('runtime_error', {
      host: sanitizeHostForLog(input.pageUrl),
      htmlChars,
      errorName: err instanceof Error ? err.name : 'UnknownError',
    });
    return emptyStructuredExtractionResult();
  }
}

const STAGE2_BLOCK_TEXT_KEYWORD_RE =
  /whats\s*app|\bwa\b|wechat|weixin|微信|telegram|\btg\b|телеграм|line|ไลน์|zalo|viber|kakao|카카오|(?:facebook|fb|instagram|instagr|linkedin|xing|twitter|youtube|tiktok|vk|wa|whatsapp|lin|zalo|viber|kakao|t|m|x)\.(?:com|me|ee|am|dog)\//iu;

function hasAtLeastNDigits(str: string, minDigits: number): boolean {
  let count = 0;
  for (let i = 0; i < str.length; i += 1) {
    const c = str.charCodeAt(i);
    if (c >= 0x30 && c <= 0x39) {
      count += 1;
      if (count >= minDigits) return true;
    }
  }
  return false;
}

function blockMayContainStage2Contact(rawBlock: string): boolean {
  if (rawBlock.includes('@')) return true;
  if (hasAtLeastNDigits(rawBlock, 7)) return true;
  return STAGE2_BLOCK_TEXT_KEYWORD_RE.test(rawBlock);
}

function extractStructuredChannelsAndPeopleFromIndexedDocument(
  document: Document,
  domIndex: DomPerfIndex,
  input: Omit<StructuredHtmlContactExtractionInput, 'html'>,
): StructuredHtmlExtractionResult {
  const budget = domIndex.budget;
  const lineHasPersonCtx = (line: string): boolean => lineHasPersonContextCached(line, domIndex);
  const companyNorm = input.companyName ? normalizeCompanyName(input.companyName) : null;
  const countryHint = resolveCompanyPhoneCountryHint({
    country: input.countryHint,
    domain: input.companyDomain,
    url: input.pageUrl,
  });

  const people: StructuredPersonCard[] = [];
  const peopleByKey = new Map<string, number>();
  const companyChannels: StructuredCompanyChannel[] = [];
  const companyChannelMap = new Map<string, number>();
  const publishedNumbers: StructuredPublishedNumberCandidate[] = [];
  const publishedNumberMap = new Map<string, number>();
  const supplierPortalUrls: string[] = [];
  const formUrls: string[] = [];
  const seenSupplierPortals = new Set<string>();
  const seenFormUrls = new Set<string>();
  const personalOrAmbiguousWhatsapps = new Set<string>();

  const THIRD_PARTY_CREDIT_OR_HOST_RE =
    /(?<![\p{L}\p{N}_])(?:designed\s+by|powered\s+by|developed\s+by|website\s+by|web\s*design\s+by|created\s+by|built\s+by|site\s+by|realizzato\s+da|r[ée]alis[ée]\s+par|dise[ñn]ado\s+por|desenvolvido\s+por|erstellt\s+von|gestaltet\s+von|webagentur|hosted\s+by)(?![\p{L}\p{N}_])|(?:网站建设|技术支持\s*[:：]|设计制作\s*[:：])/iu;

  const isThirdPartyCreditContext = (text: string): boolean =>
    Boolean(text && THIRD_PARTY_CREDIT_OR_HOST_RE.test(text));

  const extractCleanLabelFromSnippet = (
    rawSnippet: string | undefined,
    opts?: { readonly hasIcon?: boolean; readonly plaintextSafe?: boolean },
  ): { readonly labelStatus: NumberLabelStatus; readonly rawLabel?: string } => {
    if (rawSnippet) {
      // 剥离号码数字、邮箱、URL 与占位括号，只留干净字段/部门/位置标签原文
      const stripped = rawSnippet
        .replace(/https?:\/\/\S+/giu, ' ')
        .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, ' ')
        .replace(/\+?[0-9][0-9()\s.\-–—/]{5,24}[0-9]/gu, ' ')
        .replace(/\[图标:[^\]]*\]/gu, ' ')
        .trim();
      const cleaned = opts?.plaintextSafe
        ? sanitizePlaintextCompanyLabel(stripped)
        : sanitizeRawLabel(stripped);
      if (cleaned && /[\p{L}]/u.test(cleaned)) {
        return { labelStatus: 'explicit_label', rawLabel: cleaned };
      }
    }
    return { labelStatus: opts?.hasIcon ? 'icon_only' : 'no_label_on_page' };
  };

  const elementHasChannelIcon = (el: Element | null | undefined): boolean => {
    if (!el) return false;
    const cls = (el.getAttribute('class') ?? '').toLowerCase();
    if (/(?:icon|fa-|bi-|mdi-|svg|whatsapp|phone|tel|zalo|viber|line|telegram|wechat)/u.test(cls)) {
      return true;
    }
    return Boolean(el.querySelector?.('svg, i, img'));
  };

  const PUBLISHED_SCOPE_PRIORITY: Readonly<Record<'COMPANY_HOTLINE' | 'UNVERIFIED', number>> = {
    UNVERIFIED: 1,
    COMPANY_HOTLINE: 2,
  };
  const PUBLISHED_TIER_PRIORITY: Readonly<Record<NumberCredibilityTier, number>> = {
    LOW: 1,
    MEDIUM: 2,
    HIGH: 3,
    VERIFIED: 4,
  };
  const LABEL_STATUS_PRIORITY: Readonly<Record<NumberLabelStatus, number>> = {
    no_label_on_page: 1,
    icon_only: 2,
    explicit_label: 3,
  };

  const pushPublishedNumber = (cand: StructuredPublishedNumberCandidate) => {
    if (publishedNumbers.length >= MAX_COMPANY_CHANNELS_PER_PAGE) return;
    if (!isNumberChannelKind(cand.channel)) return;
    const canonVal = canonicalizeNumberValueForKey(cand.channel, cand.value);
    const key = `${cand.channel}|${canonVal}|${cand.phoneExt ?? ''}`;
    const existingIdx = publishedNumberMap.get(key);
    if (existingIdx !== undefined) {
      const prev = publishedNumbers[existingIdx]!;
      const upgradeScope =
        PUBLISHED_SCOPE_PRIORITY[cand.attributionScope] >
        PUBLISHED_SCOPE_PRIORITY[prev.attributionScope];
      const upgradeLabel =
        LABEL_STATUS_PRIORITY[cand.labelStatus] > LABEL_STATUS_PRIORITY[prev.labelStatus] &&
        (cand.labelStatus !== 'explicit_label' || Boolean(cand.rawLabel));
      const upgradeCred =
        upgradeScope ||
        PUBLISHED_TIER_PRIORITY[cand.credibilityTier] >
          PUBLISHED_TIER_PRIORITY[prev.credibilityTier] ||
        (cand.credibilityTier === prev.credibilityTier && cand.confidence > prev.confidence);
      const nextScope = upgradeScope ? cand.attributionScope : prev.attributionScope;
      const nextTier: NumberCredibilityTier =
        nextScope === 'UNVERIFIED'
          ? 'LOW'
          : upgradeCred
            ? cand.credibilityTier
            : prev.credibilityTier;
      const nextConfidence =
        nextScope === 'UNVERIFIED'
          ? Math.min(49, Math.max(prev.confidence, cand.confidence))
          : upgradeCred
            ? cand.confidence
            : prev.confidence;
      publishedNumbers[existingIdx] = {
        ...prev,
        attributionScope: nextScope,
        ...(upgradeScope
          ? {
              unassignedReason: cand.unassignedReason,
              pageLocation: cand.pageLocation,
              attributionMethod: cand.attributionMethod,
              ...(cand.phoneSourceContext ? { phoneSourceContext: cand.phoneSourceContext } : {}),
              ...(cand.messagingSourceContext
                ? { messagingSourceContext: cand.messagingSourceContext }
                : {}),
            }
          : {}),
        ...(upgradeLabel
          ? {
              labelStatus: cand.labelStatus,
              ...(cand.rawLabel ? { rawLabel: cand.rawLabel } : {}),
            }
          : {}),
        ...((!prev.phoneType || prev.phoneType === 'unknown') && cand.phoneType && cand.phoneType !== 'unknown'
          ? { phoneType: cand.phoneType }
          : {}),
        ...(!prev.phoneExt && cand.phoneExt ? { phoneExt: cand.phoneExt } : {}),
        credibilityTier: nextTier,
        confidence: nextConfidence,
      };
      return;
    }
    publishedNumberMap.set(key, publishedNumbers.length);
    publishedNumbers.push(cand);
  };

  /**
   * N5 建议 7（Step A→B→C）公司/正文电话统一分流器：
   * - 仅按 Step A 合法性与第三方主体过滤（不再因 `MOBILE`/`FIXED_LINE_OR_MOBILE` 丢弃）；
   * - 有正面公司证据 + 明确非手机固话（`landline`/`toll_free`/`voip`）→ 明文 `companyChannels`（带齐 7 项归属）；
   * - 有正面公司证据 + `mobile`/`unknown`/带手机标签 → 加密 `publishedNumbers`（`COMPANY_HOTLINE`）；
   * - 无正面公司证据（含正文无标签座机/混编号/裸手机）→ 加密 `publishedNumbers`（`UNVERIFIED`）。
   */
  const routePhoneCandidateByEvidence = (args: {
    readonly parsed: ParsedPhoneMetadata;
    readonly phoneCtx: CompanyChannelPhoneSourceContext | null;
    readonly labelText?: string;
    readonly hasIcon?: boolean;
    readonly explicitMobileLabel?: boolean;
    readonly isSharedAcrossCards?: boolean;
    readonly nearPersonOrAmbiguous?: boolean;
    readonly pageLocationOverride?: NumberPageLocation;
    readonly attributionMethodOverride?: NumberAttributionMethod;
    readonly sourcePath: string;
  }) => {
    if (isThirdPartyCreditContext(args.labelText ?? '')) return;
    const explicitType: ContactPhoneType | undefined = args.explicitMobileLabel
      ? 'mobile'
      : args.parsed.phoneType;
    const routing = classifyPhoneFactForRouting(args.parsed.e164, {
      countryHint,
      explicitPhoneType: explicitType,
    });
    if (!routing.valid || !routing.e164) return;

    const effectivePhoneType = routing.contactPhoneType;
    const pageLocation =
      args.pageLocationOverride ??
      (args.phoneCtx
        ? mapPhoneSourceContextToPageLocation(args.phoneCtx, input.pageKind)
        : args.nearPersonOrAmbiguous
          ? 'person_card'
          : 'body_text');
    const hasPositiveCompanyEvidence = Boolean(
      args.isSharedAcrossCards ||
        (args.phoneCtx &&
          args.phoneCtx !== 'generic_page_text' &&
          args.phoneCtx !== 'person_context' &&
          args.phoneCtx !== 'unknown'),
    );

    if (hasPositiveCompanyEvidence) {
      const effectiveCtx: CompanyChannelPhoneSourceContext =
        args.phoneCtx ?? 'corporate_switchboard_label';
      const method: NumberAttributionMethod =
        args.attributionMethodOverride ??
        (args.isSharedAcrossCards
          ? 'dom_shared_deduction'
          : effectiveCtx === 'json_ld_org'
            ? 'json_ld_structured'
            : input.sourceOrigin === 'directory' || input.sourceOrigin === 'trade_fair'
              ? 'structured_source_api'
              : 'dom_explicit_label');

      if (routing.plaintextSwitchboardAllowed && !args.explicitMobileLabel) {
        const verdict = evaluateCompanyChannelPhone(routing.e164, {
          countryHint,
          sourceContext: effectiveCtx,
          nearPerson: false,
          sourcePath: args.sourcePath,
        });
        if (verdict.allowed) {
          const labelMeta = extractCleanLabelFromSnippet(args.labelText, {
            hasIcon: args.hasIcon,
            plaintextSafe: true,
          });
          const cred = computeCredibilityForScope({
            scope: 'COMPANY_SWITCHBOARD',
            pageLocation,
            attributionMethod: method,
            labelStatus: labelMeta.labelStatus,
          });
          pushCompanyChannel({
            channel: 'phone',
            value: routing.e164,
            phoneType: effectivePhoneType,
            ...(args.parsed.phoneExt ? { phoneExt: args.parsed.phoneExt } : {}),
            subjectVerified: true,
            phoneSourceContext: effectiveCtx,
            sourceUrl: input.pageUrl,
            labelStatus: labelMeta.labelStatus,
            ...(labelMeta.rawLabel ? { rawLabel: labelMeta.rawLabel } : {}),
            pageLocation,
            attributionMethod: method,
            credibilityTier: cred.credibilityTier,
            confidence: cred.confidence,
          });
          return;
        }
      }

      // 有公司证据但属 mobile / unknown / 带手机词 → 加密进「官网公布号码 · 公司热线」
      const labelMeta = extractCleanLabelFromSnippet(args.labelText, {
        hasIcon: args.hasIcon,
        plaintextSafe: false,
      });
      const cred = computeCredibilityForScope({
        scope: 'COMPANY_HOTLINE',
        pageLocation,
        attributionMethod: method,
        labelStatus: labelMeta.labelStatus,
      });
      pushPublishedNumber({
        channel: 'phone',
        value: routing.e164,
        phoneType: effectivePhoneType,
        ...(args.parsed.phoneExt ? { phoneExt: args.parsed.phoneExt } : {}),
        attributionScope: 'COMPANY_HOTLINE',
        unassignedReason: args.isSharedAcrossCards
          ? 'shared_mobile_across_staff'
          : effectiveCtx === 'corporate_switchboard_label'
            ? 'department_or_branch_mobile'
            : 'corporate_mobile',
        labelStatus: labelMeta.labelStatus,
        ...(labelMeta.rawLabel ? { rawLabel: labelMeta.rawLabel } : {}),
        pageLocation,
        attributionMethod: method,
        credibilityTier: cred.credibilityTier,
        confidence: cred.confidence,
        sourceUrl: input.pageUrl,
        phoneSourceContext: effectiveCtx,
      });
      return;
    }

    // 无正面公司证据（正文裸号、无证据座机/混编号、模糊人员区暂存）→ 加密进「官网公布号码 · 未核实」
    const labelMeta = extractCleanLabelFromSnippet(args.labelText, {
      hasIcon: args.hasIcon,
      plaintextSafe: false,
    });
    const method: NumberAttributionMethod =
      args.attributionMethodOverride ??
      (args.nearPersonOrAmbiguous ? 'whitelist_fallback_quarantine' : 'dom_explicit_label');
    const cred = computeCredibilityForScope({
      scope: 'UNVERIFIED',
      pageLocation,
      attributionMethod: method,
      labelStatus: labelMeta.labelStatus,
    });
    pushPublishedNumber({
      channel: 'phone',
      value: routing.e164,
      phoneType: effectivePhoneType,
      ...(args.parsed.phoneExt ? { phoneExt: args.parsed.phoneExt } : {}),
      attributionScope: 'UNVERIFIED',
      unassignedReason: args.nearPersonOrAmbiguous
        ? 'whitelist_fallback'
        : effectivePhoneType === 'landline'
          ? 'unverified_landline'
          : 'unlabelled_body_channel',
      labelStatus: labelMeta.labelStatus,
      ...(labelMeta.rawLabel ? { rawLabel: labelMeta.rawLabel } : {}),
      pageLocation,
      attributionMethod: method,
      credibilityTier: cred.credibilityTier,
      confidence: cred.confidence,
      sourceUrl: input.pageUrl,
      ...(args.phoneCtx ? { phoneSourceContext: args.phoneCtx } : {}),
    });
  };

  // The URL shape identifies the kind of profile. Check ownership before deduplication
  // and the page cap, including callbacks from person cards.
  const belongsToSite = (url: string) => isCompanyWebsiteEvidenceUrl(
    url, input.companyDomain ?? input.pageUrl, { verifiedOrigins: input.verifiedOrigins },
  );
  const isSiteSource = belongsToSite(input.pageUrl);
  if (input.sourceOrigin === 'own_website' && input.companyDomain && !isSiteSource) {
    return emptyStructuredExtractionResult();
  }
  const declaredProfiles = new Set<string>();
  const personalProfiles = new Set<string>();
  let profileCount = 0;
  let unverifiedImCount = 0;
  const enforceMessagingWhitelist = input.enforceMessagingWhitelist !== false;
  let profilesExamined = 0;
  let profileLimitReached = false;
  const pushCompanyChannel = (ch: StructuredCompanyChannel, evidence?: 'site' | 'json_ld') => {
    // Text handles and URLs require the same owner. Numeric IM stays on
    // the separate published-number path and never becomes a public profile.
    const profile = isPublicProfile(ch) || (COMPANY_MESSAGING_CHANNEL_KINDS.has(ch.channel) &&
      !isPhoneNumberBearingChannelValue(ch.channel, ch.value));
    if (profile) {
      profilesExamined++;
      if (input.sourceOrigin === 'own_website' &&
          (!isSiteSource || !evidence || personalProfiles.has(ch.value.toLowerCase()))) return;
      if (evidence === 'json_ld') declaredProfiles.add(ch.value.toLowerCase());
    }
    const key =
      ch.channel === 'phone'
        ? `phone:${ch.value}|${ch.phoneExt ?? ''}`
        : `${ch.channel}:${ch.value.toLowerCase()}`;
    const existingIdx = companyChannelMap.get(key);
    if (existingIdx !== undefined) {
      const prev = companyChannels[existingIdx]!;
      const nextVerified = prev.subjectVerified || ch.subjectVerified;
      const nextMsgCtx =
        !isVerifiedCorporateMessagingContext(prev.messagingSourceContext) &&
        isVerifiedCorporateMessagingContext(ch.messagingSourceContext)
          ? ch.messagingSourceContext
          : prev.messagingSourceContext;
      const nextPhoneType =
        prev.channel === 'phone' &&
        (!prev.phoneType || prev.phoneType === 'unknown') &&
        ch.phoneType &&
        ch.phoneType !== 'unknown'
          ? ch.phoneType
          : prev.phoneType;
      const nextLabelStatus =
        (!prev.labelStatus || prev.labelStatus !== 'explicit_label') &&
        ch.labelStatus === 'explicit_label' &&
        ch.rawLabel
          ? ch.labelStatus
          : prev.labelStatus;
      const nextRawLabel =
        nextLabelStatus === 'explicit_label' ? (ch.rawLabel ?? prev.rawLabel) : prev.rawLabel;
      if (
        nextVerified !== prev.subjectVerified ||
        nextMsgCtx !== prev.messagingSourceContext ||
        nextPhoneType !== prev.phoneType ||
        nextLabelStatus !== prev.labelStatus
      ) {
        companyChannels[existingIdx] = {
          ...prev,
          subjectVerified: nextVerified,
          ...(nextPhoneType ? { phoneType: nextPhoneType } : {}),
          ...(nextMsgCtx ? { messagingSourceContext: nextMsgCtx } : {}),
          ...(nextLabelStatus ? { labelStatus: nextLabelStatus } : {}),
          ...(nextRawLabel ? { rawLabel: nextRawLabel } : {}),
        };
      }
      return;
    }
    // Budget unique profiles independently from email, phone and form rows.
    if (profile && enforceMessagingWhitelist && COMPANY_MESSAGING_CHANNEL_KINDS.has(ch.channel) &&
        !isVerifiedCorporateMessagingContext(ch.messagingSourceContext)) {
      // This limit protects the pending review pool. It does not truncate a public profile.
      if (unverifiedImCount >= MAX_COMPANY_CHANNELS_PER_PAGE) return;
      unverifiedImCount++;
    } else if (profile) {
      if (profileCount >= MAX_COMPANY_CHANNELS_PER_PAGE) {
        profileLimitReached = true;
        return;
      }
      profileCount++;
    } else if (companyChannels.length - profileCount - unverifiedImCount >= MAX_COMPANY_CHANNELS_PER_PAGE) return;
    companyChannelMap.set(key, companyChannels.length);
    companyChannels.push(ch);
    if (ch.channel === 'supplier_portal' && !seenSupplierPortals.has(ch.value)) {
      seenSupplierPortals.add(ch.value);
      supplierPortalUrls.push(ch.value);
    }
    if (ch.channel === 'form_url' && !seenFormUrls.has(ch.value)) {
      seenFormUrls.add(ch.value);
      formUrls.push(ch.value);
    }
  };

  const mergeOrPushPerson = (card: StructuredPersonCard) => {
    if (people.length >= MAX_PERSON_CARDS_PER_PAGE) return;
    const key = nameDedupeKey(card.fullName);
    if (!key) return;
    const idx = peopleByKey.get(key);
    if (idx === undefined) {
      peopleByKey.set(key, people.length);
      people.push(card);
      return;
    }
    const prev = people[idx]!;
    // 同页同名合并补全（如 JSON-LD Person + DOM 卡片指向同一人）：仅当无独占渠道冲突时合并
    if (prev.email && card.email && prev.email !== card.email) return;
    if (prev.whatsapp && card.whatsapp && prev.whatsapp !== card.whatsapp) return;
    if (prev.linkedin && card.linkedin && prev.linkedin !== card.linkedin) return;
    if (prev.xing && card.xing && prev.xing !== card.xing) return;

    const mergedAdditionalPhones: StructuredPersonPhone[] = [
      ...(prev.additionalPhones ?? []),
    ];
    const seenPhones = new Set<string>([
      ...(prev.phone ? [`${prev.phone}|${prev.phoneExt ?? ''}`] : []),
      ...mergedAdditionalPhones.map((p) => `${p.value}|${p.phoneExt ?? ''}`),
    ]);
    const incomingPhones: StructuredPersonPhone[] = [
      ...(card.phone
        ? [
            {
              value: card.phone,
              phoneType: card.phoneType ?? 'unknown',
              ...(card.phoneExt ? { phoneExt: card.phoneExt } : {}),
              isDirectOrMobile: card.phoneType === 'mobile' || Boolean(card.phoneExt),
            },
          ]
        : []),
      ...(card.additionalPhones ?? []),
    ];
    let primaryPhone = prev.phone;
    let primaryPhoneType = prev.phoneType;
    let primaryPhoneExt = prev.phoneExt;
    for (const p of incomingPhones) {
      const pKey = `${p.value}|${p.phoneExt ?? ''}`;
      if (seenPhones.has(pKey)) continue;
      seenPhones.add(pKey);
      if (!primaryPhone) {
        primaryPhone = p.value;
        primaryPhoneType = p.phoneType;
        primaryPhoneExt = p.phoneExt;
      } else {
        mergedAdditionalPhones.push(p);
      }
    }

    const mergedPoints = [...(prev.additionalPoints ?? [])];
    const seenPts = new Set(mergedPoints.map((p) => `${p.type}:${p.value.toLowerCase()}`));
    for (const pt of card.additionalPoints ?? []) {
      const ptKey = `${pt.type}:${pt.value.toLowerCase()}`;
      if (seenPts.has(ptKey)) continue;
      seenPts.add(ptKey);
      mergedPoints.push(pt);
    }

    people[idx] = {
      ...prev,
      title: prev.title ?? card.title,
      email: prev.email ?? card.email,
      ...(primaryPhone ? { phone: primaryPhone, phoneType: primaryPhoneType } : {}),
      ...(primaryPhoneExt ? { phoneExt: primaryPhoneExt } : {}),
      ...(mergedAdditionalPhones.length > 0 ? { additionalPhones: mergedAdditionalPhones } : {}),
      whatsapp: prev.whatsapp ?? card.whatsapp,
      linkedin: prev.linkedin ?? card.linkedin,
      xing: prev.xing ?? card.xing,
      ...(mergedPoints.length > 0 ? { additionalPoints: mergedPoints } : {}),
    };
  };

  // -------------------------------------------------------------------------
  // 阶段 0：预扫文档级页脚与公司地址的总机/公司号（含手机号，按 E.164 比对防错挂人，#1349 留给写库过滤）、
  // 公司 WhatsApp 与公司社媒（B2/B3/B5）。严格排除人员卡内部 <footer>、hCard <address> 与页脚内嵌员工条目！
  // -------------------------------------------------------------------------
  const companySwitchboardE164s = new Set<string>();
  const explicitCorporateLabeledSwitchboardE164s = new Set<string>();
  const companySwitchboardKeys = new Set<string>();
  const companyWhatsappValues = new Set<string>();
  const companyOwnedExplicitWaE164s = new Set<string>();
  const personalOrDroppedPhoneE164s = new Set<string>();
  const personalOrAmbiguousImValues = new Set<string>();
  const footerSocialUrls = new Set<string>();
  // A heading describes its group. Account names (e.g. 'Apex Partners')
  // and generic site-wide branding do not describe a third-party relationship.
  const COMPANY_SOCIAL_BAR_LABEL_RE =
    /^(?:follow\s*us(?:\s*on)?|segui(?:ci)?\s*su|suivez[- ]nous|s[íi]guenos|siga[- ]nos|folge(?:n\s*sie)?\s*uns|redes\s*sociais|redes\s*sociales|r[ée]seaux\s*sociaux|soziale\s*medien|sosyal\s*medya|social\s*(?:media|links|channels)?|sns(?:\s*모음)?)\s*[:：]?$/iu;
  const precedingLabels = new Map<Element, string>();
  const precedingLabel = (el: Element): string => {
    const cached = precedingLabels.get(el);
    if (cached !== undefined) return cached;
    let node = el.previousSibling;
    let caption = '';
    while (node) {
      budget.tick('profile_label');
      if (node.nodeType === 3) {
        caption = readTrailingTrimmedText(node, 100);
        if (caption && !/^(?:&|and|,|\|)$/iu.test(caption)) break;
        caption = '';
      } else if (node.nodeType === 1) {
        const sibling = node as Element;
        if (sibling.localName === 'a') {
          const name = getNormTextBounded(sibling, 100) ?? '';
          if (otherGroup.test(name) || isThirdPartyCreditContext(name)) { caption = name; break; }
          const previous = precedingLabels.get(sibling);
          if (previous !== undefined) { caption = previous; break; }
        } else {
          if (/^(?:span|strong|b|em|small|label|h[1-6]|dt|p|div)$/u.test(sibling.localName) &&
              !domIndex.nodes.get(sibling)?.descAnchorCount) {
            const text = getNormTextBounded(sibling, 100) ?? '';
            // A completed contact row is not a heading for the following row.
            if (!blockMayContainStage2Contact(text) || otherGroup.test(text) || COMPANY_SOCIAL_BAR_LABEL_RE.test(text)) caption = text;
          }
          break;
        }
      }
      node = node.previousSibling;
    }
    precedingLabels.set(el, caption);
    return caption;
  };
  const foreignCaption = (text: string): boolean =>
    isThirdPartyCreditContext(text) || otherGroup.test(text.split(/[:：]/u, 1)[0]!.trim());
  const profileClasses = (el: Element): string =>
    [el.getAttribute('class'), el.getAttribute('id')].join(' ').replace(/([a-z])([A-Z])/gu, '$1 $2');
  const placementCache = new Map<Element, boolean>();
  const foreignPlacement = (el: Element): boolean => {
    const cached = placementCache.get(el);
    if (cached !== undefined) return cached;
    const path: Element[] = [];
    let blocked = false;
    for (let cur: Element | null = el; cur && cur.localName !== 'body'; cur = cur.parentElement) {
      const prior = placementCache.get(cur);
      if (prior !== undefined) { blocked = prior; break; }
      path.push(cur);
      if (FOREIGN_PROFILE_CONTAINER_RE.test(profileClasses(cur)) || foreignCaption(precedingLabel(cur)) ||
          foreignCaption(cur.getAttribute('aria-label') ?? '') ||
          ((cur.localName === 'a' || cur.localName === 'button') &&
           isThirdPartyCreditContext(getNormTextBounded(cur, 180) ?? ''))) {
        blocked = true;
        break;
      }
      if (domIndex.nodes.get(cur)?.isDocFooter) break;
    }
    for (const item of path) placementCache.set(item, blocked);
    return blocked;
  };

  const footerCandidates = domIndex.footerCandidates;
  const isAnchorInFooterPersonBlock = (a: Element, footerRoot: Element, labelCtx: string): boolean => {
    const anchorBlock = closestByTags(a, CLOSEST_FOOTER_UNIT_TAGS) ?? a.parentElement ?? footerRoot;
    const blockLines = readElementLines(anchorBlock, { includeWhatsappIconHints: true, includeFaxAndRowHints: true });
    const blockText = blockLines.join('\n').trim();
    const aText = getNormTextFullOrCached(a);
    const targetIdx = Math.max(
      0,
      blockLines.findIndex((l) => (aText && l.includes(aText)) || (labelCtx && l.includes(labelCtx))),
    );
    if (isFooterLineOrBlockInPersonContext(anchorBlock, blockLines, targetIdx, blockText)) {
      return true;
    }
    if (
      labelCtx &&
      (hasExplicitHonorificNamedPersonNearEnd(labelCtx) ||
        (!hasExplicitCorporateOrDepartmentPhoneLabel(labelCtx) &&
          !LEGAL_IMPRESSUM_BLOCK_RE.test(labelCtx) &&
          hasBroadPersonNameInText(labelCtx)))
    ) {
      return true;
    }
    // 独立个人执业者页脚（无企业法定形式、无强公司总机标签，含加粗人名 + 紧邻职务）
    const rootText = getNormTextBounded(footerRoot, 900);
    if (
      rootText !== null &&
      !CORPORATE_LEGAL_SUFFIX_RE.test(rootText) &&
      !LEGAL_IMPRESSUM_BLOCK_RE.test(rootText) &&
      !hasStrongCorporateSwitchboardLabel(rootText)
    ) {
      const boldNodes = collectDescendantsFast(
        footerRoot,
        (n) => {
          const t = n.localName;
          return t === 'b' || t === 'strong' || t === 'h1' || t === 'h2' || t === 'h3' || t === 'h4';
        },
        BIT_HEADING_EL,
      );
      for (const bNode of boldNodes) {
        if (!validateCardPersonName(getNormTextFullOrCached(bNode), companyNorm, { companyDomain: input.companyDomain })) {
          continue;
        }
        const nextTxt = bNode.nextElementSibling
          ? getNormTextBounded(bNode.nextElementSibling, 120)
          : (bNode.nextSibling?.textContent ?? '').replace(/\s+/gu, ' ').trim();
        if (nextTxt && nextTxt.length <= 120 && (EXTENDED_PERSON_ROLE_RE.test(nextTxt) || hasPersonRoleTitle(nextTxt))) {
          return true;
        }
      }
    }
    return false;
  };

  for (const el of footerCandidates) {
    budget.tick('stage0_footer');
    const isDocFooter = isDocumentLevelFooterElement(el);
    const isCompAddr = !isDocFooter && isCompanyAddressElement(el);
    if (!isDocFooter && !isCompAddr) continue;

    for (const a of collectDescendantsFast(el, isAnchorWithHref)) {
      budget.tick('stage0_footer_anchor');
      if (foreignPlacement(a)) continue;
      const href = a.getAttribute('href')?.trim() ?? '';
      if (/^(?:tel|callto):/iu.test(href) && !elementIsInFaxContext(a, el)) {
        const labelCtx = extractLocalLabelForAnchor(a, el);
        if (hasFaxPhoneLabel(labelCtx)) continue;
        const pBase = parsePhoneWithMetadata(href, { countryHint, labelContext: labelCtx });
        if (pBase) {
          let p = pBase;
          if (!p.phoneExt) {
            const trailingExt = findTrailingExtensionForElement(a, el);
            if (trailingExt) p = { ...p, phoneExt: trailingExt };
          }
          if (isAnchorInFooterPersonBlock(a, el, labelCtx)) {
            personalOrDroppedPhoneE164s.add(p.e164);
            continue;
          }
          if (elementHasWhatsappHint(a) || /whats\s*app/iu.test(labelCtx)) {
            companyWhatsappValues.add(p.e164.toLowerCase());
            companyOwnedExplicitWaE164s.add(p.e164);
          } else {
            companySwitchboardKeys.add(`${p.e164}|${p.phoneExt ?? ''}`);
            if (!p.phoneExt) {
              companySwitchboardE164s.add(p.e164);
              const unitEl = closestByTags(a, CLOSEST_FOOTER_UNIT_DIV_TAGS) ?? a;
              const footerUnitTxt = (getNormTextBounded(unitEl, 200) ?? (unitEl.textContent ?? '').slice(0, 200)).slice(0, 200);
              if (
                hasExplicitCorporateOrDepartmentPhoneLabel(labelCtx) ||
                hasExplicitCorporateOrDepartmentPhoneLabel(footerUnitTxt) ||
                hasStrongCorporateSwitchboardLabel(footerUnitTxt)
              ) {
                explicitCorporateLabeledSwitchboardE164s.add(p.e164);
              }
            }
          }
        }
      } else {
        const resolved = resolveHrefSafe(href, input.pageUrl);
        if (resolved) {
          const social = classifyCompanyChannelUrl(resolved, { countryHint });
          if (social) {
            if (social.channel === 'whatsapp') {
              const labelCtx = extractLocalLabelForAnchor(a, el);
              if (!isAnchorInFooterPersonBlock(a, el, labelCtx)) {
                companyWhatsappValues.add(social.value.toLowerCase());
                if (social.value.startsWith('+')) companyOwnedExplicitWaE164s.add(social.value);
              }
            } else if (isDocFooter) {
              footerSocialUrls.add(social.value.toLowerCase());
            }
          }
        }
      }
    }
    const footerUnits = collectDescendantsFast(el, (n) => CLOSEST_FOOTER_UNIT_TAGS.has(n.localName));
    const scanFooterUnit = (unit: Element, directOnly: boolean) => {
      budget.tick('stage0_footer_unit');
      if (foreignPlacement(unit)) return;
      const unitLines = readElementLines(unit, {
        skipElement: foreignPlacement,
        includeWhatsappIconHints: true,
        includeFaxAndRowHints: true,
        directInlineOnly: directOnly,
      });
      const unitCleanedBlock = stripFaxSegments(stripNonPhoneNumericNoise(unitLines.join('\n'))).trim();
      if (!unitCleanedBlock) return;
      const cleanedLines = unitCleanedBlock
        .split(/\r?\n/u)
        .map((l) => l.trim())
        .filter(Boolean);
      for (let li = 0; li < cleanedLines.length; li += 1) {
        const line = cleanedLines[li]!;
        if (foreignCaption(line)) continue;
        const waHits = extractExplicitWhatsAppFromText(line, countryHint);
        TEXT_PHONE_CANDIDATE_RE.lastIndex = 0;
        const phoneMatches = hasAtLeastNDigits(line, 7) ? Array.from(line.matchAll(TEXT_PHONE_CANDIDATE_RE)) : [];
        if (waHits.length === 0 && phoneMatches.length === 0) continue;
        const inFooterPerson = isFooterLineOrBlockInPersonContext(unit, cleanedLines, li, unitCleanedBlock);
        for (const waHit of waHits) {
          if (inFooterPerson) {
            personalOrDroppedPhoneE164s.add(waHit.value);
          } else {
            companyWhatsappValues.add(waHit.value.toLowerCase());
            if (waHit.value.startsWith('+')) companyOwnedExplicitWaE164s.add(waHit.value);
          }
        }
        for (const m of phoneMatches) {
          const mIdx = m.index ?? 0;
          if (isAddressHouseAndPostalSpan(line, mIdx, mIdx + m[0].length, m[0])) continue;
          const p = parsePhoneWithMetadata(m[0], { countryHint });
          if (!p) continue;
          const beforePhone = line.slice(Math.max(0, (m.index ?? 0) - 120), m.index ?? 0);
          if (inFooterPerson || hasExplicitHonorificNamedPersonNearEnd(beforePhone)) {
            personalOrDroppedPhoneE164s.add(p.e164);
          } else {
            companySwitchboardKeys.add(`${p.e164}|${p.phoneExt ?? ''}`);
            if (!p.phoneExt) {
              companySwitchboardE164s.add(p.e164);
              if (
                hasExplicitCorporateOrDepartmentPhoneLabel(line) ||
                hasExplicitCorporateOrDepartmentPhoneLabel(unitCleanedBlock) ||
                hasStrongCorporateSwitchboardLabel(unitCleanedBlock)
              ) {
                explicitCorporateLabeledSwitchboardE164s.add(p.e164);
              }
            }
          }
        }
      }
    };
    if (footerUnits.length > 0) {
      for (const unit of footerUnits) scanFooterUnit(unit, false);
      scanFooterUnit(el, true);
    } else {
      scanFooterUnit(el, false);
    }
  }

  // -------------------------------------------------------------------------
  // 阶段 1A：JSON-LD Organization / ContactPoint（先收公司总机/公司号与公司 WhatsApp）+ 合格 Person（M5）
  // -------------------------------------------------------------------------
  const jsonLdGraph = collectJsonLdGraphFromDocument(
    document,
    input.pageUrl,
    input.pageKind,
    domIndex.jsonLdScripts,
  );

  // Node identifiers join declarations. Only a URL property or an explicit
  // publisher edge anchors an organization to the operator of the site.
  const documentUrl = URL.parse(input.pageUrl);
  const siteIdentity = (urls: string[], ids: string[], standalone: boolean, publisher = false): boolean => {
    for (const id of ids) {
      if (!/^(?:https?:)?\/\//iu.test(id)) continue;
      const ref = URL.parse(id, input.pageUrl);
      if (!ref || !belongsToSite(ref.href)) return false;
    }
    if (!urls.length) return publisher || (standalone && !ids.length);
    let matched = publisher;
    for (const raw of urls) {
      if (!raw || raw.startsWith('#') || raw.startsWith('_:')) return false;
      const url = URL.parse(raw, input.pageUrl);
      if (!url || !belongsToSite(url.href)) return false;
      const rootPath = url.pathname.replace(/\/(?:index\.(?:html?|php)|default\.aspx|home)\/?$/iu, '/')
        .replace(/_([a-z]{2})(?=\/|$)/giu, '-$1');
      const corporatePage = url.origin === documentUrl?.origin && url.pathname === documentUrl.pathname &&
        url.search === documentUrl.search && (isStrictContactPageUrl(url.href) || isStatutoryDisclosurePageUrl(url.href));
      if (corporatePage || isHomepageOrLocaleRootPath(rootPath)) matched = true;
    }
    return matched;
  };
  // A WebSite node can identify the document itself by a fragment. Do not
  // apply that shortcut to organizations, products, sellers or contact points.
  const identityUrls = (node: Record<string, unknown>): string[] => {
    const urls = stringListFromUnknown(node.url);
    if (urls.length || !jsonLdGraph.rootEntities.has(node) || !jsonLdTypes(node).includes('website')) return urls;
    return stringListFromUnknown(node['@id']).filter(id => /^https?:\/\//iu.test(id));
  };
  const rootOwners = [...jsonLdGraph.rootEntities].filter(node =>
    jsonLdTypes(node).some(t => t === 'website' || isJsonLdOrganizationType(t)));
  const publishers = new Set<Record<string, unknown>>();
  const publisherIds = new Set<string>();
  for (const site of rootOwners) {
    if (!jsonLdTypes(site).includes('website') ||
        !siteIdentity(identityUrls(site), stringListFromUnknown(site['@id']), false)) continue;
    for (const publisher of asJsonLdRecords(site.publisher)) {
      publishers.add(publisher);
      for (const id of stringListFromUnknown(publisher['@id'])) {
        const resolved = URL.parse(id, input.pageUrl);
        if (resolved && belongsToSite(resolved.href) && !id.startsWith('_:')) publisherIds.add(resolved.href);
      }
    }
  }
  const declaresSiteIdentity = (node: Record<string, unknown>): boolean => {
    const types = jsonLdTypes(node);
    if (types.includes('person') || !types.some(t => t === 'website' || isJsonLdOrganizationType(t))) return false;
    const ids = stringListFromUnknown(node['@id']);
    const publisher = publishers.has(node) || ids.some(id => publisherIds.has(URL.parse(id, input.pageUrl)?.href ?? ''));
    return siteIdentity(identityUrls(node), ids,
      jsonLdGraph.rootEntities.size === 1 && rootOwners[0] === node, publisher);
  };
  const markPersonalProfile = (raw: string | null) => {
    const profile = classifyCompanyChannelUrl(resolveHrefSafe(raw, input.pageUrl), { countryHint });
    if (profile) personalProfiles.add(profile.value.toLowerCase());
  };
  for (const node of jsonLdGraph.allNodes) {
    if (!jsonLdTypes(node).includes('person')) continue;
    for (const value of [node.sameAs, node.url, node['@id']]) {
      for (const raw of stringListFromUnknown(value)) markPersonalProfile(raw);
    }
  }
  // Index people before admitting organization declarations, in either DOM order.
  for (const el of domIndex.personProfileElements) {
    for (const attr of ['href', 'data-href', 'data-url', 'data-link', 'data-social']) {
      const raw = el.getAttribute(attr);
      if (raw) markPersonalProfile(raw);
    }
  }

  const addDeclaredProfile = (raw: string, siteOwner: boolean, profileOnly: boolean) => {
    const resolved = resolveHrefSafe(raw, input.pageUrl);
    if (!resolved || isShareOrActionSocialUrl(resolved)) return;
    const social = classifyCompanyChannelUrl(resolved, { countryHint });
    if (!social || (profileOnly && !isPublicProfile(social))) return;
    if (input.sourceOrigin === 'own_website' && (!isSiteSource || !siteOwner ||
        personalProfiles.has(social.value.toLowerCase()))) return;
    if (social.channel === 'whatsapp') {
      companyWhatsappValues.add(social.value.toLowerCase());
      if (social.value.startsWith('+')) companyOwnedExplicitWaE164s.add(social.value);
    }
    pushCompanyChannel({
      channel: social.channel,
      value: social.value,
      subjectVerified: isSubjectVerifiedByOrigin(social.channel, input.sourceOrigin),
      ...(COMPANY_MESSAGING_CHANNEL_KINDS.has(social.channel)
        ? { messagingSourceContext: 'json_ld_org' as const }
        : {}),
      sourceUrl: input.pageUrl,
    }, siteOwner ? 'json_ld' : undefined);
  };

  const companyContactPoints = new Set<Record<string, unknown>>();
  for (const owner of jsonLdGraph.orgAndContactPointNodes) {
    if (!declaresSiteIdentity(owner)) continue;
    for (const point of asJsonLdRecords(owner.contactPoint)) {
      if (jsonLdTypes(point).includes('contactpoint') &&
          siteIdentity(stringListFromUnknown(point.url), stringListFromUnknown(point['@id']), false, true)) {
        companyContactPoints.add(point);
      }
    }
  }
  for (const node of jsonLdGraph.orgAndContactPointNodes) {
    const siteOwner = companyContactPoints.has(node) || declaresSiteIdentity(node);
    const jsonLdLabel =
      typeof node.contactType === 'string' && node.contactType.trim()
        ? node.contactType.trim()
        : 'Organization telephone';
    for (const rawTel of stringListFromUnknown(node.telephone)) {
      const parsed = parsePhoneWithMetadata(rawTel, {
        countryHint,
        labelContext: jsonLdLabel,
      });
      if (!parsed) continue;
      companySwitchboardKeys.add(`${parsed.e164}|${parsed.phoneExt ?? ''}`);
      if (!parsed.phoneExt) companySwitchboardE164s.add(parsed.e164);
      routePhoneCandidateByEvidence({
        parsed,
        phoneCtx: 'json_ld_org',
        labelText: jsonLdLabel,
        pageLocationOverride: 'json_ld',
        attributionMethodOverride: 'json_ld_structured',
        sourcePath: 'shared_extractor_json_ld_org',
      });
    }
    for (const rawEmail of stringListFromUnknown(node.email)) {
      const canonical = normalizeCandidateEmail(rawEmail);
      if (!canonical) continue;
      const roleCheck = isRoleOrFunctionalEmail(canonical);
      if (roleCheck.isRole) {
        pushCompanyChannel({
          channel: 'email',
          value: canonical,
          emailType: roleCheck.emailType,
          subjectVerified: true,
          sourceUrl: input.pageUrl,
        });
      }
    }
    for (const rawSameAs of [
      ...stringListFromUnknown(node.sameAs),
      ...stringListFromUnknown(node.url),
    ]) {
      addDeclaredProfile(rawSameAs, siteOwner, false);
    }
  }

  // Only inspect the identity links of sellers. Never import a marketplace
  // seller's email, phone or personnel into the site's contact records.
  if (input.sourceOrigin === 'own_website') {
    for (const site of jsonLdGraph.websiteSameAsNodes) {
      if (!declaresSiteIdentity(site)) continue;
      for (const raw of stringListFromUnknown(site.sameAs)) addDeclaredProfile(raw, true, false);
    }
    for (const node of jsonLdGraph.allNodes) {
      if (jsonLdTypes(node).includes('person')) {
        for (const employer of asJsonLdRecords(node.worksFor)) {
          if (!declaresSiteIdentity(employer)) continue;
          for (const raw of stringListFromUnknown(employer.sameAs)) addDeclaredProfile(raw, true, true);
        }
      }
      const offers = jsonLdTypes(node).includes('offer') ? [node] : asJsonLdRecords(node.offers);
      for (const offer of offers) {
        budget.tick('social_offer');
        for (const seller of asJsonLdRecords(offer.seller)) {
          budget.tick('social_seller');
          if (!declaresSiteIdentity(seller)) continue;
          for (const raw of stringListFromUnknown(seller.sameAs)) addDeclaredProfile(raw, true, true);
        }
      }
    }
  }

  for (const node of jsonLdGraph.eligiblePersonNodes) {
    const rawName = typeof node.name === 'string' ? node.name : '';
    const isOrgAffiliated = jsonLdGraph.orgAffiliatedPersonNodes.has(node);
    const fullName = validateCardPersonName(rawName, companyNorm, {
      structuredSource: isOrgAffiliated ? 'json_ld_org_person' : null,
      companyDomain: input.companyDomain,
    });
    if (!fullName) continue;
    const rawTitle =
      typeof node.jobTitle === 'string'
        ? node.jobTitle
        : typeof node.roleName === 'string'
          ? node.roleName
          : undefined;
    const title = validateCardTitle(rawTitle, fullName, input.companyName);
    const hasJsonLdRoleOrHonorific =
      isOrgAffiliated ||
      Boolean(title) ||
      /\b(?:dr\.?|prof\.?|dipl\.?-?ing\.?|mr\.?|mrs\.?|ms\.?|herr|frau)\b/iu.test(rawName) ||
      EXTRA_PERSON_TITLE_PREFIX_RE.test(rawName.trim());

    let personalEmail: string | undefined;
    for (const em of stringListFromUnknown(node.email)) {
      const canonical = normalizeCandidateEmail(em);
      if (!canonical) continue;
      const roleCheck = isRoleOrFunctionalEmail(canonical);
      if (roleCheck.isRole) {
        pushCompanyChannel({
          channel: 'email',
          value: canonical,
          emailType: roleCheck.emailType,
          subjectVerified: true,
          sourceUrl: input.pageUrl,
        });
      } else if (!personalEmail) {
        personalEmail = canonical;
      }
    }

    const personPhones: StructuredPersonPhone[] = [];
    if (hasJsonLdRoleOrHonorific) {
      for (const rawTel of stringListFromUnknown(node.telephone)) {
        const parsed = parsePhoneWithMetadata(rawTel, {
          countryHint,
          stripSwitchboardExt: true,
        });
        if (!parsed) continue;
        if (
          (parsed.phoneType !== 'mobile' &&
            (companySwitchboardKeys.has(`${parsed.e164}|${parsed.phoneExt ?? ''}`) ||
              (!parsed.phoneExt && companySwitchboardE164s.has(parsed.e164)))) ||
          isGermanDashZeroSwitchboard(rawTel, parsed)
        ) {
          continue;
        }
        personPhones.push({
          value: parsed.e164,
          phoneType: parsed.phoneType,
          ...(parsed.phoneExt ? { phoneExt: parsed.phoneExt } : {}),
          isDirectOrMobile: parsed.isMobile || Boolean(parsed.phoneExt),
        });
      }
    }

    let whatsapp: string | undefined;
    let linkedin: string | undefined;
    let xing: string | undefined;
    const additionalPoints: Array<{ type: PersonAdditionalPointType; value: string }> = [];
    for (const rawSameAs of stringListFromUnknown(node.sameAs)) {
      const resolved = resolveHrefSafe(rawSameAs, input.pageUrl);
      if (!resolved) continue;
      const personalSocial = classifyPersonalSocialOrImUrl(resolved, {
        allowOwnSiteEntertainment: input.sourceOrigin === 'own_website',
        countryHint,
      });
      if (!personalSocial) continue;
      if (personalSocial.type === 'whatsapp') {
        if (!companyWhatsappValues.has(personalSocial.value.toLowerCase())) {
          if (hasJsonLdRoleOrHonorific && !whatsapp) whatsapp = personalSocial.value;
          personalOrAmbiguousWhatsapps.add(personalSocial.value.toLowerCase());
        }
      } else if (personalSocial.type === 'linkedin' && !linkedin) linkedin = personalSocial.value;
      else if (personalSocial.type === 'xing' && !xing) xing = personalSocial.value;
      else if (
        personalSocial.type !== 'linkedin' &&
        personalSocial.type !== 'xing'
      ) {
        additionalPoints.push({ type: personalSocial.type, value: personalSocial.value });
      }
    }

    const primaryPhone = personPhones[0];
    const extraPhones = personPhones.slice(1);
    if (
      personalEmail ||
      primaryPhone ||
      whatsapp ||
      linkedin ||
      xing ||
      additionalPoints.length > 0 ||
      title
    ) {
      mergeOrPushPerson({
        fullName,
        ...(title ? { title } : {}),
        ...(personalEmail ? { email: personalEmail } : {}),
        ...(primaryPhone ? { phone: primaryPhone.value, phoneType: primaryPhone.phoneType } : {}),
        ...(primaryPhone?.phoneExt ? { phoneExt: primaryPhone.phoneExt } : {}),
        ...(extraPhones.length > 0 ? { additionalPhones: extraPhones } : {}),
        ...(whatsapp ? { whatsapp } : {}),
        ...(linkedin ? { linkedin } : {}),
        ...(xing ? { xing } : {}),
        ...(additionalPoints.length > 0 ? { additionalPoints } : {}),
        sourcePage: input.pageUrl,
        sourceKind: 'json_ld',
      });
    }
  }

  // -------------------------------------------------------------------------
  // 阶段 1B：DOM 结构化人员卡片（宽口径竞争检测 + 子块隔离 + 严格 0% 错挂人）
  // -------------------------------------------------------------------------
  const candidateContainers: Array<{
    el: Element;
    textLen: number;
    names: string[];
    competingSlotCount: number;
    nonPersonHeadingSubBlocks: Element[];
    titleCandidate?: string;
    hasExplicitPersonEvidence: boolean;
    isSemanticCard: boolean;
    isSubPart: boolean;
    hasDirectChannel: boolean;
  }> = [];

  const allElements = domIndex.allElements;
  const seenDomEls = new Set<Element>(domIndex.allElementSet);

  // 独立个人顾问/个体执业者页头页脚识别（例如 `<b>Алексей Никитинский</b> <i>консультант по ...</i>` + 同名 handle `t.me/nikitinskiy`）：
  // 仅当页头/页脚无企业法定形式且社媒/IM 句柄与该自然人姓名转写词干重合时，阻止该个人号误入公司渠道。
  const personalHandlesToBlockFromCompany = new Set<string>();
  const soloPractitionerNameKeys = new Set<string>();
  const nameMatchesHandleToken = (fullName: string, handle: string): boolean => {
    const cleanHandle = handle.toLowerCase().replace(/^@+/u, '').replace(/[^a-z0-9]/gu, '');
    if (cleanHandle.length < 4) return false;
    const translit = /[\u0400-\u04FF]/u.test(fullName)
      ? transliterateCyrillicToLatin(fullName)
      : fullName.normalize('NFKD').replace(/[\u0300-\u036f]/gu, '').toLowerCase();
    const nameTokens = translit
      .replace(/[^a-z\s]+/gu, ' ')
      .split(/\s+/u)
      .filter((t) => t.length >= 4);
    for (const tok of nameTokens) {
      const stem = tok.length >= 6 ? tok.slice(0, tok.length - 2) : tok;
      if (stem.length >= 4 && (cleanHandle.includes(stem) || tok.includes(cleanHandle))) {
        return true;
      }
    }
    return false;
  };

  for (const landmark of domIndex.headerFooterLandmarks) {
    const lText = getNormTextBounded(landmark, 900);
    if (!lText) continue;
    if (
      CORPORATE_LEGAL_SUFFIX_RE.test(lText) ||
      LEGAL_IMPRESSUM_BLOCK_RE.test(lText) ||
      hasStrongCorporateSwitchboardLabel(lText)
    ) {
      continue;
    }
    const boldNodes = collectDescendantsFast(
      landmark,
      (n) => {
        const t = n.localName;
        return t === 'b' || t === 'strong' || t === 'h1' || t === 'h2' || t === 'h3' || t === 'h4';
      },
      BIT_HEADING_EL,
    );
    for (const bNode of boldNodes) {
      const candName = validateCardPersonName(getNormTextFullOrCached(bNode), companyNorm, {
        companyDomain: input.companyDomain,
      });
      if (!candName) continue;
      const nextSib = bNode.nextElementSibling;
      const nextTxt = nextSib
        ? getNormTextBounded(nextSib, 120)
        : (bNode.nextSibling?.textContent ?? '').replace(/\s+/gu, ' ').trim();
      const hasPractitionerRole =
        Boolean(nextTxt && nextTxt.length <= 120) &&
        (EXTENDED_PERSON_ROLE_RE.test(nextTxt!) || hasPersonRoleTitle(nextTxt!));
      if (!hasPractitionerRole) continue;

      // 发现独立执业者身份：检查该区块内的个人 IM/社媒句柄是否与执业者姓名词干重合
      const personalPoints: Array<{ type: PersonAdditionalPointType; value: string }> = [];
      let practitionerPhone: ParsedPhoneMetadata | undefined;
      for (const a of collectDescendantsFast(landmark, isAnchorWithHref)) {
        const href = a.getAttribute('href')?.trim() ?? '';
        if (/^(?:tel|callto):/iu.test(href)) {
          const p = parsePhoneWithMetadata(href, { countryHint });
          if (p && p.isMobile && !practitionerPhone) practitionerPhone = p;
          continue;
        }
        const resolved = resolveHrefSafe(href, input.pageUrl);
        if (!resolved || isShareOrActionSocialUrl(resolved)) continue;
        const soc = classifyCompanyChannelUrl(resolved, { countryHint });
        if (
          soc &&
          (soc.channel === 'telegram' ||
            soc.channel === 'instagram' ||
            soc.channel === 'x' ||
            soc.channel === 'vk')
        ) {
          const slug = soc.value.split('/').filter(Boolean).pop() ?? '';
          if (nameMatchesHandleToken(candName, slug)) {
            personalHandlesToBlockFromCompany.add(soc.value.toLowerCase());
            footerSocialUrls.delete(soc.value.toLowerCase());
            if (soc.channel === 'telegram' || soc.channel === 'instagram' || soc.channel === 'x') {
              personalPoints.push({ type: soc.channel, value: soc.value });
            }
          }
        }
      }
      if (personalPoints.length > 0 || practitionerPhone) {
        const pKey = nameDedupeKey(candName);
        if (pKey) soloPractitionerNameKeys.add(pKey);
        const practitionerTitle = validateCardTitle(nextTxt!, candName, input.companyName);
        mergeOrPushPerson({
          fullName: candName,
          ...(practitionerTitle ? { title: practitionerTitle } : {}),
          ...(practitionerPhone
            ? { phone: practitionerPhone.e164, phoneType: practitionerPhone.phoneType }
            : {}),
          ...(personalPoints.length > 0 ? { additionalPoints: personalPoints } : {}),
          sourcePage: input.pageUrl,
          sourceKind: 'dom_card',
        });
      }
      break;
    }
  }

  const CARD_TAGS = new Set(['article', 'li', 'tr', 'div', 'section', 'figure', 'dl', 'p', 'address']);
  const containerContainsCompanyGeneralZone = (el: Element): boolean => {
    const info = domIndex.nodes.get(el);
    if (info) {
      if ((info.descMask & (BIT_DOC_FOOTER | BIT_COMP_GENERAL_CLASS)) !== 0) return true;
      if ((info.descMask & BIT_ADDRESS) !== 0 && domIndex.ancestorsOfCompanyAddress.has(el)) return true;
      return false;
    }
    for (const desc of el.querySelectorAll('footer, address, [role="contentinfo"]')) {
      if (isDocumentLevelFooterElement(desc) || isCompanyAddressElement(desc)) return true;
    }
    for (const desc of el.querySelectorAll('section, div')) {
      const cls = desc.getAttribute('class') ?? '';
      if (cls && COMPANY_GENERAL_CONTACT_CLASS_RE.test(cls)) return true;
    }
    return false;
  };
  const containsPageLandmark = (el: Element, isSemanticCard: boolean): boolean => {
    if (el.localName === 'body' || el.localName === 'html' || el.localName === 'main') return true;
    const info = domIndex.nodes.get(el);
    if (info) {
      if ((info.descMask & (BIT_MAIN_OR_NAV | BIT_DOC_FOOTER)) !== 0) return true;
      if (!isSemanticCard && (info.descMask & BIT_HEADER) !== 0) return true;
      return false;
    }
    if (el.querySelector('main, nav')) return true;
    if (!isSemanticCard && el.querySelector('header')) return true;
    for (const f of el.querySelectorAll('footer, [role="contentinfo"]')) {
      if (isDocumentLevelFooterElement(f)) return true;
    }
    return false;
  };

  // 预识别按表头属于人员/员工目录的 <table>（用于三分法隔离未通过强证据的人名行与共用号计数）
  const staffTables = new Set<Element>();
  for (const tbl of domIndex.tables) {
    budget.tick('stage1b_staff_tables');
    if (isStaffDirectoryTableByHeader(tbl)) {
      staffTables.add(tbl);
    }
  }

  // 名录页长简介条目紧凑子根抽取（例如某名录卡片含 `Ansprechpartner: Dirk Eichenberg` + `Telefon` + 1000 字企业简介，
  // 跳过冗长简介子块后将联系人电话精准归属给该联系人，同时避免其渗入公司渠道）
  const directoryCompactSubrootCards: Array<{
    compactRoots: Element[];
    name: string;
    titleCandidate?: string;
    hasExplicitPersonEvidence: boolean;
  }> = [];
  const rawUnverifiedCandidates: Element[] = [];
  const isDirectoryContext = input.sourceOrigin === 'directory' || input.pageKind === 'directory';

  for (const el of allElements) {
    budget.tick('stage1b_scan');
    if (!CARD_TAGS.has(el.localName)) continue;
    const info = domIndex.nodes.get(el);
    const cls = el.getAttribute('class') ?? '';
    if (TESTIMONIAL_CARD_CLASS_RE.test(cls)) continue;
    if (info ? (info.descMask & BIT_BLOCKQUOTE) !== 0 : Boolean(el.querySelector('blockquote'))) continue;
    // 文档级页脚与纯公司地址不当作人员卡片
    if (isDocumentLevelFooterElement(el) || isCompanyAddressElement(el)) continue;

    const isSemanticCard =
      PERSON_CARD_CLASS_RE.test(cls) ||
      (el.getAttribute('itemtype') ?? '').toLowerCase().endsWith('/person');
    if (!isSemanticCard && PRODUCT_CARD_CLASS_RE.test(cls)) continue;
    // 包含整页主结构地标（main/nav/文档级footer/非语义块内header）的布局外框绝不作为人员卡或模糊人员区
    if (containsPageLandmark(el, isSemanticCard)) continue;
    // 非语义人物卡跳过 header / nav / 文档级 footer
    if (
      !isSemanticCard &&
      (info ? info.inHeaderOrNav || info.inDocFooter : Boolean(el.closest('header, nav, [role="navigation"]') || isInsideDocumentFooter(el)))
    ) {
      continue;
    }
    const rawText = getNormTextBounded(el, MAX_PERSON_CARD_TEXT_LEN);
    if (rawText === null) {
      if (isDirectoryContext) {
        const dirText = getNormTextBounded(el, 4500);
        if (dirText !== null) {
          const directChildren = Array.from(el.children).filter((c) => !SKIP_DOM_TAGS.has(c.localName));
          const hasCompactPersonSlotChild = directChildren.some((c) => {
            const t = getNormTextBounded(c, 160);
            return t !== null && t.length >= 6 && PERSON_SLOT_PREFIX_RE.test(t);
          });
          if (hasCompactPersonSlotChild) {
            const compactRoots = directChildren.filter((c) => {
              const t = getNormTextBounded(c, 240);
              return t !== null && t.length > 0;
            });
            if (compactRoots.length >= 2) {
              const compactAnalysis = analyzeCardSlotsAcrossRoots(
                compactRoots,
                companyNorm,
                input.companyDomain,
              );
              if (
                compactAnalysis.names.length === 1 &&
                compactAnalysis.competingSlotCount === 1 &&
                compactAnalysis.hasExplicitPersonEvidence
              ) {
                directoryCompactSubrootCards.push({
                  compactRoots,
                  name: compactAnalysis.names[0]!,
                  titleCandidate: compactAnalysis.titleCandidate,
                  hasExplicitPersonEvidence: compactAnalysis.hasExplicitPersonEvidence,
                });
              }
            }
          }
        }
      }
      continue;
    }
    if (rawText.length < 6) continue;
    const hasDirectChannel = cardHasDirectContactChannel(el, rawText);
    const hasSocialProfile = cardHasSocialProfileLink(el);
    const hasDirectOrSocialChannel = hasDirectChannel || hasSocialProfile;
    const owningTable = el.localName === 'tr' ? (info?.nearestTable ?? closestByTag(el, 'table')) : null;
    const isStaffTableRow = Boolean(
      owningTable && staffTables.has(owningTable) && findTableHeaderRow(owningTable) !== el,
    );
    // `<p>` 仅在自身含直接联系渠道、且以显式强调姓名标签（strong/b/.name/.fn/[itemprop="name"]）开头或带语义人物类名时
    // 作为建卡候选；不满足强建卡条件但紧凑且含人员上下文的 `<p>` 纳入未验证人员容器（三分法丢弃保护 + 共用号计数），不强行建卡。
    if (el.localName === 'p') {
      if (!hasDirectOrSocialChannel) continue;
      if (!isSemanticCard) {
        let firstSignificant: ChildNode | null = null;
        for (let child = el.firstChild; child; child = child.nextSibling) {
          if (child.nodeType === 3 && !(child.textContent ?? '').trim()) continue;
          firstSignificant = child;
          break;
        }
        const firstEl = firstSignificant && firstSignificant.nodeType === 1 ? (firstSignificant as Element) : null;
        const firstElCls = firstEl?.getAttribute('class') ?? '';
        const hasLeadingEmphasisName = Boolean(
          firstEl &&
            (firstEl.localName === 'strong' ||
              firstEl.localName === 'b' ||
              firstEl.getAttribute('itemprop') === 'name' ||
              PERSON_NAME_CLASS_RE.test(firstElCls)),
        );
        if (!hasLeadingEmphasisName) {
          if (
            rawText.length <= 240 &&
            lineHasPersonCtx(rawText) &&
            !LEGAL_IMPRESSUM_BLOCK_RE.test(rawText) &&
            !hasStrongCorporateSwitchboardLabel(rawText)
          ) {
            rawUnverifiedCandidates.push(el);
          }
          continue;
        }
      }
    }
    if (!isSemanticCard && !isStaffTableRow && !hasDirectOrSocialChannel) continue;

    const analysis = analyzeCardSlotsAcrossRoots([el], companyNorm, input.companyDomain);
    if (analysis.names.length === 0 && analysis.competingSlotCount === 0) {
      // 仅对语义人物卡、人员目录表行、含「姓名+职位/角色」的通用人员卡、或含紧凑独立职务行的非部门卡片纳入未验证人员容器；
      // 绝不把仅含非英文职能邮箱（如 atendimento@ / gestora.sao@）的公司部门联系框误标为人员区！
      const hasCompactStandaloneRoleLine =
        hasDirectChannel &&
        rawText.length <= 260 &&
        !isNonPersonHeadingContactSubBlock(el, companyNorm) &&
        readElementLines(el).some((l) => {
          if (l.length < 3 || l.length > 64 || hasExplicitCorporateOrDepartmentPhoneLabel(l)) return false;
          const cleanRole = stripEmailsAndUrlsForRoleCheck(l);
          return Boolean(cleanRole) && (hasPersonRoleTitle(cleanRole) || EXTENDED_PERSON_ROLE_RE.test(cleanRole));
        });
      const isUnverifiedRoleCard =
        hasDirectOrSocialChannel &&
        looksLikeUnverifiedPersonRoleCard(el, rawText, companyNorm, input.companyDomain);
      const hasUnverifiedPersonHint =
        isSemanticCard || isStaffTableRow || hasCompactStandaloneRoleLine || isUnverifiedRoleCard;
      if (
        hasUnverifiedPersonHint &&
        hasDirectOrSocialChannel &&
        !containerContainsCompanyGeneralZone(el) &&
        !LEGAL_IMPRESSUM_BLOCK_RE.test(rawText) &&
        !hasStrongCorporateSwitchboardLabel(rawText)
      ) {
        const isWrapper =
          /(?:^|[\s_-])(?:top[-_]?bar|navbar|nav[-_]?bar|header|container|row|wrapper|grid|list|team|staff|directory)(?:$|[\s_-])/iu.test(
            cls,
          ) && (info ? info.descWrapperCount >= 3 : el.querySelectorAll('div, section, ul, li, tr, article').length >= 3);
        if (!isWrapper) {
          rawUnverifiedCandidates.push(el);
        }
      }
      continue;
    }

    candidateContainers.push({
      el,
      textLen: rawText.length,
      names: analysis.names,
      competingSlotCount: analysis.competingSlotCount,
      nonPersonHeadingSubBlocks: analysis.nonPersonHeadingSubBlocks,
      titleCandidate: analysis.titleCandidate,
      hasExplicitPersonEvidence: analysis.hasExplicitPersonEvidence,
      isSemanticCard,
      isSubPart:
        el.localName === 'p' ||
        Boolean(cls && PERSON_CARD_SUBPART_CLASS_RE.test(cls)),
      hasDirectChannel: hasDirectOrSocialChannel,
    });
  }

  // 若某个单人内层子块（如 div.member-info / p）位于同名、且**宽口径竞争槽位仍为 1**、
  // **无非人名热线子块**、不含公司通用联系区的完整单人卡片容器内部，跳过该内层子块，让完整单人卡片一次性消费全部兄弟联系方式。
  const candidateByEl = new Map(candidateContainers.map((c) => [c.el, c]));
  const supersededInnerEls = new Set<Element>();
  for (const cand of candidateContainers) {
    if (cand.names.length !== 1 || cand.competingSlotCount !== 1) continue;
    if (cand.hasDirectChannel && !cand.isSubPart) continue;
    const singleKey = nameDedupeKey(cand.names[0]!);
    for (let parent = cand.el.parentElement; parent; parent = parent.parentElement) {
      const parentCand = candidateByEl.get(parent);
      if (!parentCand) continue;
      if (
        parentCand.names.length !== 1 ||
        parentCand.competingSlotCount !== 1 ||
        parentCand.nonPersonHeadingSubBlocks.length > 0 ||
        nameDedupeKey(parentCand.names[0]!) !== singleKey
      ) {
        break;
      }
      const parentIsCardBoundary =
        parentCand.isSemanticCard ||
        parent.localName === 'article' ||
        parent.localName === 'li' ||
        parent.localName === 'tr' ||
        parent.localName === 'dl' ||
        parent.localName === 'div';
      if (
        parentIsCardBoundary &&
        parentCand.hasDirectChannel &&
        !containerContainsCompanyGeneralZone(parent)
      ) {
        supersededInnerEls.add(cand.el);
        break;
      }
    }
  }

  // 按文本长度升序：最内层、干净的单人子块优先消费，外层包裹容器若已含被消费子卡则跳过
  candidateContainers.sort((a, b) => a.textLen - b.textLen);

  const consumedPersonContainers = new Set<Element>();
  const ancestorsOfConsumed = new Set<Element>();
  const markConsumedContainer = (node: Element) => {
    if (consumedPersonContainers.has(node)) return;
    consumedPersonContainers.add(node);
    for (let anc = node.parentElement; anc; anc = anc.parentElement) {
      ancestorsOfConsumed.add(anc);
    }
  };
  const ambiguousPersonContainers = new Set<Element>();
  const personSocialBlockContainers = new Set<Element>();
  const unverifiedPersonContainers = new Set<Element>();
  const observedCardPhonesByPersonKey = new Map<string, Map<string, StructuredPersonPhone>>();
  const recordObservedCardPhones = (personName: string, phones: readonly StructuredPersonPhone[]) => {
    const pKey = nameDedupeKey(personName);
    if (!pKey || phones.length === 0) return;
    let bucket = observedCardPhonesByPersonKey.get(pKey);
    if (!bucket) {
      bucket = new Map<string, StructuredPersonPhone>();
      observedCardPhonesByPersonKey.set(pKey, bucket);
    }
    for (const ph of phones) {
      const k = `${ph.value}|${ph.phoneExt ?? ''}`;
      if (!bucket.has(k)) bucket.set(k, ph);
    }
  };

  const hasConsumedDescendant = (el: Element): boolean => ancestorsOfConsumed.has(el);
  const isInsideConsumed = (el: Element): boolean => {
    if (consumedPersonContainers.size === 0) return false;
    for (let cur: Element | null = el; cur; cur = cur.parentElement) {
      if (consumedPersonContainers.has(cur)) return true;
    }
    return false;
  };
  const recordWhatsappsInsideEl = (el: Element) => {
    for (const a of collectDescendantsFast(el, isAnchorWithHref)) {
      const href = a.getAttribute('href')?.trim() ?? '';
      const wa = extractWhatsappFromUrl(href, countryHint);
      if (wa) personalOrAmbiguousWhatsapps.add(wa.toLowerCase());
    }
    const txt = getNormTextFullOrCached(el);
    for (const hit of extractExplicitWhatsAppFromText(txt, countryHint)) {
      personalOrAmbiguousWhatsapps.add(hit.value.toLowerCase());
    }
  };

  for (const cand of candidateContainers) {
    budget.tick('stage1b_resolve');
    if (supersededInnerEls.has(cand.el)) continue;
    if (isInsideConsumed(cand.el) || hasConsumedDescendant(cand.el)) continue;

    // 情况 1：干净单人容器（严格 1 名且宽口径竞争槽位 = 1）
    if (cand.names.length === 1 && cand.competingSlotCount === 1) {
      // B1：若容器内同时包含非人名部门/热线子块（如 Customer Service / Hotline / Vertrieb），
      // 绝不把那些非人名子块里的号码挂到该人名下（仅排除非人名子块本身，其余号码归该人）。
      const excludedSubs = new Set<Element>(cand.nonPersonHeadingSubBlocks);
      // 若整个容器仅由「人名子块 + 非人名热线子块」组成，仅标记非排除子树消费，让阶段 2 可处理公司热线子块
      const built = buildPersonCardFromDomRoots(
        [cand.el],
        cand.names[0]!,
        cand.titleCandidate,
        excludedSubs,
        {
          pageUrl: input.pageUrl,
          companyName: input.companyName,
          countryHint,
          sourceOrigin: input.sourceOrigin,
          isSemanticCard: cand.isSemanticCard,
          hasExplicitPersonEvidence: cand.hasExplicitPersonEvidence,
          companySwitchboardE164s,
          companySwitchboardKeys,
          companyWhatsappValues,
          footerSocialUrls,
          pushCompanyChannel,
          recordPersonalWhatsapp: (wa) => personalOrAmbiguousWhatsapps.add(wa.toLowerCase()),
          recordObservedCardPhones,
        },
      );
      if (built) {
        if (excludedSubs.size === 0) {
          markConsumedContainer(cand.el);
        } else {
          for (let child = cand.el.firstElementChild; child; child = child.nextElementSibling) {
            if (!excludedSubs.has(child)) markConsumedContainer(child);
          }
        }
        mergeOrPushPerson(built);
      } else {
        // 准确优先 + 三分法：容器内有已核验的自然人名，但因缺少职位/尊称门槛未建卡挂人 → 隔离保护并计入未验证人员容器（防漏进公司渠道 + 参与共用号计数）；
        // 仅当容器本身具备人员卡语义或「姓名+职位/角色」结构时，才同时阻断其内部个人社媒链接（防误伤展会商条目里 "品牌 di 人名" + "Segui su:" 公司社媒栏）。
        const rawTxt = getNormTextFullOrCached(cand.el);
        if (!LEGAL_IMPRESSUM_BLOCK_RE.test(rawTxt) && !hasStrongCorporateSwitchboardLabel(rawTxt)) {
          ambiguousPersonContainers.add(cand.el);
          unverifiedPersonContainers.add(cand.el);
          if (
            cand.isSemanticCard ||
            Boolean(cand.titleCandidate) ||
            Boolean(cand.hasExplicitPersonEvidence) ||
            looksLikeUnverifiedPersonRoleCard(cand.el, rawTxt, companyNorm, input.companyDomain)
          ) {
            personSocialBlockContainers.add(cand.el);
          }
          recordWhatsappsInsideEl(cand.el);
        }
      }
      continue;
    }

    // 情况 2：宽口径竞争槽位 >= 2（如 A1 扁平双人、A8/A9 中日韩双人、A10/A11 多人卡）
    if (cand.competingSlotCount >= 2) {
      // 尝试按同级标题（h1-h6）一一切开子块（如 A1：<h4>Markus Weber</h4><p>...</p><h4>Frau Schmidt</h4><p>...</p>）
      const segments = partitionFlatContainerByHeadings(cand.el);
      if (segments) {
        for (const seg of segments) {
          const segAnalysis = analyzeCardSlotsAcrossRoots(seg, companyNorm, input.companyDomain);
          if (segAnalysis.names.length === 1 && segAnalysis.competingSlotCount === 1) {
            const segExcluded = new Set<Element>(segAnalysis.nonPersonHeadingSubBlocks);
            const built = buildPersonCardFromDomRoots(
              seg,
              segAnalysis.names[0]!,
              segAnalysis.titleCandidate,
              segExcluded,
              {
                pageUrl: input.pageUrl,
                companyName: input.companyName,
                countryHint,
                sourceOrigin: input.sourceOrigin,
                isSemanticCard: cand.isSemanticCard,
                hasExplicitPersonEvidence: segAnalysis.hasExplicitPersonEvidence,
                companySwitchboardE164s,
                companySwitchboardKeys,
                companyWhatsappValues,
                footerSocialUrls,
                pushCompanyChannel,
                recordPersonalWhatsapp: (wa) =>
                  personalOrAmbiguousWhatsapps.add(wa.toLowerCase()),
                recordObservedCardPhones,
              },
            );
            if (built) {
              for (const segEl of seg) {
                if (!segExcluded.has(segEl)) markConsumedContainer(segEl);
              }
              mergeOrPushPerson(built);
              continue;
            }
          }
          if (segAnalysis.competingSlotCount >= 1) {
            const segHasPersonRole =
              cand.isSemanticCard ||
              Boolean(segAnalysis.titleCandidate) ||
              Boolean(segAnalysis.hasExplicitPersonEvidence);
            for (const segEl of seg) {
              ambiguousPersonContainers.add(segEl);
              if (seg.length === 1) unverifiedPersonContainers.add(segEl);
              if (
                segHasPersonRole ||
                looksLikeUnverifiedPersonRoleCard(
                  segEl,
                  getNormTextFullOrCached(segEl),
                  companyNorm,
                  input.companyDomain,
                )
              ) {
                personSocialBlockContainers.add(segEl);
              }
              recordWhatsappsInsideEl(segEl);
            }
          }
        }
      } else {
        // 切不开时绝不强绑！整块标记为模糊人名区，防阶段二把个人号写进公司渠道
        ambiguousPersonContainers.add(cand.el);
        const rawTxt = getNormTextFullOrCached(cand.el);
        if (
          cand.isSemanticCard ||
          Boolean(cand.titleCandidate) ||
          Boolean(cand.hasExplicitPersonEvidence) ||
          looksLikeUnverifiedPersonRoleCard(cand.el, rawTxt, companyNorm, input.companyDomain)
        ) {
          personSocialBlockContainers.add(cand.el);
        }
        recordWhatsappsInsideEl(cand.el);
      }
      continue;
    }

    // 情况 3：严格校验未通过但命中宽口径人名槽位（如单名 Deepa、泰文/越南文人名、Ms. X、B12 联系人：张伟、A8 王伟、B10 Asesor Carlos），
    // 非法务/Impressum 且非顶部/布局外框时标为模糊人员区与未验证人员容器，一律走三分法丢弃并参与共用号计数！
    if (cand.names.length === 0 && cand.competingSlotCount >= 1) {
      const rawTxt = getNormTextFullOrCached(cand.el);
      const candCls = cand.el.getAttribute('class') ?? '';
      const candInfo = domIndex.nodes.get(cand.el);
      const isLayoutWrapper =
        /(?:^|[\s_-])(?:top[-_]?bar|navbar|nav[-_]?bar|header|container|row|wrapper)(?:$|[\s_-])/iu.test(
          candCls,
        ) &&
        (candInfo ? candInfo.descLayoutWrapperCount >= 3 : cand.el.querySelectorAll('div, section, ul').length >= 3);
      if (
        !isLayoutWrapper &&
        !LEGAL_IMPRESSUM_BLOCK_RE.test(rawTxt) &&
        (cand.isSemanticCard || cand.el.localName === 'tr' || !hasStrongCorporateSwitchboardLabel(rawTxt))
      ) {
        ambiguousPersonContainers.add(cand.el);
        if (cand.competingSlotCount === 1) unverifiedPersonContainers.add(cand.el);
        if (
          cand.isSemanticCard ||
          cand.el.localName === 'tr' ||
          Boolean(cand.titleCandidate) ||
          Boolean(cand.hasExplicitPersonEvidence) ||
          looksLikeUnverifiedPersonRoleCard(cand.el, rawTxt, companyNorm, input.companyDomain)
        ) {
          personSocialBlockContainers.add(cand.el);
        }
        recordWhatsappsInsideEl(cand.el);
      }
    }
  }

  // 消费名录长简介条目的紧凑子根（如 `Ansprechpartner: Dirk Eichenberg` + `Telefon`）
  for (const dirCard of directoryCompactSubrootCards) {
    if (dirCard.compactRoots.some((r) => isInsideConsumed(r))) continue;
    const built = buildPersonCardFromDomRoots(
      dirCard.compactRoots,
      dirCard.name,
      dirCard.titleCandidate,
      new Set<Element>(),
      {
        pageUrl: input.pageUrl,
        companyName: input.companyName,
        countryHint,
        sourceOrigin: input.sourceOrigin,
        isSemanticCard: false,
        hasExplicitPersonEvidence: dirCard.hasExplicitPersonEvidence,
        companySwitchboardE164s,
        companySwitchboardKeys,
        companyWhatsappValues,
        footerSocialUrls,
        pushCompanyChannel,
        recordPersonalWhatsapp: (wa) => personalOrAmbiguousWhatsapps.add(wa.toLowerCase()),
      },
    );
    if (built) {
      for (const r of dirCard.compactRoots) markConsumedContainer(r);
      mergeOrPushPerson(built);
    }
  }

  // 阶段 1B 收尾：冲刷未验证人员候选 + 同表/同网格兄弟行推断（确保人员表格或团队网格里所有未通过强证据的人名行都走三分法隔离并参与共用号计数）
  for (const u of rawUnverifiedCandidates) {
    if (isInsideConsumed(u) || hasConsumedDescendant(u)) continue;
    ambiguousPersonContainers.add(u);
    personSocialBlockContainers.add(u);
    unverifiedPersonContainers.add(u);
    recordWhatsappsInsideEl(u);
  }

  // 同表推断：任一表格内已消费 ≥1 行人员卡片（且表头未明确为纯公司/分支名录表），视整张表为人员目录表
  // 注意：单主体键值表（如 Tel/WeChat 字段行）仍保留进 ambiguousPersonContainers 以保护其内部个人渠道不被阶段 2 偷为公司渠道，
  // 同时阶段 3 的 resolveUnverifiedContainerOwner 会排除键值表字段行，避免把单人多行误计为多人共用。
  for (const el of [...consumedPersonContainers, ...unverifiedPersonContainers]) {
    if (el.localName !== 'tr') continue;
    const tbl = domIndex.nodes.get(el)?.nearestTable ?? closestByTag(el, 'table');
    if (!tbl || staffTables.has(tbl)) continue;
    const headerInfo = getTableHeaderInfo(tbl);
    const firstHeader = headerInfo.colHeaders[0] ?? '';
    if (
      firstHeader &&
      COMPANY_OR_BRANCH_TABLE_COL_RE.test(firstHeader) &&
      !isStaffDirectoryTableByHeader(tbl)
    ) {
      continue;
    }
    staffTables.add(tbl);
  }
  for (const tbl of staffTables) {
    const headerRow = findTableHeaderRow(tbl);
    for (const tr of collectDescendantsFast(tbl, (n) => n.localName === 'tr')) {
      budget.tick('stage1b_staff_table_row');
      if (tr === headerRow) continue;
      const trTable = domIndex.nodes.get(tr)?.nearestTable ?? closestByTag(tr, 'table');
      if (trTable !== tbl) continue;
      if (isInsideConsumed(tr) || hasConsumedDescendant(tr)) continue;
      let cellCount = 0;
      for (let c = tr.firstElementChild; c; c = c.nextElementSibling) {
        if (c.localName === 'td' || c.localName === 'th') {
          cellCount += 1;
          if (cellCount >= 2) break;
        }
      }
      if (cellCount < 2) continue;
      const trText = getNormTextBounded(tr, MAX_PERSON_CARD_TEXT_LEN);
      if (!trText) continue;
      if (!cardHasDirectContactChannel(tr, trText)) continue;
      ambiguousPersonContainers.add(tr);
      personSocialBlockContainers.add(tr);
      unverifiedPersonContainers.add(tr);
      recordWhatsappsInsideEl(tr);
    }
  }

  // 同网格兄弟卡片推断：同一父容器内已消费 ≥1 张人员卡片（li/article/div/figure/section），其同标签同结构兄弟卡片一并受三分法隔离保护
  const PEER_GRID_TAGS = new Set(['li', 'article', 'div', 'figure', 'section']);
  const shareCardClass = (a: Element, b: Element): boolean => {
    const ca = (a.getAttribute('class') ?? '').trim().split(/\s+/u).filter(Boolean);
    const cb = new Set((b.getAttribute('class') ?? '').trim().split(/\s+/u).filter(Boolean));
    if (ca.length === 0 && cb.size === 0) return a.localName === 'li' || a.localName === 'article';
    return ca.some((tok) => cb.has(tok));
  };
  for (const consumed of consumedPersonContainers) {
    if (!PEER_GRID_TAGS.has(consumed.localName)) continue;
    const parent = consumed.parentElement;
    if (
      !parent ||
      parent.localName === 'body' ||
      parent.localName === 'main' ||
      parent.localName === 'tr' ||
      isDocumentLevelFooterElement(parent)
    ) {
      continue;
    }
    for (let sib = parent.firstElementChild; sib; sib = sib.nextElementSibling) {
      if (sib === consumed || sib.localName !== consumed.localName) continue;
      if (!shareCardClass(consumed, sib)) continue;
      if (isInsideConsumed(sib) || hasConsumedDescendant(sib)) continue;
      if (isDocumentLevelFooterElement(sib) || isCompanyAddressElement(sib)) continue;
      if (containerContainsCompanyGeneralZone(sib)) continue;
      const sibTxt = getNormTextBounded(sib, MAX_PERSON_CARD_TEXT_LEN);
      if (!sibTxt || sibTxt.length < 4) continue;
      if (!cardHasDirectContactChannel(sib, sibTxt) && !cardHasSocialProfileLink(sib)) continue;
      if (isNonPersonHeadingContactSubBlock(sib, companyNorm)) continue;
      if (LEGAL_IMPRESSUM_BLOCK_RE.test(sibTxt)) continue;
      if (hasStrongCorporateSwitchboardLabel(sibTxt) && !hasBroadPersonNameInText(sibTxt)) continue;
      ambiguousPersonContainers.add(sib);
      personSocialBlockContainers.add(sib);
      unverifiedPersonContainers.add(sib);
      recordWhatsappsInsideEl(sib);
    }
  }

  // -------------------------------------------------------------------------
  // 阶段 2：公司级公共渠道抽取（跳过已消费人员块与模糊人员区）
  // -------------------------------------------------------------------------
  const isInsideConsumedZone = (el: Element): boolean => {
    if (consumedPersonContainers.size === 0) return false;
    for (let cur: Element | null = el; cur; cur = cur.parentElement) {
      if (consumedPersonContainers.has(cur)) return true;
    }
    return false;
  };
  const isInsidePersonZone = (el: Element): boolean => {
    if (consumedPersonContainers.size === 0 && ambiguousPersonContainers.size === 0) return false;
    for (let cur: Element | null = el; cur; cur = cur.parentElement) {
      if (consumedPersonContainers.has(cur) || ambiguousPersonContainers.has(cur)) return true;
    }
    return false;
  };
  const isInsidePersonSocialBlockZone = (el: Element): boolean => {
    if (consumedPersonContainers.size === 0 && personSocialBlockContainers.size === 0) return false;
    for (let cur: Element | null = el; cur; cur = cur.parentElement) {
      if (consumedPersonContainers.has(cur) || personSocialBlockContainers.has(cur)) return true;
    }
    return false;
  };
  const isInsideStaffTable = (el: Element): boolean => {
    if (staffTables.size === 0) return false;
    let tbl = domIndex.nodes.get(el)?.nearestTable ?? null;
    while (tbl) {
      if (staffTables.has(tbl)) return true;
      tbl = tbl.parentElement ? (domIndex.nodes.get(tbl.parentElement)?.nearestTable ?? null) : null;
    }
    return false;
  };
  const isImpressumPage =
    input.pageKind === 'impressum' ||
    (() => {
      try {
        const path = decodeURIComponent(new URL(input.pageUrl).pathname);
        return /(?:^|\/)(?:impressum|imprint|mentions[-_]?l[eé]gales|aviso[-_]?legal|note[-_]?legali|legal[-_]?notice|rechtliche)(?:\/|$|\.)/iu.test(
          path,
        );
      } catch {
        return false;
      }
    })();
  const isInsideMicrodataOrgOrContactPoint = (el: Element): boolean => {
    const info = domIndex.nodes.get(el);
    if (info) return info.inMicrodataOrg;
    for (let cur: Element | null = el; cur; cur = cur.parentElement) {
      const itemType = (cur.getAttribute('itemtype') ?? '').trim();
      if (!itemType) continue;
      for (const rawT of itemType.split(/\s+/u)) {
        const normT = rawT.toLowerCase().replace(/^https?:\/\/schema\.org\//iu, '');
        if (normT === 'person') return false;
        if (normT === 'contactpoint' || isJsonLdOrganizationType(normT)) return true;
      }
    }
    return false;
  };
  const FLOATING_WIDGET_CLASS_ID_RE =
    /(?:^|[\s_-])(?:float(?:ing)?[-_]?(?:whatsapp|wa|chat|contact|call|phone|btn|button|widget|bar|social|zalo|line|kakao|messenger)|sticky[-_]?(?:whatsapp|wa|chat|contact|call|phone|bar|btn|button|widget)|fixed[-_]?(?:whatsapp|wa|chat|contact|call|phone|bar|btn|button|widget)|wa[-_]?(?:float|widget|btn|button|bubble|chat|popup|fab)|whatsapp[-_]?(?:float|widget|btn|button|bubble|chat|popup|fab)|twwr[-_]?whatsapp|chaty|joinchat|ht[-_]?ctc|click[-_]?to[-_]?chat|qlwapp|wp[-_]?social[-_]?chat|whChatCont|floating[-_]?wpp|ccw[-_]?plugin|call[-_]?now[-_]?button|callnowbutton|cnb[-_][a-z0-9_-]*|mmt[-_]?app|hotline[-_]?phone[-_]?ring|phonering[-_]?alo|alo[-_]?phone|quick[-_]?alo|button[-_]?contact[-_]?vr|fab[-_]?(?:whatsapp|wa|chat|contact|call|phone)|contact[-_]?buttons[-_]?list|btn[-_]?zalo|zalo[-_]?(?:float|widget|btn|button|chat)|line[-_]?(?:float|widget|btn|button|chat)|kakao[-_]?(?:float|widget|btn|button|chat)|chat[-_]?widget|wa__btn_popup|wa__popup)(?:$|[\s_-])/iu;

  const isFloatingContactOrChatWidget = (el: Element): boolean => {
    if (isInsideStaffTable(el)) return false;
    let depth = 0;
    for (let cur: Element | null = el; cur && depth <= 5; cur = cur.parentElement, depth += 1) {
      if (consumedPersonContainers.has(cur) || personSocialBlockContainers.has(cur)) return false;
      const clsId = `${cur.getAttribute('class') ?? ''} ${cur.getAttribute('id') ?? ''}`.trim();
      if (clsId && FLOATING_WIDGET_CLASS_ID_RE.test(clsId)) {
        return true;
      }
      if (
        clsId &&
        /(?:^|[\s_-])(?:scroll[-_]?top[-_]?btn|scrolltopbtn)(?:$|[\s_-])/iu.test(clsId)
      ) {
        const parsedHref = domIndex.parsedAnchorUrls.get(el) ?? parseAnchorHrefUrl(el.getAttribute('href'), domIndex.pageBaseUrl);
        if (elementHasWhatsappHint(el) || (parsedHref !== null && matchesDirectChannelParsedUrl(parsedHref))) {
          return true;
        }
      }
      const style = (cur.getAttribute('style') ?? '').toLowerCase();
      if (style) {
        const isFixedPos = /position\s*:\s*(?:fixed|sticky)/u.test(style);
        const hasBottomAnchor = /(?:^|[;\s])bottom\s*:\s*\d+/u.test(style);
        if (
          isFixedPos ||
          (hasBottomAnchor &&
            (/(?:whatsapp|zalo|line|kakao|chat|call|phone|scrolltop)/iu.test(clsId) ||
              elementHasWhatsappHint(cur)))
        ) {
          return true;
        }
      }
      if (
        cur.hasAttribute('data-joinchat') ||
        cur.hasAttribute('data-ctc') ||
        cur.hasAttribute('data-chaty') ||
        cur.hasAttribute('data-wa-number') ||
        cur.hasAttribute('data-whatsapp-number')
      ) {
        return true;
      }
      if (cur.localName === 'main' || cur.localName === 'body') break;
    }
    return false;
  };

  const isDedicatedSocialOrChatWidget = (el: Element): boolean => {
    if (isFloatingContactOrChatWidget(el)) return true;
    let depth = 0;
    for (let cur: Element | null = el; cur; cur = cur.parentElement, depth += 1) {
      if (consumedPersonContainers.has(cur) || personSocialBlockContainers.has(cur)) return false;
      const clsId = `${cur.getAttribute('class') ?? ''} ${cur.getAttribute('id') ?? ''}`;
      if (
        /(?:^|[\s_-])(?:social[-_]?(?:links?|icons?|bar|list|media|buttons?|nav|menu|follow)|company[-_]?social|follow[-_]?us)(?:$|[\s_-])/iu.test(
          clsId,
        )
      ) {
        return true;
      }
      if (depth <= 2) {
        const aria = (cur.getAttribute('aria-label') ?? '').trim();
        if (aria && COMPANY_SOCIAL_BAR_LABEL_RE.test(aria)) return true;
        const ownTxt = getNormTextBounded(cur, 40);
        if (ownTxt && ownTxt.length >= 3 && COMPANY_SOCIAL_BAR_LABEL_RE.test(ownTxt)) {
          return true;
        }
      }
      if (cur.localName === 'main' || cur.localName === 'body') break;
    }
    return false;
  };
  const isUnambiguousOfficialAccount = (social: ClassifiedCompanySocialOrIm): boolean =>
    social.channel === 'linkedin' ||
    social.channel === 'xing' ||
    social.channel === 'youtube' ||
    (social.channel === 'line' &&
      (/\/ti\/p\/@/iu.test(social.value) || /^line:@/iu.test(social.value))) ||
    (social.channel === 'kakao' && /^https:\/\/pf\.kakao\.com\//iu.test(social.value)) ||
    (social.channel === 'zalo' &&
      (/(?:^https:\/\/oa\.zalo\.me\/|zalo\.me\/(?:g|s|oa)\/)/iu.test(social.value) ||
        /^https:\/\/zalo\.me\/[0-9]{15,24}$/u.test(social.value)));

  const elementHasTelAnchorDescendant = (node: Element): boolean => {
    const info = domIndex.nodes.get(node);
    if (info) return (info.descMask & BIT_TEL_ANCHOR) !== 0;
    return node.querySelector('a[href^="tel:" i]') !== null;
  };

  const elementHasPersonLine = (node: Element): boolean => {
    const cached = domIndex.elementHasPersonLineCache.get(node);
    if (cached !== undefined) return cached;
    const res = readElementLines(node).some((l) => lineHasPersonCtx(l));
    domIndex.elementHasPersonLineCache.set(node, res);
    return res;
  };

  const isAncestorWithin = (ancestor: Element, descendant: Element, stopAt: Element): boolean => {
    for (let cur: Element | null = descendant; cur && cur !== stopAt; cur = cur.parentElement) {
      if (cur === ancestor) return true;
    }
    return false;
  };

  /**
   * 局部公司/部门标题上下文（仅向紧邻标签单元格、`<dt>`、同块首标题或紧邻前兄弟标题回溯 1–2 步，
   * 一旦遇到人名/人员卡立即止步，绝不把页面大标题或人员卡片标题当成公司电话标签）。
   */
  const findCorporateDepartmentHeadingContext = (el: Element): string => {
    const parts: string[] = [];
    const td = closestByTag(el, 'td');
    if (td && !isInsideStaffTable(td)) {
      const prevCell = findPrecedingLabelCellForTd(td);
      if (prevCell && !isInsidePersonZone(prevCell)) {
        const pTxt = getNormTextBounded(prevCell, 60);
        if (pTxt && !lineHasPersonCtx(pTxt)) parts.push(pTxt);
      }
      const colHdr = tableColumnHeaderTextForCell(td);
      if (colHdr && colHdr.length <= 60 && !lineHasPersonCtx(colHdr)) parts.push(colHdr);
    }
    const dd = closestByTag(el, 'dd');
    if (dd) {
      const dt = findPrecedingDtForDd(dd);
      if (dt && !isInsidePersonZone(dt)) {
        const dtTxt = getNormTextBounded(dt, 60);
        if (dtTxt && !lineHasPersonCtx(dtTxt)) parts.push(dtTxt);
      }
    }
    let cur: Element | null = closestByTags(el, CLOSEST_HEADING_BLOCK_TAGS) ?? el;
    for (let depth = 0; cur && depth < 2; depth += 1, cur = cur.parentElement) {
      if (
        cur.localName === 'body' ||
        cur.localName === 'html' ||
        cur.localName === 'main' ||
        isInsidePersonZone(cur) ||
        isInsideStaffTable(cur)
      ) {
        break;
      }
      if (getNormTextBounded(cur, 450) === null) break;

      const innerHeading = findFirstDescendantFast(
        cur,
        (n) => {
          const t = n.localName;
          return isHeadingTagName(t) || t === 'strong' || t === 'b' || t === 'dt' || t === 'legend';
        },
        BIT_HEADING_EL,
      );
      if (innerHeading && innerHeading !== el && !isInsidePersonZone(innerHeading)) {
        const hTxt = getNormTextBounded(innerHeading, 80);
        if (
          hTxt &&
          !lineHasPersonCtx(hTxt) &&
          hasExplicitCorporateOrDepartmentPhoneLabel(hTxt)
        ) {
          parts.push(hTxt);
          break;
        }
      }
      // 无语义标题标签的紧凑公司/地点块（如 `<div>Main office (Demo room)</div><div><a href="tel:...">`）
      if (parts.length === 0) {
        if (!elementHasPersonLine(cur)) {
          for (let child = cur.firstElementChild; child; child = child.nextElementSibling) {
            if (child === el || isAncestorWithin(child, el, cur) || isInsidePersonZone(child)) continue;
            const cTxt = getNormTextBounded(child, 120);
            if (
              cTxt &&
              cTxt.length >= 3 &&
              !/\d{6,}/u.test(cTxt.replace(/\D/gu, '')) &&
              !elementHasTelAnchorDescendant(child) &&
              hasExplicitCorporateOrDepartmentPhoneLabel(cTxt)
            ) {
              parts.push(cTxt);
              break;
            }
          }
          if (parts.length > 0) break;
        }
      }

      let prev = cur.previousElementSibling;
      let hitPerson = false;
      for (let steps = 0; prev && steps < 2; steps += 1, prev = prev.previousElementSibling) {
        if (isInsidePersonZone(prev)) {
          hitPerson = true;
          break;
        }
        const prevTxt = getNormTextBounded(prev, 160);
        if (!prevTxt) break;
        if (lineHasPersonCtx(prevTxt)) {
          hitPerson = true;
          break;
        }
        // 已有独立电话号码的兄弟块是另一条联系方式，绝不当成当前块的标题上下文！
        if (
          /\d{6,}/u.test(prevTxt.replace(/\D/gu, '')) ||
          elementHasTelAnchorDescendant(prev)
        ) {
          continue;
        }
        const isHeadingTag =
          isHeadingTagName(prev.localName) ||
          prev.localName === 'strong' ||
          prev.localName === 'b' ||
          prev.localName === 'dt' ||
          prev.localName === 'label' ||
          prev.localName === 'caption' ||
          prevTxt.length <= 60;
        if (isHeadingTag && hasExplicitCorporateOrDepartmentPhoneLabel(prevTxt)) {
          parts.push(prevTxt);
          break;
        }
      }
      if (!hitPerson && parts.length === 0) {
        const next = cur.nextElementSibling;
        if (next && !isInsidePersonZone(next)) {
          const nextTxt = getNormTextBounded(next, 120);
          if (
            nextTxt &&
            nextTxt.length >= 3 &&
            !lineHasPersonCtx(nextTxt) &&
            !/\d{6,}/u.test(nextTxt.replace(/\D/gu, '')) &&
            !elementHasTelAnchorDescendant(next) &&
            hasExplicitCorporateOrDepartmentPhoneLabel(nextTxt)
          ) {
            parts.push(nextTxt);
          }
        }
      }
      if (hitPerson || parts.length > 0) break;
    }
    return parts.join(' ');
  };

  /**
   * 三分法路由：解析电话的正面公司证据。
   * 只认四类正面公司证据（a. 文档级页脚或 Impressum；b. Organization/ContactPoint 结构化数据；
   * c. 明确的公司或部门标签，不含泛化的裸 Tel:/Phone:；d. 阶段三判定的多人共用号）；
   * 拿不准或落在人员卡/人员表格/紧邻人名处的号码一律返回 null（丢弃），绝不兜底塞进公司渠道！
   */
  const resolvePositiveCompanyPhoneContext = (
    el: Element,
    localLabelText: string,
    extraHeadingText = '',
  ): CompanyChannelPhoneSourceContext | null => {
    if (isInsidePersonZone(el) || isInsideStaffTable(el)) return null;
    if (isInsideDocumentFooterOrCompanyAddress(el)) return 'footer_or_address';
    if (isImpressumPage) return 'impressum';
    if (isInsideMicrodataOrgOrContactPoint(el)) return 'json_ld_org';
    if (isFloatingContactOrChatWidget(el)) return 'floating_widget';
    const combinedLabel = `${localLabelText} ${extraHeadingText}`.trim();
    if (combinedLabel && hasExplicitCorporateOrDepartmentPhoneLabel(combinedLabel)) {
      return 'corporate_switchboard_label';
    }
    return null;
  };

  /** B5：检查元素及其上下各 1–2 个紧凑兄弟元素是否含人员上下文（像人名 或 有职位词），绝不跨文档级页脚边界。 */
  const isDirectoryPage = input.sourceOrigin === 'directory' || input.pageKind === 'directory';
  const elementHasNeighborPersonContext = (el: Element): boolean => {
    if (isInsideDocumentFooter(el)) return false;
    const blockEl = closestByTags(el, CLOSEST_NEIGHBOR_BLOCK_TAGS) ?? el;
    const cached = domIndex.neighborPersonContextCache.get(blockEl);
    if (cached !== undefined) return cached;

    const finish = (res: boolean): boolean => {
      domIndex.neighborPersonContextCache.set(blockEl, res);
      return res;
    };

    if (elementHasPersonLine(blockEl)) return finish(true);
    const parent = blockEl.parentElement;
    if (!parent || isDocumentLevelFooterElement(parent)) return finish(false);

    const prevLimit = isDirectoryPage ? 6 : 2;
    let prev: Element | null = blockEl.previousElementSibling;
    for (let steps = 0; prev && steps < prevLimit; steps += 1, prev = prev.previousElementSibling) {
      if (isDocumentLevelFooterElement(prev)) break;
      if (consumedPersonContainers.has(prev) && cardHasDirectContactChannel(prev, getNormTextFullOrCached(prev))) {
        break;
      }
      const pTxt = getNormTextBounded(prev, 220);
      if (pTxt === null) break;
      if (steps < 2) {
        if (elementHasPersonLine(prev)) return finish(true);
      } else if (PERSON_SLOT_PREFIX_RE.test(pTxt)) {
        // 名录卡片内多行地址字段隔开时（如 `Ansprechpartner: ...` 后隔 3 行地址再跟 `Telefon:`），向上追认显式联系人槽位
        return finish(true);
      }
    }
    let next: Element | null = blockEl.nextElementSibling;
    for (let steps = 0; next && steps < 2; steps += 1, next = next.nextElementSibling) {
      if (isDocumentLevelFooterElement(next)) break;
      if (consumedPersonContainers.has(next) && cardHasDirectContactChannel(next, getNormTextFullOrCached(next))) {
        break;
      }
      const nTxt = getNormTextBounded(next, 220);
      if (nTxt === null) break;
      if (elementHasPersonLine(next)) return finish(true);
    }
    return finish(false);
  };

  // 预收全页个人 LinkedIn (`/in/` / `/pub/`) 句柄，避免同人个人介绍区并列的个人 Instagram/X/Facebook 渗入公司渠道。
  // 注：第三轮返修已删除第二轮的混合社媒组件升级与作者简介 @handle 规则升级，个人社媒归属统一交由模型识别+核对器扣减。
  const personalLinkedinHandles = new Set<string>();
  for (const el of domIndex.allAnchorsWithHref) {
    const parsed = domIndex.parsedAnchorUrls.get(el);
    if (!parsed || (parsed.protocol !== 'http:' && parsed.protocol !== 'https:')) continue;
    if (parsed.username || parsed.password) continue;
    const host = normalizeUrlHostname(parsed.hostname);
    if (!hostnameMatchesDomain(host, 'linkedin.com')) continue;
    const liMatch = /^\/(?:in|pub)\/([^/?#]+)/iu.exec(parsed.pathname);
    if (liMatch?.[1]) {
      const slug = liMatch[1].toLowerCase().replace(/[^a-z0-9._-]/gu, '');
      if (slug.length >= 4) personalLinkedinHandles.add(slug);
    }
  }

  /** 判断非页脚社媒/IM 锚点是否处于个人简介图标列（紧随未消费的自然人简介 <p> 段落之后的纯图标列表）。 */
  const isPersonalBioSocialContainer = (el: Element): boolean => {
    if (isInsideDocumentFooter(el)) return false;
    // 明确标注为公司通用联系/公司社媒图标区的容器绝不判作个人简介图标列
    for (let anc: Element | null = el.parentElement; anc; anc = anc.parentElement) {
      const ancCls = `${anc.getAttribute('class') ?? ''} ${anc.getAttribute('id') ?? ''}`;
      if (
        COMPANY_GENERAL_CONTACT_CLASS_RE.test(ancCls) ||
        /(?:^|[\s_-])(?:social[-_]?icons|company[-_]?social)(?:$|[\s_-])/iu.test(ancCls)
      ) {
        return false;
      }
      if (anc.localName === 'main' || anc.localName === 'body') break;
    }
    const listBox = closestByTags(el, CLOSEST_LIST_TAGS);
    if (listBox && !isDocumentLevelFooterElement(listBox)) {
      if (getNormTextBounded(listBox, 120) !== null) {
        const prevSib = listBox.previousElementSibling;
        if (
          prevSib &&
          prevSib.localName === 'p' &&
          !isDocumentLevelFooterElement(prevSib) &&
          !consumedPersonContainers.has(prevSib)
        ) {
          const prevTxt = getNormTextBounded(prevSib, 700);
          if (
            prevTxt !== null &&
            prevTxt.length >= 40 &&
            !cardHasDirectContactChannel(prevSib, prevTxt)
          ) {
            const leadingBold = findFirstDescendantFast(
              prevSib,
              (n) => n.localName === 'strong' || n.localName === 'b',
              BIT_HEADING_EL,
            );
            if (leadingBold) {
              const bTxt = getNormTextFullOrCached(leadingBold);
              if (
                bTxt &&
                prevTxt.startsWith(bTxt) &&
                validateCardPersonName(bTxt, companyNorm, { companyDomain: input.companyDomain })
              ) {
                return true;
              }
            }
          }
        }
      }
    }
    return false;
  };

  const resolveMessagingSourceContext = (
    el: Element,
    localLabel: string,
    extraHeadingText = '',
  ): CompanyChannelMessagingSourceContext => {
    if (isInsideDocumentFooter(el)) return 'document_footer';
    if (isImpressumPage) return 'impressum';
    if (isInsideMicrodataOrgOrContactPoint(el)) return 'json_ld_org';
    if (isFloatingContactOrChatWidget(el)) return 'floating_widget';
    const combined = `${localLabel} ${extraHeadingText}`.trim();
    if (combined && hasExplicitCorporateMessagingLabel(combined)) {
      return 'corporate_channel_label';
    }
    // 紧邻同一段落首行的加粗部门标题（如 `<p><strong>Vendas</strong><br/>... Whatsapp: ...</p>`）
    const pContainer = closestByTags(el, CLOSEST_P_LI_DIV_TAGS);
    if (pContainer && !isInsidePersonZone(pContainer)) {
      const leadStrong = findFirstDescendantFast(
        pContainer,
        (n) => {
          const t = n.localName;
          return t === 'strong' || t === 'b' || t === 'h3' || t === 'h4' || t === 'h5' || t === 'h6';
        },
        BIT_HEADING_EL,
      );
      if (leadStrong && leadStrong !== el && !isAncestorWithin(el, leadStrong, pContainer)) {
        const sTxt = getNormTextBounded(leadStrong, 60);
        if (
          sTxt &&
          sTxt.length >= 2 &&
          !lineHasPersonCtx(sTxt) &&
          hasExplicitCorporateMessagingLabel(sTxt)
        ) {
          return 'corporate_channel_label';
        }
      }
    }
    return 'generic_page_text';
  };

  const pageOriginHost = (() => {
    try {
      return new URL(input.pageUrl).hostname.toLowerCase().replace(/^www\./u, '');
    } catch {
      return '';
    }
  })();

  // 若当前官网页面 URL 本身就是供应商入口页（如 `/lieferant-werden` / `/become-a-supplier`），自动记录 supplier_portal
  if (input.sourceOrigin === 'own_website' && pageOriginHost) {
    try {
      const selfUrl = new URL(input.pageUrl);
      if (
        !selfUrl.hash &&
        SUPPLIER_PORTAL_URL_RE.test(selfUrl.pathname) &&
        !ARTICLE_OR_BLOG_PAGE_PATH_RE.test(selfUrl.pathname)
      ) {
        const sp = classifyCompanyChannelUrl(selfUrl.href, { hint: 'supplier_portal' });
        if (sp) {
          pushCompanyChannel({
            channel: 'supplier_portal',
            value: sp.value,
            subjectVerified: true,
            sourceUrl: input.pageUrl,
          });
        }
      }
    } catch {
      // 忽略非法 pageUrl
    }
  }

  // 2A-0) M4：解析悬浮客服插件内联脚本配置（Joinchat / Click-to-Chat / Chaty / WP Social Chat / GetButton），
  // 严格按主控澄清（二）第 1 条归类为 `floating_widget`（手机号仍走 #1349 拦截不进公司 phone，但记入公司总机集合）。
  const pluginConfigHtml = input.rawHtmlForPluginConfig;
  if (
    pluginConfigHtml &&
    /(?:joinchat_obj|ht_ctc_chat_var|ht_ctc_var|chaty_settings|qlwapp|WhWidgetSendButton)/iu.test(
      pluginConfigHtml,
    )
  ) {
    const pushFloatingPluginPhone = (rawPhone: string) => {
      const parsed = parsePhoneWithMetadata(rawPhone, { countryHint });
      if (!parsed) return;
      companySwitchboardKeys.add(`${parsed.e164}|${parsed.phoneExt ?? ''}`);
      if (!parsed.phoneExt) companySwitchboardE164s.add(parsed.e164);
      routePhoneCandidateByEvidence({
        parsed,
        phoneCtx: 'floating_widget',
        hasIcon: true,
        pageLocationOverride: 'floating_widget',
        attributionMethodOverride: 'dom_explicit_label',
        sourcePath: 'shared_extractor_floating_plugin_config',
      });
    };
    const pushFloatingPluginWhatsapp = (rawPhone: string) => {
      const waE164 = normalizeWhatsappDigits(rawPhone, countryHint);
      if (!waE164) return;
      companyWhatsappValues.add(waE164.toLowerCase());
      companyOwnedExplicitWaE164s.add(waE164);
      companySwitchboardE164s.add(waE164);
      pushCompanyChannel({
        channel: 'whatsapp',
        value: waE164,
        subjectVerified: isSubjectVerifiedByOrigin('whatsapp', input.sourceOrigin),
        messagingSourceContext: 'floating_widget',
        sourceUrl: input.pageUrl,
      });
    };

    const pluginWaConfigRes: readonly RegExp[] = [
      /joinchat_obj\s*=\s*\{[^}]{0,2000}?"(?:telephone|phone)"\s*:\s*"([^"]{6,32})"/giu,
      /ht_ctc_(?:chat_)?var\s*=\s*\{[^}]{0,2000}?"number"\s*:\s*"([^"]{6,32})"/giu,
      /qlwapp\s*=\s*\{[^}]{0,2000}?"phone"\s*:\s*"([^"]{6,32})"/giu,
      /WhWidgetSendButton\.init\([^)]{0,2000}?whatsapp\s*:\s*["']([^"']{6,32})["']/giu,
    ];
    for (const re of pluginWaConfigRes) {
      let pm: RegExpExecArray | null;
      while ((pm = re.exec(pluginConfigHtml)) !== null) {
        if (pm[1]) pushFloatingPluginWhatsapp(pm[1]);
      }
    }
    const getButtonCallRe = /WhWidgetSendButton\.init\([^)]{0,2000}?call\s*:\s*["']([^"']{6,32})["']/giu;
    let gbCall: RegExpExecArray | null;
    while ((gbCall = getButtonCallRe.exec(pluginConfigHtml)) !== null) {
      if (gbCall[1]) pushFloatingPluginPhone(gbCall[1]);
    }
    const chatyChannelRe =
      /"channel(?:_type)?"\s*:\s*"(Whatsapp|Phone|Telegram|Line|Viber|Wechat)"[^}]{0,400}?"val(?:ue)?"\s*:\s*"([^"]{3,160})"/giu;
    let cm: RegExpExecArray | null;
    while ((cm = chatyChannelRe.exec(pluginConfigHtml)) !== null) {
      const chType = (cm[1] ?? '').toLowerCase();
      const chVal = (cm[2] ?? '').replace(/\\\//gu, '/').trim();
      if (!chVal) continue;
      if (chType === 'whatsapp') {
        pushFloatingPluginWhatsapp(chVal);
      } else if (chType === 'phone') {
        pushFloatingPluginPhone(chVal);
      } else {
        const candUrl =
          /^https?:\/\//iu.test(chVal)
            ? chVal
            : chType === 'telegram'
              ? `https://t.me/${chVal.replace(/^@+/u, '')}`
              : chType === 'line'
                ? `https://line.me/ti/p/${chVal}`
                : '';
        if (candUrl) {
          const social = classifyCompanyChannelUrl(candUrl, { countryHint });
          if (social && COMPANY_MESSAGING_CHANNEL_KINDS.has(social.channel)) {
            pushCompanyChannel({
              channel: social.channel,
              value: social.value,
              subjectVerified: isSubjectVerifiedByOrigin(social.channel, input.sourceOrigin),
              messagingSourceContext: 'floating_widget',
              sourceUrl: input.pageUrl,
            }, 'site');
          }
        }
      }
    }
  }

  // 2A) 全文档非人员块交互元素与链接（来自单趟 DOM 索引，不受 MAX_DOM_ELEMENTS 截断；覆盖 a/area/link[rel=me]/SVG xlink:href/button onclick/data-href/data-url/data-whatsapp/悬浮客服插件 data-number/data-settings/data-ctc/data-chaty/FB Page Plugin iframe）
  const ONCLICK_URL_LITERAL_RE = /(?:https?:\/\/|www\.)[^\s'"`<>()\\]{6,300}/giu;
  const stage2LinkElements = domIndex.stage2LinkElements;
  for (const el of stage2LinkElements) {
    if (!isInsideConsumedZone(el) || isInsideMicrodataOrgOrContactPoint(el)) continue;
    for (const attr of ['href', 'xlink:href', 'data-href', 'data-url', 'data-link', 'data-social']) {
      const raw = el.getAttribute(attr);
      if (!raw) continue;
      const profile = classifyCompanyChannelUrl(resolveHrefSafe(raw, input.pageUrl), { countryHint });
      if (!profile || isUnambiguousOfficialAccount(profile)) continue;
      const key = profile.value.toLowerCase();
      const slug = key.split('/').filter(Boolean).pop() ?? '';
      if (declaredProfiles.has(key)) {
        if (!personalLinkedinHandles.has(slug) && !people.some(p => nameMatchesHandleToken(p.fullName, slug))) continue;
      }
      personalProfiles.add(key);
    }
  }
  for (const person of people) {
    for (const point of person.additionalPoints ?? []) {
      if (!point.value.startsWith('https://') && !isPhoneNumberBearingChannelValue(point.type, point.value)) {
        personalProfiles.add(point.value.toLowerCase());
      }
    }
  }
  const pageTitleForProcurement = domIndex.titleEl ? getNormTextFullOrCached(domIndex.titleEl) : '';
  const isProcurementOrTenderPage =
    PROCUREMENT_OR_TENDER_PAGE_HINT_RE.test(input.pageUrl) ||
    PROCUREMENT_OR_TENDER_PAGE_HINT_RE.test(pageTitleForProcurement);

  const COMPANY_WA_INQUIRY_PARAM_RE =
    /(?:\b(?:found\s+your\s+website|from\s+your\s+website|visited\s+your\s+website|enquir(?:y|ies)\s+is\s+coming\s+from|inquir(?:y|ies)\s+is\s+coming\s+from|interested\s+in\s+(?:your\s+|pre-)?|have\s+a\s+requirement|request\s+(?:a\s+)?quote|get\s+(?:a\s+)?quote|more\s+information\s+about\s+your|solicitar\s+(?:un\s+)?(?:presupuesto|cotizaci[óo]n|or[çc]amento)|interessado\s+em\s+(?:seus|nossos)|interesado\s+en\s+(?:sus|tus)\s+(?:productos|servicios)|souhaite\s+(?:un\s+)?(?:devis|renseignement)|ich\s+interessiere\s+mich\s+f[üu]r\s+ihre|informazioni\s+sui\s+vostri|ol[áa][,\s]+como\s+podemos\s+ajudar|ol[áa][,\s]+podemos\s+conversar|hola[,\s]+como\s+podemos\s+ayudar|responderemos\s+o\s+mais|gostaria\s+de\s+(?:mais\s+)?informa[çc][õo]es|quisi[ée]ra\s+(?:m[áa]s\s+)?informaci[óo]n|merhaba[,\s]+bilgi\s+almak)\b)/iu;
  const isCompanyWebsiteInquiryWhatsappUrl = (rawUrl?: string): boolean => {
    if (!rawUrl) return false;
    try {
      const u = new URL(rawUrl);
      const msg = (u.searchParams.get('text') ?? '').replace(/\s+/gu, ' ').trim();
      if (!msg || msg.length < 10) return false;
      if (COMPANY_WA_INQUIRY_PARAM_RE.test(msg)) return true;
      if (pageOriginHost.length >= 5 && msg.toLowerCase().includes(pageOriginHost)) return true;
    } catch {
      // 忽略非法 URL
    }
    return false;
  };

  // Only read URL properties owned by this scope. An employee or product nested
  // under an organization can declare its own URL without changing the owner.
  const microdataOwners = new Map<Element, boolean>();
  const ownsMicrodata = (scope: Element): boolean => {
    const cached = microdataOwners.get(scope);
    if (cached !== undefined) return cached;
    const urls: string[] = [];
    for (const node of domIndex.microdataUrls.get(scope) ?? []) {
      const raw = node.getAttribute('href') ?? node.getAttribute('content') ??
        node.getAttribute('src') ?? getNormTextBounded(node, 512);
      if (raw) urls.push(raw.trim());
    }
    const parent = scope.parentElement?.closest('[itemscope]');
    const pageParent = /(?:^|[\s/])Web(?:Page|Site)(?:$|\s)/iu.test(parent?.getAttribute('itemtype') ?? '');
    const relation = scope.getAttribute('itemprop')?.trim();
    const contact = /(?:^|[\s/])ContactPoint(?:$|\s)/iu.test(scope.getAttribute('itemtype') ?? '');
    const parentAllowed = !pageParent || !parent || ownsMicrodata(parent);
    const publisher = relation === 'publisher' && pageParent && parentAllowed;
    // An unnamed department can inherit an explicit parent site only for a
    // public contact listing. Separate organization identities remain distinct.
    const department = relation === 'department' && !scope.querySelector('[itemprop="name"]') && !urls.length && !scope.hasAttribute('itemid') &&
      !!parent && !!domIndex.microdataUrls.get(parent)?.length;
    const companyContact = ((contact && relation === 'contactPoint') || department) && parent &&
      isInsideMicrodataOrgOrContactPoint(parent) && ownsMicrodata(parent);
    const owns = parentAllowed && (!relation || publisher || companyContact === true) &&
      siteIdentity(urls, stringListFromUnknown(scope.getAttribute('itemid')),
        !contact && (!parent || pageParent), publisher || companyContact === true);
    microdataOwners.set(scope, owns);
    return owns;
  };

  const isSiteProfile = (el: Element, widget: boolean): boolean => {
    if (foreignPlacement(el) || isInsidePersonSocialBlockZone(el) || isInsideStaffTable(el)) return false;
    const declared = /(?:^|\s)me(?:$|\s)/iu.test(el.getAttribute('rel') ?? '') ||
      (el.getAttribute('itemprop') === 'sameAs' && isInsideMicrodataOrgOrContactPoint(el));
    let siteGroup = widget || declared || isInsideDocumentFooter(el);
    let insideGroup = true;
    for (let cur: Element | null = el; cur && cur.localName !== 'body'; cur = cur.parentElement) {
      const types = (cur.getAttribute('itemtype') ?? '').split(/\s+/u);
      if (['article', 'blockquote', 'template', 'noscript'].includes(cur.localName) ||
          cur.hasAttribute('hidden') || cur.hasAttribute('download') ||
          types.some(t => /(?:^|\/)(?:Person|Product|Article)$/iu.test(t))) return false;
      if (types.some(t => isJsonLdOrganizationType(t) || /(?:^|\/)ContactPoint$/iu.test(t)) &&
          !ownsMicrodata(cur)) return false;
      if (!insideGroup) continue;
      const classes = profileClasses(cur);
      const label = precedingLabel(cur);
      const aria = cur.getAttribute('aria-label') ?? '';
      if (COMPANY_SOCIAL_BAR_LABEL_RE.test(label) || COMPANY_SOCIAL_BAR_LABEL_RE.test(aria) ||
          (input.pageKind === 'contact_page' && COMPANY_GENERAL_CONTACT_CLASS_RE.test(classes)) ||
          (cur.localName === 'nav' && cur.closest('header'))) siteGroup = true;
      if (domIndex.nodes.get(cur)?.isDocFooter || cur.localName === 'header') insideGroup = false;
    }
    return siteGroup;
  };

  const pushStage2SocialOrIm = (
    el: Element,
    social: ClassifiedCompanySocialOrIm,
    inAmbiguousZone: boolean,
    resolvedSourceUrl?: string,
  ) => {
    if (foreignPlacement(el) || personalHandlesToBlockFromCompany.has(social.value.toLowerCase())) return;
    const isOfficial = isUnambiguousOfficialAccount(social);
    const inSocialWidget = isDedicatedSocialOrChatWidget(el);
    const inPersonSocialCard = isInsidePersonSocialBlockZone(el);
    const labelCtx = extractLocalLabelForAnchor(el, domIndex.bodyEl);
    const ownElText = getNormTextFullOrCached(el);
    const isMessaging =
      social.channel === 'whatsapp' ||
      social.channel === 'wechat' ||
      social.channel === 'telegram' ||
      social.channel === 'line' ||
      social.channel === 'zalo' ||
      social.channel === 'viber' ||
      social.channel === 'kakao';
    const isAmbiguousPersonalSocial =
      social.channel === 'instagram' ||
      social.channel === 'x' ||
      social.channel === 'facebook' ||
      social.channel === 'tiktok' ||
      social.channel === 'vk';
    const socialSlug = (social.value.split('/').filter(Boolean).pop() ?? '')
      .toLowerCase()
      .replace(/^@+/u, '')
      .replace(/[^a-z0-9._-]/gu, '');

    // B5 + fix4：非明确官方账号的 WhatsApp/IM 若位于模糊/未验证人员卡、紧邻人员或个人简介列表，拒收进公司渠道；
    // 即使在悬浮客服组件内，若按钮自身文字明确含个人姓名也拒收；明确官方频道（LINE @、pf.kakao.com、zalo /g/）不受周边无关人员误杀。
    if (isMessaging && !isOfficial) {
      const blockedByPerson =
        inAmbiguousZone ||
        isPersonalBioSocialContainer(el) ||
        (ownElText.length > 0 && ownElText.length <= 120 && lineHasPersonCtx(ownElText)) ||
        (!inSocialWidget &&
          (lineHasPersonCtx(labelCtx) || elementHasNeighborPersonContext(el)));
      if (blockedByPerson) {
        if (social.channel === 'whatsapp') {
          personalOrAmbiguousWhatsapps.add(social.value.toLowerCase());
        }
        personalOrAmbiguousImValues.add(social.value.toLowerCase());
        if (isNumberChannelKind(social.channel)) {
          const labelMeta = extractCleanLabelFromSnippet(labelCtx || ownElText, {
            hasIcon: elementHasChannelIcon(el),
          });
          const loc: NumberPageLocation = inAmbiguousZone ? 'person_card' : 'body_text';
          const cred = computeCredibilityForScope({
            scope: 'UNVERIFIED',
            pageLocation: loc,
            attributionMethod: 'whitelist_fallback_quarantine',
            labelStatus: labelMeta.labelStatus,
          });
          pushPublishedNumber({
            channel: social.channel,
            value: social.value,
            attributionScope: 'UNVERIFIED',
            unassignedReason: 'whitelist_fallback',
            labelStatus: labelMeta.labelStatus,
            ...(labelMeta.rawLabel ? { rawLabel: labelMeta.rawLabel } : {}),
            pageLocation: loc,
            attributionMethod: 'whitelist_fallback_quarantine',
            credibilityTier: cred.credibilityTier,
            confidence: cred.confidence,
            sourceUrl: input.pageUrl,
            messagingSourceContext: 'generic_page_text',
          });
        }
        return;
      }
    }
    // fix4：人员卡（含未过白名单但有「姓名+职位/角色」、语义人物卡或同网格兄弟人员卡）内的个人社媒（Instagram/X/Facebook/TikTok/VK），
    // 只要不是同站文档级页脚已挂出的官方账号，一律拒收进公司渠道！
    if (
      isAmbiguousPersonalSocial &&
      !isOfficial &&
      !footerSocialUrls.has(social.value.toLowerCase()) &&
      (inPersonSocialCard ||
        (!isInsideDocumentFooter(el) &&
          !inSocialWidget &&
          ((socialSlug.length >= 4 && personalLinkedinHandles.has(socialSlug)) ||
            isPersonalBioSocialContainer(el))))
    ) {
      personalOrAmbiguousImValues.add(social.value.toLowerCase());
      return;
    }
    const headingCtx = findCorporateDepartmentHeadingContext(el);
    const inFloatingWidget = isFloatingContactOrChatWidget(el);
    if (social.channel === 'whatsapp') {
      companyWhatsappValues.add(social.value.toLowerCase());
      if (
        social.value.startsWith('+') &&
        (isInsideDocumentFooter(el) ||
          inFloatingWidget ||
          hasExplicitCorporateMessagingLabel(`${labelCtx} ${headingCtx}`) ||
          isCompanyLabeledWhatsappText(ownElText) ||
          isCompanyWebsiteInquiryWhatsappUrl(resolvedSourceUrl))
      ) {
        companyOwnedExplicitWaE164s.add(social.value);
        if (inFloatingWidget) companySwitchboardE164s.add(social.value);
      }
    }
    const msgCtxForSocial: CompanyChannelMessagingSourceContext | undefined = isMessaging
      ? inFloatingWidget
        ? 'floating_widget'
        : isOfficial ||
            inSocialWidget ||
            (social.channel === 'whatsapp' &&
              (isCompanyLabeledWhatsappText(ownElText) ||
                isCompanyWebsiteInquiryWhatsappUrl(resolvedSourceUrl)))
          ? 'corporate_channel_label'
          : resolveMessagingSourceContext(el, labelCtx, headingCtx)
      : undefined;
    const socialLabelMeta = extractCleanLabelFromSnippet(labelCtx || ownElText || headingCtx, {
      hasIcon: elementHasChannelIcon(el),
      plaintextSafe: !isPhoneNumberBearingChannelValue(social.channel, social.value),
    });
    const socialPageLoc = isMessaging
      ? mapMessagingSourceContextToPageLocation(msgCtxForSocial, input.pageKind)
      : undefined;
    pushCompanyChannel({
      channel: social.channel,
      value: social.value,
      subjectVerified: isSubjectVerifiedByOrigin(social.channel, input.sourceOrigin),
      ...(msgCtxForSocial ? { messagingSourceContext: msgCtxForSocial } : {}),
      ...(socialPageLoc ? { pageLocation: socialPageLoc } : {}),
      labelStatus: socialLabelMeta.labelStatus,
      ...(socialLabelMeta.rawLabel ? { rawLabel: socialLabelMeta.rawLabel } : {}),
      sourceUrl: input.pageUrl,
    }, !inAmbiguousZone && isSiteProfile(el, inSocialWidget ||
      (isMessaging && isVerifiedCorporateMessagingContext(msgCtxForSocial))) ? 'site' : undefined);
  };

  for (const el of stage2LinkElements) {
    budget.tick('stage2a_links');
    const tag = el.localName;
    if (tag === 'link') {
      const rel = (el.getAttribute('rel') ?? '').toLowerCase();
      if (!/\bme\b/u.test(rel)) continue;
      const resolved = resolveHrefSafe(el.getAttribute('href'), input.pageUrl);
      if (!resolved || isShareOrActionSocialUrl(resolved)) continue;
      const social = classifyCompanyChannelUrl(resolved, { countryHint });
      if (social) pushStage2SocialOrIm(el, social, false);
      continue;
    }
    if (tag === 'iframe') {
      const src = el.getAttribute('src')?.trim() ?? '';
      if (!/facebook\.com\/plugins\/(?:page|likebox)\.php/iu.test(src)) continue;
      const resolved = resolveHrefSafe(src, input.pageUrl);
      if (!resolved) continue;
      const social = classifyCompanyChannelUrl(resolved, { countryHint });
      if (social) pushStage2SocialOrIm(el, social, false);
      continue;
    }

    if (foreignPlacement(el)) continue;
    const inConsumedZone = isInsideConsumedZone(el);
    const inAmbiguousZone = isInsidePersonZone(el);

    // 收集非 href 的社媒/IM 交互属性（button onclick / data-href / data-url / data-link / data-social / data-whatsapp / 悬浮 WhatsApp 插件 data-number）
    const extraSocialCandidates: string[] = [];
    for (const attrName of ['data-href', 'data-url', 'data-link', 'data-social']) {
      const v = el.getAttribute(attrName)?.trim();
      if (v) extraSocialCandidates.push(v);
    }
    const dataWa = el.getAttribute('data-whatsapp')?.trim();
    if (dataWa) {
      if (/^(?:https?:|whatsapp:|www\.)/iu.test(dataWa)) {
        extraSocialCandidates.push(dataWa);
      } else {
        const waDigits = normalizeWhatsappDigits(dataWa, countryHint);
        if (waDigits) extraSocialCandidates.push(`https://wa.me/${waDigits.slice(1)}`);
      }
    }
    // 通用 CMS/WordPress 悬浮客服组件（Chaty / Joinchat / Click-to-Chat / QLWAPP 等 data-* 属性，惰性计算）
    let cachedWaWidgetHint: boolean | undefined;
    const getWaWidgetHint = (): boolean => {
      if (cachedWaWidgetHint === undefined) {
        cachedWaWidgetHint = elementHasWhatsappHint(el) || isFloatingContactOrChatWidget(el);
      }
      return cachedWaWidgetHint;
    };
    for (const waNumAttr of ['data-wa-number', 'data-whatsapp-number', 'data-number', 'data-phone']) {
      const rawNum = el.getAttribute(waNumAttr)?.trim();
      if (!rawNum) continue;
      if ((waNumAttr === 'data-number' || waNumAttr === 'data-phone') && !getWaWidgetHint()) continue;
      const waDigits = normalizeWhatsappDigits(rawNum, countryHint);
      if (waDigits) extraSocialCandidates.push(`https://wa.me/${waDigits.slice(1)}`);
    }
    // 悬浮拨号组件的 data-tel / data-phone（纯拨号按钮，按证据分流：固话进公司总机，手机进加密公司热线）
    if (!inConsumedZone && !inAmbiguousZone && isFloatingContactOrChatWidget(el)) {
      const rawDataTel = (el.getAttribute('data-tel') ?? (!elementHasWhatsappHint(el) ? el.getAttribute('data-phone') : null))?.trim();
      if (rawDataTel) {
        const parsedFloatTel = parsePhoneWithMetadata(rawDataTel, { countryHint });
        if (parsedFloatTel) {
          companySwitchboardKeys.add(`${parsedFloatTel.e164}|${parsedFloatTel.phoneExt ?? ''}`);
          if (!parsedFloatTel.phoneExt) companySwitchboardE164s.add(parsedFloatTel.e164);
          routePhoneCandidateByEvidence({
            parsed: parsedFloatTel,
            phoneCtx: 'floating_widget',
            hasIcon: true,
            pageLocationOverride: 'floating_widget',
            attributionMethodOverride: 'dom_explicit_label',
            sourcePath: 'shared_extractor_floating_data_tel',
          });
        }
      }
    }
    const dataOaid = el.getAttribute('data-oaid')?.trim();
    if (dataOaid && /^[0-9]{8,24}$/u.test(dataOaid) && !inAmbiguousZone && isSiteProfile(el, true)) {
      pushCompanyChannel({
        channel: 'zalo',
        value: `https://zalo.me/${dataOaid}`,
        subjectVerified: isSubjectVerifiedByOrigin('zalo', input.sourceOrigin),
        messagingSourceContext: 'floating_widget',
        sourceUrl: input.pageUrl,
      }, 'site');
    }
    // 插件 JSON data-* 配置（Joinchat `data-settings`、Click-to-Chat `data-ctc`、Chaty `data-chaty`、QuickConnect 等）
    if (!inConsumedZone && !inAmbiguousZone) {
      for (const jsonAttr of ['data-settings', 'data-ctc', 'data-chaty', 'data-joinchat']) {
        const rawJson = el.getAttribute(jsonAttr)?.trim();
        if (!rawJson || rawJson.length > 8_000 || !rawJson.startsWith('{')) continue;
        const hasTelegramKey = /telegram_username|telegram/iu.test(rawJson);
        if (jsonAttr === 'data-settings' && !getWaWidgetHint() && !hasTelegramKey) continue;
        try {
          const parsedObj = JSON.parse(rawJson) as Record<string, unknown>;
          for (const k of ['telephone', 'number', 'whatsapp', 'phone', 'phone_no']) {
            const val = parsedObj[k];
            if (typeof val === 'string' && val.trim().length >= 6 && getWaWidgetHint()) {
              const waDigits = normalizeWhatsappDigits(val, countryHint);
              if (waDigits) extraSocialCandidates.push(`https://wa.me/${waDigits.slice(1)}`);
            }
          }
          for (const tk of ['telegram_username', 'telegram']) {
            const tv = parsedObj[tk];
            if (typeof tv === 'string') {
              const handle = tv.trim().replace(/^@+/u, '').toLowerCase();
              if (/^[a-z][a-z0-9_]{3,63}$/u.test(handle)) {
                pushCompanyChannel({
                  channel: 'telegram',
                  value: `https://t.me/${handle}`,
                  subjectVerified: isSubjectVerifiedByOrigin('telegram', input.sourceOrigin),
                  messagingSourceContext: 'floating_widget',
                  sourceUrl: input.pageUrl,
                }, isSiteProfile(el, true) ? 'site' : undefined);
              }
            }
          }
        } catch {
          // 忽略非 JSON 的 data-settings
        }
      }
    }
    const onclickAttr = el.getAttribute('onclick')?.trim();
    if (onclickAttr) {
      ONCLICK_URL_LITERAL_RE.lastIndex = 0;
      let om: RegExpExecArray | null;
      while ((om = ONCLICK_URL_LITERAL_RE.exec(onclickAttr)) !== null) {
        extraSocialCandidates.push(om[0]);
      }
    }
    if (extraSocialCandidates.length > 0 && !inConsumedZone) {
      for (const rawCand of extraSocialCandidates) {
        const resolvedCand = resolveHrefSafe(rawCand, input.pageUrl);
        if (!resolvedCand || isShareOrActionSocialUrl(resolvedCand)) continue;
        const social = classifyCompanyChannelUrl(resolvedCand, { countryHint });
        if (social) pushStage2SocialOrIm(el, social, inAmbiguousZone, resolvedCand);
      }
    }

    if (tag !== 'a' && tag !== 'area' && !tag.includes('-')) continue;
    const rawHref = (el.getAttribute('href') ?? el.getAttribute('xlink:href'))?.trim();
    if (!rawHref) continue;

    // 已消费人员卡片内的明确官方公司频道（如卡片顺带放了公司官方社媒按钮）在 buildPersonCardFromDomRoots 已处理，此处跳过
    if (inConsumedZone) continue;

    // mailto:
    if (/^mailto:/iu.test(rawHref)) {
      const canonical = normalizeCandidateEmail(rawHref);
      if (!canonical) continue;
      const roleCheck = isRoleOrFunctionalEmail(canonical);
      if (roleCheck.isRole) {
        pushCompanyChannel({
          channel: 'email',
          value: canonical,
          emailType: roleCheck.emailType,
          subjectVerified: true,
          sourceUrl: input.pageUrl,
        });
      }
      continue;
    }

    // tel:（严格三分法路由 + 共用号 E.164 记录 + 派生渠道个人号追踪）
    if (/^(?:tel|callto):/iu.test(rawHref)) {
      if (elementIsInFaxContext(el)) continue;
      const labelCtx = extractLocalLabelForAnchor(el, domIndex.bodyEl);
      if (hasFaxPhoneLabel(labelCtx) && !COMBINED_TEL_OR_WA_AND_FAX_LABEL_RE.test(labelCtx)) continue;
      const headingCtx = findCorporateDepartmentHeadingContext(el);
      const parsedBase = parsePhoneWithMetadata(rawHref, {
        countryHint,
        labelContext: `${labelCtx} ${headingCtx}`.trim(),
      });
      if (!parsedBase) continue;
      let parsed = parsedBase;
      if (!parsed.phoneExt) {
        const trailingExt = findTrailingExtensionForElement(el);
        if (trailingExt) {
          parsed = { ...parsed, phoneExt: trailingExt };
        }
      }

      if (inAmbiguousZone || isInsideStaffTable(el)) {
        personalOrDroppedPhoneE164s.add(parsed.e164);
        routePhoneCandidateByEvidence({
          parsed,
          phoneCtx: null,
          labelText: labelCtx,
          hasIcon: elementHasChannelIcon(el),
          explicitMobileLabel: EXPLICIT_MOBILE_LABEL_RE.test(labelCtx),
          nearPersonOrAmbiguous: true,
          pageLocationOverride: isInsideStaffTable(el) ? 'contact_table' : 'person_card',
          sourcePath: 'shared_extractor_stage2_tel_ambiguous',
        });
        continue;
      }

      const isWaLink = elementHasWhatsappHint(el) || /whats\s*app/iu.test(labelCtx);
      const isDualWaPhone =
        isWaLink &&
        /(?<![\p{L}\p{N}_])(?:tel\.?|phone|telefon|t[ée]l\.?|switchboard|main|zentrale)(?![\p{L}\p{N}_])/iu.test(
          labelCtx,
        );
      const inDocFooter = isInsideDocumentFooter(el);
      let footerAncestor: Element | null = null;
      if (inDocFooter) {
        for (let cur: Element | null = el; cur; cur = cur.parentElement) {
          if (cur.localName === 'footer' || cur.getAttribute('role') === 'contentinfo') {
            footerAncestor = cur;
            break;
          }
        }
      }
      const nearPerson = inDocFooter
        ? isAnchorInFooterPersonBlock(
            el,
            footerAncestor ?? el.parentElement ?? el,
            labelCtx,
          )
        : lineHasPersonCtx(labelCtx) ||
          elementHasNeighborPersonContext(el) ||
          hasExplicitHonorificNamedPersonNearEnd(labelCtx);
      if (nearPerson) {
        personalOrDroppedPhoneE164s.add(parsed.e164);
      }
      const telHasIcon = elementHasChannelIcon(el);
      if (isWaLink) {
        if (nearPerson && !isDedicatedSocialOrChatWidget(el)) {
          personalOrAmbiguousWhatsapps.add(parsed.e164.toLowerCase());
          const waLabelMeta = extractCleanLabelFromSnippet(labelCtx, { hasIcon: telHasIcon });
          const waCred = computeCredibilityForScope({
            scope: 'UNVERIFIED',
            pageLocation: 'body_text',
            attributionMethod: 'whitelist_fallback_quarantine',
            labelStatus: waLabelMeta.labelStatus,
          });
          pushPublishedNumber({
            channel: 'whatsapp',
            value: parsed.e164,
            attributionScope: 'UNVERIFIED',
            unassignedReason: 'whitelist_fallback',
            labelStatus: waLabelMeta.labelStatus,
            ...(waLabelMeta.rawLabel ? { rawLabel: waLabelMeta.rawLabel } : {}),
            pageLocation: 'body_text',
            attributionMethod: 'whitelist_fallback_quarantine',
            credibilityTier: waCred.credibilityTier,
            confidence: waCred.confidence,
            sourceUrl: input.pageUrl,
            messagingSourceContext: 'generic_page_text',
          });
        } else {
          companyWhatsappValues.add(parsed.e164.toLowerCase());
          if (inDocFooter || hasExplicitCorporateMessagingLabel(`${labelCtx} ${headingCtx}`)) {
            companyOwnedExplicitWaE164s.add(parsed.e164);
          }
          const waMsgCtx = resolveMessagingSourceContext(el, labelCtx, headingCtx);
          const waLabelMeta = extractCleanLabelFromSnippet(labelCtx || headingCtx, { hasIcon: telHasIcon });
          pushCompanyChannel({
            channel: 'whatsapp',
            value: parsed.e164,
            subjectVerified: isSubjectVerifiedByOrigin('whatsapp', input.sourceOrigin),
            messagingSourceContext: waMsgCtx,
            labelStatus: waLabelMeta.labelStatus,
            ...(waLabelMeta.rawLabel ? { rawLabel: waLabelMeta.rawLabel } : {}),
            pageLocation: mapMessagingSourceContextToPageLocation(waMsgCtx, input.pageKind),
            sourceUrl: input.pageUrl,
          });
        }
      }
      if (nearPerson) {
        if (!isWaLink || isDualWaPhone) {
          routePhoneCandidateByEvidence({
            parsed,
            phoneCtx: null,
            labelText: labelCtx,
            hasIcon: telHasIcon,
            explicitMobileLabel: EXPLICIT_MOBILE_LABEL_RE.test(labelCtx),
            nearPersonOrAmbiguous: true,
            pageLocationOverride: 'body_text',
            sourcePath: 'shared_extractor_stage2_tel_near_person',
          });
        }
        continue;
      }

      const phoneCtx = resolvePositiveCompanyPhoneContext(el, labelCtx, headingCtx);
      if (phoneCtx && (!isWaLink || isDualWaPhone)) {
        // 只要在公司上下文出现（含公司级手机号），先按 E.164 记入公司号集合供阶段 3 剥离错挂人，再按建议 7 分流明文总机或加密热线
        companySwitchboardKeys.add(`${parsed.e164}|${parsed.phoneExt ?? ''}`);
        if (!parsed.phoneExt) {
          companySwitchboardE164s.add(parsed.e164);
          if (phoneCtx === 'corporate_switchboard_label') {
            explicitCorporateLabeledSwitchboardE164s.add(parsed.e164);
          }
        }
      }
      if (isWaLink && !isDualWaPhone) {
        continue;
      }
      routePhoneCandidateByEvidence({
        parsed,
        phoneCtx,
        labelText: labelCtx || headingCtx,
        hasIcon: telHasIcon,
        explicitMobileLabel: EXPLICIT_MOBILE_LABEL_RE.test(labelCtx),
        sourcePath: 'shared_extractor_stage2_tel',
      });
      continue;
    }

    const resolved = resolveHrefSafe(rawHref, input.pageUrl);
    if (!resolved || isShareOrActionSocialUrl(resolved)) continue;

    // 社媒 / WhatsApp / 区域 IM 链接
    const social = classifyCompanyChannelUrl(resolved, { countryHint });
    if (social) {
      pushStage2SocialOrIm(el, social, inAmbiguousZone, resolved);
      continue;
    }

    // 站内 WhatsApp 跳转路由（如 `/wa/musteri-hizmetleri/?number=+905330966256`）
    if (/(?:^|\/)(?:wa|whatsapp)(?:\/|$)/iu.test(resolved) || (resolved.includes('?') && getWaWidgetHint())) {
      try {
        const waRedirectUrl = new URL(resolved);
        const qNum =
          waRedirectUrl.searchParams.get('number') ??
          waRedirectUrl.searchParams.get('phone') ??
          '';
        if (qNum) {
          const waE164 = normalizeWhatsappDigits(qNum, countryHint);
          if (waE164) {
            pushStage2SocialOrIm(
              el,
              { channel: 'whatsapp', value: waE164, ambiguousSubject: false },
              inAmbiguousZone,
              resolved,
            );
            continue;
          }
        }
      } catch {
        // 忽略非法 URL
      }
    }

    // 官网同域 supplier_portal / form_url，以及招标/采购页面正文指向外站的供应商登记/投标门户
    if (input.sourceOrigin === 'own_website' && pageOriginHost) {
      try {
        const parsedLink = new URL(resolved);
        const linkHost = parsedLink.hostname.toLowerCase().replace(/^www\./u, '');
        const sameSite = linkHost === pageOriginHost || linkHost.endsWith(`.${pageOriginHost}`);
        const anchorText = getNormTextFullOrCached(el);
        const anchorTitle = (el.getAttribute('title') ?? '').replace(/\s+/gu, ' ').trim();
        if (sameSite && !parsedLink.hash) {
          const pathAndText = `${parsedLink.pathname} ${anchorText}`;
          if (
            !SUPPLIER_PORTAL_EXCLUDED_URL_RE.test(parsedLink.pathname) &&
            (SUPPLIER_PORTAL_URL_RE.test(parsedLink.pathname) ||
              EXTERNAL_SUPPLIER_PORTAL_ANCHOR_RE.test(anchorText) ||
              /\b(?:supplier\s+portal|vendor\s+portal|become\s+a\s+supplier|lieferantenportal|lieferant\s+werden)\b/iu.test(
                anchorText,
              ))
          ) {
            const sp = classifyCompanyChannelUrl(resolved, { hint: 'supplier_portal' });
            if (sp) {
              pushCompanyChannel({
                channel: 'supplier_portal',
                value: sp.value,
                subjectVerified: true,
                sourceUrl: input.pageUrl,
              });
            }
          } else if (
            !parsedLink.search &&
            CONTACT_FORM_URL_RE.test(parsedLink.pathname) &&
            !/\b(?:privacy|cookie|impressum|imprint|legal|terms)\b/iu.test(pathAndText)
          ) {
            const fm = classifyCompanyChannelUrl(resolved, { hint: 'form_url' });
            if (fm) {
              pushCompanyChannel({
                channel: 'form_url',
                value: fm.value,
                subjectVerified: true,
                sourceUrl: input.pageUrl,
              });
            }
          }
        } else if (
          !sameSite &&
          !parsedLink.hash &&
          !SUPPLIER_PORTAL_EXCLUDED_URL_RE.test(parsedLink.pathname)
        ) {
          const directAnchorMatch =
            EXTERNAL_SUPPLIER_PORTAL_ANCHOR_RE.test(anchorText) ||
            EXTERNAL_SUPPLIER_PORTAL_ANCHOR_RE.test(anchorTitle) ||
            EXTERNAL_SUPPLIER_PORTAL_HOST_OR_PATH_RE.test(resolved);
          let contextMatch = false;
          if (!directAnchorMatch && isProcurementOrTenderPage && EXTERNAL_SUPPLIER_GENERIC_CTA_RE.test(anchorText)) {
            const ctxEl = closestByTags(el, CLOSEST_PROCUREMENT_CTX_TAGS);
            const ctxTxt = getNormTextBounded(ctxEl, 450);
            if (ctxTxt && ctxTxt.length >= 12 && EXTERNAL_SUPPLIER_CONTEXT_HINT_RE.test(ctxTxt)) {
              contextMatch = true;
            }
          }
          if (directAnchorMatch || contextMatch) {
            const sp = classifyCompanyChannelUrl(resolved, { hint: 'supplier_portal' });
            if (sp) {
              pushCompanyChannel({
                channel: 'supplier_portal',
                value: sp.value,
                subjectVerified: true,
                sourceUrl: input.pageUrl,
              });
            }
          }
        }
      } catch {
        // 忽略非法 URL
      }
    }
  }

  // 2B) 非人员块文本级抽取（公司显式 WhatsApp 含图标提示、有正面公司证据的总机电话、职能邮箱、文本 IM 句柄与裸官方 URL）
  // 额外把文档级 footer 与公司 address 的后代块并入，防止超大页面超过 MAX_DOM_ELEMENTS 时截断页脚文本！
  const stage2BlockTags = new Set([
    'footer',
    'address',
    'header',
    'aside',
    'article',
    'p',
    'li',
    'dd',
    'td',
    'th',
    'div',
    'section',
    'h1',
    'h2',
    'h3',
    'h4',
    'h5',
    'h6',
    'button',
  ]);
  const stage2Elements: Element[] = [...allElements];
  const FOOTER_EXTRA_DESC_TAGS = new Set(['p', 'li', 'dd', 'td', 'div', 'section', 'address']);
  for (const fc of footerCandidates) {
    if (!isDocumentLevelFooterElement(fc) && !isCompanyAddressElement(fc)) continue;
    if (!seenDomEls.has(fc)) {
      seenDomEls.add(fc);
      stage2Elements.push(fc);
    }
    for (const desc of collectDescendantsFast(fc, (n) => FOOTER_EXTRA_DESC_TAGS.has(n.localName))) {
      if (!seenDomEls.has(desc)) {
        seenDomEls.add(desc);
        stage2Elements.push(desc);
      }
    }
  }
  const isInsideFaxSubtreeContext = (el: Element): boolean => {
    const cached = domIndex.insideFaxSubtreeCache.get(el);
    if (cached !== undefined) return cached;
    const chain: Element[] = [];
    let result = false;
    for (let cur: Element | null = el; cur; cur = cur.parentElement) {
      const curCached = domIndex.insideFaxSubtreeCache.get(cur);
      if (curCached !== undefined) {
        result = curCached;
        break;
      }
      chain.push(cur);
      if (isFaxElementSubtree(cur)) {
        result = true;
        break;
      }
      const tag = cur.localName;
      if (tag === 'tr' || tag === 'dl' || tag === 'table' || tag === 'article' || tag === 'section' || tag === 'body') {
        break;
      }
    }
    for (const node of chain) {
      domIndex.insideFaxSubtreeCache.set(node, result);
    }
    return result;
  };
  const visitedStage2Text = new Set<string>();
  for (const el of stage2Elements) {
    budget.tick('stage2b_blocks');
    if (!stage2BlockTags.has(el.localName) || foreignPlacement(el)) continue;
    if (isInsidePersonZone(el)) continue;
    if (isInsideFaxSubtreeContext(el)) continue;
    // 若容器包含嵌套块级子元素，仅抽取本容器自身的直接文本/行内子元素（既不丢失 footer/div 直接文本，又不重复扫描子块）
    let hasNestedBlock = false;
    if (
      el.localName === 'div' ||
      el.localName === 'section' ||
      el.localName === 'footer' ||
      el.localName === 'header' ||
      el.localName === 'aside' ||
      el.localName === 'article'
    ) {
      for (let c = el.firstElementChild; c; c = c.nextElementSibling) {
        if (STAGE2_NESTED_BLOCK_CHILD_TAGS.has(c.localName)) {
          hasNestedBlock = true;
          break;
        }
      }
    }
    const rawLines = readElementLines(el, {
      includeWhatsappIconHints: true,
      includeFaxAndRowHints: true,
      directInlineOnly: hasNestedBlock,
      skipElement: child => isInsidePersonZone(child) || foreignPlacement(child),
      maxOutputChars: 1500,
    });
    let rawBlock = rawLines.join('\n').trim();
    let syntheticPrefix = '';
    if (!rawBlock || rawBlock.length < 5 || rawBlock.length > 1500) continue;
    // 若当前元素为紧凑字段值（如 `<span class="field-label">Teléfono</span><div class="value">561-965-6550</div>`），
    // 将紧邻前兄弟短标签拼到段首，保留座机/传真/手机/WhatsApp 字段语义。
    if (!hasNestedBlock && rawBlock.length <= 80 && el.localName !== 'dd' && el.localName !== 'td') {
      const prevEl = el.previousElementSibling;
      if (prevEl && !isInsidePersonZone(prevEl)) {
        const prevTxt = getNormTextBounded(prevEl, 32);
        if (
          prevTxt &&
          prevTxt.length >= 2 && !foreignCaption(prevTxt) &&
          !extractTextImHandles(prevTxt, { countryHint }).length &&
          !/\d{6,}/u.test(prevTxt.replace(/\D/gu, '')) &&
          !/[@]|https?:\/\//iu.test(prevTxt) &&
          !rawBlock.toLowerCase().startsWith(prevTxt.toLowerCase())
        ) {
          syntheticPrefix = prevTxt.replace(/[:：]+$/u, '') + ': ';
          rawBlock = syntheticPrefix + rawBlock;
        }
      }
    }

    // 零副作用快筛：无邮箱、无 ≥7 位数字、无社媒/IM/WhatsApp 关键词的普通正文块直接跳过，避免触发昂贵的上下文回溯
    if (!blockMayContainStage2Contact(rawBlock)) continue;

    const inDocFooterOrCompAddr = isInsideDocumentFooterOrCompanyAddress(el);
    const inStaffTable = isInsideStaffTable(el);
    const blockHeadingCtx = inStaffTable ? '' : findCorporateDepartmentHeadingContext(el);
    const blockVisitKey = `${inDocFooterOrCompAddr ? 'F' : isImpressumPage ? 'I' : blockHeadingCtx ? 'H' : 'G'}|${rawBlock}`;
    if (visitedStage2Text.has(blockVisitKey)) continue;
    visitedStage2Text.add(blockVisitKey);

    const cleanedBlock = stripFaxSegments(stripNonPhoneNumericNoise(rawBlock));
    if (!cleanedBlock) continue;

    const cleanedLines = cleanedBlock
      .split(/\r?\n/u)
      .map((l) => l.trim())
      .filter(Boolean);
    const elInDocFooter = isInsideDocumentFooter(el);
    // A flattened line can also be the caption of a rejected link or a
    // person's inline card. Only accept text that survives the same owner
    // checks without reusing link captions. Do not change phone/IM parsing.
    const hasProfileLabel = (line: string, value: string, platform: string): boolean => {
      const prefix = line.slice(0, line.indexOf(value)).trim();
      if (!prefix || COMPANY_SOCIAL_BAR_LABEL_RE.test(prefix)) return true;
      const label = prefix.replace(/[:：]\s*$/u, '').trim().toLowerCase();
      return label === platform || (platform === 'x' && label === 'twitter');
    };
    let siteTextLines: Set<string> | undefined;
    const isSiteProfileText = (line: string, corporateLabel = false): boolean => {
      if (foreignCaption(line) || !isSiteProfile(el, corporateLabel) || el.closest('a, button')) return false;
      siteTextLines ??= new Set(stripFaxSegments(stripNonPhoneNumericNoise(readElementLines(el, {
        directInlineOnly: hasNestedBlock,
        maxOutputChars: 1500,
        skipElement: child => child.localName === 'a' || child.localName === 'button' ||
          isInsidePersonZone(child) || !isSiteProfile(child, true),
      }).join('\n'))).split(/\r?\n/u).map(text => text.trim()));
      // Phone labels may be prefixed from a sibling. Check the actual text
      // in this element without treating that synthetic prefix as evidence.
      return siteTextLines.has(line) || (syntheticPrefix !== '' && line.startsWith(syntheticPrefix) &&
        siteTextLines.has(line.slice(syntheticPrefix.length)));
    };
    let cachedNeighborHasPerson: boolean | undefined;
    const getNeighborHasPerson = (): boolean => {
      if (cachedNeighborHasPerson === undefined) {
        cachedNeighborHasPerson = elementHasNeighborPersonContext(el);
      }
      return cachedNeighborHasPerson;
    };

    // 逐行处理：公司显式 WhatsApp 文本、文本 IM 句柄与裸官方 URL、以及受三分法约束的公司文本电话
    for (let li = 0; li < cleanedLines.length; li += 1) {
      const lineText = cleanedLines[li]!;
      if (foreignCaption(lineText)) continue;
      let cachedLineNearPerson: boolean | undefined;
      const getLineNearPerson = (): boolean => {
        if (cachedLineNearPerson === undefined) {
          if (elInDocFooter) {
            cachedLineNearPerson = isFooterLineOrBlockInPersonContext(el, cleanedLines, li, cleanedBlock);
          } else if (inStaffTable || getNeighborHasPerson()) {
            cachedLineNearPerson = true;
          } else {
            let near = lineHasPersonCtx(lineText);
            for (let d = 1; !near && d <= 2; d += 1) {
              if (li - d >= 0 && lineHasPersonCtx(cleanedLines[li - d]!)) near = true;
              if (!near && li + d < cleanedLines.length && lineHasPersonCtx(cleanedLines[li + d]!)) near = true;
            }
            cachedLineNearPerson = near;
          }
        }
        return cachedLineNearPerson;
      };

      const waHits = extractExplicitWhatsAppFromText(lineText, countryHint);
      for (const waHit of waHits) {
        const lineNearPerson = getLineNearPerson();
        const waLabelMeta = extractCleanLabelFromSnippet(lineText || blockHeadingCtx, {
          hasIcon: elementHasChannelIcon(el),
        });
        if (lineNearPerson && !isDedicatedSocialOrChatWidget(el)) {
          personalOrAmbiguousWhatsapps.add(waHit.value.toLowerCase());
          if (waHit.value.startsWith('+')) personalOrDroppedPhoneE164s.add(waHit.value);
          const waCred = computeCredibilityForScope({
            scope: 'UNVERIFIED',
            pageLocation: 'body_text',
            attributionMethod: 'whitelist_fallback_quarantine',
            labelStatus: waLabelMeta.labelStatus,
          });
          pushPublishedNumber({
            channel: 'whatsapp',
            value: waHit.value,
            attributionScope: 'UNVERIFIED',
            unassignedReason: 'whitelist_fallback',
            labelStatus: waLabelMeta.labelStatus,
            ...(waLabelMeta.rawLabel ? { rawLabel: waLabelMeta.rawLabel } : {}),
            pageLocation: 'body_text',
            attributionMethod: 'whitelist_fallback_quarantine',
            credibilityTier: waCred.credibilityTier,
            confidence: waCred.confidence,
            sourceUrl: input.pageUrl,
            messagingSourceContext: 'generic_page_text',
          });
          continue;
        }
        companyWhatsappValues.add(waHit.value.toLowerCase());
        if (waHit.value.startsWith('+') && (elInDocFooter || COMPANY_WHATSAPP_LABEL_RE.test(lineText))) {
          companyOwnedExplicitWaE164s.add(waHit.value);
        }
        const waMsgCtx = resolveMessagingSourceContext(el, lineText, blockHeadingCtx);
        pushCompanyChannel({
          channel: 'whatsapp',
          value: waHit.value,
          subjectVerified: isSubjectVerifiedByOrigin('whatsapp', input.sourceOrigin),
          messagingSourceContext: waMsgCtx,
          labelStatus: waLabelMeta.labelStatus,
          ...(waLabelMeta.rawLabel ? { rawLabel: waLabelMeta.rawLabel } : {}),
          pageLocation: mapMessagingSourceContextToPageLocation(waMsgCtx, input.pageKind),
          sourceUrl: input.pageUrl,
        }, isSiteProfileText(lineText, isVerifiedCorporateMessagingContext(waMsgCtx)) ? 'site' : undefined);
        if (waHit.dualPhone && waHit.phone && !lineNearPerson) {
          const phoneCtx = resolvePositiveCompanyPhoneContext(el, lineText, blockHeadingCtx);
          if (phoneCtx) {
            companySwitchboardKeys.add(`${waHit.phone.e164}|${waHit.phone.phoneExt ?? ''}`);
            if (!waHit.phone.phoneExt) companySwitchboardE164s.add(waHit.phone.e164);
          }
          routePhoneCandidateByEvidence({
            parsed: waHit.phone,
            phoneCtx,
            labelText: lineText || blockHeadingCtx,
            hasIcon: elementHasChannelIcon(el),
            explicitMobileLabel: EXPLICIT_MOBILE_LABEL_RE.test(lineText),
            sourcePath: 'shared_extractor_stage2_dual_wa',
          });
        }
      }

      // 公司文本 IM 句柄（WeChat / Telegram / LINE / Zalo / Viber / KakaoTalk）与未加超链接的裸官方 URL
      const imHandlesFound = extractTextImHandles(lineText, { countryHint });
      // 跨行标签型 Zalo（如 `Phone/Zalo:` 换行后接纯号码 `0900.111.222`）
      if (
        imHandlesFound.length === 0 &&
        li + 1 < cleanedLines.length &&
        /(?:^|[\s/|·•])(?:phone\s*\/\s*)?zalo(?:\s*(?:oa|hotline))?\s*[:：]\s*$/iu.test(lineText)
      ) {
        const nextZaloCanon = canonicalizeZaloNumericSegment(cleanedLines[li + 1]!);
        if (nextZaloCanon && nextZaloCanon.length <= 15) {
          imHandlesFound.push({ channel: 'zalo', value: `https://zalo.me/${nextZaloCanon}` });
        }
      }
      if (imHandlesFound.length > 0 && !getLineNearPerson()) {
        const blockHasCompanySocialLabel = cleanedLines.some((cl) =>
          /\b(?:fanpage|facebook|youtube|tiktok|instagram|linkedin|hotline|h[ỗo]\s*tr[ợo]|khi[ếe]u\s*n[ạa]i)\b/iu.test(
            cl,
          ),
        );
        for (const im of imHandlesFound) {
          if (personalHandlesToBlockFromCompany.has(im.value.toLowerCase())) continue;
          const isOfficialIm = isUnambiguousOfficialAccount({
            channel: im.channel,
            value: im.value,
            ambiguousSubject: false,
          });
          const resolvedMsgCtx =
            isOfficialIm || blockHasCompanySocialLabel
              ? 'corporate_channel_label'
              : resolveMessagingSourceContext(el, lineText, blockHeadingCtx);
          pushCompanyChannel({
            channel: im.channel,
            value: im.value,
            subjectVerified: isSubjectVerifiedByOrigin(im.channel, input.sourceOrigin),
            messagingSourceContext: resolvedMsgCtx,
            sourceUrl: input.pageUrl,
          }, isSiteProfileText(lineText, isVerifiedCorporateMessagingContext(resolvedMsgCtx)) ? 'site' : undefined);
        }
      }
      // 文档级页脚内显式 `Twitter: @handle` / `X: @handle`（绝不触碰正文作者简介）
      if (elInDocFooter && !getLineNearPerson()) {
        const footerXMatch = /(?<![\p{L}\p{N}_])(?:twitter|x)\s*[:：]\s*@([A-Za-z0-9_]{2,30})\b/iu.exec(
          lineText,
        );
        if (footerXMatch?.[1]) {
          const xVal = `https://x.com/${footerXMatch[1].toLowerCase()}`;
          if (!personalHandlesToBlockFromCompany.has(xVal)) {
            pushCompanyChannel({
              channel: 'x',
              value: xVal,
              subjectVerified: isSubjectVerifiedByOrigin('x', input.sourceOrigin),
              sourceUrl: input.pageUrl,
            }, hasProfileLabel(lineText, footerXMatch[0], 'x') && isSiteProfileText(lineText) ? 'site' : undefined);
          }
        }
      }
      PLAIN_TEXT_SOCIAL_IM_URL_RE.lastIndex = 0;
      let urlMatch: RegExpExecArray | null;
      let checkedNearForUrls = false;
      let nearForUrls = false;
      while ((urlMatch = PLAIN_TEXT_SOCIAL_IM_URL_RE.exec(lineText)) !== null) {
        if (!checkedNearForUrls) {
          nearForUrls = getLineNearPerson();
          checkedNearForUrls = true;
        }
        if (nearForUrls) break;
        const rawUrl = urlMatch[0].replace(/[),.;:\]]+$/u, '');
        const candidateUrl = /^https?:\/\//iu.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
        const social = classifyCompanyChannelUrl(candidateUrl, { countryHint });
        if (!social) continue;
        if (personalHandlesToBlockFromCompany.has(social.value.toLowerCase())) continue;
        const isMessaging =
          social.channel === 'whatsapp' ||
          social.channel === 'wechat' ||
          social.channel === 'telegram' ||
          social.channel === 'line' ||
          social.channel === 'zalo' ||
          social.channel === 'viber' ||
          social.channel === 'kakao';
        const isOfficialSocial = isUnambiguousOfficialAccount(social);
        if (social.channel === 'whatsapp') {
          companyWhatsappValues.add(social.value.toLowerCase());
          if (
            social.value.startsWith('+') &&
            (elInDocFooter || hasExplicitCorporateMessagingLabel(`${lineText} ${blockHeadingCtx}`))
          ) {
            companyOwnedExplicitWaE164s.add(social.value);
          }
        }
        pushCompanyChannel({
          channel: social.channel,
          value: social.value,
          subjectVerified: isSubjectVerifiedByOrigin(social.channel, input.sourceOrigin),
          ...(isMessaging
            ? {
                messagingSourceContext: isOfficialSocial
                  ? 'corporate_channel_label'
                  : resolveMessagingSourceContext(el, lineText, blockHeadingCtx),
              }
            : {}),
          sourceUrl: input.pageUrl,
        }, hasProfileLabel(lineText, rawUrl, social.channel) && isSiteProfileText(lineText) ? 'site' : undefined);
      }

      if (hasAtLeastNDigits(lineText, 7)) {
        TEXT_PHONE_CANDIDATE_RE.lastIndex = 0;
        const phoneMatches: RegExpExecArray[] = [];
        let pmTmp: RegExpExecArray | null;
        while ((pmTmp = TEXT_PHONE_CANDIDATE_RE.exec(lineText)) !== null) {
          phoneMatches.push(pmTmp);
        }
        if (phoneMatches.length > 0) {
          const lineNearPerson = getLineNearPerson();
          // 处于人员上下文的文本行：把其中非传真号码记入 personalOrDroppedPhoneE164s，供阶段 3B 阻断其派生 IM 进公司渠道，并作为未核实候选暂存（若挂人则扣减）
          if (inStaffTable || lineNearPerson) {
            for (const pm of phoneMatches) {
              const rawCand = pm[0].trim();
              if (isAddressHouseAndPostalSpan(lineText, pm.index, pm.index + pm[0].length, rawCand)) {
                continue;
              }
              const before = (lineText.slice(Math.max(0, pm.index - 40), pm.index).split(/[|;•·]/u).pop() ?? '');
              const after = (lineText.slice(pm.index + rawCand.length, Math.min(lineText.length, pm.index + rawCand.length + 24)).split(/[|;•·]/u)[0] ?? '');
              if (hasFaxPhoneLabel(before) || hasFaxPhoneLabel(after)) continue;
              const parsedP = parsePhoneWithMetadata(rawCand, { countryHint, labelContext: `${before} ${after}`.trim() });
              if (parsedP) {
                personalOrDroppedPhoneE164s.add(parsedP.e164);
                routePhoneCandidateByEvidence({
                  parsed: parsedP,
                  phoneCtx: null,
                  labelText: `${before} ${after}`.trim(),
                  explicitMobileLabel: EXPLICIT_MOBILE_LABEL_RE.test(before) || EXPLICIT_MOBILE_LABEL_RE.test(after),
                  nearPersonOrAmbiguous: true,
                  pageLocationOverride: inStaffTable ? 'contact_table' : 'body_text',
                  sourcePath: 'shared_extractor_stage2_text_near_person',
                });
              }
            }
          } else {
            // 公司与正文文本电话（建议 7 证据分流 + 共用号 E.164 记录 + 跨行分机拼接）
            const nextLineExtMatch =
              li + 1 < cleanedLines.length ? STANDALONE_EXT_VALUE_RE.exec(cleanedLines[li + 1]!) : null;
            const nextLineExt = nextLineExtMatch?.[1]
              ? normalizeContactPhoneExt(nextLineExtMatch[1])
              : undefined;
            for (const m of phoneMatches) {
              const rawCand = m[0].trim();
              if (isAddressHouseAndPostalSpan(lineText, m.index, m.index + m[0].length, rawCand)) {
                continue;
              }
              const rawBefore = lineText.slice(Math.max(0, m.index - 40), m.index);
              const rawAfter = lineText.slice(
                m.index + rawCand.length,
                Math.min(lineText.length, m.index + rawCand.length + 24),
              );
              const before = rawBefore.split(/[|;•·]/u).pop() ?? '';
              const after = rawAfter.split(/[|;•·]/u)[0] ?? '';
              if (hasFaxPhoneLabel(before) || hasFaxPhoneLabel(after)) continue;
              // 若标签只有 WhatsApp（无 Tel/Phone/Switchboard），已由上面 WhatsApp 规则处理，不重复写 phone
              if (
                (/(?:whats\s*app)/iu.test(`${before} ${after}`) ||
                  /(?:^|\s)wa\s*[:：]/iu.test(before)) &&
                !/(?:tel\.?|phone|telefon|t[ée]l\.?|switchboard|main|zentrale|conmutador)/iu.test(before)
              ) {
                continue;
              }

              const parsedBase = parsePhoneWithMetadata(rawCand, {
                countryHint,
                labelContext: `${before} ${after} ${blockHeadingCtx}`.trim(),
              });
              if (!parsedBase) continue;
              const parsed =
                !parsedBase.phoneExt && nextLineExt && !/^0+$/u.test(nextLineExt)
                  ? { ...parsedBase, phoneExt: nextLineExt }
                  : parsedBase;

              // 单行混排分段检查（如 `Main Office: +84 ... | 0987.029.502 (Ms. Châu)` 或长句末 `an Herrn Thomas Weber unter +49...`）
              const segSlice = `${before} ${rawCand} ${after}`.trim();
              const rawBefore120 = lineText.slice(Math.max(0, m.index - 120), m.index);
              if (
                (!hasExplicitCorporateOrDepartmentPhoneLabel(before) && hasBroadPersonNameInText(segSlice)) ||
                hasExplicitHonorificNamedPersonNearEnd(rawBefore120)
              ) {
                personalOrDroppedPhoneE164s.add(parsed.e164);
                routePhoneCandidateByEvidence({
                  parsed,
                  phoneCtx: null,
                  labelText: `${before} ${after}`.trim(),
                  explicitMobileLabel: EXPLICIT_MOBILE_LABEL_RE.test(before) || EXPLICIT_MOBILE_LABEL_RE.test(after),
                  nearPersonOrAmbiguous: true,
                  pageLocationOverride: 'body_text',
                  sourcePath: 'shared_extractor_stage2_text_mixed_person',
                });
                continue;
              }

              const phoneCtx = resolvePositiveCompanyPhoneContext(
                el,
                `${before} ${after}`,
                blockHeadingCtx,
              );
              if (phoneCtx) {
                // 公司上下文出现即先记入 companySwitchboardE164s（含公司级手机），再按建议 7 分流明文总机或加密热线
                companySwitchboardKeys.add(`${parsed.e164}|${parsed.phoneExt ?? ''}`);
                if (!parsed.phoneExt) {
                  companySwitchboardE164s.add(parsed.e164);
                  if (phoneCtx === 'corporate_switchboard_label') {
                    explicitCorporateLabeledSwitchboardE164s.add(parsed.e164);
                  }
                }
              }

              routePhoneCandidateByEvidence({
                parsed,
                phoneCtx,
                labelText: `${before} ${after}`.trim() || blockHeadingCtx,
                explicitMobileLabel:
                  EXPLICIT_MOBILE_LABEL_RE.test(before) || EXPLICIT_MOBILE_LABEL_RE.test(after),
                sourcePath: 'shared_extractor_stage2_text',
              });
            }
          }
        }
      }
    }

    // 公司文本角色邮箱
    if (cleanedBlock.includes('@')) {
      STRICT_EMAIL_RE.lastIndex = 0;
      for (const m of cleanedBlock.matchAll(STRICT_EMAIL_RE)) {
        const canonical = normalizeCandidateEmail(m[1]!);
        if (!canonical) continue;
        const roleCheck = isRoleOrFunctionalEmail(canonical);
        if (roleCheck.isRole) {
          pushCompanyChannel({
            channel: 'email',
            value: canonical,
            emailType: roleCheck.emailType,
            subjectVerified: true,
            sourceUrl: input.pageUrl,
          });
        }
      }
    }
  }

  // -------------------------------------------------------------------------
  // 阶段 3：页面级共用号与公司 WhatsApp / 派生 IM 统一收敛（按真实人身份 + 号码 + 分机去重）
  // 同一「主号 + 同一分机」（含均无分机）出现在 ≥2 位不同真实自然人身份上、或命中公司总机集合 →
  // 从所有人名下剥离并归入公司渠道；同一人在多模板/多区块重复渲染只计 1 位真实人；不同分机各自保留挂人。
  // -------------------------------------------------------------------------
  interface Stage3OwnerCluster {
    readonly id: string;
    readonly nameKeys: Set<string>;
    readonly emails: Set<string>;
    readonly socials: Set<string>;
  }
  const stage3OwnerClusters: Stage3OwnerCluster[] = [];
  const registerStage3Owner = (opts: {
    readonly nameKey?: string;
    readonly emails?: readonly string[];
    readonly socials?: readonly string[];
  }): string | null => {
    const nk = opts.nameKey?.trim() || '';
    const ems = (opts.emails ?? []).map((e) => e.trim().toLowerCase()).filter(Boolean);
    const scs = (opts.socials ?? []).map((s) => s.trim().toLowerCase()).filter(Boolean);
    if (!nk && ems.length === 0 && scs.length === 0) return null;

    let matched: Stage3OwnerCluster | undefined;
    if (ems.length > 0) {
      matched = stage3OwnerClusters.find((c) => ems.some((e) => c.emails.has(e)));
    }
    if (!matched && scs.length > 0) {
      matched = stage3OwnerClusters.find((c) => scs.some((s) => c.socials.has(s)));
    }
    if (!matched && nk) {
      matched = stage3OwnerClusters.find((c) => {
        if (!c.nameKeys.has(nk)) return false;
        if (ems.length > 0 && c.emails.size > 0 && !ems.some((e) => c.emails.has(e))) return false;
        if (scs.length > 0 && c.socials.size > 0 && !scs.some((s) => c.socials.has(s))) return false;
        return true;
      });
    }
    if (matched) {
      if (nk) matched.nameKeys.add(nk);
      for (const e of ems) matched.emails.add(e);
      for (const s of scs) matched.socials.add(s);
      return matched.id;
    }
    const cluster: Stage3OwnerCluster = {
      id: nk ? `${nk}#${stage3OwnerClusters.length}` : `id#${stage3OwnerClusters.length}`,
      nameKeys: new Set(nk ? [nk] : []),
      emails: new Set(ems),
      socials: new Set(scs),
    };
    stage3OwnerClusters.push(cluster);
    return cluster.id;
  };

  const phoneOwnersByKey = new Map<string, Set<string>>();
  const phoneCardSamples = new Map<string, StructuredPersonPhone>();
  const whatsappOwnersByKey = new Map<string, Set<string>>();
  const whatsappRawByKey = new Map<string, string>();
  const derivedImOwnersByKey = new Map<string, Set<string>>();
  const derivedImSampleByKey = new Map<
    string,
    { readonly channel: 'zalo' | 'viber'; readonly value: string; readonly e164: string | null }
  >();

  const addPhoneOwner = (k: string, ownerId: string, sample: StructuredPersonPhone) => {
    let owners = phoneOwnersByKey.get(k);
    if (!owners) {
      owners = new Set<string>();
      phoneOwnersByKey.set(k, owners);
    }
    owners.add(ownerId);
    if (!phoneCardSamples.has(k)) phoneCardSamples.set(k, sample);
  };
  const addWhatsappOwner = (wk: string, ownerId: string, rawVal: string) => {
    let owners = whatsappOwnersByKey.get(wk);
    if (!owners) {
      owners = new Set<string>();
      whatsappOwnersByKey.set(wk, owners);
    }
    owners.add(ownerId);
    if (!whatsappRawByKey.has(wk)) whatsappRawByKey.set(wk, rawVal);
  };
  const canonicalDerivedImStage3Key = (
    channel: 'zalo' | 'viber',
    rawVal: string,
  ): { readonly key: string; readonly e164: string | null } => {
    const e164 = extractCanonicalE164FromNumberChannel(channel, rawVal, countryHint);
    return {
      key: e164 ? `${channel}|${e164}` : `${channel}|${rawVal.trim().toLowerCase()}`,
      e164,
    };
  };
  const addDerivedImOwner = (channel: 'zalo' | 'viber', rawVal: string, ownerId: string) => {
    if (!isPhoneNumberBearingChannelValue(channel, rawVal)) return;
    const { key, e164 } = canonicalDerivedImStage3Key(channel, rawVal);
    let owners = derivedImOwnersByKey.get(key);
    if (!owners) {
      owners = new Set<string>();
      derivedImOwnersByKey.set(key, owners);
    }
    owners.add(ownerId);
    if (!derivedImSampleByKey.has(key)) {
      derivedImSampleByKey.set(key, { channel, value: rawVal, e164 });
    }
  };

  for (const p of people) {
    const ownerNameKey = canonicalPersonOwnerKey(p.fullName) || nameDedupeKey(p.fullName);
    const ownerEmails =
      p.email && !isRoleOrFunctionalEmail(p.email).isRole ? [p.email] : [];
    const ownerSocials = [
      ...(p.linkedin ? [`linkedin:${p.linkedin}`] : []),
      ...(p.xing ? [`xing:${p.xing}`] : []),
    ];
    const ownerId =
      registerStage3Owner({
        nameKey: ownerNameKey ? `person:${ownerNameKey}` : undefined,
        emails: ownerEmails,
        socials: ownerSocials,
      }) ?? `person:${ownerNameKey || p.fullName.toLowerCase()}`;

    const allP: StructuredPersonPhone[] = [
      ...(p.phone
        ? [
            {
              value: p.phone,
              phoneType: p.phoneType ?? 'unknown',
              ...(p.phoneExt ? { phoneExt: p.phoneExt } : {}),
              isDirectOrMobile: p.phoneType === 'mobile' || Boolean(p.phoneExt),
            },
          ]
        : []),
      ...(p.additionalPhones ?? []),
    ];
    for (const ph of allP) {
      const k = `${ph.value}|${ph.phoneExt ?? ''}`;
      addPhoneOwner(k, ownerId, ph);
    }
    if (p.whatsapp) {
      const wk = p.whatsapp.toLowerCase();
      addWhatsappOwner(wk, ownerId, p.whatsapp);
    }
    for (const pt of p.additionalPoints ?? []) {
      if (pt.type === 'zalo' || pt.type === 'viber') {
        addDerivedImOwner(pt.type, pt.value, ownerId);
      }
    }
  }

  // 补齐已消费但未挂电话（例如缺少职务门槛）的人员卡内观测到的电话，避免「表内 1 人带 Dr. + 1 人无职务共用主号+同分机」漏计！
  for (const [pKey, bucket] of observedCardPhonesByPersonKey.entries()) {
    const canonKey = canonicalPersonOwnerKey(pKey) || pKey;
    const ownerId =
      registerStage3Owner({ nameKey: canonKey ? `person:${canonKey}` : undefined }) ??
      `person:${canonKey}`;
    for (const [k, ph] of bucket.entries()) {
      addPhoneOwner(k, ownerId, ph);
    }
  }

  // 把未通过强证据但互不嵌套的独立人员卡/人员表格行纳入共用号计数（按真实人身份或去重后的独立无名员工卡计数，
  // 绝不把同一模板重复渲染、单主体键值表字段行、部门/热线盒误计为多位不同员工）。
  const unverifiedList = [...unverifiedPersonContainers];
  const ancestorsOfUnverified = new Set<Element>();
  for (const u of unverifiedList) {
    for (let anc = u.parentElement; anc; anc = anc.parentElement) {
      ancestorsOfUnverified.add(anc);
    }
  }
  const disjointUnverifiedContainers = unverifiedList.filter(
    (el) => !isInsideConsumedZone(el) && !hasConsumedDescendant(el) && !ancestorsOfUnverified.has(el),
  );

  const UNVERIFIED_CLIMB_STOP_TAGS = new Set([
    'html',
    'body',
    'main',
    'header',
    'footer',
    'nav',
    'aside',
    'table',
    'thead',
    'tbody',
    'tfoot',
    'ul',
    'ol',
    'dl',
    'form',
  ]);
  const elementHasPhoneOrDirectChannel = (el: Element): boolean => {
    const t = getNormTextBounded(el, MAX_PERSON_CARD_TEXT_LEN);
    return t !== null && cardHasDirectContactChannel(el, t);
  };
  const isMultiCardSiblingWrapper = (parent: Element, child: Element): boolean => {
    const childTag = child.localName;
    const childCls = (child.getAttribute('class') ?? '').trim().replace(/\s+/gu, ' ');
    let siblingsWithContact = 0;
    let sameShapeSiblingsWithContact = 0;
    let siblingsWithTelOrPhone = 0;
    for (let c = parent.firstElementChild; c; c = c.nextElementSibling) {
      if (SKIP_DOM_TAGS.has(c.localName)) continue;
      if (!elementHasPhoneOrDirectChannel(c)) continue;
      siblingsWithContact += 1;
      const cCls = (c.getAttribute('class') ?? '').trim().replace(/\s+/gu, ' ');
      if (c.localName === childTag && cCls === childCls && childCls.length > 0) {
        sameShapeSiblingsWithContact += 1;
      }
      if (extractPhonesInRoots([c], countryHint, new Set<Element>()).phones.length > 0) {
        siblingsWithTelOrPhone += 1;
      }
      if (sameShapeSiblingsWithContact >= 2 || siblingsWithTelOrPhone >= 2) {
        return true;
      }
    }
    return siblingsWithContact >= 3;
  };

  const resolveUnverifiedContainerOwner = (
    uEl: Element,
    uAnalysis: CardSlotAnalysis,
    distinctUnextendedPhoneCount: number,
  ): { readonly ownerId: string | null; readonly scopeEl: Element } => {
    const collectCardSocials = (rootEl: Element): string[] => {
      const socials: string[] = [];
      for (const a of collectDescendantsFast(rootEl, isAnchorWithHref)) {
        const resolved = resolveHrefSafe(a.getAttribute('href'), input.pageUrl);
        if (!resolved) continue;
        const ps = classifyPersonalSocialOrImUrl(resolved, {
          allowOwnSiteEntertainment: input.sourceOrigin === 'own_website',
          countryHint,
        });
        if (ps && (ps.type === 'linkedin' || ps.type === 'xing')) {
          socials.push(`${ps.type}:${ps.value}`);
        }
      }
      return socials;
    };

    const resolveOwnerFromNamedAnalysis = (
      rootEl: Element,
      analysis: CardSlotAnalysis,
      socials: readonly string[],
    ): string | null | undefined => {
      const cardEmails = analysis.personalEmails;
      // 1) 唯一严格自然人名
      if (analysis.names.length === 1) {
        const nk = canonicalPersonOwnerKey(analysis.names[0]!) || nameDedupeKey(analysis.names[0]!);
        return registerStage3Owner({
          nameKey: nk ? `person:${nk}` : undefined,
          emails: cardEmails,
          socials,
        });
      }
      // 2) 唯一宽口径自然人名槽位（含越南/泰/CJK/敬称+姓/单名等）
      if (analysis.names.length === 0 && analysis.competingSlots.length === 1) {
        const slot = analysis.competingSlots[0]!;
        const sepIdx = slot.indexOf(':');
        const prefix = sepIdx > 0 ? slot.slice(0, sepIdx) : '';
        const body = sepIdx > 0 ? slot.slice(sepIdx + 1) : slot;
        let slotNameKey: string;
        if (prefix === 'hon') {
          const rawTxt = getNormTextBounded(rootEl, MAX_PERSON_CARD_TEXT_LEN) ?? '';
          const honMatch = HONORIFIC_SURNAME_RE.exec(rawTxt)?.[0] ?? '';
          const honNorm = honMatch
            .normalize('NFKD')
            .replace(/[\u0300-\u036f]/gu, '')
            .toLowerCase()
            .replace(/[^\p{L}\p{N}]+/gu, ' ')
            .trim();
          slotNameKey = honNorm ? `slot:hon:${honNorm}` : `slot:${slot}`;
        } else if (prefix === 'first' || prefix === 'given') {
          slotNameKey = `slot:${slot}`;
        } else {
          slotNameKey = `person:${canonicalPersonOwnerKey(body) || body}`;
        }
        return registerStage3Owner({
          nameKey: slotNameKey,
          emails: cardEmails,
          socials,
        });
      }
      // 3) 容器自身混含 >=2 个人名槽位：无法确证该容器内所有号码均归单人或全员共用，不作单人重复计数
      if (analysis.names.length >= 2 || analysis.competingSlots.length >= 2) {
        return null;
      }
      // 4) 无可解析姓名但具备独占个人邮箱或 LinkedIn/XING：按个人邮箱/社媒归并到真实人身份
      if (cardEmails.length > 0 || socials.length > 0) {
        return registerStage3Owner({
          emails: cardEmails,
          socials,
        });
      }
      return undefined;
    };

    const directRes = resolveOwnerFromNamedAnalysis(uEl, uAnalysis, collectCardSocials(uEl));
    if (directRes !== undefined) return { ownerId: directRes, scopeEl: uEl };

    // 若当前仅命中卡片内部的纯联系方式子块（如 <p class="staff__phone"> / <div class="staff__contact">），
    // 沿单卡父边界向上最多追溯 4 层定位真实所属人员卡，停在多卡列表/地标/多人容器之前。
    let scopeEl: Element = uEl;
    let scopeDistinctUnextendedPhones = distinctUnextendedPhoneCount;
    if (uEl.localName !== 'tr') {
      let cur: Element = uEl;
      for (let depth = 0; depth < 4; depth += 1) {
        const parent = cur.parentElement;
        if (!parent || UNVERIFIED_CLIMB_STOP_TAGS.has(parent.localName)) break;
        if (isDocumentLevelFooterElement(parent) || isCompanyAddressElement(parent)) break;
        if (containerContainsCompanyGeneralZone(parent)) break;
        const parentText = getNormTextBounded(parent, MAX_PERSON_CARD_TEXT_LEN);
        if (parentText === null || LEGAL_IMPRESSUM_BLOCK_RE.test(parentText)) break;
        if (isMultiCardSiblingWrapper(parent, cur)) break;

        const parentAnalysis = analyzeCardSlotsAcrossRoots([parent], companyNorm, input.companyDomain);
        if (parentAnalysis.names.length >= 2 || parentAnalysis.competingSlotCount >= 2) {
          break;
        }
        const ancOwner = resolveOwnerFromNamedAnalysis(
          parent,
          parentAnalysis,
          collectCardSocials(parent),
        );
        if (ancOwner !== undefined) {
          return { ownerId: ancOwner, scopeEl: parent };
        }
        scopeEl = parent;
        const parentPhones = extractPhonesInRoots([parent], countryHint, new Set<Element>()).phones;
        const parentUnext = new Set<string>();
        for (const pItem of parentPhones) {
          if (!pItem.isSwitchboard && !pItem.parsed.phoneExt) {
            parentUnext.add(pItem.parsed.e164);
          }
        }
        scopeDistinctUnextendedPhones = parentUnext.size;
        cur = parent;
      }
    }

    // 5) 完全无姓名且无个人邮箱/社媒的容器：
    //    a) 键值表字段行（如 `Tel | ...` / `WhatsApp | ...` / `WeChat | ...`）：在同表同一键值分组内（遇空分隔行停止）
    //       向上/向下寻找该分组唯一归属自然人（同名多行与侧边栏归一为同一人，不同分组共用同号仍计为多人，纯公司键值表返回 null）；
    //    b) 其余容器排除部门/热线/技术支持盒、裸拨号按钮及无名多号块，保留独立无名员工卡并按去号码正文签名去重。
    if (scopeEl.localName === 'tr') {
      let firstCell: Element | null = null;
      for (let c = scopeEl.firstElementChild; c; c = c.nextElementSibling) {
        if (c.localName === 'td' || c.localName === 'th') {
          firstCell = c;
          break;
        }
      }
      const firstCellTxt = firstCell ? (getNormTextBounded(firstCell, 64) ?? '') : '';
      const tbl = domIndex.nodes.get(scopeEl)?.nearestTable ?? closestByTag(scopeEl, 'table');
      const isKvRow = Boolean(
        (firstCellTxt && isKeyValueFieldLabelCellText(firstCellTxt)) ||
          (tbl && isKeyValueContactTable(tbl)),
      );
      if (isKvRow) {
        const blockRows: Element[] = [scopeEl];
        for (let prev = scopeEl.previousElementSibling, steps = 0; prev && steps < 10; prev = prev.previousElementSibling, steps += 1) {
          if (prev.localName !== 'tr') continue;
          const prevTxt = (getNormTextBounded(prev, 240) ?? '').trim();
          if (prevTxt.length < 2) break;
          blockRows.unshift(prev);
        }
        for (let next = scopeEl.nextElementSibling, steps = 0; next && steps < 10; next = next.nextElementSibling, steps += 1) {
          if (next.localName !== 'tr') continue;
          const nextTxt = (getNormTextBounded(next, 240) ?? '').trim();
          if (nextTxt.length < 2) break;
          blockRows.push(next);
        }
        const blockAnalysis = analyzeCardSlotsAcrossRoots(blockRows, companyNorm, input.companyDomain);
        const blockSocials: string[] = [];
        for (const r of blockRows) {
          blockSocials.push(...collectCardSocials(r));
        }
        const blockOwner = resolveOwnerFromNamedAnalysis(scopeEl, blockAnalysis, blockSocials);
        if (blockOwner !== undefined) {
          return { ownerId: blockOwner, scopeEl };
        }
        for (const r of blockRows) {
          for (const line of readElementLines(r)) {
            const m = PERSON_SLOT_PREFIX_RE.exec(line.trim());
            if (!m?.[1]) continue;
            const cleanedSlot = m[1].replace(STRIP_PHONE_AND_CHANNEL_TOKENS_RE, ' ').trim();
            const slotKey = canonicalPersonOwnerKey(cleanedSlot);
            if (slotKey.length >= 2) {
              return { ownerId: `unverified_slot:${slotKey.slice(0, 120)}`, scopeEl };
            }
          }
        }
        return { ownerId: null, scopeEl };
      }
    }
    const uCls = scopeEl.getAttribute('class') ?? '';
    const parentCls = scopeEl.parentElement?.getAttribute('class') ?? '';
    if (
      NON_PERSON_DEPT_OR_HOTLINE_CLASS_RE.test(uCls) ||
      NON_PERSON_DEPT_OR_HOTLINE_CLASS_RE.test(parentCls) ||
      PRODUCT_CARD_CLASS_RE.test(uCls)
    ) {
      return { ownerId: null, scopeEl };
    }
    if (isNonPersonHeadingContactSubBlock(scopeEl, companyNorm)) {
      return { ownerId: null, scopeEl };
    }
    if (scopeDistinctUnextendedPhones >= 2) {
      return { ownerId: null, scopeEl };
    }
    const explicitPersonSlots = new Set<string>();
    for (const line of readElementLines(scopeEl)) {
      const m = PERSON_SLOT_PREFIX_RE.exec(line.trim());
      if (!m?.[1]) continue;
      const cleanedSlot = m[1]
        .replace(STRIP_PHONE_AND_CHANNEL_TOKENS_RE, ' ')
        .trim();
      const slotKey = canonicalPersonOwnerKey(cleanedSlot);
      if (slotKey.length >= 2) {
        explicitPersonSlots.add(slotKey);
      }
    }
    if (explicitPersonSlots.size === 1) {
      const [onlySlot] = [...explicitPersonSlots];
      return { ownerId: `unverified_slot:${onlySlot!.slice(0, 120)}`, scopeEl };
    }
    const rawCardText = getNormTextBounded(scopeEl, MAX_PERSON_CARD_TEXT_LEN) ?? '';
    const nonPhoneSig = rawCardText
      .replace(STRIP_PHONE_AND_CHANNEL_TOKENS_RE, ' ')
      .normalize('NFKD')
      .replace(/[\u0300-\u036f]/gu, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
    if (nonPhoneSig.length < 2) {
      return { ownerId: null, scopeEl };
    }
    if (
      (NON_PERSON_ENTITY_HEADING_RE.test(rawCardText) ||
        hasExplicitCorporateOrDepartmentPhoneLabel(rawCardText)) &&
      !hasPersonRoleTitle(nonPhoneSig) &&
      !EXTENDED_PERSON_ROLE_RE.test(nonPhoneSig)
    ) {
      return { ownerId: null, scopeEl };
    }
    return { ownerId: `unverified_card:${nonPhoneSig.slice(0, 120)}`, scopeEl };
  };

  for (const uEl of disjointUnverifiedContainers) {
    budget.tick('stage3_unverified');
    const uAnalysis = analyzeCardSlotsAcrossRoots([uEl], companyNorm, input.companyDomain);
    const { phones: uPhones, whatsapps: uWhatsapps } = extractPhonesInRoots(
      [uEl],
      countryHint,
      new Set<Element>(),
    );
    const distinctUnextendedPhoneSet = new Set<string>();
    for (const item of uPhones) {
      if (!item.isSwitchboard && !item.parsed.phoneExt) {
        distinctUnextendedPhoneSet.add(item.parsed.e164);
      }
    }
    const { ownerId, scopeEl } = resolveUnverifiedContainerOwner(
      uEl,
      uAnalysis,
      distinctUnextendedPhoneSet.size,
    );

    const seenKeysInRow = new Set<string>();
    for (const item of uPhones) {
      if (item.isSwitchboard) continue;
      const k = `${item.parsed.e164}|${item.parsed.phoneExt ?? ''}`;
      if (seenKeysInRow.has(k)) continue;
      seenKeysInRow.add(k);
      if (ownerId) {
        addPhoneOwner(k, ownerId, {
          value: item.parsed.e164,
          phoneType: item.parsed.phoneType,
          ...(item.parsed.phoneExt ? { phoneExt: item.parsed.phoneExt } : {}),
          isDirectOrMobile: item.isDirectOrMobile,
        });
      }
      routePhoneCandidateByEvidence({
        parsed: item.parsed,
        phoneCtx: null,
        nearPersonOrAmbiguous: true,
        pageLocationOverride: 'person_card',
        sourcePath: 'shared_extractor_stage3_unverified',
      });
    }
    const seenWaInRow = new Set<string>();
    for (const waCand of uWhatsapps) {
      if (waCand.isCompanyLabeled) continue;
      const wk = waCand.value.toLowerCase();
      if (seenWaInRow.has(wk)) continue;
      seenWaInRow.add(wk);
      if (ownerId) {
        addWhatsappOwner(wk, ownerId, waCand.value);
      }
      if (waCand.value.startsWith('+')) {
        const cred = computeCredibilityForScope({
          scope: 'UNVERIFIED',
          pageLocation: 'person_card',
          attributionMethod: 'whitelist_fallback_quarantine',
          labelStatus: 'icon_only',
        });
        pushPublishedNumber({
          channel: 'whatsapp',
          value: waCand.value,
          attributionScope: 'UNVERIFIED',
          unassignedReason: 'whitelist_fallback',
          labelStatus: 'icon_only',
          pageLocation: 'person_card',
          attributionMethod: 'whitelist_fallback_quarantine',
          credibilityTier: cred.credibilityTier,
          confidence: cred.confidence,
          sourceUrl: input.pageUrl,
          messagingSourceContext: 'generic_page_text',
        });
      }
    }
    if (ownerId) {
      for (const a of collectDescendantsFast(scopeEl, isAnchorWithHref)) {
        const resolved = resolveHrefSafe(a.getAttribute('href'), input.pageUrl);
        if (!resolved || /^(?:mailto|tel):/iu.test(resolved)) continue;
        const ps = classifyPersonalSocialOrImUrl(resolved, {
          allowOwnSiteEntertainment: input.sourceOrigin === 'own_website',
          countryHint,
        });
        if (ps && (ps.type === 'zalo' || ps.type === 'viber')) {
          addDerivedImOwner(ps.type, ps.value, ownerId);
        }
      }
    }
  }

  // 汇总所有处于模糊/未验证人员容器内的非总机号码，供阶段 3B 派生 IM 归属追踪使用，
  // 同时将其作为 UNVERIFIED（whitelist_fallback）送入加密候选（若归属到具名自然人则由末尾统一扣减），防止姓名不可解析时丢号。
  for (const ambEl of ambiguousPersonContainers) {
    budget.tick('stage3_ambiguous');
    if (isInsideConsumedZone(ambEl)) continue;
    const { phones: ambPhones, whatsapps: ambWas } = extractPhonesInRoots(
      [ambEl],
      countryHint,
      new Set<Element>(),
    );
    for (const item of ambPhones) {
      if (!item.isSwitchboard) {
        personalOrDroppedPhoneE164s.add(item.parsed.e164);
        routePhoneCandidateByEvidence({
          parsed: item.parsed,
          phoneCtx: null,
          nearPersonOrAmbiguous: true,
          pageLocationOverride: 'person_card',
          sourcePath: 'shared_extractor_stage3_ambiguous',
        });
      }
    }
    for (const waCand of ambWas) {
      if (!waCand.isCompanyLabeled && waCand.value.startsWith('+')) {
        personalOrDroppedPhoneE164s.add(waCand.value);
        const cred = computeCredibilityForScope({
          scope: 'UNVERIFIED',
          pageLocation: 'person_card',
          attributionMethod: 'whitelist_fallback_quarantine',
          labelStatus: 'icon_only',
        });
        pushPublishedNumber({
          channel: 'whatsapp',
          value: waCand.value,
          attributionScope: 'UNVERIFIED',
          unassignedReason: 'whitelist_fallback',
          labelStatus: 'icon_only',
          pageLocation: 'person_card',
          attributionMethod: 'whitelist_fallback_quarantine',
          credibilityTier: cred.credibilityTier,
          confidence: cred.confidence,
          sourceUrl: input.pageUrl,
          messagingSourceContext: 'generic_page_text',
        });
      }
    }
  }

  // 单人独立执业者 / 个体户页面识别（如独立顾问个人官网或声明 Entreprise individuelle / Einzelunternehmen 且域名含其姓氏的单人站点）：
  // 仅当全页仅 1 名自然人且号码未带公司总机/门店标签时，不把该个体经营者自己的唯一手机号误当多员工企业总机剥离。
  const isSingleSoloProprietorPage = (() => {
    if (people.length !== 1) return false;
    const sole = people[0]!;
    const soleKey = nameDedupeKey(sole.fullName);
    const matchedPractitionerDetector = Boolean(soleKey && soloPractitionerNameKeys.has(soleKey));
    const domainStem = (input.companyDomain || pageOriginHost || '')
      .toLowerCase()
      .replace(/^www\./u, '')
      .split('.')[0] ?? '';
    const surnameMatchesDomain = domainStem.length >= 4 && nameMatchesHandleToken(sole.fullName, domainStem);
    if (!matchedPractitionerDetector && !surnameMatchesDomain) return false;
    if (matchedPractitionerDetector) return true;
    const pageBodySample = domIndex.bodyEl ? (domIndex.bodyEl.textContent ?? '').slice(0, 12_000) : '';
    return /(?<![\p{L}\p{N}_])(?:entreprise\s+individuelle|auto[- ]?entrepreneur|micro[- ]?entreprise|einzelunternehmen|einzelunternehmer(?:in)?|sole\s+proprietor(?:ship)?|ditta\s+individuale|aut[óo]nomo|jednoosobowa\s+dzia[łl]alno[śs][ćc]|индивидуальный\s+предприниматель)(?![\p{L}\p{N}_])|(?:個人事業主|개인사업자)/iu.test(
      pageBodySample,
    );
  })();

  const sharedPhoneKeysToStrip = new Set<string>();
  const sharedPhoneE164s = new Set<string>();
  const singlePersonHotlineMobileKeys = new Set<string>();
  const singlePersonHotlineMobileE164s = new Set<string>();
  for (const [k, owners] of phoneOwnersByKey.entries()) {
    const count = owners.size;
    const sample = phoneCardSamples.get(k)!;
    const isSharedAcrossCards = count >= 2;
    const isCompanySwitchboard =
      companySwitchboardKeys.has(k) ||
      (!sample.phoneExt && companySwitchboardE164s.has(sample.value));
    // 2026-12-10 负责人决定第 1 条：仅挨着 1 名具名自然人的手机号，即使同时出现在页脚/悬浮按钮/JSON-LD 等公司热线位置，
    // 仍挂在该人名下（加密存储）并标 `alsoCompanyHotline`，绝不剥离或泄漏进明文公司渠道；多人共用（count >= 2）才剥离。
    const isSinglePersonMobileAlsoHotline =
      sample.phoneType === 'mobile' && !sample.phoneExt && !isSharedAcrossCards;
    if (isSinglePersonMobileAlsoHotline) {
      if (isCompanySwitchboard) {
        singlePersonHotlineMobileKeys.add(k);
        singlePersonHotlineMobileE164s.add(sample.value);
      }
      continue;
    }
    const isSoloOwnMobile =
      isSingleSoloProprietorPage &&
      sample.phoneType === 'mobile' &&
      !isSharedAcrossCards &&
      !explicitCorporateLabeledSwitchboardE164s.has(sample.value);
    if ((isSharedAcrossCards || isCompanySwitchboard) && !isSoloOwnMobile) {
      sharedPhoneKeysToStrip.add(k);
      if (!sample.phoneExt) sharedPhoneE164s.add(sample.value);
      routePhoneCandidateByEvidence({
        parsed: {
          e164: sample.value,
          display: sample.value,
          phoneType: sample.phoneType,
          ...(sample.phoneExt ? { phoneExt: sample.phoneExt } : {}),
          isMobile: sample.phoneType === 'mobile',
          isTollFree: sample.phoneType === 'toll_free',
        },
        phoneCtx: 'corporate_switchboard_label',
        isSharedAcrossCards,
        pageLocationOverride: isSharedAcrossCards ? 'person_card' : undefined,
        attributionMethodOverride: isSharedAcrossCards ? 'dom_shared_deduction' : 'dom_explicit_label',
        sourcePath: 'shared_extractor_stage3_shared_phone',
      });
    }
  }

  // 统计所有被单人独占保留（且未跨不同真实人共用）的手机号集合，供 WhatsApp 与阶段 3B 派生 IM 归属联动
  const keptSinglePersonMobileE164s = new Set<string>();
  for (const [k, owners] of phoneOwnersByKey.entries()) {
    const sample = phoneCardSamples.get(k)!;
    if (owners.size === 1 && sample.phoneType === 'mobile' && !sample.phoneExt && !sharedPhoneKeysToStrip.has(k)) {
      keptSinglePersonMobileE164s.add(sample.value);
    }
  }

  const sharedWhatsappsToStrip = new Set<string>();
  const singlePersonHotlineWhatsapps = new Set<string>();
  for (const [wk, owners] of whatsappOwnersByKey.entries()) {
    const count = owners.size;
    const rawWa = whatsappRawByKey.get(wk);
    if (count === 1 && rawWa && keptSinglePersonMobileE164s.has(rawWa)) {
      if (companyWhatsappValues.has(wk) || companySwitchboardE164s.has(rawWa)) {
        singlePersonHotlineWhatsapps.add(wk);
      }
      continue;
    }
    if (count >= 2 || companyWhatsappValues.has(wk) || (rawWa && sharedPhoneE164s.has(rawWa))) {
      sharedWhatsappsToStrip.add(wk);
      personalOrAmbiguousWhatsapps.delete(wk);
      if (rawWa) {
        if (rawWa.startsWith('+')) companyOwnedExplicitWaE164s.add(rawWa);
        pushCompanyChannel({
          channel: 'whatsapp',
          value: rawWa,
          subjectVerified: isSubjectVerifiedByOrigin('whatsapp', input.sourceOrigin),
          messagingSourceContext:
            count >= 2 || (rawWa && sharedPhoneE164s.has(rawWa))
              ? 'shared_across_cards'
              : 'document_footer',
          sourceUrl: input.pageUrl,
        });
      }
    }
  }

  const sharedDerivedImKeysToStrip = new Set<string>();
  for (const [imKey, owners] of derivedImOwnersByKey.entries()) {
    const sample = derivedImSampleByKey.get(imKey);
    if (!sample) continue;
    const isSharedIm =
      owners.size >= 2 || Boolean(sample.e164 && sharedPhoneE164s.has(sample.e164));
    if (isSharedIm) {
      sharedDerivedImKeysToStrip.add(imKey);
      personalOrAmbiguousImValues.delete(sample.value.toLowerCase());
      pushCompanyChannel({
        channel: sample.channel,
        value: sample.value,
        subjectVerified: isSubjectVerifiedByOrigin(sample.channel, input.sourceOrigin),
        messagingSourceContext: 'shared_across_cards',
        sourceUrl: input.pageUrl,
      });
    }
  }

  const reconciledPeople: StructuredPersonCard[] = [];
  for (const p of people) {
    const allP: StructuredPersonPhone[] = [
      ...(p.phone
        ? [
            {
              value: p.phone,
              phoneType: p.phoneType ?? 'unknown',
              ...(p.phoneExt ? { phoneExt: p.phoneExt } : {}),
              isDirectOrMobile: p.phoneType === 'mobile' || Boolean(p.phoneExt),
              ...(p.phoneAlsoCompanyHotline ? { alsoCompanyHotline: true } : {}),
            },
          ]
        : []),
      ...(p.additionalPhones ?? []),
    ];
    const keptPhones = allP
      .filter((ph) => !sharedPhoneKeysToStrip.has(`${ph.value}|${ph.phoneExt ?? ''}`))
      .map((ph) => {
        const k = `${ph.value}|${ph.phoneExt ?? ''}`;
        return singlePersonHotlineMobileKeys.has(k)
          ? { ...ph, alsoCompanyHotline: true }
          : ph;
      });
    const nextPrimary = keptPhones[0];
    const nextAdditional = keptPhones.slice(1);
    const nextWhatsapp =
      p.whatsapp && !sharedWhatsappsToStrip.has(p.whatsapp.toLowerCase()) ? p.whatsapp : undefined;
    const nextWhatsappHotline = Boolean(
      nextWhatsapp &&
        (p.whatsappAlsoCompanyHotline ||
          singlePersonHotlineWhatsapps.has(nextWhatsapp.toLowerCase()) ||
          singlePersonHotlineMobileE164s.has(nextWhatsapp)),
    );
    const keptAdditionalPoints = (p.additionalPoints ?? []).filter((pt) => {
      if (pt.type !== 'zalo' && pt.type !== 'viber') return true;
      if (!isPhoneNumberBearingChannelValue(pt.type, pt.value)) return true;
      const { key, e164 } = canonicalDerivedImStage3Key(pt.type, pt.value);
      return !sharedDerivedImKeysToStrip.has(key) && !(e164 && sharedPhoneE164s.has(e164));
    });

    const hasSignal =
      Boolean(p.title) ||
      Boolean(p.email) ||
      Boolean(nextPrimary) ||
      Boolean(nextWhatsapp) ||
      Boolean(p.linkedin) ||
      Boolean(p.xing) ||
      keptAdditionalPoints.length > 0;
    if (!hasSignal) continue;

    reconciledPeople.push({
      fullName: p.fullName,
      ...(p.title ? { title: p.title } : {}),
      ...(p.email ? { email: p.email } : {}),
      ...(nextPrimary ? { phone: nextPrimary.value, phoneType: nextPrimary.phoneType } : {}),
      ...(nextPrimary?.phoneExt ? { phoneExt: nextPrimary.phoneExt } : {}),
      ...(nextPrimary?.alsoCompanyHotline ? { phoneAlsoCompanyHotline: true } : {}),
      ...(nextAdditional.length > 0 ? { additionalPhones: nextAdditional } : {}),
      ...(nextWhatsapp ? { whatsapp: nextWhatsapp } : {}),
      ...(nextWhatsappHotline ? { whatsappAlsoCompanyHotline: true } : {}),
      ...(p.linkedin ? { linkedin: p.linkedin } : {}),
      ...(p.xing ? { xing: p.xing } : {}),
      ...(keptAdditionalPoints.length > 0 ? { additionalPoints: keptAdditionalPoints } : {}),
      sourcePage: p.sourcePage,
      sourceKind: p.sourceKind,
    });
  }

  // 阶段 3B：
  // 1) 防单人个人直连 WhatsApp/手机号（混编号段如 MX/US 的 `unknown` 号码）同时通过页头 tel: 漏入公司 phone；
  // 2) 派生渠道跟随号码归属：
  //    a) 凡由单人独占保留的手机号（含同时出现在公司热线位置的单人手机），其派生的 `wa.me` / `zalo.me` / Viber 等一律从公司渠道剥离并挂回该唯一自然人（标 alsoCompanyHotline）；
  //    b) 其余已判为个人且未同时出现在公司上下文/多人共用集合的号码，其派生 IM 同样不进公司渠道。
  const confirmedSinglePersonPhones = new Set<string>();
  const uniqueSingleMobileOwnerByE164 = new Map<string, number>();
  for (let pi = 0; pi < reconciledPeople.length; pi += 1) {
    const p = reconciledPeople[pi]!;
    if (p.whatsapp && p.whatsapp.startsWith('+')) {
      confirmedSinglePersonPhones.add(p.whatsapp);
      personalOrDroppedPhoneE164s.add(p.whatsapp);
    }
    if (p.phone) {
      if ((p.phoneType === 'mobile' || p.phoneType === 'unknown') && !p.phoneExt) {
        confirmedSinglePersonPhones.add(p.phone);
      }
      if (p.phoneType === 'mobile' && !p.phoneExt && keptSinglePersonMobileE164s.has(p.phone)) {
        uniqueSingleMobileOwnerByE164.set(p.phone, pi);
      }
      if (!p.phoneExt) personalOrDroppedPhoneE164s.add(p.phone);
    }
    for (const ap of p.additionalPhones ?? []) {
      if (ap.phoneType === 'mobile' && !ap.phoneExt && keptSinglePersonMobileE164s.has(ap.value)) {
        uniqueSingleMobileOwnerByE164.set(ap.value, pi);
      }
      if (!ap.phoneExt) personalOrDroppedPhoneE164s.add(ap.value);
    }
  }
  for (const bucket of observedCardPhonesByPersonKey.values()) {
    for (const ph of bucket.values()) {
      if (!ph.phoneExt) personalOrDroppedPhoneE164s.add(ph.value);
    }
  }
  for (const pw of personalOrAmbiguousWhatsapps) {
    if (pw.startsWith('+')) personalOrDroppedPhoneE164s.add(pw);
  }
  const personalOnlyPhoneE164s = new Set<string>();
  for (const e164 of personalOrDroppedPhoneE164s) {
    if (
      uniqueSingleMobileOwnerByE164.has(e164) ||
      (!companySwitchboardE164s.has(e164) &&
        !sharedPhoneE164s.has(e164) &&
        !companyOwnedExplicitWaE164s.has(e164))
    ) {
      personalOnlyPhoneE164s.add(e164);
    }
  }
  const extractDerivedPhoneE164FromChannel = (ch: StructuredCompanyChannel): string | null => {
    if (ch.channel === 'whatsapp') {
      return ch.value.startsWith('+') ? ch.value : null;
    }
    if (ch.channel === 'zalo') {
      const zm = /^https:\/\/zalo\.me\/(\+?[0-9]{8,15})$/iu.exec(ch.value);
      return zm ? normalizeWhatsappDigits(zm[1]!, countryHint ?? 'VN') : null;
    }
    if (ch.channel === 'viber') {
      if (ch.value.startsWith('+')) return ch.value;
      const vm = /^viber:(\+?[0-9]{7,15})$/iu.exec(ch.value);
      return vm ? normalizeWhatsappDigits(vm[1]!, countryHint) : null;
    }
    if (ch.channel === 'telegram') {
      const tm = /^https:\/\/t\.me\/(\+[0-9]{7,15})$/iu.exec(ch.value);
      return tm ? tm[1]! : null;
    }
    if (ch.channel === 'line') {
      const lm = /^line:(\+?[0-9]{7,15})$/iu.exec(ch.value);
      return lm ? normalizeWhatsappDigits(lm[1]!, countryHint) : null;
    }
    if (ch.channel === 'kakao') {
      const km = /^kakao:(\+?[0-9]{7,15})$/iu.exec(ch.value);
      return km ? normalizeWhatsappDigits(km[1]!, countryHint) : null;
    }
    return null;
  };

  const companyWhitelistedWhatsapps = new Set<string>();
  const moveCompanyChannelToPublished = (
    ch: StructuredCompanyChannel,
    scope: 'COMPANY_HOTLINE' | 'UNVERIFIED',
    reason: NumberUnassignedReason,
    methodOverride?: NumberAttributionMethod,
  ) => {
    if (!isNumberChannelKind(ch.channel)) return;
    const pageLoc =
      ch.pageLocation ??
      (ch.channel === 'phone'
        ? mapPhoneSourceContextToPageLocation(ch.phoneSourceContext, input.pageKind)
        : mapMessagingSourceContextToPageLocation(ch.messagingSourceContext, input.pageKind));
    const labelStatus: NumberLabelStatus =
      ch.labelStatus === 'explicit_label' && ch.rawLabel
        ? 'explicit_label'
        : ch.labelStatus && ch.labelStatus !== 'explicit_label'
          ? ch.labelStatus
          : 'no_label_on_page';
    const method: NumberAttributionMethod =
      methodOverride ??
      ch.attributionMethod ??
      (ch.messagingSourceContext === 'shared_across_cards'
        ? 'dom_shared_deduction'
        : ch.messagingSourceContext === 'json_ld_org' || ch.phoneSourceContext === 'json_ld_org'
          ? 'json_ld_structured'
          : scope === 'UNVERIFIED'
            ? 'whitelist_fallback_quarantine'
            : input.sourceOrigin === 'directory' || input.sourceOrigin === 'trade_fair'
              ? 'structured_source_api'
              : 'dom_explicit_label');
    const cred = computeCredibilityForScope({
      scope,
      pageLocation: pageLoc,
      attributionMethod: method,
      labelStatus,
    });
    pushPublishedNumber({
      channel: ch.channel,
      value: ch.value,
      ...(ch.phoneType ? { phoneType: ch.phoneType } : {}),
      ...(ch.phoneExt ? { phoneExt: ch.phoneExt } : {}),
      attributionScope: scope,
      unassignedReason: reason,
      labelStatus,
      ...(labelStatus === 'explicit_label' && ch.rawLabel ? { rawLabel: ch.rawLabel } : {}),
      pageLocation: pageLoc,
      attributionMethod: method,
      credibilityTier: cred.credibilityTier,
      confidence: cred.confidence,
      sourceUrl: ch.sourceUrl ?? input.pageUrl,
      ...(ch.phoneSourceContext ? { phoneSourceContext: ch.phoneSourceContext } : {}),
      ...(ch.messagingSourceContext ? { messagingSourceContext: ch.messagingSourceContext } : {}),
    });
  };

  const filteredCompanyChannels = companyChannels.filter((ch) => {
    // Person cards may be recognized after an earlier JSON-LD declaration.
    if ((isPublicProfile(ch) || COMPANY_MESSAGING_CHANNEL_KINDS.has(ch.channel)) &&
        personalProfiles.has(ch.value.toLowerCase())) return false;
    if (
      ch.channel === 'phone' &&
      ch.phoneType === 'unknown' &&
      ch.phoneSourceContext !== 'corporate_switchboard_label' &&
      ch.phoneSourceContext !== 'json_ld_org' &&
      confirmedSinglePersonPhones.has(ch.value)
    ) {
      return false;
    }
    const derivedE164 = extractDerivedPhoneE164FromChannel(ch);
    if (derivedE164 && uniqueSingleMobileOwnerByE164.has(derivedE164)) {
      const ownerIdx = uniqueSingleMobileOwnerByE164.get(derivedE164)!;
      const owner = reconciledPeople[ownerIdx]!;
      const isAlsoHotline =
        companySwitchboardE164s.has(derivedE164) ||
        companyOwnedExplicitWaE164s.has(derivedE164) ||
        isVerifiedCorporateMessagingContext(ch.messagingSourceContext);
      if (ch.channel === 'whatsapp') {
        if (!owner.whatsapp) {
          reconciledPeople[ownerIdx] = {
            ...owner,
            whatsapp: ch.value,
            ...(isAlsoHotline ? { whatsappAlsoCompanyHotline: true } : {}),
          };
        } else if (isAlsoHotline && !owner.whatsappAlsoCompanyHotline && owner.whatsapp.toLowerCase() === ch.value.toLowerCase()) {
          reconciledPeople[ownerIdx] = { ...owner, whatsappAlsoCompanyHotline: true };
        }
        personalOrAmbiguousWhatsapps.add(ch.value.toLowerCase());
      } else if (
        ch.channel === 'zalo' ||
        ch.channel === 'viber' ||
        ch.channel === 'telegram' ||
        ch.channel === 'line' ||
        ch.channel === 'kakao'
      ) {
        const curPts = [...(owner.additionalPoints ?? [])];
        const existsIdx = curPts.findIndex(
          (pt) => pt.type === ch.channel && pt.value.toLowerCase() === ch.value.toLowerCase(),
        );
        if (existsIdx < 0) {
          curPts.push({
            type: ch.channel as PersonAdditionalPointType,
            value: ch.value,
            ...(isAlsoHotline ? { alsoCompanyHotline: true } : {}),
          });
          reconciledPeople[ownerIdx] = { ...owner, additionalPoints: curPts };
        } else if (isAlsoHotline && !curPts[existsIdx]!.alsoCompanyHotline) {
          curPts[existsIdx] = { ...curPts[existsIdx]!, alsoCompanyHotline: true };
          reconciledPeople[ownerIdx] = { ...owner, additionalPoints: curPts };
        }
      }
      personalOrAmbiguousImValues.add(ch.value.toLowerCase());
      return false;
    }
    if (derivedE164 && personalOnlyPhoneE164s.has(derivedE164)) {
      if (ch.channel === 'whatsapp') {
        personalOrAmbiguousWhatsapps.add(ch.value.toLowerCase());
      }
      personalOrAmbiguousImValues.add(ch.value.toLowerCase());
      moveCompanyChannelToPublished(ch, 'UNVERIFIED', 'whitelist_fallback', 'whitelist_fallback_quarantine');
      return false;
    }
    // N5 全号码加密档（负责人 12-09 晚与 12-10 决定）：
    // 1) 明文公司渠道只留非手机固话（landline / toll_free / voip），凡 mobile / unknown 均进加密公布号码栏；
    if (ch.channel === 'phone' && (ch.phoneType === 'mobile' || ch.phoneType === 'unknown')) {
      const hasCorpCtx = Boolean(
        ch.phoneSourceContext &&
          ch.phoneSourceContext !== 'generic_page_text' &&
          ch.phoneSourceContext !== 'person_context' &&
          ch.phoneSourceContext !== 'unknown',
      );
      moveCompanyChannelToPublished(
        ch,
        hasCorpCtx ? 'COMPANY_HOTLINE' : 'UNVERIFIED',
        hasCorpCtx ? 'corporate_mobile' : 'unlabelled_body_channel',
      );
      return false;
    }
    // 2) 凡按手机号开的 WhatsApp / Zalo / Viber / WeChat / Telegram / LINE / Kakao 一律加密进公布号码栏，严禁留明文公司渠道！
    if (COMPANY_MESSAGING_CHANNEL_KINDS.has(ch.channel)) {
      const hasCorpMsgCtx = isVerifiedCorporateMessagingContext(ch.messagingSourceContext);
      if (ch.channel === 'whatsapp' && hasCorpMsgCtx) {
        companyWhitelistedWhatsapps.add(ch.value);
      }
      if (isPhoneNumberBearingChannelValue(ch.channel, ch.value)) {
        moveCompanyChannelToPublished(
          ch,
          hasCorpMsgCtx ? 'COMPANY_HOTLINE' : 'UNVERIFIED',
          hasCorpMsgCtx
            ? ch.messagingSourceContext === 'shared_across_cards'
              ? 'shared_mobile_across_staff'
              : 'corporate_messaging_number'
            : 'unlabelled_body_channel',
        );
        return false;
      }
      if (enforceMessagingWhitelist && !hasCorpMsgCtx) {
        moveCompanyChannelToPublished(
          ch,
          'UNVERIFIED',
          'unlabelled_body_channel',
          'whitelist_fallback_quarantine',
        );
        return false;
      }
    }
    return true;
  });
  companyChannels.length = 0;
  companyChannels.push(...filteredCompanyChannels);

  // 扣减公布号码栏：已挂到本页具名自然人名下的号码/派生 IM 或已入明文公司总机的固话，绝不在公布号码栏重复输出
  const ownedPersonNumberKeys = new Set<string>();
  const ownedPersonE164s = new Set<string>();
  for (const p of reconciledPeople) {
    if (p.phone) {
      const canon = canonicalizeNumberValueForKey('phone', p.phone);
      ownedPersonNumberKeys.add(`phone|${canon}|${p.phoneExt ?? ''}`);
      if (!p.phoneExt && p.phoneType === 'mobile') ownedPersonE164s.add(canon);
    }
    for (const ap of p.additionalPhones ?? []) {
      const canon = canonicalizeNumberValueForKey('phone', ap.value);
      ownedPersonNumberKeys.add(`phone|${canon}|${ap.phoneExt ?? ''}`);
      if (!ap.phoneExt && ap.phoneType === 'mobile') ownedPersonE164s.add(canon);
    }
    if (p.whatsapp) {
      const canon = canonicalizeNumberValueForKey('whatsapp', p.whatsapp);
      ownedPersonNumberKeys.add(`whatsapp|${canon}|`);
      if (canon.startsWith('+')) ownedPersonE164s.add(canon);
    }
    for (const pt of p.additionalPoints ?? []) {
      if (isNumberChannelKind(pt.type)) {
        const canon = canonicalizeNumberValueForKey(pt.type, pt.value);
        ownedPersonNumberKeys.add(`${pt.type}|${canon}|`);
      }
    }
  }
  const plaintextCompanyNumberKeys = new Set<string>();
  for (const ch of companyChannels) {
    if (isNumberChannelKind(ch.channel)) {
      const canon = canonicalizeNumberValueForKey(ch.channel, ch.value);
      plaintextCompanyNumberKeys.add(`${ch.channel}|${canon}|${ch.phoneExt ?? ''}`);
    }
  }
  const finalPublishedNumbers = publishedNumbers.filter((item) => {
    const canon = canonicalizeNumberValueForKey(item.channel, item.value);
    const key = `${item.channel}|${canon}|${item.phoneExt ?? ''}`;
    if (plaintextCompanyNumberKeys.has(key)) return false;
    if (item.unassignedReason !== 'shared_mobile_across_staff') {
      if (ownedPersonNumberKeys.has(key)) return false;
      const derived =
        item.channel === 'phone' && !item.phoneExt
          ? canon
          : extractDerivedPhoneE164FromChannel({
              channel: item.channel,
              value: item.value,
              subjectVerified: true,
            });
      if (derived && ownedPersonE164s.has(derived)) return false;
    }
    return true;
  });

  // 汇总公司 WhatsApp 与社媒链接列表（方便流式档案/F1 投影复用）
  const companyWhatsapp = companyChannels.find((c) => c.channel === 'whatsapp')?.value;
  const companySocialLinks: string[] = [];
  const unverifiedCompanySocialLinks: string[] = [];
  for (const ch of companyChannels) {
    if (isPublicProfile(ch)) {
      if (ch.subjectVerified) {
        companySocialLinks.push(ch.value);
      } else {
        unverifiedCompanySocialLinks.push(ch.value);
      }
    }
  }

  return {
    people: reconciledPeople,
    companyChannels,
    ...(finalPublishedNumbers.length > 0 ? { publishedNumbers: finalPublishedNumbers } : {}),
    ...(companyWhatsapp ? { companyWhatsapp } : {}),
    ...(companyWhitelistedWhatsapps.size > 0
      ? { companyWhitelistedWhatsapps: [...companyWhitelistedWhatsapps] }
      : {}),
    companySocialLinks,
    companyJsonLdSocialLinks: companySocialLinks.filter(url => declaredProfiles.has(url.toLowerCase())),
    profileCoverage: { examined: profilesExamined, limitReached: profileLimitReached },
    unverifiedCompanySocialLinks,
    supplierPortalUrls,
    formUrls,
    ...(personalOrAmbiguousWhatsapps.size > 0
      ? { personalOrAmbiguousWhatsapps: [...personalOrAmbiguousWhatsapps] }
      : {}),
    ...(personalOrAmbiguousImValues.size > 0
      ? { personalOrAmbiguousImValues: [...personalOrAmbiguousImValues] }
      : {}),
    ...(personalOnlyPhoneE164s.size > 0
      ? { personalOrDroppedPhoneE164s: [...personalOnlyPhoneE164s] }
      : {}),
    ...(companySwitchboardE164s.size > 0
      ? { companyHotlinePhoneE164s: [...companySwitchboardE164s] }
      : {}),
  };
}

function isAsciiWhitespace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d || code === 0x0c;
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isHtmlTagNameDelimiter(code: number): boolean {
  return Number.isNaN(code) || isAsciiWhitespace(code) || code === 0x2f || code === 0x3e;
}

function asciiLowerCode(code: number): number {
  return code >= 0x41 && code <= 0x5a ? code + 32 : code;
}

function matchesAsciiLowerAt(src: string, offset: number, lowerLit: string): boolean {
  if (offset + lowerLit.length > src.length) return false;
  for (let i = 0; i < lowerLit.length; i += 1) {
    if (asciiLowerCode(src.charCodeAt(offset + i)) !== lowerLit.charCodeAt(i)) {
      return false;
    }
  }
  return true;
}

/**
 * 扫描 HTML 标签至闭合 `>`，遵守 HTML5 属性引号状态（仅在 `=` 后进入引号），
 * 防止属性值内的 `>` 或 `<script>` 干扰外层标签边界。
 */
function findHtmlTagEnd(
  src: string,
  from: number,
  abortOnUnquotedLt = false,
  maxScanChars = Number.POSITIVE_INFINITY,
): number {
  const limit = Math.min(src.length, from + maxScanChars);
  let quote = 0;
  let afterEquals = false;
  for (let i = from; i < limit; i += 1) {
    const c = src.charCodeAt(i);
    if (quote !== 0) {
      if (c === quote) quote = 0;
      continue;
    }
    if (afterEquals) {
      if (c === 0x22 || c === 0x27) {
        quote = c;
        afterEquals = false;
        continue;
      }
      if (!isAsciiWhitespace(c)) {
        afterEquals = false;
      }
    }
    if (c === 0x3d) {
      afterEquals = true;
    } else if (c === 0x3e) {
      return i;
    } else if (abortOnUnquotedLt && c === 0x3c) {
      return -1;
    }
  }
  return -1;
}

function findHtmlCommentEnd(src: string, commentStart: number): number {
  const afterOpen = commentStart + 4;
  if (afterOpen >= src.length) return src.length;
  // HTML5 abrupt-closing comments: "<!-->" and "<!--->"
  if (src.charCodeAt(afterOpen) === 0x3e) return afterOpen + 1;
  if (src.charCodeAt(afterOpen) === 0x2d && src.charCodeAt(afterOpen + 1) === 0x3e) {
    return afterOpen + 2;
  }
  const normalEnd = src.indexOf('-->', afterOpen);
  const bangEnd = src.indexOf('--!>', afterOpen);
  if (normalEnd >= 0 && (bangEnd < 0 || normalEnd < bangEnd)) {
    return normalEnd + 3;
  }
  if (bangEnd >= 0) {
    return bangEnd + 4;
  }
  return src.length;
}

function findRawTextCloseTagEnd(
  src: string,
  from: number,
  tagLower: 'script' | 'style',
): number {
  let cursor = from;
  const tagLen = tagLower.length;
  while (cursor < src.length) {
    const idx = src.indexOf('</', cursor);
    if (idx < 0) return -1;
    const afterName = idx + 2 + tagLen;
    if (
      matchesAsciiLowerAt(src, idx + 2, tagLower) &&
      isHtmlTagNameDelimiter(src.charCodeAt(afterName))
    ) {
      const closeGt = src.indexOf('>', afterName);
      return closeGt >= 0 ? closeGt + 1 : src.length;
    }
    cursor = idx + 2;
  }
  return -1;
}

function hasJsonLdScriptType(openTag: string): boolean {
  let i = 7; // skip "<script"
  const end = openTag.length - 1; // exclude trailing ">"
  while (i < end) {
    while (i < end && (isAsciiWhitespace(openTag.charCodeAt(i)) || openTag.charCodeAt(i) === 0x2f)) {
      i += 1;
    }
    if (i >= end) break;
    const nameStart = i;
    while (
      i < end &&
      !isAsciiWhitespace(openTag.charCodeAt(i)) &&
      openTag.charCodeAt(i) !== 0x3d &&
      openTag.charCodeAt(i) !== 0x2f
    ) {
      i += 1;
    }
    const nameEnd = i;
    while (i < end && isAsciiWhitespace(openTag.charCodeAt(i))) i += 1;
    let value = '';
    if (i < end && openTag.charCodeAt(i) === 0x3d) {
      i += 1;
      while (i < end && isAsciiWhitespace(openTag.charCodeAt(i))) i += 1;
      if (i < end && (openTag.charCodeAt(i) === 0x22 || openTag.charCodeAt(i) === 0x27)) {
        const quote = openTag.charCodeAt(i);
        i += 1;
        const valStart = i;
        while (i < end && openTag.charCodeAt(i) !== quote) i += 1;
        value = openTag.slice(valStart, i);
        if (i < end) i += 1;
      } else {
        const valStart = i;
        while (i < end && !isAsciiWhitespace(openTag.charCodeAt(i))) i += 1;
        value = openTag.slice(valStart, i);
      }
    }
    if (nameEnd - nameStart === 4 && matchesAsciiLowerAt(openTag, nameStart, 'type')) {
      const mediaType = value.trim().toLowerCase().split(';')[0]?.trim() ?? '';
      return mediaType === 'application/ld+json';
    }
  }
  return false;
}

/**
 * 对超大 HTML（超过 `MAX_HTML_SCAN_CHARS`）在截断前用线性 O(N) HTML5 词法扫描剥离内联 `<style>`、
 * 非 JSON-LD `<script>` 与 HTML 注释，避免现代 CMS（Wix/WordPress/Next.js）把数百 KB 样式和前端状态
 * 塞在 `<head>` 里导致正文与页脚被截断。被剥离区间以单个空格占位，防止前后文本拼接重组出残留标签或注释。
 */
function prepareHtmlForDomParse(rawHtml: string): string {
  if (rawHtml.length <= MAX_HTML_SCAN_CHARS) return rawHtml;
  const chunks: string[] = [];
  let emittedLen = 0;
  let pos = 0;

  const emit = (segment: string): boolean => {
    if (!segment) return emittedLen >= MAX_HTML_SCAN_CHARS;
    const remaining = MAX_HTML_SCAN_CHARS - emittedLen;
    if (remaining <= 0) return true;
    if (segment.length >= remaining) {
      chunks.push(segment.slice(0, remaining));
      emittedLen = MAX_HTML_SCAN_CHARS;
      return true;
    }
    chunks.push(segment);
    emittedLen += segment.length;
    return false;
  };

  while (pos < rawHtml.length && emittedLen < MAX_HTML_SCAN_CHARS) {
    const lt = rawHtml.indexOf('<', pos);
    if (lt < 0) {
      emit(rawHtml.slice(pos));
      break;
    }
    if (lt > pos && emit(rawHtml.slice(pos, lt))) {
      break;
    }

    // 1) HTML 注释（覆盖 -->、--!>、<!-->、<!---> 与未闭合到 EOF）
    if (rawHtml.startsWith('<!--', lt)) {
      pos = findHtmlCommentEnd(rawHtml, lt);
      if (emit(' ')) break;
      continue;
    }

    // 2) <style ...>...</style>（忽略大小写与结束标签尾部空白/属性）
    if (
      matchesAsciiLowerAt(rawHtml, lt + 1, 'style') &&
      isHtmlTagNameDelimiter(rawHtml.charCodeAt(lt + 6))
    ) {
      const openEnd = findHtmlTagEnd(rawHtml, lt + 6);
      if (openEnd < 0) break;
      const closeEnd = findRawTextCloseTagEnd(rawHtml, openEnd + 1, 'style');
      if (closeEnd < 0) break;
      pos = closeEnd;
      if (emit(' ')) break;
      continue;
    }

    // 3) <script ...>...</script>（完整保留 type="application/ld+json"，其余全部剥离）
    if (
      matchesAsciiLowerAt(rawHtml, lt + 1, 'script') &&
      isHtmlTagNameDelimiter(rawHtml.charCodeAt(lt + 7))
    ) {
      const openEnd = findHtmlTagEnd(rawHtml, lt + 7);
      if (openEnd < 0) break;
      const openTag = rawHtml.slice(lt, openEnd + 1);
      const closeEnd = findRawTextCloseTagEnd(rawHtml, openEnd + 1, 'script');
      if (hasJsonLdScriptType(openTag)) {
        const blockEnd = closeEnd >= 0 ? closeEnd : rawHtml.length;
        if (emit(rawHtml.slice(lt, blockEnd))) break;
        pos = blockEnd;
      } else {
        if (closeEnd < 0) break;
        pos = closeEnd;
        if (emit(' ')) break;
      }
      continue;
    }

    // 4) 普通 HTML 标签：遵守属性引号状态整段透传，避免误拆属性值里的注释或脚本片段
    const nextCode = rawHtml.charCodeAt(lt + 1);
    if (isAsciiAlpha(nextCode) || nextCode === 0x2f || nextCode === 0x21) {
      const tagEnd = findHtmlTagEnd(rawHtml, lt + 1, true, 65_536);
      if (tagEnd >= 0) {
        if (emit(rawHtml.slice(lt, tagEnd + 1))) break;
        pos = tagEnd + 1;
        continue;
      }
    }

    if (emit('<')) break;
    pos = lt + 1;
  }

  return chunks.join('');
}

export function extractStructuredChannelsAndPeopleFromHtml(
  input: StructuredHtmlContactExtractionInput,
): StructuredHtmlExtractionResult {
  if (!input.html || !input.html.trim()) {
    return emptyStructuredExtractionResult();
  }
  const maxElapsedMs =
    typeof input.maxElapsedMs === 'number' && Number.isFinite(input.maxElapsedMs) && input.maxElapsedMs > 0
      ? input.maxElapsedMs
      : DEFAULT_MAX_EXTRACT_ELAPSED_MS;
  const maxWorkUnits =
    typeof input.maxWorkUnits === 'number' && Number.isFinite(input.maxWorkUnits) && input.maxWorkUnits > 0
      ? input.maxWorkUnits
      : DEFAULT_MAX_EXTRACT_WORK_UNITS;
  const budget = new ExtractionBudgetGuard(maxElapsedMs, maxWorkUnits);
  const htmlChars = input.html.length;

  try {
    const boundedHtml = prepareHtmlForDomParse(input.html);
    budget.checkTime('prepare_html');
    const document = parseHtmlDocumentSafe(boundedHtml, input.pageUrl, htmlChars);
    if (!document) {
      return emptyStructuredExtractionResult();
    }
    budget.checkTime('parse_html');
    return extractStructuredChannelsAndPeopleFromDocument(
      document,
      {
        pageUrl: input.pageUrl,
        companyName: input.companyName,
        companyDomain: input.companyDomain,
        countryHint: input.countryHint,
        sourceOrigin: input.sourceOrigin,
        verifiedOrigins: input.verifiedOrigins,
        pageKind: input.pageKind,
        maxElapsedMs,
        maxWorkUnits,
        enforceMessagingWhitelist: input.enforceMessagingWhitelist,
        rawHtmlForPluginConfig: input.html,
      },
      { budget, htmlChars },
    );
  } catch (err) {
    if (err instanceof ExtractionBudgetExceededError) {
      logExtractorSafetyAbort('budget_exceeded', {
        reason: err.reason,
        phase: err.phase,
        host: sanitizeHostForLog(input.pageUrl),
        htmlChars,
        elapsedMs: Math.round(err.elapsedMs),
        workUnits: err.workUnits,
      });
      return emptyStructuredExtractionResult();
    }
    logExtractorSafetyAbort('runtime_error', {
      host: sanitizeHostForLog(input.pageUrl),
      htmlChars,
      errorName: err instanceof Error ? err.name : 'UnknownError',
    });
    return emptyStructuredExtractionResult();
  }
}

export function extractStructuredPersonCardsFromHtml(
  input: StructuredHtmlContactExtractionInput,
): StructuredPersonCard[] {
  return extractStructuredChannelsAndPeopleFromHtml(input).people;
}
