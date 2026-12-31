import {
  Body,
  ForbiddenException,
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
  Matches,
  ValidateNested,
} from 'class-validator';
import { DNC_READER_ROLE, DNC_READ_SCOPE } from '../auth/scopes';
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
  OUTREACH_DNC_REASONS,
  OutreachDncService,
  WORKSPACE_SERVICE_SUPPRESSION_REASONS,
  WORKSPACE_USER_SUPPRESSION_REASONS,
  type OutreachDncReason,
  type WorkspaceServiceSuppressionReason,
  type WorkspaceUserSuppressionReason,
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
    revocable: { type: 'boolean', description: '是否可从地址层面撤销全部限制。邮件个人偏好通过 targetSignalId 单独撤回。' },
    targetSignalId: { type: 'string', format: 'uuid', nullable: true, description: '当前可撤回的邮件个人偏好 ID' },
    activeReasons: { type: 'array', items: { type: 'string' }, description: '邮件地址仍生效的全部限制原因' },
    sourcePreferenceWithdrawn: { type: 'boolean', description: '此次登记对应的邮件偏好已撤回，重放不会恢复该偏好。' },
  },
};

class ReadWorkspaceDto {
  @ApiPropertyOptional({ format: 'uuid', description: '可选空间断言，必须与签名空间相同' })
  @IsOptional()
  @IsUUID()
  workspaceId?: string;
}

class BoundRecipientDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  companyId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  contactId!: string;

  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  contactPointId!: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(512)
  title?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  @MaxLength(512)
  department?: string;
}

class CheckOutreachDncDto extends ReadWorkspaceDto {
  @ApiPropertyOptional({ type: BoundRecipientDto, description: '仅后台发信主体校验单封已绑定收件人，身份变化按禁联返回' })
  @IsOptional()
  @ValidateNested()
  @Type(() => BoundRecipientDto)
  binding?: BoundRecipientDto;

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

class CheckWorkspaceChannelsDto extends ReadWorkspaceDto {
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
    enum: OUTREACH_DNC_REASONS,
    description:
      '仅 hard_bounce / bounce 写入平台全局硬退信表；兼容过渡期继续接受 unsubscribe / complaint / manual / legal 并返回已收到（不写平台表），退订与投诉请改调 /outreach/dnc/workspace/suppress-service',
  })
  @IsIn(OUTREACH_DNC_REASONS)
  reason!: OutreachDncReason;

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

  @ApiPropertyOptional({
    enum: WORKSPACE_USER_SUPPRESSION_REASONS,
    default: 'recipient_request',
    description: '原因（客户端点仅支持 recipient_request，即客户手动标记「对方要求不再联系」，支持软撤回）',
  })
  @IsOptional()
  @IsIn(WORKSPACE_USER_SUPPRESSION_REASONS)
  reason?: WorkspaceUserSuppressionReason;
  @ApiPropertyOptional({ format: 'uuid', description: '邮件登记的稳定来源 ID。撤回后重新登记必须提供新的来源 ID。' })
  @IsOptional()
  @IsUUID()
  sourceEventId?: string;
}

class CheckWhatsAppServiceDto {
  @ApiProperty({ format: 'uuid' })
  @IsUUID()
  workspaceId!: string;

  @ApiProperty({ description: '经会话映射核实的 E.164 对端号码' })
  @IsString()
  @Matches(/^\+[1-9]\d{6,14}$/u)
  phoneE164!: string;
}

class SuppressWorkspaceChannelServiceDto {
  @ApiProperty({ enum: WORKSPACE_CHANNEL_SUPPRESSION_TYPES, description: '渠道类型：email / phone / whatsapp' })
  @IsIn(WORKSPACE_CHANNEL_SUPPRESSION_TYPES)
  type!: WorkspaceChannelSuppressionType;

  @ApiProperty({ description: '渠道值（邮箱地址、E.164 电话或 WhatsApp 号码/链接）', maxLength: 320 })
  @IsString()
  @MaxLength(320)
  value!: string;

  @ApiProperty({
    enum: WORKSPACE_SERVICE_SUPPRESSION_REASONS,
    description: '原因（服务端点仅支持退订与投诉：unsubscribe_link / unsubscribe / complaint，写入 LEGAL 不可撤回）',
  })
  @IsIn(WORKSPACE_SERVICE_SUPPRESSION_REASONS)
  reason!: WorkspaceServiceSuppressionReason;

  @ApiProperty({ format: 'uuid', description: '目标工作空间 ID（服务令牌端点显式传入并校验存在）' })
  @IsUUID()
  workspaceId!: string;

  @ApiPropertyOptional({
    description: '服务来源标识（服务端自动补齐 service: 前缀，缺省按原因区分 service:gain-saas:unsubscribe 或 service:gain-saas:complaint）',
    maxLength: 248,
  })
  @IsOptional()
  @IsString()
  @MaxLength(248)
  actorId?: string;
  @ApiPropertyOptional({ format: 'uuid', description: '实际存在的邮件来源事件 ID。旧调用可省略。' })
  @IsOptional()
  @IsUUID()
  sourceEventId?: string;
}

class RevokeWorkspaceChannelDto {
  @ApiProperty({ enum: WORKSPACE_CHANNEL_SUPPRESSION_TYPES, description: '渠道类型：email / phone / whatsapp' })
  @IsIn(WORKSPACE_CHANNEL_SUPPRESSION_TYPES)
  type!: WorkspaceChannelSuppressionType;

  @ApiProperty({ description: '待撤回的渠道值（仅允许撤回 recipient_request）', maxLength: 320 })
  @IsString()
  @MaxLength(320)
  value!: string;
  @ApiPropertyOptional({ format: 'uuid', description: '邮件必传。管理读回给出的可撤个人偏好 ID。' })
  @IsOptional()
  @IsUUID()
  targetSignalId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: '邮件必传。同一次撤回重试使用原命令 ID。' })
  @IsOptional()
  @IsUUID()
  revokeCommandId?: string;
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
  private legacyGlobalSuppressIgnoredCount = 0;

  constructor(private readonly dnc: OutreachDncService) {}

  @Post('check')
  @HttpCode(200)
  @UseGuards(AuthGuard, ScopesGuard)
  @RequireScopes(DNC_READ_SCOPE)
  @ApiBearerAuth()
  @ApiOperation({
    summary: '检查邮箱是否命中本空间有效禁联、租户制裁隔离或平台全局硬退信',
    description:
      '任一命中即 suppressed=true；调用方必须 fail closed。需 outreach:dnc:read 或 compliance:manage，空间仅取自签名。只计入未撤回的本空间禁联与平台硬退信（hard_bounce/bounce）；返回规范化邮箱的 SHA-256 与命中原因，不回传明文。',
  })
  @ApiEnvelope({
    type: 'object',
    required: ['results'],
    properties: { results: { type: 'array', items: { type: 'object', additionalProperties: true } } },
  })
  async check(@Ctx() ctx: RequestContext, @Body() dto: CheckOutreachDncDto) {
    if ((dto.workspaceId && dto.workspaceId.toLowerCase() !== ctx.workspaceId) ||
        (dto.binding && (!ctx.roles.includes(DNC_READER_ROLE) || dto.emails.length !== 1))) {
      throw new ForbiddenException('DNC read scope mismatch');
    }
    const results = await this.dnc.check(ctx.workspaceId, dto.emails, dto.binding);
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
    summary: '写入平台级硬退信抑制（仅 hard_bounce / bounce 落平台表，兼容过渡期接受旧原因）',
    description:
      '服务间端点（gain-saas 控制面，x-service-token）。仅 hard_bounce / bounce 写入平台表（只存带 pepper HMAC-SHA256，重复写入幂等）；兼容过渡期对 unsubscribe / complaint / manual / legal 返回 suppressed=true 且不写平台表，避免阻塞旧版 gain-saas 同步队列。退订与投诉请调用 /outreach/dnc/workspace/suppress-service。',
  })
  @ApiEnvelope({
    type: 'object',
    required: ['suppressed'],
    properties: { suppressed: { type: 'boolean' } },
  })
  async suppress(@Body() dto: SuppressOutreachDncDto) {
    const result = await this.dnc.suppressGlobal(dto);
    if (result.written) {
      this.logger.log('Global hard-bounce outreach suppression accepted via service token');
    } else {
      this.legacyGlobalSuppressIgnoredCount += 1;
      this.logger.warn(
        `Acknowledged legacy non-hard-bounce global suppression without writing platform table (reason=${dto.reason}, source=${dto.source}, ignoredCount=${this.legacyGlobalSuppressIgnoredCount})`,
      );
    }
    return envelope({ suppressed: true });
  }

  @Post('workspace/suppress')
  @HttpCode(200)
  @UseGuards(AuthGuard, ScopesGuard)
  @RequireScopes('compliance:manage')
  @ApiBearerAuth()
  @ApiOperation({
    summary: '客户手动登记本空间渠道禁联（仅 recipient_request，可软撤回）',
    description:
      '在本空间写入或重新启用 email / phone / whatsapp 的 recipient_request（「对方要求不再联系」）禁联，记录当前操作人与时间，支持误点后软撤回。退订链接与投诉只能由服务端或系统写入。只拦发信和联系，不隐藏已收录的联系人与渠道。',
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
    const suppression = await this.dnc.suppressWorkspaceByUser(ctx.workspaceId, {
      type: dto.type,
      value: dto.value,
      reason: dto.reason ?? 'recipient_request',
      actorId: ctx.userId,
      sourceEventId: dto.sourceEventId,
    });
    return envelope({ suppression });
  }

  @Post('workspace/check-whatsapp-service')
  @HttpCode(200)
  @UseGuards(OutreachDncServiceTokenGuard)
  @ApiHeader({ name: OUTREACH_INTERNAL_SERVICE_TOKEN_HEADER, required: true })
  @ApiOperation({ summary: '服务端复查同一空间的 WhatsApp 和电话禁联，仅返回布尔值' })
  @ApiEnvelope({
    type: 'object', required: ['suppressed'], additionalProperties: false,
    properties: { suppressed: { type: 'boolean' } },
  })
  async checkWhatsAppByService(@Body() dto: CheckWhatsAppServiceDto) {
    const suppressed = await this.dnc.isWhatsAppSuppressed(dto.workspaceId, dto.phoneE164);
    return envelope({ suppressed });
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
    summary: '服务间写入本空间退订或投诉禁联（仅退订与投诉，校验空间存在）',
    description:
      '服务间端点（gain-saas 控制面，x-service-token）：校验目标工作空间存在后，将退订链接（unsubscribe_link / unsubscribe）或投诉（complaint）写入对应工作空间（LEGAL，不可撤回），操作人自动带 service: 前缀，不跨客户共享。',
  })
  @ApiEnvelope({
    type: 'object',
    required: ['suppression'],
    properties: { suppression: WORKSPACE_SUPPRESSION_ITEM_SCHEMA },
  })
  async suppressWorkspaceByService(@Body() dto: SuppressWorkspaceChannelServiceDto) {
    const suppression = await this.dnc.suppressWorkspaceByService(dto.workspaceId, {
      type: dto.type,
      value: dto.value,
      reason: dto.reason,
      actorId: dto.actorId,
      sourceEventId: dto.sourceEventId,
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
      '邮件需同时提供 targetSignalId 与 revokeCommandId。只撤回指定个人偏好，返回该地址的剩余限制，硬退信、退订和投诉继续生效。电话与 WhatsApp 沿用原渠道撤回。',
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
      targetSignalId: dto.targetSignalId,
      revokeCommandId: dto.revokeCommandId,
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
  @RequireScopes(DNC_READ_SCOPE)
  @ApiBearerAuth()
  @ApiOperation({
    summary: '多通道外联前禁联检查（email / phone / whatsapp）',
    description:
      '检查本空间有效禁联（email / phone / whatsapp）、未清制裁命中（email）与平台全局硬退信（email），需 outreach:dnc:read 或 compliance:manage。只读身份仅返回匹配摘要、命中与原因，操作人和时间置空，不可撤回。',
  })
  @ApiEnvelope({
    type: 'object',
    required: ['results'],
    properties: {
      legacyPhoneKeysChecked: {
        type: 'boolean',
        description: '仅在本次检查已覆盖当前空间有效的电话和 WhatsApp 历史号码键时返回 true。',
      },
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
            targetSignalId: {
              type: 'string', format: 'uuid', nullable: true,
              description: '仅 compliance:manage 查询邮件时返回。本空间、本规范地址唯一有效的可撤回个人偏好 ID；没有或目标不唯一时为 null。其他限制同时生效时，地址仍可能不可解禁。',
            },
            exactWorkspaceReasons: {
              type: 'array',
              items: { type: 'string' },
              description: 'For compliance:manage only. Active, proven reasons for the same workspace, channel and canonical address (complaint, unsubscribe_link, unsubscribe, recipient_request, and for email hard_bounce or legacy bounce). Empty when none. Does not attest to any source event.',
            },
            hasUnprovenWorkspaceParent: {
              type: 'boolean',
              description: 'For compliance:manage only. True if any active parent record for the same workspace, channel and canonical address has an unproven reason and protection class pairing, regardless of its child signals.',
            },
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
    if (dto.workspaceId && dto.workspaceId.toLowerCase() !== ctx.workspaceId) {
      throw new ForbiddenException('DNC read scope mismatch');
    }
    const manage = ctx.scopes?.includes('compliance:manage') === true;
    const decisions = await this.dnc.checkChannelsWithCoverage(ctx.workspaceId, dto.channels, manage);
    if (manage) return envelope(decisions);
    // Keep exact-address evidence within the compliance scope.
    return envelope({ ...decisions, results: decisions.results.map(({ type, valueHash, suppressed, reasons, reason }) => ({
      type, valueHash, suppressed, reasons, reason, actorId: null, suppressedAt: null, revocable: false, scope: null,
    })) });
  }
}
