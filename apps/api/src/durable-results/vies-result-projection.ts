import { types } from 'node:util';
import { isValidEuVat } from '../discovery/website-profile/eu-vat';
import type { TypedProjectionDefinition } from './typed-projection.types';

const RESULT_KEYS = ['data', 'costCents', 'degraded'] as const;
const VIES_DATA_KEYS_V1 = [
  'status',
  'countryCode',
  'isoCountry',
  'vatNumber',
  'vatId',
  'requestDate',
  'legalName',
  'registeredCity',
  'nameRedacted',
] as const;
const VIES_DATA_KEYS_V2 = [
  'status',
  'countryCode',
  'isoCountry',
  'vatNumber',
  'vatId',
  'requestDate',
  'legalName',
  'registeredAddress',
  'registeredStreet',
  'registeredPostalCode',
  'registeredCity',
  'nameRedacted',
] as const;
const VIES_REQUIRED_KEYS = [
  'status',
  'countryCode',
  'isoCountry',
  'vatNumber',
  'vatId',
  'nameRedacted',
] as const;

function projectionInvalid(): never {
  throw new Error('CATALOG_RESULT_PROJECTION_INVALID');
}

function ownClosedRecord(
  value: unknown,
  allowedKeys: readonly string[],
  requiredKeys: readonly string[],
): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) {
    projectionInvalid();
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) projectionInvalid();
  const descriptors = Object.getOwnPropertyDescriptors(value);
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== 'string' || !allowedKeys.includes(key))) {
    projectionInvalid();
  }
  for (const key of keys as string[]) {
    const desc = descriptors[key];
    if (!desc?.enumerable || !('value' in desc)) projectionInvalid();
  }
  if (requiredKeys.some((key) => !Object.hasOwn(descriptors, key))) {
    projectionInvalid();
  }
  return value as Record<string, unknown>;
}

function makeProjectViesToolResult(
  dataKeys: readonly string[],
): (raw: unknown) => Record<string, unknown> {
  return (raw: unknown): Record<string, unknown> => {
    const source = ownClosedRecord(raw, RESULT_KEYS, ['data', 'costCents']);
    const costCents = Object.getOwnPropertyDescriptor(source, 'costCents')?.value;
    const degradedDesc = Object.getOwnPropertyDescriptor(source, 'degraded');
    const data = ownClosedRecord(
      Object.getOwnPropertyDescriptor(source, 'data')?.value,
      dataKeys,
      VIES_REQUIRED_KEYS,
    );
    const vatId = Object.getOwnPropertyDescriptor(data, 'vatId')?.value;
    if (typeof vatId !== 'string' || !isValidEuVat(vatId)) {
      projectionInvalid();
    }
    const out: Record<string, unknown> = {};
    for (const key of dataKeys) {
      const desc = Object.getOwnPropertyDescriptor(data, key);
      if (desc && desc.value !== undefined) {
        out[key] = desc.value;
      }
    }
    return {
      data: out,
      costCents,
      ...(degradedDesc && degradedDesc.value !== undefined ? { degraded: degradedDesc.value } : {}),
    };
  };
}

function deepFreeze<T>(value: T, seen = new Set<object>()): T {
  if (!value || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const child of Array.isArray(value) ? value : Object.values(value as Record<string, unknown>)) {
    deepFreeze(child, seen);
  }
  return Object.freeze(value);
}

const projectViesV1 = makeProjectViesToolResult(VIES_DATA_KEYS_V1);
const projectViesV2 = makeProjectViesToolResult(VIES_DATA_KEYS_V2);

/** Legacy pre-F1 typed projection for `vies.check` (`vies-check/v1`, retained for replay compatibility). */
export const viesCheckResultProjectionV1: TypedProjectionDefinition<unknown, unknown> = deepFreeze({
  schema: 'vies-check/v1',
  jsonSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['data', 'costCents'],
    properties: {
      data: {
        type: 'object',
        additionalProperties: false,
        required: [...VIES_REQUIRED_KEYS],
        properties: {
          status: { type: 'string', maxLength: 16, enum: ['VALID', 'INVALID'] },
          countryCode: { type: 'string', maxLength: 2 },
          isoCountry: { type: 'string', maxLength: 2 },
          vatNumber: { type: 'string', maxLength: 14 },
          vatId: { type: 'string', maxLength: 16 },
          requestDate: { type: 'string', maxLength: 32 },
          legalName: { type: 'string', maxLength: 300 },
          registeredCity: { type: 'string', maxLength: 120 },
          nameRedacted: { type: 'boolean' },
        },
      },
      costCents: { type: 'integer', minimum: 0, maximum: 1_000_000_000 },
      degraded: { type: 'boolean' },
    },
  },
  project: projectViesV1,
  restore: projectViesV1,
});

/** Closed typed projection for `vies.check` (`vies-check/v2`, includes registered company address). */
export const viesCheckResultProjection: TypedProjectionDefinition<unknown, unknown> = deepFreeze({
  schema: 'vies-check/v2',
  jsonSchema: {
    type: 'object',
    additionalProperties: false,
    required: ['data', 'costCents'],
    properties: {
      data: {
        type: 'object',
        additionalProperties: false,
        required: [...VIES_REQUIRED_KEYS],
        properties: {
          status: { type: 'string', maxLength: 16, enum: ['VALID', 'INVALID'] },
          countryCode: { type: 'string', maxLength: 2 },
          isoCountry: { type: 'string', maxLength: 2 },
          vatNumber: { type: 'string', maxLength: 14 },
          vatId: { type: 'string', maxLength: 16 },
          requestDate: { type: 'string', maxLength: 32 },
          legalName: { type: 'string', maxLength: 300 },
          registeredAddress: { type: 'string', maxLength: 300 },
          registeredStreet: { type: 'string', maxLength: 200 },
          registeredPostalCode: { type: 'string', maxLength: 24 },
          registeredCity: { type: 'string', maxLength: 120 },
          nameRedacted: { type: 'boolean' },
        },
      },
      costCents: { type: 'integer', minimum: 0, maximum: 1_000_000_000 },
      degraded: { type: 'boolean' },
    },
  },
  project: projectViesV2,
  restore: projectViesV2,
});
