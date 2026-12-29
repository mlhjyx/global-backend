import { BUYER_ACTIVITIES, BUYER_GAPS } from '../discovery/buyer-verification';
import {
  Optional,
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UnprocessableEntityException,
  UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiProperty, ApiPropertyOptional, ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { IsBoolean, IsIn, IsInt, IsOptional, IsString, Matches, Max, MaxLength, Min, ValidateIf } from 'class-validator';
import { AuthGuard } from '../auth/auth.guard';
import { Ctx } from '../auth/ctx.decorator';
import { RequireScopes } from '../auth/require-scopes.decorator';
import { RequestContext } from '../auth/request-context';
import { ScopesGuard } from '../auth/scopes.guard';
import { envelope, pageEnvelope } from '../common/envelope';
import { ApiEnvelope, ApiPageEnvelope } from '../common/api-envelope.decorator';
import { LeadService } from './lead.service';
import { IcpFeedbackService } from '../icp/icp-feedback.service';
import { OutreachDraftService } from './outreach-draft.service';
import { LEAD_QUEUE_BASES } from './lead-queue-basis';
import { parseIncludeUnjudgedFlag } from './lead-query-hygiene';
import { OUTCOME_REASON_CODES, REJECT_REASON_CODES } from './reason-codes';
import {
  ApiExecutionErrors,
  asExecutionHttpBoundary,
} from '../execution-limits/execution-http-boundary';
import {
  COMPANY_CHANNEL_ITEM_SCHEMA,
  SOCIAL_PROFILE_ITEM_SCHEMA,
  UNIFIED_CONTACT_METHOD_SCHEMA,
} from '../discovery/contact-channel-openapi';
import {
  ApiModelUpstreamUnusable,
  asModelUpstreamHttpBoundary,
} from '../model-gateway/model-upstream-http-boundary';

const LEAD_QUEUE_BASIS_SCHEMA = {
  type: 'string',
  enum: [...LEAD_QUEUE_BASES],
  description:
    '队列依据：fit_gate_preset = fit 门按 verdict 预置、评分从未跑过；score = 评分阶段算出；human_accept / human_reject = 人工裁决',
};

const PUBLISHED_NUMBER_SUMMARY_SCHEMA = {
  type: 'object',
  description: '本工作空间仍可触达的官网公布号码数量，分公司热线与未核实两类。',
  additionalProperties: false,
  required: ['hotline_count', 'unverified_count'],
  properties: {
    hotline_count: { type: 'integer', minimum: 0 },
    unverified_count: { type: 'integer', minimum: 0 },
  },
} as const;

const BUYER_VERIFICATION_SCHEMA = {
  type: 'object',
  properties: {
    status: { type: 'string', enum: ['pending', 'verified', 'excluded'] },
    gap: { type: 'string', enum: [...BUYER_GAPS], description: '待核时首项需补证的关系，不代表可采纳或可找人' },
    specificationGap: {
      type: 'object', additionalProperties: false, required: ['offeringId', 'missing'],
      description: '仅在 pending 且 gap 为 specification 时提供。按本轮确认的产品及其必要条件定位待核项。',
      properties: {
        offeringId: { type: 'string', format: 'uuid' },
        missing: { type: 'array', minItems: 1, maxItems: 6, uniqueItems: true,
          description: '该产品 mustHave 中尚未核实的序号，从 1 开始。',
          items: { type: 'integer', minimum: 1, maximum: 6 } },
      },
    },
  },
};

// Package v1 predates the specification reason. Existing clients switch on
// the six published values, so expose the narrower reason as optional detail.
const PACKAGE_VERIFICATION_SCHEMA = {
  type: 'object',
  properties: {
    status: BUYER_VERIFICATION_SCHEMA.properties.status,
    gap: {
      ...BUYER_VERIFICATION_SCHEMA.properties.gap,
      enum: BUYER_GAPS.filter(gap => gap !== 'specification'),
    },
    productGapKind: {
      type: 'string', enum: ['specification'],
      description: '仅在 pending 且 gap 为 product 时标明必要规格待核。',
    },
    specificationGap: {
      ...BUYER_VERIFICATION_SCHEMA.properties.specificationGap,
      description: '仅在必要规格待核且能定位条件时提供商品标识和条件序号。',
    },
  },
};

const LIST_FIT_REASONS_SCHEMA = {
  type: 'object', nullable: true, additionalProperties: true,
  properties: { buyerVerification: BUYER_VERIFICATION_SCHEMA },
};

/** Lead 行（六维分+队列）；完整字段结构化 DTO 待收口⑤ 一等 Signal 后定型。 */
const LEAD_SCHEMA = {
  type: 'object',
  additionalProperties: true,
  description: 'Lead（六维分+队列+裁决状态）',
  required: ['scored', 'queueBasis'],
  properties: {
    scored: { type: 'boolean', description: 'total_score 非空：队列已由评分决定；false = 仍是 fit 门预置' },
    buyerRevision: { type: 'string', description: '当前核实修订标识，采纳本轮买家时原样提交' },
    queueBasis: LEAD_QUEUE_BASIS_SCHEMA,
  },
};

/** QGO 步 10：机器候选只读视图行（候选 ≠ 线索；candidate_batch_ref 指向 qualify 批次）。 */
const LEAD_CANDIDATE_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: [
    'lead_id',
    'icp_id',
    'canonical_company_id',
    'company',
    'queue',
    'fit_verdict',
    'total_score',
    'scored_at',
    'status',
    'candidate_batch_ref',
  ],
  properties: {
    lead_id: { type: 'string', format: 'uuid' },
    icp_id: { type: 'string', format: 'uuid' },
    canonical_company_id: { type: 'string', format: 'uuid' },
    company: { type: 'object', nullable: true, additionalProperties: true, description: '公司摘要（name/domain/country/industry/employeeCount）' },
    queue: { type: 'string', description: '机器判定队列（recommended|needs_review|rejected|suppressed|sanctions_hold）' },
    fit_verdict: { type: 'string', nullable: true },
    total_score: { type: 'number', nullable: true },
    scored_at: { type: 'string', nullable: true, format: 'date-time' },
    status: { type: 'string' },
    candidate_batch_ref: { type: 'string', nullable: true, description: '如 qualify:<runRef>:<batchNo>；未评分/旧数据为 null' },
  },
};

/**
 * 交付读模型 LeadPackage（设计 §2，与 LeadQualified 交付字段同一套 snake_case 键）。
 * 结构化到字段级，让 oasdiff 能拦截字段改名/删除；深层的品牌/信号/证据条目另行闭合。
 */
const LEAD_PACKAGE_SCHEMA = {
  type: 'object',
  required: [
    'lead_id',
    'status',
    'company',
    'company_profile',
    'registered_address',
    'identifiers',
    'contact_points',
    'suggested_contact_path',
    'signals',
    'scores',
    'fit',
    'evidence',
    'sanctions',
    'valid_until',
  ],
  properties: {
    lead_id: { type: 'string', format: 'uuid' },
    status: { type: 'string' },
    outreach_recommendation: {
      type: 'object',
      description: '仅后台按原单核验这条线索的当前推荐条件，不代表允许发送。缺少时不能确认。',
      required: ['icp_id', 'recommended'],
      properties: {
        icp_id: { type: 'string', format: 'uuid' },
        recommended: { type: 'boolean' },
      },
    },
    company: {
      type: 'object',
      required: ['canonical_company_id', 'name', 'domain', 'country', 'city'],
      properties: {
        canonical_company_id: { type: 'string', format: 'uuid' },
        name: { type: 'string' },
        domain: { type: 'string', nullable: true },
        country: { type: 'string', nullable: true },
        city: { type: 'string', nullable: true },
      },
    },
    company_overview: {
      type: 'object',
      nullable: true,
      description: '买家公司的公开资料与字段来源。旧线索可能没有分析结果。',
      required: ['description', 'main_business', 'official_website', 'sources'],
      properties: {
        description: { type: 'string', nullable: true, maxLength: 360 },
        main_business: { type: 'array', maxItems: 6, items: { type: 'string', maxLength: 100 } },
        official_website: { type: 'string', format: 'uri', nullable: true },
        sources: {
          type: 'array',
          maxItems: 6,
          items: {
            type: 'object',
            required: ['field', 'source_url', 'fetched_at'],
            properties: {
              field: { type: 'string', enum: ['description', 'main_business', 'location', 'website'] },
              source_url: { type: 'string', format: 'uri' },
              fetched_at: { type: 'string', format: 'date-time', nullable: true },
            },
          },
        },
      },
    },
    company_profile: { type: 'object', additionalProperties: true },
    registered_address: { type: 'string', nullable: true },
    identifiers: {
      type: 'object',
      required: ['register_key', 'vat_id', 'lei', 'fda_reg'],
      properties: {
        register_key: { type: 'string', nullable: true },
        vat_id: { type: 'string', nullable: true },
        lei: { type: 'string', nullable: true },
        fda_reg: { type: 'string', nullable: true },
      },
    },
    contact_points: {
      type: 'array',
      items: {
        type: 'object',
        required: ['kind', 'url', 'status'],
        properties: { kind: { type: 'string' }, url: { type: 'string' }, status: { type: 'string' } },
      },
    },
    company_channels: {
      type: 'array',
      items: COMPANY_CHANNEL_ITEM_SCHEMA,
    },
    published_number_summary: PUBLISHED_NUMBER_SUMMARY_SCHEMA,
    social_profiles: {
      type: 'array',
      items: SOCIAL_PROFILE_ITEM_SCHEMA,
    },
    unifiedContactMethods: {
      type: 'array',
      description: '公司级全渠道统一读视图（仅 COMPANY 级，不含任何具名联系人 PII）',
      items: UNIFIED_CONTACT_METHOD_SCHEMA,
    },
    suggested_contact_path: {
      type: 'object',
      nullable: true,
      required: ['kind', 'url', 'legal_note'],
      properties: {
        kind: { type: 'string' },
        url: { type: 'string' },
        legal_note: { type: 'string' },
      },
      additionalProperties: false,
    },
    signals: { type: 'array', additionalProperties: true, items: { type: 'object' } },
    icebreakerSuggestions: {
      type: 'array',
      description: '基于真实企业公开信号生成的零捏造、零 PII 中英文外联破冰首句建议',
      items: {
        type: 'object',
        required: ['signalType', 'signalTitle', 'signalUrl', 'detectedAt', 'openerZh', 'openerEn'],
        properties: {
          signalType: { type: 'string' },
          signalTitle: { type: 'string' },
          signalUrl: { type: 'string', nullable: true },
          detectedAt: { type: 'string', format: 'date-time' },
          openerZh: { type: 'string' },
          openerEn: { type: 'string' },
        },
      },
    },
    scores: { type: 'object', additionalProperties: true },
    fit: { type: 'object', additionalProperties: true, properties: {
      verdict: { type: 'string', nullable: true },
      buyerRevision: { type: 'string' },
      buyerSource: { type: 'object', description: '具备展示许可的企业官网核实依据', properties: {
        activity: { type: 'string', enum: [...BUYER_ACTIVITIES], description: '官网支持的经营活动，不证明已向本企业采购或当前采购意愿。历史记录可缺省。' },
        primaryRole: { type: 'string' }, observedAt: { type: 'string', format: 'date-time' },
        url: { type: 'string', format: 'uri' },
      } },
      buyerContactEligible: { type: 'boolean', description: '本轮交付与证据有效，找人仍须检查当前权限和许可' },
      buyerVerification: PACKAGE_VERIFICATION_SCHEMA,
    } },
    evidence: { type: 'array', items: { type: 'object' } },
    sanctions: {
      type: 'object',
      required: ['status', 'screened_at'],
      properties: {
        status: {
          type: 'string',
          enum: ['clear', 'cleared_false_positive', 'not_screened', 'potential_match', 'confirmed_true_hit'],
          description: 'Current verification. not_screened also covers missing or expired current evidence. The decision at delivery is reported separately.',
        },
        screened_at: { type: 'string', nullable: true, format: 'date-time' },
        list_versions: { type: 'object', additionalProperties: { type: 'string' } },
        rule_version: { type: 'string' },
        historical_clear: {
          type: 'object',
          description: 'The company screening found no match at delivery, independent of current verification.',
          required: ['screened_at', 'list_versions'],
          properties: {
            screened_at: { type: 'string', format: 'date-time' },
            list_versions: { type: 'object', additionalProperties: { type: 'string' } },
          },
        },
        historical_false_positive: {
          type: 'object',
          description: 'A human cleared the company matches at delivery. These list entries are independent of current verification.',
          required: ['screened_at', 'list_versions', 'rule_version', 'matches'],
          properties: {
            screened_at: { type: 'string', format: 'date-time' },
            list_versions: { type: 'object', additionalProperties: { type: 'string' } },
            rule_version: { type: 'string' },
            matches: {
              type: 'array',
              items: {
                type: 'object',
                required: ['source_key', 'external_id'],
                properties: { source_key: { type: 'string' }, external_id: { type: 'string' } },
              },
            },
          },
        },
      },
    },
    valid_until: { type: 'string', nullable: true, format: 'date-time' },
  },
} as const;

const OUTREACH_DRAFT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['id', 'leadId', 'version', 'language', 'subject', 'body', 'bodyZh', 'usedFacts', 'model', 'createdAt'],
  properties: {
    id: { type: 'string', format: 'uuid' },
    leadId: { type: 'string', format: 'uuid' },
    version: { type: 'integer', minimum: 1 },
    language: { type: 'string', description: '目标国语言（BCP-47 主标签）' },
    subject: { type: 'string', description: '主题（目标国语言）' },
    body: { type: 'string', description: '正文（目标国语言），末尾附卖方自己的回复入口' },
    bodyZh: { type: 'string', description: '中文译文（运营审阅用；重译失败时给出待补占位说明）' },
    usedFacts: { type: 'array', items: { type: 'string' }, description: '草稿引用的事实键' },
    model: { type: 'string', description: '实际产出该草稿的模型身份' },
    createdAt: { type: 'string', format: 'date-time' },
    translationStatus: { type: 'string', enum: ['ready', 'pending_review'], description: 'E-186：中文译文状态' },
    stale: { type: 'boolean', description: 'E-184：相关事实已变更或已有更新版本时为 true' },
    staleReasons: { type: 'array', items: { type: 'string' }, description: 'E-184：草稿过期原因列表' },
    superseded: { type: 'boolean', description: 'E-184：是否已被新版本替代' },
    preview: { type: 'boolean', description: 'E-183：是否为未采纳线索的单条手动预览（不交付、不落库、不发送）' },
    delivered: { type: 'boolean', description: '预览响应恒为 false' },
    sent: { type: 'boolean', description: '预览响应恒为 false' },
  },
} as const;

// This v1 operation has a published closed error.code enum. Keep the more
// specific reason alongside it, including for the legacy preview=true option.
const DRAFT_CAUSES = {
  BUYER_NOT_ELIGIBLE: 'OUTREACH_DRAFT_LEAD_NOT_ACCEPTED',
  OUTREACH_DRAFT_PRODUCT_EVIDENCE_MISSING: 'OUTREACH_DRAFT_UNGROUNDED',
} as const;

function rethrowDraftError(exception: unknown): never {
  if (exception instanceof UnprocessableEntityException) {
    const body = exception.getResponse();
    if (typeof body === 'object' && 'error' in body) {
      const error = body.error;
      if (error && typeof error === 'object' && 'code' in error) {
        const causeCode = error.code;
        if (typeof causeCode === 'string' && Object.hasOwn(DRAFT_CAUSES, causeCode)) {
          const code = DRAFT_CAUSES[causeCode as keyof typeof DRAFT_CAUSES];
          throw new UnprocessableEntityException({ ...body, error: { ...error, code, causeCode } });
        }
      }
    }
  }
  throw exception;
}

const leadDecisionErrorSchema = (
  codes: readonly string[],
  options?: { extensible?: boolean; causes?: readonly string[] },
) => ({
  type: 'object',
  additionalProperties: false,
  required: ['error'],
  properties: {
    error: {
      type: 'object',
      additionalProperties: true,
      required: ['code', 'message'],
      properties: {
        code: { type: 'string', [options?.extensible ? 'x-extensible-enum' : 'enum']: [...codes] },
        message: { type: 'string' },
        ...(options?.causes ? {
          causeCode: {
            type: 'string',
            description: '具体拒绝原因。未知原因按外层 code 处理。',
            'x-extensible-enum': [...options.causes],
          },
        } : {}),
      },
    },
  },
});

class RejectLeadDto {
  // Kept optional in the published contract (making it required is a breaking change needing a
  // major bump): the service owns presence (422 REASON_CODE_REQUIRED, the design's status for a
  // missing code) and membership (422 INVALID_REASON_CODE); the DTO only checks string-ness, so
  // both documented service errors stay reachable over HTTP.
  @ApiPropertyOptional({
    enum: [...REJECT_REASON_CODES],
    description: 'BI-20 拒绝原因码（reject 必填，缺失返回 422 REASON_CODE_REQUIRED；自由文本放 reason）',
  })
  @ValidateIf((dto: RejectLeadDto) => dto.reasonCode != null)
  @IsString()
  reasonCode?: string | null;

  @ApiPropertyOptional({ description: '拒绝原因备注（自由文本，回流做评分质量反馈）' })
  @IsOptional()
  @IsString()
  reason?: string;
}

class AcceptLeadDto {
  @ApiPropertyOptional({ description: '页面展示的核实修订标识，流式买家必传。' })
  @IsOptional()
  @Matches(/^[a-f0-9]{64}$/u)
  buyerRevision?: string;

  @ApiPropertyOptional({ enum: [...OUTCOME_REASON_CODES], description: '接受原因码（可选，如 GOOD_FIT）' })
  @IsOptional()
  @IsString()
  reasonCode?: string | null;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  reason?: string;
}

class LeadOutcomeDto {
  @ApiPropertyOptional({ type: 'integer', minimum: 1, maximum: 5, description: '客户判断：相关性 1–5' })
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(5)
  relevance?: number;

  @ApiPropertyOptional({ description: '客户判断：是否愿意联系' })
  @IsOptional()
  @IsBoolean()
  willingToContact?: boolean;

  @ApiPropertyOptional({ enum: [...OUTCOME_REASON_CODES], description: '失败/未达成或正向结果原因码' })
  @IsOptional()
  @IsIn(OUTCOME_REASON_CODES)
  reasonCode?: string;

  @ApiPropertyOptional({ maxLength: 2000, description: '客户备注（自由文本）' })
  @IsOptional()
  @IsString()
  @MaxLength(2000)
  note?: string;

  @ApiPropertyOptional({ description: '客户判断：是否已联系' })
  @IsOptional()
  @IsBoolean()
  contacted?: boolean;

  @ApiPropertyOptional({ enum: ['customer', 'operator'], description: '反馈来源；默认 operator' })
  @IsOptional()
  @IsIn(['customer', 'operator'])
  source?: 'customer' | 'operator';
}

class SanctionsReviewDto {
  @ApiProperty({
    enum: ['cleared_false_positive', 'confirmed_true_hit'],
    description: '复核裁决：误报清白（回落队列，抑制复发）/ 真命中确认（留隔离，永不交付）',
  })
  @IsIn(['cleared_false_positive', 'confirmed_true_hit'])
  decision!: 'cleared_false_positive' | 'confirmed_true_hit';

  @ApiPropertyOptional({ description: '复核备注（留痕）' })
  @IsOptional()
  @IsString()
  note?: string;
}

@ApiTags('Leads')
@ApiBearerAuth()
@Controller()
@UseGuards(AuthGuard, ScopesGuard)
@RequireScopes('acquisition:read')
export class LeadController {
  constructor(
    private readonly leads: LeadService,
    private readonly outreachDrafts: OutreachDraftService,
    @Optional() private readonly feedback?: IcpFeedbackService,
  ) {}

  @Post('icps/:icpId/qualify')
  @RequireScopes('acquisition:write')
  @HttpCode(202)
  @ApiOperation({ summary: '对 ACTIVE ICP 的全部候选公司做六维评分 → Lead + 四队列（异步）',
  })
  @ApiEnvelope(
    {
      type: 'object',
      required: ['accepted', 'eventId'],
      properties: {
        accepted: { type: 'boolean' },
        eventId: { type: 'string', format: 'uuid' },
      },
    },
    { status: 202 },
  )
  async qualify(@Ctx() ctx: RequestContext, @Param('icpId', ParseUUIDPipe) icpId: string) {
    return envelope(await this.leads.qualify(ctx, icpId));
  }

  @Get('leads')
  @ApiOperation({ summary: 'Lead 列表（?icpId=&queue=recommended|needs_review|rejected|suppressed，按分数排序）',
  })
  // swagger 对裸 @Query 推断 required:true（无 CLI 插件），可选参数必须显式声明（同 events.controller）
  @ApiQuery({ name: 'icpId', required: false })
  @ApiQuery({ name: 'queue', required: false })
  @ApiQuery({ name: 'status', required: false })
  @ApiQuery({ name: 'buyerRoleStatus', required: false, enum: ['unknown', 'other'] })
  @ApiQuery({ name: 'limit', required: false, schema: { type: 'integer', default: 20, maximum: 100 },
  })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({
    name: 'includeUnjudged',
    required: false,
    description: '诊断/回填用：是否包含 fit_verdict 为空的历史未判定线索（默认 false，仅展示已完成 AI 判定的线索）',
    schema: { type: 'boolean', default: false },
  })
  @ApiPageEnvelope({
    ...LEAD_SCHEMA,
    properties: {
      ...LEAD_SCHEMA.properties,
      fitReasons: LIST_FIT_REASONS_SCHEMA,
      hasCompanyWrittenChannel: { type: 'boolean', nullable: true, description: '至少有一个可交付公司邮箱、明确表单或 WhatsApp。无观测为 null。' },
      hasNamedContactEmail: { type: 'boolean', nullable: true, description: '有未判无效且未禁联的具名个人邮箱。无观测或无 personal-data:read 为 null。' },
      channelSummary: {
        type: 'object',
        additionalProperties: true,
        properties: {
          published_number_summary: PUBLISHED_NUMBER_SUMMARY_SCHEMA,
          actionabilityTier: { type: 'string', enum: ['direct_person', 'verified_procurement', 'other'],
            description: '对口个人直达、已核采购入口或其他渠道。此分级不授予外联权限。' },
        },
      },
    },
  })
  async list(
    @Ctx() ctx: RequestContext,
    @Query('icpId') icpId?: string,
    @Query('queue') queue?: string,
    @Query('status') status?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    @Query('includeUnjudged') includeUnjudged?: string,
    @Query('buyerRoleStatus') buyerRoleStatus?: string,
  ) {
    if (buyerRoleStatus !== undefined && buyerRoleStatus !== 'unknown' && buyerRoleStatus !== 'other') {
      throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: 'buyerRoleStatus must be unknown or other' } });
    }
    const n = Math.min(Math.max(Number(limit) || 20, 1), 100);
    const r = await this.leads.list(ctx, {
      buyerRoleStatus,
      icpId,
      queue,
      status,
      limit: n,
      cursor,
      includeUnjudged: parseIncludeUnjudgedFlag(includeUnjudged),
    });
    return pageEnvelope(r.data, r);
  }

  @Get('lead-candidates')
  @ApiOperation({
    summary: '机器候选只读视图（候选≠线索；?runId=<qualify run> 或 ?icpId=&queue=，游标分页）',
  })
  @ApiQuery({ name: 'runId', required: false, description: 'qualify 工作流 run id；按批次引用前缀过滤' })
  @ApiQuery({ name: 'icpId', required: false })
  @ApiQuery({ name: 'queue', required: false })
  @ApiQuery({ name: 'limit', required: false, schema: { type: 'integer', default: 50, maximum: 200 } })
  @ApiQuery({ name: 'cursor', required: false })
  @ApiQuery({
    name: 'includeUnjudged',
    required: false,
    description: '诊断/回填用：是否包含 fit_verdict 为空的历史未判定候选（默认 false）',
    schema: { type: 'boolean', default: false },
  })
  @ApiPageEnvelope(LEAD_CANDIDATE_SCHEMA)
  async listCandidates(
    @Ctx() ctx: RequestContext,
    @Query('runId') runId?: string,
    @Query('icpId') icpId?: string,
    @Query('queue') queue?: string,
    @Query('limit') limit?: string,
    @Query('cursor') cursor?: string,
    @Query('includeUnjudged') includeUnjudged?: string,
  ) {
    // runId 会拼进 JSON 批次引用前缀——只收安全的 run id 形状（Temporal run id 为 UUID）。
    if (runId !== undefined && !/^[A-Za-z0-9-]{1,64}$/.test(runId)) {
      throw new BadRequestException({
        error: { code: 'VALIDATION_ERROR', message: 'runId 格式不合法' },
      });
    }
    const n = Math.min(Math.max(Number(limit) || 50, 1), 200);
    const r = await this.leads.listCandidates(ctx, {
      runId,
      icpId,
      queue,
      limit: n,
      cursor,
      includeUnjudged: parseIncludeUnjudgedFlag(includeUnjudged),
    });
    return pageEnvelope(r.data, r);
  }

  @Get('icps/:icpId/lead-queues')
  @ApiOperation({ summary: '五队列计数（推荐/待确认/拒绝/禁联/制裁隔离）+ 队列依据（预置 / 评分 / 人工）' })
  @ApiQuery({
    name: 'includeUnjudged',
    required: false,
    description: '诊断/回填用：是否包含 fit_verdict 为空的历史未判定线索（默认 false，仅统计已完成 AI 判定的线索）',
    schema: { type: 'boolean', default: false },
  })
  @ApiEnvelope({
    type: 'object',
    required: ['recommended', 'needs_review', 'rejected', 'suppressed', 'sanctions_hold', 'scored', 'queueBasis'],
    properties: {
      recommended: { type: 'integer' },
      needs_review: { type: 'integer' },
      rejected: { type: 'integer' },
      suppressed: { type: 'integer' },
      sanctions_hold: { type: 'integer' },
      scored: {
        type: 'boolean',
        description: '每条 lead 都有 total_score（计数全部出自评分或人工裁决）；false = 至少一条仍是 fit 门预置，或 ICP 无 lead',
      },
      queueBasis: {
        type: 'object',
        description: '按队列依据计数，四项之和 = lead 总数',
        required: [...LEAD_QUEUE_BASES],
        properties: Object.fromEntries(LEAD_QUEUE_BASES.map((basis) => [basis, { type: 'integer' }])),
      },
    },
  })
  async queues(
    @Ctx() ctx: RequestContext,
    @Param('icpId', ParseUUIDPipe) icpId: string,
    @Query('includeUnjudged') includeUnjudged?: string,
  ) {
    return envelope(await this.leads.queueSummary(ctx, icpId, parseIncludeUnjudgedFlag(includeUnjudged)));
  }

  @Get('leads/:leadId')
  @RequireScopes('acquisition:read', 'personal-data:read')
  @ApiOperation({ summary: 'Lead 详情：六维分 + 规则逐条评估依据 + 公司/联系人 + 裁决历史',
  })
  @ApiEnvelope({
    ...LEAD_SCHEMA,
    properties: {
      ...LEAD_SCHEMA.properties,
      fitReasons: LIST_FIT_REASONS_SCHEMA,
      company: {
        type: 'object',
        nullable: true,
        additionalProperties: true,
        properties: {
          contacts: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: true,
              properties: {
                id: { type: 'string', format: 'uuid' },
                fullName: { type: 'string' },
                avatarUrl: { type: 'string', nullable: true, description: 'GainOS SaaS 同源受保护图片路径，按会话返回 WebP。缺失或失效时显示姓名缩写。' },
                nameDerivedPendingReview: {
                  type: 'boolean',
                  description:
                    '为 true 表示该联系人姓名由邮箱本地部分推测、尚待核实（field_evidence.identity.review 为 PENDING + EMAIL_DERIVED_NAME），核实前不当真名用；AMBIGUOUS / UNBOUND 或核实解除后为 false。',
                },
              },
            },
          },
        },
      },
    },
  })
  async get(@Ctx() ctx: RequestContext, @Param('leadId', ParseUUIDPipe) leadId: string) {
    return envelope(await this.leads.get(ctx, leadId));
  }

  @Get('leads/:leadId/package')
  @RequireScopes('acquisition:read')
  @ApiOperation({
    summary: '交付读模型 LeadPackage：公司事实、建议联系路径、信号、证据 URL、原因码（不含具名联系人）',
  })
  @ApiResponse({
    status: 404,
    description: 'Lead 不存在',
    schema: leadDecisionErrorSchema(['NOT_FOUND']),
  })
  @ApiResponse({
    status: 409,
    description: '该线索的历史证据为合成来源，产品读一律隔离',
    schema: leadDecisionErrorSchema(['SYNTHETIC_PROVENANCE_QUARANTINED']),
  })
  @ApiEnvelope(LEAD_PACKAGE_SCHEMA)
  async leadPackage(@Ctx() ctx: RequestContext, @Param('leadId', ParseUUIDPipe) leadId: string) {
    const pkg = await this.leads.leadPackage(ctx, leadId);
    const proof = pkg.fit.buyerVerification;
    if (proof?.gap !== 'specification') return envelope(pkg);
    return envelope({
      ...pkg,
      fit: {
        ...pkg.fit,
        buyerVerification: { ...proof, gap: 'product' as const, productGapKind: 'specification' as const },
      },
    });
  }

  @Post('leads/:leadId/outcomes')
  @RequireScopes('acquisition:review')
  @HttpCode(201)
  @ApiOperation({ summary: '回写线索结果（BI-23）：只追加，客户或运营填写相关性/意愿/原因码/备注/是否已联系' })
  @ApiResponse({
    status: 400,
    description: '字段类型或取值不合法（相关性不在 1–5、原因码不在枚举、备注超长）',
    schema: leadDecisionErrorSchema(['VALIDATION_ERROR']),
  })
  @ApiResponse({
    status: 422,
    description: '整条反馈没有任何已填字段',
    schema: leadDecisionErrorSchema(['OUTCOME_EMPTY']),
  })
  @ApiEnvelope({ type: 'object', additionalProperties: true, description: '新建的 lead_outcome 行' }, { status: 201 })
  async recordOutcome(
    @Ctx() ctx: RequestContext,
    @Param('leadId', ParseUUIDPipe) leadId: string,
    @Body() dto: LeadOutcomeDto,
  ) {
    return envelope(await this.leads.recordOutcome(ctx, leadId, dto));
  }

  @Get('leads/:leadId/outreach-drafts')
  @RequireScopes('acquisition:read')
  @ApiOperation({
    summary: '读取该线索最近一版开发信草稿（没有则 data=null）',
    description:
      '只读：返回该线索最新一版已存储的开发信草稿（含中文译文与引用事实键），没有草稿时 data 为 null。不消耗预算、不调用模型；草稿只在生成时计费。',
  })
  @ApiEnvelope({ ...OUTREACH_DRAFT_SCHEMA, nullable: true })
  async latestOutreachDraft(
    @Ctx() ctx: RequestContext,
    @Param('leadId', ParseUUIDPipe) leadId: string,
  ) {
    return envelope(await this.outreachDrafts.latest(ctx, leadId));
  }

  @Get('leads/:leadId/outreach-drafts/history')
  @RequireScopes('acquisition:read')
  @ApiOperation({
    summary: '读取该线索全部开发信草稿版本历史（E-184：旧版本标过期/已替代）',
  })
  @ApiEnvelope({ type: 'array', items: OUTREACH_DRAFT_SCHEMA })
  async listOutreachDrafts(
    @Ctx() ctx: RequestContext,
    @Param('leadId', ParseUUIDPipe) leadId: string,
  ) {
    return envelope(await this.outreachDrafts.list(ctx, leadId));
  }

  @Post('leads/:leadId/outreach-drafts/preview')
  @RequireScopes('acquisition:review')
  @HttpCode(200)
  @ApiOperation({
    summary: '单条手动预览开发信（E-183）：无需先采纳线索，不落库、不交付、不发送',
    description:
      '对未禁联、未制裁隔离且具备核准产品事实的匹配买家生成单条开发信预览。流式买家须在交付名单内且核实修订仍有效。不写入 lead_outreach_draft，不触发采纳/交付/发送。译文缺失时仅重试翻译一次，正文保留待审（E-186）。',
  })
  @ApiExecutionErrors()
  @ApiModelUpstreamUnusable()
  @ApiResponse({
    status: 422,
    description: '买家核实依据或流式交付修订无效，或草稿缺少可用事实',
    schema: leadDecisionErrorSchema(
      [...Object.keys(DRAFT_CAUSES), 'OUTREACH_DRAFT_UNGROUNDED'],
      { extensible: true },
    ),
  })
  @ApiEnvelope(OUTREACH_DRAFT_SCHEMA)
  async previewOutreachDraft(
    @Ctx() ctx: RequestContext,
    @Param('leadId', ParseUUIDPipe) leadId: string,
    @Body() body?: { attemptId?: string },
  ) {
    return envelope(
      await asExecutionHttpBoundary(() =>
        asModelUpstreamHttpBoundary(() =>
          this.outreachDrafts.preview(ctx, leadId, {
            operation: 'POST /leads/:leadId/outreach-drafts/preview',
            attemptId: typeof body?.attemptId === 'string' ? body.attemptId : undefined,
          }),
        ),
      ),
    );
  }

  @Post('leads/:leadId/outreach-drafts')
  @RequireScopes('acquisition:review')
  @HttpCode(201)
  @ApiOperation({
    summary: '生成首次联系开发信草稿（BI-15 / E-183 / E-184 / E-186）：目标国语言 + 中文译文，只存储不发送',
    description:
      '按线索的公司级事实与卖方资料生成一版草稿，末尾由平台追加卖方自己的回复入口（官网/邮箱/wa.me）。事实未变更时幂等返回最新版本；事实变更导致旧稿过期时允许重拟一版（version+1），旧稿保留并标过期（E-184）；传入 preview=true 时可对未采纳线索单条手动预览（不落库不交付不发送，E-183）；译文缺失时仅重试翻译一次，正文保留待审（E-186）。',
  })
  @ApiExecutionErrors('OUTREACH_DRAFT_VERSION_CONFLICT or current execution state conflict.')
  @ApiModelUpstreamUnusable()
  @ApiResponse({
    status: 404,
    description: 'Lead 不存在',
    schema: leadDecisionErrorSchema(['NOT_FOUND']),
  })
  @ApiResponse({
    status: 422,
    description: '买家核实或流式交付修订无效、线索尚未采纳（非预览模式），或草稿缺少可用事实',
    schema: leadDecisionErrorSchema(
      ['OUTREACH_DRAFT_LEAD_NOT_ACCEPTED', 'OUTREACH_DRAFT_UNGROUNDED'],
      { causes: Object.keys(DRAFT_CAUSES) },
    ),
  })
  @ApiEnvelope(OUTREACH_DRAFT_SCHEMA, { status: 201 })
  async outreachDraft(
    @Ctx() ctx: RequestContext,
    @Param('leadId', ParseUUIDPipe) leadId: string,
    @Body() body?: { preview?: boolean; attemptId?: string },
  ) {
    const opts =
      body && (body.preview === true || typeof body.attemptId === 'string')
        ? {
            ...(body.preview === true ? { preview: true } : {}),
            ...(typeof body.attemptId === 'string' ? { attemptId: body.attemptId } : {}),
          }
        : undefined;
    return envelope(
      await asExecutionHttpBoundary(() =>
        asModelUpstreamHttpBoundary(() =>
          this.outreachDrafts.generate(ctx, leadId, opts).catch(rethrowDraftError),
        ),
      ),
    );
  }

  @Post('leads/:leadId/accept')
  @RequireScopes('acquisition:review')
  @HttpCode(200)
  @ApiOperation({ summary: '接受 Lead（→ QUALIFIED，发 LeadQualified —— 交给 Campaign 的出口）',
  })
  @ApiResponse({
    status: 400,
    description: '路径或请求体验证失败',
    schema: leadDecisionErrorSchema(['VALIDATION_ERROR']),
  })
  @ApiResponse({
    status: 404,
    description: 'Lead 或其公司不存在',
    schema: leadDecisionErrorSchema(['NOT_FOUND']),
  })
  @ApiResponse({
    status: 422,
    description: 'accept 带的原因码不在枚举（可选字段，缺省不校验）',
    schema: leadDecisionErrorSchema(['INVALID_REASON_CODE']),
  })
  @ApiResponse({
    status: 409,
    description: '当前匹配、抑制、合规或制裁状态阻断交付',
    schema: leadDecisionErrorSchema([
      'SUPPRESSED',
      'INVALID_STATE',
      'SUPPRESSED_CONTACT_UNREACHABLE',
      'STORAGE_RIGHTS_NOT_GRANTED',
      'SANCTIONS_HOLD_UNRESOLVED',
      'SANCTIONS_LIST_STALE',
      'CONFLICT',
    ]),
  })
  @ApiEnvelope(LEAD_SCHEMA)
  async accept(
    @Ctx() ctx: RequestContext,
    @Param('leadId', ParseUUIDPipe) leadId: string,
    @Body() dto: AcceptLeadDto) {
    const result = await this.leads.decide(ctx, leadId, 'accept', dto.reason, dto.reasonCode, dto.buyerRevision);
    // M2：人工判断回流（best-effort；失败不影响决定本身）。
    if ('icpId' in result) {
      void this.feedback?.recompute(ctx, result.icpId).catch(() => undefined);
    }
    return envelope(result);
  }

  @Post('leads/:leadId/reject')
  @RequireScopes('acquisition:review')
  @HttpCode(200)
  @ApiOperation({ summary: '拒绝 Lead（→ REJECTED，原因留痕做质量反馈）' })
  @ApiResponse({
    status: 400,
    description: '路径或请求体验证失败',
    schema: leadDecisionErrorSchema(['VALIDATION_ERROR']),
  })
  @ApiResponse({
    status: 422,
    description: 'reject 缺少原因码或原因码不在枚举（BI-20）',
    schema: leadDecisionErrorSchema(['REASON_CODE_REQUIRED', 'INVALID_REASON_CODE']),
  })
  @ApiResponse({
    status: 404,
    description: 'Lead 不存在',
    schema: leadDecisionErrorSchema(['NOT_FOUND']),
  })
  @ApiResponse({
    status: 409,
    description: '当前状态阻断拒绝裁决',
    schema: leadDecisionErrorSchema(['SUPPRESSED', 'INVALID_STATE', 'CONFLICT']),
  })
  @ApiEnvelope(LEAD_SCHEMA)
  async reject(
    @Ctx() ctx: RequestContext,
    @Param('leadId', ParseUUIDPipe) leadId: string,
    @Body() dto: RejectLeadDto) {
    const result = await this.leads.decide(ctx, leadId, 'reject', dto.reason, dto.reasonCode);
    if ('icpId' in result) {
      void this.feedback?.recompute(ctx, result.icpId).catch(() => undefined);
    }
    return envelope(result);
  }

  @Post('leads/:leadId/sanctions-review')
  @RequireScopes(
    'acquisition:review',
    'compliance:manage')
  @HttpCode(200)
  @ApiOperation({
    summary: '制裁筛查复核裁决（第五门人审）：误报清白 → 回落队列；真命中确认 → 留隔离，永不交付',
  })
  @ApiEnvelope({
    type: 'object',
    properties: { leadId: { type: 'string' }, reviewState: { type: 'string' } },
  })
  async sanctionsReview(
    @Ctx() ctx: RequestContext,
    @Param('leadId', ParseUUIDPipe) leadId: string,
    @Body() dto: SanctionsReviewDto,
  ) {
    return envelope(await this.leads.reviewSanctions(ctx, leadId, dto.decision, dto.note));
  }
}
