import { WEBSITE_CLAIM_TYPES, type WebsiteClaimType } from './website-claim-types';
import { BadRequestException, Body, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, Query, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiProperty, ApiPropertyOptional, ApiQuery, ApiTags } from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, MaxLength, Min } from 'class-validator';
import { AuthGuard } from '../auth/auth.guard';
import { Ctx } from '../auth/ctx.decorator';
import { RequireScopes } from '../auth/require-scopes.decorator';
import { RequestContext } from '../auth/request-context';
import { ScopesGuard } from '../auth/scopes.guard';
import { Enveloped, envelope } from '../common/envelope';
import { ApiEnvelope, ApiListEnvelope } from '../common/api-envelope.decorator';
import { ClaimService } from './claim.service';
import { ClaimDto, ClaimGroupDto } from './dto/claim.dto';

class CreateManualClaimDto {
  @ApiProperty({
    description: '事实类型',
    example: 'certification',
    maxLength: 50,
  })
  @IsString()
  @MaxLength(50)
  type!: string;

  @ApiProperty({ example: '通过 IATF 16949 认证（2025 续证）', maxLength: 2000 })
  @IsString()
  @MaxLength(2000)
  statement!: string;

  @ApiPropertyOptional({ description: '依据说明（证书编号、内部资料名等）', maxLength: 2000 })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  evidence?: string;
}

class ClaimTransitionDto {
  @ApiPropertyOptional({ enum: [...WEBSITE_CLAIM_TYPES], description: '仅供管理员核对证据后归类未知官网事实，须同时传 expectedVersion。' })
  @IsOptional()
  @IsIn([...WEBSITE_CLAIM_TYPES])
  reviewedType?: WebsiteClaimType;

  @ApiPropertyOptional({
    description: '乐观锁版本；文档来源 Claim 必填（v4 proof 绑定该版本）',
    minimum: 1,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  expectedVersion?: number;

  @ApiPropertyOptional({
    description: '成组通过含识图条目时，管理员已完成对照原页图片的二次确认标记（记入审批审计记录）',
  })
  @IsOptional()
  @IsBoolean()
  visualReviewConfirmed?: boolean;
}

class ResolveConflictDto {
  @ApiProperty({ enum: ['a', 'b'], description: '保留哪条 Claim（另一条 REVOKED）' })
  @IsIn(['a', 'b'])
  keep!: 'a' | 'b';
}

/** 知识冲突行（KNW-004）；结构化 DTO 待冲突裁决 UI 定型。 */
const CONFLICT_SCHEMA = { type: 'object', additionalProperties: true, description: '知识冲突（两条矛盾 Claim + 状态）' };

/** P5 草稿合成结果：新建数、去重跳过数、本次新建的草稿（含证据）。 */
const CLAIM_DRAFTS_SCHEMA = {
  type: 'object',
  required: ['created', 'skipped', 'claims'],
  properties: {
    created: { type: 'number', description: '本次新建的草稿数量' },
    skipped: { type: 'number', description: '因既有同文事实或 REVOKED 去重而跳过的数量' },
    claims: {
      type: 'array',
      items: { type: 'object', additionalProperties: true },
      description: '本次新建的 Claim 草稿（NEEDS_REVIEW，带注册引导证据）',
    },
  },
  additionalProperties: false,
  description: '从公司档案确定性生成的 Claim 草稿（幂等：重复调用不再新增）',
};

@ApiTags('Claims')
@ApiBearerAuth()
@Controller()
@UseGuards(AuthGuard, ScopesGuard)
@RequireScopes('acquisition:read')
export class ClaimController {
  constructor(private readonly claims: ClaimService) {}

  @Get('companies/:companyId/claims')
  @ApiOperation({ summary: '列出企业的 Claim（可用 ?status=NEEDS_REVIEW 过滤）' })
  @ApiQuery({ name: 'status', required: false })
  @ApiListEnvelope(ClaimDto)
  async list(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Query('status') status?: string,
  ): Promise<Enveloped<ClaimDto[]>> {
    const rows = await this.claims.listForCompany(ctx, companyId, status);
    return envelope(rows.map(ClaimDto.from));
  }

  @Get('companies/:companyId/claims/groups')
  @ApiOperation({ summary: '按页或按系列分组列出企业事实（附原页图片引用与识图待核计数）' })
  @ApiQuery({ name: 'groupBy', required: false, enum: ['page', 'series'] })
  @ApiQuery({ name: 'status', required: false })
  @ApiListEnvelope(ClaimGroupDto)
  async listGroups(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Query('groupBy') groupBy?: string,
    @Query('status') status?: string,
  ): Promise<Enveloped<ClaimGroupDto[]>> {
    const mode = groupBy ?? 'page';
    if (mode !== 'page' && mode !== 'series') {
      throw new BadRequestException({
        error: { code: 'VALIDATION_ERROR', message: 'groupBy must be page or series' },
      });
    }
    return envelope(await this.claims.listGroupsForCompany(ctx, companyId, mode, status));
  }

  @Post('claims/:claimId/approve')
  @RequireScopes('claims:review:formal')
  @HttpCode(200)
  @ApiOperation({ summary: '审批通过（NEEDS_REVIEW → APPROVED），发 ClaimApproved 事件' })
  @ApiBody({ type: ClaimTransitionDto, required: false })
  @ApiEnvelope(ClaimDto)
  async approve(
    @Ctx() ctx: RequestContext,
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: ClaimTransitionDto,
  ): Promise<Enveloped<ClaimDto>> {
    return envelope(
      ClaimDto.from(
        await this.claims.transition(ctx, claimId, 'APPROVED', dto?.expectedVersion, {
          visualReviewConfirmed: dto?.visualReviewConfirmed === true,
          reviewedType: dto?.reviewedType,
        }),
      ),
    );
  }

  @Post('claims/:claimId/reject')
  @RequireScopes('claims:review:formal')
  @HttpCode(200)
  @ApiOperation({ summary: '驳回（NEEDS_REVIEW → REVOKED）' })
  @ApiBody({ type: ClaimTransitionDto, required: false })
  @ApiEnvelope(ClaimDto)
  async reject(
    @Ctx() ctx: RequestContext,
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: ClaimTransitionDto,
  ): Promise<Enveloped<ClaimDto>> {
    return envelope(ClaimDto.from(await this.claims.transition(ctx, claimId, 'REVOKED', dto?.expectedVersion)));
  }

  @Post('companies/:companyId/claims')
  @RequireScopes('acquisition:review')
  @HttpCode(201)
  @ApiOperation({ summary: '手工录入企业事实（KNW-001 手工路径，进入同一审批生命周期）' })
  @ApiEnvelope(ClaimDto, { status: 201 })
  async createManual(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Body() dto: CreateManualClaimDto,
  ): Promise<Enveloped<ClaimDto>> {
    return envelope(ClaimDto.from(await this.claims.createManual(ctx, companyId, dto)));
  }

  @Post('companies/:companyId/claim-drafts')
  @RequireScopes('acquisition:review')
  @HttpCode(200)
  @ApiOperation({
    summary: '从公司档案生成企业事实草稿（NEEDS_REVIEW，幂等）',
  })
  @ApiEnvelope(CLAIM_DRAFTS_SCHEMA, {
    description:
      '把注册引导/档案里的主营产品、行业、目标市场确定性映射为待审事实草稿；' +
      '批准后 ICP 生成不再被 NO_APPROVED_CLAIMS 阻断。重复调用按归一化语句去重。',
  })
  async synthesizeDrafts(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
  ): Promise<Enveloped<{ created: number; skipped: number; claims: ClaimDto[] }>> {
    const result = await this.claims.synthesizeDrafts(ctx, companyId);
    return envelope({
      created: result.created,
      skipped: result.skipped,
      claims: result.claims.map(ClaimDto.from),
    });
  }

  @Post('claims/:claimId/revoke')
  @RequireScopes('claims:review:formal')
  @HttpCode(200)
  @ApiOperation({ summary: '撤销已批准事实（APPROVED → REVOKED，发 ClaimRevoked —— 下游停止使用）' })
  @ApiBody({ type: ClaimTransitionDto, required: false })
  @ApiEnvelope(ClaimDto)
  async revoke(
    @Ctx() ctx: RequestContext,
    @Param('claimId', ParseUUIDPipe) claimId: string,
    @Body() dto: ClaimTransitionDto,
  ): Promise<Enveloped<ClaimDto>> {
    return envelope(ClaimDto.from(await this.claims.revoke(ctx, claimId, dto?.expectedVersion)));
  }

  @Get('companies/:companyId/conflicts')
  @ApiOperation({ summary: '知识冲突列表（KNW-004；?status=OPEN）' })
  @ApiQuery({ name: 'status', required: false })
  @ApiListEnvelope(CONFLICT_SCHEMA)
  async listConflicts(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Query('status') status?: string,
  ) {
    return envelope(await this.claims.listConflicts(ctx, companyId, status));
  }

  @Post('conflicts/:conflictId/resolve')
  @RequireScopes('claims:review:formal')
  @HttpCode(200)
  @ApiOperation({ summary: '裁决冲突：保留一条，另一条 REVOKED' })
  @ApiEnvelope(CONFLICT_SCHEMA)
  async resolveConflict(
    @Ctx() ctx: RequestContext,
    @Param('conflictId', ParseUUIDPipe) conflictId: string,
    @Body() dto: ResolveConflictDto,
  ) {
    return envelope(await this.claims.resolveConflict(ctx, conflictId, dto.keep));
  }
}
