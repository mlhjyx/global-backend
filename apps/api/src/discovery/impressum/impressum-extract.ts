/**
 * A1（2026-11-08）：Impressum/legal 页挖掘的确定性抽取原语。纯函数、无 IO、无 LLM——
 * 每个抽出的邮箱/电话都能在源页上原样（或经公开算法可逆地）找到，无幻觉面。
 *
 * 覆盖形态：
 * - Cloudflare 邮箱混淆（`data-cfemail` / `email-protection#<hex>`）与本地文本/HTML 实体混淆：
 *   统一复用共用反混淆模块 {@link ../email-deobfuscation}（2026-12-07 产品决定）；
 * - schema.org JSON-LD（Organization/contactPoint 的 email/telephone；Person 子树整体跳过——
 *   具名个人的联系方式只走联系人层，公司层闸门与 A4 一致）；
 * - 电话归一（幂等唯一键需要：+49 (0)89 → +4989；无 + 的按站点国别补全）。
 */

const EMAIL_SHAPE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/u;

export { decodeHtmlEntities, stripHtml } from '../../adapters/html-visible-text';
export {
  decodeCfEmail,
  decodeObfuscatedEmails,
  extractCfEmails,
  extractDeobfuscatedEmailsFromHtml,
  restoreCfEmailsInText,
} from '../email-deobfuscation';
import { decodeHtmlEntities } from '../../adapters/html-visible-text';
import { normalizePhoneBaseForParsing } from '../company-channel-phone-guard';
import { decodeObfuscatedEmails, normalizeCandidateEmail } from '../email-deobfuscation';

export interface JsonLdContacts {
  emails: string[];
  phones: string[];
}

/** schema.org JSON-LD 的组织级联系方式。Person 子树（含 employee、founder…）整体跳过。 */
export function extractJsonLdContacts(html: string): JsonLdContacts {
  const emails = new Set<string>();
  const phones = new Set<string>();
  const scriptRe = /<script[^>]+type\s*=\s*["']application\/ld\+json["'][^>]*>([\s\S]*?)<\/script>/giu;
  for (const match of html.matchAll(scriptRe)) {
    let doc: unknown;
    try {
      doc = JSON.parse(match[1] ?? '');
    } catch {
      continue; // 页面里的坏 JSON-LD 很常见，不能影响其它块。
    }
    walkJsonLd(doc, emails, phones);
  }
  return { emails: [...emails], phones: [...phones] };
}

function isPersonType(type: unknown): boolean {
  const isPerson = (value: unknown): boolean =>
    value === 'Person' || (typeof value === 'string' && /(^|[:/#])Person$/u.test(value));
  return isPerson(type) || (Array.isArray(type) && type.some(isPerson));
}

function walkJsonLd(node: unknown, emails: Set<string>, phones: Set<string>): void {
  if (Array.isArray(node)) {
    for (const item of node) walkJsonLd(item, emails, phones);
    return;
  }
  if (!node || typeof node !== 'object') return;
  const obj = node as Record<string, unknown>;
  if (isPersonType(obj['@type'])) return; // 具名人条目（含其 email/telephone）不进公司级结果
  const rawEmail = obj['email'];
  const emailCandidates =
    typeof rawEmail === 'string'
      ? [rawEmail]
      : Array.isArray(rawEmail)
        ? rawEmail.filter((item): item is string => typeof item === 'string')
        : [];
  for (const candidate of emailCandidates) {
    const decoded = decodeHtmlEntities(candidate).trim().replace(/^mailto:\s*/iu, '').split(/[?#]/u, 1)[0] ?? '';
    const value = decoded.trim().toLowerCase();
    if (EMAIL_SHAPE.test(value)) {
      const normalized = normalizeCandidateEmail(value);
      if (normalized) emails.add(normalized);
    } else {
      for (const obf of decodeObfuscatedEmails(decoded, 4)) emails.add(obf);
    }
  }
  const telephone = obj['telephone'];
  if (typeof telephone === 'string' && telephone.trim()) phones.add(telephone.trim());
  for (const [key, value] of Object.entries(obj)) {
    if (key === '@context') continue;
    walkJsonLd(value, emails, phones);
  }
}

const DEFAULT_DIAL: Record<'DE' | 'AT' | 'CH', string> = { DE: '49', AT: '43', CH: '41' };

/**
 * 电话归一（幂等唯一键用）：只留数字与首位 `+`；`+49 (0)89 …` 去掉国别后的主干 0；
 * 无 `+` 的按站点国别补全——`089/1234567`（country='DE'）→ `+49891234567`。
 * 未给出可补全国别（DE/AT/CH）时，只接受带 `+` 的号码（不做国别猜测）。
 * 位数不在 7–15 之间返回 null。
 */
export function normalizePhone(raw: string, country?: 'DE' | 'AT' | 'CH'): string | null {
  let base = normalizePhoneBaseForParsing(raw);
  // 缺 `+` 但带国内主干 `(0)` 的国际写法（如 `49 (0) 821 / 46046-36`）统一转成 `+<CC> <rest>`，绝不再叠加站点国家码
  const missingPlusTrunk = /^([1-9]\d{0,2})[\s.\-–—/]*\(\s*0\s*\)[\s.\-–—/]*(.+)$/u.exec(base);
  if (missingPlusTrunk && missingPlusTrunk[1] !== '39' && missingPlusTrunk[1] !== '378') {
    base = `+${missingPlusTrunk[1]!} ${missingPlusTrunk[2]!}`;
  }
  const cleaned = base.replace(/[^\d+]/gu, '');
  if (!cleaned) return null;
  let value: string;
  if (cleaned.startsWith('+')) {
    // `+` 只在首位有效；`++49`/`+49+89` 这类脏值把后续 `+` 去掉。
    value = `+${cleaned.slice(1).replace(/\+/gu, '')}`;
    // 国别后的主干 0：`+49 (0) 0493…` 连续多个 0 也全部剥掉（幂等归一，同号只有一个唯一键）。
    value = value.replace(/^(\+4[391])0+(?=\d)/u, '$1');
    if (!/^\+[1-9]\d*$/u.test(value)) return null; // `+0…`/全零/空号不是国际号
  } else {
    if (!/^\d+$/u.test(cleaned)) return null; // `+` 出现在中间 = 脏值
    if (country && /^0\d+$/u.test(cleaned)) {
      value = `+${DEFAULT_DIAL[country]}${cleaned.replace(/^0+/u, '')}`;
    } else if (country && cleaned.length >= 7) {
      value = `+${DEFAULT_DIAL[country]}${cleaned}`;
    } else {
      return null;
    }
  }
  const digits = value.replace(/\D/gu, '');
  if (digits.length < 7 || digits.length > 15) return null;
  return value;
}
