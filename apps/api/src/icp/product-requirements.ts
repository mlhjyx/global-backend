import { BadRequestException } from '@nestjs/common';
import Ajv from 'ajv';
import { isDeepStrictEqual } from 'node:util';

export type ProductRequirement = {
  offeringId: string;
  targetCategory: string;
  representativeModel?: string;
  acceptableAlternatives: string[];
  mustHave: string[];
  verifyLater: string[];
};
export type ConfirmedProductRequirement = ProductRequirement & { productName: string };

const uuid = { type: 'string', pattern: '^[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}$' };
const uuidPattern = new RegExp(uuid.pattern);
const term = { type: 'string', minLength: 1, maxLength: 160, pattern: '^(?![\\s\\S]*[\\x00-\\x1f\\x7f-\\x9f\\u2028\\u2029])(?=.*[^\\s\\u200b])' };
const terms = { type: 'array', items: term, maxItems: 6, uniqueItems: true };
export const productRequirementsSchema = {
  type: 'array' as const, maxItems: 10,
  items: {
    type: 'object' as const, additionalProperties: false,
    required: ['offeringId', 'targetCategory', 'acceptableAlternatives', 'mustHave', 'verifyLater'],
    properties: {
      offeringId: uuid, targetCategory: term, representativeModel: { ...term, maxLength: 120 },
      acceptableAlternatives: terms, mustHave: terms, verifyLater: terms,
    },
  },
};
export const confirmedRequirementsSchema = {
  ...productRequirementsSchema, minItems: 1,
  items: {
    ...productRequirementsSchema.items, required: [...productRequirementsSchema.items.required, 'productName'],
    properties: { ...productRequirementsSchema.items.properties, productName: { type: 'string', pattern: '\\S' } },
  },
};

const validRows = new Ajv().compile<ProductRequirement[]>(productRequirementsSchema);
const record = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const isId = (value: unknown): value is string => typeof value === 'string' && uuidPattern.test(value);
const clean = (s: string) => s.normalize('NFC').trim().replace(/\s+/gu, ' ');
const key = (s: string) => clean(s.normalize('NFKC')).toLowerCase();

function invalid(): never {
  throw new BadRequestException({ error: {
    code: 'VALIDATION_ERROR', message: 'productRequirements 必须按明确选择并确认的产品 ID 填写，不能重复、冲突或通过普通属性修改',
  } });
}

function unique(values: string[]): string[] {
  const normalized = values.map(clean);
  if (new Set(normalized.map(key)).size !== normalized.length) invalid();
  return normalized;
}

function parseRows(value: unknown): ProductRequirement[] {
  if (!validRows(value)) invalid();
  const ids = new Set<string>();
  return value.map(row => {
    const offeringId = row.offeringId.toLowerCase();
    if (ids.has(offeringId)) invalid();
    ids.add(offeringId);
    const checks = unique([...row.mustHave, ...row.verifyLater]);
    return {
      offeringId, targetCategory: clean(row.targetCategory),
      ...(row.representativeModel === undefined ? {} : { representativeModel: clean(row.representativeModel) }),
      acceptableAlternatives: unique(row.acceptableAlternatives),
      mustHave: checks.slice(0, row.mustHave.length), verifyLater: checks.slice(row.mustHave.length),
    };
  });
}

export function requestedProductRequirements(value: unknown, productLines: unknown): ProductRequirement[] {
  if (value === undefined) return [];
  const rows = parseRows(value);
  if (!rows.length) return [];
  if (!Array.isArray(productLines) || productLines.length > 10 || !productLines.every(isId)) invalid();
  const selected = new Set(productLines.map(id => id.toLowerCase()));
  if (selected.size !== productLines.length || rows.some(row => !selected.has(row.offeringId))) invalid();
  return rows;
}

// Reject alternate locations before any projection can silently remove a purported constraint.
export function assertNoProductRequirements(value: unknown): void {
  if (!value || typeof value !== 'object') return;
  for (const [name, child] of Object.entries(value)) {
    if (name === 'productRequirements' || name === 'product_requirements') invalid();
    assertNoProductRequirements(child);
  }
}

export function assertRequirementsUnchanged(base: Record<string, unknown>, patch?: Record<string, unknown>): void {
  if (!patch) return;
  const { product_scope: scope, ...rest } = patch;
  assertNoProductRequirements(rest);
  if (!Object.hasOwn(patch, 'product_scope')) return;
  if (record(base.product_scope) && Object.hasOwn(base.product_scope, 'productRequirements')) {
    if (!isDeepStrictEqual(base.product_scope, scope)) invalid();
  } else {
    assertNoProductRequirements(scope);
  }
}

/** Both the full ICP and the smaller execution snapshot carry these same binding fields. */
export function readProductRequirements(attrs: unknown): ConfirmedProductRequirement[] {
  if (!record(attrs)) return [];
  const { product_scope: scope, ...rest } = attrs;
  assertNoProductRequirements(rest);
  if (!record(scope)) {
    assertNoProductRequirements(scope);
    return [];
  }
  const { productRequirements, ...other } = scope;
  assertNoProductRequirements(other);
  if (!Object.hasOwn(scope, 'productRequirements')) return [];
  const rows = parseRows(productRequirements);
  const { confirmedOfferingIds: ids, confirmedProducts: names, items } = scope;
  if (!rows.length || scope.schemaVersion !== 'icp-product-scope/v1' || scope.selectionMode !== 'explicit_override' ||
      !isId(scope.sellerCompanyId) || !Array.isArray(ids) || !ids.every(isId) || ids.length > 10 ||
      !Array.isArray(names) || !names.every(n => typeof n === 'string' && n.trim()) ||
      !Array.isArray(items) || items.length !== ids.length) invalid();
  const confirmedIds = new Set(ids.map(id => id.toLowerCase()));
  const confirmedNames = new Set(names.map(key));
  if (confirmedIds.size !== ids.length || confirmedNames.size !== names.length) invalid();
  if ('rawInputs' in scope) {
    const inputs = scope.rawInputs;
    if (!Array.isArray(inputs) || inputs.length !== ids.length || !inputs.every(isId)) invalid();
    const rawIds = new Set(inputs.map(id => id.toLowerCase()));
    if (ids.some(id => !rawIds.has(id.toLowerCase()))) invalid();
  }
  const bound = new Map<string, string>();
  for (const item of items) {
    if (!record(item) || item.status !== 'confirmed' || !isId(item.offeringId) ||
        typeof item.name !== 'string' || !confirmedNames.has(key(item.name)) ||
        typeof item.coreDigest !== 'string' || !/^[a-f0-9]{64}$/.test(item.coreDigest) ||
        ('matchKind' in item && item.matchKind !== 'id') ||
        ('bindingState' in item && item.bindingState !== 'confirmed')) invalid();
    const id = item.offeringId.toLowerCase();
    if (!confirmedIds.has(id) || bound.has(id) ||
        ('input' in item && (!isId(item.input) || item.input.toLowerCase() !== id))) invalid();
    bound.set(id, clean(item.name));
  }
  if (new Set([...bound.values()].map(key)).size !== confirmedNames.size) invalid();
  return rows.map(row => ({ ...row, productName: bound.get(row.offeringId) ?? invalid() }));
}
