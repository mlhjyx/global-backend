import { isControlledBusinessTerm, isStableSafeHttpsUrl } from './raw-source-provider-normalizer';

const MAX_RAW_TERMS = 20;

/**
 * Products or keywords as Raw stores them. Raw only accepts terms made entirely of its controlled business
 * vocabulary (`isControlledBusinessTerm`, a data-minimisation control that is not widened here) and rejects
 * the whole record for one other term, so the rest (German product names, "submersible") is dropped here.
 * Words are rejoined with single spaces: "centrifugal-pumps" becomes "centrifugal pumps", and a stray
 * leading or trailing "-" or "_", which the database writer's term check reads as an empty word, goes.
 * Case-insensitive duplicates are dropped; at most 20 terms are kept.
 */
export function keepControlledTerms(terms: readonly unknown[] | undefined): string[] {
  const kept = new Map<string, string>();
  for (const term of terms ?? []) {
    if (kept.size === MAX_RAW_TERMS) break;
    if (typeof term !== 'string') continue;
    const words = term.normalize('NFKC').split(/[\s_-]+/u).filter(Boolean).join(' ');
    const key = words.toLowerCase();
    if (!kept.has(key) && isControlledBusinessTerm(words)) kept.set(key, words);
  }
  return [...kept.values()];
}

/** Persist the stable source page without pagination or tracking parameters. */
export function stableSourcePageUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password) return undefined;
    url.hostname = url.hostname.replace(/\.$/u, '');
    url.search = '';
    url.hash = '';
    const candidate = url.toString();
    return isStableSafeHttpsUrl(candidate) ? candidate : undefined;
  } catch {
    return undefined;
  }
}
