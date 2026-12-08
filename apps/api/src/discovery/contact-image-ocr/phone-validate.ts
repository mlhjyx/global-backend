import { parsePhoneNumberFromString, type CountryCode } from 'libphonenumber-js/max';
import {
  evaluateCompanyChannelPhone,
  hasPersonalOrMobilePhoneLabel,
  hasPersonRoleTitle,
  stripBrazilianPostalCodes,
  type CompanyChannelPhoneSourceContext,
} from '../company-channel-phone-guard';
import { resolveCompanyJurisdiction } from '../jurisdiction-resolver';

/**
 * OCR 电话抽取与 `libphonenumber-js/max` 严格校验（M5 防误识）：
 *  - 跳过传真行及行内传真段（覆盖 `Fax`/`Telefax`/`Faks`/`Fx`/`F:`/`F.`/`F.:`/`F +...`）；
 *  - 跳过银行账号、IBAN、BLZ、税号、商业注册号（`Kto`/`Konto`/`BLZ`/`IBAN`/`BIC`/`USt`/`HRB`/`Steuer`/`St.-Nr`/`Sort Code`/`Account No`）；
 *  - 单行带明确电话标签（`Tel`/`Phone`/`Fon`/`T:`）且出现多个号码时，只收紧跟电话标签的号码；
 *  - 仅在数字占主导（≥6 位真实数字且数字占比 ≥75%）的片段里做极保守的 OCR 错字清洗（`O`→`0`、`l`/`I`→`1`）；
 *  - 用 `libphonenumber-js/max` 按公司所在国家校验 `isPossible() && isValid()`、归属国一致、长度与区号合理。
 */

const EMAIL_STRIP_RE = /[A-Za-z0-9._%+-]+\s*@\s*[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;

/** 整行传真：行首出现 Fax/Telefax/Faks/Fx 或缩写 `F:` / `F.` / `F.:` / `F +49...` / `F 0...`。 */
const FAX_LINE_RE =
  /^\s*(?:(?:tele)?(?:fax|faks)\b|fx\b\.?\s*:?|f(?:\.?\s*:|\.\s+|\s+(?=[+0(0-9OlI])))/iu;

/** 行内传真切分点：保留传真标签之前的电话部分（兼容 `T: ... | F: ...`、`Tel.: ... · F.: ...`、`Phone ... F +44...`）。 */
const INLINE_FAX_SPLIT_RE =
  /(?:^|[\s|·•/;,()\-–—])(?:(?:tele)?(?:fax|faks)\b[\s:.\-–—]*|fx\b\.?\s*[:.\-–—]?\s*(?=[+0(0-9OlI])|f(?:\.?\s*:\s*|\.\s+|\s+)(?=[+0(0-9OlI]))/iu;

/** 银行账号、IBAN、BLZ、税号、商事登记号等非电话数字标签（整行或行内切分）。 */
const NON_PHONE_ACCOUNT_OR_TAX_RE =
  /\b(?:kto\.?(?:\s*-?\s*nr\.?)?|konto(?:nummer|\s*-?\s*nr\.?)?|blz|bankleitzahl|iban|bic|swift|ust\.?(?:\s*-?\s*id(?:\s*-?\s*nr\.?)?)?|uid(?:\s*-?\s*nr\.?)?|hrb|hra|steuer(?:nummer|\s*-?\s*nr\.?)?|st\.?\s*-?\s*nr\.?|reg\.?\s*-?\s*nr\.?|registernummer|vat(?:\s*(?:id|no\.?|number))?|sort\s*code|account\s*(?:no\.?|number)|acct\.?\s*(?:no\.?)?|routing\s*(?:no\.?|number))\b/iu;

/** 行首/行内显式公司电话标签（含 `Tel.` / `Telefon` / `Phone` / `Fon` / `T:`；不含手机标签）。 */
const PHONE_LABEL_PREFIX_RE =
  /(?:^|[\s|·•/;,()\-–—])(?:t[eé]l(?:[eé](?:fon|fone|phone|fono))?\.?|phone|fon\.?|hotline|call|t(?:\.?\s*:|\.\s+|\s+(?=[+0(])))\s*[:.\-–—]?\s*/iu;

const PHONE_SPAN_RE =
  /(?:\+|00)?[0-9OlI(][0-9OlI\s()\-./]{5,24}[0-9OlI]/gu;

export interface ValidatedOcrPhone {
  readonly e164: string;
  readonly country: string;
  readonly phoneType: string | null;
  readonly rawMatch: string;
}

function normalizeCountryCode(raw: string | null | undefined): CountryCode | undefined {
  if (!raw) return undefined;
  const upper = raw.trim().toUpperCase();
  if (upper === 'UK' || upper === 'GBR' || upper === 'UNITED KINGDOM') return 'GB';
  if (/^[A-Z]{2}$/u.test(upper)) return upper as CountryCode;
  return undefined;
}

export function resolvePhoneCountryCode(args: {
  country?: string | null;
  companyName?: string;
  companyDomain?: string;
}): CountryCode | undefined {
  const explicit = normalizeCountryCode(args.country);
  if (explicit) return explicit;
  const inferred = resolveCompanyJurisdiction({
    name: args.companyName,
    domain: args.companyDomain,
    country: args.country,
  })?.iso;
  return normalizeCountryCode(inferred);
}

/** 仅在已经明显是数字串（≥6 位真实数字、字母误识占比 ≤25%）的片段里修补 `O`→`0`、`l`/`I`→`1`。 */
function conservativeRepairPhoneSpan(span: string): string | null {
  const alnum = span.replace(/[^0-9A-Za-z]/gu, '');
  if (alnum.length < 7 || alnum.length > 20) return null;
  const digits = alnum.replace(/\D/gu, '');
  if (digits.length < 6) return null;
  if (/[^0-9OlI]/u.test(alnum)) return null;
  if (digits.length / alnum.length < 0.75) return null;
  return span
    .replace(/O/gu, '0')
    .replace(/[lI]/gu, '1')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** 去除明显像日期（2024-05-12 / 12.05.2024）或年份区间的误命中。 */
function looksLikeDateOrNonPhone(raw: string): boolean {
  const trimmed = raw.trim();
  if (/^(?:19|20)\d{2}[-./](?:0?[1-9]|1[0-2])[-./](?:0?[1-9]|[12]\d|3[01])$/u.test(trimmed)) return true;
  if (/^(?:0?[1-9]|[12]\d|3[01])[-./](?:0?[1-9]|1[0-2])[-./](?:19|20)\d{2}$/u.test(trimmed)) return true;
  if (/^(?:19|20)\d{2}\s*[-–—/]\s*(?:19|20)\d{2}$/u.test(trimmed)) return true;
  return false;
}

/**
 * 校验单条候选电话字符串。
 * 返回标准化 E.164 号码；不合法、长度或区号不合理、或与公司所在国家冲突时返回 null。
 */
export function validateOcrPhoneCandidate(
  rawCandidate: string,
  companyCountry?: CountryCode,
  sourceContext: CompanyChannelPhoneSourceContext = 'unknown',
): ValidatedOcrPhone | null {
  if (!rawCandidate || looksLikeDateOrNonPhone(rawCandidate)) return null;
  const repaired = conservativeRepairPhoneSpan(rawCandidate);
  if (!repaired) return null;

  let normalizedInput = repaired.replace(/^00(?=[1-9])/u, '+');
  normalizedInput = normalizedInput.replace(/^(\+\d{1,3})\s*\(0\)\s*/u, '$1 ');
  const isInternational = normalizedInput.startsWith('+');

  if (!isInternational && !companyCountry) return null;

  const parsed = isInternational
    ? parsePhoneNumberFromString(normalizedInput)
    : parsePhoneNumberFromString(normalizedInput, companyCountry);

  if (!parsed) return null;
  if (!parsed.isPossible() || !parsed.isValid()) return null;
  if (!parsed.country) return null;

  if (companyCountry && parsed.country !== companyCountry) {
    return null;
  }

  const verdict = evaluateCompanyChannelPhone(parsed.number, {
    countryHint: companyCountry ?? parsed.country,
    sourceContext,
    sourcePath: 'contact_image_ocr',
  });
  if (!verdict.allowed) {
    return null;
  }

  const e164 = verdict.e164 ?? parsed.number;
  const e164Digits = e164.replace(/\D/gu, '');
  if (e164Digits.length < 8 || e164Digits.length > 15) return null;
  if (parsed.nationalNumber.length < 6) return null;

  return {
    e164,
    country: parsed.country,
    phoneType: verdict.phoneType,
    rawMatch: rawCandidate.trim(),
  };
}

/**
 * 从 OCR 文本中抽取并校验全部有效电话号码（跳过传真/缩写传真、银行账号/IBAN/BLZ/税号/HRB 与日期）。
 */
export function extractAndValidateOcrPhones(
  ocrText: string,
  opts: {
    country?: string | null;
    companyName?: string;
    companyDomain?: string;
    sourceContext?: CompanyChannelPhoneSourceContext;
    maxPhones?: number;
  } = {},
): ValidatedOcrPhone[] {
  if (!ocrText) return [];
  const countryCode = resolvePhoneCountryCode(opts);
  const cap = opts.maxPhones ?? 3;
  const out: ValidatedOcrPhone[] = [];
  const seen = new Set<string>();

  const lines = ocrText.replace(EMAIL_STRIP_RE, ' ').split(/\r?\n/u);
  for (const rawLine of lines) {
    const trimmedLine = rawLine.trim();
    if (!trimmedLine) continue;
    if (FAX_LINE_RE.test(trimmedLine)) continue;

    // 若整行带银行账号/IBAN/BLZ/税号/商事登记号，且不含更靠前的电话标签，直接跳过；
    // 若同时含电话与税号/账号（如 `Tel: +49 ... | USt-IdNr.: ...`），仅截取税号/账号标签之前的片段。
    let segment = trimmedLine;
    const accountMatch = NON_PHONE_ACCOUNT_OR_TAX_RE.exec(segment);
    if (accountMatch) {
      const beforeAccount = segment.slice(0, accountMatch.index).trim();
      if (!beforeAccount || !PHONE_LABEL_PREFIX_RE.test(beforeAccount)) {
        continue;
      }
      segment = beforeAccount;
    }

    // 截断行内传真部分（覆盖 `Fax` / `Telefax` / `Fx` / `F:` / `F.` / `F.:` / `F +...`）
    const faxMatch = INLINE_FAX_SPLIT_RE.exec(segment);
    if (faxMatch) {
      segment = segment.slice(0, faxMatch.index).trim();
    }
    segment = stripBrazilianPostalCodes(segment);
    if (!segment) continue;
    if (hasPersonalOrMobilePhoneLabel(segment) || hasPersonRoleTitle(segment)) continue;

    const labelMatch = PHONE_LABEL_PREFIX_RE.exec(segment);
    // 若本行含明确电话标签（`Tel` / `Phone` / `Fon` / `T:`），从标签之后开始抽取且只收紧跟标签的 1 条号码，
    // 防止同行尾部未加标签的传真号/分机号/账号混入（M5）。
    const scanText = labelMatch ? segment.slice(labelMatch.index + labelMatch[0].length) : segment;
    const lineCap = labelMatch ? 1 : cap;
    let admittedOnLine = 0;

    PHONE_SPAN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PHONE_SPAN_RE.exec(scanText)) !== null) {
      const validated = validateOcrPhoneCandidate(
        match[0]!,
        countryCode,
        opts.sourceContext ?? 'unknown',
      );
      if (!validated) continue;
      if (seen.has(validated.e164)) continue;
      seen.add(validated.e164);
      out.push(validated);
      admittedOnLine += 1;
      if (admittedOnLine >= lineCap || out.length >= cap) break;
    }
    if (out.length >= cap) return out;
  }
  return out;
}
