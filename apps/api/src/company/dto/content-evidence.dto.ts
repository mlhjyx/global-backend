import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import {
  ArrayMaxSize,
  IsArray,
  IsDefined,
  IsIn,
  IsOptional,
  IsString,
  Length,
  MaxLength,
  ValidateIf,
} from 'class-validator';

export const CONTENT_EVIDENCE_PURPOSES = ['email', 'whatsapp', 'social', 'site'] as const;
export type ContentEvidencePurpose = (typeof CONTENT_EVIDENCE_PURPOSES)[number];

export const CONTENT_EVIDENCE_SOURCE_TYPES = [
  'website',
  'seller_document',
  'onboarding',
  'manual',
  'unknown',
] as const;
export type ContentEvidenceSourceType = (typeof CONTENT_EVIDENCE_SOURCE_TYPES)[number];

export const CONTENT_EVIDENCE_GAP_CODES = [
  'NO_OFFERING_SELECTED',
  'OFFERING_ID_INVALID',
  'OFFERING_NOT_FOUND',
  'WRONG_SELLER_OFFERING',
  'OFFERING_WITHDRAWN',
  'NO_APPROVED_FACTS',
  'MISSING_LEAD_TIME',
  'MISSING_SPECIFICATION',
  'MISSING_MOQ',
  'CLAIM_NOT_APPROVED',
  'CLAIM_EXPIRED',
  'CLAIM_REVOKED',
  'STALE_OR_UNAVAILABLE_DOCUMENT',
  'CONFLICTING_FACT',
  'UNGROUNDED_FACT',
  'PURPOSE_NOT_ALLOWED',
  'CUSTOMER_EXCLUSIVE_FACT',
] as const;
export type ContentEvidenceGapCode = (typeof CONTENT_EVIDENCE_GAP_CODES)[number];

export const CONTENT_EVIDENCE_ISSUE_CODES = [
  'OFFERING_SCOPE_INVALID',
  'WRONG_SELLER_OFFERING',
  'OFFERING_WITHDRAWN',
  'NO_APPROVED_FACTS',
  'EVIDENCE_NOT_FOUND',
  'WRONG_SELLER_EVIDENCE',
  'EVIDENCE_NOT_APPROVED',
  'EVIDENCE_REVOKED',
  'EVIDENCE_EXPIRED',
  'EVIDENCE_DOCUMENT_STALE',
  'EVIDENCE_IN_CONFLICT',
  'EVIDENCE_OUT_OF_PRODUCT_SCOPE',
  'STALE_FACT_VERSION',
  'EVIDENCE_REVISION_CHANGED',
  'STALE_CACHE_KEY',
  'PURPOSE_NOT_ALLOWED',
  'CUSTOMER_EXCLUSIVE_FACT',
  'PRIVATE_QUOTE_IN_PUBLIC_CONTENT',
  'PII_NOT_ALLOWED_IN_PUBLIC',
  'REVOKED_CLAIM_REFERENCED',
  'EXPIRED_CLAIM_REFERENCED',
  'UNAPPROVED_CLAIM_REFERENCED',
  'STALE_DOCUMENT_CLAIM_REFERENCED',
  'CONFLICTING_CLAIM_REFERENCED',
  'WRONG_MODEL_CODE',
  'OUT_OF_SCOPE_OFFERING_MENTIONED',
  'UNGROUNDED_QUANTITY',
  'FABRICATED_LEAD_TIME',
  'UNVERIFIED_CERTIFICATION',
  'UNVERIFIED_COMMERCIAL_COMMITMENT',
  'UNSAFE_DIRECTIVE_IN_TEXT',
] as const;
export type ContentEvidenceIssueCode = (typeof CONTENT_EVIDENCE_ISSUE_CODES)[number];

export class ContentEvidenceRequestDto {
  @ApiProperty({
    type: [String],
    maxItems: 20,
    description:
      '目标产品 Offering UUID 列表（支持 `<uuid>` 或 `offering:<uuid>`；social 企业级公开动态允许传空数组 `[]`）',
    example: ['30000000-0000-4000-8000-000000000100'],
  })
  @IsDefined()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @Length(1, 128, { each: true })
  offeringIds!: string[];

  @ApiProperty({
    enum: CONTENT_EVIDENCE_PURPOSES,
    description: '内容用途：单客沟通（email / whatsapp）或公开内容（social / site）',
    example: 'email',
  })
  @IsDefined()
  @IsIn(CONTENT_EVIDENCE_PURPOSES)
  purpose!: ContentEvidencePurpose;

  @ApiPropertyOptional({
    type: String,
    maxLength: 20000,
    description: '可选：待复核文稿正文（已生成草稿、手改、粘贴或翻译后的文本）',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @MaxLength(20000)
  text?: string;

  @ApiPropertyOptional({
    type: [String],
    maxItems: 100,
    description:
      '可选：文稿绑定的证据或事实标识（支持 `evidenceId`、`fact.id` 或带版本锁定的 `<claimId>@v<version>`）',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(100)
  @IsString({ each: true })
  @Length(1, 160, { each: true })
  evidenceIds?: string[];

  @ApiPropertyOptional({
    type: String,
    maxLength: 128,
    description: '可选：取材时记录的证据修订摘要，发前复核用于检测事实或附件变更',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @Length(1, 128)
  expectedEvidenceRevision?: string;

  @ApiPropertyOptional({
    type: String,
    maxLength: 256,
    description: '可选：取材时记录的复合缓存键（含空间、卖家、产品、用途、权限与证据修订）',
  })
  @IsOptional()
  @ValidateIf((_, value) => value !== undefined)
  @IsString()
  @Length(1, 256)
  expectedCacheKey?: string;
}

export class ContentEvidenceOfferingSummaryDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ example: 'VP-100 氟橡胶真空泵密封件' })
  name!: string;

  @ApiProperty({ type: String, nullable: true })
  description!: string | null;

  @ApiProperty({ type: String, nullable: true })
  source!: string | null;

  @ApiProperty({ type: String, nullable: true })
  sourceUrl!: string | null;

  @ApiProperty({ type: [String] })
  modelCodes!: string[];

  @ApiProperty({ description: '当前产品快照 SHA-256 指纹' })
  snapshotDigest!: string;
}

export class ContentEvidenceUnitQuantityDto {
  @ApiProperty({ example: 'pressure' })
  dimension!: string;

  @ApiProperty({ example: 50 })
  value!: number;

  @ApiProperty({ example: '0.5 mbar' })
  raw!: string;
}

export class ContentEvidenceItemDto {
  @ApiProperty({ format: 'uuid' })
  evidenceId!: string;

  @ApiProperty({ enum: CONTENT_EVIDENCE_SOURCE_TYPES })
  sourceType!: ContentEvidenceSourceType;

  @ApiProperty({ type: String, nullable: true })
  sourceUrl!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: '原文片段；人工录入已脱敏，失效文档不透出历史文本',
  })
  snippet!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  quoteStart!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  quoteEnd!: number | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  documentId!: string | null;

  @ApiProperty({ type: String, nullable: true })
  filename!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  parseRevision!: number | null;

  @ApiProperty({ type: String, nullable: true })
  documentContentHash!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  chunkSeq!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  quoteStartByte!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  quoteEndByte!: number | null;

  @ApiProperty({ type: String, nullable: true })
  bindingHash!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  fetchedAt!: string | null;
}

export class ContentEvidenceFactDto {
  @ApiProperty({ format: 'uuid', description: '事实唯一 ID（对应已批准 Claim.id）' })
  id!: string;

  @ApiProperty({ type: 'integer', minimum: 1, description: '事实当前获批版本号' })
  version!: number;

  @ApiProperty({ example: 'param' })
  type!: string;

  @ApiProperty({ type: String, nullable: true })
  factKey!: string | null;

  @ApiProperty({ example: 'VP-100 氟橡胶真空泵密封件工作温度 -40°C 至 +200°C，极限真空度 0.5 mbar' })
  statement!: string;

  @ApiProperty({
    type: String,
    format: 'uuid',
    nullable: true,
    description: '归属的具体产品 Offering UUID；企业级通用事实（如 ISO 9001）为 null',
  })
  offeringId!: string | null;

  @ApiProperty({ type: [String], description: '本次请求范围内适用的产品 Offering UUID 列表' })
  applicableOfferingIds!: string[];

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  primaryEvidenceId!: string | null;

  @ApiProperty({
    description: '带版本锁定的事实引用令牌 `<claimId>@v<version>`',
    example: '60000000-0000-4000-8000-000000000001@v2',
  })
  versionedRef!: string;

  @ApiProperty({ type: [String], enum: CONTENT_EVIDENCE_PURPOSES })
  allowedPurposes!: ContentEvidencePurpose[];

  @ApiProperty({ type: () => [ContentEvidenceUnitQuantityDto] })
  units!: ContentEvidenceUnitQuantityDto[];

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  validUntil!: string | null;

  @ApiProperty({ type: String, format: 'date-time', nullable: true })
  verifiedAt!: string | null;

  @ApiProperty({ type: String, nullable: true })
  verificationMethod!: string | null;

  @ApiProperty({ type: () => [ContentEvidenceItemDto] })
  evidence!: ContentEvidenceItemDto[];
}

export class ContentEvidenceGapDto {
  @ApiProperty({ enum: CONTENT_EVIDENCE_GAP_CODES })
  code!: ContentEvidenceGapCode;

  @ApiProperty({ enum: ['blocking', 'warning', 'info'] })
  severity!: 'blocking' | 'warning' | 'info';

  @ApiProperty()
  message!: string;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  offeringId!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  claimId!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  documentId!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: '面向销售的补问或核实提示（例如未知交期提示向生产/买家确认，绝不编造日期）',
  })
  suggestedQuestion!: string | null;
}

export class ContentEvidenceReviewIssueDto {
  @ApiProperty({ enum: CONTENT_EVIDENCE_ISSUE_CODES })
  code!: ContentEvidenceIssueCode;

  @ApiProperty()
  message!: string;

  @ApiProperty({ type: Number, nullable: true })
  sentenceIndex!: number | null;

  @ApiProperty({ type: String, nullable: true })
  sentence!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  startChar!: number | null;

  @ApiProperty({ type: Number, nullable: true })
  endChar!: number | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  claimId!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  evidenceId!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  offeringId!: string | null;

  @ApiProperty({ type: String, format: 'uuid', nullable: true })
  documentId!: string | null;
}

export class ContentEvidenceDocumentRevisionDto {
  @ApiProperty({ format: 'uuid' })
  documentId!: string;

  @ApiProperty({ type: 'integer', minimum: 1 })
  parseRevision!: number;

  @ApiProperty()
  documentContentHash!: string;
}

export class ContentEvidenceSentenceAttributionDto {
  @ApiProperty({ type: 'integer', minimum: 0 })
  sentenceIndex!: number;

  @ApiProperty()
  sentence!: string;

  @ApiProperty({ type: 'integer', minimum: 0 })
  startChar!: number;

  @ApiProperty({ type: 'integer', minimum: 0 })
  endChar!: number;

  @ApiProperty({ enum: ['fact_backed', 'conversational_or_question', 'unverified'] })
  kind!: 'fact_backed' | 'conversational_or_question' | 'unverified';

  @ApiProperty({ type: [String] })
  factIds!: string[];

  @ApiProperty({ type: [Number] })
  factVersions!: number[];

  @ApiProperty({ type: [String] })
  offeringIds!: string[];

  @ApiProperty({ type: [String] })
  evidenceIds!: string[];

  @ApiProperty({ type: () => [ContentEvidenceDocumentRevisionDto] })
  documentRevisions!: ContentEvidenceDocumentRevisionDto[];
}

export class ContentEvidenceReviewDto {
  @ApiProperty({ description: '是否允许放行/进入交接（issues 为空时为 true）' })
  allowed!: boolean;

  @ApiProperty({ type: String, nullable: true })
  reviewedText!: string | null;

  @ApiProperty({ type: [String] })
  matchedFactIds!: string[];

  @ApiProperty({ type: [String] })
  matchedEvidenceIds!: string[];

  @ApiProperty({ type: () => [ContentEvidenceReviewIssueDto] })
  issues!: ContentEvidenceReviewIssueDto[];

  @ApiProperty({ type: () => [ContentEvidenceSentenceAttributionDto] })
  attributions!: ContentEvidenceSentenceAttributionDto[];
}

export class ContentEvidenceResponseDto {
  @ApiProperty({ format: 'uuid' })
  companyId!: string;

  @ApiProperty()
  companyName!: string;

  @ApiProperty({ type: 'integer', minimum: 1 })
  companyVersion!: number;

  @ApiProperty({ enum: CONTENT_EVIDENCE_PURPOSES })
  purpose!: ContentEvidencePurpose;

  @ApiProperty({ type: [String] })
  offeringIds!: string[];

  @ApiProperty({ type: () => [ContentEvidenceOfferingSummaryDto] })
  offerings!: ContentEvidenceOfferingSummaryDto[];

  @ApiProperty({ description: '当前有效事实、产品快照与文档修订的 SHA-256 指纹' })
  evidenceRevision!: string;

  @ApiProperty({ description: '含空间、卖家、产品、用途、权限与证据修订的复合缓存键' })
  cacheKey!: string;

  @ApiProperty({ format: 'date-time' })
  evaluatedAt!: string;

  @ApiProperty({ type: () => [ContentEvidenceFactDto] })
  facts!: ContentEvidenceFactDto[];

  @ApiProperty({ type: () => [ContentEvidenceGapDto] })
  gaps!: ContentEvidenceGapDto[];

  @ApiPropertyOptional({
    type: String,
    description: '确定性模板生成的受控草稿/站点字段样例（缺有效事实或范围错误时不返回）',
  })
  draft?: string;

  @ApiProperty({ type: () => ContentEvidenceReviewDto })
  review!: ContentEvidenceReviewDto;
}
