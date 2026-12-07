import { sanitizeSearchProviderUrl } from '../adapters/search-providers';
import { stripHtml } from '../adapters/html-visible-text';
import { durableTitle, isDurableText, isPersonProfileUrl } from './durable-text';

export const SOCIAL_CONTEXT_MAX_CHARS = 240;
export const SOCIAL_MAX_HIGHLIGHTS = 3;
const MAX_RAW_CONTEXT_CHARS = 4096;

const ATTRIBUTION_CONTACT_EMAIL =
  /[\p{L}\p{N}._%+'-]{1,64} *(?:@|%40|\[at\]|\(at\)|\{at\}) *[\p{L}\p{N}-]{1,63}(?: *(?:\.|%2e|\[dot\]|\(dot\)|\{dot\}) *[\p{L}\p{N}-]{1,63}){1,8}/giu;
const ATTRIBUTION_OBFUSCATED_EMAIL =
  /[\p{L}\p{N}._%+'-]{1,64} +(?:at|ät) +[\p{L}\p{N}-]{1,63}(?: +(?:dot|punkt) +[\p{L}\p{N}-]{1,63}){1,8}/giu;
const ATTRIBUTION_CONTACT_PHONE =
  /(?<![\p{L}\p{N}])(?:\+ *|\()?\p{Nd}[\p{Nd} ()./‐‑‒–—-]{5,35}\p{Nd}(?: *(?:ext(?:ension)?\.?|x|#) *\p{Nd}{1,6})?(?!\p{Nd})/giu;
const ATTRIBUTION_YEAR_RANGE = /^\(?(?:19|20)\d{2} *[-–—] *(?:19|20)\d{2}$/u;

/**
 * B2（PR-3）：仅用于社媒归因评分（`scoreSocialAttribution`）前置脱敏，
 * 还原归因模型原先校准时的「无邮箱/无电话」输入分布，避免摘要里的公司域邮箱把别家公司的同名人误翻成 ACCEPTED。
 * 归因通过后再从 `redactSocialSearchText` 保留下来的明文摘要里提取联系方式。
 */
export function stripSocialContactChannels(raw: string): string {
  return raw
    .replace(ATTRIBUTION_CONTACT_EMAIL, '[redacted]')
    .replace(ATTRIBUTION_OBFUSCATED_EMAIL, '[redacted]')
    .replace(ATTRIBUTION_CONTACT_PHONE, (value) =>
      ATTRIBUTION_YEAR_RANGE.test(value) || (value.match(/\p{Nd}/gu)?.length ?? 0) < 7
        ? value
        : '[redacted]',
    );
}

/**
 * 清洗社媒搜索结果标题/摘要/高亮（PR-3）：
 * 保留公开的邮箱与电话供下游 `social_presence` 解析，不再把它们抹成 `[redacted]`；
 * 仍做 HTML 剥离、NFKC/NFC 归一、不可见控制符清理与外链截断（历史回执里的 `[redacted]`
 * 仍满足幂等重放检验）。日志与通用证据脱敏仍由 `pii-scrub.ts` / `evidence-ref.ts` 独立负责。
 */
function cleanSearchText(raw: string): string {
  return stripHtml(raw.replace(/&commat;/giu, '@'))
    .normalize('NFKC')
    .replace(/\p{Cf}/gu, '')
    .replace(/\s+/gu, ' ')
    .replace(/https?:\/\/[^\s<>"']+/giu, '[redacted]')
    .trim();
}

/** Normalize social search context while preserving public contact channels for downstream parsing. */
export function redactSocialSearchText(raw: unknown, maxChars = SOCIAL_CONTEXT_MAX_CHARS): string | undefined {
  if (typeof raw !== 'string' || raw.length > MAX_RAW_CONTEXT_CHARS) return undefined;
  const bounded = durableTitle(cleanSearchText(raw), maxChars)?.trim();
  // Drop a fragment if truncation or another decoding pass changes its meaning at readback.
  return bounded && cleanSearchText(bounded) === bounded ? bounded : undefined;
}

export function redactSocialSearchHighlights(raw: unknown): string[] | undefined {
  if (!Array.isArray(raw)) return undefined;
  const highlights = raw.slice(0, SOCIAL_MAX_HIGHLIGHTS)
    .map((entry) => redactSocialSearchText(entry))
    .filter((entry) => entry !== undefined);
  return highlights.length > 0 ? highlights : undefined;
}

/** Keep the profile locator only. Query, fragments and embedded contact paths are outside the contract. */
export function normalizeSocialProfileUrl(raw: unknown): string | null {
  const safe = sanitizeSearchProviderUrl(raw);
  if (!safe || !isDurableText(safe) || !isPersonProfileUrl(safe)) return null;
  const url = new URL(safe);
  if (url.port) return null;
  try {
    const path = decodeURIComponent(url.pathname);
    if (!/^\/(?:in|pub|profile)\/[\p{L}\p{M}\p{N}._~-]+(?:\/[\p{L}\p{M}\p{N}._~-]+)*\/?$/iu.test(path)) return null;
  } catch {
    return null;
  }
  url.search = '';
  url.hash = '';
  return url.toString();
}
