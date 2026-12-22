import { extractModelCodes, extractQuantities } from '../company/claim-evidence-grounding';
import { CPV_SEED } from './cpv-seed';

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

// CPV is a procurement hierarchy, not a list of mutually exclusive products.
// Only use contrasts backed by distinct equipment families. Other nodes
// (including components and related wind-power subtypes) remain undecided.
const searchFamilies = new Map([
  ['42122000', 'liquid-pump'], ['42122130', 'liquid-pump'],
  ['42123000', 'compressor'], ['42511110', 'heat-pump'],
  ['09331000', 'pv-module'], ['09331200', 'pv-module'],
]);

// A complete catalogue label takes precedence over a shorter embedded
// noun (for example, parts of heat pumps are not complete heat pumps).
const exactLabels = new Map(CPV_SEED.flatMap(({ code, en, de, zh }) =>
  [en, de, zh].flatMap((word) => word ? [[word.toLowerCase(), code] as const] : []),
));

// Take only an original technical token from the seller's confirmed name.
// Avoid promoting a leading grade or descriptive adjective to a SKU.
export function productCode(product: string): string | undefined {
  const words = product.split(/\s+/u).map((word) => word.replace(/^[（(]|[）),;]$/gu, ''));
  const numeric = words.find((word) => /^[A-Za-z0-9-]+$/u.test(word) &&
    (extractModelCodes(word).size > 0 || /^\d{2,6}-[A-Z]{1,4}$/u.test(word)));
  if (numeric) return numeric;
  const last = words.at(-1);
  return last && /^[A-Z]{2,4}(?:-[A-Z]{2,4}){1,2}$/u.test(last) ? last : undefined;
}

function searchFamily(term: string): string | undefined {
  // Strip trailing specifications only on the comparison copy. A technical
  // name may carry both parenthesized details and a separate model number.
  let stem = term.normalize('NFKC').trim();
  while (stem) {
    const plain = stem.replace(/\s*\([^()]*\)$/u, '').trimEnd();
    if (plain !== stem) {
      stem = plain;
      continue;
    }
    const last = /\s+(\S+)$/u.exec(stem);
    if (!last || (productCode(last[1]) !== last[1] &&
        !extractQuantities(last[1]).some((q) => q.raw === last[1]))) break;
    stem = stem.slice(0, last.index);
  }
  const text = stem.toLowerCase().replace(/[-‐‑–]+/gu, ' ').replace(/\s+/gu, ' ');
  // The trailing name in a component's application describes its host.
  if (/\b(?:for|of|für|von)\b/u.test(text)) return undefined;
  const code = exactLabels.get(text);
  if (code) return searchFamilies.get(code);
  // Do not infer a family from a single generic noun inside a composite
  // name. These forms identify the equipment, not a replacement part.
  if (/(?:\bheat pumps?|wärme ?pumpen?|热泵)$/u.test(text)) return 'heat-pump';
  if (/(?:\b(?:centrifugal|water|liquid|process|hydraulic) pumps?|(?:kreisel|wasser|prozess|hydraulik) ?pumpen?|(?:离心|水|液压|流程|工业|不锈钢|化工|隔膜)泵)$/u.test(text)) return 'liquid-pump';
  if (/(?:\bcompressors?|kompressor(?:en)?|压缩机|空压机)$/u.test(text)) return 'compressor';
  if (/(?:\b(?:pv|solar|photovoltaic) (?:modules?|panels?)|photovoltaik ?module?|solar ?paneele?|光伏(?:组件|板)|太阳能电池板)$/u.test(text)) return 'pv-module';
  return undefined;
}

/** Unknown products neither invalidate a useful term nor cancel an established
 * conflict. A different explicitly matching product can justify a shared alias. */
export function conflictingSearchCategory(product: string | readonly string[], term: string): boolean {
  const proposed = searchFamily(term);
  if (!proposed) return false;
  const products = typeof product === 'string' ? [product] : product;
  const known = products.map(searchFamily).filter(Boolean);
  return known.length > 0 && !known.includes(proposed);
}
