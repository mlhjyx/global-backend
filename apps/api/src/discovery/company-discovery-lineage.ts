import { types } from 'node:util';
import { DIRECTORY_LISTING_PRODUCER, DIRECTORY_LISTING_SCHEMA, type DirectoryListingProjection } from './directory-card-evidence';
import { acceptedProjectionSchemasFor } from '../durable-results/durable-result-strategy';
import {
  parseDurableExecutionReceipt,
  type DurableExecutionReceipt,
} from '../durable-results/durable-execution-receipt';

export const DISCOVERY_COMPANY_LINEAGE_INVALID =
  'DISCOVERY_COMPANY_LINEAGE_INVALID' as const;
export const DISCOVERY_COMPANY_RESULT_LINEAGE_V1 =
  'discovery-company-result-lineage/v1' as const;

export type DiscoveryCompanyLineageProviderKey =
  | 'trade_fair'
  | 'public_web'
  | 'directory'
  | 'wikidata'
  | 'openstreetmap'
  | 'ted'
  | 'openfda'
  | 'opencorporates'
  | 'companies_house_registry'
  | 'registry_frame'
  | 'channel_catalog'
  | 'google_places'
  | 'model_web_search';

export type DiscoveryCompanyReceiptAttemptV1 = Readonly<{
  producerId: string;
  receipt: DurableExecutionReceipt;
}>;

export type DiscoveryCompanyReceiptCoverageV1 =
  DiscoveryCompanyReceiptAttemptV1 & Readonly<{
    recordIndexes: readonly number[];
  }>;

export type DiscoveryCompanyResultLineageV1 = Readonly<{
  schemaVersion: typeof DISCOVERY_COMPANY_RESULT_LINEAGE_V1;
  recordCount: number;
  attemptReceipts: readonly DiscoveryCompanyReceiptAttemptV1[];
  receiptCoverage: readonly DiscoveryCompanyReceiptCoverageV1[];
}>;

export type DiscoveryCompanyReceiptObservation = Readonly<{
  producerId: string;
  invoked: boolean;
  /** The invoked call failed before any durable receipt, so the lineage leaves it out. */
  failed: boolean;
  receipt: DurableExecutionReceipt | null;
  recordIndexes: readonly number[];
}>;

export type DiscoveryCompanyReceiptCollector = Readonly<{
  markExpectedInvocation: () => void;
  /**
   * The expected call is known to have failed: the gateway settled an unusable answer
   * without a durable result, so no receipt can follow. A receipt that already arrived is
   * kept. A provider marks only failures it can prove; any other failure stays an invoked
   * call without a receipt, which voids the whole lineage.
   */
  markInvocationFailed: () => void;
  onDurableReceipt: (
    producerId: string,
    receipt: DurableExecutionReceipt,
  ) => void;
  isForwardingFailure: (error: unknown) => boolean;
  finish: (recordIndexes: readonly number[]) => DiscoveryCompanyReceiptObservation;
}>;

const LINEAGE_KEYS = Object.freeze([
  'schemaVersion',
  'recordCount',
  'attemptReceipts',
  'receiptCoverage',
] as const);
const ATTEMPT_KEYS = Object.freeze(['producerId', 'receipt'] as const);
const COVERAGE_KEYS = Object.freeze([
  'producerId',
  'receipt',
  'recordIndexes',
] as const);
const OBSERVATION_KEYS = Object.freeze([
  'producerId',
  'invoked',
  'failed',
  'receipt',
  'recordIndexes',
] as const);
const PROVIDER_RECEIPT_CONTRACT = Object.freeze({
  trade_fair: Object.freeze({
    producerId: 'tradefair.algolia',
    resultSchema: 'tradefair-algolia/v1',
  }),
  public_web: Object.freeze({
    producerId: 'discovery.extract_company',
    resultSchema: 'discovery-extract-company/v1',
  }),
  directory: Object.freeze({
    producerId: 'discovery.extract_list',
    resultSchema: 'discovery-extract-list/v1',
  }),
  // 结构化直连源（2026-11-08 lineage v3）：回执来自 ToolBroker 结算（工具自身的
  // durableResultStrategy 投影），producerId 即工具 id。
  wikidata: Object.freeze({
    producerId: 'wikidata.sparql',
    resultSchema: 'wikidata-sparql/v1',
  }),
  openstreetmap: Object.freeze({
    producerId: 'osm.overpass',
    resultSchema: 'osm-overpass/v1',
  }),
  ted: Object.freeze({
    producerId: 'ted.search',
    resultSchema: 'ted-search/v1',
  }),
  openfda: Object.freeze({
    producerId: 'openfda.search',
    resultSchema: 'openfda-search/v1',
  }),
  // 获客 vNext W4：OpenCorporates 注册库（工具 opencorporates.search 的 Broker 结算回执）。
  opencorporates: Object.freeze({
    producerId: 'opencorporates.search',
    resultSchema: 'opencorporates-search/v1',
  }),
  // 获客 vNext W4 第二源：Companies House 公司注册发现（复用既有工具 companies_house.search，
  // 其 durable 投影为 catalog 侧 companies-house-search/v3，兼容回放历史 v1/v2）。
  companies_house_registry: Object.freeze({
    producerId: 'companies_house.search',
    resultSchema: 'companies-house-search/v3',
  }),
  // A 方案（local_query 变体）：零出网本地注册库枚举，回执由 registry/local-query-receipt.ts
  // 确定性构造（producer 闭锁，仅此 provider 允许）。
  registry_frame: Object.freeze({
    producerId: 'registry.query',
    resultSchema: 'registry-query/v1',
  }),
  // Batch 1.4-B（local_query 变体）：零出网本地已审渠道库 `source_channel_record` 枚举。
  channel_catalog: Object.freeze({
    producerId: 'channel_catalog.query',
    resultSchema: 'channel-catalog-query/v1',
  }),
  // Google Places 独立发现源：回执来自 google_places.discover 工具结算（与 public_web 辅助 google_places.search 分区隔离）。
  google_places: Object.freeze({
    producerId: 'google_places.discover',
    resultSchema: 'google-places-discover/v1',
  }),
  // WEB-1 模型联网搜索：血缘回执来自结构确认模型的持久投影（任务即 producer），
  // 探索环的搜索工具回执只是 auxiliary——搜索工具本身被 public_web/directory 共用，
  // 不能成为本 provider 的公司回执（否则与辅助回执的分区互斥冲突）。
  model_web_search: Object.freeze({
    producerId: 'discovery.web_search_candidates',
    resultSchema: 'discovery-web-search-candidates/v1',
  }),
} satisfies Record<
  DiscoveryCompanyLineageProviderKey,
  Readonly<{ producerId: string; resultSchema: string }>
>);
const PARENT_FORWARDING_FAILURES = new WeakSet<object>();

type DataRecord = Record<string, unknown>;

type CollectorState = Readonly<
  | { phase: 'idle' }
  | { phase: 'invoked' }
  | { phase: 'failed' }
  | {
      phase: 'forwarding_failed';
      receipt: DurableExecutionReceipt;
      error: unknown;
    }
  | { phase: 'settled'; receipt: DurableExecutionReceipt }
  | { phase: 'terminal' }
  | { phase: 'invalid' }
>;

function invalid(): never {
  throw new Error(DISCOVERY_COMPANY_LINEAGE_INVALID);
}

export function isDiscoveryCompanyLineageInvalid(error: unknown): boolean {
  return error instanceof Error && error.message === DISCOVERY_COMPANY_LINEAGE_INVALID;
}

/**
 * Whether a company discovery adapter declares the governed company result
 * lineage that company materialization requires. This declaration is the one
 * place a source's lineage is read: the governed query execution plan, the
 * registry's routing and the query planner all use it, so a source without it
 * is never planned or routed, even while ENABLED (lineage gate).
 */
export function declaresDiscoveryCompanyLineage(
  adapter: Readonly<{ companyResultLineage?: unknown }>,
): boolean {
  return adapter.companyResultLineage === DISCOVERY_COMPANY_RESULT_LINEAGE_V1;
}

/** Whether the lineage receipt contract covers this provider key. */
export function isDiscoveryCompanyLineageProviderKey(
  value: unknown,
): value is DiscoveryCompanyLineageProviderKey {
  return typeof value === 'string' && Object.hasOwn(PROVIDER_RECEIPT_CONTRACT, value);
}

export function isDiscoveryCompanyReceiptForwardingFailure(
  error: unknown,
): boolean {
  return Boolean(
    error !== null &&
    typeof error === 'object' &&
    PARENT_FORWARDING_FAILURES.has(error),
  );
}

function ownDataRecord(value: unknown, keys: readonly string[]): DataRecord {
  try {
    if (
      !value ||
      typeof value !== 'object' ||
      Array.isArray(value) ||
      types.isProxy(value)
    ) {
      invalid();
    }
    const prototype = Object.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) invalid();
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const ownKeys = Reflect.ownKeys(value);
    if (
      ownKeys.length !== keys.length ||
      ownKeys.some((key) => typeof key !== 'string' || !keys.includes(key)) ||
      keys.some((key) => {
        const descriptor = descriptors[key];
        return !descriptor?.enumerable || !Object.hasOwn(descriptor, 'value');
      })
    ) {
      invalid();
    }
    return value as DataRecord;
  } catch (error) {
    if (isDiscoveryCompanyLineageInvalid(error)) throw error;
    return invalid();
  }
}

function field(record: DataRecord, key: string): unknown {
  return Object.getOwnPropertyDescriptor(record, key)?.value;
}

function strictArray(value: unknown): readonly unknown[] {
  try {
    if (!Array.isArray(value) || types.isProxy(value)) invalid();
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const lengthDescriptor = Object.getOwnPropertyDescriptor(value, 'length');
    if (
      !lengthDescriptor ||
      !Object.hasOwn(lengthDescriptor, 'value') ||
      !Number.isSafeInteger(lengthDescriptor.value) ||
      lengthDescriptor.value < 0
    ) {
      invalid();
    }
    const length = lengthDescriptor.value as number;
    const ownKeys = Reflect.ownKeys(value);
    if (ownKeys.length !== length + 1) invalid();
    const result: unknown[] = [];
    for (let index = 0; index < length; index += 1) {
      const descriptor = descriptors[String(index)];
      if (!descriptor?.enumerable || !Object.hasOwn(descriptor, 'value')) invalid();
      result.push(descriptor.value);
    }
    return Object.freeze(result);
  } catch (error) {
    if (isDiscoveryCompanyLineageInvalid(error)) throw error;
    return invalid();
  }
}

function providerKey(value: unknown): DiscoveryCompanyLineageProviderKey {
  if (!isDiscoveryCompanyLineageProviderKey(value)) invalid();
  return value;
}

const DIRECTORY_MODEL_MEMBERS_RECEIPT_CONTRACT = Object.freeze({
  producerId: 'discovery.extract_directory_members',
  resultSchema: 'discovery-extract-directory-members/v1',
});

function providerReceiptContracts(
  provider: DiscoveryCompanyLineageProviderKey,
): readonly Readonly<{ producerId: string; resultSchema: string }>[] {
  return provider === 'directory'
    ? [PROVIDER_RECEIPT_CONTRACT.directory, DIRECTORY_MODEL_MEMBERS_RECEIPT_CONTRACT]
    : [PROVIDER_RECEIPT_CONTRACT[provider]];
}

function expectedProducer(
  provider: DiscoveryCompanyLineageProviderKey,
  value: unknown,
): string {
  const matched = providerReceiptContracts(provider).find(
    (contract) => contract.producerId === value,
  );
  if (!matched) invalid();
  return matched.producerId;
}

function parseSupportedReceipt(
  provider: DiscoveryCompanyLineageProviderKey,
  producerId: string,
  value: unknown,
): DurableExecutionReceipt {
  const expected = expectedProducer(provider, producerId);
  const receipt = parseDurableExecutionReceipt(value);
  const contract = providerReceiptContracts(provider).find(
    (candidate) => candidate.producerId === expected,
  );
  if (
    !contract ||
    receipt.resultStrategy !== 'typed_projection' ||
    !acceptedProjectionSchemasFor(contract.resultSchema).includes(receipt.resultSchema)
  ) {
    invalid();
  }
  return receipt;
}

function nonNegativeInteger(value: unknown): number {
  if (!Number.isSafeInteger(value) || (value as number) < 0) invalid();
  return value as number;
}

function parseRecordIndexes(value: unknown, allowEmpty: boolean): readonly number[] {
  const values = strictArray(value);
  if (!allowEmpty && values.length === 0) invalid();
  const indexes = values.map(nonNegativeInteger);
  for (let index = 1; index < indexes.length; index += 1) {
    if (indexes[index]! <= indexes[index - 1]!) invalid();
  }
  return Object.freeze(indexes);
}

function parseAttempt(
  value: unknown,
  provider: DiscoveryCompanyLineageProviderKey,
): DiscoveryCompanyReceiptAttemptV1 {
  const record = ownDataRecord(value, ATTEMPT_KEYS);
  const producerId = expectedProducer(provider, field(record, 'producerId'));
  return Object.freeze({
    producerId,
    receipt: parseSupportedReceipt(
      provider,
      producerId,
      field(record, 'receipt'),
    ),
  });
}

function parseCoverage(
  value: unknown,
  provider: DiscoveryCompanyLineageProviderKey,
): DiscoveryCompanyReceiptCoverageV1 {
  const record = ownDataRecord(value, COVERAGE_KEYS);
  const producerId = expectedProducer(provider, field(record, 'producerId'));
  return Object.freeze({
    producerId,
    receipt: parseSupportedReceipt(
      provider,
      producerId,
      field(record, 'receipt'),
    ),
    recordIndexes: parseRecordIndexes(field(record, 'recordIndexes'), false),
  });
}

function parseObservation(
  value: unknown,
  provider: DiscoveryCompanyLineageProviderKey,
): DiscoveryCompanyReceiptObservation {
  const record = ownDataRecord(value, OBSERVATION_KEYS);
  const invoked = field(record, 'invoked');
  if (typeof invoked !== 'boolean') invalid();
  const failed = field(record, 'failed');
  if (typeof failed !== 'boolean') invalid();
  const rawReceipt = field(record, 'receipt');
  const recordIndexes = parseRecordIndexes(field(record, 'recordIndexes'), true);
  if (!invoked && (rawReceipt !== null || recordIndexes.length > 0)) invalid();
  if (failed && (!invoked || rawReceipt !== null || recordIndexes.length > 0)) invalid();
  const producerId = expectedProducer(provider, field(record, 'producerId'));
  return Object.freeze({
    producerId,
    invoked,
    failed,
    receipt:
      rawReceipt === null
        ? null
        : parseSupportedReceipt(provider, producerId, rawReceipt),
    recordIndexes,
  });
}

export function parseDiscoveryCompanyResultLineage(
  value: unknown,
  expectedProviderKey: unknown,
): DiscoveryCompanyResultLineageV1 {
  try {
    const provider = providerKey(expectedProviderKey);
    const record = ownDataRecord(value, LINEAGE_KEYS);
    if (field(record, 'schemaVersion') !== DISCOVERY_COMPANY_RESULT_LINEAGE_V1) {
      invalid();
    }
    const recordCount = nonNegativeInteger(field(record, 'recordCount'));
    const attemptReceipts = Object.freeze(
      strictArray(field(record, 'attemptReceipts')).map((entry) =>
        parseAttempt(entry, provider),
      ),
    );
    const receiptCoverage = Object.freeze(
      strictArray(field(record, 'receiptCoverage')).map((entry) =>
        parseCoverage(entry, provider),
      ),
    );

    const operationIds = new Set<string>();
    for (const entry of [...attemptReceipts, ...receiptCoverage]) {
      if (operationIds.has(entry.receipt.operationId)) invalid();
      operationIds.add(entry.receipt.operationId);
    }
    const covered = new Set<number>();
    for (const entry of receiptCoverage) {
      for (const index of entry.recordIndexes) {
        if (index >= recordCount || covered.has(index)) invalid();
        covered.add(index);
      }
    }
    if (covered.size !== recordCount) invalid();

    return Object.freeze({
      schemaVersion: DISCOVERY_COMPANY_RESULT_LINEAGE_V1,
      recordCount,
      attemptReceipts,
      receiptCoverage,
    });
  } catch (error) {
    if (isDiscoveryCompanyLineageInvalid(error)) throw error;
    return invalid();
  }
}

export function createDiscoveryCompanyReceiptCollector(input: Readonly<{
  providerKey: DiscoveryCompanyLineageProviderKey;
  producerId: string;
  parentOnDurableReceipt?: (
    producerId: string,
    receipt: DurableExecutionReceipt,
  ) => void;
}>): DiscoveryCompanyReceiptCollector {
  const provider = providerKey(input.providerKey);
  const producerId = expectedProducer(provider, input.producerId);
  const parent = input.parentOnDurableReceipt;
  if (parent !== undefined && typeof parent !== 'function') invalid();
  let state: CollectorState = Object.freeze({ phase: 'idle' });

  const fail = (): never => {
    state = Object.freeze({ phase: 'invalid' });
    return invalid();
  };

  return Object.freeze({
    markExpectedInvocation: () => {
      if (state.phase !== 'idle') fail();
      state = Object.freeze({ phase: 'invoked' });
    },
    markInvocationFailed: () => {
      if (state.phase === 'settled') return;
      if (state.phase !== 'invoked') fail();
      state = Object.freeze({ phase: 'failed' });
    },
    onDurableReceipt: (actualProducerId, value) => {
      if (state.phase === 'terminal' || state.phase === 'forwarding_failed') {
        invalid();
      }
      if (state.phase !== 'invoked' || actualProducerId !== producerId) fail();
      let receipt: DurableExecutionReceipt;
      try {
        receipt = parseSupportedReceipt(provider, producerId, value);
      } catch {
        return fail();
      }
      state = Object.freeze({
        phase: 'forwarding_failed',
        receipt,
        error: undefined,
      });
      try {
        parent?.(actualProducerId, value);
      } catch (error) {
        if (error !== null && typeof error === 'object') {
          PARENT_FORWARDING_FAILURES.add(error);
        }
        state = Object.freeze({ phase: 'forwarding_failed', receipt, error });
        throw error;
      }
      state = Object.freeze({ phase: 'settled', receipt });
    },
    isForwardingFailure: (error) =>
      state.phase === 'forwarding_failed' && Object.is(state.error, error),
    finish: (value) => {
      if (
        state.phase === 'invalid' ||
        state.phase === 'terminal' ||
        state.phase === 'forwarding_failed'
      ) {
        invalid();
      }
      const recordIndexes = parseRecordIndexes(value, true);
      if (
        (state.phase === 'idle' || state.phase === 'failed') &&
        recordIndexes.length > 0
      ) {
        invalid();
      }
      const observation = Object.freeze({
        producerId,
        invoked: state.phase !== 'idle',
        failed: state.phase === 'failed',
        receipt: state.phase === 'settled' ? state.receipt : null,
        recordIndexes,
      });
      state = Object.freeze({ phase: 'terminal' });
      return observation;
    },
  });
}

export function buildDiscoveryCompanyResultLineage(input: Readonly<{
  providerKey: DiscoveryCompanyLineageProviderKey;
  recordCount: number;
  observations: readonly DiscoveryCompanyReceiptObservation[];
}>): DiscoveryCompanyResultLineageV1 | undefined {
  const provider = providerKey(input.providerKey);
  const recordCount = nonNegativeInteger(input.recordCount);
  const observations = Object.freeze(
    strictArray(input.observations).map((observation) =>
      parseObservation(observation, provider),
    ),
  );
  // An invoked call without a receipt has an unknown outcome and voids the lineage; a call
  // proven to have failed produced nothing to attest and is simply left out.
  if (
    observations.some(
      (observation) =>
        observation.invoked && !observation.failed && !observation.receipt,
    )
  ) {
    return undefined;
  }
  const settled = observations.filter(
    (observation): observation is DiscoveryCompanyReceiptObservation & {
      receipt: DurableExecutionReceipt;
    } => observation.invoked && observation.receipt !== null,
  );
  const raw = {
    schemaVersion: DISCOVERY_COMPANY_RESULT_LINEAGE_V1,
    recordCount,
    attemptReceipts: settled
      .filter((observation) => observation.recordIndexes.length === 0)
      .map((observation) => ({
        producerId: observation.producerId,
        receipt: observation.receipt,
      })),
    receiptCoverage: settled
      .filter((observation) => observation.recordIndexes.length > 0)
      .map((observation) => ({
        producerId: observation.producerId,
        receipt: observation.receipt,
        recordIndexes: observation.recordIndexes,
      })),
  };
  return parseDiscoveryCompanyResultLineage(raw, provider);
}

/** Directory's DOM producer uses the persisted query projection, not a budget/model receipt. */
export const DIRECTORY_PROJECTION_RECEIPT_CONTRACT = Object.freeze({
  producerId: DIRECTORY_LISTING_PRODUCER,
  resultSchema: DIRECTORY_LISTING_SCHEMA,
});

export function buildDirectoryCompanyResultLineage(input: Readonly<{
  recordCount: number;
  observations: readonly DiscoveryCompanyReceiptObservation[];
  projected: readonly {
    index: number;
    cardKey: string | undefined;
    projection: DirectoryListingProjection | undefined;
  }[];
}>): DiscoveryCompanyResultLineageV1 | undefined {
  const projected = new Set<number>();
  for (const proof of input.projected) {
    if (projected.has(proof.index) || proof.index < 0 || proof.index >= input.recordCount ||
        proof.projection?.producer !== DIRECTORY_PROJECTION_RECEIPT_CONTRACT.producerId ||
        proof.projection.schema !== DIRECTORY_PROJECTION_RECEIPT_CONTRACT.resultSchema ||
        proof.projection.method !== 'deterministic' ||
        !proof.projection.cards.some(card => card.key === proof.cardKey)) invalid();
    projected.add(proof.index);
  }
  if (projected.size === 0) {
    return buildDiscoveryCompanyResultLineage({ providerKey: 'directory', ...input });
  }
  const modelIndexes = new Map<number, number>();
  for (let index = 0; index < input.recordCount; index += 1) {
    if (!projected.has(index)) modelIndexes.set(index, modelIndexes.size);
  }
  // Validate the model partition even when a mixed query cannot return legacy model-only V1 coverage.
  buildDiscoveryCompanyResultLineage({
    providerKey: 'directory',
    recordCount: modelIndexes.size,
    observations: input.observations.map(observation => ({
      ...observation,
      recordIndexes: observation.recordIndexes.map(index => modelIndexes.get(index) ?? invalid()),
    })),
  });
  return undefined;
}
