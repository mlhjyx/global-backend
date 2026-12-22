import { createHash } from 'node:crypto';
import { isISO8601 } from 'class-validator';
import { parseHTML } from 'linkedom';
import { publicEvidencePageTitle, publicEvidenceSourceUrl } from '../../adapters/page-evidence-blocks';
import { isCompanyWebsiteEvidenceUrl } from '../../adapters/same-site-redirect';
import { hasWhitelistPersonNameEvidence } from '../../common/person-name-evidence';
import { hasPersonRoleTitle } from '../company-channel-phone-guard';
import {
  isSafeBusinessText, RAW_PAYLOAD_MAX_ARRAY_LENGTH, RAW_PAYLOAD_MAX_DEPTH,
  RAW_PAYLOAD_MAX_NODES, RAW_PAYLOAD_MAX_OBJECT_KEYS,
} from '../raw-source-field-contract';
import { isStableSafeHttpsUrl } from '../raw-source-provider-normalizer';

interface Measurement {
  name?: string;
  value?: string | number;
  minValue?: number;
  maxValue?: number;
  unitCode?: string;
  unitText?: string;
}

interface Property extends Measurement {
  pointer: string;
  name: string;
  valueReference?: string | Measurement;
}

/** Untrusted page declarations for follow-up only. Site agreement does not verify identity. */
export interface OfferEvidence {
  sourceUrl: string;
  sourceHash: string;
  /** Zero-based index among JSON-LD scripts. Pointers are relative to this script. */
  script: number;
  offerPointer: string;
  productPointer: string;
  seller: PartyHint;
  offeredBy?: PartyHint;
  offerTerms?: Terms;
  action: 'Sell' | 'LeaseOut' | 'unknown';
  product: { name?: string; model?: string; sku?: string; properties: Property[]; terms?: Terms };
}

type Fields = Record<string, unknown>;
type Entry = { data: Fields; pointer: string };
const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const record = (v: unknown): v is Fields => !!v && typeof v === 'object' && !Array.isArray(v);
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [v];
const child = (path: string, v: unknown, i: number) => Array.isArray(v) ? path + '/' + i : path;

type PartyHint = { site: 'same_site' | 'third_party' | 'unknown'; pointer?: string; identityHash?: string };
const dateFields = ['validFrom', 'validThrough', 'availabilityStarts', 'availabilityEnds', 'priceValidUntil'] as const;
type Terms = Partial<Record<typeof dateFields[number], string>> & {
  availability?: string;
  itemCondition?: string;
  isAccessoryOrSparePartFor?: true | 'unknown';
  isConsumableFor?: true | 'unknown';
  hasAddOn?: true | 'unknown';
  requiresBaseOffer?: true;
  otherRestrictions?: true;
};
const availability = new Set(['BackOrder', 'Discontinued', 'InStock', 'InStoreOnly', 'LimitedAvailability',
  'MadeToOrder', 'OnlineOnly', 'OutOfStock', 'PreOrder', 'PreSale', 'Reserved', 'SoldOut']);
const conditions = new Set(['DamagedCondition', 'NewCondition', 'RefurbishedCondition', 'UsedCondition']);
function enumValue(raw: unknown, allowed: Set<string>): string {
  const value = record(raw) && Object.keys(raw).length === 1 ? raw['@id'] : raw;
  const key = typeof value === 'string' ? value.replace(/^https?:\/\/schema\.org\//u, '') : '';
  return allowed.has(key) ? key : 'unknown';
}

// A recent fetch cannot renew an expired offer. Keep the original scopes
// separate, including price-only dates. Never assign a timezone to a local date.
function terms(data: Fields, requiresBaseOffer = false): Terms | undefined {
  const result: Terms = {};
  for (const key of dateFields) {
    const v = data[key];
    if (v !== undefined) result[key] = typeof v === 'string' && v.length <= 40 &&
      /^\d{4}-\d\d-\d\d(?:T[\d:.+Z-]+)?$/u.test(v) && isISO8601(v, { strict: true, strictSeparator: true }) ? v : 'unknown';
  }
  if (data.availability !== undefined) result.availability = enumValue(data.availability, availability);
  if (data.itemCondition !== undefined) result.itemCondition = enumValue(data.itemCondition, conditions);
  if (data.isAccessoryOrSparePartFor !== undefined) {
    result.isAccessoryOrSparePartFor = list(data.isAccessoryOrSparePartFor).some(record) ? true : 'unknown';
  }
  if (data.isConsumableFor !== undefined) {
    result.isConsumableFor = list(data.isConsumableFor).some(record) ? true : 'unknown';
  }
  if (data.addOn !== undefined) {
    result.hasAddOn = list(data.addOn).some(record) ? true : 'unknown';
  }
  if (requiresBaseOffer) result.requiresBaseOffer = true;
  // Do not copy third-party places, customer identifiers or price details.
  if (['eligibleRegion', 'ineligibleRegion', 'eligibleCustomerType', 'eligibleQuantity', 'eligibleDuration',
    'validForMemberTier', 'availableAtOrFrom', 'areaServed', 'eligibleTransactionVolume', 'priceSpecification'].some(k => Object.hasOwn(data, k))) {
    result.otherRestrictions = true;
  }
  return Object.keys(result).length ? result : undefined;
}

const currencies = new Set(Intl.supportedValuesOf('currency'));
const UNSAFE = /\b(?:contact|person|phone|tel|email|mobile|fax|whatsapp|price|pricing|msrp|usd|eur|gbp|rmb|cny|token|prompt|ignore|disregard|instructions?|verdict|assistant|chatgpt|override|output fit)\b|联系人|电话|邮箱|价格|单价|报价|忽略|指令|提示词|(?:^|[\p{L}\d])\.[\p{L}]{2,}|\/\//iu;

// Currency codes overlap ordinary words. Only use them as price signals
// in units, standalone values or adjacent to an amount, never a distant model number.
function monetary(v: string, unit: boolean): boolean {
  for (const token of v.matchAll(/[a-z]+/giu)) {
    if (token[0].length !== 3 || !currencies.has(token[0].toUpperCase())) continue;
    if (unit || token[0] === v || /\d\s*$/u.test(v.slice(0, token.index)) ||
        /^\s*(?:\d|\/)/u.test(v.slice(token.index + token[0].length))) return true;
  }
  return false;
}

function label(v: unknown, unit = false): v is string {
  return isSafeBusinessText(v, 96, 384) && /^[\p{L}\p{M}\p{N} .,+%/()°&_'’–-]+$/u.test(v) &&
    !UNSAFE.test(v) && !monetary(v, unit) &&
    publicEvidencePageTitle(v) === v && !hasPersonRoleTitle(v) &&
    !hasWhitelistPersonNameEvidence(v);
}

function numeric(v: unknown): v is number {
  return typeof v === 'number' && Number.isFinite(v) && Math.abs(v) < 1_000_000 && isSafeBusinessText(String(v), 24, 24);
}

// An unusable unit or condition invalidates the measurement. Never strip a qualifier
// and present the remaining number as an unconditional declaration.
function measurement(data: Fields): Measurement | undefined {
  const result: Measurement = {};
  for (const key of ['name', 'unitText', 'unitCode'] as const) {
    const field = data[key];
    if (field === undefined) continue;
    if (!label(field, key !== 'name')) return;
    result[key] = field;
  }
  const { value, minValue, maxValue } = data;
  if (value !== undefined) {
    if (minValue !== undefined || maxValue !== undefined || (!numeric(value) && !label(value))) return;
    result.value = value;
  } else {
    if (minValue === undefined && maxValue === undefined) return;
    if (minValue !== undefined && !numeric(minValue)) return;
    if (maxValue !== undefined && !numeric(maxValue)) return;
    if (minValue !== undefined && maxValue !== undefined && minValue > maxValue) return;
    if (minValue !== undefined) result.minValue = minValue;
    if (maxValue !== undefined) result.maxValue = maxValue;
  }
  return result;
}

function property(data: Fields, pointer: string): Property | undefined {
  if (data['@type'] !== 'PropertyValue' || data['@id'] !== undefined) return;
  const m = measurement(data);
  if (!m?.name) return;
  const basis = data.valueReference;
  const field: Property = { ...m, name: m.name, pointer };
  if (basis === undefined) return field;
  if (label(basis)) return { ...field, valueReference: basis };
  if (!record(basis) || (basis['@type'] !== 'QuantitativeValue' && basis['@type'] !== 'PropertyValue') ||
      basis['@id'] !== undefined || basis.valueReference !== undefined) return;
  const condition = measurement(basis);
  if (condition) return { ...field, valueReference: condition };
}

const canonicalLabel = (s: string) => s.normalize('NFKC').trim().replace(/\s+/gu, ' ').toLowerCase();

function attributes(product: Entry): Property[] {
  const raw = product.data.additionalProperty;
  const fields: Property[] = [];
  const seen = new Map<string, Set<string | undefined>>();
  const disputed = new Set<string>();
  for (const [i, data] of list(raw).entries()) {
    if (!record(data) || typeof data.name !== 'string') continue;
    // Group before filtering. Losing a malformed sibling must not make
    // an ambiguous reading appear to be the only value for this property.
    const name = canonicalLabel(data.name);
    const field = property(data, child(product.pointer + '/additionalProperty', raw, i));
    if (!field) {
      disputed.add(name);
      continue;
    }
    const bases = seen.get(name) ?? new Set<string | undefined>();
    const key = JSON.stringify(field.valueReference, (k, v) =>
      typeof v === 'string' && k !== 'unitText' && k !== 'unitCode' ? canonicalLabel(v) : v);
    if (bases.has(key) || bases.has(undefined) || (bases.size && key === undefined)) disputed.add(name);
    bases.add(key);
    seen.set(name, bases);
    fields.push(field);
  }
  return fields.filter(field => !disputed.has(canonicalLabel(field.name)));
}

function action(v: unknown): OfferEvidence['action'] {
  const id = record(v) && Object.keys(v).length === 1 ? v['@id'] : v;
  if (typeof id !== 'string') return 'unknown';
  if (/^(?:https?:\/\/purl\.org\/goodrelations\/v1#)?Sell$/u.test(id)) return 'Sell';
  if (/^(?:https?:\/\/purl\.org\/goodrelations\/v1#)?LeaseOut$/u.test(id)) return 'LeaseOut';
  return 'unknown';
}

function identifier(v: unknown, source: string): string | undefined {
  if (typeof v !== 'string' || v.length > 1024 || !/^(?:#[\w.-]+$|https?:\/\/)/u.test(v) ||
      /[\s\\?@]/u.test(v) || !isSafeBusinessText(v, 1024, 2048)) return;
  const url = URL.parse(v, source);
  if (!url || url.port || (url.hash && !/^#[\w.-]+$/u.test(url.hash)) || !publicEvidenceSourceUrl(url.href)) return;
  return url.href;
}

function sellerHint(seller: Entry | undefined, source: string): OfferEvidence['seller'] {
  const unknown = { site: 'unknown' } as const;
  if (!seller) return unknown;
  const { data, pointer } = seller;
  const id = identifier(data['@id'], source);
  if (id && !id.startsWith('https://')) return unknown;
  const url = typeof data.url === 'string' && data.url.startsWith('https://') ? identifier(data.url, source) : undefined;
  if (data.url !== undefined && !url) return unknown;
  if (!id && !url) return unknown;
  const absoluteId = id && !String(data['@id']).startsWith('#') ? id : undefined;
  if (absoluteId && url && !isCompanyWebsiteEvidenceUrl(absoluteId, url)) return unknown;
  const location = url ?? absoluteId;
  return {
    site: !location ? 'unknown' : isCompanyWebsiteEvidenceUrl(location, source) ? 'same_site' : 'third_party',
    pointer, identityHash: digest(JSON.stringify([id, url])),
  };
}

// Only root declarations and a flat @graph are reference targets. No context loading,
// schema aliases, base changes, nested contexts, or joining nodes between scripts.
function declarations(raw: string, source: string, ids: Set<string>, repeated: Set<string>, addOns: Set<string>, limit: { budgetLimited: boolean }): Entry[] {
  const root: unknown = JSON.parse(raw);
  const entries: Entry[] = [];
  let nodes = 0;
  let keys = 0;
  const scan = (v: unknown, depth: number): boolean => {
    if (++nodes > RAW_PAYLOAD_MAX_NODES || depth > RAW_PAYLOAD_MAX_DEPTH ||
        (Array.isArray(v) && v.length > RAW_PAYLOAD_MAX_ARRAY_LENGTH)) {
      limit.budgetLimited = true;
      return false;
    }
    if (Array.isArray(v)) return v.every(item => !Array.isArray(item) && scan(item, depth));
    if (!record(v)) return true;
    Object.setPrototypeOf(v, null);
    const fields = Object.keys(v);
    keys += fields.length;
    if (fields.length > RAW_PAYLOAD_MAX_OBJECT_KEYS) {
      limit.budgetLimited = true;
      return false;
    }
    const top = depth === 0;
    if (top && !(typeof v['@context'] === 'string' && /^https?:\/\/schema\.org\/?$/u.test(v['@context']))) return false;
    // A referenced add-on may appear earlier in the same graph as a root
    // Offer. Keep its dependency even if the base product cannot be shown.
    if (v['@type'] === 'Offer' && v.addOn !== undefined) {
      for (const extra of list(v.addOn)) {
        const reference = identifier(record(extra) ? extra['@id'] : extra, source);
        if (reference) addOns.add(reference);
      }
    }
    const id = identifier(v['@id'], source);
    if (id && fields.length > 1) {
      if (ids.has(id)) repeated.add(id);
      ids.add(id);
    }
    return fields.every(k => (!k.startsWith('@') || k === '@type' || k === '@id' || (top && (k === '@context' || k === '@graph'))) &&
      scan(v[k], depth + 1));
  };
  if (!scan(root, 0)) return [];
  // JSON.parse keeps the last duplicate key. Count separators outside JSON strings
  // after syntax validation to reject any lost declaration, including escaped keys.
  if (raw.replace(/"(?:[^"\\]|\\.)*"/gu, '').split(':').length - 1 !== keys) return [];
  list(root).forEach((data, i) => {
    if (!record(data)) return;
    const pointer = child('', root, i);
    if (Array.isArray(data['@graph']) && data['@id'] === undefined && data['@type'] === undefined) {
      data['@graph'].forEach((item, j) => {
        if (record(item)) entries.push({ data: item, pointer: pointer + '/@graph/' + j });
      });
    } else if (data['@graph'] === undefined) entries.push({ data, pointer });
  });
  return entries;
}

function* offers(entries: Entry[], repeated: Set<string>, addOns: Set<string>, sourceUrl: string, sourceHash: string, script: number): Generator<OfferEvidence> {
  const index = new Map<string, Entry>();
  for (const entry of entries) {
    const id = identifier(entry.data['@id'], sourceUrl);
    if (id && !repeated.has(id) && entry.data['@type']) index.set(id, entry);
  }
  const resolve = (v: unknown, pointer: string, type: string): Entry | undefined => {
    if (!record(v)) return;
    const id = identifier(v['@id'], sourceUrl);
    if (v['@id'] !== undefined && (!id || repeated.has(id) ||
      (type !== 'Organization' && !isCompanyWebsiteEvidenceUrl(id, sourceUrl)))) return;
    const entry = id && Object.keys(v).length === 1 ? index.get(id) : { data: v, pointer };
    return entry?.data['@type'] === type ? entry : undefined;
  };

  const candidates = new Map<Fields, Entry>();
  const parents = new Map<Fields, Entry[]>();
  for (const { data, pointer } of entries) {
    if (data['@type'] === 'Offer') {
      const direct = resolve(data, pointer, 'Offer');
      if (direct) candidates.set(data, direct);
      continue;
    }
    if (data['@type'] !== 'Product') continue;
    const product = resolve(data, pointer, 'Product');
    if (!product) continue;
    list(data.offers).forEach((v, i) => {
      const offer = resolve(v, child(pointer + '/offers', data.offers, i), 'Offer');
      if (!offer) return;
      candidates.set(offer.data, offer);
      parents.set(offer.data, [...(parents.get(offer.data) ?? []), product]);
    });
  }

  for (const offer of candidates.values()) {
    const { data, pointer } = offer;
    const owners = parents.get(data) ?? [];
    if (owners.length > 1) continue;
    const product = data.itemOffered === undefined ? owners[0] : resolve(data.itemOffered, pointer + '/itemOffered', 'Product');
    if (!product || (owners.length && owners[0].data !== product.data)) continue;
    const { name, model, sku } = product.data;
    if ((name !== undefined && !label(name)) || (model !== undefined && !label(model)) ||
        (sku !== undefined && !label(sku)) || !(name || model || sku)) continue;
    const seller = resolve(data.seller, pointer + '/seller', 'Organization');
    const offerId = identifier(data['@id'], sourceUrl);
    const offerTerms = terms(data, !!offerId && addOns.has(offerId));
    const productTerms = terms(product.data);
    yield {
      sourceUrl, sourceHash, script, offerPointer: pointer, productPointer: product.pointer,
      seller: sellerHint(seller, sourceUrl), action: action(data.businessFunction),
      ...(data.offeredBy !== undefined ? {
        offeredBy: sellerHint(resolve(data.offeredBy, pointer + '/offeredBy', 'Organization'), sourceUrl),
      } : {}),
      ...(offerTerms && { offerTerms }),
      product: { ...(name && { name }), ...(model && { model }), ...(sku && { sku }), properties: attributes(product),
        ...(productTerms && { terms: productTerms }) },
    };
  }
}

/** Only for a response whose origin, freshness and eligibility are checked by the caller. */
export function readOfferEvidence(html: string, url: string) {
  const rows: OfferEvidence[] = [];
  const result = { offers: rows, budgetLimited: false };
  if (typeof html === 'string' && html.length > 2_000_000) return { offers: rows, budgetLimited: true };
  if (typeof html !== 'string' || !/application\/ld\+json/iu.test(html) ||
      !isStableSafeHttpsUrl(url) ||
      publicEvidenceSourceUrl(url) !== url || !isCompanyWebsiteEvidenceUrl(url, url)) return result;
  try {
    const { document } = parseHTML(html);
    if (document.querySelector('base[href]')) return result;
    const scripts = Array.from(document.querySelectorAll('script[type="application/ld+json" i]'));
    if (scripts.length > 16) return { offers: rows, budgetLimited: true };
    if (!scripts.length) return result;
    const ids = new Set<string>();
    const repeated = new Set<string>();
    const addOns = scripts.map(() => new Set<string>());
    const graphs = scripts.map((script, i) => {
      const raw = script.textContent ?? '';
      if (raw.length > 128_000) {
        result.budgetLimited = true;
        return [];
      }
      if (script.closest('template,noscript,svg,script[src]')) return [];
      try { return declarations(raw, url, ids, repeated, addOns[i]!, result); } catch { return []; }
    });
    const sourceHash = digest(html);
    for (const [script, entries] of graphs.entries()) {
      for (const row of offers(entries, repeated, addOns[script]!, url, sourceHash, script)) {
        if (row.product.properties.length > 6) {
          result.budgetLimited = true;
          row.product.properties = row.product.properties.slice(0, 6);
        }
        if (rows.length >= 6 || Buffer.byteLength(JSON.stringify([...rows, row])) > 12_000) {
          result.budgetLimited = true;
          return result;
        }
        rows.push(row);
      }
    }
    return result;
  } catch { return { offers: [], budgetLimited: false }; }
}

export function extractOfferEvidence(html: string, url: string): OfferEvidence[] {
  return readOfferEvidence(html, url).offers;
}
