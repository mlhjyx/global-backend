import { verticalPackSnapshotSchema } from './vertical-pack-snapshot';
import { AllowImageContactReview, REVIEW_KINDS, REVIEW_BASES } from '../auth/image-contact-review';
import { parsePublishedNumberTarget } from './published-number-claim';
import {
  BadRequestException, Body,
  Controller,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiProperty, ApiPropertyOptional, ApiQuery, ApiResponse, ApiTags,
} from '@nestjs/swagger';
import { Type } from 'class-transformer';
import { ArrayMaxSize, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID,
  Matches,
  Max, MaxLength, Min, ValidateNested, ValidateIf,
} from 'class-validator';
import { AuthGuard } from '../auth/auth.guard';
import { AllowDiscoveryTaskClaim } from '../auth/discovery-task-claim.decorator';
import { Ctx } from '../auth/ctx.decorator';
import { RequireScopes } from '../auth/require-scopes.decorator';
import { RequestContext } from '../auth/request-context';
import { ScopesGuard } from '../auth/scopes.guard';
import { envelope, pageEnvelope } from '../common/envelope';
import { ApiEnvelope, ApiListEnvelope, ApiPageEnvelope } from '../common/api-envelope.decorator';
import { PrismaService } from '../prisma/prisma.service';
import { assertManualContactScope } from '../lead/manual-buyer-access';
import { DiscoveryService } from './discovery.service';
import { EMPLOYEE_EVIDENCE_REF_PATTERN } from './plan-admission';
import {
  DISCOVERY_DELIVERY_MODES, DISCOVERY_DELIVERY_TARGETS, MAX_DISCOVERY_MANDATE_VERSION,
  type DiscoveryDeliveryOptions, type DiscoveryDeliveryTarget,
} from './delivery-target';
import { ContactEnrichmentService } from './enrich-contacts.service';
import { LAWFUL_BASIS_KINDS } from './compliance/email-verification-gate';
import { DEFAULT_MAX_GUESS_CONTACTS, MAX_EMAIL_PROBE_CANDIDATES } from './email-guess-targets';
import {
  MAX_ENRICH_CONTACTS_PER_REQUEST,
  MAX_ENRICH_VERIFICATION_CALLS_PER_ADDRESS,
} from './execution-envelope';
import { MAX_FINDER_ATTEMPTS } from '../enrichment/waterfall/enrich-contact-email';
import { queryDiagnosticsForRead } from './discovery-query-diagnostics';
import { SEGMENT_EVIDENCE } from './buyer-segments';
import { LawfulBasisKind } from './provider-contract';
import {
  CHANNEL_SUPPRESSION_STATUS_SCHEMA,
  COMPANY_CHANNEL_ITEM_SCHEMA,
  SOCIAL_PROFILE_ITEM_SCHEMA,
  DETAIL_CONTACT_METHOD_SCHEMA, PUBLISHED_NUMBER_SCHEMA, ASSIGN_NUMBER_BODY, ASSIGN_NUMBER_RESULT,
} from './contact-channel-openapi';
import { CONTACT_OUTREACH_MODES, CONTACT_PHONE_TYPES } from './contact-channel-types';
import {
  asExecutionHttpBoundary as mapExecutionErrors,
  asContactEnrichmentHttpBoundary,
  EXECUTION_ERROR_SCHEMA,
} from '../execution-limits/execution-http-boundary';

// eslint-disable-next-line no-control-regex -- boundary contract intentionally rejects ASCII control characters.
const NO_CONTROL_CHARS = new RegExp('^[^\\u0000-\\u001f\\u007f]*$', 'u');
const LOSS_COUNT = { type: 'integer', minimum: 0 } as const;
const REASON_COUNTS = { type: 'object', additionalProperties: LOSS_COUNT } as const;
const EMPLOYEE_EVIDENCE_VERSION_HEADER = 'X-Employee-Evidence-Version';
const EMPLOYEE_EVIDENCE_REF_HEADER = 'X-Employee-Evidence-Ref';


/**
 * 邮箱验证的合规上下文（可选）。职能邮箱可空；探测**人名邮箱**需给合法性基础或显式开关，
 * 否则合规门返回 status=BLOCKED（不做任何 SMTP 探测）。
 */
class VerifyContactPointDto {
  @ApiPropertyOptional({ enum: LAWFUL_BASIS_KINDS, description: '探测人名邮箱的合法性基础（GDPR Art.6）；职能邮箱可省略',
  })
  @IsOptional()
  @IsIn(LAWFUL_BASIS_KINDS as unknown as string[])
  lawfulBasis?: LawfulBasisKind;

  @ApiPropertyOptional({ description: 'LIA / 工单 / 合同 / 同意记录的引用（可审计）',
    maxLength: 512,
    pattern: NO_CONTROL_CHARS.source,
  })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  @Matches(NO_CONTROL_CHARS)
  lawfulBasisRef?: string;

  @ApiPropertyOptional({ description: '备注',
    maxLength: 1000,
    pattern: NO_CONTROL_CHARS.source,
  })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @Matches(NO_CONTROL_CHARS)
  lawfulBasisNote?: string;

  @ApiPropertyOptional({ description: '显式开关：无 lawfulBasis 也允许探测人名邮箱（默认 false，仍留痕）',
  })
  @IsOptional()
  @IsBoolean()
  allowPersonalWithoutBasis?: boolean;
}

/**
 * Named-contact discovery processes personal data, so every product request
 * must carry an explicit, auditable Art. 6 basis. There is deliberately no
 * development or policy-override bypass on this endpoint.
 */
export class DiscoverContactsDto {
  @ApiPropertyOptional({ format: 'uuid', description: '线索找人时提供对应线索 ID。流式交付必须指定，独立 CRM 公司可省略。' })
  @IsOptional()
  @IsUUID()
  leadId?: string;

  @ApiPropertyOptional({
    enum: LAWFUL_BASIS_KINDS,
    description:
      '发现并持久化具名联系人的合法性基础（GDPR Art.6）。缺失时不在这里返回 400，' +
      '而是交给服务层在消耗预算前以 CONTACT_DISCOVERY_LAWFUL_BASIS_REQUIRED 拒绝（与 OpenAPI 合同一致）。',
  })
  @IsOptional()
  @IsIn(LAWFUL_BASIS_KINDS as unknown as string[])
  lawfulBasis?: LawfulBasisKind;

  @ApiPropertyOptional({
    description: 'LIA / 工单 / 合同 / 同意记录的引用（可审计）',
    maxLength: 512,
    pattern: NO_CONTROL_CHARS.source,
  })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  @Matches(NO_CONTROL_CHARS)
  lawfulBasisRef?: string;

  @ApiPropertyOptional({
    description: '有界审计备注',
    maxLength: 1000,
    pattern: NO_CONTROL_CHARS.source,
  })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @Matches(NO_CONTROL_CHARS)
  lawfulBasisNote?: string;

  @ApiPropertyOptional({
    description:
      '每次新尝试使用不同 UUID，同一次请求重试沿用原值。',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  attemptId?: string;
}

/**
 * P1-10 邮箱富集请求体（body 必填：lawfulBasis 缺失在服务层以
 * CONTACT_ENRICH_LAWFUL_BASIS_REQUIRED 拒绝）。
 */
export class EnrichContactsDto {
  @ApiPropertyOptional({ format: 'uuid', description: '线索富集时提供对应线索 ID。流式交付必须指定，独立 CRM 公司可省略。' })
  @IsOptional()
  @IsUUID()
  leadId?: string;

  @ApiProperty({
    enum: LAWFUL_BASIS_KINDS,
    description:
      '把具名联系人 + 公司域送给付费 finder/验证器处理的合法性基础（GDPR Art.6）。' +
      '缺失时不在这里返回 400，而是交给服务层在消耗预算前以 CONTACT_ENRICH_LAWFUL_BASIS_REQUIRED 拒绝。',
  })
  @IsIn(LAWFUL_BASIS_KINDS as unknown as string[])
  lawfulBasis!: LawfulBasisKind;

  @ApiPropertyOptional({
    description: 'LIA / 工单 / 合同 / 同意记录的引用（可审计）',
    maxLength: 512,
    pattern: NO_CONTROL_CHARS.source,
  })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  @Matches(NO_CONTROL_CHARS)
  lawfulBasisRef?: string;

  @ApiPropertyOptional({
    description: '有界审计备注',
    maxLength: 1000,
    pattern: NO_CONTROL_CHARS.source,
  })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @Matches(NO_CONTROL_CHARS)
  lawfulBasisNote?: string;

  @ApiPropertyOptional({
    description: `限定联系人 id（≤${MAX_ENRICH_CONTACTS_PER_REQUEST}）；缺省 = 该公司全部缺 email 的具名联系人`,
    type: [String],
    format: 'uuid',
    maxItems: MAX_ENRICH_CONTACTS_PER_REQUEST,
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(MAX_ENRICH_CONTACTS_PER_REQUEST)
  @IsUUID('all', { each: true })
  contactIds?: string[];

  @ApiPropertyOptional({
    description: `每联系人最多尝试的 finder 家数（1–${MAX_FINDER_ATTEMPTS}）`,
    minimum: 1,
    maximum: MAX_FINDER_ATTEMPTS,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_FINDER_ATTEMPTS)
  maxProviders?: number;

  @ApiPropertyOptional({
    description: `每地址验证瀑布调用上限（1–${MAX_ENRICH_VERIFICATION_CALLS_PER_ADDRESS}）`,
    minimum: 1,
    maximum: MAX_ENRICH_VERIFICATION_CALLS_PER_ADDRESS,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_ENRICH_VERIFICATION_CALLS_PER_ADDRESS)
  maxProbe?: number;

  @ApiPropertyOptional({
    description: '新尝试使用独立 UUID，重试使用原请求的幂等键。',
    format: 'uuid',
  })
  @IsOptional()
  @IsUUID()
  attemptId?: string;
}

/**
 * 决策人邮箱猜测的合规上下文（可选）。猜出的候选**都是人名邮箱**（个人数据），缺 lawfulBasis
 * 且未开 allowPersonalWithoutBasis → 合规门 blocked（零探测）。maxContacts/maxProbe 为有界护栏。
 */
class GuessEmailsDto {
  @ApiPropertyOptional({ enum: LAWFUL_BASIS_KINDS, description: '探测人名邮箱的合法性基础（GDPR Art.6）；猜出的都是人名邮箱',
  })
  @IsOptional()
  @IsIn(LAWFUL_BASIS_KINDS as unknown as string[])
  lawfulBasis?: LawfulBasisKind;

  @ApiPropertyOptional({ description: 'LIA / 工单 / 合同 / 同意记录的引用（可审计）',
    maxLength: 512,
    pattern: NO_CONTROL_CHARS.source,
  })
  @IsOptional()
  @IsString()
  @MaxLength(512)
  @Matches(NO_CONTROL_CHARS)
  lawfulBasisRef?: string;

  @ApiPropertyOptional({ description: '备注',
    maxLength: 1000,
    pattern: NO_CONTROL_CHARS.source,
  })
  @IsOptional()
  @IsString()
  @MaxLength(1000)
  @Matches(NO_CONTROL_CHARS)
  lawfulBasisNote?: string;

  @ApiPropertyOptional({ description: '显式开关：无 lawfulBasis 也允许探测人名邮箱（默认 false，仍留痕）',
  })
  @IsOptional()
  @IsBoolean()
  allowPersonalWithoutBasis?: boolean;

  @ApiPropertyOptional({
    type: 'integer',
    description: '最多补全几个缺邮箱决策人（有界护栏，默认 25）',
    minimum: 1,
    maximum: DEFAULT_MAX_GUESS_CONTACTS,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(DEFAULT_MAX_GUESS_CONTACTS)
  maxContacts?: number;

  @ApiPropertyOptional({
    type: 'integer',
    description: '每人最多探测几个候选（有界护栏，默认 8）',
    minimum: 1,
    maximum: MAX_EMAIL_PROBE_CANDIDATES,
  })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(MAX_EMAIL_PROBE_CANDIDATES)
  maxProbe?: number;
}

/** 联系人条目（追加可选 nameDerivedPendingReview、禁联状态与全渠道交互元数据，保持非破坏兼容）。 */
const CANONICAL_CONTACT_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  description: 'CanonicalContact（联系人 + 联系方式 + 推测姓名待核标识 + 当前空间禁联状态）',
  properties: {
    id: { type: 'string', format: 'uuid' },
    fullName: { type: 'string' },
    title: { type: 'string', nullable: true },
    buyingRole: { type: 'string', nullable: true },
    affiliationStatus: { type: 'string', nullable: true },
    roleStatus: { type: 'string', nullable: true },
    avatarUrl: { type: 'string', nullable: true, description: 'GainOS SaaS 同源受保护图片路径，按会话返回 WebP。缺失或失效时显示姓名缩写。' },
    nameDerivedPendingReview: {
      type: 'boolean',
      description:
        '为 true 表示该联系人姓名由邮箱本地部分推测、尚待核实（field_evidence.identity.review 为 PENDING + EMAIL_DERIVED_NAME），核实前不当真名用；AMBIGUOUS / UNBOUND 或核实解除后为 false。',
    },
    suppression: CHANNEL_SUPPRESSION_STATUS_SCHEMA,
    contactPoints: {
      type: 'array',
      items: {
        type: 'object',
        additionalProperties: true,
        properties: {
          id: { type: 'string', format: 'uuid' },
          type: { type: 'string' },
          value: { type: 'string' },
          status: { type: 'string' },
          emailType: { type: 'string', nullable: true },
          phoneType: {
            type: 'string',
            nullable: true,
            description: `电话细分类型：${CONTACT_PHONE_TYPES.join(' | ')}`,
          },
          phoneExt: { type: 'string', nullable: true },
          sourceType: { type: 'string', nullable: true },
          sourceUrl: { type: 'string', nullable: true },
          firstSeenAt: { type: 'string', format: 'date-time', nullable: true },
          lastSeenAt: { type: 'string', format: 'date-time', nullable: true },
          actionHref: { type: 'string', nullable: true },
          copyValue: { type: 'string', nullable: true },
          outreachMode: {
            type: 'string',
            enum: [...CONTACT_OUTREACH_MODES],
          },
          suppression: CHANNEL_SUPPRESSION_STATUS_SCHEMA,
        },
      },
    },
  },
};

/** 归一后公司行；字段级结构化 DTO 待实体解析最小版（ADR-007）定型。 */
const CANONICAL_COMPANY_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  description: 'CanonicalCompany（归一视图 + 联系人 + 字段级 Evidence）',
};

/** 公司详情响应：在保持 additionalProperties:true 兼容前提下显式声明全渠道与统一读视图。 */
const CANONICAL_COMPANY_DETAIL_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  description: 'CanonicalCompany（归一视图 + 联系人 + 全渠道联系方式 + 统一读视图 + 字段级 Evidence）',
  properties: {
    company: {
      type: 'object',
      additionalProperties: true,
      properties: {
        contacts: {
          type: 'array',
          items: CANONICAL_CONTACT_SCHEMA,
        },
      },
    },
    contactChannels: {
      type: 'array',
      items: COMPANY_CHANNEL_ITEM_SCHEMA,
    },
    contactPoints: {
      type: 'array',
      items: {
        type: 'object',
        required: ['kind', 'value', 'status'],
        properties: {
          kind: { type: 'string' },
          value: { type: 'string' },
          status: { type: 'string' },
        },
      },
    },
    socialProfiles: {
      type: 'array',
      items: SOCIAL_PROFILE_ITEM_SCHEMA,
    },
    publishedNumbers: { type: 'array', items: PUBLISHED_NUMBER_SCHEMA },
    unifiedContactMethods: {
      type: 'array',
      description: '公司级与人级全渠道统一读视图（规格 §4.1.4），按归属、渠道、禁联联动与可否外联统一输出',
      items: DETAIL_CONTACT_METHOD_SCHEMA,
    },
  },
};

/** M0②（Run 2.0）：gain-saas 任务归因（AcquisitionTask/TaskRun 的引擎侧引用）。 */
class ExecuteTaskRefDto {
  @ApiProperty({ type: 'string', format: 'uuid' })
  @IsUUID()
  taskId!: string;

  @ApiProperty({ type: 'string', format: 'uuid' })
  @IsUUID()
  taskRunId!: string;
}

// Readers may encounter historical and future integer tiers. Only the write DTO
// controls which targets the caller may request.
const RUN_TARGET_SCHEMA = {
  oneOf: [{ type: 'integer' }, { type: 'string', enum: ['all'] }],
  description: '引擎调查目标，按整数或 all 读回。可请求的档位以执行接口为准。',
};
const MANDATE_VERSION_SCHEMA = { type: 'integer' as const, minimum: 1, maximum: MAX_DISCOVERY_MANDATE_VERSION };

class ExecuteQueryPlanDto implements DiscoveryDeliveryOptions {
  @ApiPropertyOptional({
    enum: DISCOVERY_DELIVERY_TARGETS,
    description: '引擎调查目标数。all 表示按候选耗尽继续。1000 仅允许重放已有执行。',
  })
  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(DISCOVERY_DELIVERY_TARGETS)
  deliveryTarget?: DiscoveryDeliveryTarget;

  @ApiPropertyOptional({ enum: DISCOVERY_DELIVERY_MODES, description: '可选委托执行模式，参与请求摘要。' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(DISCOVERY_DELIVERY_MODES)
  deliveryMode?: DiscoveryDeliveryOptions['deliveryMode'];

  @ApiPropertyOptional({ ...MANDATE_VERSION_SCHEMA, description: '可选委托版本，参与请求摘要。' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(MAX_DISCOVERY_MANDATE_VERSION)
  mandateVersion?: number;

  @ApiPropertyOptional({ format: 'uuid', description: '同一 workspace/plan/icp 下，PARTIAL 可续取或增加交付目标，DONE 仅可增加交付目标。' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsUUID()
  resumeRunId?: string;

  @ApiPropertyOptional({ format: 'uuid', description: '受管执行的确认引用，必须同时提供 attemptId 与 taskRef' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsUUID()
  confirmationId?: string;

  @ApiPropertyOptional({ enum: ['manufacturer-network/v1', 'manufacturer-network/v2'], description: 'Explicit frozen manufacturer evidence execution revision.' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsIn(['manufacturer-network/v1', 'manufacturer-network/v2'])
  manufacturerNetworkRevision?: 'manufacturer-network/v1' | 'manufacturer-network/v2';

  @ApiPropertyOptional({
    type: ExecuteTaskRefDto,
    description: 'Run 2.0 任务归因；旧调用方不传时行为不变。',
  })
  @IsOptional()
  @ValidateNested()
  @Type(() => ExecuteTaskRefDto)
  taskRef?: ExecuteTaskRefDto;

  @ApiPropertyOptional({
    type: 'string',
    format: 'uuid',
    description:
      '执行幂等键（优先取本字段，省略时取 taskRef.taskRunId）。同一有效键与相同请求返回原 run，绑定不同时返回 409。READY 首跑可省略两者；EXECUTED 重跑须给出新的有效键。',
  })
  @IsOptional()
  @IsUUID()
  attemptId?: string;
}

@ApiTags('Discovery')
@ApiBearerAuth()
@Controller()
@UseGuards(AuthGuard, ScopesGuard)
@RequireScopes('acquisition:read')
export class DiscoveryController {
  constructor(
    private readonly discovery: DiscoveryService,
    private readonly contactEnrichment: ContactEnrichmentService,
    private readonly prisma: PrismaService,
  ) {}

  @Get('query-plans/:planId/execution-context')
  @ApiOperation({ summary: '读取租户计划归属与计划状态' })
  @ApiEnvelope({
    type: 'object', required: ['id', 'icpId', 'status'], properties: {
      id: { type: 'string', format: 'uuid' }, icpId: { type: 'string', format: 'uuid' }, status: { type: 'string' },
    },
  })
  async v3PlanContext(@Ctx() ctx: RequestContext, @Param('planId', ParseUUIDPipe) planId: string) {
    return envelope(await this.discovery.getV3PlanContext(ctx, planId));
  }

  @Post('query-plans/:planId/execution-preview')
  @AllowDiscoveryTaskClaim()
  @RequireScopes('acquisition:write')
  @HttpCode(200)
  @ApiOperation({ summary: '核对受管执行范围，不创建运行或消耗操作键' })
  @ApiHeader({
    name: EMPLOYEE_EVIDENCE_VERSION_HEADER, required: false, schema: { type: 'string', enum: ['1'] },
    description: 'SaaS 内部核验版本。仅预览带员工证据的受管新执行时必填，限单值 1。此声明不授予执行权限。',
  })
  @ApiResponse({ status: 400, description: '缺少任务或操作编号，或调查目标和委托参数无效' })
  @ApiResponse({ status: 401, description: '身份无效' })
  @ApiResponse({ status: 403, description: '无执行权限' })
  @ApiResponse({ status: 404, description: '计划不存在' })
  @ApiResponse({ status: 409, description: '操作绑定冲突或计划不可执行' })
  @ApiResponse({ status: 503, description: '授权或来源暂不可核实' })
  @ApiEnvelope({ type: 'object', required: ['confirmationId'], properties: {
    runId: { type: 'string', format: 'uuid' }, status: { type: 'string' },
    confirmationId: { type: 'string', format: 'uuid' }, sourceDegradations: { type: 'array', items: { type: 'string' } },
    queryCount: { type: 'integer' },
    employeeConfirmationEvidence: {
      type: 'object', additionalProperties: false, description: '仅供受管服务核对新执行的原确认。已有运行或历史缺证时省略。',
      required: ['reference', 'confirmationAttemptId', 'action', 'expectedVersion', 'seenScopeDigest'],
      properties: {
        reference: { type: 'string', format: 'uuid' }, confirmationAttemptId: { type: 'string', format: 'uuid' },
        action: { type: 'string', enum: ['confirm', 'reconfirm'] },
        expectedVersion: { type: 'integer', minimum: 1, maximum: 2147483646 },
        seenScopeDigest: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      },
    },
  } })
  async previewExecution(@Ctx() ctx: RequestContext, @Param('planId', ParseUUIDPipe) planId: string,
    @Body() dto: ExecuteQueryPlanDto,
    @Headers(EMPLOYEE_EVIDENCE_VERSION_HEADER.toLowerCase()) employeeEvidenceVersion?: unknown) {
    if (!dto?.confirmationId || !dto.attemptId || !dto.taskRef) throw new BadRequestException({ error: { code: 'MANAGED_ATTEMPT_REQUIRED', message: '确认执行需提供任务和显式操作编号' } });
    return envelope(await this.discovery.previewExecution(ctx, planId, dto.confirmationId, dto.attemptId,
      dto.taskRef, dto.manufacturerNetworkRevision, dto.deliveryTarget, dto.resumeRunId, employeeEvidenceVersion,
      { deliveryMode: dto.deliveryMode, mandateVersion: dto.mandateVersion }));
  }

  @Post('query-plans/:planId/execute')
  @AllowDiscoveryTaskClaim()
  @RequireScopes('acquisition:write')
  @HttpCode(202)
  @ApiOperation({ summary: '执行查询计划（READY 首跑；EXECUTED 重跑须提供新有效键）：多源发现 → Raw → Canonical（异步，Temporal 编排）',
  })
  @ApiBody({ type: ExecuteQueryPlanDto, required: false })
  @ApiHeader({
    name: EMPLOYEE_EVIDENCE_REF_HEADER, required: false,
    schema: { type: 'string', format: 'uuid', pattern: EMPLOYEE_EVIDENCE_REF_PATTERN.source },
    description: '仅带员工证据的受管新执行必填。SaaS 复核后传入原确认的单个 UUIDv4，须与原值完全一致。历史无证时省略。引用不授予执行权限。',
  })
  @ApiResponse({ status: 400, description: '调查目标或委托参数无效' })
  @ApiResponse({ status: 403, description: '无执行权限或受管新执行的员工证据不符' })
  @ApiResponse({
    status: 409,
    description: '当前计划或寻源状态不允许受理。画像和当前工作空间均无可用卖方企业档案时返回 DISCOVERY_CRAWL_SUBJECT_MISSING。',
    schema: {
      type: 'object',
      required: ['error'],
      properties: {
        error: {
          type: 'object',
          required: ['code', 'message'],
          properties: {
            code: { type: 'string', example: 'DISCOVERY_CRAWL_SUBJECT_MISSING' },
            message: { type: 'string' },
          },
        },
      },
    },
  })
  @ApiEnvelope(
    {
      type: 'object',
      required: ['runId', 'status'],
      properties: {
        confirmationId: { type: 'string', format: 'uuid' },
        runId: { type: 'string', format: 'uuid' },
        status: { type: 'string' },
      },
    },
    { status: 202 },
  )
  async execute(
    @Ctx() ctx: RequestContext,
    @Param('planId', ParseUUIDPipe) planId: string,
    @Body() dto?: ExecuteQueryPlanDto,
    @Headers(EMPLOYEE_EVIDENCE_REF_HEADER.toLowerCase()) employeeEvidenceRef?: unknown,
  ) {
    const run = await this.discovery.executePlan(ctx, planId, dto?.taskRef, dto?.attemptId, dto?.manufacturerNetworkRevision,
      dto?.confirmationId, dto?.deliveryTarget, dto?.resumeRunId, employeeEvidenceRef,
      { deliveryMode: dto?.deliveryMode, mandateVersion: dto?.mandateVersion });
    return envelope({ runId: run.id, status: run.status, ...(run.confirmationId ? { confirmationId: run.confirmationId } : {}) });
  }

  @Post('discovery-runs/:runId/cancel')
  @RequireScopes('acquisition:write')
  @HttpCode(202)
  @ApiOperation({ summary: '停止深挖：取消 run 的 Temporal 工作流（未完成公司标 skipped，可续；已完成结果保留）' })
  @ApiEnvelope(
    {
      type: 'object',
      required: ['runId', 'status'],
      properties: {
        runId: { type: 'string', format: 'uuid' },
        status: { type: 'string' },
      },
    },
    { status: 202 },
  )
  async cancelRun(@Ctx() ctx: RequestContext, @Param('runId', ParseUUIDPipe) runId: string) {
    return envelope(await this.discovery.cancelRun(ctx, runId));
  }

  @Get('discovery-runs/:runId/events')
  @ApiOperation({ summary: 'run 进度事件（按 seq 增量拉取；?after=<seq> 断点续拉）' })
  @ApiQuery({ name: 'after', required: false, schema: { type: 'integer' } })
  @ApiQuery({ name: 'limit', required: false, schema: { type: 'integer', default: 200, maximum: 500 } })
  @ApiEnvelope({
    type: 'object',
    required: ['status', 'events', 'nextAfter'],
    properties: {
      status: { type: 'string' },
      events: { type: 'array', items: { type: 'object', additionalProperties: true } },
      nextAfter: { type: 'integer' },
    },
  })
  async listRunEvents(
    @Ctx() ctx: RequestContext,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Query('after') after?: string,
    @Query('limit') limit?: string,
  ) {
    const afterSeq = after === undefined ? undefined : Math.max(0, Math.trunc(Number(after)) || 0);
    return envelope(
      await this.discovery.listRunEvents(ctx, runId, afterSeq, Number(limit) || 200),
    );
  }

  @Get('discovery-runs/:runId/jobs')
  @ApiOperation({ summary: 'run 的公司级 job 队列（快扫名单 + 深挖逐家状态；游标分页）' })
  @ApiQuery({ name: 'limit', required: false, schema: { type: 'integer', default: 50, maximum: 200 } })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiPageEnvelope({
    type: 'object',
    required: ['id', 'companyId', 'stage'],
    properties: {
      id: { type: 'string', format: 'uuid' },
      companyId: { type: 'string', format: 'uuid' },
      name: { type: 'string', nullable: true },
      domain: { type: 'string', nullable: true },
      country: { type: 'string', nullable: true },
      stage: { type: 'string' },
      verdictQuick: { type: 'string', nullable: true },
      verdictDeep: { type: 'string', nullable: true },
      lastErrorCode: { type: 'string', nullable: true },
      costCents: { type: 'integer' },
      startedAt: { type: 'string', format: 'date-time', nullable: true },
      finishedAt: { type: 'string', format: 'date-time', nullable: true },
    },
  })
  async listRunJobs(
    @Ctx() ctx: RequestContext,
    @Param('runId', ParseUUIDPipe) runId: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const result = await this.discovery.listRunJobs(ctx, runId, { limit: n, cursor });
    return pageEnvelope(result.data, result);
  }

  @Get('discovery-runs/:runId')
  @ApiOperation({ summary: '发现执行状态与统计（每源计数/归一/Suppression）' })
  @ApiEnvelope({
    type: 'object',
    required: ['id', 'planId', 'icpId', 'status', 'stats', 'createdAt', 'completedAt'],
    properties: {
      id: { type: 'string', format: 'uuid' },
      planId: { type: 'string', format: 'uuid' },
      icpId: { type: 'string', format: 'uuid' },
      status: { type: 'string' },
      verticalPackSnapshot: { ...verticalPackSnapshotSchema, nullable: true },
      stats: {
        type: 'object', additionalProperties: true, properties: {
          deliveryTarget: RUN_TARGET_SCHEMA,
          deliveryMode: { type: 'string', enum: [...DISCOVERY_DELIVERY_MODES] },
          mandateVersion: MANDATE_VERSION_SCHEMA,
          streamingQualification: {
            type: 'object', description: '全轮已判、锁定前暂列及仍待核实数量。暂列和待核可以重叠。',
            properties: { version: { type: 'string' }, assessed: LOSS_COUNT, provisional: LOSS_COUNT, pending: LOSS_COUNT },
          },
          streamingDelivery: {
            type: 'object', description: '锁定后仅提供交付摘要，省略公司 ID、核实修订及内部授权信息。',
            properties: {
              version: { type: 'string' },
              deliveryTarget: RUN_TARGET_SCHEMA,
              lockedAt: { type: 'string', format: 'date-time' },
              lockedCount: LOSS_COUNT, resumedCount: LOSS_COUNT, verifiedCount: LOSS_COUNT,
              additionalCount: LOSS_COUNT, unavailableCount: LOSS_COUNT, overTechnicalLimit: LOSS_COUNT,
              contactRestricted: { type: 'boolean' },
            },
          },
          finderAvailability: {
            type: 'object',
            properties: {
              observedAt: { type: 'string', format: 'date-time' },
              enabledFinders: { type: 'array', items: { type: 'string' }, nullable: true },
              skippedFinderContacts: { type: 'integer', nullable: true },
              stops: { type: 'array', items: { type: 'object', properties: {
                provider: { type: 'string' },
                reason: { type: 'string', enum: ['insufficient_credits', 'temporarily_unavailable', 'plan_restricted', 'unknown'] },
                until: { type: 'string', format: 'date-time', nullable: true },
              } } },
            },
          },
          queryLoss: {
            type: 'object', description: 'L0 已写入的损失计数；历史运行可缺省。',
            required: ['abandonedQueries', 'bySource'], properties: {
              abandonedQueries: LOSS_COUNT,
              querySegments: { type: 'object', description: '已完成或放弃的冻结查询序号与买家分段。',
                additionalProperties: { type: 'string', enum: Object.keys(SEGMENT_EVIDENCE) } },
              bySource: { type: 'array', items: {
                type: 'object', required: ['sourceClass', 'providerKey', 'skipped', 'zeroYield', 'abandoned', 'rateLimitDeferrals'],
                properties: {
                  sourceClass: { type: 'string' },
                  providerKey: { type: 'string', nullable: true, description: '查询级计数为 null。' },
                  skipped: REASON_COUNTS, zeroYield: REASON_COUNTS, abandoned: REASON_COUNTS,
                  rateLimitDeferrals: {
                    type: 'object', required: ['requeued', 'recovered', 'dropped'], properties: {
                      requeued: { type: 'object', properties: {
                        global: LOSS_COUNT, workspace: LOSS_COUNT, domain: LOSS_COUNT, unknown: LOSS_COUNT,
                      } },
                      recovered: LOSS_COUNT, dropped: LOSS_COUNT,
                    },
                  },
                },
              } },
            },
          },
        },
      },
      taskRef: { type: 'object', additionalProperties: true, nullable: true },
      phases: { type: 'object', additionalProperties: true, nullable: true },
      mode: { type: 'string' },
      createdAt: { type: 'string', format: 'date-time' },
      completedAt: { type: 'string', format: 'date-time', nullable: true },
    },
  })
  async getRun(@Ctx() ctx: RequestContext, @Param('runId', ParseUUIDPipe) runId: string) {
    const run = await this.discovery.getRun(ctx, runId, true);
    return envelope({
      id: run.id,
      planId: run.planId,
      icpId: run.icpId,
      status: run.status,
      verticalPackSnapshot: run.verticalPackSnapshot ?? null,
      stats: queryDiagnosticsForRead(run.stats),
      taskRef: run.taskRef ?? null,
      phases: run.phases ?? null,
      mode: run.mode,
      createdAt: run.createdAt.toISOString(),
      completedAt: run.completedAt?.toISOString() ?? null,
    });
  }

  @Get('canonical-companies')
  @ApiOperation({ summary: '发现的目标客户公司（归一后，游标分页；?status=NEW|ENRICHED|SUPPRESSED）',
  })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'limit', required: false, schema: { type: 'integer', default: 20, maximum: 100 },
  })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiPageEnvelope(CANONICAL_COMPANY_SCHEMA)
  async listCompanies(
    @Ctx() ctx: RequestContext,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ) {
    const n = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const r = await this.discovery.listCanonicalCompanies(ctx, { status, limit: n, cursor,
    });
    return pageEnvelope(r.data, r);
  }

  @Get('canonical-companies/:id')
  @RequireScopes('acquisition:read', 'contact-discovery:read')
  @ApiOperation({ summary: '公司详情：canonical 视图 + 联系人 + 字段级 Evidence（每个字段值的来源）',
  })
  @ApiEnvelope(CANONICAL_COMPANY_DETAIL_SCHEMA)
  async getCompany(@Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string) {
    return envelope(await this.discovery.getCanonicalCompany(ctx, id));
  }

  @Post('leads/:leadId/image-contacts/review')
  @RequireScopes('acquisition:write')
  @AllowImageContactReview()
  @HttpCode(200)
  @ApiOperation({ summary: '人工核对本线索的公司渠道和图片联系方式，不调用外部验真服务',
    description: '成员须持 SaaS 核实本人负责后签发的单次操作授权。公布号码只可标无效，确认归属请使用 assign-contact。' })
  @ApiBody({ schema: {
    type: 'object', additionalProperties: false, required: ['targetId', 'kind', 'decision', 'expectedStatus', 'basis'],
    properties: {
      targetId: { type: 'string', format: 'uuid' },
      kind: { type: 'string', enum: [...REVIEW_KINDS] },
      decision: { type: 'string', enum: ['VALID', 'INVALID'] },
      expectedStatus: { type: 'string', enum: ['PENDING', 'VALID'] },
      basis: { type: 'string', enum: [...REVIEW_BASES] },
    },
  } })
  @ApiEnvelope({ type: 'object', required: ['status', 'changed'], properties: {
    status: { type: 'string', enum: ['VALID', 'INVALID'] }, changed: { type: 'boolean' },
  } })
  @ApiResponse({ status: 400, description: '复核依据或操作无效' })
  @ApiResponse({ status: 403, description: '缺少负责人授权或管理权限' })
  @ApiResponse({ status: 404, description: '线索或同公司可复核渠道不存在' })
  @ApiResponse({ status: 409, description: '渠道状态已变化，请刷新' })
  reviewImageContact(@Ctx() ctx: RequestContext, @Param('leadId', ParseUUIDPipe) leadId: string, @Body() body: unknown) {
    return this.discovery.reviewImageContact(ctx, leadId, body).then(result => envelope(result));
  }

  @Post('canonical-companies/:id/published-numbers/:numberId/assign-contact')
  @RequireScopes('acquisition:write', 'contact-discovery:read')
  @HttpCode(200)
  @ApiOperation({ summary: '将已核实的公布号码认领到本公司具名联系人' })
  @ApiBody({ schema: ASSIGN_NUMBER_BODY })
  @ApiEnvelope(ASSIGN_NUMBER_RESULT)
  @ApiResponse({ status: 400, description: '目标联系人资料不完整或选择冲突' })
  @ApiResponse({ status: 403, description: '缺少认领或联系人读取权限' })
  @ApiResponse({ status: 404, description: '本空间及公司下未找到记录' })
  @ApiResponse({ status: 409, description: '已归属其他联系人、多人共用、失效或来源受限' })
  async assignPublishedNumberContact(
    @Ctx() ctx: RequestContext, @Param('id', ParseUUIDPipe) id: string,
    @Param('numberId', ParseUUIDPipe) numberId: string, @Body() body: unknown,
  ) {
    return envelope(await this.discovery.assignPublishedNumberContact(ctx, id, numberId, parsePublishedNumberTarget(body)));
  }

  @Post('canonical-companies/:id/discover-contacts')
  @RequireScopes(
    'acquisition:write',
    'contact-discovery:read',
    'compliance:manage')
  @HttpCode(201)
  @ApiOperation({ summary: '按需发现联系人（Waterfall 第5步：仅高价值企业；Suppression 先行过滤）',
  })
  @ApiResponse({ status: 403, description: 'CONTACT_DISCOVERY_LAWFUL_BASIS_REQUIRED', schema: EXECUTION_ERROR_SCHEMA })
  @ApiResponse({ status: 422, description: 'BUYER_NOT_ELIGIBLE' })
  @ApiBody({
    type: DiscoverContactsDto,
    required: false,
    description:
      'Required for execution. An absent body is rejected with CONTACT_DISCOVERY_LAWFUL_BASIS_REQUIRED.',
  })
  @ApiEnvelope(
    {
      type: 'object',
      additionalProperties: true,
      description: '当前可见联系人与本次实际写入的差异',
      properties: {
        writeDelta: {
          type: 'object',
          additionalProperties: false,
          required: ['created', 'merged', 'modified', 'newChannels', 'existingOnly', 'visible'],
          properties: {
            created: { type: 'integer', minimum: 0, description: '本次新增的可见人员' },
            merged: { type: 'integer', minimum: 0, description: '按身份归并且资料发生变化的已有人员' },
            modified: { type: 'integer', minimum: 0, description: '其他发生变化的已有人员' },
            newChannels: { type: 'integer', minimum: 0, description: '已有人员新增加的渠道数，不能与人数相加' },
            existingOnly: { type: 'integer', minimum: 0, description: '重复观测到且业务资料不变的人员' },
            visible: { type: 'integer', minimum: 0, description: '当前可读人数，包含未在本轮观测到的存量' },
          },
        },
        contacts: {
          type: 'array',
          items: CANONICAL_CONTACT_SCHEMA,
        },
      },
    },
    { status: 201 },
  )
  async discoverContacts(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto?: DiscoverContactsDto,
  ) {
    if (dto?.lawfulBasis) {
      await this.prisma.withWorkspace(ctx.workspaceId, tx =>
        assertManualContactScope(tx, ctx.workspaceId, id, dto.leadId));
    }
    return envelope(
      await mapExecutionErrors(() =>
        this.discovery.discoverContacts(
          ctx,
          id,
          {
            lawfulBasis: dto?.lawfulBasis
              ? {
                  basis: dto.lawfulBasis,
                  ref: dto.lawfulBasisRef,
                  note: dto.lawfulBasisNote,
                }
              : undefined,
            leadId: dto?.leadId,
            attemptId: dto?.attemptId,
          },
        ),
      ),
    );
  }

  @Post('canonical-companies/:id/enrich-contacts')
  @RequireScopes(
    'acquisition:write',
    'contact-discovery:read',
    'compliance:manage')
  @HttpCode(201)
  @ApiOperation({
    summary: '公司级邮箱富集（付费 finder 瀑布：Hunter → Findymail → Prospeo，A 档追加 Apollo/PDL）',
    description:
      '对该公司缺 email 的具名联系人按瀑布补全邮箱：finder 命中先过验证（双正规则），' +
      '验证 INVALID 继续下一家；每公司 ≤10 次 finder 调用、每地址 ≤6 次验证、软截止 10 分钟；' +
      '本地尝试账保证同一输入 90 天不重复购买。' +
      'lawfulBasis 必填（把具名联系人 + 域名送给第三方处理器）。供应商未启用（data_provider DISABLED）' +
      '时逐家跳过并如实记账，不伪造命中。',
  })
  @ApiResponse({ status: 403, description: 'CONTACT_ENRICH_LAWFUL_BASIS_REQUIRED', schema: EXECUTION_ERROR_SCHEMA })
  @ApiResponse({
    status: 409,
    description: 'ENRICHMENT_HOLD, ENRICHMENT_INPUT_CONFLICT, ENRICHMENT_REDACTED or ENRICHMENT_CONTROL_MISMATCH',
    schema: EXECUTION_ERROR_SCHEMA,
  })
  @ApiResponse({ status: 400, description: 'VALIDATION_ERROR or ENRICHMENT_INVALID_PLAN' })
  @ApiResponse({ status: 422, description: 'BUYER_NOT_ELIGIBLE' })
  @ApiBody({
    type: EnrichContactsDto,
    required: true,
    description:
      'Body is required. An absent lawfulBasis is rejected with CONTACT_ENRICH_LAWFUL_BASIS_REQUIRED.',
  })
  @ApiEnvelope(
    { type: 'object', additionalProperties: true, description: '富集结果（tier/逐联系人状态/成本）' },
    { status: 201 },
  )
  async enrichContacts(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto: EnrichContactsDto,
  ) {
    if (dto?.lawfulBasis) {
      await this.prisma.withWorkspace(ctx.workspaceId, tx =>
        assertManualContactScope(tx, ctx.workspaceId, id, dto.leadId));
    }
    return envelope(
      await asContactEnrichmentHttpBoundary(() =>
        this.contactEnrichment.enrichContacts(
          ctx,
          id,
          {
            lawfulBasis: dto?.lawfulBasis
              ? {
                  basis: dto.lawfulBasis,
                  ref: dto.lawfulBasisRef,
                  note: dto.lawfulBasisNote,
                }
              : undefined,
            contactIds: dto?.contactIds,
            maxProviders: dto?.maxProviders,
            maxProbe: dto?.maxProbe,
            attemptId: dto?.attemptId,
          },
        ),
      ),
    );
  }

  @Post('contact-points/:pointId/verify')
  @RequireScopes(
    'acquisition:write',
    'contact-discovery:read',
    'compliance:manage')
  @HttpCode(200)
  @ApiOperation({
    summary: '邮箱验证（Waterfall 第7步）：状态回写 UNVERIFIED→VALID|RISKY|INVALID|BLOCKED',
    description:
      '邮箱验证门：职能邮箱默认自动验证；人名邮箱（个人数据）默认允许无单条 LIA 验证（仍先拦公司级禁联，显式设 EMAIL_VERIFY_ALLOW_PERSONAL_WITHOUT_BASIS=false|0|no|off 或传 allowPersonalWithoutBasis=false 且无 lawfulBasis 时返回 BLOCKED，不探测）。',
  })
  // body 可选：职能邮箱与默认策略下的人名邮箱均可 body-less 调用；显式关闭默认放行时人名邮箱需 lawfulBasis。
  @ApiBody({ type: VerifyContactPointDto, required: false })
  @ApiEnvelope({ type: 'object', additionalProperties: true, description: '验证结果（status + 探测细节留痕）',
  })
  async verify(
    @Ctx() ctx: RequestContext,
    @Param('pointId', ParseUUIDPipe) pointId: string,
    @Body() dto?: VerifyContactPointDto,
  ) {
    return envelope(
      await mapExecutionErrors(() =>
        this.discovery.verifyContactPoint(
          ctx,
          pointId,
          {
            lawfulBasis: dto?.lawfulBasis
              ? {
                  basis: dto.lawfulBasis,
                  ref: dto.lawfulBasisRef,
                  note: dto.lawfulBasisNote,
                }
              : undefined,
            allowPersonalWithoutBasis: dto?.allowPersonalWithoutBasis,
          },
          dto,
        ),
      ),
    );
  }

  @Post('canonical-companies/:id/guess-emails')
  @RequireScopes(
    'acquisition:write',
    'contact-discovery:read',
    'compliance:manage')
  @HttpCode(200)
  @ApiOperation({
    summary: '猜测缺邮箱决策人的邮箱（排列/格式学习 + SMTP RCPT 验证 → 落库）',
    description:
      '邮箱验证门：猜出的都是人名邮箱（个人数据），默认允许无单条 LIA 验证（显式设 EMAIL_VERIFY_ALLOW_PERSONAL_WITHOUT_BASIS=false|0|no|off 或传 allowPersonalWithoutBasis=false 且无 lawfulBasis 时一律 blocked，零探测）。' +
      'RISKY 未证实猜测落库但 allowedActions 不含 outreach（不可群发）；公司级禁联命中不探测、不落库。',
  })
  // body 可选：默认策略下允许无 body 探测人名邮箱；显式关闭默认放行且无 lawfulBasis 时全 blocked，诚实不探。
  @ApiBody({ type: GuessEmailsDto, required: false })
  @ApiEnvelope({ type: 'object', additionalProperties: true, description: '邮箱猜测结果（补全计数 + 逐决策人状态/落库态）',
  })
  async guessEmails(
    @Ctx() ctx: RequestContext,
    @Param('id', ParseUUIDPipe) id: string,
    @Body() dto?: GuessEmailsDto,
  ) {
    return envelope(
      await mapExecutionErrors(() =>
        this.discovery.guessEmailsForCompany(
          ctx,
          id,
          {
            lawfulBasis: dto?.lawfulBasis
              ? {
                  basis: dto.lawfulBasis,
                  ref: dto.lawfulBasisRef,
                  note: dto.lawfulBasisNote,
                }
              : undefined,
            allowPersonalWithoutBasis: dto?.allowPersonalWithoutBasis,
            maxContacts: dto?.maxContacts,
            maxProbe: dto?.maxProbe,
          },
          dto,
        ),
      ),
    );
  }

  @Get('data-providers')
  @RequireScopes('ops:read')
  @ApiOperation({ summary: 'Provider 注册表（平台级：状态/成本；DISABLED = Kill Switch）',
  })
  @ApiListEnvelope({ type: 'object', additionalProperties: true, description: 'DataProvider（源/状态/成本）',
  })
  async listProviders(@Ctx() ctx: RequestContext) {
    return envelope(await this.discovery.listProviders(ctx));
  }
}
