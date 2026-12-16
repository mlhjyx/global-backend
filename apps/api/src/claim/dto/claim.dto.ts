import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';

const CLAIM_STATUSES = ['INGESTED', 'EXTRACTED', 'NEEDS_REVIEW', 'APPROVED', 'EXPIRED', 'REVOKED'];

export class ClaimEvidenceDto {
  @ApiProperty({ type: String, nullable: true, description: '来源 URL' })
  sourceUrl!: string | null;

  @ApiProperty({ type: String, nullable: true, description: '来源原文片段' })
  snippet!: string | null;

  @ApiProperty({ type: Number, nullable: true })
  confidence!: number | null;
}

export interface ClaimDocumentSourceState {
  status: 'CURRENT' | 'UNAVAILABLE';
  documentId: string | null;
  parseRevision: number | null;
  documentFilename?: string | null;
  pageNumber?: number | null;
  pages?: number[];
  seriesKey?: string | null;
  seriesLabel?: string | null;
  sourceKind?: string | null;
  extractionSource?: string | null;
  pageImageUrl?: string | null;
  pageImageAvailable?: boolean;
}
interface ClaimRow {
  requiresTypeReview?: boolean;
  originalWebsiteType?: string;
  id: string;
  companyId: string;
  type: string;
  factKey: string | null;
  statement: string | null;
  status: string;
  confidence: number | null;
  version: number;
  createdAt: Date;
  evidence?: { sourceUrl: string | null; snippet: string | null; confidence: number | null }[];
  documentSource?: ClaimDocumentSourceState | null;
}

export class ClaimDto {
  @ApiPropertyOptional({ description: '未知官网事实须先核对类型，不能直接批准或用于正式材料。' })
  requiresTypeReview?: boolean;

  @ApiPropertyOptional({ description: '人工归类前的抽取类型' })
  originalWebsiteType?: string;

  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  companyId!: string;

  @ApiProperty({ example: 'certification' })
  type!: string;

  @ApiProperty({
    type: String,
    nullable: true,
    description: '机器投影 Claim 的规范化事实键；手工或历史 Claim 为 null',
    example: 'quality_certifications',
  })
  factKey!: string | null;

  @ApiProperty({
    type: String,
    nullable: true,
    description: '事实陈述；文档来源当前不可用（失效、变版或删除）时为 null，不透出可能等于原句的历史文本',
    example: '产品通过 ISO 9001 与 CE 认证',
  })
  statement!: string | null;

  @ApiProperty({ enum: CLAIM_STATUSES })
  status!: string;

  @ApiProperty({ type: Number, nullable: true, example: 0.95 })
  confidence!: number | null;

  @ApiProperty({ description: '乐观锁版本' })
  version!: number;

  @ApiProperty({ type: [ClaimEvidenceDto], description: '溯源证据（来源 URL + 原文片段）' })
  evidence!: ClaimEvidenceDto[];

  @ApiProperty({ format: 'date-time' })
  createdAt!: string;

  @ApiPropertyOptional({
    type: Object,
    nullable: true,
    description: '文档来源当前可用性；非文档 Claim 为 null。UNAVAILABLE 时不返回历史原句。',
  })
  documentSource!: ClaimDocumentSourceState | null;

  static from(c: ClaimRow): ClaimDto {
    return {
      id: c.id,
      companyId: c.companyId,
      type: c.type,
      requiresTypeReview: c.requiresTypeReview,
      originalWebsiteType: c.originalWebsiteType,
      factKey: c.factKey,
      statement: c.statement,
      status: c.status,
      confidence: c.confidence,
      version: c.version,
      evidence: (c.evidence ?? []).map((e) => ({
        sourceUrl: e.sourceUrl,
        snippet: e.snippet,
        confidence: e.confidence,
      })),
      createdAt: c.createdAt.toISOString(),
      documentSource: c.documentSource ?? null,
    };
  }
}

export class ClaimGroupDto {
  @ApiProperty({ description: '稳定分组键（按页或按系列）' })
  groupKey!: string;

  @ApiProperty({ enum: ['page', 'series'], description: '分组方式' })
  groupBy!: 'page' | 'series';

  @ApiProperty({ description: '分组显示标题（页码或产品系列/事实分类）' })
  label!: string;

  @ApiProperty({ type: String, nullable: true, format: 'uuid', description: '来源文档 ID（非文档事实为 null）' })
  documentId!: string | null;

  @ApiProperty({ type: String, nullable: true, description: '来源文档文件名' })
  documentFilename!: string | null;

  @ApiProperty({ type: Number, nullable: true, description: '主展示页码（用于加载原页图片）' })
  pageNumber!: number | null;

  @ApiProperty({ type: [Number], description: '该组涉及的全部页码（升序去重）' })
  pages!: number[];

  @ApiProperty({ type: String, nullable: true, description: '原页图片接口路径（有存档页图时返回）' })
  pageImageUrl!: string | null;

  @ApiProperty({ description: '原页图片是否已存档可用' })
  pageImageAvailable!: boolean;

  @ApiProperty({ description: '组内事实总条数' })
  totalCount!: number;

  @ApiProperty({ description: '组内识图待核（vision_ocr / vision_transcribed）条目数' })
  visualCount!: number;

  @ApiProperty({ type: [ClaimDto], description: '组内事实列表' })
  claims!: ClaimDto[];
}
