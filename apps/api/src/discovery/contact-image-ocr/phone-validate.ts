import { parsePhoneNumberFromString, type CountryCode, type NumberType } from 'libphonenumber-js/max';
import { resolveCompanyJurisdiction } from '../jurisdiction-resolver';

/**
 * OCR 电话抽取与 `libphonenumber-js/max` 严格校验（防误识）：
 *  - 跳过明确标注 Fax / Telefax 的传真行；
 *  - 仅在数字占主导（≥6 位真实数字且数字占比 ≥75%）的电话片段里做极保守的 OCR 错字清洗
 *    （`(O)`/`O`→`0`、`l`/`I`→`1`），绝不对随机文本臆造号码；
 *  - 用 `libphonenumber-js/max` 按公司所在国家校验 `isPossible() && isValid()`、区号/长度合法、
 *    归属国一致（已知公司国别时拦截 `+49` 误识为 `+48` 等错国号）、并剔除高费率/短号/紧急号。
 */

const EMAIL_STRIP_RE = /[A-Za-z0-9._%+-]+\s*@\s*[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu;
const FAX_LINE_RE = /^\s*(?:tele)?(?:fax|faks)\b/iu;
const INLINE_FAX_SPLIT_RE = /\b(?:tele)?(?:fax|faks)\b[\s:.-]*/iu;

const PHONE_SPAN_RE =
  /(?:\+|00)?[0-9OlI(][0-9OlI\s()\-./]{5,24}[0-9OlI]/gu;

const DISALLOWED_PHONE_TYPES: ReadonlySet<NumberType> = new Set([
  'PREMIUM_RATE',
  'PAGER',
  'VOICEMAIL',
  'SHARED_COST',
]);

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
  // 除了 O/l/I 之外不允许其他字母混入
  if (/[^0-9OlI]/u.test(alnum)) return null;
  if (digits.length / alnum.length < 0.75) return null;
  return span
    .replace(/O/gu, '0')
    .replace(/[lI]/gu, '1')
    .replace(/\s+/gu, ' ')
    .trim();
}

/** 去除明显像日期（2024-05-12 / 12.05.2024）或邮编片段的误命中。 */
function looksLikeDateOrNonPhone(raw: string): boolean {
  const trimmed = raw.trim();
  if (/^(?:19|20)\d{2}[-./](?:0?[1-9]|1[0-2])[-./](?:0?[1-9]|[12]\d|3[01])$/u.test(trimmed)) return true;
  if (/^(?:0?[1-9]|[12]\d|3[01])[-./](?:0?[1-9]|1[0-2])[-./](?:19|20)\d{2}$/u.test(trimmed)) return true;
  // 纯 8 位连续年份组合（如 20212026）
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
): ValidatedOcrPhone | null {
  if (!rawCandidate || looksLikeDateOrNonPhone(rawCandidate)) return null;
  const repaired = conservativeRepairPhoneSpan(rawCandidate);
  if (!repaired) return null;

  // 处理国际前缀 `00` → `+`（例如 `0049 89 1234567`），以及 `+49 (0) 89 ...`
  let normalizedInput = repaired.replace(/^00(?=[1-9])/u, '+');
  normalizedInput = normalizedInput.replace(/^(\+\d{1,3})\s*\(0\)\s*/u, '$1 ');
  const isInternational = normalizedInput.startsWith('+');

  // 国家未知时拒绝国内号（无法验证区号与长度是否合理）
  if (!isInternational && !companyCountry) return null;

  const parsed = isInternational
    ? parsePhoneNumberFromString(normalizedInput)
    : parsePhoneNumberFromString(normalizedInput, companyCountry);

  if (!parsed) return null;
  if (!parsed.isPossible() || !parsed.isValid()) return null;
  if (!parsed.country) return null;

  // 已知公司所在国家时，强制校验归属国一致（防 `+49` 错认 `+48` 等跨国错拨）。
  if (companyCountry && parsed.country !== companyCountry) {
    return null;
  }

  const phoneType = parsed.getType() ?? null;
  if (phoneType && DISALLOWED_PHONE_TYPES.has(phoneType)) {
    return null;
  }

  const e164 = parsed.number;
  const e164Digits = e164.replace(/\D/gu, '');
  if (e164Digits.length < 8 || e164Digits.length > 15) return null;
  if (parsed.nationalNumber.length < 6) return null;

  return {
    e164,
    country: parsed.country,
    phoneType,
    rawMatch: rawCandidate.trim(),
  };
}

/**
 * 从 OCR 文本中抽取并校验全部有效电话号码（跳过传真行、邮箱与日期）。
 */
export function extractAndValidateOcrPhones(
  ocrText: string,
  opts: {
    country?: string | null;
    companyName?: string;
    companyDomain?: string;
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
    if (!rawLine.trim()) continue;
    if (FAX_LINE_RE.test(rawLine)) continue;
    // 若同一行前半是 Tel、后半是 Fax（如 `Tel: +49 89 123456 | Fax: +49 89 123457`），只保留 Fax 之前。
    const lineBeforeFax = rawLine.split(INLINE_FAX_SPLIT_RE, 1)[0] ?? '';
    PHONE_SPAN_RE.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = PHONE_SPAN_RE.exec(lineBeforeFax)) !== null) {
      const validated = validateOcrPhoneCandidate(match[0]!, countryCode);
      if (!validated) continue;
      if (seen.has(validated.e164)) continue;
      seen.add(validated.e164);
      out.push(validated);
      if (out.length >= cap) return out;
    }
  }
  return out;
}
