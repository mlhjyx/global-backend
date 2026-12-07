import {
  isSafeBusinessTerm,
  normalizeProvenanceSourceUrl,
  normalizeSingleLineText,
} from './raw-source-provider-normalizer';

const MAX_RAW_TERMS = 50;

/**
 * Products or keywords as Raw stores them (F1 relaxed contract):
 * replaces the legacy 36-word English whitelist with multi-language safe business term cleaning
 * (NFKC, collapse whitespace, strip/drop emails, phones, secrets, HTML/control chars, <=100 chars).
 * Case-insensitive duplicates are dropped; at most 50 terms are kept.
 */
export function keepControlledTerms(terms: readonly unknown[] | undefined): string[] {
  const kept = new Map<string, string>();
  for (const term of terms ?? []) {
    if (kept.size === MAX_RAW_TERMS) break;
    if (typeof term !== 'string') continue;
    const cleaned = normalizeSingleLineText(term);
    if (!cleaned || !isSafeBusinessTerm(cleaned)) continue;
    const key = cleaned.toLowerCase();
    if (!kept.has(key)) kept.set(key, cleaned);
  }
  return [...kept.values()];
}

/** Persist the canonical provenance source page URL (http/https, tracking & session params stripped, sorted query, no fragment). */
export function stableSourcePageUrl(raw: string | undefined): string | undefined {
  if (!raw) return undefined;
  return normalizeProvenanceSourceUrl(raw) ?? undefined;
}
