/**
 * channel-manifest/v1 五通用协议驱动与治理生命周期契约子模式（GainOS Wave 3 支柱 4）。
 *
 * 与 `channel-manifest.ts` 共同组成单一真值：
 *   - `rest_json_api`：结构化 JSON API（原有 records/pagination/fieldMapping）
 *   - `bulk_dump_stream`：政府开放工商库 / 行业协会批量数据流（CSV/TSV/JSONL/NDJSON/XML + gzip/zip）
 *   - `html_directory`：零 LLM 运行成本确定性 HTML 目录抽取（CSS / JSON-LD / Regex / Hybrid）
 *   - `federated_search_maps`：联邦搜索/地图声明式查询模板
 *   - `sdk_plugin`：特种协议（如 VIES SOAP）白名单逃生舱
 */

export const BULK_DUMP_FORMATS = ['csv', 'tsv', 'jsonl', 'ndjson', 'xml'] as const;
export type BulkDumpFormat = (typeof BULK_DUMP_FORMATS)[number];

export const BULK_DUMP_COMPRESSIONS = ['none', 'gzip', 'zip'] as const;
export type BulkDumpCompression = (typeof BULK_DUMP_COMPRESSIONS)[number];

export const BULK_DUMP_PII_POLICIES = ['strip_and_audit', 'reject_record'] as const;
export type BulkDumpPiiPolicy = (typeof BULK_DUMP_PII_POLICIES)[number];

export const HTML_DIRECTORY_STRATEGIES = ['css', 'json_ld', 'regex', 'hybrid'] as const;
export type HtmlDirectoryStrategy = (typeof HTML_DIRECTORY_STRATEGIES)[number];

export const FEDERATED_SEARCH_PROVIDERS = [
  'serper',
  'exa',
  'google_places',
  'osm',
  'wikidata',
  'searxng',
] as const;
export type FederatedSearchProvider = (typeof FEDERATED_SEARCH_PROVIDERS)[number];

export const SDK_PLUGIN_PROTOCOLS = ['soap', 'graphql', 'grpc', 'custom_http'] as const;
export type SdkPluginProtocol = (typeof SDK_PLUGIN_PROTOCOLS)[number];

export const BULK_DUMP_OPERATING_STATUSES = [
  'active',
  'dormant',
  'liquidation',
  'dissolved',
  'unknown',
] as const;
export type BulkDumpOperatingStatus = (typeof BULK_DUMP_OPERATING_STATUSES)[number];

const nonEmptyShort = { type: 'string', minLength: 1, maxLength: 128 } as const;
const fieldPointer = { type: 'string', minLength: 1, maxLength: 256 } as const;

export const BULK_DUMP_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['format', 'scheme', 'fields'],
  properties: {
    format: { enum: [...BULK_DUMP_FORMATS] },
    compression: { enum: [...BULK_DUMP_COMPRESSIONS], default: 'none' },
    zipEntryPattern: { type: 'string', minLength: 1, maxLength: 200 },
    delimiter: { type: 'string', minLength: 1, maxLength: 1 },
    encoding: { enum: ['utf-8', 'latin1'], default: 'utf-8' },
    xmlRecordTag: {
      type: 'string',
      minLength: 1,
      maxLength: 64,
      pattern: '^[A-Za-z_][A-Za-z0-9_:-]*$',
    },
    jsonRecordsPath: { type: 'string', maxLength: 256 },
    scheme: { type: 'string', minLength: 2, maxLength: 40, pattern: '^[a-z0-9_]+$' },
    frameKey: { type: 'string', minLength: 3, maxLength: 80, pattern: '^[a-z0-9_]+$' },
    defaultCountry: { type: 'string', pattern: '^[A-Z]{2}$' },
    naceVersion: { type: 'string', maxLength: 24 },
    sourceKind: { enum: ['public_registry', 'public_directory', 'public_trade_fair'], default: 'public_registry' },
    checkpointIntervalRows: { type: 'integer', minimum: 1, maximum: 100000, default: 1000 },
    maxMemoryRows: { type: 'integer', minimum: 1, maximum: 10000, default: 500 },
    piiPolicy: { enum: [...BULK_DUMP_PII_POLICIES], default: 'strip_and_audit' },
    skipFilters: {
      type: 'array',
      maxItems: 20,
      items: {
        type: 'object',
        additionalProperties: false,
        required: ['field'],
        properties: {
          field: fieldPointer,
          equals: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 120 } },
          notEquals: { type: 'array', maxItems: 50, items: { type: 'string', maxLength: 120 } },
          prefix: { type: 'string', minLength: 1, maxLength: 64 },
        },
      },
    },
    fields: {
      type: 'object',
      additionalProperties: false,
      required: ['name'],
      properties: {
        regNumber: fieldPointer,
        name: fieldPointer,
        country: fieldPointer,
        status: fieldPointer,
        legalForm: fieldPointer,
        city: fieldPointer,
        region: fieldPointer,
        postalCode: fieldPointer,
        nace: fieldPointer,
        vatId: fieldPointer,
        lei: fieldPointer,
        website: fieldPointer,
        industry: fieldPointer,
        products: fieldPointer,
        keywords: fieldPointer,
        roleEmail: fieldPointer,
        phone: fieldPointer,
        attributes: {
          type: 'object',
          maxProperties: 12,
          additionalProperties: fieldPointer,
        },
      },
    },
    statusMap: {
      type: 'object',
      additionalProperties: { enum: [...BULK_DUMP_OPERATING_STATUSES] },
    },
    legalFormMap: {
      type: 'object',
      additionalProperties: { type: 'string', minLength: 1, maxLength: 80 },
    },
  },
} as const;

export const HTML_DIRECTORY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['strategy'],
  properties: {
    strategy: { enum: [...HTML_DIRECTORY_STRATEGIES] },
    itemSelector: { type: 'string', maxLength: 200 },
    itemUrlSelector: { type: 'string', maxLength: 200 },
    fields: {
      type: 'object',
      additionalProperties: false,
      properties: {
        name: { type: 'string', maxLength: 200 },
        website: { type: 'string', maxLength: 200 },
        country: { type: 'string', maxLength: 200 },
        industry: { type: 'string', maxLength: 200 },
        products: { type: 'string', maxLength: 200 },
        keywords: { type: 'string', maxLength: 200 },
        city: { type: 'string', maxLength: 200 },
      },
    },
    jsonLdTypes: {
      type: 'array',
      maxItems: 12,
      items: { type: 'string', minLength: 1, maxLength: 64 },
    },
    regexPatterns: {
      type: 'object',
      additionalProperties: false,
      properties: {
        record: { type: 'string', minLength: 1, maxLength: 400 },
        name: { type: 'string', minLength: 1, maxLength: 300 },
        website: { type: 'string', minLength: 1, maxLength: 300 },
        country: { type: 'string', minLength: 1, maxLength: 200 },
        industry: { type: 'string', minLength: 1, maxLength: 200 },
      },
    },
    pagination: {
      type: 'object',
      additionalProperties: false,
      properties: {
        nextLinkSelector: { type: 'string', maxLength: 200 },
        urlTemplate: { type: 'string', maxLength: 2048 },
        maxPages: { type: 'integer', minimum: 1, maximum: 100, default: 1 },
      },
    },
    excludeSelfDomains: {
      type: 'array',
      maxItems: 20,
      items: { type: 'string', minLength: 3, maxLength: 253 },
    },
    defaultCountry: { type: 'string', pattern: '^[A-Z]{2}$' },
    defaultIndustry: { type: 'string', maxLength: 120 },
    synthesizedBy: {
      type: 'object',
      additionalProperties: false,
      properties: {
        model: nonEmptyShort,
        synthesizedAt: { type: 'string', maxLength: 64 },
        sampleUrl: { type: 'string', maxLength: 2048, pattern: '^https://' },
        sampleSha256: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      },
    },
  },
} as const;

export const FEDERATED_SEARCH_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['provider', 'queryTemplates'],
  properties: {
    provider: { enum: [...FEDERATED_SEARCH_PROVIDERS] },
    queryTemplates: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: { type: 'string', minLength: 2, maxLength: 300 },
    },
    countryScope: {
      type: 'array',
      maxItems: 200,
      items: { type: 'string', pattern: '^[A-Z]{2}$' },
    },
    maxResultsPerQuery: { type: 'integer', minimum: 1, maximum: 100, default: 20 },
    sourceKind: {
      enum: ['public_search', 'public_directory', 'public_registry'],
      default: 'public_search',
    },
  },
} as const;

export const SDK_PLUGIN_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['pluginKey', 'protocol', 'operations'],
  properties: {
    pluginKey: { type: 'string', minLength: 2, maxLength: 64, pattern: '^[a-z0-9_.-]+$' },
    protocol: { enum: [...SDK_PLUGIN_PROTOCOLS] },
    operations: {
      type: 'array',
      minItems: 1,
      maxItems: 20,
      items: { type: 'string', minLength: 1, maxLength: 64 },
    },
    config: {
      type: 'object',
      maxProperties: 20,
      additionalProperties: {
        oneOf: [{ type: 'string', maxLength: 512 }, { type: 'number' }, { type: 'boolean' }],
      },
    },
  },
} as const;

export interface BulkDumpSkipFilter {
  field: string;
  equals?: string[];
  notEquals?: string[];
  prefix?: string;
}

export interface BulkDumpManifestConfig {
  format: BulkDumpFormat;
  compression?: BulkDumpCompression;
  zipEntryPattern?: string;
  delimiter?: string;
  encoding?: 'utf-8' | 'latin1';
  xmlRecordTag?: string;
  jsonRecordsPath?: string;
  scheme: string;
  frameKey?: string;
  defaultCountry?: string;
  naceVersion?: string;
  sourceKind?: 'public_registry' | 'public_directory' | 'public_trade_fair';
  checkpointIntervalRows?: number;
  maxMemoryRows?: number;
  piiPolicy?: BulkDumpPiiPolicy;
  skipFilters?: BulkDumpSkipFilter[];
  fields: {
    regNumber?: string;
    name: string;
    country?: string;
    status?: string;
    legalForm?: string;
    city?: string;
    region?: string;
    postalCode?: string;
    nace?: string;
    vatId?: string;
    lei?: string;
    website?: string;
    industry?: string;
    products?: string;
    keywords?: string;
    roleEmail?: string;
    phone?: string;
    attributes?: Record<string, string>;
  };
  statusMap?: Record<string, BulkDumpOperatingStatus>;
  legalFormMap?: Record<string, string>;
}

export interface HtmlDirectoryManifestConfig {
  strategy: HtmlDirectoryStrategy;
  itemSelector?: string;
  itemUrlSelector?: string;
  fields?: {
    name?: string;
    website?: string;
    country?: string;
    industry?: string;
    products?: string;
    keywords?: string;
    city?: string;
  };
  jsonLdTypes?: string[];
  regexPatterns?: {
    record?: string;
    name?: string;
    website?: string;
    country?: string;
    industry?: string;
  };
  pagination?: {
    nextLinkSelector?: string;
    urlTemplate?: string;
    maxPages?: number;
  };
  excludeSelfDomains?: string[];
  defaultCountry?: string;
  defaultIndustry?: string;
  synthesizedBy?: {
    model?: string;
    synthesizedAt?: string;
    sampleUrl?: string;
    sampleSha256?: string;
  };
}

export interface FederatedSearchManifestConfig {
  provider: FederatedSearchProvider;
  queryTemplates: string[];
  countryScope?: string[];
  maxResultsPerQuery?: number;
  sourceKind?: 'public_search' | 'public_directory' | 'public_registry';
}

export interface SdkPluginManifestConfig {
  pluginKey: string;
  protocol: SdkPluginProtocol;
  operations: string[];
  config?: Record<string, string | number | boolean>;
}

export interface ChannelLifecycleManifestConfig {
  stage?: 'DRAFT' | 'PROBE' | 'CANARY' | 'ACTIVE' | 'DEGRADED' | 'SELF_HEALING';
  minProbeRecords?: number;
  minCompletenessScore?: number;
  zeroResultDegradeThreshold?: number;
}
