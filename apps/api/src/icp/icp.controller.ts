import { optionalVerticalPack, verticalPackRegistry, verticalPackSnapshotSchema } from '../discovery/vertical-pack-snapshot';
import { applyDecorators, Header } from '@nestjs/common';
import { CurrentConfirmationDto, ConfirmScopeDto, ConfirmationPreviewDto, ConfirmationReceiptDto } from './dto/qualification.dto';
import {
  Body,
  Controller,
  ForbiddenException,
  Headers,
  Delete,
  Get,
  HttpCode,
  Optional,
  Param,
  ParseUUIDPipe,
  ParseIntPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { getSchemaPath, ApiBearerAuth, ApiBody, ApiConflictResponse, ApiHeader, ApiOperation, ApiProperty, ApiPropertyOptional, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, IsObject, IsArray, IsBoolean, IsIn, IsInt, IsOptional, IsString, IsUUID, Length, Matches, Max, Min, ValidateBy, ValidateIf } from 'class-validator';
import { AuthGuard } from '../auth/auth.guard';
import { Ctx } from '../auth/ctx.decorator';
import { OUTREACH_OUTCOME_SCOPE } from '../auth/outreach-outcome-identity';
import { RequireScopes } from '../auth/require-scopes.decorator';
import { RequestContext } from '../auth/request-context';
import { ScopesGuard } from '../auth/scopes.guard';
import { Enveloped, envelope } from '../common/envelope';
import { ApiEnvelope, ApiListEnvelope } from '../common/api-envelope.decorator';
import { productRequirementsSchema, requestedProductRequirements, type ProductRequirement } from './product-requirements';
import { IcpService } from './icp.service';
import { IcpFeedbackService } from './icp-feedback.service';
import { FeedbackLearningService } from './feedback-learning.service';
import { OutreachOutcomeReceiptService } from './outreach-outcome-receipt.service';
import {
  OUTREACH_OUTCOME_V2_REQUEST_SCHEMA,
  OUTREACH_OUTCOME_V2_RESPONSE_SCHEMA,
} from './dto/outreach-outcome-v2.dto';
import {
  FEEDBACK_SUMMARY_SCHEMA,
  RECORD_FEEDBACK_RESPONSE_SCHEMA,
  RecordIcpFeedbackDto,
} from './dto/feedback-learning.dto';
import { IcpRejudgeService } from './icp-rejudge.service';
import { RejudgeIcpLeadsDto, RejudgeIcpLeadsResponseDto } from './icp-rejudge.dto';
import { IcpDto } from './dto/icp.dto';
import {
  BacktestDto,
  CreateRuleDto,
  QueryPlanDto,
  RuleDto,
  RunBacktestDto,
  UpdateIcpDto,
  UpdateRuleDto,
} from './dto/qualification.dto';
import {
  ApiModelUpstreamUnusable,
  asModelUpstreamHttpBoundary,
} from '../model-gateway/model-upstream-http-boundary';

const ICP_CONFLICT_RESPONSE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      additionalProperties: false,
      required: ['code', 'message'],
      properties: {
        code: { type: 'string' },
        message: { type: 'string' },
      },
    },
  },
};

/** P1 attempt 维度：同一次点击的重试/重新生成带同一幂等键；缺省时请求哈希与旧版一致。 */
class AttemptDto {
  @ApiPropertyOptional({ type: 'string', format: 'uuid', description: '「重新生成」的幂等键（BFF 或客户端生成）。' })
  @IsOptional()
  @IsUUID()
  attemptId?: string;
}

class GenerateWithAttemptDto extends AttemptDto {
  @ApiProperty(optionalVerticalPack)
  @ValidateIf((_, value) => value !== undefined)
  @IsObject()
  verticalPackSnapshot?: Record<string, unknown>;
}

/** ICP 生成专用：用户显式确认的目标市场与多 ICP 专项聚焦参数。 */
class GenerateIcpDto extends AttemptDto {
  @ApiPropertyOptional({
    type: [String],
    description:
      '本次生成中由用户明确确认的目标市场（ISO 3166-1 alpha-2）。AI 预填与历史档案不算确认；缺省时按未确认处理。',
  })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @Matches(/^[A-Z]{2}$/, { each: true, message: 'confirmedTargetMarkets 必须是 ISO 3166-1 alpha-2 大写' })
  confirmedTargetMarkets?: string[];

  @ApiPropertyOptional({ maxLength: 120, description: '可选自定义 ICP 名称（1 公司多 ICP 场景）' })
  @IsOptional()
  @IsString()
  @Length(1, 120)
  name?: string;

  @ApiPropertyOptional({ type: [String], maxItems: 10, description: '可选：本 ICP 绑定的卖方产品线子集' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @Length(1, 120, { each: true })
  productLines?: string[];

  @ApiPropertyOptional({ ...productRequirementsSchema, description: '本次用户指定的逐产品买家需求。非空时 productLines 必须为已确认产品的 UUID 列表。' })
  @ValidateIf((_, value) => value !== undefined)
  @ValidateBy({
    name: 'productRequirements',
    validator: {
      validate(value, args) {
        try {
          requestedProductRequirements(value, (args?.object as GenerateIcpDto)?.productLines);
          return true;
        } catch {
          return false;
        }
      },
      defaultMessage: () => '请按已选产品 UUID 填写品类、可接受的替代项、必备条件和待核实条件，不可重复或冲突',
    },
  })
  productRequirements?: ProductRequirement[];

  @ApiPropertyOptional({ type: [String], description: '可选：本 ICP 聚焦的下游买家角色（如 distributor / epc_integrator）' })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @Length(1, 60, { each: true })
  buyerRoles?: string[];

  @ApiPropertyOptional({ type: Boolean, description: '仅将具备所选任一买家角色证据的企业列入正式名单，默认仅作偏好。' })
  @IsOptional()
  @IsBoolean()
  strictBuyerRoles?: boolean;

  @ApiPropertyOptional({
    enum: ['distribution', 'factory_direct', 'equipment_integration'],
    description: '可选：预选采购场景',
  })
  @IsOptional()
  @IsIn(['distribution', 'factory_direct', 'equipment_integration'])
  procurementScenario?: 'distribution' | 'factory_direct' | 'equipment_integration';

  @ApiPropertyOptional({ type: [String], maxItems: 20, description: '可选：卖方补充的同行/竞品排除说明' })
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(20)
  @IsString({ each: true })
  @Length(1, 200, { each: true })
  peerExclusionNotes?: string[];
}

const ICP_ACTIVATE_REPLACE_SCOPES = ['all', 'same_product', 'none'] as const;
type IcpActivateReplaceScope = (typeof ICP_ACTIVATE_REPLACE_SCOPES)[number];

class ActivateIcpDto {
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER, description: '激活时用户看到的画像版本' })
  @ValidateIf((_, value) => value !== undefined)
  @IsInt()
  @Min(1)
  @Max(Number.MAX_SAFE_INTEGER)
  expectedVersion?: number;

  @ApiPropertyOptional({
    default: false,
    description:
      '为 true 时保留同公司其他已激活 ICP（支持 1 公司多 ICP 并行）；未传或 false（且未传 replaceScope）时保持旧单活整体替换语义。',
  })
  @IsOptional()
  @IsBoolean()
  keepExistingActive?: boolean;

  @ApiPropertyOptional({
    enum: ICP_ACTIVATE_REPLACE_SCOPES,
    description:
      '显式指定激活时的旧画像替换范围：all=替换同公司全部已激活 ICP；same_product=仅替换同产品范围旧 ICP、不同产品并行保留（E-259）；none=全部保留。未传时沿用 keepExistingActive 语义。',
  })
  @IsOptional()
  @IsIn(ICP_ACTIVATE_REPLACE_SCOPES)
  replaceScope?: IcpActivateReplaceScope;
}

const confirmationHeaders = { 'Cache-Control': { required: true, schema: { type: 'string', enum: ['no-store'] } } };
function confirmationErrors(preview = false) {
  return applyDecorators(...[400, 401, 403, 404, 409, 503].map(status => ApiResponse({
    status, headers: confirmationHeaders, description: '请求无效、权限不足、计划冲突或暂不可用',
    schema: { type: 'object', required: ['error'], properties: {
      error: { type: 'object', required: ['code', 'message'], properties: {
        code: { type: 'string' }, message: { type: 'string' },
        ...(preview && (status === 409 || status === 503) ? { details: { type: 'object', properties: {
          planId: { type: 'string', format: 'uuid' }, status: { type: 'string' }, planVersion: { type: 'integer' },
          canConfirm: { type: 'boolean' }, canExecute: { type: 'boolean' },
          currentConfirmation: { $ref: getSchemaPath(CurrentConfirmationDto) },
        } } } : {}),
      } },
    } },
  })));
}

@ApiTags('ICP')
@ApiBearerAuth()
@Controller()
@UseGuards(AuthGuard, ScopesGuard)
@RequireScopes('acquisition:read')
export class IcpController {
  constructor(
    private readonly icps: IcpService,
    private readonly feedback: IcpFeedbackService,
    private readonly outcomeReceipts: OutreachOutcomeReceiptService,
    @Optional() private readonly feedbackLearning?: FeedbackLearningService,
    @Optional() private readonly rejudge?: IcpRejudgeService,
  ) {}

  @Post('companies/:companyId/icps')
  @RequireScopes('acquisition:write')
  @HttpCode(201)
  @ApiOperation({
    summary: '基于企业已确认事实，AI 生成理想客户画像(ICP) + 买家委员会（状态 HYPOTHESIS）',
    description:
      '模型网关结算了调用却没有可用答案（内容被过滤、输出截断、非 JSON、流被截断等）时返回 502 MODEL_UPSTREAM_UNUSABLE，details.reasonCode 为网关原因码。',
  })
  @ApiBody({ type: GenerateIcpDto, required: false })
  @ApiModelUpstreamUnusable()
  @ApiEnvelope(IcpDto, { status: 201 })
  async generate(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Body() dto?: GenerateIcpDto,
  ): Promise<Enveloped<IcpDto>> {
    const hasOverrides = Boolean(
      dto &&
        (dto.name !== undefined ||
          dto.productLines !== undefined ||
          dto.productRequirements !== undefined ||
          dto.buyerRoles !== undefined ||
          dto.strictBuyerRoles !== undefined ||
          dto.procurementScenario !== undefined ||
          dto.peerExclusionNotes !== undefined),
    );
    return envelope(
      IcpDto.from(
        await asModelUpstreamHttpBoundary(() =>
            hasOverrides
              ? this.icps.generateFromCompany(
                  ctx,
                  companyId,
                  dto?.attemptId,
                  dto?.confirmedTargetMarkets,
                  {
                    name: dto?.name,
                    productLines: dto?.productLines,
                    ...(dto?.productRequirements !== undefined ? { productRequirements: dto.productRequirements } : {}),
                    buyerRoles: dto?.buyerRoles,
                    strictBuyerRoles: dto?.strictBuyerRoles,
                    procurementScenario: dto?.procurementScenario,
                    peerExclusionNotes: dto?.peerExclusionNotes,
                  },
                )
              : this.icps.generateFromCompany(
                  ctx,
                  companyId,
                  dto?.attemptId,
                  dto?.confirmedTargetMarkets,
                ),
        ),
      ),
    );
  }

  @Get('icps')
  @ApiOperation({ summary: '列出 ICP（可用 ?companyId= 过滤）' })
  @ApiQuery({ name: 'companyId', required: false })
  @ApiListEnvelope(IcpDto)
  async list(
    @Ctx() ctx: RequestContext,
    @Query('companyId') companyId?: string,
  ): Promise<Enveloped<IcpDto[]>> {
    const rows = await this.icps.list(ctx, companyId);
    return envelope(rows.map(IcpDto.from));
  }

  @Get('icps/:icpId')
  @ApiOperation({ summary: '获取 ICP 详情（含 Persona + 买家委员会）' })
  @ApiEnvelope(IcpDto)
  async get(
    @Ctx() ctx: RequestContext,
    @Param('icpId', ParseUUIDPipe) icpId: string,
  ): Promise<Enveloped<IcpDto>> {
    return envelope(IcpDto.from(await this.icps.get(ctx, icpId)));
  }

  @Post('icps/:icpId/activate')
  @RequireScopes('acquisition:review')
  @HttpCode(200)
  @ApiOperation({
    summary:
      '激活 ICP（→ ACTIVE；空参或 keepExistingActive=false 保持整体替换，传 replaceScope=same_product 仅替换同产品并允许不同产品并行，keepExistingActive=true/replaceScope=none 保留全部），发 ICPActivated 事件',
  })
  @ApiBody({ type: ActivateIcpDto, required: false })
  @ApiConflictResponse({ description: '画像版本、状态或激活条件已变化' })
  @ApiEnvelope(IcpDto)
  async activate(
    @Ctx() ctx: RequestContext,
    @Param('icpId', ParseUUIDPipe) icpId: string,
    @Body() dto?: ActivateIcpDto,
  ): Promise<Enveloped<IcpDto>> {
    const opts =
      dto?.expectedVersion !== undefined || dto?.keepExistingActive !== undefined || dto?.replaceScope !== undefined
        ? {
            ...(dto.expectedVersion !== undefined ? { expectedVersion: dto.expectedVersion } : {}),
            ...(dto.keepExistingActive !== undefined ? { keepExistingActive: dto.keepExistingActive } : {}),
            ...(dto.replaceScope !== undefined ? { replaceScope: dto.replaceScope } : {}),
          }
        : undefined;
    return envelope(IcpDto.from(await this.icps.activate(ctx, icpId, opts)));
  }

  @Patch('icps/:icpId')
  @RequireScopes('acquisition:write')
  @ApiOperation({ summary: '人工修订 ICP（AI 产出是假设，可编辑；乐观锁）' })
  @ApiEnvelope(IcpDto)
  async update(
    @Ctx() ctx: RequestContext,
    @Param('icpId', ParseUUIDPipe) icpId: string,
    @Body() dto: UpdateIcpDto,
  ): Promise<Enveloped<IcpDto>> {
    const { expectedVersion, ...patch } = dto;
    return envelope(IcpDto.from(await this.icps.update(ctx, icpId, patch, expectedVersion)));
  }

  // ── 验证规则（LED-003）──────────────────────────────────────────────────

  @Post('icps/:icpId/rules')
  @RequireScopes('acquisition:write')
  @HttpCode(201)
  @ApiOperation({ summary: '新增验证规则（must_have / nice_to_have / exclusion，机器可评估）' })
  @ApiEnvelope(RuleDto, { status: 201 })
  async addRule(
    @Ctx() ctx: RequestContext,
    @Param('icpId', ParseUUIDPipe) icpId: string,
    @Body() dto: CreateRuleDto,
  ): Promise<Enveloped<RuleDto>> {
    return envelope(RuleDto.from(await this.icps.addRule(ctx, icpId, dto)));
  }

  @Patch('icp-rules/:ruleId')
  @RequireScopes('acquisition:write')
  @ApiOperation({ summary: '修改验证规则' })
  @ApiEnvelope(RuleDto)
  async updateRule(
    @Ctx() ctx: RequestContext,
    @Param('ruleId', ParseUUIDPipe) ruleId: string,
    @Body() dto: UpdateRuleDto,
  ): Promise<Enveloped<RuleDto>> {
    return envelope(RuleDto.from(await this.icps.updateRule(ctx, ruleId, dto)));
  }

  @Delete('icp-rules/:ruleId')
  @RequireScopes('acquisition:write')
  @ApiOperation({ summary: '删除验证规则' })
  @ApiEnvelope({ type: 'object', required: ['deleted'], properties: { deleted: { type: 'boolean' } } })
  async deleteRule(
    @Ctx() ctx: RequestContext,
    @Param('ruleId', ParseUUIDPipe) ruleId: string,
  ): Promise<Enveloped<{ deleted: boolean }>> {
    return envelope(await this.icps.deleteRule(ctx, ruleId));
  }

  // ── 样例回测（LED-004）──────────────────────────────────────────────────

  @Post('icps/:icpId/backtests')
  @RequireScopes('acquisition:write')
  @HttpCode(201)
  @ApiOperation({
    summary: '用已知客户/非客户样例回测 ICP 规则（确定性评估）；HYPOTHESIS → VALIDATING',
  })
  @ApiEnvelope(BacktestDto, { status: 201 })
  async runBacktest(
    @Ctx() ctx: RequestContext,
    @Param('icpId', ParseUUIDPipe) icpId: string,
    @Body() dto: RunBacktestDto,
  ): Promise<Enveloped<BacktestDto>> {
    return envelope(BacktestDto.from(await this.icps.runBacktest(ctx, icpId, dto.samples)));
  }

  @Get('icps/:icpId/backtests')
  @ApiOperation({ summary: '回测历史' })
  @ApiListEnvelope(BacktestDto)
  async listBacktests(
    @Ctx() ctx: RequestContext,
    @Param('icpId', ParseUUIDPipe) icpId: string,
  ): Promise<Enveloped<BacktestDto[]>> {
    return envelope((await this.icps.listBacktests(ctx, icpId)).map(BacktestDto.from));
  }

  // ── 查询计划（LED-005）──────────────────────────────────────────────────

  @Get('vertical-packs')
  @Header('Cache-Control', 'private, no-store')
  @RequireScopes('acquisition:read')
  @ApiOperation({ summary: '查询当前可选的行业包及其版本摘要' })
  @ApiHeader({ name: 'x-workspace-id', required: false })
  @ApiQuery({ name: 'workspaceId', type: String, required: false, format: 'uuid' })
  @ApiResponse({ status: 403, description: '无权访问该工作空间或行业包目录' })
  @ApiEnvelope({
    type: 'object', required: ['items'], properties: {
      items: { type: 'array', items: {
        ...verticalPackSnapshotSchema,
        required: [...verticalPackSnapshotSchema.required, 'title', 'archetypeMode'],
        properties: {
          ...verticalPackSnapshotSchema.properties,
          title: { type: 'string' },
          archetypeMode: { type: 'string', enum: ['engineering_spec', 'cultural_provenance'] },
        },
      } },
    },
  })
  listVerticalPacks(
    @Ctx() ctx: RequestContext,
    @Query('workspaceId') workspaceId?: string,
    @Headers('x-workspace-id') workspaceHeader?: string,
  ) {
    if (!ctx.workspaceId || [workspaceId, workspaceHeader].some(id => id !== undefined && id !== ctx.workspaceId)) {
      throw new ForbiddenException({ error: { code: 'FORBIDDEN', message: '工作空间不匹配' } });
    }
    return envelope({ items: verticalPackRegistry.list() });
  }

  @Post('icps/:icpId/query-plans')
  @RequireScopes('acquisition:write')
  @HttpCode(201)
  @ApiOperation({
    summary: '从 ICP 生成多源查询计划（AI，DRAFT 状态；未激活 ICP 可生成假设预览计划，确认与执行仍需 ACTIVE + 已核准事实）',
    description:
      '只为当前已启用的数据源出查询，每条查询的 filters.source_hint 写明它执行的源；estimatedVolume 只计会执行的查询。没有可用的已启用数据源时返回 409 NO_ENABLED_DISCOVERY_SOURCE（不调用模型）；模型给出的查询全落在不可用的数据源上时返回 409 NO_RUNNABLE_QUERIES，不保存计划。模型网关结算了调用却没有可用答案（内容被过滤、输出截断、非 JSON、流被截断等）时返回 502 MODEL_UPSTREAM_UNUSABLE，details.reasonCode 为网关原因码，不保存计划。',
  })
  @ApiConflictResponse({
    description: 'INVALID_STATE, NO_ENABLED_DISCOVERY_SOURCE, DISCOVERY_KEYWORDS_LANGUAGE_MISMATCH 或 NO_RUNNABLE_QUERIES',
    schema: ICP_CONFLICT_RESPONSE_SCHEMA,
  })
  @ApiBody({ type: GenerateWithAttemptDto, required: false })
  @ApiModelUpstreamUnusable()
  @ApiEnvelope(QueryPlanDto, { status: 201 })
  async generateQueryPlan(
    @Ctx() ctx: RequestContext,
    @Param('icpId', ParseUUIDPipe) icpId: string,
    @Body() dto?: GenerateWithAttemptDto,
  ): Promise<Enveloped<QueryPlanDto>> {
    return envelope(
      QueryPlanDto.from(
        await asModelUpstreamHttpBoundary(() =>
          this.icps.generateQueryPlanForRequest(ctx, icpId, dto?.attemptId, dto?.verticalPackSnapshot),
        ),
      ),
    );
  }

  @Post('icps/:icpId/rejudge')
  @RequireScopes('acquisition:write')
  @HttpCode(202)
  @ApiOperation({
    summary: '触发审计合规的存量 Lead 重判（经 Outbox 和 rejudgeWorkflow，保护人工决策）',
    description:
      '要求 JUDGE_CONTRACT_MODE=enforce 且 ICP 处于 ACTIVE 状态。同一工作空间和 ICP 下，同一 attemptId 和相同规范化参数返回原受理回执，参数变化返回 409 IDEMPOTENCY_CONFLICT。新请求没有候选时返回 409 NO_REJUDGE_CANDIDATES。有候选时在同一事务内登记受理回执并投递 LeadRejudgeRequested。',
  })
  @ApiConflictResponse({
    description: 'INVALID_STATE、IDEMPOTENCY_CONFLICT 或 NO_REJUDGE_CANDIDATES',
    schema: ICP_CONFLICT_RESPONSE_SCHEMA,
  })
  @ApiBody({ type: RejudgeIcpLeadsDto })
  @ApiEnvelope(RejudgeIcpLeadsResponseDto, { status: 202 })
  async rejudgeLeads(
    @Ctx() ctx: RequestContext,
    @Param('icpId', ParseUUIDPipe) icpId: string,
    @Body() dto: RejudgeIcpLeadsDto,
  ): Promise<Enveloped<RejudgeIcpLeadsResponseDto>> {
    return envelope(await this.rejudge!.requestRejudge(ctx, icpId, dto));
  }

  @Get('icps/:icpId/feedback')
  @RequireScopes('acquisition:read')
  @ApiOperation({ summary: 'M2 反馈闭环：接受/拒绝聚合（来源/渠道/行业/国家）与 ICP 建议卡（只建议，人工采纳才改 ICP）' })
  @ApiEnvelope({ type: 'object', additionalProperties: true })
  async feedbackReport(@Ctx() ctx: RequestContext, @Param('icpId', ParseUUIDPipe) icpId: string) {
    return envelope(await this.feedback.suggestions(ctx, icpId));
  }

  @Post('icps/:icpId/feedback/recompute')
  @RequireScopes('acquisition:write')
  @ApiOperation({ summary: '重算该 ICP 的反馈聚合（幂等；通常由判断动作自动触发）' })
  @ApiEnvelope({ type: 'object', additionalProperties: true })
  async recomputeFeedback(@Ctx() ctx: RequestContext, @Param('icpId', ParseUUIDPipe) icpId: string) {
    return envelope(await this.feedback.recompute(ctx, icpId));
  }

  @Post('icps/:icpId/feedback/record')
  @RequireScopes('acquisition:write')
  @HttpCode(200)
  @ApiOperation({
    summary: '记录线索审核驳回并更新 ICP 排除规则与反例',
    description:
      '接收人工驳回（同行/行业不符/失效站点等），自动将确认的排除域名、关键词与最多 5 条脱敏反例写入 ICP 的 peer_exclusions 与 fit_counter_examples，供后续发现与 fit-v3 自动避坑。',
  })
  @ApiBody({ type: RecordIcpFeedbackDto })
  @ApiEnvelope(RECORD_FEEDBACK_RESPONSE_SCHEMA)
  async recordFeedbackLearning(
    @Ctx() ctx: RequestContext,
    @Param('icpId', ParseUUIDPipe) icpId: string,
    @Body() dto: RecordIcpFeedbackDto,
  ) {
    return envelope(await this.feedbackLearning!.recordFeedback(ctx, icpId, dto));
  }

  @Get('icps/:icpId/feedback/summary')
  @RequireScopes('acquisition:read')
  @ApiOperation({
    summary: '只读查看该 ICP 已沉淀的排除规则、反例与真实反馈统计摘要',
    description:
      '返回指定 ICP 当前累积的同行排除域名、排除关键词、最多 5 条高信息量反例、正向转化样例以及按结果与驳回原因分组的统计摘要，不触发模型调用或数据变更。',
  })
  @ApiEnvelope(FEEDBACK_SUMMARY_SCHEMA)
  async feedbackLearningSummary(
    @Ctx() ctx: RequestContext,
    @Param('icpId', ParseUUIDPipe) icpId: string,
  ) {
    return envelope(await this.feedbackLearning!.getSummary(ctx, icpId));
  }

  @Post('icps/outcomes/outreach/v2')
  @RequireScopes(OUTREACH_OUTCOME_SCOPE)
  @HttpCode(200)
  @ApiOperation({
    operationId: 'recordOutreachOutcomeV2',
    summary: '持久签收外联业务事实',
  })
  @ApiBody({ schema: OUTREACH_OUTCOME_V2_REQUEST_SCHEMA })
  @ApiEnvelope(OUTREACH_OUTCOME_V2_RESPONSE_SCHEMA)
  @ApiResponse({ status: 400, description: '事实类型、日期、证据或其他字段不符合合同' })
  @ApiResponse({ status: 401, description: '服务令牌缺失或无效' })
  @ApiResponse({ status: 403, description: '服务 scope 或工作空间不匹配' })
  @ApiResponse({ status: 404, description: '当前工作空间没有指定业务引用' })
  @ApiResponse({ status: 409, description: '事件异文、关联冲突或等待前件' })
  @ApiResponse({ status: 410, description: '事件或关联主体已擦除，或空间已进入清理' })
  @ApiResponse({ status: 429, description: '请求频率超限，可用同一事件重试' })
  @ApiResponse({ status: 503, description: '暂时无法收件' })
  async recordOutreachOutcomeV2(@Ctx() ctx: RequestContext, @Body() body: unknown) {
    return envelope(await this.outcomeReceipts.record(ctx, body));
  }

  @Get('icps/:icpId/query-plans')
  @ApiOperation({ summary: '查询计划列表' })
  @ApiListEnvelope(QueryPlanDto)
  async listQueryPlans(
    @Ctx() ctx: RequestContext,
    @Param('icpId', ParseUUIDPipe) icpId: string,
  ): Promise<Enveloped<QueryPlanDto[]>> {
    return envelope((await this.icps.listQueryPlans(ctx, icpId)).map(QueryPlanDto.from));
  }

  @Get('query-plans/:planId/confirmation-preview')
  @Header('Cache-Control', 'no-store')
  @confirmationErrors(true)
  @ApiEnvelope(ConfirmationPreviewDto, { headers: confirmationHeaders })
  async previewConfirmation(@Ctx() ctx: RequestContext, @Param('planId', ParseUUIDPipe) planId: string) {
    return envelope(await this.icps.previewConfirmation(ctx, planId));
  }

  @Post('query-plans/:planId/confirmations')
  @HttpCode(200)
  @RequireScopes('acquisition:read', 'acquisition:review')
  @Header('Cache-Control', 'no-store')
  @confirmationErrors()
  @ApiEnvelope(ConfirmationReceiptDto, { headers: confirmationHeaders })
  async recordConfirmation(
    @Ctx() ctx: RequestContext, @Param('planId', ParseUUIDPipe) planId: string, @Body() input: ConfirmScopeDto,
  ) {
    return envelope(await this.icps.recordConfirmation(ctx, planId, input));
  }

  @Get('query-plans/:planId/confirmation-attempts/:attemptId')
  @Header('Cache-Control', 'no-store')
  @confirmationErrors()
  @ApiEnvelope(ConfirmationReceiptDto, { headers: confirmationHeaders })
  async readConfirmation(
    @Ctx() ctx: RequestContext, @Param('planId', ParseUUIDPipe) planId: string,
    @Param('attemptId', ParseUUIDPipe) attemptId: string,
  ) {
    return envelope(await this.icps.readConfirmation(ctx, planId, attemptId));
  }

  @Post('query-plans/:planId/confirm')
  @RequireScopes('acquisition:review')
  @HttpCode(200)
  @ApiOperation({ summary: '人工确认查询计划（DRAFT → READY，Discover 可执行）' })
  @ApiQuery({ name: 'expectedVersion', type: Number, required: false, description: '确认时用户看到的计划版本' })
  @ApiConflictResponse({ description: '计划版本、状态或已确认的产品发生变化' })
  @ApiEnvelope(QueryPlanDto)
  async confirmQueryPlan(
    @Ctx() ctx: RequestContext,
    @Param('planId', ParseUUIDPipe) planId: string,
    @Query('expectedVersion', new ParseIntPipe({ optional: true })) expectedVersion?: number,
  ): Promise<Enveloped<QueryPlanDto>> {
    return envelope(QueryPlanDto.from(await this.icps.confirmQueryPlan(ctx, planId, expectedVersion)));
  }
}
