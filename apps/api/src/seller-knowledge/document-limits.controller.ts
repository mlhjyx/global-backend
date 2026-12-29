import { Body, Controller, Get, HttpCode, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiTags } from '@nestjs/swagger';
import { IsInt, IsOptional, IsUUID, Matches, Max, Min } from 'class-validator';
import { Ctx } from '../auth/ctx.decorator';
import { DocumentAdministrationGuard } from '../auth/document-administration.guard';
import { RequireScopes } from '../auth/require-scopes.decorator';
import type { RequestContext } from '../auth/request-context';
import { ScopesGuard } from '../auth/scopes.guard';
import { ApiEnvelope } from '../common/api-envelope.decorator';
import { envelope } from '../common/envelope';
import { DocumentLimitsService } from './document-limits.service';

class DocumentLookupDto {
  @ApiProperty({ required: false, format: 'uuid' }) @IsOptional() @IsUUID() requestId?: string;
}

class DocumentLimitCommandDto {
  @ApiProperty() @Matches(/^[a-f0-9]{64}$/) expectedUsage!: string;
  @ApiProperty({ format: 'uuid' }) @IsUUID() operationId!: string;
  @ApiProperty() @IsInt() @Min(0) @Max(2147483646) expectedVersion!: number;
  @ApiProperty() @IsInt() @Min(1) @Max(2147483647) version!: number;
  @ApiProperty() @IsInt() @Min(1) @Max(100000) maxPerWorkspace!: number;
  @ApiProperty() @IsInt() @Min(1) @Max(50000) maxPerCompany!: number;
  @ApiProperty({
    required: false,
    pattern: '^[1-9]\\d{0,12}$',
    description:
      '每空间资料总字节上限（单位：字节，十进制正整数字符串，有效范围 1 到 1099511627776 即 1 TiB，不允许 null；省略时若存在前一版本自定义字节上限则沿用该上限，否则在 v0 沿用环境默认值）。',
  })
  @IsOptional()
  @Matches(/^[1-9]\d{0,12}$/)
  maxBytesPerWorkspace?: string;
}

class DocumentDecisionDto {
  @ApiProperty() requestId!: string;
  @ApiProperty() companyId!: string;
  @ApiProperty({ type: String, nullable: true }) operationId!: string | null;
  @ApiProperty() version!: number;
  @ApiProperty() maxPerWorkspace!: number;
  @ApiProperty() maxPerCompany!: number;
  @ApiProperty() workspaceCount!: number;
  @ApiProperty() companyCount!: number;
  @ApiProperty() workspaceBytes!: string;
  @ApiProperty() requestedBytes!: string;
  @ApiProperty() maxBytesPerWorkspace!: string;
  @ApiProperty({ enum: ['workspace', 'company', 'both', 'bytes'] }) dimension!: string;
  @ApiProperty() decidedAt!: string;
}

class DocumentUsageDto {
  @ApiProperty() companyId!: string;
  @ApiProperty() name!: string;
  @ApiProperty() count!: number;
  @ApiProperty() pendingCount!: number;
}

class MatchedDocumentDto {
  @ApiProperty() documentId!: string;
  @ApiProperty() status!: string;
  @ApiProperty() version!: number;
}

class DocumentLimitsDto {
  @ApiProperty() usageDigest!: string;
  @ApiProperty() workspaceId!: string;
  @ApiProperty({ type: String, nullable: true }) operationId!: string | null;
  @ApiProperty() version!: number;
  @ApiProperty() maxPerWorkspace!: number;
  @ApiProperty() maxPerCompany!: number;
  @ApiProperty() maxBytesPerWorkspace!: string;
  @ApiProperty() workspaceCount!: number;
  @ApiProperty() pendingCount!: number;
  @ApiProperty() workspaceBytes!: string;
  @ApiProperty() pendingBytes!: string;
  @ApiProperty() observedAt!: string;
  @ApiProperty({ type: [DocumentUsageDto] }) companies!: DocumentUsageDto[];
  @ApiProperty({ type: [DocumentDecisionDto] }) recent!: DocumentDecisionDto[];
  @ApiProperty({ type: DocumentDecisionDto, nullable: true }) decision!: DocumentDecisionDto | null;
  @ApiProperty({ type: MatchedDocumentDto, nullable: true }) matchedDocument!: MatchedDocumentDto | null;
}

@ApiTags('Document administration')
@ApiBearerAuth()
@Controller('admin/document-limits')
@UseGuards(DocumentAdministrationGuard, ScopesGuard)
export class DocumentLimitsController {
  constructor(private readonly limits: DocumentLimitsService) {}

  @Get()
  @RequireScopes('document-limits:read')
  @ApiOperation({ summary: '查询限定空间的资料用量、有效版本与原拒绝判定' })
  @ApiEnvelope(DocumentLimitsDto)
  async inspect(@Ctx() ctx: RequestContext, @Query() query: DocumentLookupDto) {
    return envelope(await this.limits.inspect(ctx, query.requestId));
  }

  @Post()
  @HttpCode(200)
  @RequireScopes('document-limits:apply')
  @ApiOperation({ summary: '按操作号和前置版本应用已授权的资料份数与总字节上限' })
  @ApiEnvelope(DocumentLimitsDto)
  async apply(@Ctx() ctx: RequestContext, @Body() command: DocumentLimitCommandDto) {
    return envelope(await this.limits.apply(ctx, command));
  }
}
