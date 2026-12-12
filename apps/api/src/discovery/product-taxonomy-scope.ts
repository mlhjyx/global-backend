type ProductTaxonomy = 'cpv' | 'naics';

export function productAnchors(kind: ProductTaxonomy, values: readonly string[]): string[] {
  const pattern = kind === 'cpv' ? /^\d{2,8}$/u : /^\d{2,6}$/u;
  return [...new Set(values.filter(value => typeof value === 'string' && pattern.test(value) && !/^0+$/u.test(value)))];
}

// The first two CPV digits identify a division, including divisions ending in zero.
export const cpvSubtreePrefix = (code: string): string =>
  code.length === 8 ? code.slice(0, 2) + code.slice(2).replace(/0+$/u, '') : code;

export function inProductSubtree(kind: ProductTaxonomy, code: string | null, anchors: readonly string[]): code is string {
  if (typeof code !== 'string' || !(kind === 'cpv' ? /^\d{8}$/u : /^\d{2,6}$/u).test(code)) return false;
  return anchors.some(anchor => code.startsWith(kind === 'cpv' ? cpvSubtreePrefix(anchor) : anchor));
}
