import { sanitizeSearchProviderUrl } from '../adapters/search-providers';
import { stripHtml } from '../adapters/html-visible-text';
import { durableTitle, isDurableText, isPersonProfileUrl } from './durable-text';

export const SOCIAL_CONTEXT_MAX_CHARS = 240;
export const SOCIAL_MAX_HIGHLIGHTS = 3;
const MAX_RAW_CONTEXT_CHARS = 4096;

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
