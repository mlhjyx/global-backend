import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  Length,
  Max,
  Min,
  ValidateNested,
} from 'class-validator';
import { LEGACY_PARSER_TASKS_KEY } from '../seller-document-ingest-policy';
import { formatRetiredDraftNotice } from '../seller-document-claims.service';

export class PresignSellerDocumentDto {
  @ApiProperty({ example: '产品目录-2026.pdf' })
  @IsString()
  @Length(1, 255)
  filename!: string;

  @ApiProperty({
    example: 'application/pdf',
    description: 'pdf / docx / pptx / xlsx / text/plain / text/markdown',
  })
  @IsString()
  @Length(1, 120)
  mime!: string;

  @ApiProperty({ description: '字节数（PDF ≤200MB，Office ≤50MB，txt/md ≤10MB）', minimum: 1, maximum: 209_715_200 })
  @IsInt()
  @Min(1)
  @Max(209_715_200)
  size!: number;
}

export class PresignSellerDocumentResponseDto {
  @ApiProperty({ format: 'uuid' })
  documentId!: string;

  @ApiProperty({ format: 'uri' })
  uploadUrl!: string;

  @ApiProperty({ type: String, format: 'date-time' })
  expiresAt!: Date;

  @ApiPropertyOptional({
    enum: ['direct', 'multipart'],
    description: '推荐上传通道：配置独立公网对象存储时为 direct，其余环境推荐 multipart 分片上传',
  })
  uploadMode?: 'direct' | 'multipart';

  @ApiPropertyOptional({
    description: '是否支持浏览器直传 presigned uploadUrl（本地/内网穿透环境为 false）',
  })
  directUploadSupported?: boolean;

  @ApiPropertyOptional({
    description: '推荐分片大小（字节，S3/MinIO 协议下限 5 MiB）',
    example: 5_242_880,
  })
  partSizeBytes?: number;
}

export class InitSellerDocumentMultipartResponseDto {
  @ApiProperty({ format: 'uuid' })
  documentId!: string;

  @ApiProperty({ description: 'S3 Multipart UploadId，供后续分片上传与合并使用' })
  uploadId!: string;

  @ApiProperty({ description: '推荐分片大小（字节，默认 5 MiB）', example: 5_242_880 })
  partSizeBytes!: number;
}

export class UploadSellerDocumentPartResponseDto {
  @ApiProperty({ minimum: 1, maximum: 100 })
  partNumber!: number;

  @ApiProperty({ description: '对象存储返回的分片 ETag' })
  etag!: string;
}

export class MultipartCompletedPartDto {
  @ApiProperty({ minimum: 1, maximum: 100 })
  @IsInt()
  @Min(1)
  @Max(100)
  partNumber!: number;

  @ApiProperty({ description: '分片上传返回的 ETag' })
  @IsString()
  @Length(1, 200)
  etag!: string;
}

export class CompleteSellerDocumentMultipartDto {
  @ApiProperty({ description: 'multipart/init 返回的 uploadId' })
  @IsString()
  @Length(1, 512)
  uploadId!: string;

  @ApiProperty({ type: [MultipartCompletedPartDto], description: '已上传分片清单' })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => MultipartCompletedPartDto)
  parts!: MultipartCompletedPartDto[];
}

export class RetrySellerDocumentDto {
  @ApiPropertyOptional({
    enum: ['failed_pages', 'full_reparse'],
    description:
      '已就绪 PDF 的重读模式：failed_pages 仅增量补读失败页（不改动已批准事实与版本）；full_reparse 整份重新解析（保留已批准事实存档，生成新版待审）',
  })
  @IsOptional()
  @IsIn(['failed_pages', 'full_reparse'])
  mode?: 'failed_pages' | 'full_reparse';
}

export class SellerDocumentPagePreviewDto {
  @ApiProperty({ minimum: 1 })
  page!: number;

  @ApiProperty()
  topic!: string;

  @ApiPropertyOptional()
  summary?: string;

  @ApiProperty()
  hasTextLayer!: boolean;

  @ApiProperty({ minimum: 0 })
  productsCount!: number;

  @ApiProperty({ minimum: 0 })
  factsCount!: number;

  @ApiProperty({ type: [String] })
  sampleModels!: string[];

  @ApiProperty({ type: [String] })
  sampleFacts!: string[];

  @ApiPropertyOptional()
  hasImage?: boolean;

  @ApiProperty({ enum: ['done', 'failed'] })
  status!: 'done' | 'failed';

  @ApiPropertyOptional()
  failureReason?: string;
}

export class SellerDocumentManualSpotCheckPageDto {
  @ApiProperty({ minimum: 1 })
  page!: number;

  @ApiProperty()
  reason!: string;

  @ApiPropertyOptional()
  note?: string;
}

export class SellerDocumentDto {
  @ApiProperty({ format: 'uuid' })
  id!: string;

  @ApiProperty({ format: 'uuid' })
  companyId!: string;

  @ApiProperty()
  filename!: string;

  @ApiProperty()
  mime!: string;

  @ApiProperty({ description: '字节数（字符串表示，避免 JSON 大整数截断）' })
  sizeBytes!: string;

  @ApiProperty({ enum: ['pdf', 'docx', 'pptx', 'txt', 'md', 'other'] })
  kind!: string;

  @ApiProperty({
    enum: ['pending_upload', 'committing', 'queued', 'processing', 'ready', 'failed_terminal', 'rejected', 'deleted'],
  })
  status!: string;

  @ApiPropertyOptional({ type: String, nullable: true })
  processingErrorCode!: string | null;

  @ApiProperty()
  chunkCount!: number;

  @ApiPropertyOptional()
  totalPages?: number;

  @ApiPropertyOptional()
  completedPages?: number;

  @ApiPropertyOptional({ type: [Number] })
  failedPages?: number[];

  @ApiPropertyOptional({ enum: ['reading', 'analyzing', 'partial', 'complete', 'failed'] })
  pageStatus?: string;

  @ApiPropertyOptional({
    type: [SellerDocumentPagePreviewDto],
    description: '已完成页的只读抽取预览（非正式待审事实；整份读完后才生成正式待审）',
  })
  pagePreviews?: SellerDocumentPagePreviewDto[];

  @ApiPropertyOptional({
    type: [SellerDocumentManualSpotCheckPageDto],
    description: '读取失败且需人工抽检的页码及原因（文档级状态，不生成可审批待审事实）',
  })
  manualSpotCheckPages?: SellerDocumentManualSpotCheckPageDto[];

  @ApiPropertyOptional({
    type: [Number],
    description: '已保存渲染原页图片的页码列表（供预览与成组审核展示）',
  })
  storedPageImages?: number[];

  @ApiPropertyOptional({ description: '是否已安排延时自动补读瞬时失败页' })
  autoRecoveryPending?: boolean;

  @ApiPropertyOptional({ type: String, format: 'date-time', nullable: true })
  autoRecoveryAt?: string | null;

  @ApiPropertyOptional({ description: '是否正在执行失败页增量补读' })
  recoveryInProgress?: boolean;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true, nullable: true })
  parsedMeta?: Record<string, unknown> | null;

  @ApiPropertyOptional({ description: '最近一次重新解析作废并由新结果替换的旧版待审条数' })
  retiredDraftCount?: number;

  @ApiPropertyOptional({ description: '最近一次重新解析作废的升级前（B1-12 上线前）旧链路遗留待审条数' })
  legacyRetiredDraftCount?: number;

  @ApiPropertyOptional({
    type: String,
    nullable: true,
    description:
      '重新解析替换旧版待审后的可读提示（如「重新解析后 N 条旧待审已由新结果替换，其中 M 条为升级前旧版待审」）',
  })
  retiredDraftNotice?: string | null;

  @ApiPropertyOptional({ type: String, format: 'date-time', nullable: true })
  factsExtractedAt!: string | null;

  @ApiProperty({ type: String, format: 'date-time' })
  createdAt!: string;

  static from(row: {
    id: string;
    companyId: string;
    filename: string;
    mime: string;
    sizeBytes: bigint;
    kind: string;
    status: string;
    processingErrorCode: string | null;
    chunkCount: number;
    parsedMeta?: unknown;
    factsExtractedAt: Date | null;
    createdAt: Date;
  }): SellerDocumentDto {
    const parsedMeta =
      row.parsedMeta && typeof row.parsedMeta === 'object' && !Array.isArray(row.parsedMeta)
        ? { ...(row.parsedMeta as Record<string, unknown>) }
        : null;
    const hasInternalTasks = parsedMeta !== null && Object.hasOwn(parsedMeta, LEGACY_PARSER_TASKS_KEY);
    if (hasInternalTasks) delete parsedMeta[LEGACY_PARSER_TASKS_KEY];
    if (parsedMeta) delete parsedMeta.segmentRunId;

    const failedPages =
      parsedMeta
        ? [...new Set(
            ['failedPages', 'failedExtractionPages', 'skippedExtractionPages'].flatMap((key) =>
              Array.isArray(parsedMeta[key]) ? (parsedMeta[key].filter(Number.isSafeInteger) as number[]) : [],
            ),
          )].sort((a, b) => a - b)
        : [];

    const rawCatalog =
      parsedMeta?.catalog && typeof parsedMeta.catalog === 'object' && !Array.isArray(parsedMeta.catalog)
        ? (parsedMeta.catalog as Record<string, unknown>)
        : null;
    const rawStaged =
      rawCatalog?.staged && typeof rawCatalog.staged === 'object' && !Array.isArray(rawCatalog.staged)
        ? (rawCatalog.staged as Record<string, unknown>)
        : null;
    const pageFailureMap =
      parsedMeta?.pageFailures && typeof parsedMeta.pageFailures === 'object' && !Array.isArray(parsedMeta.pageFailures)
        ? (parsedMeta.pageFailures as Record<string, unknown>)
        : {};

    const spotCheckByPage = new Map<number, SellerDocumentManualSpotCheckPageDto>();
    if (Array.isArray(rawStaged?.manualSpotCheckPages)) {
      for (const item of rawStaged.manualSpotCheckPages) {
        if (item && typeof item === 'object' && typeof (item as { page?: unknown }).page === 'number') {
          const rec = item as { page: number; reason?: unknown; note?: unknown };
          spotCheckByPage.set(rec.page, {
            page: rec.page,
            reason: typeof rec.reason === 'string' && rec.reason ? rec.reason : 'read_failed',
            ...(typeof rec.note === 'string' && rec.note ? { note: rec.note } : {}),
          });
        }
      }
    }
    if (Array.isArray(parsedMeta?.manualSpotCheckPages)) {
      for (const p of parsedMeta.manualSpotCheckPages) {
        if (typeof p === 'number' && Number.isSafeInteger(p) && !spotCheckByPage.has(p)) {
          const r = pageFailureMap[String(p)];
          spotCheckByPage.set(p, {
            page: p,
            reason: typeof r === 'string' && r ? r : 'read_failed',
          });
        }
      }
    }
    const manualSpotCheckPages = [...spotCheckByPage.values()].sort((a, b) => a.page - b.page);

    const storedPageImages = Array.isArray(parsedMeta?.storedPageImages)
      ? [...new Set((parsedMeta.storedPageImages as unknown[]).filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1))].sort(
          (a, b) => a - b,
        )
      : undefined;

    const pagePreviews: SellerDocumentPagePreviewDto[] | undefined = Array.isArray(parsedMeta?.pagePreviews)
      ? (parsedMeta.pagePreviews as unknown[])
          .filter((item): item is SellerDocumentPagePreviewDto => Boolean(item && typeof item === 'object' && typeof (item as { page?: unknown }).page === 'number'))
          .sort((a, b) => a.page - b.page)
      : undefined;

    return {
      id: row.id,
      companyId: row.companyId,
      filename: row.filename,
      mime: row.mime,
      sizeBytes: row.sizeBytes.toString(),
      kind: row.kind,
      status: row.status,
      ...(typeof parsedMeta?.totalPages === 'number'
        ? {
            totalPages: parsedMeta.totalPages,
            completedPages: Math.max(0, Number(parsedMeta.completedPages ?? parsedMeta.parsedPages ?? 0)),
            failedPages,
            pageStatus:
              row.status === 'failed_terminal'
                ? 'failed'
                : row.status !== 'ready' || parsedMeta.fullParsePending || parsedMeta.recoveryInProgress
                  ? 'reading'
                  : parsedMeta.tailParsePartial || failedPages.length > 0
                    ? 'partial'
                    : parsedMeta.extractionComplete
                      ? 'complete'
                      : parsedMeta.extractionPending
                        ? 'analyzing'
                        : 'partial',
          }
        : {}),
      ...(pagePreviews && pagePreviews.length > 0 ? { pagePreviews } : {}),
      ...(manualSpotCheckPages.length > 0 ? { manualSpotCheckPages } : {}),
      ...(storedPageImages && storedPageImages.length > 0 ? { storedPageImages } : {}),
      ...(typeof parsedMeta?.autoRecoveryPending === 'boolean'
        ? { autoRecoveryPending: parsedMeta.autoRecoveryPending }
        : {}),
      ...(typeof parsedMeta?.autoRecoveryAt === 'string' || parsedMeta?.autoRecoveryAt === null
        ? { autoRecoveryAt: parsedMeta.autoRecoveryAt as string | null }
        : {}),
      ...(typeof parsedMeta?.recoveryInProgress === 'boolean'
        ? { recoveryInProgress: parsedMeta.recoveryInProgress }
        : {}),
      processingErrorCode: row.processingErrorCode,
      chunkCount: row.chunkCount,
      ...(typeof parsedMeta?.retiredDraftCount === 'number' && Number.isSafeInteger(parsedMeta.retiredDraftCount)
        ? (() => {
            const legacyCount =
              typeof parsedMeta.legacyRetiredDraftCount === 'number' &&
              Number.isSafeInteger(parsedMeta.legacyRetiredDraftCount) &&
              parsedMeta.legacyRetiredDraftCount >= 0
                ? parsedMeta.legacyRetiredDraftCount
                : undefined;
            return {
              retiredDraftCount: parsedMeta.retiredDraftCount,
              ...(legacyCount !== undefined ? { legacyRetiredDraftCount: legacyCount } : {}),
              retiredDraftNotice:
                typeof parsedMeta.retiredDraftNotice === 'string' && parsedMeta.retiredDraftNotice.trim().length > 0
                  ? parsedMeta.retiredDraftNotice
                  : formatRetiredDraftNotice(parsedMeta.retiredDraftCount, legacyCount ?? 0),
            };
          })()
        : {}),
      ...(parsedMeta && (!hasInternalTasks || Object.keys(parsedMeta).length > 0) ? { parsedMeta } : {}),
      factsExtractedAt: row.factsExtractedAt ? row.factsExtractedAt.toISOString() : null,
      createdAt: row.createdAt.toISOString(),
    };
  }
}
