import type { SchemaObject } from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';
import { NUMBER_ATTRIBUTION_METHODS, NUMBER_CHANNEL_KINDS, NUMBER_CREDIBILITY_TIERS, NUMBER_LABEL_STATUSES, NUMBER_PAGE_LOCATIONS } from './number-attribution';
import {
  COMPANY_CONTACT_CHANNEL_KINDS,
  CONTACT_OUTREACH_MODES,
  CONTACT_PHONE_TYPES,
} from './contact-channel-types';

/**
 * 联系方式全覆盖 PR-3 共享 OpenAPI schema 片段（供 `discovery.controller.ts` 与 `lead.controller.ts` 复用）。
 * 所有对既有响应对象的扩展均保持非破坏性（新增字段一律可选；可扩展枚举不收紧或破坏既有响应合同）。
 */

export const CHANNEL_SUPPRESSION_STATUS_SCHEMA = {
  type: 'object',
  required: ['suppressed', 'reason', 'actorId', 'suppressedAt', 'revocable', 'scope'],
  properties: {
    suppressed: { type: 'boolean' },
    reason: { type: 'string', nullable: true },
    actorId: { type: 'string', nullable: true },
    suppressedAt: { type: 'string', format: 'date-time', nullable: true },
    revocable: { type: 'boolean' },
    scope: { type: 'string', enum: ['workspace', 'global'], nullable: true },
  },
} as const;

export const UNIFIED_CONTACT_SUPPRESSION_SCHEMA = {
  type: 'object',
  required: ['suppressed', 'scope', 'reason', 'actorId', 'suppressedAt', 'revocable'],
  properties: {
    suppressed: { type: 'boolean' },
    scope: {
      type: 'string',
      enum: ['channel', 'contact', 'company', 'domain'],
      nullable: true,
    },
    reason: { type: 'string', nullable: true },
    actorId: { type: 'string', nullable: true },
    suppressedAt: { type: 'string', format: 'date-time', nullable: true },
    revocable: { type: 'boolean' },
  },
} as const;

export const COMPANY_CHANNEL_ITEM_SCHEMA = {
  type: 'object',
  required: ['channel', 'value', 'status', 'source_type'],
  properties: {
    channel: {
      type: 'string',
      description: `公司级 19 类联系方式枚举：${COMPANY_CONTACT_CHANNEL_KINDS.join(' | ')}`,
    },
    value: { type: 'string' },
    email_type: { type: 'string', nullable: true },
    phone_type: {
      type: 'string',
      nullable: true,
      description: `电话细分类型：${CONTACT_PHONE_TYPES.join(' | ')}`,
    },
    phone_ext: { type: 'string', nullable: true },
    subject_verified: {
      type: 'boolean',
      description: '是否经官网自有源确认主体归属；false 表示第三方来源待核（D3=A）',
    },
    status: { type: 'string' },
    source_type: { type: 'string' },
    acquisition_method: { type: 'string', nullable: true },
    published_on_official_site_other_domain: { type: 'boolean' },
    source_url: { type: 'string', nullable: true },
    first_seen_at: { type: 'string', format: 'date-time', nullable: true },
    last_seen_at: { type: 'string', format: 'date-time', nullable: true },
    action_href: { type: 'string', nullable: true },
    copy_value: { type: 'string', nullable: true },
    outreach_mode: {
      type: 'string',
      enum: [...CONTACT_OUTREACH_MODES],
    },
    suppression: CHANNEL_SUPPRESSION_STATUS_SCHEMA,
    imageReviewId: { type: 'string', format: 'uuid', description: '图片渠道复核目标 ID，须同时指定线索及类型' },
    review: { type: 'string', enum: ['PENDING'] },
    review_reason: { type: 'string', enum: ['IMAGE_OCR'] },
    source: { type: 'string', enum: ['image_ocr'] },
  },
} as const;

export const SOCIAL_PROFILE_ITEM_SCHEMA = {
  type: 'object',
  required: ['platform', 'url', 'source'],
  properties: {
    platform: { type: 'string' },
    url: { type: 'string' },
    source: { type: 'string' },
    subject_verified: { type: 'boolean' },
    suppression: CHANNEL_SUPPRESSION_STATUS_SCHEMA,
  },
} as const;

const IMAGE_REVIEW_PROPERTIES = {
  imageReviewId: COMPANY_CHANNEL_ITEM_SCHEMA.properties.imageReviewId,
  review: COMPANY_CHANNEL_ITEM_SCHEMA.properties.review,
  review_reason: COMPANY_CHANNEL_ITEM_SCHEMA.properties.review_reason,
  source: COMPANY_CHANNEL_ITEM_SCHEMA.properties.source,
} as const;

export const UNIFIED_CONTACT_METHOD_SCHEMA = {
  type: 'object',
  required: [
    'scope',
    'companyId',
    'companyName',
    'companyCountry',
    'contactId',
    'personFullName',
    'personTitle',
    'buyingRole',
    'affiliationStatus',
    'channel',
    'value',
    'phoneType',
    'phoneExt',
    'emailType',
    'actionHref',
    'copyValue',
    'sourceUrl',
    'sourceType',
    'acquisitionMethod',
    'firstSeenAt',
    'lastSeenAt',
    'verificationState',
    'subjectVerified',
    'suppression',
    'outreachMode',
  ],
  properties: {
    ...IMAGE_REVIEW_PROPERTIES,
    scope: { type: 'string', enum: ['PERSON', 'COMPANY'] },
    companyId: { type: 'string', format: 'uuid' },
    companyName: { type: 'string' },
    companyCountry: { type: 'string', nullable: true },
    contactId: { type: 'string', format: 'uuid', nullable: true },
    personFullName: { type: 'string', nullable: true },
    personTitle: { type: 'string', nullable: true },
    buyingRole: { type: 'string', nullable: true },
    affiliationStatus: { type: 'string', nullable: true },
    channel: {
      type: 'string',
      description: `统一 19 类联系方式枚举：${COMPANY_CONTACT_CHANNEL_KINDS.join(' | ')}`,
    },
    value: { type: 'string' },
    phoneType: {
      type: 'string',
      nullable: true,
      description: `电话细分类型：${CONTACT_PHONE_TYPES.join(' | ')}`,
    },
    phoneExt: { type: 'string', nullable: true },
    emailType: { type: 'string', nullable: true },
    actionHref: { type: 'string', nullable: true },
    copyValue: { type: 'string', nullable: true },
    sourceUrl: { type: 'string', nullable: true },
    sourceType: { type: 'string', nullable: true },
    acquisitionMethod: { type: 'string', nullable: true },
    firstSeenAt: { type: 'string', format: 'date-time', nullable: true },
    lastSeenAt: { type: 'string', format: 'date-time', nullable: true },
    verificationState: {
      type: 'string',
      enum: ['VALID', 'UNVERIFIED', 'RISKY', 'INVALID'],
    },
    subjectVerified: { type: 'boolean' },
    suppression: UNIFIED_CONTACT_SUPPRESSION_SCHEMA,
    outreachMode: {
      type: 'string',
      enum: [...CONTACT_OUTREACH_MODES],
    },
  },
} as const;

// These extensions are exclusive to the dual-scope company detail.
const DETAIL_ATTRIBUTION_PROPERTIES = {
  publishedCategory: { type: 'string', enum: ['COMPANY_HOTLINE', 'UNVERIFIED'], nullable: true },
  unassignedReason: { type: 'string', nullable: true },
  roleStatus: { type: 'string', nullable: true },
  labelStatus: { type: 'string', nullable: true },
  rawLabel: { type: 'string', nullable: true },
  pageLocation: { type: 'string', nullable: true },
  attributionMethod: { type: 'string', nullable: true },
  credibilityTier: { type: 'string', nullable: true },
  confidence: { type: 'integer', minimum: 0, maximum: 100, nullable: true },
  alsoCompanyHotline: { type: 'boolean' },
} as const;

export const PUBLISHED_NUMBER_SCHEMA = {
  type: 'object',
  required: [...UNIFIED_CONTACT_METHOD_SCHEMA.required, ...Object.keys(DETAIL_ATTRIBUTION_PROPERTIES), 'id'],
  properties: {
    ...UNIFIED_CONTACT_METHOD_SCHEMA.properties, ...DETAIL_ATTRIBUTION_PROPERTIES,
    id: { type: 'string', format: 'uuid' },
    scope: { type: 'string', enum: ['PUBLISHED_NUMBER'] },
    outreachPhoneE164: { type: 'string', nullable: true, pattern: '^\\+[1-9][0-9]{6,14}$', description: '本条号码用于实时停联检查的 E.164 值，纯句柄为 null' },
    channel: { type: 'string', enum: [...NUMBER_CHANNEL_KINDS] },
    publishedCategory: { type: 'string', enum: ['COMPANY_HOTLINE', 'UNVERIFIED'] },
    actionHref: { type: 'string', nullable: true }, copyValue: { type: 'string', nullable: true },
    outreachMode: { type: 'string', enum: ['BLOCKED', 'MANUAL_DIRECT'] },
    labelStatus: { type: 'string', enum: [...NUMBER_LABEL_STATUSES] },
    pageLocation: { type: 'string', enum: [...NUMBER_PAGE_LOCATIONS] },
    attributionMethod: { type: 'string', enum: [...NUMBER_ATTRIBUTION_METHODS] },
    credibilityTier: { type: 'string', enum: [...NUMBER_CREDIBILITY_TIERS] },
    confidence: { type: 'integer', minimum: 1, maximum: 100 },
  },
} as const;

export const DETAIL_CONTACT_METHOD_SCHEMA = {
  ...UNIFIED_CONTACT_METHOD_SCHEMA,
  properties: {
    ...UNIFIED_CONTACT_METHOD_SCHEMA.properties, ...DETAIL_ATTRIBUTION_PROPERTIES,
    id: { type: 'string', format: 'uuid', description: '公布号码 ID，仅 scope=PUBLISHED_NUMBER 时提供' },
  },
} as const;

export const ASSIGN_NUMBER_BODY: SchemaObject = {
  oneOf: [
    { type: 'object', additionalProperties: false, required: ['contactId'],
      properties: { contactId: { type: 'string', format: 'uuid' } } },
    { type: 'object', additionalProperties: false, required: ['fullName', 'roleStatus', 'title'],
      properties: {
        fullName: { type: 'string', minLength: 1, maxLength: 200 },
        title: { type: 'string', minLength: 1, maxLength: 200 },
        roleStatus: { type: 'string', enum: ['CONFIRMED', 'CONTEXT_INFERRED'] },
      } },
    { type: 'object', additionalProperties: false, required: ['fullName', 'roleStatus'],
      properties: {
        fullName: { type: 'string', minLength: 1, maxLength: 200 },
        title: { type: 'string', minLength: 1, maxLength: 200 },
        roleStatus: { type: 'string', enum: ['UNKNOWN_NEEDS_ENRICH'] },
      } },
  ],
};

export const ASSIGN_NUMBER_RESULT = {
  type: 'object', additionalProperties: false, required: ['numberId', 'contactId', 'alsoCompanyHotline'],
  properties: {
    numberId: { type: 'string', format: 'uuid' }, contactId: { type: 'string', format: 'uuid' },
    alsoCompanyHotline: { type: 'boolean' },
  },
};
