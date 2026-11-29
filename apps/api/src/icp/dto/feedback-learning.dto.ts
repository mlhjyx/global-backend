import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsISO8601,
  IsOptional,
  IsString,
  IsUUID,
  Length,
  MaxLength,
} from 'class-validator';

export const FEEDBACK_OUTCOMES = [
  'rejected',
  'replied_positive',
  'booked_meeting',
  'opt_out',
  'wrong_contact',
  'bounced',
] as const;

export type FeedbackOutcome = (typeof FEEDBACK_OUTCOMES)[number];

export const FEEDBACK_REJECTION_REASONS = [
  'wrong_role_peer',
  'wrong_industry',
  'too_small',
  'wrong_country',
  'dead_company',
  'bounced_unreachable',
] as const;

export type FeedbackRejectionReason = (typeof FEEDBACK_REJECTION_REASONS)[number];

export class RecordIcpFeedbackDto {
  @ApiPropertyOptional({ type: 'string', format: 'uuid', description: '关联的线索 ID（可选，服务端可自动补齐公司信息）' })
  @IsOptional()
  @IsUUID()
  leadId?: string;

  @ApiPropertyOptional({ type: 'string', format: 'uuid', description: '关联的规范公司 ID（可选）' })
  @IsOptional()
  @IsUUID()
  companyId?: string;

  @ApiPropertyOptional({ maxLength: 255, description: '公司域名或官网地址（服务端自动规范化去 www.）' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  domain?: string;

  @ApiPropertyOptional({ maxLength: 200, description: '公司名称（可选；若提供 companyId/leadId 可自动回填）' })
  @IsOptional()
  @IsString()
  @MaxLength(200)
  companyName?: string;

  @ApiPropertyOptional({ maxLength: 120, description: '公司所属行业（可选，用于反例上下文与排除沉淀）' })
  @IsOptional()
  @IsString()
  @MaxLength(120)
  industry?: string;

  @ApiProperty({ enum: [...FEEDBACK_OUTCOMES], description: '真实外联或人工审核结果类型' })
  @IsIn(FEEDBACK_OUTCOMES)
  outcome!: FeedbackOutcome;

  @ApiPropertyOptional({
    enum: [...FEEDBACK_REJECTION_REASONS],
    description: '当 outcome 为 rejected 时的结构化驳回原因',
  })
  @IsOptional()
  @IsIn(FEEDBACK_REJECTION_REASONS)
  rejectionReason?: FeedbackRejectionReason;

  @ApiPropertyOptional({
    type: [String],
    maxItems: 10,
    description: '可选：补充沉淀到 peer_exclusions.excluded_keywords 的排除关键词',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @Length(1, 80, { each: true })
  excludedKeywords?: string[];

  @ApiPropertyOptional({ maxLength: 500, description: '可选人工备注（写入反例前会自动脱敏去除个人邮箱与电话）' })
  @IsOptional()
  @IsString()
  @MaxLength(500)
  note?: string;
}

export const FEEDBACK_SUMMARY_SCHEMA = {
  type: 'object',
  required: [
    'icpId',
    'icpName',
    'icpVersion',
    'excludedDomains',
    'excludedKeywords',
    'excludedBusinessModels',
    'counterExamples',
    'positiveExamples',
    'stats',
  ],
  properties: {
    icpId: { type: 'string', format: 'uuid' },
    icpName: { type: 'string' },
    icpVersion: { type: 'integer' },
    excludedDomains: { type: 'array', items: { type: 'string' } },
    excludedKeywords: { type: 'array', items: { type: 'string' } },
    excludedBusinessModels: { type: 'array', items: { type: 'string' } },
    counterExamples: {
      type: 'array',
      items: {
        type: 'object',
        required: ['domain', 'companyName', 'industry', 'outcome', 'reason', 'note', 'recordedAt'],
        properties: {
          domain: { type: 'string', nullable: true },
          companyName: { type: 'string', nullable: true },
          industry: { type: 'string', nullable: true },
          outcome: { type: 'string', enum: [...FEEDBACK_OUTCOMES] },
          reason: { type: 'string', enum: [...FEEDBACK_REJECTION_REASONS, 'unspecified'] },
          note: { type: 'string', nullable: true },
          recordedAt: { type: 'string', format: 'date-time' },
        },
      },
    },
    positiveExamples: {
      type: 'array',
      items: {
        type: 'object',
        required: ['domain', 'companyName', 'industry', 'outcome', 'recordedAt'],
        properties: {
          domain: { type: 'string', nullable: true },
          companyName: { type: 'string', nullable: true },
          industry: { type: 'string', nullable: true },
          outcome: { type: 'string', enum: ['replied_positive', 'booked_meeting'] },
          recordedAt: { type: 'string', format: 'date-time' },
        },
      },
    },
    stats: {
      type: 'object',
      required: ['totalRecorded', 'outcomeCounts', 'rejectionReasonCounts', 'lastRecordedAt'],
      properties: {
        totalRecorded: { type: 'integer' },
        outcomeCounts: { type: 'object', additionalProperties: { type: 'integer' } },
        rejectionReasonCounts: { type: 'object', additionalProperties: { type: 'integer' } },
        lastRecordedAt: { type: 'string', format: 'date-time', nullable: true },
      },
    },
  },
} as const;

export const RECORD_FEEDBACK_RESPONSE_SCHEMA = {
  type: 'object',
  required: ['icpId', 'icpVersion', 'recorded', 'appliedRules', 'summary'],
  properties: {
    icpId: { type: 'string', format: 'uuid' },
    icpVersion: { type: 'integer' },
    recorded: {
      type: 'object',
      required: ['outcome', 'rejectionReason', 'domain', 'companyId', 'leadId', 'recordedAt'],
      properties: {
        outcome: { type: 'string', enum: [...FEEDBACK_OUTCOMES] },
        rejectionReason: { type: 'string', enum: [...FEEDBACK_REJECTION_REASONS], nullable: true },
        domain: { type: 'string', nullable: true },
        companyId: { type: 'string', format: 'uuid', nullable: true },
        leadId: { type: 'string', format: 'uuid', nullable: true },
        recordedAt: { type: 'string', format: 'date-time' },
      },
    },
    appliedRules: {
      type: 'object',
      required: ['addedExcludedDomain', 'addedExcludedKeywords', 'addedCounterExample'],
      properties: {
        addedExcludedDomain: { type: 'string', nullable: true },
        addedExcludedKeywords: { type: 'array', items: { type: 'string' } },
        addedCounterExample: { type: 'boolean' },
      },
    },
    summary: FEEDBACK_SUMMARY_SCHEMA,
  },
} as const;

export const OUTREACH_OUTCOME_EVENT_TYPES = [
  'outreach_reply_positive',
  'opportunity_created',
  'opportunity_won',
  'outreach_hard_bounce',
] as const;

export type OutreachOutcomeEventType = (typeof OUTREACH_OUTCOME_EVENT_TYPES)[number];

export class RecordOutreachOutcomeDto {
  @ApiProperty({ minLength: 1, maxLength: 128, description: '幂等事件键（如外联回复或商机记录 UUID，不得含个人邮箱）' })
  @IsString()
  @Length(1, 128)
  eventId!: string;

  @ApiProperty({
    enum: [...OUTREACH_OUTCOME_EVENT_TYPES],
    description: '外联正向回复、商机推进或硬退信信号类型',
  })
  @IsIn(OUTREACH_OUTCOME_EVENT_TYPES)
  eventType!: OutreachOutcomeEventType;

  @ApiPropertyOptional({ type: 'string', format: 'uuid', description: '关联的线索 ID（icpId 与 leadId 至少提供其一）' })
  @IsOptional()
  @IsUUID()
  leadId?: string;

  @ApiPropertyOptional({ type: 'string', format: 'uuid', description: '关联的 ICP ID（省略时按 leadId 自动反查）' })
  @IsOptional()
  @IsUUID()
  icpId?: string;

  @ApiPropertyOptional({ type: 'string', format: 'uuid', description: '关联的规范公司 ID（可选，省略时按 lead 自动补齐）' })
  @IsOptional()
  @IsUUID()
  canonicalCompanyId?: string;

  @ApiPropertyOptional({ maxLength: 255, description: '公司域名（非 PII，严禁包含 @）' })
  @IsOptional()
  @IsString()
  @MaxLength(255)
  companyDomain?: string;

  @ApiPropertyOptional({ type: 'string', format: 'uuid', description: '匿名联系人引用 ID（仅 UUID，严禁明文邮箱/姓名）' })
  @IsOptional()
  @IsUUID()
  contactRef?: string;

  @ApiPropertyOptional({ format: 'date-time', description: '事件发生时间（ISO-8601，省略时使用服务端当前时间）' })
  @IsOptional()
  @IsISO8601()
  occurredAt?: string;

  @ApiPropertyOptional({ maxLength: 64, description: '非 PII 回复意图标签（如 interested / quote_request）' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  intent?: string;

  @ApiPropertyOptional({ maxLength: 64, description: '非 PII 商机阶段（如 QGO / SAO / WON）' })
  @IsOptional()
  @IsString()
  @MaxLength(64)
  stage?: string;

  @ApiPropertyOptional({ maxLength: 300, description: '可选简短备注（服务端强制去除邮箱/电话/个人领英）' })
  @IsOptional()
  @IsString()
  @MaxLength(300)
  note?: string;
}

export const RECORD_OUTREACH_OUTCOME_RESPONSE_SCHEMA = {
  type: 'object',
  required: [
    'icpId',
    'icpVersion',
    'leadId',
    'canonicalCompanyId',
    'eventId',
    'eventType',
    'deduplicated',
    'leadOutcomeId',
    'memoryRecorded',
    'calibration',
    'recordedAt',
  ],
  properties: {
    icpId: { type: 'string', format: 'uuid' },
    icpVersion: { type: 'integer' },
    leadId: { type: 'string', format: 'uuid', nullable: true },
    canonicalCompanyId: { type: 'string', format: 'uuid', nullable: true },
    eventId: { type: 'string' },
    eventType: { type: 'string', enum: [...OUTREACH_OUTCOME_EVENT_TYPES] },
    deduplicated: { type: 'boolean' },
    leadOutcomeId: { type: 'string', format: 'uuid', nullable: true },
    memoryRecorded: { type: 'boolean' },
    calibration: {
      type: 'object',
      required: [
        'positiveSignals',
        'negativeSignals',
        'replyPositiveCount',
        'opportunityCreatedCount',
        'opportunityWonCount',
        'hardBounceCount',
        'scoreDeltaApplied',
      ],
      properties: {
        positiveSignals: { type: 'integer' },
        negativeSignals: { type: 'integer' },
        replyPositiveCount: { type: 'integer' },
        opportunityCreatedCount: { type: 'integer' },
        opportunityWonCount: { type: 'integer' },
        hardBounceCount: { type: 'integer' },
        scoreDeltaApplied: { type: 'integer' },
      },
    },
    recordedAt: { type: 'string', format: 'date-time' },
  },
} as const;
