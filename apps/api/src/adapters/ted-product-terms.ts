/** TED expert-query values are quoted phrases. Reject unsafe terms individually. */
export function normalizeTedProductTerms(terms: readonly string[]): string[] {
  const result = new Set<string>();
  for (const raw of terms) {
    if (typeof raw !== 'string') continue;
    const term = raw.normalize('NFKC')
      .replace(/[−–﹣]/gu, '-')
      .replace(/(\d)\s*°\s*([CF])\b/giu, '$1 $2')
      .replace(/\s+/gu, ' ').trim();
    if (term.length > 120 || !/\p{Script=Latin}/u.test(term)) continue;
    // A leading minus is allowed only on a number. Never expose query delimiters.
    if (!/^(?:[\p{Script=Latin}\p{N}]|-\d)[\p{Script=Latin}\p{M}\p{N} -]*$/u.test(term)) continue;
    result.add(term);
    if (result.size === 3) break;
  }
  return [...result];
}
