import { asExecutionHttpBoundary as mapExecutionErrors } from '../execution-limits/execution-http-boundary';
import {
  Body,
  Controller,
  ConflictException,
  Delete,
  DefaultValuePipe,
  Get,
  Headers,
  HttpCode,
  Param,
  ParseBoolPipe,
  ParseUUIDPipe,
  Patch,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiHeader, ApiOperation, ApiProperty, ApiQuery, ApiTags } from '@nestjs/swagger';
import { ArrayMaxSize, ArrayNotEmpty, ArrayUnique, IsArray, IsUUID } from 'class-validator';
import { AuthGuard } from '../auth/auth.guard';
import { Ctx } from '../auth/ctx.decorator';
import { RequireScopes } from '../auth/require-scopes.decorator';
import { RequestContext } from '../auth/request-context';
import { ScopesGuard } from '../auth/scopes.guard';
import { Enveloped, envelope, PageEnveloped, pageEnvelope } from '../common/envelope';
import { ApiEnvelope, ApiListEnvelope, ApiPageEnvelope } from '../common/api-envelope.decorator';
import { CompanyService } from './company.service';
import { WebsiteCandidatesService } from './website-candidates';
import { UnderstandingPreviewService } from './understanding-preview.service';
import { OnboardingFactsService } from './onboarding-facts.service';
import { CompanyUnderstandingRecomputeService } from './company-understanding-recompute.service';
import { ContentEvidenceService } from './content-evidence.service';
import { CreateCompanyDto } from './dto/create-company.dto';
import { UpdateCompanyDto } from './dto/update-company.dto';
import { RetryUnderstandingDto } from './dto/retry-understanding.dto';
import { OnboardingFactsDto } from './dto/onboarding-facts.dto';
import {
  RecomputeUnderstandingDto,
  RecomputeUnderstandingResponseDto,
} from './dto/recompute-understanding.dto';
import {
  ContentEvidenceRequestDto,
  ContentEvidenceResponseDto,
} from './dto/content-evidence.dto';
import { CompanyDto, OfferingDto } from './dto/company.dto';

class DocumentManifestRequest {
  @ApiProperty({ type: 'array', minItems: 1, maxItems: 3, uniqueItems: true, items: { type: 'string', format: 'uuid' } })
  @IsArray() @ArrayNotEmpty() @ArrayMaxSize(3) @ArrayUnique() @IsUUID('all', { each: true })
  documentIds!: string[];
}

@ApiTags('Companies')
@ApiBearerAuth()
@Controller('companies')
@UseGuards(AuthGuard, ScopesGuard)
@RequireScopes('acquisition:read')
export class CompanyController {
  constructor(
    private readonly companies: CompanyService,
    private readonly websiteCandidates: WebsiteCandidatesService,
    private readonly understandingPreview: UnderstandingPreviewService,
    private readonly onboardingFacts: OnboardingFactsService,
    private readonly understandingRecompute: CompanyUnderstandingRecomputeService,
    private readonly contentEvidence: ContentEvidenceService,
  ) {}

  @Post()
  @RequireScopes('profile:write:formal')
  @HttpCode(202)
  @ApiOperation({
    summary: '提交官网，创建企业画像并触发理解（异步）',
    description: '支持 Idempotency-Key 头：同 key 重放返回首次结果，不重复创建（PRD 11.16）。',
  })
  // name 必须与 @Headers('idempotency-key') 推断名精确一致（含大小写）才会合并成单个 required:false 参数
  @ApiHeader({ name: 'idempotency-key', required: false, description: '幂等键（客户端生成，如 uuid）' })
  @ApiEnvelope(CompanyDto, { status: 202 })
  async create(
    @Ctx() ctx: RequestContext,
    @Body() dto: CreateCompanyDto,
    @Headers('idempotency-key') idempotencyKey?: string,
  ): Promise<Enveloped<CompanyDto>> {
    const { company, understanding } = await mapExecutionErrors(() =>
      this.companies.create(
        ctx,
        dto,
        idempotencyKey?.trim() || undefined,
      ),
    );
    return envelope(CompanyDto.from({ ...company, understanding }));
  }

  @Get()
  @ApiOperation({ summary: '列出当前 workspace 的企业画像（游标分页）' })
  @ApiQuery({ name: 'limit', required: false, schema: { type: 'integer', default: 20, maximum: 100 } })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiPageEnvelope(CompanyDto)
  async list(
    @Ctx() ctx: RequestContext,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
  ): Promise<PageEnveloped<CompanyDto>> {
    const n = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const r = await this.companies.list(ctx, n, cursor);
    return pageEnvelope(r.data.map(CompanyDto.from), r);
  }

  @Post(':companyId/understanding/retry')
  @RequireScopes('profile:write:formal')
  @HttpCode(202)
  @ApiOperation({
    summary: '启动或重试企业官网理解（支持更换官网及仅重试失败/超时的后台深度分析）',
    description:
      '默认对 DRAFT 档案重新入队；ENRICHING 超过看门狗时限且核实工作流已结束或历史不存在时也可重试或换站；REVIEW 换站会取消上一轮在途深度分析；' +
      '两段式开关开启时，传入 stage=deep 可在 REVIEW/ACTIVE 档案上仅重试失败或超时的后台深度分析（不改动档案状态），开关关闭时返回 409 UNDERSTANDING_DEEP_RETRY_NOT_ENABLED。',
  })
  @ApiEnvelope(CompanyDto, { status: 202 })
  async retryUnderstanding(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Body() dto: RetryUnderstandingDto,
  ): Promise<Enveloped<CompanyDto>> {
    const { company } = await mapExecutionErrors(() =>
      this.companies.retryUnderstanding(ctx, companyId, dto.attemptId, {
        stage: dto.stage,
        website: dto.website,
      }),
    );
    return envelope(CompanyDto.from(company));
  }

  @Post(':companyId/understanding/recompute')
  @RequireScopes('acquisition:write')
  @HttpCode(200)
  @ApiOperation({
    summary: '重算企业理解草稿（扫描 ready 资料库与当前档案事实，不降级 ACTIVE 状态）',
  })
  @ApiBody({ type: RecomputeUnderstandingDto, required: false })
  @ApiEnvelope(RecomputeUnderstandingResponseDto)
  async recomputeUnderstanding(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Body() dto?: RecomputeUnderstandingDto,
  ): Promise<Enveloped<RecomputeUnderstandingResponseDto>> {
    return envelope(
      await this.understandingRecompute.recompute(ctx, companyId, dto ?? {}),
    );
  }

  @Post(':companyId/content-evidence/document-manifests')
  @HttpCode(200)
  @ApiOperation({
    summary: '取得所选邮件参考资料的权威版本与元数据',
    description: '仅按所选文档 ID 返回当前卖家的 PDF 元数据、原件摘要和完整解析版本。任一文档不可用时整组拒绝。',
  })
  @ApiEnvelope({ type: 'array', minItems: 1, maxItems: 3, items: {
    type: 'object', additionalProperties: false,
    required: ['schemaVersion', 'documentId', 'contentHash', 'parseRevision', 'filename', 'mimeType', 'sizeBytes', 'status'],
    properties: {
      schemaVersion: { type: 'integer', enum: [1] },
      documentId: { type: 'string', format: 'uuid' },
      contentHash: { type: 'string', pattern: '^[0-9a-f]{64}$' },
      parseRevision: { type: 'integer', minimum: 1 },
      filename: { type: 'string' },
      mimeType: { type: 'string', enum: ['application/pdf'] },
      sizeBytes: { type: 'integer', minimum: 1, maximum: 10485760 },
      status: { type: 'string', enum: ['ready'] },
    },
  } })
  async documentManifests(@Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string, @Body() request: DocumentManifestRequest) {
    const documents = await this.contentEvidence.documentManifests(ctx.workspaceId, companyId, request.documentIds);
    if (documents.length !== request.documentIds.length) throw new ConflictException('CONTENT_EVIDENCE_STALE');
    return envelope(documents);
  }

  @Get(':companyId')
  @ApiOperation({ summary: '按 id 获取企业画像（跨租户返回 404）' })
  @ApiEnvelope(CompanyDto)
  async get(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
  ): Promise<Enveloped<CompanyDto>> {
    return envelope(CompanyDto.from(await this.companies.get(ctx, companyId)));
  }

  @Get(':companyId/understanding-preview')
  @ApiOperation({
    summary: '理解预览（注册即建档）：状态、已分析页数、行业/产品/市场候选（只读）',
    description:
      '返回官网理解状态和已落库结果，不新增模型调用、不出网、不消费预算。' +
      'industry 候选由 profile.industry 词面归一到受控词表（canonical_taxonomy kind=industry）；' +
      'markets 只收有出口或海外销售证据的国家；marketRegions 保留站点明确的大区表述。',
  })
  @ApiEnvelope({
    type: 'object',
    required: ['companyId', 'state', 'pagesAnalyzed', 'industry', 'products', 'markets'],
    properties: {
      companyId: { type: 'string', format: 'uuid' },
      name: { type: 'string' },
      website: { type: 'string', nullable: true },
      websiteChannel: {
        type: 'string',
        enum: ['official_website', 'alibaba_1688', 'alibaba_intl'],
        nullable: true,
      },
      summary: { type: 'string', nullable: true },
      status: { type: 'string', enum: ['DRAFT', 'ENRICHING', 'REVIEW', 'ACTIVE'] },
      state: {
        type: 'string',
        enum: ['not_started', 'queued', 'running', 'ready', 'failed'],
        description: 'not_started 表示档案尚无已受理的理解请求，档案可以有官网。queued 表示请求已受理且尚未写入运行状态。',
      },
      failure: {
        type: 'object',
        nullable: true,
        properties: { stage: { type: 'string' }, code: { type: 'string' } },
      },
      deepAnalysis: {
        type: 'object',
        required: ['state', 'startedAt', 'completedAt', 'partialPages', 'failure', 'delta'],
        properties: {
          state: {
            type: 'string',
            enum: ['not_started', 'running', 'ready', 'failed'],
            description: '后台深度分析阶段状态（由 understanding_stage_run 与可配置深度看门狗折算）',
          },
          startedAt: { type: 'string', format: 'date-time', nullable: true },
          completedAt: { type: 'string', format: 'date-time', nullable: true },
          partialPages: { type: 'integer' },
          failure: {
            type: 'object',
            nullable: true,
            properties: { stage: { type: 'string' }, code: { type: 'string' } },
          },
          delta: {
            type: 'object',
            nullable: true,
            properties: {
              claimsAdded: { type: 'integer' },
              claimsUpdated: { type: 'integer' },
              claimsSuperseded: { type: 'integer' },
              offeringsAdded: { type: 'integer' },
              offeringsUpdated: { type: 'integer' },
              offeringsRemoved: { type: 'integer' },
            },
          },
        },
      },
      pagesAnalyzed: { type: 'integer' },
      websiteDraft: {
        type: 'object',
        properties: {
          quotes: { type: 'array', items: {
            type: 'object', required: ['quote', 'sourceUrl'],
            properties: { quote: { type: 'string' }, sourceUrl: { type: 'string' } },
          } },
          selected: { type: 'integer', nullable: true },
          fetched: { type: 'integer', nullable: true },
          withEvidence: { type: 'integer', nullable: true },
          unfinished: { type: 'integer', nullable: true },
        },
      },
      partial: { type: 'boolean', description: '已保存可审阅的结果，部分官网页面未分析。' },
      industry: {
        type: 'object',
        properties: {
          raw: { type: 'string', nullable: true },
          suggested: {
            type: 'object',
            properties: {
              raw: { type: 'string', nullable: true },
              code: { type: 'string', nullable: true },
              label: { type: 'string', nullable: true },
              labelEn: { type: 'string', nullable: true },
              matched: { type: 'boolean' },
            },
          },
          options: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                code: { type: 'string' },
                labelEn: { type: 'string' },
                label: { type: 'string' },
                labels: { type: 'object', additionalProperties: { type: 'string' } },
                parentCode: { type: 'string', nullable: true },
                nace: { type: 'array', items: { type: 'string' } },
              },
            },
          },
        },
      },
      products: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            name: { type: 'string' },
            source: { type: 'string', nullable: true },
            sourceUrl: { type: 'string', nullable: true },
            evidence: { type: 'string', nullable: true },
          },
        },
      },
      markets: {
        type: 'array',
        items: {
          type: 'object',
          properties: {
            code: { type: 'string' },
            name: { type: 'string' },
            labelEn: { type: 'string' },
            labels: { type: 'object', additionalProperties: { type: 'string' } },
            evidence: { type: 'string' },
            sourceUrl: { type: 'string', nullable: true },
          },
        },
      },
      marketRegions: {
        type: 'array',
        items: {
          type: 'object',
          required: ['region', 'evidence', 'sourceUrl'],
          properties: {
            region: { type: 'string' },
            evidence: { type: 'string' },
            sourceUrl: { type: 'string', nullable: true },
          },
        },
      },
      documents: {
        type: 'object',
        required: ['total', 'ready', 'processing', 'failed', 'items', 'extractedClaims'],
        properties: {
          total: { type: 'integer' },
          ready: { type: 'integer' },
          processing: { type: 'integer' },
          failed: { type: 'integer' },
          items: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                id: { type: 'string', format: 'uuid' },
                filename: { type: 'string' },
                status: { type: 'string' },
                mime: { type: 'string' },
                chunkCount: { type: 'integer' },
                createdAt: { type: 'string', format: 'date-time' },
              },
            },
          },
          extractedClaims: {
            type: 'array',
            items: {
              type: 'object',
              properties: {
                claimId: { type: 'string', format: 'uuid' },
                type: { type: 'string' },
                statement: { type: 'string' },
                status: { type: 'string' },
                documentId: { type: 'string', format: 'uuid', nullable: true },
                filename: { type: 'string', nullable: true },
              },
            },
          },
        },
      },
      updatedAt: { type: 'string', format: 'date-time' },
    },
  })
  async preview(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
  ) {
    return envelope(await this.understandingPreview.get(ctx, companyId));
  }

  @Post(':companyId/onboarding-facts')
  @RequireScopes('profile:write:formal')
  @HttpCode(200)
  @ApiOperation({
    summary: '写入建档事实或更新已生效档案的产品选择',
    description:
      'ACTIVE 只接受 products、uniqueOfferings 和 expectedVersion，版本不符返回 409。DRAFT/REVIEW 可写卖家事实（名称/行业/目标市场/产品/业务邮箱），零模型调用、不出网。' +
      'industryCode 以受控词表校验并回填 industry 标签。products 更新旧产品选择，uniqueOfferings 追加按编号识别的孤品草稿。' +
      '官网理解排队或运行中返回 409，避免理解回填稍后覆盖客户选择。需要 profile:write:formal。',
  })
  @ApiEnvelope(CompanyDto)
  async applyOnboardingFacts(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Body() dto: OnboardingFactsDto,
  ): Promise<Enveloped<CompanyDto>> {
    return envelope(CompanyDto.from(await this.onboardingFacts.apply(ctx, companyId, dto)));
  }

  @Get(':companyId/completeness')
  @ApiOperation({ summary: '企业完整度（5.2.7）：审批数/待审数/产品数/未决冲突 + 当前状态' })
  @ApiEnvelope({
    type: 'object',
    required: ['status', 'approvedClaims', 'pendingClaims', 'offerings', 'conflictsOpen'],
    properties: {
      status: { type: 'string' },
      approvedClaims: { type: 'integer' },
      pendingClaims: { type: 'integer' },
      offerings: { type: 'integer' },
      conflictsOpen: { type: 'integer' },
    },
  })
  async completeness(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
  ) {
    return envelope(await this.companies.completeness(ctx, companyId));
  }

  @Post(':companyId/confirm')
  @RequireScopes('profile:write:formal')
  @HttpCode(200)
  @ApiOperation({ summary: '人工确认企业可用（REVIEW → ACTIVE，显式 Gate 出口）' })
  @ApiEnvelope(CompanyDto)
  async confirm(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
  ): Promise<Enveloped<CompanyDto>> {
    return envelope(CompanyDto.from(await this.companies.confirm(ctx, companyId)));
  }

  @Patch(':companyId')
  @ApiHeader({ name: 'x-expected-profile-version', required: false, description: '采纳建议时在档案行锁内核对的版本' })
  @RequireScopes('profile:write:formal')
  @ApiOperation({
    summary: '编辑公司档案（DRAFT 内可改：名称/官网/行业/目标市场/业务邮箱）',
    description:
      '本接口只保存档案，不触发理解。' +
      '如需启动理解，可使用 `POST /companies/:companyId/understanding/retry`。',
  })
  @ApiEnvelope(CompanyDto)
  async update(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Body() dto: UpdateCompanyDto,
    @Headers('x-expected-profile-version') version?: string,
  ): Promise<Enveloped<CompanyDto>> {
    const expectedVersion = version === undefined ? undefined : /^[1-9]\d*$/.test(version) ? Number(version) : NaN;
    return envelope(CompanyDto.from(await this.companies.update(ctx, companyId, dto, expectedVersion)));
  }

  @Delete(':companyId')
  @RequireScopes('profile:write:formal')
  @HttpCode(200)
  @ApiOperation({
    summary: '软删除 DRAFT 档案（行保留、列表与详情不再可见；物理删除归 owner/DSR）',
  })
  @ApiEnvelope({
    type: 'object',
    required: ['id'],
    properties: { id: { type: 'string', format: 'uuid' } },
  })
  async remove(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
  ): Promise<Enveloped<{ id: string }>> {
    return envelope(await this.companies.remove(ctx, companyId));
  }

  @Post(':companyId/website-candidates')
  @RequireScopes('acquisition:write')
  @HttpCode(200)
  @ApiOperation({
    summary: '按公司名搜索官网候选（SearXNG，人工确认后自行采用；不抓页面）',
  })
  @ApiListEnvelope({
    type: 'object',
    required: ['url', 'title', 'score'],
    properties: {
      url: { type: 'string' },
      title: { type: 'string' },
      score: { type: 'number' },
    },
  })
  async listWebsiteCandidates(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
  ): Promise<Enveloped<Array<{ url: string; title: string; score: number }>>> {
    return envelope(await this.websiteCandidates.find(ctx, companyId));
  }

  @Get(':companyId/offerings')
  @ApiOperation({ summary: '企业的结构化产品/服务（理解工作流抽取，逐条带来源页与原文片段）' })
  @ApiQuery({ name: 'includeUnique', required: false, type: Boolean, description: '包含按物理编号登记的孤品' })
  @ApiListEnvelope(OfferingDto)
  async listOfferings(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Query('includeUnique', new DefaultValuePipe(false), ParseBoolPipe) includeUnique: boolean,
  ): Promise<Enveloped<OfferingDto[]>> {
    const rows = await this.companies.listOfferings(ctx, companyId, includeUnique);
    return envelope(rows.map(OfferingDto.from));
  }

  @Post(':companyId/content-evidence')
  @HttpCode(200)
  @ApiOperation({
    summary: '产品事实确定性取材与文稿发前复核（邮件 / WhatsApp / 社媒 / 独立站）',
    description:
      '按当前工作空间、卖家档案、已选产品（offeringIds）、渠道用途（email/whatsapp/social/site）与调用方权限，' +
      '确定性返回有效已批准事实（含 ID、版本、原文片段、文档 parseRevision/contentHash、归一化物理量、有效期与允许用途）、' +
      '资料缺项（含未知交期补问提示，不编造日期）、可选受控模板草稿，以及待发/编辑/翻译后正文的逐句确定性复核结果。' +
      '零模型调用、不出网、不写库；跨租户返回 404，撤回/过期/旧文档/错型号/错倍率/未授权公开一律在 review.issues 拦截并定位具体句子。需要 acquisition:read。',
  })
  @ApiBody({ type: ContentEvidenceRequestDto })
  @ApiEnvelope(ContentEvidenceResponseDto)
  async evaluateContentEvidence(
    @Ctx() ctx: RequestContext,
    @Param('companyId', ParseUUIDPipe) companyId: string,
    @Body() dto: ContentEvidenceRequestDto,
  ): Promise<Enveloped<ContentEvidenceResponseDto>> {
    return envelope(await this.contentEvidence.evaluate(ctx, companyId, dto));
  }
}
