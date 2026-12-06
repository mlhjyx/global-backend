import {
  Body,
  Controller,
  Get,
  HttpCode,
  Logger,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiHeader,
  ApiOperation,
  ApiProperty,
  ApiPropertyOptional,
  ApiQuery,
  ApiTags,
} from '@nestjs/swagger';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  IsArray,
  IsIn,
  IsOptional,
  IsString,
  IsUUID,
  MaxLength,
  ValidateNested,
} from 'class-validator';
import { AuthGuard } from '../auth/auth.guard';
import { Ctx } from '../auth/ctx.decorator';
import { RequireScopes } from '../auth/require-scopes.decorator';
import type { RequestContext } from '../auth/request-context';
import { ScopesGuard } from '../auth/scopes.guard';
import { envelope } from '../common/envelope';
import { ApiEnvelope } from '../common/api-envelope.decorator';
import {
  WORKSPACE_CHANNEL_SUPPRESSION_TYPES,
  type WorkspaceChannelSuppressionType,
} from '../discovery/suppression-value';
import {
  OUTREACH_INTERNAL_SERVICE_TOKEN_HEADER,
  OutreachDncServiceTokenGuard,
} from './outreach-dnc-service-token.guard';
import {
  OUTREACH_DNC_MAX_EMAILS,
  OUTREACH_GLOBAL_DNC_REASONS,
  OutreachDncService,
  WORKSPACE_SUPPRESSION_WRITE_REASONS,
  type OutreachGlobalDncReason,
  type WorkspaceSuppressionWriteReason,
} from './outreach-dnc.service';

const WORKSPACE_SUPPRESSION_ITEM_SCHEMA = {
  type: 'object',
  required: [
    'id',
    'type',
    'value',
    'reason',
    'protectionClass',
    'actorId',
    'createdAt',
    'updatedAt',
    'suppressedAt',
    'revokedAt',
    'revokedBy',
    'active',
    'revocable',
  ],
  properties: {
    id: { type: 'string', format: 'uuid' },
    type: { type: 'string', enum: [...WORKSPACE_CHANNEL_SUPPRESSION_TYPES] },
    value: { type: 'string' },
    reason: { type: 'string' },
    protectionClass: { type: 'string', enum: ['PREFERENCE', 'LEGAL'] },
    actorId: { type: 'string', nullable: true },
    createdAt: { type: 'string', format: 'date-time' },
    updatedAt: { type: 'string', format: 'date-time' },
    suppressedAt: { type: 'string', format: 'date-time' },
    revokedAt: { type: 'string', format: 'date-time', nullable: true },
    revokedBy: { type: 'string', nullable: true },
    active: { type: 'boolean' },
    revocable: { type: 'boolean' },
  },
};

class CheckOutreachDncDto {
  @ApiProperty({
    type: [String],
    maxItems: OUTREACH_DNC_MAX_EMAILS,
    description: '待检查的收件邮箱（≤50，调用方必须是已审批的 outreach 批次）',
  })
  @IsArray()
  @ArrayMaxSize(OUTREACH_DNC_MAX_EMAILS)
  @IsString({ each: true })
  emails!: string[];
}

class CheckChannelItemDto {
  @ApiProperty({ enum: WORKSPACE_CHANNEL_SUPPRESSION_TYPES })
  @IsIn(WORKSPACE_CHANNEL_SUPPRESSION_TYPES)
  type!: WorkspaceChannelSuppressionType;

  @ApiProperty({ maxLength: 320, description: '邮箱地址或 E.164 电话/WhatsApp 号码' })
  @IsString()
  @MaxLength(320)
  value!: string;
}

class CheckWorkspaceChannelsDto {
  @ApiProperty({
    type: [CheckChannelItemDto],
    maxItems: OUTREACH_DNC_MAX_EMAILS,
    description: '待检查的多通道联系方式（email / phone / whatsapp，≤50）',
  })
  @IsArray()
  @ArrayMaxSize(OUTREACH_DNC_MAX_EMAILS)
  @ValidateNested({ each: true })
  @Type(() => CheckChannelItemDto)
  channels!: CheckChannelItemDto[];
}

class SuppressOutreachDncDto {
  @ApiProperty({
    description: '需要平台级硬退信抑制的收件邮箱（服务端只落带 pepper HMAC-SHA256，不存明文）',
    maxLength: 320,
  })
  @IsString()
  @MaxLength(320)
  email!: string;

  @ApiProperty({
    enum: OUTREACH_GLOBAL_DNC_REASONS,
    description: '平台级全局抑制仅接受硬退信（hard_bounce / bounce）；退订与投诉只写本空间',
  })
  @IsIn(OUTREACH_GLOBAL_DNC_REASONS)
  reason!: OutreachGlobalDncReason;

  @ApiProperty({ description: '抑制来源（如 gain-saas:hard_bounce）', maxLength: 64 })
  @IsString()
  @MaxLength(64)
  source!: string;
}

class SuppressWorkspaceChannelDto {
  @ApiProperty({ enum: WORKSPACE_CHANNEL_SUPPRESSION_TYPES, description: '渠道类型：email / phone / whatsapp' })
  @IsIn(WORKSPACE_CHANNEL_SUPPRESSION_TYPES)
  type!: WorkspaceChannelSuppressionType;

  @ApiProperty({ description: '渠道值（邮箱地址、E.164 电话或 WhatsApp 号码/链接）', maxLength: 320 })
  @IsString()
  @MaxLength(320)
  value!: string;

  @ApiProperty({
    enum: WORKSPACE_SUPPRESSION_WRITE_REASONS,
    description: '原因：recipient_request（客户手动标记「对方要求不再联系」，允许撤回）；unsubscribe_link / unsubscribe / complaint 默认不可撤回',
  })
  @IsIn(WORKSPACE_SUPPRESSION_WRITE_REASONS)
  reason!: WorkspaceSuppressionWriteReason;
}

class SuppressWorkspaceChannelServiceDto extends SuppressWorkspaceChannelDto {
  @ApiProperty({ format: 'uuid', description: '目标工作空间 ID（服务令牌端点显式传入）' })
  @IsUUID()
  workspaceId!: string;

  @ApiPropertyOptional({ description: '操作来源/操作人标识（缺省为 gain-saas:unsubscribe）', maxLength: 256 })
  @IsOptional()
  @IsString()
  @MaxLength(256)
  actorId?: string;
}

class RevokeWorkspaceChannelDto {
  @ApiProperty({ enum: WORKSPACE_CHANNEL_SUPPRESSION_TYPES, description: '渠道类型：email / phone / whatsapp' })
  @IsIn(WORKSPACE_CHANNEL_SUPPRESSION_TYPES)
  type!: WorkspaceChannelSuppressionType;

  @ApiProperty({ description: '待撤回的渠道值（仅允许撤回 recipient_request）', maxLength: 320 })
  @IsString()
  @MaxLength(320)
  value!: string;
}

/**
 * DNC 预检与禁联管理：
 *  - `POST /outreach/dnc/check`：发送前检查本空间有效禁联、未清制裁命中与平台全局硬退信；
 *  - `POST /outreach/dnc/suppress`：平台级硬退信写入（仅 hard_bounce / bounce，跨空间共享）；
 *  - `POST /outreach/dnc/workspace/suppress` / `suppress-service` / `revoke` / `suppressions` / `check-channels`：
 *    本空间 email/phone/whatsapp 禁联的写入、软撤回（仅 recipient_request）与查询，只拦发信与联系，不拦收录与显示。
 */
@ApiTags('Outreach')
@Controller('outreach/dnc')
export class OutreachDncController {
  private readonly logger = new Logger(OutreachDncController.name);

  constructor(private readonly dnc: OutreachDncService) {}

  @Post('check')
  @HttpCode(200)
  @UseGuards(AuthGuard, ScopesGuard)
  @RequireScopes('compliance:manage')
  @ApiBearerAuth()
  @ApiOperation({
    summary: '检查邮箱是否命中本空间有效禁联、租户制裁隔离或平台全局硬退信',
    description:
      '任一命中即 suppressed=true；调用方必须 fail closed。只计入未撤回的本空间禁联与平台硬退信（hard_bounce/bounce）；返回规范化邮箱的 SHA-256 与命中原因，不回传明文。',
  })
  @ApiEnvelope({
    type: 'object',
    required: ['results'],
    properties: { results: { type: 'array', items: { type: 'object', additionalProperties: true } } },
  })
  async check(@Ctx() ctx: RequestContext, @Body() dto: CheckOutreachDncDto) {
    const results = await this.dnc.check(ctx.workspaceId, dto.emails);
    return envelope({ results });
  }

  @Post('suppress')
  @HttpCode(200)
  @UseGuards(OutreachDncServiceTokenGuard)
  @ApiHeader({
    name: OUTREACH_INTERNAL_SERVICE_TOKEN_HEADER,
    required: true,
    description: 'gain-saas 控制面服务令牌（env OUTREACH_INTERNAL_SERVICE_TOKEN）',
  })
  @ApiOperation({
    summary: '写入平台级硬退信抑制（仅 hard_bounce / bounce，跨空间共享）',
    description:
      '服务间端点（gain-saas 控制面，x-service-token）。仅接受硬退信（hard_bounce / bounce）；退订与投诉请写入本空间端点 /outreach/dnc/workspace/suppress-service。规范化邮箱后只存带 pepper HMAC-SHA256，重复写入幂等。',
  })
  @ApiEnvelope({
    type: 'object',
    required: ['suppressed'],
    properties: { suppressed: { type: 'boolean' } },
  })
  async suppress(@Body() dto: SuppressOutreachDncDto) {
    await this.dnc.suppressGlobal(dto);
    this.logger.log('Global hard-bounce outreach suppression accepted via service token');
    return envelope({ suppressed: true });
  }

  @Post('workspace/suppress')
  @HttpCode(200)
  @UseGuards(AuthGuard, ScopesGuard)
  @RequireScopes('compliance:manage')
  @ApiBearerAuth()
  @ApiOperation({
    summary: '写入本空间渠道禁联（email / phone / whatsapp，只拦发信和联系）',
    description:
      '在本空间写入或重新启用 email / phone / whatsapp 禁联，记录当前操作人与时间。recipient_request（对方要求不再联系）支持误点后软撤回；unsubscribe_link / unsubscribe / complaint 默认不可撤回。不隐藏或删除已收录的联系人与渠道。',
  })
  @ApiEnvelope({
    type: 'object',
    required: ['suppression'],
    properties: { suppression: WORKSPACE_SUPPRESSION_ITEM_SCHEMA },
  })
  async suppressWorkspace(
    @Ctx() ctx: RequestContext,
    @Body() dto: SuppressWorkspaceChannelDto,
  ) {
    const suppression = await this.dnc.suppressWorkspace(ctx.workspaceId, {
      type: dto.type,
      value: dto.value,
      reason: dto.reason,
      actorId: ctx.userId,
    });
    return envelope({ suppression });
  }

  @Post('workspace/suppress-service')
  @HttpCode(200)
  @UseGuards(OutreachDncServiceTokenGuard)
  @ApiHeader({
    name: OUTREACH_INTERNAL_SERVICE_TOKEN_HEADER,
    required: true,
    description: 'gain-saas 控制面服务令牌（env OUTREACH_INTERNAL_SERVICE_TOKEN）',
  })
  @ApiOperation({
    summary: '服务间写入本空间渠道禁联（供退订链接与外部事件同步至指定空间）',
    description:
      '服务间端点（gain-saas 控制面，x-service-token）：将退订链接（unsubscribe_link / unsubscribe）或投诉（complaint）写入对应工作空间，不跨客户共享。',
  })
  @ApiEnvelope({
    type: 'object',
    required: ['suppression'],
    properties: { suppression: WORKSPACE_SUPPRESSION_ITEM_SCHEMA },
  })
  async suppressWorkspaceByService(@Body() dto: SuppressWorkspaceChannelServiceDto) {
    const suppression = await this.dnc.suppressWorkspace(dto.workspaceId, {
      type: dto.type,
      value: dto.value,
      reason: dto.reason,
      actorId: dto.actorId?.trim() || 'gain-saas:unsubscribe',
    });
    this.logger.log('Workspace outreach suppression accepted via service token');
    return envelope({ suppression });
  }

  @Post('workspace/revoke')
  @HttpCode(200)
  @UseGuards(AuthGuard, ScopesGuard)
  @RequireScopes('compliance:manage')
  @ApiBearerAuth()
  @ApiOperation({
    summary: '软撤回本空间渠道禁联（仅允许撤回 recipient_request）',
    description:
      '记录 revoked_at 与 revoked_by，不物理删除行；撤回后该渠道在本空间恢复可发信/联系。对 unsubscribe_link、unsubscribe、complaint、hard_bounce、bounce 或 LEGAL 记录返回 409。',
  })
  @ApiEnvelope({
    type: 'object',
    required: ['revoked', 'alreadyRevoked', 'suppression'],
    properties: {
      revoked: { type: 'boolean' },
      alreadyRevoked: { type: 'boolean' },
      suppression: WORKSPACE_SUPPRESSION_ITEM_SCHEMA,
    },
  })
  async revokeWorkspace(
    @Ctx() ctx: RequestContext,
    @Body() dto: RevokeWorkspaceChannelDto,
  ) {
    const result = await this.dnc.revokeWorkspaceSuppression(ctx.workspaceId, {
      type: dto.type,
      value: dto.value,
      actorId: ctx.userId,
    });
    return envelope(result);
  }

  @Get('workspace/suppressions')
  @UseGuards(AuthGuard, ScopesGuard)
  @RequireScopes('compliance:manage')
  @ApiBearerAuth()
  @ApiOperation({
    summary: '查询当前空间的渠道禁联记录（email / phone / whatsapp）',
    description:
      '返回当前空间的禁联状态，含原因、操作人、时间、撤回信息与是否允许撤回（revocable）。默认仅返回未撤回记录。',
  })
  @ApiQuery({ name: 'type', required: false, enum: [...WORKSPACE_CHANNEL_SUPPRESSION_TYPES] })
  @ApiQuery({ name: 'includeRevoked', required: false, schema: { type: 'boolean', default: false } })
  @ApiQuery({ name: 'limit', required: false, schema: { type: 'integer', default: 100, maximum: 500 } })
  @ApiEnvelope({
    type: 'object',
    required: ['suppressions'],
    properties: {
      suppressions: { type: 'array', items: WORKSPACE_SUPPRESSION_ITEM_SCHEMA },
    },
  })
  async listWorkspaceSuppressions(
    @Ctx() ctx: RequestContext,
    @Query('type') type?: WorkspaceChannelSuppressionType,
    @Query('includeRevoked') includeRevoked?: string,
    @Query('limit') limit?: string,
  ) {
    const parsedLimit = limit ? Number(limit) : undefined;
    const suppressions = await this.dnc.listWorkspaceSuppressions(ctx.workspaceId, {
      ...(type ? { type } : {}),
      includeRevoked: includeRevoked === 'true' || includeRevoked === '1',
      ...(parsedLimit && Number.isFinite(parsedLimit) ? { limit: Math.trunc(parsedLimit) } : {}),
    });
    return envelope({ suppressions });
  }

  @Post('workspace/check-channels')
  @HttpCode(200)
  @UseGuards(AuthGuard, ScopesGuard)
  @RequireScopes('compliance:manage')
  @ApiBearerAuth()
  @ApiOperation({
    summary: '多通道外联前禁联检查（email / phone / whatsapp）',
    description:
      '检查本空间有效禁联（email / phone / whatsapp）、未清制裁命中（email）与平台全局硬退信（email），返回禁联原因、操作人、时间与可否撤回。',
  })
  @ApiEnvelope({
    type: 'object',
    required: ['results'],
    properties: {
      results: {
        type: 'array',
        items: {
          type: 'object',
          required: ['type', 'valueHash', 'suppressed', 'reasons', 'reason', 'actorId', 'suppressedAt', 'revocable', 'scope'],
          properties: {
            type: { type: 'string', enum: [...WORKSPACE_CHANNEL_SUPPRESSION_TYPES] },
            valueHash: { type: 'string' },
            suppressed: { type: 'boolean' },
            reasons: { type: 'array', items: { type: 'string' } },
            reason: { type: 'string', nullable: true },
            actorId: { type: 'string', nullable: true },
            suppressedAt: { type: 'string', format: 'date-time', nullable: true },
            revocable: { type: 'boolean' },
            scope: { type: 'string', enum: ['workspace', 'global'], nullable: true },
          },
        },
      },
    },
  })
  async checkChannels(
    @Ctx() ctx: RequestContext,
    @Body() dto: CheckWorkspaceChannelsDto,
  ) {
    const results = await this.dnc.checkChannels(ctx.workspaceId, dto.channels);
    return envelope({ results });
  }
}
