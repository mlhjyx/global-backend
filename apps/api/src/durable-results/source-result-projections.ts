import { types } from 'node:util';
import type { TypedProjectionSchema } from './durable-result-strategy';
import { TypedProjectionRegistry } from './typed-projection.registry';
import type { TypedProjectionDefinition } from './typed-projection.types';

type JsonSchema = Readonly<Record<string, unknown>>;
type UnknownRecord = Record<string, unknown>;

export const SOURCE_RESULT_TOOL_IDS = Object.freeze([
  'ted.search',
  'openfda.search',
  'samgov.search',
  'opencorporates.search',
  'smtp.rcpt_probe',
  'web_origin.resolve',
] as const);

export type SourceResultToolId = (typeof SOURCE_RESULT_TOOL_IDS)[number];

export const SOURCE_RESULT_PROJECTION_SCHEMAS = Object.freeze({
  'ted.search': 'ted-search/v1',
  'openfda.search': 'openfda-search/v1',
  'samgov.search': 'samgov-search/v1',
  'opencorporates.search': 'opencorporates-search/v1',
  'smtp.rcpt_probe': 'smtp-probe-verdict/v1',
  'web_origin.resolve': 'web-origin-resolve/v1',
} satisfies Readonly<Record<SourceResultToolId, TypedProjectionSchema>>);

const TOOL_RESULT_KEYS = ['data', 'costCents', 'degraded'] as const;
const TED_AWARD_KEYS = [
  'publicationNumber', 'publicationDate', 'noticeType', 'formType', 'cpvCodes',
  'totalValue', 'totalValueCurrency', 'noticeTitle', 'lotTitles', 'lotDescriptions',
  'buyerNames', 'buyerCountries', 'buyerCities', 'buyerInternetAddresses',
  'buyerEmails', 'winners',
] as const;
const TED_NOTICE_KEYS = [
  'publicationNumber', 'publicationDate', 'publicationDateIso', 'noticeType',
  'cpvCodes', 'totalValue', 'totalValueCurrency', 'noticeTitle', 'lotTitles',
  'lotDescriptions', 'buyerNames', 'buyerCountries', 'buyerCities',
  'buyerInternetAddresses', 'buyerEmails', 'deadlines', 'deadlineIsos',
  'latestDeadlineIso',
] as const;
const TED_WINNER_KEYS = [
  'name', 'country', 'identifier', 'internetAddress', 'city',
  'size',
] as const;
const OPENFDA_OFFICIAL_CORRESPONDENT_KEYS = [
  'firstName', 'middleInitial', 'lastName', 'fullName', 'phoneNumber',
  'subaccountCompanyName',
] as const;
const OPENFDA_ESTABLISHMENT_KEYS = [
  'registrationNumber', 'feiNumber', 'name', 'country', 'city', 'stateCode',
  'addressLine1', 'addressLine2', 'postalCode', 'statusCode', 'regExpiryDateYear',
  'kNumber', 'proprietaryNames', 'establishmentTypes', 'companyRoles',
  'isSpecificationDeveloper', 'initialImporter', 'productCodes', 'deviceFacts',
  'deviceNames', 'ownerOperatorNumbers', 'createdDate', 'officialCorrespondent',
] as const;
const OPENFDA_CLEARANCE_KEYS = [
  'kNumber', 'applicant', 'country', 'productCode', 'decisionDateIso',
  'decisionCode', 'deviceName', 'deviceFacts',
] as const;
const SAM_NOTICE_KEYS = [
  'noticeId', 'title', 'department', 'subTier', 'office', 'postedDateIso',
  'naicsCode', 'responseDeadlineIso', 'popCountry', 'link',
] as const;
// 获客 vNext W4：OpenCorporates 公司注册库命中（只含公司字段，绝不含高管个人数据）。
const OPEN_CORPORATES_COMPANY_KEYS = [
  'name', 'companyNumber', 'jurisdictionCode', 'status', 'companyType',
  'incorporationDate', 'dissolutionDate', 'registeredAddress', 'opencorporatesUrl',
] as const;
const OPENFDA_DEVICE_FACT_KEYS = Object.freeze([
  'deviceName',
  'deviceClass',
  'medicalSpecialtyDescription',
  'regulationNumber',
] as const);
const SMTP_REASON_CODES = Object.freeze([
  'ip_literal_not_allowed',
  'blocked_hostname',
  'dns_lookup_failed',
  'no_address',
  'non_global_address',
  'unsafe',
] as const);

function projectionInvalid(): never {
  throw new Error('SOURCE_RESULT_PROJECTION_INVALID');
}

function ownDataRecord(
  value: unknown,
  allowedKeys: readonly string[],
  requiredKeys: readonly string[],
): UnknownRecord {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) {
      projectionInvalid();
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) projectionInvalid();
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== 'string' || !allowedKeys.includes(key))) {
      projectionInvalid();
    }
    for (const key of keys as string[]) {
      const descriptor = descriptors[key];
      if (!descriptor?.enumerable || !('value' in descriptor)) projectionInvalid();
    }
    if (requiredKeys.some((key) => !Object.hasOwn(descriptors, key))) projectionInvalid();
    return value as UnknownRecord;
  } catch (error) {
    if (error instanceof Error && error.message === 'SOURCE_RESULT_PROJECTION_INVALID') {
      throw error;
    }
    projectionInvalid();
  }
}

function denseArray(value: unknown): unknown[] {
  try {
    if (!Array.isArray(value) || types.isProxy(value) ||
      Object.getPrototypeOf(value) !== Array.prototype) projectionInvalid();
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key === 'symbol')) projectionInvalid();
    for (const key of keys as string[]) {
      if (key === 'length') continue;
      const descriptor = descriptors[key];
      if (!/^(0|[1-9][0-9]*)$/.test(key) || !descriptor?.enumerable ||
        !('value' in descriptor)) projectionInvalid();
    }
    for (let index = 0; index < value.length; index += 1) {
      if (!Object.hasOwn(descriptors, String(index))) projectionInvalid();
    }
    if (keys.length !== value.length + 1) projectionInvalid();
    return value;
  } catch (error) {
    if (error instanceof Error && error.message === 'SOURCE_RESULT_PROJECTION_INVALID') {
      throw error;
    }
    projectionInvalid();
  }
}

function field(record: UnknownRecord, name: string): unknown {
  return Object.getOwnPropertyDescriptor(record, name)?.value;
}

function hasDefinedField(record: UnknownRecord, name: string): boolean {
  return Object.hasOwn(record, name) && field(record, name) !== undefined;
}

function optionalField(record: UnknownRecord, name: string): UnknownRecord {
  return hasDefinedField(record, name) ? { [name]: field(record, name) } : {};
}

function projectStringArray(value: unknown): unknown[] {
  return denseArray(value).map((entry) => entry);
}

function assertOpenFdaFactKey(key: unknown): asserts key is string {
  if (typeof key !== 'string' || !OPENFDA_DEVICE_FACT_KEYS.includes(
    key as (typeof OPENFDA_DEVICE_FACT_KEYS)[number],
  )) projectionInvalid();
}

function projectFactEntries(value: unknown): UnknownRecord[] {
  try {
    if (!value || typeof value !== 'object' || Array.isArray(value) || types.isProxy(value)) {
      projectionInvalid();
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) projectionInvalid();
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const keys = Reflect.ownKeys(value);
    if (keys.some((key) => typeof key !== 'string')) projectionInvalid();
    const entries: UnknownRecord[] = [];
    for (const key of (keys as string[]).sort()) {
      assertOpenFdaFactKey(key);
      const descriptor = descriptors[key];
      if (!descriptor?.enumerable || !('value' in descriptor)) projectionInvalid();
      if (descriptor.value === undefined) continue;
      if (typeof descriptor.value !== 'string') projectionInvalid();
      entries.push({ key, value: descriptor.value });
    }
    return entries;
  } catch (error) {
    if (error instanceof Error && error.message === 'SOURCE_RESULT_PROJECTION_INVALID') {
      throw error;
    }
    projectionInvalid();
  }
}

function restoreFactEntries(value: unknown): UnknownRecord {
  const restored: UnknownRecord = {};
  let previousKey: string | undefined;
  for (const rawEntry of denseArray(value)) {
    const entry = ownDataRecord(rawEntry, ['key', 'value'], ['key', 'value']);
    const key = field(entry, 'key');
    const factValue = field(entry, 'value');
    assertOpenFdaFactKey(key);
    if (typeof factValue !== 'string') projectionInvalid();
    if (previousKey !== undefined && key <= previousKey) projectionInvalid();
    previousKey = key;
    Object.defineProperty(restored, key, {
      configurable: true,
      enumerable: true,
      value: factValue,
      writable: true,
    });
  }
  return restored;
}

function projectToolResult(
  raw: unknown,
  dataAllowedKeys: readonly string[],
): { readonly result: UnknownRecord; readonly data: UnknownRecord } {
  const result = ownDataRecord(raw, TOOL_RESULT_KEYS, ['data', 'costCents']);
  return {
    result,
    data: ownDataRecord(field(result, 'data'), dataAllowedKeys, []),
  };
}

function projectResultMetadata(result: UnknownRecord): UnknownRecord {
  return {
    costCents: field(result, 'costCents'),
    ...(hasDefinedField(result, 'degraded')
      ? { degraded: field(result, 'degraded') }
      : {}),
  };
}

function restoreToolResult(projected: unknown, data: UnknownRecord): UnknownRecord {
  const result = ownDataRecord(projected, TOOL_RESULT_KEYS, ['data', 'costCents']);
  return {
    data,
    costCents: field(result, 'costCents'),
    ...(hasDefinedField(result, 'degraded')
      ? { degraded: field(result, 'degraded') }
      : {}),
  };
}

const stringSchema = (maxLength: number, extra?: JsonSchema): JsonSchema => ({
  type: 'string', maxLength, ...extra,
});

const nullableStringSchema = (maxLength: number): JsonSchema => ({
  type: ['string', 'null'], maxLength,
});

const integerSchema = (minimum: number, maximum: number): JsonSchema => ({
  type: 'integer', minimum, maximum,
});

const nullableIntegerSchema = (minimum: number, maximum: number): JsonSchema => ({
  type: ['integer', 'null'], minimum, maximum,
});

const arraySchema = (maxItems: number, items: JsonSchema): JsonSchema => ({
  type: 'array', maxItems, items,
});

function objectSchema(
  properties: Readonly<Record<string, JsonSchema>>,
  required: readonly string[],
): JsonSchema {
  return { type: 'object', additionalProperties: false, required, properties };
}

function deepFreezeSchema(value: unknown, seen = new Set<object>()): void {
  if (!value || typeof value !== 'object' || seen.has(value)) return;
  seen.add(value);
  for (const child of Array.isArray(value)
    ? value
    : Object.values(value as UnknownRecord)) {
    deepFreezeSchema(child, seen);
  }
  Object.freeze(value);
}

function freezeDefinition<Raw, Projected>(
  definition: TypedProjectionDefinition<Raw, Projected>,
): TypedProjectionDefinition<Raw, Projected> {
  deepFreezeSchema(definition.jsonSchema);
  return Object.freeze(definition);
}

function toolResultSchema(data: JsonSchema): JsonSchema {
  return objectSchema({
    data,
    costCents: integerSchema(0, 1_000_000_000),
    degraded: { type: 'boolean' },
  }, ['data', 'costCents']);
}

const stringArraySchema = (maxItems: number, maxLength = 500): JsonSchema =>
  arraySchema(maxItems, stringSchema(maxLength));

const nonNegativeNumberSchema = (maximum = 1_000_000_000_000_000): JsonSchema => ({
  type: 'number', minimum: 0, maximum,
});

const tedWinnerSchema = objectSchema({
  name: stringSchema(500),
  country: stringSchema(500),
  identifier: stringSchema(500),
  internetAddress: stringSchema(2048),
  city: stringSchema(500),
  size: stringSchema(100),
}, ['name']);

const tedAwardSchema = objectSchema({
  publicationNumber: stringSchema(500),
  publicationDate: stringSchema(500),
  noticeType: stringSchema(500),
  formType: stringSchema(500),
  cpvCodes: stringArraySchema(64),
  totalValue: nonNegativeNumberSchema(),
  totalValueCurrency: stringSchema(32),
  noticeTitle: stringSchema(2000),
  lotTitles: stringArraySchema(32, 500),
  lotDescriptions: stringArraySchema(32, 2000),
  buyerNames: stringArraySchema(64),
  buyerCountries: stringArraySchema(64),
  buyerCities: stringArraySchema(64),
  buyerInternetAddresses: stringArraySchema(32, 2048),
  buyerEmails: stringArraySchema(32, 320),
  winners: arraySchema(32, tedWinnerSchema),
}, ['cpvCodes', 'buyerNames', 'buyerCountries', 'winners']);

const tedNoticeSchema = objectSchema({
  publicationNumber: stringSchema(500),
  publicationDate: stringSchema(500),
  publicationDateIso: stringSchema(500),
  noticeType: stringSchema(500),
  cpvCodes: stringArraySchema(64),
  totalValue: nonNegativeNumberSchema(),
  totalValueCurrency: stringSchema(32),
  noticeTitle: stringSchema(2000),
  lotTitles: stringArraySchema(32, 500),
  lotDescriptions: stringArraySchema(32, 2000),
  buyerNames: stringArraySchema(64),
  buyerCountries: stringArraySchema(64),
  buyerCities: stringArraySchema(64),
  buyerInternetAddresses: stringArraySchema(32, 2048),
  buyerEmails: stringArraySchema(32, 320),
  deadlines: stringArraySchema(64),
  deadlineIsos: stringArraySchema(64),
  latestDeadlineIso: stringSchema(100),
}, ['cpvCodes', 'buyerNames', 'buyerCountries', 'deadlines']);

function projectTedWinner(raw: unknown): UnknownRecord {
  const winner = ownDataRecord(raw, TED_WINNER_KEYS, ['name']);
  return {
    name: field(winner, 'name'),
    ...optionalField(winner, 'country'),
    ...optionalField(winner, 'identifier'),
    ...optionalField(winner, 'internetAddress'),
    ...optionalField(winner, 'city'),
    ...optionalField(winner, 'size'),
  };
}

function projectTedAward(raw: unknown): UnknownRecord {
  const award = ownDataRecord(raw, TED_AWARD_KEYS, [
    'cpvCodes', 'buyerNames', 'buyerCountries', 'winners',
  ]);
  return {
    ...optionalField(award, 'publicationNumber'),
    ...optionalField(award, 'publicationDate'),
    ...optionalField(award, 'noticeType'),
    ...optionalField(award, 'formType'),
    cpvCodes: projectStringArray(field(award, 'cpvCodes')),
    ...optionalField(award, 'totalValue'),
    ...optionalField(award, 'totalValueCurrency'),
    ...optionalField(award, 'noticeTitle'),
    ...(hasDefinedField(award, 'lotTitles') ? { lotTitles: projectStringArray(field(award, 'lotTitles')) } : {}),
    ...(hasDefinedField(award, 'lotDescriptions')
      ? { lotDescriptions: projectStringArray(field(award, 'lotDescriptions')) }
      : {}),
    buyerNames: projectStringArray(field(award, 'buyerNames')),
    buyerCountries: projectStringArray(field(award, 'buyerCountries')),
    ...(hasDefinedField(award, 'buyerCities') ? { buyerCities: projectStringArray(field(award, 'buyerCities')) } : {}),
    ...(hasDefinedField(award, 'buyerInternetAddresses')
      ? { buyerInternetAddresses: projectStringArray(field(award, 'buyerInternetAddresses')) }
      : {}),
    ...(hasDefinedField(award, 'buyerEmails') ? { buyerEmails: projectStringArray(field(award, 'buyerEmails')) } : {}),
    winners: denseArray(field(award, 'winners')).map(projectTedWinner),
  };
}

function projectTedNotice(raw: unknown): UnknownRecord {
  const notice = ownDataRecord(raw, TED_NOTICE_KEYS, [
    'cpvCodes', 'buyerNames', 'buyerCountries', 'deadlines',
  ]);
  return {
    ...optionalField(notice, 'publicationNumber'),
    ...optionalField(notice, 'publicationDate'),
    ...optionalField(notice, 'publicationDateIso'),
    ...optionalField(notice, 'noticeType'),
    cpvCodes: projectStringArray(field(notice, 'cpvCodes')),
    ...optionalField(notice, 'totalValue'),
    ...optionalField(notice, 'totalValueCurrency'),
    ...optionalField(notice, 'noticeTitle'),
    ...(hasDefinedField(notice, 'lotTitles') ? { lotTitles: projectStringArray(field(notice, 'lotTitles')) } : {}),
    ...(hasDefinedField(notice, 'lotDescriptions')
      ? { lotDescriptions: projectStringArray(field(notice, 'lotDescriptions')) }
      : {}),
    buyerNames: projectStringArray(field(notice, 'buyerNames')),
    buyerCountries: projectStringArray(field(notice, 'buyerCountries')),
    ...(hasDefinedField(notice, 'buyerCities') ? { buyerCities: projectStringArray(field(notice, 'buyerCities')) } : {}),
    ...(hasDefinedField(notice, 'buyerInternetAddresses')
      ? { buyerInternetAddresses: projectStringArray(field(notice, 'buyerInternetAddresses')) }
      : {}),
    ...(hasDefinedField(notice, 'buyerEmails') ? { buyerEmails: projectStringArray(field(notice, 'buyerEmails')) } : {}),
    deadlines: projectStringArray(field(notice, 'deadlines')),
    ...(hasDefinedField(notice, 'deadlineIsos')
      ? { deadlineIsos: projectStringArray(field(notice, 'deadlineIsos')) }
      : {}),
    ...optionalField(notice, 'latestDeadlineIso'),
  };
}

function restoreTedWinner(raw: unknown): UnknownRecord {
  const winner = ownDataRecord(raw, TED_WINNER_KEYS, ['name']);
  return {
    name: field(winner, 'name'),
    ...optionalField(winner, 'country'),
    ...optionalField(winner, 'identifier'),
    ...optionalField(winner, 'internetAddress'),
    ...optionalField(winner, 'city'),
    ...optionalField(winner, 'size'),
  };
}

function restoreTedAward(raw: unknown): UnknownRecord {
  const award = ownDataRecord(raw, TED_AWARD_KEYS, [
    'cpvCodes', 'buyerNames', 'buyerCountries', 'winners',
  ]);
  return {
    ...optionalField(award, 'publicationNumber'),
    ...optionalField(award, 'publicationDate'),
    ...optionalField(award, 'noticeType'),
    ...optionalField(award, 'formType'),
    cpvCodes: [...denseArray(field(award, 'cpvCodes'))],
    ...optionalField(award, 'totalValue'),
    ...optionalField(award, 'totalValueCurrency'),
    ...optionalField(award, 'noticeTitle'),
    ...(hasDefinedField(award, 'lotTitles') ? { lotTitles: [...denseArray(field(award, 'lotTitles'))] } : {}),
    ...(hasDefinedField(award, 'lotDescriptions')
      ? { lotDescriptions: [...denseArray(field(award, 'lotDescriptions'))] }
      : {}),
    buyerNames: [...denseArray(field(award, 'buyerNames'))],
    buyerCountries: [...denseArray(field(award, 'buyerCountries'))],
    ...(hasDefinedField(award, 'buyerCities') ? { buyerCities: [...denseArray(field(award, 'buyerCities'))] } : {}),
    ...(hasDefinedField(award, 'buyerInternetAddresses')
      ? { buyerInternetAddresses: [...denseArray(field(award, 'buyerInternetAddresses'))] }
      : {}),
    ...(hasDefinedField(award, 'buyerEmails') ? { buyerEmails: [...denseArray(field(award, 'buyerEmails'))] } : {}),
    winners: denseArray(field(award, 'winners')).map(restoreTedWinner),
  };
}

function restoreTedNotice(raw: unknown): UnknownRecord {
  const notice = ownDataRecord(raw, TED_NOTICE_KEYS, [
    'cpvCodes', 'buyerNames', 'buyerCountries', 'deadlines',
  ]);
  return {
    ...optionalField(notice, 'publicationNumber'),
    ...optionalField(notice, 'publicationDate'),
    ...optionalField(notice, 'publicationDateIso'),
    ...optionalField(notice, 'noticeType'),
    cpvCodes: [...denseArray(field(notice, 'cpvCodes'))],
    ...optionalField(notice, 'totalValue'),
    ...optionalField(notice, 'totalValueCurrency'),
    ...optionalField(notice, 'noticeTitle'),
    ...(hasDefinedField(notice, 'lotTitles') ? { lotTitles: [...denseArray(field(notice, 'lotTitles'))] } : {}),
    ...(hasDefinedField(notice, 'lotDescriptions')
      ? { lotDescriptions: [...denseArray(field(notice, 'lotDescriptions'))] }
      : {}),
    buyerNames: [...denseArray(field(notice, 'buyerNames'))],
    buyerCountries: [...denseArray(field(notice, 'buyerCountries'))],
    ...(hasDefinedField(notice, 'buyerCities') ? { buyerCities: [...denseArray(field(notice, 'buyerCities'))] } : {}),
    ...(hasDefinedField(notice, 'buyerInternetAddresses')
      ? { buyerInternetAddresses: [...denseArray(field(notice, 'buyerInternetAddresses'))] }
      : {}),
    ...(hasDefinedField(notice, 'buyerEmails') ? { buyerEmails: [...denseArray(field(notice, 'buyerEmails'))] } : {}),
    deadlines: [...denseArray(field(notice, 'deadlines'))],
    ...(hasDefinedField(notice, 'deadlineIsos')
      ? { deadlineIsos: [...denseArray(field(notice, 'deadlineIsos'))] }
      : {}),
    ...optionalField(notice, 'latestDeadlineIso'),
  };
}

const tedDefinition: TypedProjectionDefinition<unknown, unknown> = freezeDefinition({
  schema: 'ted-search/v1',
  jsonSchema: toolResultSchema(objectSchema({
    awards: arraySchema(32, tedAwardSchema),
    notices: arraySchema(32, tedNoticeSchema),
  }, [])),
  project(raw) {
    const { result, data } = projectToolResult(raw, ['awards', 'notices']);
    return {
      data: {
        ...(hasDefinedField(data, 'awards')
          ? { awards: denseArray(field(data, 'awards')).map(projectTedAward) }
          : {}),
        ...(hasDefinedField(data, 'notices')
          ? { notices: denseArray(field(data, 'notices')).map(projectTedNotice) }
          : {}),
      },
      ...projectResultMetadata(result),
    };
  },
  restore(projected) {
    const result = ownDataRecord(projected, TOOL_RESULT_KEYS, ['data', 'costCents']);
    const data = ownDataRecord(field(result, 'data'), ['awards', 'notices'], []);
    return restoreToolResult(result, {
      ...(hasDefinedField(data, 'awards')
        ? { awards: denseArray(field(data, 'awards')).map(restoreTedAward) }
        : {}),
      ...(hasDefinedField(data, 'notices')
        ? { notices: denseArray(field(data, 'notices')).map(restoreTedNotice) }
        : {}),
    });
  },
});

const factEntrySchema = objectSchema({
  key: stringSchema(120, { enum: [...OPENFDA_DEVICE_FACT_KEYS] }),
  value: stringSchema(1000),
}, ['key', 'value']);

const openFdaOfficialCorrespondentSchema = objectSchema({
  firstName: stringSchema(200),
  middleInitial: stringSchema(40),
  lastName: stringSchema(200),
  fullName: stringSchema(400),
  phoneNumber: stringSchema(120),
  subaccountCompanyName: stringSchema(500),
}, ['fullName']);

const openFdaEstablishmentSchema = objectSchema({
  registrationNumber: stringSchema(500),
  feiNumber: stringSchema(500),
  name: stringSchema(500),
  country: stringSchema(500),
  city: stringSchema(500),
  stateCode: stringSchema(500),
  addressLine1: stringSchema(500),
  addressLine2: stringSchema(500),
  postalCode: stringSchema(100),
  statusCode: stringSchema(500),
  regExpiryDateYear: stringSchema(32),
  kNumber: stringSchema(100),
  proprietaryNames: stringArraySchema(64),
  establishmentTypes: stringArraySchema(64),
  companyRoles: stringArraySchema(16, 64),
  isSpecificationDeveloper: { type: 'boolean' },
  initialImporter: { type: 'boolean' },
  productCodes: stringArraySchema(64),
  factEntries: arraySchema(64, factEntrySchema),
  deviceNames: stringArraySchema(64),
  ownerOperatorNumbers: stringArraySchema(64),
  createdDate: stringSchema(500),
  officialCorrespondent: openFdaOfficialCorrespondentSchema,
}, [
  'name', 'establishmentTypes', 'initialImporter', 'productCodes',
  'deviceNames', 'ownerOperatorNumbers',
]);

const openFdaClearanceSchema = objectSchema({
  kNumber: stringSchema(500),
  applicant: stringSchema(500),
  country: stringSchema(500),
  productCode: stringSchema(500),
  decisionDateIso: stringSchema(500),
  decisionCode: stringSchema(500),
  deviceName: stringSchema(500),
  factEntries: arraySchema(64, factEntrySchema),
}, ['applicant']);

function projectOpenFdaOfficialCorrespondent(raw: unknown): UnknownRecord {
  const corr = ownDataRecord(raw, OPENFDA_OFFICIAL_CORRESPONDENT_KEYS, ['fullName']);
  return {
    ...optionalField(corr, 'firstName'),
    ...optionalField(corr, 'middleInitial'),
    ...optionalField(corr, 'lastName'),
    fullName: field(corr, 'fullName'),
    ...optionalField(corr, 'phoneNumber'),
    ...optionalField(corr, 'subaccountCompanyName'),
  };
}

function projectOpenFdaEstablishment(raw: unknown): UnknownRecord {
  const record = ownDataRecord(raw, OPENFDA_ESTABLISHMENT_KEYS, [
    'name', 'establishmentTypes', 'initialImporter', 'productCodes',
    'deviceNames', 'ownerOperatorNumbers',
  ]);
  return {
    ...optionalField(record, 'registrationNumber'),
    ...optionalField(record, 'feiNumber'),
    name: field(record, 'name'),
    ...optionalField(record, 'country'),
    ...optionalField(record, 'city'),
    ...optionalField(record, 'stateCode'),
    ...optionalField(record, 'addressLine1'),
    ...optionalField(record, 'addressLine2'),
    ...optionalField(record, 'postalCode'),
    ...optionalField(record, 'statusCode'),
    ...optionalField(record, 'regExpiryDateYear'),
    ...optionalField(record, 'kNumber'),
    ...(hasDefinedField(record, 'proprietaryNames')
      ? { proprietaryNames: projectStringArray(field(record, 'proprietaryNames')) }
      : {}),
    establishmentTypes: projectStringArray(field(record, 'establishmentTypes')),
    ...(hasDefinedField(record, 'companyRoles')
      ? { companyRoles: projectStringArray(field(record, 'companyRoles')) }
      : {}),
    ...optionalField(record, 'isSpecificationDeveloper'),
    initialImporter: field(record, 'initialImporter'),
    productCodes: projectStringArray(field(record, 'productCodes')),
    ...(hasDefinedField(record, 'deviceFacts')
      ? { factEntries: projectFactEntries(field(record, 'deviceFacts')) }
      : {}),
    deviceNames: projectStringArray(field(record, 'deviceNames')),
    ownerOperatorNumbers: projectStringArray(field(record, 'ownerOperatorNumbers')),
    ...optionalField(record, 'createdDate'),
    ...(hasDefinedField(record, 'officialCorrespondent')
      ? { officialCorrespondent: projectOpenFdaOfficialCorrespondent(field(record, 'officialCorrespondent')) }
      : {}),
  };
}

function projectOpenFdaClearance(raw: unknown): UnknownRecord {
  const record = ownDataRecord(raw, OPENFDA_CLEARANCE_KEYS, ['applicant']);
  return {
    ...optionalField(record, 'kNumber'),
    applicant: field(record, 'applicant'),
    ...optionalField(record, 'country'),
    ...optionalField(record, 'productCode'),
    ...optionalField(record, 'decisionDateIso'),
    ...optionalField(record, 'decisionCode'),
    ...optionalField(record, 'deviceName'),
    ...(hasDefinedField(record, 'deviceFacts')
      ? { factEntries: projectFactEntries(field(record, 'deviceFacts')) }
      : {}),
  };
}

function restoreOpenFdaEstablishment(raw: unknown): UnknownRecord {
  const record = ownDataRecord(raw, [
    'registrationNumber', 'feiNumber', 'name', 'country', 'city', 'stateCode',
    'addressLine1', 'addressLine2', 'postalCode', 'statusCode', 'regExpiryDateYear',
    'kNumber', 'proprietaryNames', 'establishmentTypes', 'companyRoles',
    'isSpecificationDeveloper', 'initialImporter', 'productCodes',
    'factEntries', 'deviceNames', 'ownerOperatorNumbers', 'createdDate',
    'officialCorrespondent',
  ], [
    'name', 'establishmentTypes', 'initialImporter', 'productCodes',
    'deviceNames', 'ownerOperatorNumbers',
  ]);
  return {
    ...optionalField(record, 'registrationNumber'),
    ...optionalField(record, 'feiNumber'),
    name: field(record, 'name'),
    ...optionalField(record, 'country'),
    ...optionalField(record, 'city'),
    ...optionalField(record, 'stateCode'),
    ...optionalField(record, 'addressLine1'),
    ...optionalField(record, 'addressLine2'),
    ...optionalField(record, 'postalCode'),
    ...optionalField(record, 'statusCode'),
    ...optionalField(record, 'regExpiryDateYear'),
    ...optionalField(record, 'kNumber'),
    ...(hasDefinedField(record, 'proprietaryNames')
      ? { proprietaryNames: [...denseArray(field(record, 'proprietaryNames'))] }
      : {}),
    establishmentTypes: [...denseArray(field(record, 'establishmentTypes'))],
    ...(hasDefinedField(record, 'companyRoles')
      ? { companyRoles: [...denseArray(field(record, 'companyRoles'))] }
      : {}),
    ...optionalField(record, 'isSpecificationDeveloper'),
    initialImporter: field(record, 'initialImporter'),
    productCodes: [...denseArray(field(record, 'productCodes'))],
    ...(hasDefinedField(record, 'factEntries')
      ? { deviceFacts: restoreFactEntries(field(record, 'factEntries')) }
      : {}),
    deviceNames: [...denseArray(field(record, 'deviceNames'))],
    ownerOperatorNumbers: [...denseArray(field(record, 'ownerOperatorNumbers'))],
    ...optionalField(record, 'createdDate'),
    ...(hasDefinedField(record, 'officialCorrespondent')
      ? { officialCorrespondent: projectOpenFdaOfficialCorrespondent(field(record, 'officialCorrespondent')) }
      : {}),
  };
}

function restoreOpenFdaClearance(raw: unknown): UnknownRecord {
  const record = ownDataRecord(raw, [
    'kNumber', 'applicant', 'country', 'productCode', 'decisionDateIso',
    'decisionCode', 'deviceName', 'factEntries',
  ], ['applicant']);
  return {
    ...optionalField(record, 'kNumber'),
    applicant: field(record, 'applicant'),
    ...optionalField(record, 'country'),
    ...optionalField(record, 'productCode'),
    ...optionalField(record, 'decisionDateIso'),
    ...optionalField(record, 'decisionCode'),
    ...optionalField(record, 'deviceName'),
    ...(hasDefinedField(record, 'factEntries')
      ? { deviceFacts: restoreFactEntries(field(record, 'factEntries')) }
      : {}),
  };
}

const openFdaDefinition: TypedProjectionDefinition<unknown, unknown> = freezeDefinition({
  schema: 'openfda-search/v1',
  // 发现 provider 每次至少取 max(query.limit, 50) = 50 条（openfda.provider.ts）；上界与取数口径
  // 对齐，超出 50 仍被结构性拒绝，120 KiB 应用层字节门是真正的信封上界。
  jsonSchema: toolResultSchema(objectSchema({
    establishments: arraySchema(50, openFdaEstablishmentSchema),
    clearances: arraySchema(50, openFdaClearanceSchema),
  }, [])),
  project(raw) {
    const { result, data } = projectToolResult(raw, ['establishments', 'clearances']);
    return {
      data: {
        ...(hasDefinedField(data, 'establishments')
          ? {
              establishments: denseArray(field(data, 'establishments'))
                .map(projectOpenFdaEstablishment),
            }
          : {}),
        ...(hasDefinedField(data, 'clearances')
          ? {
              clearances: denseArray(field(data, 'clearances'))
                .map(projectOpenFdaClearance),
            }
          : {}),
      },
      ...projectResultMetadata(result),
    };
  },
  restore(projected) {
    const result = ownDataRecord(projected, TOOL_RESULT_KEYS, ['data', 'costCents']);
    const data = ownDataRecord(field(result, 'data'), ['establishments', 'clearances'], []);
    return restoreToolResult(result, {
      ...(hasDefinedField(data, 'establishments')
        ? {
            establishments: denseArray(field(data, 'establishments'))
              .map(restoreOpenFdaEstablishment),
          }
        : {}),
      ...(hasDefinedField(data, 'clearances')
        ? {
            clearances: denseArray(field(data, 'clearances'))
              .map(restoreOpenFdaClearance),
          }
        : {}),
    });
  },
});

const samNoticeSchema = objectSchema({
  noticeId: stringSchema(500),
  title: stringSchema(2000),
  department: stringSchema(500),
  subTier: stringSchema(500),
  office: stringSchema(500),
  postedDateIso: nullableStringSchema(500),
  naicsCode: stringSchema(500),
  responseDeadlineIso: nullableStringSchema(500),
  popCountry: stringSchema(500),
  link: stringSchema(2048),
}, [
  'noticeId', 'title', 'department', 'subTier', 'office', 'postedDateIso',
  'naicsCode', 'responseDeadlineIso',
]);

function projectSamNotice(raw: unknown): UnknownRecord {
  const notice = ownDataRecord(raw, SAM_NOTICE_KEYS, [
    'noticeId', 'title', 'department', 'subTier', 'office', 'postedDateIso',
    'naicsCode', 'responseDeadlineIso',
  ]);
  return {
    noticeId: field(notice, 'noticeId'),
    title: field(notice, 'title'),
    department: field(notice, 'department'),
    subTier: field(notice, 'subTier'),
    office: field(notice, 'office'),
    postedDateIso: field(notice, 'postedDateIso'),
    naicsCode: field(notice, 'naicsCode'),
    responseDeadlineIso: field(notice, 'responseDeadlineIso'),
    ...optionalField(notice, 'popCountry'),
    ...optionalField(notice, 'link'),
  };
}

const samDefinition: TypedProjectionDefinition<unknown, unknown> = freezeDefinition({
  schema: 'samgov-search/v1',
  jsonSchema: toolResultSchema(objectSchema({
    notices: arraySchema(32, samNoticeSchema),
  }, ['notices'])),
  project(raw) {
    const { result, data } = projectToolResult(raw, ['notices']);
    return {
      data: {
        notices: denseArray(field(data, 'notices')).map(projectSamNotice),
      },
      ...projectResultMetadata(result),
    };
  },
  restore(projected) {
    const result = ownDataRecord(projected, TOOL_RESULT_KEYS, ['data', 'costCents']);
    const data = ownDataRecord(field(result, 'data'), ['notices'], ['notices']);
    return restoreToolResult(result, {
      notices: denseArray(field(data, 'notices')).map(projectSamNotice),
    });
  },
});

const openCorporatesCompanySchema = objectSchema({
  name: stringSchema(500),
  companyNumber: stringSchema(200),
  jurisdictionCode: stringSchema(20),
  status: stringSchema(200),
  companyType: stringSchema(200),
  incorporationDate: stringSchema(50),
  dissolutionDate: stringSchema(50),
  registeredAddress: stringSchema(2000),
  opencorporatesUrl: stringSchema(2048),
}, ['name', 'companyNumber', 'jurisdictionCode']);

function projectOpenCorporatesCompany(raw: unknown): UnknownRecord {
  const company = ownDataRecord(raw, OPEN_CORPORATES_COMPANY_KEYS, [
    'name', 'companyNumber', 'jurisdictionCode',
  ]);
  return {
    name: field(company, 'name'),
    companyNumber: field(company, 'companyNumber'),
    jurisdictionCode: field(company, 'jurisdictionCode'),
    ...optionalField(company, 'status'),
    ...optionalField(company, 'companyType'),
    ...optionalField(company, 'incorporationDate'),
    ...optionalField(company, 'dissolutionDate'),
    ...optionalField(company, 'registeredAddress'),
    ...optionalField(company, 'opencorporatesUrl'),
  };
}

function restoreOpenCorporatesCompany(raw: unknown): UnknownRecord {
  const company = ownDataRecord(raw, OPEN_CORPORATES_COMPANY_KEYS, [
    'name', 'companyNumber', 'jurisdictionCode',
  ]);
  return {
    name: field(company, 'name'),
    companyNumber: field(company, 'companyNumber'),
    jurisdictionCode: field(company, 'jurisdictionCode'),
    ...optionalField(company, 'status'),
    ...optionalField(company, 'companyType'),
    ...optionalField(company, 'incorporationDate'),
    ...optionalField(company, 'dissolutionDate'),
    ...optionalField(company, 'registeredAddress'),
    ...optionalField(company, 'opencorporatesUrl'),
  };
}

const openCorporatesDefinition: TypedProjectionDefinition<unknown, unknown> = freezeDefinition({
  schema: 'opencorporates-search/v1',
  jsonSchema: toolResultSchema(objectSchema({
    companies: arraySchema(50, openCorporatesCompanySchema),
  }, [])),
  project(raw) {
    const { result, data } = projectToolResult(raw, ['companies']);
    return {
      data: {
        ...(hasDefinedField(data, 'companies')
          ? { companies: denseArray(field(data, 'companies')).map(projectOpenCorporatesCompany) }
          : {}),
      },
      ...projectResultMetadata(result),
    };
  },
  restore(projected) {
    const result = ownDataRecord(projected, TOOL_RESULT_KEYS, ['data', 'costCents']);
    const data = ownDataRecord(field(result, 'data'), ['companies'], []);
    return restoreToolResult(result, {
      ...(hasDefinedField(data, 'companies')
        ? { companies: denseArray(field(data, 'companies')).map(restoreOpenCorporatesCompany) }
        : {}),
    });
  },
});

function assertSmtpReason(value: unknown): void {
  if (typeof value !== 'string' || !SMTP_REASON_CODES.includes(
    value as (typeof SMTP_REASON_CODES)[number],
  )) projectionInvalid();
}

const smtpDefinition: TypedProjectionDefinition<unknown, unknown> = freezeDefinition({
  schema: 'smtp-probe-verdict/v1',
  jsonSchema: toolResultSchema(objectSchema({
    reachable: { type: 'boolean' },
    mailFromCode: nullableIntegerSchema(200, 599),
    codes: arraySchema(8, nullableIntegerSchema(200, 599)),
    egressBlocked: stringSchema(120, { enum: [...SMTP_REASON_CODES] }),
  }, ['reachable', 'mailFromCode', 'codes'])),
  project(raw) {
    const { result, data } = projectToolResult(raw, [
      'reachable', 'mailFromCode', 'codes', 'egressBlocked',
    ]);
    ownDataRecord(data, ['reachable', 'mailFromCode', 'codes', 'egressBlocked'], [
      'reachable', 'mailFromCode', 'codes',
    ]);
    if (hasDefinedField(data, 'egressBlocked')) {
      assertSmtpReason(field(data, 'egressBlocked'));
    }
    return {
      data: {
        reachable: field(data, 'reachable'),
        mailFromCode: field(data, 'mailFromCode'),
        codes: denseArray(field(data, 'codes')).map((entry) => entry),
        ...optionalField(data, 'egressBlocked'),
      },
      ...projectResultMetadata(result),
    };
  },
  restore(projected) {
    const result = ownDataRecord(projected, TOOL_RESULT_KEYS, ['data', 'costCents']);
    const data = ownDataRecord(field(result, 'data'), [
      'reachable', 'mailFromCode', 'codes', 'egressBlocked',
    ], ['reachable', 'mailFromCode', 'codes']);
    if (hasDefinedField(data, 'egressBlocked')) {
      assertSmtpReason(field(data, 'egressBlocked'));
    }
    return restoreToolResult(result, {
      reachable: field(data, 'reachable'),
      mailFromCode: field(data, 'mailFromCode'),
      codes: [...denseArray(field(data, 'codes'))],
      ...optionalField(data, 'egressBlocked'),
    });
  },
});

const WEB_ORIGIN_REDIRECT_HOP_KEYS = ['url', 'status', 'upgradedToHttps'] as const;
const WEB_ORIGIN_ROBOTS_SUMMARY_KEYS = [
  'homepageAllowed', 'subpagesAllowed', 'crawlDelayMs', 'sitemapUrls',
] as const;
const WEB_ORIGIN_ENTRY_KEYS = [
  'kind', 'regionTag', 'seedUrl', 'canonicalOrigin', 'entryUrl', 'redirectChain',
  'status', 'statusDetail', 'crossSiteTargetDomain', 'robotsSummary',
  'resolvedAt', 'expiresAt', 'consecutiveFailures', 'resolverVersion',
] as const;
const WEB_ORIGIN_ENTRY_REQUIRED_KEYS = [
  'kind', 'seedUrl', 'canonicalOrigin', 'entryUrl', 'redirectChain',
  'status', 'resolvedAt', 'expiresAt', 'consecutiveFailures', 'resolverVersion',
] as const;
const WEB_ORIGIN_SITE_KIND_VALUES = ['primary', 'shop', 'regional', 'portal'] as const;
const WEB_ORIGIN_STATUS_VALUES = [
  'LIVE', 'ROBOTS_DISALLOWED', 'HTTP_BLOCKED', 'CROSS_SITE_REDIRECT',
  'DNS_FAILED', 'TLS_INVALID', 'UNREACHABLE', 'TOO_MANY_REDIRECTS', 'INVALID_REDIRECT',
] as const;

const webOriginRedirectHopSchema = objectSchema({
  url: stringSchema(512),
  status: integerSchema(0, 599),
  upgradedToHttps: { type: 'boolean' },
}, ['url', 'status']);

const webOriginRobotsSummarySchema = objectSchema({
  homepageAllowed: { type: 'boolean' },
  subpagesAllowed: { type: 'boolean' },
  crawlDelayMs: integerSchema(0, 3_600_000),
  sitemapUrls: arraySchema(10, stringSchema(512)),
}, ['homepageAllowed', 'subpagesAllowed', 'crawlDelayMs']);

const webOriginEntrySchema = objectSchema({
  kind: stringSchema(32, { enum: [...WEB_ORIGIN_SITE_KIND_VALUES] }),
  regionTag: stringSchema(16),
  seedUrl: stringSchema(512),
  canonicalOrigin: nullableStringSchema(264),
  entryUrl: nullableStringSchema(512),
  redirectChain: arraySchema(6, webOriginRedirectHopSchema),
  status: stringSchema(32, { enum: [...WEB_ORIGIN_STATUS_VALUES] }),
  statusDetail: stringSchema(120),
  crossSiteTargetDomain: stringSchema(253),
  robotsSummary: webOriginRobotsSummarySchema,
  resolvedAt: stringSchema(64),
  expiresAt: stringSchema(64),
  consecutiveFailures: integerSchema(0, 10_000),
  resolverVersion: stringSchema(64),
}, WEB_ORIGIN_ENTRY_REQUIRED_KEYS);

function projectWebOriginRedirectHop(raw: unknown): UnknownRecord {
  const hop = ownDataRecord(raw, WEB_ORIGIN_REDIRECT_HOP_KEYS, ['url', 'status']);
  return {
    url: field(hop, 'url'),
    status: field(hop, 'status'),
    ...optionalField(hop, 'upgradedToHttps'),
  };
}

function projectWebOriginRobotsSummary(raw: unknown): UnknownRecord {
  const summary = ownDataRecord(
    raw,
    WEB_ORIGIN_ROBOTS_SUMMARY_KEYS,
    ['homepageAllowed', 'subpagesAllowed', 'crawlDelayMs'],
  );
  return {
    homepageAllowed: field(summary, 'homepageAllowed'),
    subpagesAllowed: field(summary, 'subpagesAllowed'),
    crawlDelayMs: field(summary, 'crawlDelayMs'),
    ...(hasDefinedField(summary, 'sitemapUrls')
      ? { sitemapUrls: projectStringArray(field(summary, 'sitemapUrls')) }
      : {}),
  };
}

function projectWebOriginEntry(raw: unknown): UnknownRecord {
  const entry = ownDataRecord(raw, WEB_ORIGIN_ENTRY_KEYS, WEB_ORIGIN_ENTRY_REQUIRED_KEYS);
  return {
    kind: field(entry, 'kind'),
    ...optionalField(entry, 'regionTag'),
    seedUrl: field(entry, 'seedUrl'),
    canonicalOrigin: field(entry, 'canonicalOrigin'),
    entryUrl: field(entry, 'entryUrl'),
    redirectChain: denseArray(field(entry, 'redirectChain')).map(projectWebOriginRedirectHop),
    status: field(entry, 'status'),
    ...optionalField(entry, 'statusDetail'),
    ...optionalField(entry, 'crossSiteTargetDomain'),
    ...(hasDefinedField(entry, 'robotsSummary')
      ? { robotsSummary: projectWebOriginRobotsSummary(field(entry, 'robotsSummary')) }
      : {}),
    resolvedAt: field(entry, 'resolvedAt'),
    expiresAt: field(entry, 'expiresAt'),
    consecutiveFailures: field(entry, 'consecutiveFailures'),
    resolverVersion: field(entry, 'resolverVersion'),
  };
}

/** 仅投影零 PII 的 `WebOriginEntry`，剥离瞬时 `prefetchedHomepage` 与 `tier2RescuedPages` HTML 正文。 */
const webOriginResolveDefinition: TypedProjectionDefinition<unknown, unknown> = freezeDefinition({
  schema: 'web-origin-resolve/v1',
  jsonSchema: toolResultSchema(objectSchema({
    entry: webOriginEntrySchema,
  }, ['entry'])),
  project(raw) {
    const { result, data } = projectToolResult(raw, ['entry', 'prefetchedHomepage', 'tier2RescuedPages']);
    ownDataRecord(data, ['entry', 'prefetchedHomepage', 'tier2RescuedPages'], ['entry']);
    return {
      data: {
        entry: projectWebOriginEntry(field(data, 'entry')),
      },
      ...projectResultMetadata(result),
    };
  },
  restore(projected) {
    const result = ownDataRecord(projected, TOOL_RESULT_KEYS, ['data', 'costCents']);
    const data = ownDataRecord(field(result, 'data'), ['entry'], ['entry']);
    return restoreToolResult(result, {
      entry: projectWebOriginEntry(field(data, 'entry')),
    });
  },
});

export const SOURCE_RESULT_PROJECTION_DEFINITIONS = Object.freeze([
  tedDefinition,
  openFdaDefinition,
  samDefinition,
  openCorporatesDefinition,
  smtpDefinition,
  webOriginResolveDefinition,
] as const);

export function getSourceResultProjectionSchema(toolId: string): TypedProjectionSchema {
  if (!Object.hasOwn(SOURCE_RESULT_PROJECTION_SCHEMAS, toolId)) {
    throw new Error('SOURCE_RESULT_PROJECTION_TOOL_UNKNOWN');
  }
  return SOURCE_RESULT_PROJECTION_SCHEMAS[toolId as SourceResultToolId];
}

export function registerSourceResultProjections(
  registry: TypedProjectionRegistry,
): TypedProjectionRegistry {
  for (const definition of SOURCE_RESULT_PROJECTION_DEFINITIONS) {
    registry.register(definition);
  }
  return registry;
}
