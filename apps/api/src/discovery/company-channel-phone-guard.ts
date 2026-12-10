import {
  isSupportedCountry,
  parsePhoneNumberFromString,
  type CountryCode,
  type PhoneNumberType,
} from 'libphonenumber-js/max';
import { normalizeCountryValue } from './company-normalization';
import {
  normalizeContactPhoneExt,
  type ContactPhoneType,
} from './contact-channel-types';
import { inferCountryFromCcTld } from './domain-country';

/**
 * 公司渠道（`company_contact_channel`）电话的唯一共享准入判断与上下文/标签规则
 * （2026-12-08 负责人决定 + B1/B2/M2/M3 及独立审查复核修订）。
 *
 * 业务规则：
 *  - 手机号必须挂在明确对应的人员名下，留作 WhatsApp 触达；找不到对应人员的单独手机号，不进 `company_contact_channel`；
 *  - 使用 `libphonenumber-js/max` 的 `getType()`，无国际区号时以公司 `country` 作为国家提示；
 *  - 明确判定为 `MOBILE`、`PAGER`、`PERSONAL_NUMBER`、`VOICEMAIL`、`PREMIUM_RATE`（英国 0843/0844/0845/0870/0871/0872/0873 企业服务号除外）的一律拦截；
 *  - `FIXED_LINE`、`TOLL_FREE`、`SHARED_COST`、`UAN`、`VOIP` 放行；
 *  - `FIXED_LINE_OR_MOBILE`（如美国、加拿大、墨西哥、智利等混编号段）仅当出现在公司层面上下文（位置 + 标签 + 不挨着人）时放行；来源未知或靠近人名/手机标签一律拦截；
 *  - 所有路径（官网流式抓取、`public_web`/Impressum 收集、共享事实投影、名录/展会/招投标/OCR、写库闸门）共用本模块里的同一套判断，口径一致；
 *  - 无法解析、无效或无法确定类型的情况，一律按「宁可不写」拦截并按原因计数。
 */

export type CompanyChannelPhoneSourceContext =
  | 'json_ld_org'
  | 'header_tel'
  | 'footer_or_address'
  | 'impressum'
  | 'corporate_switchboard_label'
  | 'floating_widget'
  | 'registry'
  | 'tender'
  | 'trade_fair'
  | 'directory'
  | 'generic_page_text'
  | 'person_context'
  | 'unknown';

export type CompanyChannelPhoneRejectReason =
  | 'invalid_format'
  | 'missing_country_hint'
  | 'unparseable'
  | 'invalid_number'
  | 'unknown_type'
  | 'mobile'
  | 'fixed_line_or_mobile'
  | 'pager'
  | 'personal_number'
  | 'voicemail'
  | 'premium_rate';

export type CompanyChannelPhoneRejectionCounts = Partial<
  Record<CompanyChannelPhoneRejectReason, number>
>;

export interface CompanyChannelPhoneVerdict {
  readonly allowed: boolean;
  readonly reason: CompanyChannelPhoneRejectReason | null;
  /** `libphonenumber-js/max` 归一后的 E.164 号码（仅当成功解析时有值）。 */
  readonly e164: string | null;
  /** 解析出的 ISO2 国家码（若有）。 */
  readonly country: CountryCode | null;
  /** `libphonenumber-js/max` 返回的号码类型（若有）。 */
  readonly phoneType: PhoneNumberType | null;
}

export interface CompanyChannelPhoneCheckOptions {
  /** 公司 ISO2 国别或国家名称提示；用于无 `+` 国家码的本地号码判定。 */
  readonly countryHint?: string | null;
  /** 号码来源上下文（缺省 `'unknown'`；B1 中 `FIXED_LINE_OR_MOBILE` 仅在公司上下文放行）。 */
  readonly sourceContext?: CompanyChannelPhoneSourceContext;
  /** 是否挨着人名、员工卡片或人名标题（true 时即使公司上下文也拦截 `FIXED_LINE_OR_MOBILE`）。 */
  readonly nearPerson?: boolean;
  /** 可选的调用级拒绝原因计数器，拦截时自动累加对应原因计数。 */
  readonly rejectedCounts?: CompanyChannelPhoneRejectionCounts;
  /** 可选的来源路径标记，用于按路径聚合非 PII 拦截统计。 */
  readonly sourcePath?: string;
  /** 是否记入全局拦截统计（默认 true；仅辅助归一化如传真去重比对时可设 false）。 */
  readonly recordMetrics?: boolean;
}

const ALLOWED_COMPANY_CHANNEL_PHONE_TYPES: ReadonlySet<PhoneNumberType> = new Set([
  'FIXED_LINE',
  'TOLL_FREE',
  'SHARED_COST',
  'UAN',
  'VOIP',
]);

const ALL_SOURCE_CONTEXTS: ReadonlySet<string> = new Set<CompanyChannelPhoneSourceContext>([
  'json_ld_org',
  'header_tel',
  'footer_or_address',
  'impressum',
  'corporate_switchboard_label',
  'floating_widget',
  'registry',
  'tender',
  'trade_fair',
  'directory',
  'generic_page_text',
  'person_context',
  'unknown',
]);

const CORPORATE_SOURCE_CONTEXTS: ReadonlySet<CompanyChannelPhoneSourceContext> = new Set([
  'json_ld_org',
  'header_tel',
  'footer_or_address',
  'impressum',
  'corporate_switchboard_label',
  'floating_widget',
  'registry',
  'tender',
  'trade_fair',
  'directory',
]);

const REJECTED_PHONE_TYPE_REASONS: Readonly<
  Partial<Record<PhoneNumberType, CompanyChannelPhoneRejectReason>>
> = Object.freeze({
  MOBILE: 'mobile',
  PAGER: 'pager',
  PERSONAL_NUMBER: 'personal_number',
  VOICEMAIL: 'voicemail',
  PREMIUM_RATE: 'premium_rate',
});

const PHONE_TRAILING_EXTENSION_RE =
  /(?:;\s*(?:ext|isub|phone-context)=[^;\s]*|\s*(?:(?:ext|ex|extension|app|int|ramal)\.?\s*|x\s*|#\s*)\d{1,6})\s*$/iu;

/** RFC 3966 `;ext=205` 或 `;isub=205` 参数。 */
const RFC3966_EXT_RE = /;\s*(?:ext|isub)\s*=\s*([0-9]{1,8})\b/iu;

/** 显式分机关键词（末尾）：ext / exts / extension / Durchwahl / DW / App. / int. / interno / ramal / dahili / dah. / wew. / w. / poste / доб. / ต่อ / máy lẻ / nhánh / 内线 / 分机 / x / #（含带点错拼 et.）。 */
const EXPLICIT_EXT_TAIL_RE =
  /(?:[,;\s/]*\(\s*|\s*[,;/]\s*|\s+)(?:(?:exts?\.?|extension|ex\.?|et\.|durchwahl|dw\.?|app\.?|int\.?|interno|ramal|dahili|dah\.?|wew\.?|w\.|poste|доб\.?|ต่อ|m[áa]y\s*l[ẻe]|nh[áa]nh|内线|分机)(?:\s*[:.\-–—]\s*|\s*)|(?:x|#)\s*[:.-]?\s*)([0-9]{1,8})(?:\s*[,/]\s*[0-9]{1,8})*\s*\)?\s*$/iu;

/**
 * 拆分电话主号与显式分机号（支持 RFC 3966 `;ext=` / `%3Bext%3D` 及多语种显式分机关键词）。
 * 注意：德奥瑞连字符直拨号（如 `+49 89 12345-23`）本身是完整可直拨座机，不会误拆成主号+分机；
 * 只有出现显式分机词（`DW 23`、`ext. 205`、`App. 14`、`内线 802`、`;ext=205`）时才拆分。
 */
export function splitPhoneAndExtension(raw: string): {
  base: string;
  phoneExt?: string;
  isDurchwahlExt?: boolean;
} {
  let working = raw.normalize('NFKC').trim();
  if (!working) return { base: '' };
  working = working.replace(/^(?:tel|callto)\s*:\s*/iu, '').trim();
  try {
    if (/%[0-9a-f]{2}/iu.test(working)) working = decodeURIComponent(working);
  } catch {
    // 保持原文
  }

  let phoneExt: string | undefined;
  let isDurchwahlExt = false;
  const rfcMatch = RFC3966_EXT_RE.exec(working);
  if (rfcMatch) {
    const ext = normalizeContactPhoneExt(rfcMatch[1]);
    if (ext && !/^0+$/u.test(ext)) phoneExt = ext;
    working = working.slice(0, rfcMatch.index).trim();
  }
  // 去掉其余 RFC 3966 参数（如 ;phone-context=...），避免混入基础号数字
  const semiIdx = working.indexOf(';');
  if (semiIdx > 0) {
    working = working.slice(0, semiIdx).trim();
  }

  if (!phoneExt) {
    const extMatch = EXPLICIT_EXT_TAIL_RE.exec(working);
    if (extMatch) {
      const candidateBase = working.slice(0, extMatch.index).trim();
      const baseDigits = candidateBase.replace(/\D/gu, '');
      if (baseDigits.length >= 6) {
        const ext = normalizeContactPhoneExt(extMatch[1]);
        if (ext && !/^0+$/u.test(ext)) {
          phoneExt = ext;
          isDurchwahlExt = /(?:durchwahl|dw\.?)/iu.test(extMatch[0]);
        }
        working = candidateBase;
      }
    }
  }

  return {
    base: working,
    ...(phoneExt ? { phoneExt } : {}),
    ...(isDurchwahlExt ? { isDurchwahlExt: true } : {}),
  };
}

const CLEAN_PHONE_CHARS_RE = /^[\d+\s().\-–—/]+$/u;
const MISSING_PLUS_TRUNK_ZERO_RE = /^([1-9]\d{0,2})[\s.\-–—/]*\(\s*0\s*\)[\s.\-–—/]*(.+)$/u;
const NANP_TWO_DIGIT_CC_PAREN_RE = /^\(([1-9]\d)\)\s*([0-9].+)$/u;
const STANDARD_NANP_FORMAT_RE = /^\(?[2-9]\d{2}\)?[-.\s]\d{3}[-.\s]\d{4}$/u;

/**
 * 统一电话基础串规范化（规则路径、电话守卫与模型核对器共用）：
 * - 统一 `++`、`+ `、`(+CC)`、`(00CC)`、`00` 为标准 `+<CC>`；
 * - 去掉国际写法里的国内长途前缀 `(0)`（例如 `+49 (0) 821 …` → `+49 821 …`，保留意大利 +39 / 圣马力诺 +378 闭号方案）。
 */
export function normalizePhoneBaseForParsing(base: string): string {
  return base
    .normalize('NFKC')
    .trim()
    .replace(/^(?:tel|callto)\s*:\s*/iu, '')
    .trim()
    .replace(/^\+{2,}\s*/u, '+')
    .replace(/^\(\s*\+{1,2}\s*(\d{1,3})\s*\)/u, '+$1')
    .replace(/^\(\s*00\s*([1-9]\d{0,2})\s*\)/u, '+$1')
    .replace(/^\+\s+(?=\d)/u, '+')
    .replace(/^00[\s.\-–—]*(?=[1-9])/u, '+')
    .replace(/^(\+(?!39(?:\D|$)|378(?:\D|$))\d{1,3})[\s.\-–—/]*\(\s*0\s*\)[\s.\-–—/]*/u, '$1 ')
    .replace(/[–—]/gu, '-')
    .replace(/\s+/gu, ' ')
    .trim();
}

/**
 * 统一电话解析核心（规则路径、模型路径与公司电话守卫共用同一套口径）：
 * 1. 带 `+` 国家码的号码严格照用自带国家码，不传页面 `countryHint`；
 * 2. 缺 `+` 但写作 `<CC> (0) <rest>`（如 `49 (0) 821 / 46046-36`）直接按国际号剥 `(0)` 解析；
 * 3. 在 US/CA 页面上遇到两位数括号前缀 `(<XX>) <rest>`（如 `(65) 6844 2504`，NANP 区号必为 3 位），优先按国际国家码 `+<XX>` 校验；
 * 4. 其余无 `+` 号码按页面 `countryHint` 解析；若在 `countryHint` 下无效（非 `isValid()`）且非 `0` 开头、非标准 NANP 3-3-4 形态，再尝试国际号解析；
 * 5. 兼容墨西哥历史 `+52 1 <10位>` 移动号写法。
 */
export function parseNormalizedPhoneNumber(
  cleanedBase: string,
  countryHint?: CountryCode,
): ReturnType<typeof parsePhoneNumberFromString> {
  if (!cleanedBase || !CLEAN_PHONE_CHARS_RE.test(cleanedBase)) return undefined;
  if (cleanedBase.indexOf('+', 1) !== -1) return undefined;
  const digitsOnly = cleanedBase.replace(/\D/gu, '');
  if (digitsOnly.length < 7 || digitsOnly.length > 15) return undefined;

  const hasPlus = cleanedBase.startsWith('+');
  const safeParse = (candidate: string, hint?: CountryCode) => {
    try {
      return hint ? parsePhoneNumberFromString(candidate, hint) : parsePhoneNumberFromString(candidate);
    } catch {
      return undefined;
    }
  };

  // 1) 号码自带 `+` 国家码：必须严格照用，不参考页面所在国家
  if (hasPlus) {
    let parsed = safeParse(cleanedBase);
    if ((!parsed || !parsed.isPossible()) && /^\+521[1-9][0-9]{9}$/u.test(cleanedBase.replace(/[\s()./-]+/gu, ''))) {
      parsed = safeParse(`+52${digitsOnly.slice(3)}`);
    }
    return parsed;
  }

  // 2) 缺 `+` 的国际 `(0)` 写法（如 `49 (0) 821 / 46046-36`）
  const trunkZeroMatch = MISSING_PLUS_TRUNK_ZERO_RE.exec(cleanedBase);
  if (trunkZeroMatch) {
    const cc = trunkZeroMatch[1]!;
    const rest = trunkZeroMatch[2]!;
    const candidate = cc === '39' || cc === '378' ? `+${cc} 0${rest}` : `+${cc} ${rest}`;
    const intlParsed = safeParse(candidate);
    if (intlParsed && intlParsed.isPossible() && intlParsed.isValid()) {
      return intlParsed;
    }
  }

  // 3) NANP (US/CA) 页面上的 2 位括号国际码（如 `(65) 6844 2504` / `(65) 9186 3164`）：NANP 区号固定 3 位
  if (countryHint === 'US' || countryHint === 'CA') {
    const twoDigitCc = NANP_TWO_DIGIT_CC_PAREN_RE.exec(cleanedBase);
    if (twoDigitCc) {
      const intlParsed = safeParse(`+${twoDigitCc[1]} ${twoDigitCc[2]}`);
      if (intlParsed && intlParsed.isPossible() && intlParsed.isValid()) {
        return intlParsed;
      }
    }
  }

  if (!countryHint) return undefined;

  const parsed = safeParse(cleanedBase, countryHint);

  // 4) 本地解析无效且非 0 开头、非标准 NANP 3-3-4 形态时，尝试带国家码的国际解析（如无 `+` 的 `498214604636`、`(886) 2 ...`）
  if (
    (!parsed || !parsed.isPossible() || !parsed.isValid()) &&
    !cleanedBase.startsWith('0') &&
    !((countryHint === 'US' || countryHint === 'CA') && STANDARD_NANP_FORMAT_RE.test(cleanedBase))
  ) {
    const intlCandidate = safeParse(`+${cleanedBase}`);
    if (intlCandidate && intlCandidate.isPossible() && intlCandidate.isValid()) {
      const cc = String(intlCandidate.countryCallingCode ?? '');
      const startsWithCcToken =
        Boolean(cc) &&
        (cleanedBase.startsWith(`(${cc})`) ||
          new RegExp(`^${cc}[\\s.\\-/]`, 'u').test(cleanedBase) ||
          digitsOnly.length >= 11);
      if (startsWithCcToken) {
        return intlCandidate;
      }
    }
  }

  // 5) 墨西哥 2019 改制前移动号 `521 <10位>`
  if ((!parsed || !parsed.isPossible()) && /^521[1-9][0-9]{9}$/u.test(digitsOnly)) {
    const mxParsed = safeParse(`+52${digitsOnly.slice(3)}`);
    if (mxParsed && mxParsed.isPossible()) return mxParsed;
  }

  return parsed;
}

// ---------------------------------------------------------------------------
// 共享封闭清单：多语种手机/个人标签、传真标签、公司电话标签、人员职务与人名判断
// （所有页面/文本抽取路径统一调用本区函数，保证美洲 FIXED_LINE_OR_MOBILE 与全局口径一致）
// ---------------------------------------------------------------------------

/**
 * M3：巴西邮编 `CEP 30170-050` / `CEP: 01310-100` / `CEP 30.170-050` 与土耳其手机标签 `cep` 拼写相同。
 * 命中巴西 8 位邮编形态时先替为空格，避免把同段巴西座机误当土耳其手机号拒绝，也避免把 8 位邮编误抽成电话。
 */
export const BRAZIL_CEP_POSTAL_RE =
  /(?<![\p{L}\p{N}_])cep\s*[:.\-–—]?\s*(?:\d{5}-?\d{3}|\d{2}\.\d{3}-\d{3})(?!\d)/giu;

/** 传真标签（含多语种 `Fax Number` / `Fax No.` / `Fax Tel` / `Faks Numarası` / `Télécopieur` / 传真 / ファックス / 팩스 / แฟกซ์ / факс）。 */
export const FAX_PHONE_LABEL_RE =
  /(?:^|[\s|·•/;,()])(?:(?:tele)?(?:fax|faks)(?:\s*(?:number|no\.?|nr\.?|num(?:ber|éro|ero)?|line|tel\.?|phone|numaras[ıi]))?\b[\s:.\-–—]*|facs[ií]mile\b[\s:.\-–—]*|t[eé]l[eé]copie(?:ur)?\b[\s:.\-–—]*|belgege[çc]er\b[\s:.\-–—]*|s[ốo]\s*fax\b[\s:.\-–—]*|fx\b\.?\s*[:.\-–—]?\s*(?=[+0(])|f(?:\.?\s*:\s*|\.\s+|\s+)(?=[+0(]))|(?:传真(?:号码)?|ファックス|ＦＡＸ|팩스(?:번호)?|แฟกซ์|แฟ็กซ์|факс)/iu;

/**
 * 封闭多语种手机与个人直线标签表（Unicode 词边界防子串误配，如 `cel` 不匹配 `excel`/`celsius`/`cell`）：
 * - es: cel, cel., celular, móvil, movil
 * - pt: celular, telemóvel, telemovel
 * - fr: portable, cellulaire, mobile, gsm
 * - it: cellulare, cell.
 * - de: handy, mobil, mobiltelefon, durchwahl, direkt, direktwahl, privat
 * - nl: mobiel, gsm
 * - pl: komórka, komorka, tel. kom., tel kom
 * - tr: cep（先由 stripBrazilianPostalCodes 剥离巴西邮编）
 * - sv/da/no: mobil
 * - en: cell, cellular, mobile, whatsapp, wa（排除美国华盛顿州 `Seattle, WA 98101`）, direct, direct line, directly, private, personal
 */
export const PERSONAL_OR_MOBILE_PHONE_LABEL_RE =
  /(?<![\p{L}\p{N}_])(?:mobil(?:e|telefon|nummer|nr)?|mobiel|handy|cell(?:ular|ulaire|ulare)?\.?|cel\.?|celular|m[oó]vil|telem[oó]vel|portable|gsm|whatsapp|(?<!,\s*)wa(?=\s*[:.\-–—]\s*(?:$|[+\d(])|\s*\)\s*[:.\-–—]?\s*(?:$|[+\d(])|\s+(?:\+|00|\(\d{2,4}\)|\d{2,4}[\s.\-/]\d{3,4})|\s*$)|kom[oó]rk(?:a|owy)?|tel\.?\s*kom\.?|cep|durchwahl|direkt(?:wahl)?|direct(?:ly|\s*line)?|privat(?:e)?|personal)(?![\p{L}\p{N}_])/iu;

/**
 * 强公司级总机/总部/客服标签：即使此前经历过人员区块也可明确界定为公司总机。
 * `main` 必须紧跟 `line/office/tel/telephone/phone/number` 或冒号 `:`，避免把地址 `100 Main St` 误当总机。
 */
export const STRONG_CORPORATE_SWITCHBOARD_LABEL_RE =
  /(?<![\p{L}\p{N}_])(?:zentrale|telefonzentrale|switchboard|reception|empfang|headquarters|hq|si[eè]ge\s*social|main(?:\s*(?:line|office|tel(?:ephone)?|phone|number)(?![\p{L}\p{N}_])|\s*:)|general(?:\s*(?:enquiries|inquiries|tel|phone))|kundenservice|customer\s*(?:service|support)|hotline|central(?:a|e|ino)?|standard|accueil|santral|toll[\s-]*free|sans\s*frais|freephone|n[uú]mero\s*gratuito)(?![\p{L}\p{N}_])/iu;

/** 公司部门/办公地点电话标签（仅在不处于人员区块内时作为公司标签放行，避免把人名下的 `Office:` 误当总机）。 */
export const CORPORATE_DEPARTMENT_LABEL_RE =
  /(?<![\p{L}\p{N}_])(?:office|b[uü]ro|sales|vertrieb|service|support|niederlassung|branch|filiale|standort|sourcing\s*office|qc\s*office|shipping|billing|parts|order\s*desk)(?![\p{L}\p{N}_])/iu;

/** 常见公司电话标签（Phone: / Tel: / Tel. / Téléphone / Teléfono / Telefone / Call us 等，不挨着人时视作公司上下文）。 */
export const CORPORATE_PHONE_LABEL_RE =
  /(?:^|[\s|·•/;,()])(?:t[eé]l(?:[eé](?:fon|fone|phone|fono))?\.?|phone|fon\.?|call(?:\s*us(?:\s*now)?)?|t(?:\.?\s*:|\.\s+|\s+(?=[+0(])))\s*[:.\-–—]?\s*/iu;

/** 人员职务/头衔封闭识别表（含英/德/西/法/意/葡/荷/波常见企业负责人与联系人头衔）。 */
export const PERSON_ROLE_TITLE_RE =
  /(?<![\p{L}\p{N}_])(?:vertriebsleiter(?:in)?|gesch[aä]ftsf[uü]hrer(?:in)?|gesch[aä]ftsleitung|inhaber(?:in)?|prokurist(?:in)?|vorstand|einkaufsleiter(?:in)?|ansprechpartner(?:in)?|verkaufsleiter(?:in)?|abteilungsleiter(?:in)?|projektleiter(?:in)?|direktor(?:in)?|sales\s*(?:manager|director|rep(?:resentative)?|engineer|lead|executive)|purchasing\s*(?:manager|director|agent|lead)?|procurement\s*(?:manager|director|officer)|managing\s*(?:director|partner)|account\s*(?:manager|executive)|key\s*account|export\s*manager|general\s*manager|operations\s*manager|plant\s*manager|regional\s*manager|project\s*manager|head\s+of\b|vice\s+president|president|pr[eé]sident(?:e)?|owner|co-?founder|founder|principal|chairman|chairwoman|managing\s*member|director(?:a)?|directeur|directrice|direttore|diretor(?:a)?|responsable|gerente|g[eé]rant(?:e)?|propietario|propietaria|propri[eé]taire|propriet[aá]rio|due[nñ]o|titolare|amministratore|eigenaar|w[lł]a[sś]ciciel|prezes|dyrektor|buyer|ceo|cfo|cto|coo|vp|pdg)(?![\p{L}\p{N}_])/iu;

const CORPORATE_SECTION_HEADING_RE =
  /(?<![\p{L}\p{N}_])(?:kontakt|contact|impressum|imprint|legal|headquarters|hq|standort|zentrale|office|company|unternehmen|about|[uü]ber\s+uns|address|adresse|location|locations|standorte|branches|niederlassungen|footer|customer\s+service|kundenservice|sales|vertrieb|support|nous\s+joindre|contacto|contato|aviso\s+legal|aviso\s+de\s+privacidad|mentions\s+l[eé]gales|privacy|datenschutz)(?![\p{L}\p{N}_])/iu;

const CORPORATE_LEGAL_SUFFIX_RE =
  /(?<![\p{L}\p{N}_])(?:gmbh|mbh|ag|kg|ohg|ug|ltd\.?|limited|plc|l\.?l\.?c\.?|inc\.?|corp\.?|corporation|s\.?a\.?s\.?|s\.?a\.?r\.?l\.?|s\.?a\.?(?:\s*de\s*c\.?v\.?)?|s\.?r\.?l\.?|s\.?p\.?a\.?|b\.?v\.?|n\.?v\.?|a\.?s\.?|oy|ab|s\.?l\.?|co\.?|sdn|bhd|berhad|pty)(?![\p{L}\p{N}_])/iu;

const NON_PERSON_BUSINESS_OR_PLACE_WORD_RE =
  /(?<![\p{L}\p{N}_])(?:manufacturing|industries|industrial|solutions|systems|services|products|technologies|technology|energy|solar|engineering|group|holdings|enterprises|international|global|national|american|european|metals?|metalworks|fabrication|machining|plastics?|packaging|filtration|automation|supply|equipment|logistics|distribution|center|centre|division|plant|facility|factory|warehouse|building|plaza|tower|united|states|kingdom|canada|mexico|germany|france|italy|spain|brazil|australia|india|china|japan|usa|europe|asia|africa|americas?|latam|emea|apac|street|avenue|boulevard|road|drive|lane|way|parkway|highway|suite|floor|north|south|east|west|call|now|request|quote|email|us|home|menu|sidebar|search|login|register|submit|send|read|more|learn|view|click|here|get|touch|open|close|hours|telephone|phone|fax|toll|free|main|switchboard|reception|monday|tuesday|wednesday|thursday|friday|saturday|sunday|profiller|kesit|teklif|online)(?![\p{L}\p{N}_])/iu;

const PERSON_NAME_HONORIFIC_RE =
  /^(?:dr\.?|prof\.?|dipl\.?-ing\.?|herrn?|frau|mr\.?|mrs\.?|ms\.?|mme\.?|monsieur|madame|ing\.?)\s+/iu;

const PERSON_NAME_PARTICLE_RE = /^(?:von|van|de|del|della|da|di|du|la|le)$/iu;

const GLOBAL_PERSON_ROLE_TITLE_RE = new RegExp(PERSON_ROLE_TITLE_RE.source, 'giu');
const GLOBAL_STRONG_CORPORATE_LABEL_RE = new RegExp(STRONG_CORPORATE_SWITCHBOARD_LABEL_RE.source, 'giu');

const globalRejectCountsByReason: CompanyChannelPhoneRejectionCounts = {};
const globalRejectCountsByPath: Record<string, CompanyChannelPhoneRejectionCounts> = {};

export function isValidCompanyChannelPhoneSourceContext(
  value: unknown,
): value is CompanyChannelPhoneSourceContext {
  return typeof value === 'string' && ALL_SOURCE_CONTEXTS.has(value);
}

export function normalizeCompanyChannelPhoneSourceContext(
  value: unknown,
  fallback: CompanyChannelPhoneSourceContext = 'unknown',
): CompanyChannelPhoneSourceContext {
  return isValidCompanyChannelPhoneSourceContext(value) ? value : fallback;
}

export function isCorporatePhoneSourceContext(
  ctx: CompanyChannelPhoneSourceContext | undefined,
): boolean {
  return Boolean(ctx && CORPORATE_SOURCE_CONTEXTS.has(ctx));
}

export function stripBrazilianPostalCodes(text: string): string {
  return text.replace(BRAZIL_CEP_POSTAL_RE, ' ').replace(/\s+/gu, ' ').trim();
}

export function hasFaxPhoneLabel(text: string): boolean {
  return FAX_PHONE_LABEL_RE.test(text);
}

export function hasPersonalOrMobilePhoneLabel(text: string): boolean {
  return PERSONAL_OR_MOBILE_PHONE_LABEL_RE.test(stripBrazilianPostalCodes(text));
}

export function hasPersonRoleTitle(text: string): boolean {
  return PERSON_ROLE_TITLE_RE.test(text);
}

export function hasStrongCorporateSwitchboardLabel(text: string): boolean {
  return STRONG_CORPORATE_SWITCHBOARD_LABEL_RE.test(text);
}

export function hasCorporateDepartmentLabel(text: string): boolean {
  return CORPORATE_DEPARTMENT_LABEL_RE.test(text);
}

export function hasCorporatePhoneLabel(text: string): boolean {
  return CORPORATE_PHONE_LABEL_RE.test(text);
}

export function isCorporateSectionHeadingText(text: string): boolean {
  return CORPORATE_SECTION_HEADING_RE.test(text) || CORPORATE_LEGAL_SUFFIX_RE.test(text);
}

/**
 * 判断一段短文本是否像人名（严格首字母大写+含小写字母，排除全大写缩略词、企业词与地名/UI 词）。
 * 也支持从 `"Robert Brown, President"` / `"Jane Doe - Owner"` 形态剥离尾部职务后识别人名。
 */
export function looksLikePersonNameText(rawText: string): boolean {
  const cleaned = rawText.replace(/\s+/gu, ' ').trim();
  if (!cleaned || cleaned.length > 64) return false;
  if (/[0-9@:/|?!]/u.test(cleaned)) return false;

  // 若是 `"Robert Brown, President"` 或 `"Jane Doe - Owner"`，剥离后面的职务再判前面的人名部分。
  let candidate = cleaned;
  const splitMatch = /^([^,–—-]+?)\s*(?:,|[-–—])\s*(.+)$/u.exec(cleaned);
  if (splitMatch) {
    const left = splitMatch[1]!.trim();
    const right = splitMatch[2]!.trim();
    if (!PERSON_ROLE_TITLE_RE.test(right)) return false;
    candidate = left;
  } else if (cleaned.includes(',')) {
    return false;
  }

  if (
    CORPORATE_SECTION_HEADING_RE.test(candidate) ||
    CORPORATE_LEGAL_SUFFIX_RE.test(candidate) ||
    NON_PERSON_BUSINESS_OR_PLACE_WORD_RE.test(candidate)
  ) {
    return false;
  }
  const stripped = candidate.replace(PERSON_NAME_HONORIFIC_RE, '').trim();
  const words = stripped.split(/\s+/u);
  if (words.length < 2 || words.length > 4) return false;
  return words.every(
    (w) => /^\p{Lu}\p{Ll}[\p{L}'’-]{0,23}$/u.test(w) || PERSON_NAME_PARTICLE_RE.test(w),
  );
}

function lastMatchEndIndex(re: RegExp, text: string): number {
  re.lastIndex = 0;
  let lastEnd = -1;
  let m: RegExpExecArray | null;
  while ((m = re.exec(text)) !== null) {
    lastEnd = m.index + m[0].length;
    if (m[0].length === 0) re.lastIndex += 1;
  }
  return lastEnd;
}

export type PhoneLocalContextDecision =
  | { readonly action: 'fax' }
  | { readonly action: 'reject_mobile' }
  | { readonly action: 'reject_person' }
  | { readonly action: 'allow'; readonly sourceContext: CompanyChannelPhoneSourceContext; readonly clearsPersonSection: boolean };

/**
 * 共享上下文判断函数（总原则落地）：结合号码所在位置、紧邻前后标签与是否处于人员区块，
 * 统一给出放行/拦截决策及真实的 `CompanyChannelPhoneSourceContext`。
 * 官网流式抓取链、public_web/Impressum 收集链与纯文本抽取链均调用此函数。
 */
export function classifyPhoneLocalContext(args: {
  readonly localPrefix: string;
  readonly trailingTag?: string;
  readonly inHeader?: boolean;
  readonly inFooterOrAddress?: boolean;
  readonly isImpressumPage?: boolean;
  readonly inPersonSection?: boolean;
  readonly fromCorporateHeading?: boolean;
}): PhoneLocalContextDecision {
  const prefix = stripBrazilianPostalCodes(args.localPrefix);
  const trailing = stripBrazilianPostalCodes(args.trailingTag ?? '');

  // 1) 传真优先分离（只展示不进公司电话渠道）。
  if (FAX_PHONE_LABEL_RE.test(prefix) || FAX_PHONE_LABEL_RE.test(trailing)) {
    return { action: 'fax' };
  }

  // 2) 多语种手机/个人直线标签一律拦截（无论在页脚、页眉、Impressum 还是正文）。
  if (
    PERSONAL_OR_MOBILE_PHONE_LABEL_RE.test(prefix) ||
    PERSONAL_OR_MOBILE_PHONE_LABEL_RE.test(trailing)
  ) {
    return { action: 'reject_mobile' };
  }

  // 3) 检查紧邻标签中的人员职务与强公司总机标签的先后顺序：
  //    - `"Sales Manager: +1..."` → 人物职务离号码更近 → 拦截；
  //    - `"Ask our Sales Manager or call the main office: +1..."` → `main office:` 在人物职务之后且紧邻号码 → 放行。
  const strongCorpEnd = lastMatchEndIndex(GLOBAL_STRONG_CORPORATE_LABEL_RE, prefix);
  const personRoleEnd = lastMatchEndIndex(GLOBAL_PERSON_ROLE_TITLE_RE, prefix);
  const hasTrailingPersonRole = PERSON_ROLE_TITLE_RE.test(trailing);

  if (hasTrailingPersonRole) {
    return { action: 'reject_person' };
  }
  if (personRoleEnd !== -1 && strongCorpEnd <= personRoleEnd) {
    return { action: 'reject_person' };
  }

  // 4) 若强公司总机标签紧邻号码（且晚于任何职务词），明确视为公司总机（并退出人员区块）。
  if (strongCorpEnd !== -1) {
    return {
      action: 'allow',
      sourceContext: 'corporate_switchboard_label',
      clearsPersonSection: true,
    };
  }

  // 5) 处于人员区块内（人名标题下或员工卡片内）：不允许用泛化的 `Office:` / `Phone:` 绕过人员隔离。
  if (args.inPersonSection) {
    return { action: 'reject_person' };
  }

  // 6) 公司部门标签（Office/Sales/Support 等，且不在人员区块内、未挨着职务词）→ 公司标签上下文。
  if (CORPORATE_DEPARTMENT_LABEL_RE.test(prefix)) {
    return {
      action: 'allow',
      sourceContext: 'corporate_switchboard_label',
      clearsPersonSection: false,
    };
  }

  // 7) 结构化公司位置优先保留最具体来源上下文：页眉 > 页脚/地址 > 带明确公司电话标签/电话标题 > Impressum > 正文无标签文本。
  if (args.inHeader) {
    return { action: 'allow', sourceContext: 'header_tel', clearsPersonSection: false };
  }
  if (args.inFooterOrAddress) {
    return { action: 'allow', sourceContext: 'footer_or_address', clearsPersonSection: false };
  }
  if (CORPORATE_PHONE_LABEL_RE.test(prefix) || args.fromCorporateHeading) {
    return {
      action: 'allow',
      sourceContext: 'corporate_switchboard_label',
      clearsPersonSection: false,
    };
  }
  if (args.isImpressumPage) {
    return { action: 'allow', sourceContext: 'impressum', clearsPersonSection: false };
  }
  return { action: 'allow', sourceContext: 'generic_page_text', clearsPersonSection: false };
}

/**
 * B2：`libphonenumber-js/max` 将英国 `0843/0844/0845/0870/0871/0872/0873` 企业服务号归入
 * `PREMIUM_RATE`（Ofcom 归为 service charge），但这类号段属于英国常见的公司总机/服务号，
 * 与 `FIXED_LINE` / `SHARED_COST` 同口径放行；英国真正高费率 `09xx` 仍按 `PREMIUM_RATE` 拦截。
 */
function isUkBusinessServiceNumber(country: CountryCode | null, nationalNumber: string): boolean {
  return country === 'GB' && /^8(?:4[345]|7[0123])\d{7}$/u.test(nationalNumber);
}

export function recordCompanyChannelPhoneRejection(
  reason: CompanyChannelPhoneRejectReason,
  target?: CompanyChannelPhoneRejectionCounts,
  sourcePath?: string,
): void {
  if (target) {
    target[reason] = (target[reason] ?? 0) + 1;
  }
  globalRejectCountsByReason[reason] = (globalRejectCountsByReason[reason] ?? 0) + 1;
  if (sourcePath) {
    const bucket = (globalRejectCountsByPath[sourcePath] ??= {});
    bucket[reason] = (bucket[reason] ?? 0) + 1;
  }
}

export function mergeCompanyChannelPhoneRejectionCounts(
  target: CompanyChannelPhoneRejectionCounts,
  incoming?: CompanyChannelPhoneRejectionCounts,
): CompanyChannelPhoneRejectionCounts {
  if (!incoming) return target;
  for (const [key, count] of Object.entries(incoming)) {
    if (typeof count === 'number' && count > 0) {
      const reason = key as CompanyChannelPhoneRejectReason;
      target[reason] = (target[reason] ?? 0) + count;
    }
  }
  return target;
}

export function getCompanyChannelPhoneRejectionSnapshot(): {
  readonly byReason: Readonly<CompanyChannelPhoneRejectionCounts>;
  readonly bySourcePath: Readonly<Record<string, Readonly<CompanyChannelPhoneRejectionCounts>>>;
} {
  const bySourcePath: Record<string, CompanyChannelPhoneRejectionCounts> = {};
  for (const [sourcePath, counts] of Object.entries(globalRejectCountsByPath)) {
    bySourcePath[sourcePath] = { ...counts };
  }
  return {
    byReason: { ...globalRejectCountsByReason },
    bySourcePath,
  };
}

export function resetCompanyChannelPhoneRejectionSnapshot(): void {
  for (const key of Object.keys(globalRejectCountsByReason)) {
    delete globalRejectCountsByReason[key as CompanyChannelPhoneRejectReason];
  }
  for (const key of Object.keys(globalRejectCountsByPath)) {
    delete globalRejectCountsByPath[key];
  }
}

/** 把国家名 / ISO2 / ISO3 / UK / Great Britain 归一为 `libphonenumber-js/max` 支持的 CountryCode。 */
export function normalizePhoneCountryHint(
  raw: string | null | undefined,
): CountryCode | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const normalized = normalizeCountryValue(trimmed);
  if (normalized && isSupportedCountry(normalized)) {
    return normalized as CountryCode;
  }
  const upper = trimmed.toUpperCase();
  if (
    upper === 'UK' ||
    upper === 'GBR' ||
    upper === 'UNITED KINGDOM' ||
    upper === 'GREAT BRITAIN'
  ) {
    return 'GB';
  }
  if (isSupportedCountry(upper)) {
    return upper as CountryCode;
  }
  return undefined;
}

/** 按优先级汇总公司电话的国家提示：显式国家 > 兜底国家（如地址/注册国）> 域名/URL 的明确 ccTLD。 */
export function resolveCompanyPhoneCountryHint(args: {
  readonly country?: string | null;
  readonly fallbackCountry?: string | null;
  readonly domain?: string | null;
  readonly url?: string | null;
}): CountryCode | undefined {
  return (
    normalizePhoneCountryHint(args.country) ??
    normalizePhoneCountryHint(args.fallbackCountry) ??
    normalizePhoneCountryHint(inferCountryFromCcTld(args.domain)) ??
    normalizePhoneCountryHint(inferCountryFromCcTld(args.url))
  );
}

function preparePhoneForParsing(raw: string): string | null {
  if (typeof raw !== 'string') return null;
  const splitBase = splitPhoneAndExtension(raw).base;
  const withoutExt = splitBase
    .replace(PHONE_TRAILING_EXTENSION_RE, '')
    .trim();
  const stripped = normalizePhoneBaseForParsing(withoutExt);

  if (!stripped || !CLEAN_PHONE_CHARS_RE.test(stripped)) return null;
  if (stripped.indexOf('+', 1) !== -1) return null;
  const digits = stripped.replace(/\D/gu, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return stripped;
}

/**
 * 统一拆分分机并解析基础 E.164（供盲键归一、写端、读视图共用）：
 * 永远先用 `splitPhoneAndExtension` 拆分 `;ext=` / `ext.` 等显式分机，再走 libphonenumber 解析，
 * 杜绝 `tel:+4930123456;ext=24` 被吞并成 `+493012345624`。
 */
export function parseCanonicalPhoneWithExtension(
  rawPhone: string,
  countryHint?: string | null,
): { readonly e164: string; readonly phoneExt?: string } | null {
  if (typeof rawPhone !== 'string' || !rawPhone.trim() || rawPhone.length > 160) return null;
  const { base, phoneExt: rawExt, isDurchwahlExt } = splitPhoneAndExtension(rawPhone);
  const withoutTrailing = base.replace(PHONE_TRAILING_EXTENSION_RE, '').trim();
  const cleaned = normalizePhoneBaseForParsing(withoutTrailing);
  if (!cleaned || !CLEAN_PHONE_CHARS_RE.test(cleaned)) return null;
  if (cleaned.indexOf('+', 1) !== -1) return null;
  const digitsOnly = cleaned.replace(/\D/gu, '');
  if (digitsOnly.length < 7 || digitsOnly.length > 15) return null;

  const hasCountryCode = cleaned.startsWith('+') || MISSING_PLUS_TRUNK_ZERO_RE.test(cleaned);
  const hint = normalizePhoneCountryHint(countryHint);
  if (!hasCountryCode && !hint) return null;

  let parsed = parseNormalizedPhoneNumber(cleaned, hint);
  let effectiveExt = rawExt;
  const parsedCountry = parsed?.country ?? hint;
  if (
    parsed &&
    effectiveExt &&
    isDurchwahlExt &&
    (parsedCountry === 'DE' || parsedCountry === 'AT' || parsedCountry === 'CH')
  ) {
    const stemBase = /[-–—/]\s*0\s*$/u.test(cleaned)
      ? cleaned.replace(/[-–—/]\s*0\s*$/u, '')
      : cleaned;
    const recombined = parseNormalizedPhoneNumber(`${stemBase}-${effectiveExt}`, hint);
    if (recombined && recombined.isPossible() && recombined.number) {
      parsed = recombined;
      effectiveExt = undefined;
    }
  }

  if (parsed && parsed.isPossible() && parsed.number) {
    if (parsed.isValid() || cleaned.startsWith('+')) {
      return {
        e164: parsed.number,
        ...(effectiveExt ? { phoneExt: effectiveExt } : {}),
      };
    }
  }
  // 显式带 `+` 的国际号（已先拆分分机且仅含合法电话字符）允许保底归范，避免测试/新号段在有效号长内丢失；无 `+` 号码仍严格依赖 isValid()
  if (cleaned.startsWith('+')) {
    const intlDigits = cleaned.slice(1).replace(/\D/gu, '');
    if (intlDigits.length >= 7 && intlDigits.length <= 15 && !intlDigits.startsWith('0')) {
      return {
        e164: `+${intlDigits}`,
        ...(effectiveExt ? { phoneExt: effectiveExt } : {}),
      };
    }
  }
  return null;
}

/**
 * M2 跨格式同号去重用：按同一套解析口径把已有或待写电话归一为 E.164。
 * 仅在 `isPossible() && isValid()` 时返回结果（防止外国本地号在错国家提示下返回假 E.164 阻断回溯比对）。
 * 不记入拦截统计，仅做等值比对；无法解析或无效时返回 null。
 */
export function canonicalizeCompanyChannelPhoneE164(
  rawPhone: string,
  countryHint?: string | null,
): string | null {
  const cleaned = preparePhoneForParsing(rawPhone);
  if (!cleaned) return null;
  const hasCountryCode = cleaned.startsWith('+') || MISSING_PLUS_TRUNK_ZERO_RE.test(cleaned);
  const hint = normalizePhoneCountryHint(countryHint);
  if (!hasCountryCode && !hint) return null;
  const parsed = parseNormalizedPhoneNumber(cleaned, hint);
  if (!parsed || !parsed.isPossible() || !parsed.isValid()) return null;
  return parsed.number ?? null;
}

/**
 * 统一判断一条号码能否写入公司渠道（`company_contact_channel`）。
 * 明确移动/个人/传呼/语音信箱/高费率一律拦；`FIXED_LINE_OR_MOBILE` 仅在公司上下文且不挨人名时放行；
 * 无法解析、无效或无法确定类型按「宁可不写」拦截。
 */
export function evaluateCompanyChannelPhone(
  rawPhone: string,
  options?: CompanyChannelPhoneCheckOptions,
): CompanyChannelPhoneVerdict {
  const reject = (
    reason: CompanyChannelPhoneRejectReason,
    extra?: {
      readonly e164?: string | null;
      readonly country?: CountryCode | null;
      readonly phoneType?: PhoneNumberType | null;
    },
  ): CompanyChannelPhoneVerdict => {
    if (options?.recordMetrics !== false) {
      recordCompanyChannelPhoneRejection(reason, options?.rejectedCounts, options?.sourcePath);
    }
    return {
      allowed: false,
      reason,
      e164: extra?.e164 ?? null,
      country: extra?.country ?? null,
      phoneType: extra?.phoneType ?? null,
    };
  };

  const cleaned = preparePhoneForParsing(rawPhone);
  if (!cleaned) {
    return reject('invalid_format');
  }

  const hasCountryCode = cleaned.startsWith('+') || MISSING_PLUS_TRUNK_ZERO_RE.test(cleaned);
  const countryHint = normalizePhoneCountryHint(options?.countryHint);
  if (!hasCountryCode && !countryHint) {
    return reject('missing_country_hint');
  }

  const parsed = parseNormalizedPhoneNumber(cleaned, countryHint);

  if (!parsed) {
    return reject('unparseable');
  }

  const phoneType = parsed.getType() ?? null;
  const country = parsed.country ?? null;
  const e164 = parsed.number ?? null;

  const isUkBusinessService =
    phoneType === 'PREMIUM_RATE' && isUkBusinessServiceNumber(country, parsed.nationalNumber);

  if (phoneType && !isUkBusinessService) {
    const blockedReason = REJECTED_PHONE_TYPE_REASONS[phoneType];
    if (blockedReason) {
      return reject(blockedReason, { e164, country, phoneType });
    }
  }

  if (!parsed.isPossible() || !parsed.isValid()) {
    return reject('invalid_number', { e164, country, phoneType });
  }

  if (isUkBusinessService) {
    return {
      allowed: true,
      reason: null,
      e164,
      country,
      phoneType,
    };
  }

  if (phoneType === 'FIXED_LINE_OR_MOBILE') {
    const sourceContext = options?.sourceContext ?? 'unknown';
    if (options?.nearPerson || !CORPORATE_SOURCE_CONTEXTS.has(sourceContext)) {
      return reject('fixed_line_or_mobile', { e164, country, phoneType });
    }
    return {
      allowed: true,
      reason: null,
      e164,
      country,
      phoneType,
    };
  }

  if (!phoneType || !ALLOWED_COMPANY_CHANNEL_PHONE_TYPES.has(phoneType)) {
    return reject('unknown_type', { e164, country, phoneType });
  }

  return {
    allowed: true,
    reason: null,
    e164,
    country,
    phoneType,
  };
}

export function isAllowedCompanyChannelPhone(
  rawPhone: string,
  options?: CompanyChannelPhoneCheckOptions,
): boolean {
  return evaluateCompanyChannelPhone(rawPhone, options).allowed;
}

/**
 * 建议 6 跨空间共享强总机证据集合（仅结构化数据、法定披露页、明确总机标签 3 类强证据允许跨空间共享）。
 */
export const STRONG_CROSS_WORKSPACE_SWITCHBOARD_CONTEXTS: ReadonlySet<CompanyChannelPhoneSourceContext> =
  new Set(['json_ld_org', 'impressum', 'corporate_switchboard_label']);

export type PhoneRoutingRejectReason =
  | 'invalid_format'
  | 'missing_country_hint'
  | 'unparseable'
  | 'invalid_number'
  | 'pager'
  | 'voicemail'
  | 'premium_rate';

export type PhoneRoutingClassification =
  | {
      readonly valid: true;
      readonly rejectReason: null;
      readonly reason: null;
      readonly e164: string;
      readonly country: CountryCode | null;
      readonly libPhoneType: PhoneNumberType | null;
      /** 归一后的展示/保护用 `phone_type`（仅作展示参考与 Step C 加密定级，不决定收不收）。 */
      readonly contactPhoneType: ContactPhoneType;
      readonly phoneType: ContactPhoneType;
      /** Step C：是否满足非手机明文固话性质（`landline`/`toll_free`/`voip`，排除 `mobile` 与 `unknown`）。 */
      readonly plaintextSwitchboardAllowed: boolean;
    }
  | {
      readonly valid: false;
      readonly rejectReason: PhoneRoutingRejectReason;
      readonly reason: PhoneRoutingRejectReason;
      readonly e164: string | null;
      readonly country: CountryCode | null;
      readonly libPhoneType: PhoneNumberType | null;
      readonly contactPhoneType: 'unknown';
      readonly phoneType: 'unknown';
      readonly plaintextSwitchboardAllowed: false;
    };

/**
 * N5 建议 7（Step A 合法性分类，废除按手机/座机类型拒收）：
 *  - 仅拦截格式非法、无国别提示无法解析、无效号段、传呼机、语音信箱与非英企高费率声讯号；
 *  - **绝不因 `MOBILE` / `PERSONAL_NUMBER` / `FIXED_LINE_OR_MOBILE` / `UAN` / `UNKNOWN` 拒收号码**，
 *    交由上层按页面证据路由至「挂人（加密）」「明文公司总机」或「官网公布号码加密栏（公司热线 / 未核实）」。
 */
export function classifyPhoneFactForRouting(
  rawPhone: string,
  options?: {
    readonly countryHint?: string | null;
    readonly explicitPhoneType?: ContactPhoneType | null;
  },
): PhoneRoutingClassification {
  const invalid = (
    rejectReason: PhoneRoutingRejectReason,
    extra?: {
      readonly e164?: string | null;
      readonly country?: CountryCode | null;
      readonly libPhoneType?: PhoneNumberType | null;
    },
  ): PhoneRoutingClassification => ({
    valid: false,
    rejectReason,
    reason: rejectReason,
    e164: extra?.e164 ?? null,
    country: extra?.country ?? null,
    libPhoneType: extra?.libPhoneType ?? null,
    contactPhoneType: 'unknown',
    phoneType: 'unknown',
    plaintextSwitchboardAllowed: false,
  });

  const cleaned = preparePhoneForParsing(rawPhone);
  if (!cleaned) return invalid('invalid_format');

  const hasCountryCode = cleaned.startsWith('+') || MISSING_PLUS_TRUNK_ZERO_RE.test(cleaned);
  const countryHint = normalizePhoneCountryHint(options?.countryHint);
  if (!hasCountryCode && !countryHint) return invalid('missing_country_hint');

  const parsed = parseNormalizedPhoneNumber(cleaned, countryHint);
  if (!parsed) return invalid('unparseable');

  const libPhoneType = parsed.getType() ?? null;
  const country = parsed.country ?? null;
  const e164 = parsed.number ?? null;

  const isUkBusinessService =
    libPhoneType === 'PREMIUM_RATE' && isUkBusinessServiceNumber(country, parsed.nationalNumber);

  if (libPhoneType === 'PAGER') return invalid('pager', { e164, country, libPhoneType });
  if (libPhoneType === 'VOICEMAIL') return invalid('voicemail', { e164, country, libPhoneType });
  if (libPhoneType === 'PREMIUM_RATE' && !isUkBusinessService) {
    return invalid('premium_rate', { e164, country, libPhoneType });
  }
  if (!parsed.isPossible() || !parsed.isValid()) {
    return invalid('invalid_number', { e164, country, libPhoneType });
  }

  let contactPhoneType: ContactPhoneType;
  if (isUkBusinessService) {
    contactPhoneType = 'landline';
  } else if (libPhoneType === 'MOBILE' || libPhoneType === 'PERSONAL_NUMBER') {
    contactPhoneType = 'mobile';
  } else if (libPhoneType === 'FIXED_LINE' || libPhoneType === 'SHARED_COST') {
    contactPhoneType = 'landline';
  } else if (libPhoneType === 'TOLL_FREE') {
    contactPhoneType = 'toll_free';
  } else if (libPhoneType === 'VOIP') {
    contactPhoneType = 'voip';
  } else if (
    options?.explicitPhoneType &&
    options.explicitPhoneType !== 'unknown'
  ) {
    contactPhoneType = options.explicitPhoneType;
  } else if (libPhoneType === 'UAN') {
    contactPhoneType = 'unknown';
  } else {
    contactPhoneType = 'unknown';
  }

  // 若调用方已因显式手机词（Cell/Mobile/Handy/Cel）标为 mobile，则无论号段类型如何均按 mobile 加密保护
  if (options?.explicitPhoneType === 'mobile') {
    contactPhoneType = 'mobile';
  }

  const plaintextSwitchboardAllowed =
    contactPhoneType === 'landline' ||
    contactPhoneType === 'toll_free' ||
    contactPhoneType === 'voip';

  return {
    valid: true,
    rejectReason: null,
    reason: null,
    e164: e164 ?? cleaned,
    country,
    libPhoneType,
    contactPhoneType,
    phoneType: contactPhoneType,
    plaintextSwitchboardAllowed,
  };
}

/**
 * N5 建议 6 跨空间共享硬门禁：
 * 仅允许 3 类强总机证据（`json_ld_org` / `impressum` / `corporate_switchboard_label`）
 * 且 `libphonenumber-js/max` 明确判为非手机、非混编（`FIXED_LINE` / `TOLL_FREE` / `VOIP` / 英企 084/087 服务号）的电话跨空间共享。
 * 普通页脚、页头、悬浮窗、多人共用推断、任何手机号、美加墨混编号段（`FIXED_LINE_OR_MOBILE`）及所有 IM 一律禁止跨空间共享。
 */
export function isStrongCrossWorkspaceSwitchboardPhone(
  rawPhone: string,
  options: {
    readonly countryHint?: string | null;
    readonly sourceContext?: CompanyChannelPhoneSourceContext;
  },
): boolean {
  const ctx = options.sourceContext ?? 'unknown';
  if (!STRONG_CROSS_WORKSPACE_SWITCHBOARD_CONTEXTS.has(ctx)) return false;
  const cleaned = preparePhoneForParsing(rawPhone);
  if (!cleaned) return false;
  const hasCountryCode = cleaned.startsWith('+') || MISSING_PLUS_TRUNK_ZERO_RE.test(cleaned);
  const countryHint = normalizePhoneCountryHint(options.countryHint);
  if (!hasCountryCode && !countryHint) return false;
  const parsed = parseNormalizedPhoneNumber(cleaned, countryHint);
  if (!parsed || !parsed.isPossible() || !parsed.isValid()) return false;
  const libType = parsed.getType() ?? null;
  if (
    libType === 'FIXED_LINE' ||
    libType === 'TOLL_FREE' ||
    libType === 'VOIP' ||
    libType === 'SHARED_COST'
  ) {
    return true;
  }
  return libType === 'PREMIUM_RATE' && isUkBusinessServiceNumber(parsed.country ?? null, parsed.nationalNumber);
}
