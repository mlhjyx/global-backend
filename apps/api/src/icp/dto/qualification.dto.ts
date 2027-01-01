import { optionalVerticalPack } from '../../discovery/vertical-pack-snapshot';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { confirmedRequirementsSchema, type ConfirmedProductRequirement } from '../product-requirements';
import { Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  Equals,
  IsArray,
  IsDefined,
  IsInt, IsUUID, Matches, Max,
  IsIn,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';

const KINDS = ['MUST_HAVE', 'NICE_TO_HAVE', 'EXCLUSION'];
const OPERATORS = ['eq', 'neq', 'in', 'not_in', 'contains', 'not_contains', 'gte', 'lte', 'matches'];

// ── QualificationRule ───────────────────────────────────────────────────────

export class CreateRuleDto {
  @ApiProperty({ enum: KINDS })
  @IsIn(KINDS)
  kind!: string;

  @ApiProperty({ example: 'industry', description: '规范属性名（industry/region/employee_count/...）' })
  @IsString()
  field!: string;

  @ApiProperty({ enum: OPERATORS })
  @IsIn(OPERATORS)
  operator!: string;

  @ApiProperty({ description: '操作数：标量或数组', oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'array', items: {} }], example: ['automotive', 'aerospace'] })
  @IsDefined()
  value!: unknown;

  @ApiPropertyOptional({ default: 1, minimum: 0, description: 'NICE_TO_HAVE 计分权重（≥0；排除语义用 EXCLUSION 规则表达，负权重会静默污染归一化分母）' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  weight?: number;

  @ApiPropertyOptional({ description: '规则依据（推断透明）' })
  @IsOptional()
  @IsString()
  rationale?: string;
}

export class UpdateRuleDto {
  @ApiPropertyOptional({ enum: KINDS })
  @IsOptional()
  @IsIn(KINDS)
  kind?: string;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  field?: string;

  @ApiPropertyOptional({ enum: OPERATORS })
  @IsOptional()
  @IsIn(OPERATORS)
  operator?: string;

  @ApiPropertyOptional({ description: '操作数：标量或数组', oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'array', items: {} }] })
  @IsOptional()
  value?: unknown;

  @ApiPropertyOptional({ minimum: 0, description: 'NICE_TO_HAVE 计分权重（≥0）' })
  @IsOptional()
  @IsNumber()
  @Min(0)
  weight?: number;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  rationale?: string;
}

export class RuleDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) icpId!: string;
  @ApiProperty({ enum: KINDS }) kind!: string;
  @ApiProperty() field!: string;
  @ApiProperty({ enum: OPERATORS }) operator!: string;
  @ApiProperty({ description: '操作数：标量或数组', oneOf: [{ type: 'string' }, { type: 'number' }, { type: 'boolean' }, { type: 'array', items: {} }] }) value!: unknown;
  @ApiProperty() weight!: number;
  @ApiProperty({ type: String, nullable: true }) rationale!: string | null;
  @ApiProperty() version!: number;

  static from(r: {
    id: string;
    icpId: string;
    kind: string;
    field: string;
    operator: string;
    value: unknown;
    weight: number;
    rationale: string | null;
    version: number;
  }): RuleDto {
    return {
      id: r.id,
      icpId: r.icpId,
      kind: r.kind,
      field: r.field,
      operator: r.operator,
      value: r.value,
      weight: r.weight,
      rationale: r.rationale,
      version: r.version,
    };
  }
}

// ── Backtest（LED-004）──────────────────────────────────────────────────────

export class BacktestSampleDto {
  @ApiProperty({ example: 'Muster Metallbau GmbH' })
  @IsString()
  name!: string;

  @ApiPropertyOptional({ example: 'muster-metallbau.de' })
  @IsOptional()
  @IsString()
  domain?: string;

  @ApiProperty({
    type: 'object',
    additionalProperties: true,
    description: '已知的公司属性（industry/region/employee_count/...），规则据此确定性评估',
    example: { industry: 'metal fabrication', country: 'DE', employee_count: 120 },
  })
  @IsObject()
  attributes!: Record<string, unknown>;

  @ApiProperty({ enum: ['match', 'exclude'], description: '期望结果：已知客户=match，已知不合适=exclude' })
  @IsIn(['match', 'exclude'])
  expected!: 'match' | 'exclude';
}

export class RunBacktestDto {
  @ApiProperty({ type: [BacktestSampleDto], minItems: 1, maxItems: 200 })
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ValidateNested({ each: true })
  @Type(() => BacktestSampleDto)
  samples!: BacktestSampleDto[];
}

export class BacktestDto {
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) icpId!: string;
  @ApiProperty({ type: 'array', items: { type: 'object', additionalProperties: true }, description: '逐样例判定：verdict(match/exclude/no_match/review) + 每条规则的评估' })
  results!: unknown;
  @ApiProperty({ type: 'object', additionalProperties: true, description: 'matchHitRate / excludeCatchRate / unknownFieldRate / recommendation' })
  metrics!: unknown;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;

  static from(b: { id: string; icpId: string; results: unknown; metrics: unknown; createdAt: Date }): BacktestDto {
    return {
      id: b.id,
      icpId: b.icpId,
      results: b.results,
      metrics: b.metrics,
      createdAt: b.createdAt.toISOString(),
    };
  }
}

// ── Query Plan（LED-005）────────────────────────────────────────────────────

export class QueryPlanScopeSummaryDto {
  @ApiProperty({ format: 'uuid' }) sellerCompanyId!: string;
  @ApiProperty({ type: [String], description: '确认时仍有效的画像产品。旧画像未限定产品时为空。' })
  confirmedProducts!: string[];
  @ApiPropertyOptional(confirmedRequirementsSchema) productRequirements?: ConfirmedProductRequirement[];
  @ApiProperty({ type: [String], description: '从计划查询的国家或地区字段可识别的市场（ISO 3166-1 alpha-2）。' })
  markets!: string[];
  @ApiProperty() icpVersion!: number;
  @ApiProperty() planVersion!: number;
  @ApiProperty({ type: [String], nullable: true, description: '画像限定的买家角色。未开启限定时为 null。' })
  buyerRoleLimit!: string[] | null;
  @ApiProperty({ description: '确认计划中记录的首轮查询条数。' })
  initialQueryCount!: number;
  @ApiProperty({ type: Object, nullable: true, description: '未随计划记录追查范围时返回 null。' })
  followUpScope!: null;
  @ApiProperty({ type: Number, nullable: true, description: '计划记录的费用估算（美分）。null 表示未知，估算不授予花费权限。' })
  estimatedCostCents!: number | null;
}

export class QueryPlanDto {
  @ApiProperty({ ...optionalVerticalPack, nullable: true }) verticalPackSnapshot?: unknown;
  @ApiProperty({ format: 'uuid' }) id!: string;
  @ApiProperty({ format: 'uuid' }) icpId!: string;
  @ApiProperty({ enum: ['DRAFT', 'READY', 'EXECUTED'] }) status!: string;
  @ApiProperty({ type: 'array', items: { type: 'object', additionalProperties: true }, description: '有序查询列表：source_class + filters + keywords + rationale + priority' })
  queries!: unknown;
  @ApiProperty({ type: Number, nullable: true }) estimatedVolume!: number | null;
  @ApiProperty() version!: number;
  @ApiProperty({ format: 'date-time' }) createdAt!: string;
  @ApiPropertyOptional({ type: QueryPlanScopeSummaryDto, description: '确认成功时按同一事务所见返回的业务范围。' })
  scopeSummary?: QueryPlanScopeSummaryDto;

  static from(p: {
    id: string;
    icpId: string;
    status: string;
    queries: unknown;
    estimatedVolume: number | null;
    version: number;
    createdAt: Date;
    verticalPackSnapshot?: unknown;
    scopeSummary?: QueryPlanScopeSummaryDto;
  }): QueryPlanDto {
    return {
      id: p.id,
      icpId: p.icpId,
      status: p.status,
      queries: p.queries,
      verticalPackSnapshot: p.verticalPackSnapshot ?? null,
      estimatedVolume: p.estimatedVolume,
      version: p.version,
      createdAt: p.createdAt.toISOString(),
      ...(p.scopeSummary ? { scopeSummary: p.scopeSummary } : {}),
    };
  }
}

// ── ICP 编辑 ────────────────────────────────────────────────────────────────

export class UpdateIcpDto {
  // Keep the global whitelist from silently accepting an attempted reassignment.
  @Equals(undefined, { message: 'productRequirements 只能在生成画像时指定' })
  productRequirements?: never;

  @ApiPropertyOptional()
  @IsOptional()
  @IsString()
  name?: string;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true, description: '目标公司属性' })
  @IsOptional()
  @IsObject()
  companyAttributes?: Record<string, unknown>;

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  painPoints?: string[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  triggerSignals?: string[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  exclusions?: string[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  valueProps?: string[];

  @ApiPropertyOptional({ type: [String] })
  @IsOptional()
  @IsArray()
  @IsString({ each: true })
  @Matches(/\S/u, { each: true })
  targetMarkets?: string[];

  @ApiPropertyOptional({ description: '乐观锁：当前版本号' })
  @IsOptional()
  @IsNumber()
  expectedVersion?: number;
}

export class ConfirmScopeDto {
  @ApiProperty({ enum: ['confirm', 'reconfirm'] })
  @IsIn(['confirm', 'reconfirm']) action!: 'confirm' | 'reconfirm';
  @ApiProperty({ minimum: 1, maximum: 2147483646 })
  @IsInt() @Min(1) @Max(2147483646) expectedVersion!: number;
  @ApiProperty({ pattern: '^[0-9a-f]{64}$' })
  @Matches(/^[0-9a-f]{64}$/) seenScopeDigest!: string;
  @ApiProperty({ format: 'uuid' })
  @IsUUID() confirmationAttemptId!: string;
  @ApiPropertyOptional({ format: 'uuid', description: 'SaaS 内部生成的 UUIDv4，仅用于核对原确认，不授予执行权限。' })
  @ValidateIf((_object, value) => value !== undefined)
  @IsUUID('4') employeeEvidenceRef?: string;
}

export class ConfirmationSummaryDto {
  @ApiProperty(optionalVerticalPack) verticalPackSnapshot?: unknown;
  @ApiProperty({ format: 'uuid' }) sellerCompanyId!: string;
  @ApiProperty({ type: [String] }) confirmedProducts!: string[];
  @ApiPropertyOptional(confirmedRequirementsSchema) productRequirements?: ConfirmedProductRequirement[];
  @ApiProperty({ type: [String] }) markets!: string[];
  @ApiProperty({ type: [String] }) sources!: string[];
  @ApiProperty({ type: [String], nullable: true }) buyerRoleLimit!: string[] | null;
  @ApiProperty() queryCount!: number;
  @ApiProperty() ruleCount!: number;
  @ApiProperty() exclusionCount!: number;
  @ApiProperty({ type: Number, nullable: true }) estimatedVolume!: number | null;
  @ApiProperty({ type: Number, nullable: true, description: '估价不授予支出权限' }) estimatedCostCents!: number | null;
}

export class CurrentConfirmationDto {
  @ApiProperty({ enum: ['NONE', 'REDACTED', 'LEGACY_V1', 'STALE', 'VALID'] }) state!: string;
  @ApiPropertyOptional({ format: 'uuid' }) confirmationId?: string;
  @ApiPropertyOptional() confirmedVersion?: number;
  @ApiPropertyOptional({ format: 'date-time' }) confirmedAt?: string;
  @ApiPropertyOptional({ type: ConfirmationSummaryDto }) summary?: ConfirmationSummaryDto;
  @ApiPropertyOptional() invalidationReason?: string;
  @ApiPropertyOptional({ enum: ['READY', 'DEGRADED', 'UNAVAILABLE', 'INVENTORY_UNKNOWN'] }) availability?: string;
  @ApiPropertyOptional({ type: [String] }) sourceDegradations?: string[];
  @ApiPropertyOptional({ type: [String] }) missingMarkets?: string[];
  @ApiPropertyOptional({ type: [String] }) missingSources?: string[];
}

export class ConfirmationPreviewDto {
  @ApiPropertyOptional({ type: CurrentConfirmationDto }) currentConfirmation?: CurrentConfirmationDto;
  @ApiProperty({ format: 'uuid' }) planId!: string;
  @ApiProperty() status!: string;
  @ApiProperty() planVersion!: number;
  @ApiProperty() seenScopeDigest!: string;
  @ApiProperty() canConfirm!: boolean;
  @ApiProperty() canExecute!: boolean;
  @ApiProperty({ type: ConfirmationSummaryDto }) summary!: ConfirmationSummaryDto;
}

export class ConfirmationReceiptDto {
  @ApiProperty({ format: 'uuid' }) confirmationId!: string;
  @ApiProperty({ format: 'uuid' }) planId!: string;
  @ApiProperty({ format: 'uuid' }) confirmationAttemptId!: string;
  @ApiProperty() expectedVersion!: number;
  @ApiProperty() confirmedVersion!: number;
  @ApiProperty() status!: string;
  @ApiProperty({ format: 'date-time' }) confirmedAt!: string;
  @ApiProperty() seenScopeDigest!: string;
  @ApiProperty({ type: ConfirmationSummaryDto }) summary!: ConfirmationSummaryDto;
}
