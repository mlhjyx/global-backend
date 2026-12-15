type ProductTaxonomy = 'cpv' | 'naics';

export function productAnchors(kind: ProductTaxonomy, values: readonly string[]): string[] {
  const pattern = kind === 'cpv' ? /^\d{2,8}$/u : /^\d{2,6}$/u;
  return [...new Set(values.filter(value => typeof value === 'string' && pattern.test(value) && !/^0+$/u.test(value)))];
}

// EU Publications Office, eForms cpv_2008_core parentCode:
// divisions keep both digits. Codes with seven significant digits are leaves,
// not parents of the eight-digit siblings under the same six-digit node.
// Explicit partial prefixes are caller-specified search scopes, not padded codes.
export function cpvSubtreePrefix(code: string): string {
  if (code.length !== 8) return code;
  const prefix = code.slice(0, 2) + code.slice(2).replace(/0+$/u, '');
  return prefix.length === 7 ? code : prefix;
}

export function inProductSubtree(kind: ProductTaxonomy, code: string | null, anchors: readonly string[]): code is string {
  if (typeof code !== 'string' || !(kind === 'cpv' ? /^\d{8}$/u : /^\d{2,6}$/u).test(code)) return false;
  return anchors.some(anchor => code.startsWith(kind === 'cpv' ? cpvSubtreePrefix(anchor) : anchor));
}
