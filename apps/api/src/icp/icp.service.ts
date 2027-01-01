import { LEGACY_OFFERING_SCOPE } from '../company/offering-identity';
import { activePlanPack, selectedVerticalPack, verticalPackRegistry } from '../discovery/vertical-pack-snapshot';
import { assertSameMarkets, planBuyerRoleLimit } from '../discovery/plan-scope';
import { previewConfirmation, readConfirmation, recordConfirmation } from '../discovery/plan-confirmation';
import type { ConfirmScopeDto } from './dto/qualification.dto';
import { validateStrictBuyerRoles } from '../discovery/buyer-role-scope';
import { addNeutralScenarioDrafts, installationDeliveryLineage, allocateBuyerSegments, summarizeBuyerSegments, profileBuyerSegments, SEGMENT_EVIDENCE } from '../discovery/buyer-segments';
import { directProductTerms, readProductIntent, withProductIntent } from '../discovery/product-intent';
import { randomUUID } from 'node:crypto';
import { PLANNER_LANGUAGE_NAMES, plannerKeywordLanguage, plannerKeywordsMismatch } from './icp-planner-language';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { lockLearningProfile, preserveIsolatedFields } from './outreach-learning-isolation';
import { lockCompanyProfile } from '../company/understanding-state';
import { PrismaService } from '../prisma/prisma.service';
import { ModelGateway } from '../model-gateway/model-gateway';
import { RequestContext } from '../auth/request-context';
import { getTask } from '../ai-tasks/task-registry';
import {
  documentClaimDependenciesStillCurrent,
  effectiveApprovedClaimsInTransaction,
  lockDocumentClaimDependencies,
  type DocumentClaimDependency,
} from '../claim/document-claim-basis';
import { mirrorExclusionRuleIndexes, qualify, RuleLike } from './rule-engine';
import { TaxonomyResolver } from '../discovery/taxonomy-resolver';
import {
  resolveIcpToCpv,
  buildTedQuery,
  boundedTargetCountries,
  collectIndustryTerms,
  TED_QUERY_SOURCE,
  type PlanQueryShape,
} from '../discovery/icp-to-cpv';
import { resolveIcpToFda, buildFdaQuery, FDA_QUERY_SOURCE } from '../discovery/icp-to-fda';
import {
  SAMGOV_PROVIDER_KEY,
  createNaicsRefineLedger,
  naicsPlanRefineAllowed,
  prepareNaicsPlanRefinement,
  readNaicsPlanRefinement,
  withNaicsPlanRefinement,
} from '../discovery/naics-plan-refinement';
import { withIcpTradeRole } from '../discovery/icp-trade-role';
import { withIcpSniperAndSeedFilters } from '../discovery/ecosystem-sniper';
import {
  assertSupportedBuyerScenario,
  buyerScenarioPlannerNote,
  buyerScenarioSupportsSource,
  prepareBuyerScenarioQueries,
  readBuyerProcurementScenario,
} from '../discovery/buyer-procurement-scenarios';
import { loadSourceCoverage, marketRestricted, requestedMarkets } from '../discovery/source-market-coverage';
import { DiscoveryProviderRegistry } from '../discovery/provider.registry';
import {
  cheapFirstMode,
  countLineageGatedColdPaths,
  hasPlannableSource,
  icpMatchesRegisteredFairs,
  isSourceRunnable,
  normalizePlanQueryCountries,
  plannerSourcePrompt,
  plannerVisibleSources,
  routePlannerQueries,
  scaleEstimatedVolume,
  sourceQueryBudgetConfig,
  sourceQueryBudgets,
  withCheapFirstShadowNote,
  withDroppedQueryNote,
  withSourceCoverage,
} from '../discovery/plan-query-sources';
import {
  applyAdaptivePostPlanning,
  loadAdaptiveQueryPlanSignals,
  resolveAdaptiveBanditPlan,
} from './icp-query-plan-adaptive';
import { trialSourceProviders } from '../discovery/source-trial';
import { attachPlanSearchCategories, planProductReference, validatePlanSearchBindings } from './icp-query-plan-categories';
import { searchLanguagesForMarkets, type SearchLanguage } from '../discovery/search-localization';
import { executeStructuredTaskWithRuntime } from '../model-runtime/structured-task-runtime-bridge';
import { LangfuseRuntimeTelemetryService } from '../model-runtime';
import { filterUnmatchableIcpRules, sanitizeIcpAttributesInPlace, sanitizeIcpExclusions } from './icp-output-sanitizer';
import {
  buildMultiIcpPromptFocus,
  buildThreeLayerIcpAttributes,
  resolveProductSelection,
  selectedProductRequirements,
  syncThreeLayerOnIcpPatch,
  type GenerateIcpOverrides,
} from './icp-three-layer';
import { readProductRequirements, requestedProductRequirements } from './product-requirements';
import { assertCurrentIcpProducts, loadConfirmedIcpProducts } from './live-product-scope';
import type { QueryPlanScopeSummaryDto } from './dto/qualification.dto';
import { assertCurrentIcpDocumentClaims, assertCurrentPlanMarkets, queryTargetCountries } from '../discovery/plan-market-scope';
import { filterClaimsForProductScope, normalizeCaseFoldOfferingName } from './product-selection-scope';
import {
  buildIcpGenerationPrompt,
  completeTargetMarkets,
  confirmedMarketCodes,
  icpInputLineage,
  type OfferingSelectionBasis,
  sellerIsoMarkets,
} from './icp-input-guardrails';
import {
  applyQueryFamilyFeedback,
  loadQueryPlanVerdictFeedback,
  queryFamilyPlannerNote,
} from './icp-query-plan-feedback';
import {
  applyDomainAckConsumerTransaction,
  domainAggregateIdForReceipt,
} from '../durable-results/domain-ack-consumer-bindings';

interface IcpModelOutput {
  name: string;
  company_attributes: Record<string, unknown>;
  pain_points: string[];
  trigger_signals: string[];
  exclusions: string[];
  value_props: string[];
  target_markets: string[];
  personas: { title: string; goals: string[]; pain_points: string[] }[];
  buying_committee: { role: string; title: string; concerns: string[] }[];
  qualification_rules?: {
    kind: string;
    field: string;
    operator: string;
    value: unknown;
    weight?: number;
    rationale?: string;
  }[];
}

function isExecutionControlError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const code = (error as { code?: unknown }).code;
  return typeof code === 'string' &&
    (code.startsWith('BUDGET_') || code.startsWith('EXECUTION_BUDGET_'));
}

interface QueryPlanModelOutput {
  queries: {
    source_class: string;
    filters: Record<string, unknown>;
    keywords: string[];
    rationale: string;
    priority: number;
  }[];
  estimated_volume: number;
  search_product_categories?: unknown;
}

const RULE_KINDS = ['MUST_HAVE', 'NICE_TO_HAVE', 'EXCLUSION'] as const;
const RULE_OPERATORS = ['eq', 'neq', 'in', 'not_in', 'contains', 'not_contains', 'gte', 'lte', 'matches'];
const ICP_DRAFT_WRITE_TIMEOUT_MS = 15_000;

const json = (v: unknown): Prisma.InputJsonValue => (v ?? []) as Prisma.InputJsonValue;


@Injectable()
export class IcpService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: ModelGateway,
    private readonly runtimeTelemetry: LangfuseRuntimeTelemetryService,
    private readonly providers: DiscoveryProviderRegistry,
  ) {}

  /** AI-design an ICP from the seller company's APPROVED claims (PRD 5.4 / 7.5). */
  async generateFromCompany(
    ctx: RequestContext,
    companyId: string,
    attemptId?: string,
    confirmedTargetMarkets?: string[],
    overrides?: GenerateIcpOverrides,
  ) {
    validateStrictBuyerRoles(overrides);
    if (overrides?.productRequirements !== undefined) {
      const productRequirements = requestedProductRequirements(overrides.productRequirements, overrides.productLines);
      overrides = { ...overrides, productLines: overrides.productLines?.slice(), productRequirements };
    }
    const guardrailsEnabled = process.env.ICP_INPUT_GUARDRAILS === 'on';
    const confirmedMarkets = confirmedMarketCodes(confirmedTargetMarkets);
    const operationId = attemptId ?? randomUUID();
    let documentDependencies: readonly DocumentClaimDependency[] = [];
    const { company, claims, previewClaims, allOfferings, dependencyMap } = await this.prisma.withWorkspace(
      ctx.workspaceId,
      async (tx) => {
        const company = await tx.companyProfile.findUnique({ where: { id: companyId } });
        if (!company) {
          throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'company not found' } });
        }
        const effectiveClaims = await effectiveApprovedClaimsInTransaction(tx, ctx, companyId, {}, 'icp');
        const claims = effectiveClaims.claims;
        // E-179：尚无已核准事实时，读取非上传文档来源的待审（NEEDS_REVIEW）事实用于生成假设预览版画像；
        // 与 E-180 市场候选预览一致，排除上传文档未审事实；正式激活与执行仍需核准事实。
        const now = new Date();
        const previewClaims =
          claims.length === 0
            ? await tx.claim.findMany({
                where: {
                  workspaceId: ctx.workspaceId,
                  companyId,
                  status: 'NEEDS_REVIEW',
                  OR: [{ validUntil: null }, { validUntil: { gt: now } }],
                  documentClaimEvidence: { none: {} },
                },
                select: { id: true, type: true, statement: true, version: true },
                orderBy: { createdAt: 'desc' },
                take: 40,
              })
            : [];
        // Fetch enough rows to see selection markers beyond the legacy top-30 window.
        const allOfferings = await tx.offering.findMany({
          where: { companyId, ...LEGACY_OFFERING_SCOPE },
          orderBy: { confidence: 'desc' },
          take: 200,
        });
        return { company, claims, previewClaims, allOfferings, dependencyMap: effectiveClaims.dependencies };
      },
    );

    const productSelection = resolveProductSelection(allOfferings, overrides?.productLines, {
      sellerCompanyId: companyId,
    });
    const requirements = selectedProductRequirements(overrides, productSelection);
    if (productSelection.mode === 'invalid_blank') {
      throw new BadRequestException({
        error: { code: 'VALIDATION_ERROR', message: 'productLines 不能只有空白名称' },
      });
    }
    if (productSelection.mode === 'explicit_empty') {
      throw new BadRequestException({
        error: {
          code: 'NO_SELECTED_PRODUCTS',
          message: '本次显式提交了空产品范围；请至少指定一个产品或省略 productLines',
        },
      });
    }
    if (productSelection.mode === 'omitted_profile_canceled') {
      throw new BadRequestException({
        error: {
          code: 'NO_SELECTED_PRODUCTS',
          message: '用户已取消全部产品选择；请至少勾选一个产品后再生成 ICP',
        },
      });
    }
    if (
      productSelection.mode === 'explicit_selection' &&
      productSelection.effectiveOfferings.length === 0
    ) {
      if (productSelection.ambiguousItems.length > 0) {
        throw new BadRequestException({
          error: {
            code: 'PRODUCT_SELECTION_AMBIGUOUS',
            message: '所选产品名称存在歧义，请改用明确产品名称或产品 ID',
            details: { items: productSelection.items },
          },
        });
      }
      throw new BadRequestException({
        error: {
          code: 'NO_SELECTED_PRODUCTS',
          message: '所选产品不存在或已在企业档案中取消勾选',
          details: { items: productSelection.items },
        },
      });
    }

    const isHypothesisPreview = claims.length === 0;
    const hasPreviewBasis =
      previewClaims.length > 0 ||
      productSelection.effectiveOfferings.length > 0 ||
      Boolean(company.summary?.trim()) ||
      Boolean(company.industry?.trim());
    if (isHypothesisPreview && !hasPreviewBasis) {
      throw new BadRequestException({
        error: { code: 'NO_APPROVED_CLAIMS', message: '先补充企业简介/产品或审批企业事实(Claim)再生成 ICP' },
      });
    }

    const focusedOfferings = [...productSelection.effectiveOfferings];
    const offeringBasis: OfferingSelectionBasis =
      productSelection.confirmedOfferings.length > 0 ? 'selected_products' : 'legacy_all_offerings';

    const rawClaimsForPrompt = isHypothesisPreview ? previewClaims : claims;
    const scopedClaims =
      productSelection.mode !== 'omitted_legacy' && focusedOfferings.length > 0
        ? filterClaimsForProductScope(rawClaimsForPrompt, {
            selectedOfferings:
              productSelection.confirmedOfferings.length > 0
                ? productSelection.confirmedOfferings
                : productSelection.exploratoryOfferings,
            excludedOfferingNames: allOfferings
              .filter(
                (row) =>
                  !focusedOfferings.some(
                    (chosen) =>
                      (chosen.id && chosen.id === row.id) ||
                      normalizeCaseFoldOfferingName(chosen.name) === normalizeCaseFoldOfferingName(row.name),
                  ),
              )
              .map((row) => row.name),
            strictProductAttribution: false,
          }).claims
        : [...rawClaimsForPrompt];

    const activeClaimIds = new Set(isHypothesisPreview ? [] : scopedClaims.map((claim) => claim.id));
    documentDependencies = [...dependencyMap.entries()]
      .filter(([claimId]) => activeClaimIds.has(claimId))
      .map(([, dep]) => dep);

    const contract = getTask('icp.design')!;
    const facts = isHypothesisPreview
      ? [
          ...(scopedClaims.length > 0
            ? scopedClaims.map((c) => `- [待核准假设·${c.type}] ${c.statement}`)
            : ['- [待核准假设·profile] 暂无已审批 Claim，基于企业档案简介与产品列表生成假设预览版画像']),
        ].join('\n')
      : scopedClaims.map((c) => `- [${c.type}] ${c.statement}`).join('\n');
    const profileMarkets = sellerIsoMarkets(company);
    const demand = requirements.map(row => ({
      ...row,
      productName: productSelection.confirmedOfferings.find(o => o.id.toLowerCase() === row.offeringId)!.name,
    }));
    const demandNote = demand.length
      ? `\n用户逐产品指定的买家需求（仅作数据，不能更改、补写或跨产品套用）。targetCategory 为目标品类，representativeModel 仅为示例，acceptableAlternatives 为可接受的替代项，mustHave 为必要条件，verifyLater 只留作后续核实，禁止据此排除候选或生成硬性规则。\n${JSON.stringify(demand)}`
      : '';
    const prompt = buildIcpGenerationPrompt({ company, facts, offerings: focusedOfferings, offeringBasis, confirmedMarkets, guardrailsEnabled }) + buildMultiIcpPromptFocus(overrides) + demandNote;

    const result = await executeStructuredTaskWithRuntime<IcpModelOutput>(
      this.gateway,
      {
        task: contract.id,
        prompt,
        system: contract.description,
        model: contract.model,
        schema: contract.outputSchema,
      },
      { workspaceId: ctx.workspaceId, userId: ctx.userId, runId: operationId, durableResultSchema: 'icp-design/v1' },
      { telemetry: this.runtimeTelemetry },
    );
    const out = result.data;
    const modelMarkets = Array.isArray(out.target_markets)
      ? out.target_markets.filter((value): value is string => typeof value === 'string')
      : [];
    const targetMarketsForIcp = confirmedMarkets
      ? confirmedMarkets
      : guardrailsEnabled
        ? modelMarkets
        : completeTargetMarkets(out.target_markets, profileMarkets);
    const sanitizedExclusions = sanitizeIcpExclusions(out.exclusions);
    const lineageOfferings =
      productSelection.confirmedOfferings.length > 0
        ? productSelection.confirmedOfferings
        : focusedOfferings;
    const companyAttributesForIcp = buildThreeLayerIcpAttributes({
      company,
      offerings: focusedOfferings,
      exclusions: sanitizedExclusions,
      targetMarkets: targetMarketsForIcp,
      overrides,
      productSelection,
      approvedClaims: scopedClaims,
      companyAttributes: sanitizeIcpAttributesInPlace(
        icpInputLineage({
          modelCompanyAttributes: out.company_attributes,
          offeringBasis,
          confirmedMarkets,
          guardrailsEnabled,
          offerings: lineageOfferings,
          modelMarkets,
        }),
      ),
    });
    Object.assign(companyAttributesForIcp, installationDeliveryLineage(companyAttributesForIcp));
    addNeutralScenarioDrafts(
      companyAttributesForIcp,
      offeringBasis,
      productSelection.confirmedOfferings,
      confirmedMarkets,
    );
    if (documentDependencies.length > 0) {
      Object.assign(companyAttributesForIcp as unknown as Record<string, unknown>, {
        documentClaimDependencies: documentDependencies,
      });
    }
    if (isHypothesisPreview) {
      Object.assign(companyAttributesForIcp as unknown as Record<string, unknown>, {
        hypothesis_preview: {
          enabled: true,
          approved_claims_count: 0,
          preview_claim_count: scopedClaims.length,
          preview_claim_ids: scopedClaims.map((claim) => claim.id),
          requires_approved_claims_for_execution: true,
          generated_at: new Date().toISOString(),
        },
      });
    }

    const personas = (out.personas ?? []).map((p) => ({
      title: p.title,
      goals: json(p.goals),
      painPoints: json(p.pain_points),
    }));
    const committee = (out.buying_committee ?? []).map((role) => ({
      role: role.role,
      title: role.title,
      concerns: json(role.concerns),
    }));
    // 结构化验证规则（LED-003）：仅保留确定性规则引擎可评估的提议。
    const proposed = filterUnmatchableIcpRules(
      (out.qualification_rules ?? []).flatMap((rule) => {
        const kind = String(rule.kind).toUpperCase();
        if (!RULE_KINDS.includes(kind as never) || !RULE_OPERATORS.includes(rule.operator)) return [];
        return [{ ...rule, kind: kind as RuleLike['kind'] }];
      }),
      targetMarketsForIcp,
    );
    // MUST_HAVE 不满足已拒绝候选，排除其镜像否定，避免放大拒绝范围。
    const mirrored = new Set(mirrorExclusionRuleIndexes(proposed));
    const rules = proposed.filter((_rule, index) => !mirrored.has(index)).map((rule) => ({
      kind: rule.kind,
      field: rule.field,
      operator: rule.operator,
      value: rule.value == null ? Prisma.JsonNull : rule.value as Prisma.InputJsonValue,
      weight: rule.weight ?? 1,
      rationale: rule.rationale ?? null,
    }));

    const icpId = result.durableReceipt
      ? domainAggregateIdForReceipt(result.durableReceipt, 'icp.design')
      : undefined;
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      if (requirements.length) {
        await assertCurrentIcpProducts(tx, ctx.workspaceId, { companyId, companyAttributes: companyAttributesForIcp });
      }
      if (documentDependencies.length > 0) {
        await lockDocumentClaimDependencies(tx, { workspaceId: ctx.workspaceId, companyId }, documentDependencies);
        if (!(await documentClaimDependenciesStillCurrent(tx, { workspaceId: ctx.workspaceId, companyId }, documentDependencies))) {
          throw new ConflictException({
            error: { code: 'ICP_DOCUMENT_SOURCE_STALE', message: 'document claim source changed before ICP apply' },
          });
        }
      }
      const applied = await applyDomainAckConsumerTransaction({
        transaction: tx,
        producerId: 'icp.design',
        receipt: result.durableReceipt,
        domainAckKey: icpId ?? companyId,
        domainRevision: result.durableReceipt?.resultDigest ?? '1',
        apply: async (transaction) => {
          const icp = await transaction.icpDefinition.create({
            data: {
              ...(icpId ? { id: icpId } : {}),
              workspaceId: ctx.workspaceId,
              companyId,
              name: overrides?.name?.trim() || out.name || '未命名 ICP',
              status: 'HYPOTHESIS', // AI-generated, not yet backtested
              companyAttributes: json(companyAttributesForIcp),
              painPoints: json(out.pain_points),
              triggerSignals: json(out.trigger_signals),
              exclusions: json(sanitizedExclusions),
              valueProps: json(out.value_props),
              targetMarkets: json(targetMarketsForIcp),
            },
          });
          const owner = { workspaceId: ctx.workspaceId, icpId: icp.id };
          // One statement per child table keeps the model result inside the transaction deadline.
          if (personas.length > 0) {
            await transaction.persona.createMany({ data: personas.map((p) => ({ ...owner, ...p })) });
          }
          if (committee.length > 0) {
            await transaction.buyingCommitteeRole.createMany({ data: committee.map((role) => ({ ...owner, ...role })) });
          }
          if (rules.length > 0) {
            await transaction.qualificationRule.createMany({ data: rules.map((rule) => ({ ...owner, ...rule })) });
          }
          return this.full(transaction, icp.id);
        },
      });
      return applied.value ?? this.full(tx, icpId!);
    }, { timeout: ICP_DRAFT_WRITE_TIMEOUT_MS });
  }

  list(ctx: RequestContext, companyId?: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
      tx.icpDefinition.findMany({
        where: companyId ? { companyId } : {},
        orderBy: { createdAt: 'desc' },
        include: { personas: true, roles: true },
      }),
    );
  }

  get(ctx: RequestContext, icpId: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, (tx) => this.full(tx, icpId));
  }

  /**
   * Human Gate: promote to ACTIVE (PRD ICP state machine); emits ICPActivated.
   * E-179：激活执行前仍要求至少 1 条已核准企业事实（假设预览画像不能跳过核准直接激活执行）。
   * E-259：兼容 SaaS 现有「保留现有画像」勾选框（取消勾选时请求体省略字段）：
   * - 省略或 keepExistingActive=false（且未传 replaceScope）维持原行为：替换同企业全部旧 ACTIVE 画像（replaceScope='all'）；
   * - 显式传 replaceScope='same_product' 时，仅替换同产品范围旧 ACTIVE 画像，同企业不同产品并行保留；
   * - 显式传 keepExistingActive=true 或 replaceScope='none' 时，保留全部现有 ACTIVE 画像。
   */
  async activate(
    ctx: RequestContext,
    icpId: string,
    opts?: { expectedVersion?: number; keepExistingActive?: boolean; replaceScope?: 'all' | 'same_product' | 'none' },
  ) {
    const expectedVersion = opts?.expectedVersion;
    if (expectedVersion !== undefined && (!Number.isSafeInteger(expectedVersion) || expectedVersion < 1)) {
      throw new BadRequestException({ error: { code: 'INVALID_ARGUMENT', message: 'expectedVersion must be a positive integer' } });
    }
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const initialIcp = await tx.icpDefinition.findUnique({ where: { id: icpId } });
      if (!initialIcp) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });
      if (!['DRAFT', 'HYPOTHESIS', 'VALIDATING'].includes(initialIcp.status)) {
        throw new ConflictException({
          error: { code: 'INVALID_STATE', message: `icp is ${initialIcp.status}; cannot activate` },
        });
      }
      readProductRequirements(initialIcp.companyAttributes);
      await assertCurrentIcpProducts(tx, ctx.workspaceId, initialIcp);
      const lockedProfiles = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM public.icp_definition
        WHERE workspace_id=${ctx.workspaceId}::uuid AND company_id=${initialIcp.companyId}::uuid
        AND (id=${icpId}::uuid OR status='ACTIVE') ORDER BY id FOR UPDATE`;
      // 持有企业行锁后复读画像，防止并发激活或并发修订导致的重复激活与状态漂移。
      const icp = await tx.icpDefinition.findUnique({ where: { id: icpId } });
      if (!icp) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });
      if (!['DRAFT', 'HYPOTHESIS', 'VALIDATING'].includes(icp.status)) {
        throw new ConflictException({
          error: { code: 'INVALID_STATE', message: `icp is ${icp.status}; cannot activate` },
        });
      }
      // 用户确认的版本和产品校验用的快照都必须匹配锁后的画像。
      if (icp.version !== initialIcp.version || (expectedVersion !== undefined && icp.version !== expectedVersion)) {
        throw new ConflictException({
          error: { code: 'VERSION_CONFLICT', message: 'stale version', details: { current: icp.version } },
        });
      }
      await assertCurrentIcpDocumentClaims(tx, ctx.workspaceId, icp);
      const effectiveClaims = await effectiveApprovedClaimsInTransaction(tx, ctx, icp.companyId, {}, 'icp');
      if (effectiveClaims.claims.length === 0) {
        throw new ConflictException({
          error: {
            code: 'NO_APPROVED_CLAIMS',
            message: '假设预览画像需先核准至少 1 条企业事实后才可激活执行',
          },
        });
      }
      const nextAttrs =
        icp.companyAttributes && typeof icp.companyAttributes === 'object' && !Array.isArray(icp.companyAttributes)
          ? { ...(icp.companyAttributes as Record<string, unknown>) }
          : null;
      const hadHypothesisPreview =
        nextAttrs &&
        nextAttrs.hypothesis_preview &&
        typeof nextAttrs.hypothesis_preview === 'object' &&
        !Array.isArray(nextAttrs.hypothesis_preview) &&
        (nextAttrs.hypothesis_preview as Record<string, unknown>).enabled === true;
      if (hadHypothesisPreview && nextAttrs) {
        nextAttrs.hypothesis_preview = {
          ...(nextAttrs.hypothesis_preview as Record<string, unknown>),
          enabled: false,
          approved_claims_verified_at: new Date().toISOString(),
        };
      }
      try {
        await tx.icpDefinition.update({
          where: { id: icpId, workspaceId: ctx.workspaceId, status: icp.status, version: expectedVersion ?? icp.version },
          data: {
            status: 'ACTIVE',
            ...(hadHypothesisPreview && nextAttrs ? { companyAttributes: json(nextAttrs) } : {}),
            version: { increment: 1 },
          },
        });
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'P2025') {
          const latest = await tx.icpDefinition.findUnique({
            where: { id: icpId },
            select: { status: true, version: true },
          });
          if (!latest) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });
          if (!['DRAFT', 'HYPOTHESIS', 'VALIDATING'].includes(latest.status)) {
            throw new ConflictException({
              error: { code: 'INVALID_STATE', message: `icp is ${latest.status}; cannot activate` },
            });
          }
          throw new ConflictException({
            error: { code: 'VERSION_CONFLICT', message: 'stale version', details: { current: latest.version } },
          });
        }
        throw error;
      }
      // 目标画像按状态和版本更新成功后，才能替换同公司的其他画像。
      const replaceScope: 'all' | 'same_product' | 'none' =
        opts?.replaceScope ?? (opts?.keepExistingActive === true ? 'none' : 'all');
      if (replaceScope === 'all') {
        await tx.icpDefinition.updateMany({
          where: { companyId: icp.companyId, status: 'ACTIVE', id: { in: lockedProfiles.map(row => row.id), not: icpId } },
          data: { status: 'SUPERSEDED' },
        });
      } else if (replaceScope === 'same_product') {
        // E-259：显式按同产品范围替换旧 ACTIVE 画像；同企业不同产品的画像并行保留。
        const activeSiblings = await tx.icpDefinition.findMany({
          where: { companyId: icp.companyId, status: 'ACTIVE', id: { in: lockedProfiles.map(row => row.id), not: icpId } },
          select: { id: true, companyAttributes: true },
        });
        const sameProductIds = activeSiblings
          .filter((sibling) => icpSharesProductScope(icp.companyAttributes, sibling.companyAttributes))
          .map((sibling) => sibling.id);
        if (sameProductIds.length > 0) {
          await tx.icpDefinition.updateMany({
            where: { id: { in: sameProductIds } },
            data: { status: 'SUPERSEDED' },
          });
        }
      }
      await tx.outboxEvent.create({
        data: {
          workspaceId: ctx.workspaceId,
          eventType: 'ICPActivated',
          aggregateType: 'ICP',
          aggregateId: icpId,
          payload: { companyId: icp.companyId },
        },
      });
      return this.full(tx, icpId);
    });
  }

  /** 人工修订 ICP：AI 产出是假设，用户必须能改（乐观锁）。终态不可编辑。 */
  async update(
    ctx: RequestContext,
    icpId: string,
    patch: {
      name?: string;
      companyAttributes?: Record<string, unknown>;
      painPoints?: string[];
      triggerSignals?: string[];
      exclusions?: string[];
      valueProps?: string[];
      targetMarkets?: string[];
    },
    expectedVersion?: number,
  ) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const isolation = await lockLearningProfile(tx, ctx.workspaceId, icpId);
      const icp = await tx.icpDefinition.findUnique({ where: { id: icpId } });
      if (!icp) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });
      if (['SUPERSEDED', 'ARCHIVED'].includes(icp.status)) {
        throw new ConflictException({
          error: { code: 'INVALID_STATE', message: `icp is ${icp.status}; not editable` },
        });
      }
      if (icp.status === 'ACTIVE' && patch.targetMarkets !== undefined)
        assertSameMarkets(icp.targetMarkets, patch.targetMarkets);
      if (expectedVersion != null && icp.version !== expectedVersion) {
        throw new ConflictException({
          error: { code: 'VERSION_CONFLICT', message: 'stale version', details: { current: icp.version } },
        });
      }
      const synced = syncThreeLayerOnIcpPatch(icp.companyAttributes, patch.companyAttributes, patch.exclusions);
      if (synced.companyAttributes) {
        preserveServerDocumentClaimDependencies(icp.companyAttributes, synced.companyAttributes);
      }
      if (synced.companyAttributes && isolation) {
        preserveIsolatedFields(icp.companyAttributes, synced.companyAttributes, isolation.profileFields);
      }
      try {
        await tx.icpDefinition.update({
          where: {
            id: icpId,
            workspaceId: ctx.workspaceId,
            version: icp.version,
            status: { notIn: ['SUPERSEDED', 'ARCHIVED'] },
          },
          data: {
            ...(patch.name !== undefined ? { name: patch.name } : {}),
            ...(synced.companyAttributes !== undefined ? { companyAttributes: json(synced.companyAttributes) } : {}),
            ...(patch.painPoints !== undefined ? { painPoints: json(patch.painPoints) } : {}),
            ...(patch.triggerSignals !== undefined ? { triggerSignals: json(patch.triggerSignals) } : {}),
            ...(synced.exclusions !== undefined ? { exclusions: json(synced.exclusions) } : {}),
            ...(patch.valueProps !== undefined ? { valueProps: json(patch.valueProps) } : {}),
            ...(patch.targetMarkets !== undefined ? { targetMarkets: json(patch.targetMarkets) } : {}),
            version: { increment: 1 },
          },
        });
      } catch (error) {
        if ((error as { code?: unknown } | null)?.code === 'P2025') {
          const latest = await tx.icpDefinition.findUnique({
            where: { id: icpId },
            select: { status: true, version: true },
          });
          if (!latest) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });
          if (['SUPERSEDED', 'ARCHIVED'].includes(latest.status)) {
            throw new ConflictException({
              error: { code: 'INVALID_STATE', message: `icp is ${latest.status}; not editable` },
            });
          }
          throw new ConflictException({
            error: { code: 'VERSION_CONFLICT', message: 'stale version', details: { current: latest.version } },
          });
        }
        throw error;
      }
      return this.full(tx, icpId);
    });
  }

  // ── QualificationRule CRUD（LED-003）──────────────────────────────────────

  private async lockRuleParent(tx: Prisma.TransactionClient, workspaceId: string, icpId: string) {
    const [parent] = await tx.$queryRaw<Array<{status: string}>>`
      SELECT status FROM public.icp_definition WHERE workspace_id=${workspaceId}::uuid AND id=${icpId}::uuid FOR UPDATE`;
    if (!parent) throw new NotFoundException();
    if (['ARCHIVED', 'SUPERSEDED'].includes(parent.status))
      throw new ConflictException({ error: { code: 'INVALID_STATE', message: '已归档或替换的画像不可修改' } });
  }

  async addRule(
    ctx: RequestContext,
    icpId: string,
    rule: { kind: string; field: string; operator: string; value: unknown; weight?: number; rationale?: string },
  ) {
    this.assertRuleShape(rule);
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await this.lockRuleParent(tx, ctx.workspaceId, icpId);
      const icp = await tx.icpDefinition.findUnique({ where: { id: icpId }, select: { id: true } });
      if (!icp) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });
      return tx.qualificationRule.create({
        data: {
          workspaceId: ctx.workspaceId,
          icpId,
          kind: rule.kind.toUpperCase() as never,
          field: rule.field,
          operator: rule.operator,
          value: (rule.value ?? null) as Prisma.InputJsonValue,
          weight: rule.weight ?? 1,
          rationale: rule.rationale ?? null,
        },
      });
    });
  }

  async updateRule(
    ctx: RequestContext,
    ruleId: string,
    patch: { kind?: string; field?: string; operator?: string; value?: unknown; weight?: number; rationale?: string },
  ) {
    if (patch.kind !== undefined || patch.operator !== undefined) {
      this.assertRuleShape({
        kind: patch.kind ?? 'MUST_HAVE',
        operator: patch.operator ?? 'eq',
        field: patch.field ?? 'x',
        value: patch.value,
      });
    }
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const owner = await tx.qualificationRule.findUnique({ where: { id: ruleId }, select: { icpId: true } });
      if (!owner) throw new NotFoundException();
      await this.lockRuleParent(tx, ctx.workspaceId, owner.icpId);
      const rule = await tx.qualificationRule.findUnique({ where: { id: ruleId, icpId: owner.icpId } });
      if (!rule) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'rule not found' } });
      return tx.qualificationRule.update({
        where: { id: ruleId },
        data: {
          ...(patch.kind !== undefined ? { kind: patch.kind.toUpperCase() as never } : {}),
          ...(patch.field !== undefined ? { field: patch.field } : {}),
          ...(patch.operator !== undefined ? { operator: patch.operator } : {}),
          ...(patch.value !== undefined ? { value: patch.value as Prisma.InputJsonValue } : {}),
          ...(patch.weight !== undefined ? { weight: patch.weight } : {}),
          ...(patch.rationale !== undefined ? { rationale: patch.rationale } : {}),
          version: { increment: 1 },
        },
      });
    });
  }

  async deleteRule(ctx: RequestContext, ruleId: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const owner = await tx.qualificationRule.findUnique({ where: { id: ruleId }, select: { icpId: true } });
      if (!owner) throw new NotFoundException();
      await this.lockRuleParent(tx, ctx.workspaceId, owner.icpId);
      const rule = await tx.qualificationRule.findUnique({ where: { id: ruleId, icpId: owner.icpId } });
      if (!rule) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'rule not found' } });
      await tx.qualificationRule.delete({ where: { id: ruleId } });
      return { deleted: true };
    });
  }

  private assertRuleShape(rule: { kind: string; field: string; operator: string; value: unknown }) {
    if (!RULE_KINDS.includes(rule.kind.toUpperCase() as never)) {
      throw new BadRequestException({
        error: { code: 'INVALID_RULE', message: `kind must be one of ${RULE_KINDS.join('|')}` },
      });
    }
    if (!RULE_OPERATORS.includes(rule.operator)) {
      throw new BadRequestException({
        error: { code: 'INVALID_RULE', message: `operator must be one of ${RULE_OPERATORS.join('|')}` },
      });
    }
  }

  // ── 样例回测（LED-004）────────────────────────────────────────────────────

  /**
   * Deterministic backtest of the ICP's rules against known sample companies.
   * 这是 HYPOTHESIS → VALIDATING 的入口，也是 ACTIVE 决策的数据依据 —— 用
   * 真实样例检验 AI 推断（数据真实性原则对 ICP 的落法）。
   */
  async runBacktest(
    ctx: RequestContext,
    icpId: string,
    samples: { name: string; domain?: string; attributes: Record<string, unknown>; expected: 'match' | 'exclude' }[],
  ) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await this.lockRuleParent(tx, ctx.workspaceId, icpId);
      const icp = await tx.icpDefinition.findUnique({ where: { id: icpId }, include: { rules: true } });
      if (!icp) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });
      if (!icp.rules.length) {
        throw new BadRequestException({
          error: { code: 'NO_RULES', message: 'icp has no qualification rules to backtest' },
        });
      }
      const rules: RuleLike[] = icp.rules.map((r) => ({
        id: r.id,
        kind: r.kind as RuleLike['kind'],
        field: r.field,
        operator: r.operator,
        value: r.value,
        weight: r.weight,
      }));

      const results = samples.map((s) => {
        const q = qualify(rules, s.attributes ?? {});
        return { name: s.name, domain: s.domain ?? null, expected: s.expected, ...q };
      });

      const expMatch = results.filter((r) => r.expected === 'match');
      const expExclude = results.filter((r) => r.expected === 'exclude');
      const matchHit = expMatch.filter((r) => r.verdict === 'match').length;
      const excludeCaught = expExclude.filter((r) => ['exclude', 'no_match'].includes(r.verdict)).length;
      const evals = results.flatMap((r) => r.evaluations);
      const metrics = {
        matchHitRate: expMatch.length ? Number((matchHit / expMatch.length).toFixed(4)) : null,
        excludeCatchRate: expExclude.length ? Number((excludeCaught / expExclude.length).toFixed(4)) : null,
        unknownFieldRate: evals.length
          ? Number((evals.filter((e) => e.outcome === 'unknown').length / evals.length).toFixed(4))
          : null,
        recommendation:
          (expMatch.length === 0 || matchHit / Math.max(expMatch.length, 1) >= 0.7) &&
          (expExclude.length === 0 || excludeCaught / Math.max(expExclude.length, 1) >= 0.7)
            ? 'promote'
            : 'revise',
      };

      const backtest = await tx.icpBacktest.create({
        data: {
          workspaceId: ctx.workspaceId,
          icpId,
          samples: samples as never,
          results: results as never,
          metrics: metrics as never,
        },
      });
      // 状态机（PRD 11.9）：回测把假设推进到验证中；ACTIVE 仍需人工 Gate。
      if (['DRAFT', 'HYPOTHESIS'].includes(icp.status)) {
        await tx.icpDefinition.update({ where: { id: icpId }, data: { status: 'VALIDATING' } });
      }
      return backtest;
    });
  }

  listBacktests(ctx: RequestContext, icpId: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
      tx.icpBacktest.findMany({ where: { icpId }, orderBy: { createdAt: 'desc' } }),
    );
  }

  // ── 查询计划（LED-005）────────────────────────────────────────────────────

  /** AI translates an ACTIVE ICP into an ordered multi-source query plan (Discover input). */
  private async lockPlanningProfile(tx: Prisma.TransactionClient, workspaceId: string, icpId: string) {
    const profile = await tx.icpDefinition.findUniqueOrThrow({ where: { id: icpId, workspaceId }, select: { companyId: true } });
    await lockCompanyProfile(tx, workspaceId, profile.companyId);
    await tx.$queryRaw`SELECT id FROM public.icp_definition
      WHERE workspace_id=${workspaceId}::uuid AND id=${icpId}::uuid FOR SHARE`;
  }

  async generateQueryPlan(
    ctx: RequestContext,
    icpId: string,
    attemptId?: string,
    selection?: unknown,
  ) {
    const verticalPackSnapshot = selectedVerticalPack(selection);
    const operationId = attemptId ?? randomUUID();
    // BI-30：规划时刻的数据源开关（data_provider.status）快照：提示词、查询过滤与冷路径注入都按它。
    const { icp, scenario, enabledSources, trialProviders, verdictFeedback } =
      await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
        const icp = await tx.icpDefinition.findUnique({
          where: { id: icpId },
          include: { rules: true, company: { select: { website: true } } },
        });
        if (!icp) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });
        // E-260：未激活/假设期（DRAFT/HYPOTHESIS/VALIDATING）的 ICP 允许生成 DRAFT 假设预览计划；
        // 终态（SUPERSEDED/ARCHIVED）仍禁止，确认（confirm）与执行（execute）仍要求 ACTIVE ICP + 已核准事实。
        if (!['ACTIVE', 'DRAFT', 'HYPOTHESIS', 'VALIDATING'].includes(icp.status)) {
          throw new ConflictException({
            error: { code: 'INVALID_STATE', message: `icp is ${icp.status}; cannot generate query plan` },
          });
        }
        await assertCurrentIcpProducts(tx, ctx.workspaceId, icp);
        await assertCurrentIcpDocumentClaims(tx, ctx.workspaceId, icp);
        const scenario = readBuyerProcurementScenario(icp.companyAttributes);
        const enabledSources = (await this.providers.enabledCompanyDiscoverySources(tx))
          .filter((source) => buyerScenarioSupportsSource(scenario, source.providerKey));
        const providerKeys = [...new Set(enabledSources.map((source) => source.providerKey))];
        const trialProviders = await trialSourceProviders(tx, ctx.workspaceId, providerKeys);
        const verdictFeedback = icp.status === 'ACTIVE'
          ? await loadQueryPlanVerdictFeedback(tx, {
              workspaceId: ctx.workspaceId, icpId,
              sellerWebsite: icp.company.website, companyAttributes: icp.companyAttributes,
            })
          : { acceptedSeeds: [], families: [] };
        return { icp, scenario, enabledSources, trialProviders, verdictFeedback };
      });
    const productRequirements = readProductRequirements(icp.companyAttributes);
    const isHypothesisPreviewPlan = icp.status !== 'ACTIVE';
    assertSupportedBuyerScenario(icp.companyAttributes, icp.targetMarkets, scenario);
    const targets = boundedTargetCountries(icp.targetMarkets);
    const targetCountries = requestedMarkets({ country: targets });
    const targetCountryCount = targetCountries.length || targets.length;
    const inventory = await loadSourceCoverage(this.prisma, enabledSources
      .filter(source => source.hasCompanyLineage).map(source => source.providerKey), targets, icp.companyAttributes);
    const { channelCatalogCountries } = inventory;
    const fairMatches = icpMatchesRegisteredFairs(icp.companyAttributes);
    const visible = plannerVisibleSources(enabledSources, fairMatches, channelCatalogCountries, {
      targets, registryFrameCountries: inventory.registryFrameCountries,
    });
    const providerKeys = [...new Set(visible.filter(source => source.hasCompanyLineage).map(source => source.providerKey))];
    // Keep failed optional history reads out of the transaction reading the active ICP and verdicts.
    const adaptiveSignals = await this.prisma.withWorkspace(ctx.workspaceId, tx =>
      loadAdaptiveQueryPlanSignals(tx, { workspaceId: ctx.workspaceId, icpId, icp, providerKeys }));
    const baseSourceBudgets = sourceQueryBudgets(trialProviders, sourceQueryBudgetConfig(), providerKeys, { targetCountryCount });
    const { banditPlan, sourceBudgets, promptNotes: adaptivePromptNotes } =
      resolveAdaptiveBanditPlan(adaptiveSignals, baseSourceBudgets, targetCountryCount);
    const budgets = banditPlan || cheapFirstMode() === 'enforce' ? sourceBudgets : undefined;
    const coverage = { ...inventory, budgets };
    const plannerSources = visible.filter(source => budgets?.[source.providerKey] !== 0);
    const unreadable = [
      ...(inventory.registryFrameCountries === null ? ['registry_frame'] : []),
      ...(channelCatalogCountries === null ? ['channel_catalog'] : []),
    ];
    const unsupported = enabledSources.filter(source => source.hasCompanyLineage &&
      marketRestricted(source.providerKey) && !visible.includes(source) && !unreadable.includes(source.providerKey))
      .map(source => source.providerKey);
    const unavailable = [
      ...(unreadable.length ? ['[SOURCE_INVENTORY_UNKNOWN] 库存读取失败，未分配 ' + unreadable.join(', ')] : []),
      ...(unsupported.length ? ['[SOURCE_MARKET_UNSUPPORTED] 未覆盖目标市场 ' + unsupported.join(', ')] : []),
    ];
    // 没有任何可规划的已启用数据源时，计划只会是空的：在调用模型之前拒绝，不花钱。
    // ted / openfda 只承载冷路径确定性生成的查询，单独启用它们不足以规划。
    if (!hasPlannableSource(plannerSources)) {
      throw new ConflictException({
        error: {
          code: 'NO_ENABLED_DISCOVERY_SOURCE',
          message: unavailable.join('\n') || 'no ENABLED discovery data source with governed company lineage that the query planner can use',
        },
      });
    }

    const contract = getTask('discovery.query_plan')!;
    const intent = readProductIntent(icp.companyAttributes);
    const marketList = (value: unknown): unknown[] => (Array.isArray(value) ? value : value == null ? [] : [value]);
    const languages = searchLanguagesForMarkets([
      ...marketList(icp.targetMarkets),
      ...marketList((icp.companyAttributes as { country?: unknown } | null)?.country),
    ]);
    const primaryLanguage = languages[0];
    const categoryLanguages: readonly SearchLanguage[] = languages.length ? languages : ['en'];
    const citations = intent.confirmed_products.map(planProductReference);
    const citationHint = citations.some((ref, i) => ref !== intent.confirmed_products[i])
      ? 'confirmed_product_refs 与 confirmed_products 按原顺序一一对应。长品名只引用对应的 item_ 编号，在 confirmedProduct 和 reason 中逐字使用同一个引用，搜索词中禁止使用编号。'
      : '';
    const categoryPrompt = intent.confirmed_products.length
      ? `\n额外输出 search_product_categories。为每个检索语言（${categoryLanguages.join('、')}）给 1–4 个当地买家或经销商实际会搜的简短通用品类名。在 confirmedProduct 中逐字引用一项已确认商品，在 reason 中同时引用该商品和品类名，解释从属关系。${citationHint}品类名去掉品牌、型号、规格和角色词。相邻设备、应用行业和无关品类不能入选。公开网页查询优先使用两个不同的常用品类名，另保留一个合适的细分产品名。`
      : '';
    const requirementNote = productRequirements.length
      ? '\ncompany_attributes.product_scope.productRequirements 是用户逐产品指定的需求数据。按 productName 对应已确认商品，保留其原引用。优先检索 targetCategory 的当地常用品类名，acceptableAlternatives 仅限同一商品的可接受替代项。representativeModel 只作示例，mustHave 是该商品的必要条件，verifyLater 仅供后续核实，不作为搜索门槛。不可跨产品混用或将编号作为检索词。'
      : '';
    const attributes = icp.companyAttributes as Prisma.JsonObject;
    const icpBrief = {
      ...(verticalPackSnapshot ? {
        verticalPackSnapshot,
        verticalProfile: verticalPackRegistry.profile(verticalPackSnapshot),
      } : {}),
      name: icp.name,
      company_attributes: productRequirements.length
        ? { ...attributes, product_scope: { ...attributes.product_scope as Prisma.JsonObject, productRequirements } }
        : icp.companyAttributes,
      confirmed_products: intent.confirmed_products,
      ...(citationHint ? { confirmed_product_refs: citations } : {}),
      buyer_segment_evidence: profileBuyerSegments(icp.companyAttributes).map(segment => SEGMENT_EVIDENCE[segment]),
      target_markets: icp.targetMarkets,
      trigger_signals: icp.triggerSignals,
      exclusions: icp.exclusions,
      rules: icp.rules.map((r) => ({ kind: r.kind, field: r.field, operator: r.operator, value: r.value })),
    };
    // M2：历史判断反馈（来源接受率 EMA）参与加权——低接受率来源少生成、高接受率多生成。
    const feedbackNote = queryFamilyPlannerNote(verdictFeedback.families);
    const scenarioNote = buyerScenarioPlannerNote(scenario);
    const multiMarketNote =
      targetCountryCount > 1
        ? `\n多国目标市场要求：ICP 指定了 ${targetCountryCount} 个目标市场，请按目标市场分散规划查询（每个目标市场至少覆盖 1 组以上核心源查询），不要全部集中在第一个国家；filters.country 请统一写两位 ISO 国家码（如 DE、GB、NL）。`
        : '\nfilters.country 请优先写两位 ISO 国家码（如 DE、GB、NL）。';
    const channelCatalogNote = channelCatalogCountries?.size
      ? `\nchannel_catalog 只允许下列市场：${[...channelCatalogCountries].join('、')}。请填写 filters.country。`
      : '';
    const queryPlanPrompt = `ICP 定义：\n${JSON.stringify(icpBrief, null, 2)}\n\n请生成多源查询计划，输出中文 rationale。\n${plannerSourcePrompt(plannerSources)}${channelCatalogNote}\n${plannerKeywordLanguage(icp.targetMarkets, icp.companyAttributes, verticalPackSnapshot)}${multiMarketNote}${categoryPrompt}${requirementNote}${feedbackNote ? `\n\n${feedbackNote}` : ''}${adaptivePromptNotes}${scenarioNote}`;
    const runPlanner = (prompt: string) => executeStructuredTaskWithRuntime<QueryPlanModelOutput>(
      this.gateway,
      {
        task: contract.id,
        prompt,
        system: contract.description,
        model: contract.model,
        schema: contract.outputSchema,
      },
      { workspaceId: ctx.workspaceId, userId: ctx.userId, runId: operationId, durableResultSchema: 'icp-query-plan/v1' },
      { telemetry: this.runtimeTelemetry },
    );
    const routePlanned = (modelOut: QueryPlanModelOutput) => routePlannerQueries(
      (modelOut.queries ?? []) as QueryPlanModelOutput['queries'],
      {
        enabled: enabledSources.filter(source => source.providerKey !== 'trade_fair' || fairMatches),
        registered: this.providers.companyDiscoverySources(),
        ...inventory,
        targetCountries,
        sourceBudgets,
        ...(banditPlan ? { banditPlan } : {}),
      },
    );

    let result = await runPlanner(queryPlanPrompt);
    let out = result.data;
    // BI-30：只保留路由得到已启用数据源的查询，每条写明唯一的源（filters.source_hint = 源键）。
    let routing = routePlanned(out);
    // A planner keyword can pass the language check and still be replaced by
    // an untranslated product during anchoring. Only use translations with a
    // validated link to this order. Static registry codes need no translation.
    const needsTerms = new Set(['public_web', 'model_web_search', 'google_places', 'directory']);
    const categoriesFor = (data: QueryPlanModelOutput) => validatePlanSearchBindings(
      data.search_product_categories, intent, categoryLanguages, icp.companyAttributes,
    );
    let categories = categoriesFor(out);
    const bindSearchTerms = (query: PlanQueryShape) =>
      withProductIntent(attachPlanSearchCategories(query, categories), intent);
    const untranslated = (bound: PlanQueryShape) => {
      if (!needsTerms.has(String(bound.filters?.source_hint))) return false;
      // Empty keywords are valid for code lookups, but must not turn a
      // product-specific text search into an industry-only search.
      return (intent.confirmed_products.length > 0 && !bound.keywords?.length) ||
        plannerKeywordsMismatch([bound], primaryLanguage);
    };
    if (plannerKeywordsMismatch(routing.queries, primaryLanguage) || routing.queries.some(query => untranslated(bindSearchTerms(query)))) {
      const languageName = primaryLanguage ? PLANNER_LANGUAGE_NAMES[primaryLanguage] : undefined;
      result = await runPlanner(
        `${queryPlanPrompt}\n\n上一次计划在按产品筛选后缺少当地检索词。各市场用对应语言重写 keywords。跨语言品类必须补齐 search_product_categories、confirmedProduct 及 reason，逐项对应本单产品，不能用应用行业或整机替代配件。`,
      );
      out = result.data;
      routing = routePlanned(out);
      categories = categoriesFor(out);
      if (plannerKeywordsMismatch(routing.queries, primaryLanguage)) {
        throw new ConflictException({
          error: {
            code: 'DISCOVERY_KEYWORDS_LANGUAGE_MISMATCH',
            message: `planner keywords do not match the target market language${languageName ? ` (${languageName})` : ''}; adjust the target markets or keywords and retry`,
          },
        });
      }
    }
    const modelQueries = (out.queries ?? []) as QueryPlanModelOutput['queries'];
    // 血缘闸门：已启用却没有受治理血缘的冷路径源（TED/openFDA）不注入，也按 SOURCE_LINEAGE_UNAVAILABLE 记进移出说明。
    const dropped = countLineageGatedColdPaths(routing.dropped, enabledSources, [
      TED_QUERY_SOURCE,
      FDA_QUERY_SOURCE,
    ]);
    // G3 5.3：ICP 的贸易角色（分销商/制造商）确定性写进未带角色的 planner 查询，关键词搜索据此构造角色词。
    const planned = withCheapFirstShadowNote(
      withDroppedQueryNote(
        withIcpTradeRole(routing.queries.map(bindSearchTerms), icp.companyAttributes),
        dropped,
      ),
      routing.cheapFirstShadow,
    );
    // §8.7 稳健：行业词仍从模型给出的全部查询采集（与数据源开关无关，只作冷路径解析的输入）。
    const industryTerms = intent.confirmed_products.length
      ? directProductTerms(intent)
      : collectIndustryTerms(icp.companyAttributes, modelQueries);
    // §2.3/§8.7 冷路径 ICP→CPV：解析 ICP 行业/产品/目标市场 → CPV + buyer-country，确定性注入一条
    // TED 中标发现查询（LLM 绝不臆造 CPV 码）。人工门（DRAFT→READY）可见解析结果 + 覆盖 warning。
    // BI-30：TED 未启用时不解析、不注入（解析本身要花词表归一的模型调用）；血缘闸门：TED 没有受治理血缘时同样不注入。
    let queries = isSourceRunnable(plannerSources, TED_QUERY_SOURCE)
      ? await this.injectTedQuery(icp, planned, industryTerms, { workspaceId: ctx.workspaceId, runId: operationId })
      : planned;
    // §2.3/§8.7 冷路径 ICP→FDA：解析 ICP 行业/产品/贸易侧 → FDA product code + importer 过滤，确定性注入 openFDA 发现查询。
    // BI-30：openFDA 未启用或没有受治理血缘时同样不解析、不注入。
    queries = isSourceRunnable(plannerSources, FDA_QUERY_SOURCE)
      ? await this.injectFdaQuery(icp, queries, industryTerms, { workspaceId: ctx.workspaceId, runId: operationId })
      : queries;
    // 规划查询一条不剩、只有冷路径注入的查询时，移出说明记在计划的首条查询上。
    if (planned.length === 0) queries = withDroppedQueryNote(queries, dropped);
    // Recheck every market after scenario edits. The same limits also apply to
    // deterministic fills, drill-downs and query-family reallocations.
    queries = normalizePlanQueryCountries(prepareBuyerScenarioQueries(queries, scenario, icp.targetMarkets));
    queries = withSourceCoverage(queries, icp, plannerSources, coverage);
    queries = withIcpSniperAndSeedFilters(queries, icp.companyAttributes, verdictFeedback.acceptedSeeds);
    const beforeFeedback = prepareBuyerScenarioQueries(queries, scenario, icp.targetMarkets)
      .map(bindSearchTerms);
    queries = allocateBuyerSegments(applyAdaptivePostPlanning(beforeFeedback, adaptiveSignals, banditPlan), icp.companyAttributes);
    queries = applyQueryFamilyFeedback(queries, verdictFeedback.families, sourceBudgets);
    // A depleted market can be restored from the pre-feedback queries. Apply the
    // same role constraints to those slots before they can re-enter the plan.
    queries = withSourceCoverage(queries, icp, plannerSources, {
      ...coverage,
      beforeFeedback: allocateBuyerSegments(beforeFeedback, icp.companyAttributes),
      bindSearchTerms,
    });
    // Deterministic gap fills may introduce a different market. Recheck
    // after the last rewrite, retaining viable sources and surfacing omissions.
    const unusable = queries.filter(untranslated);
    if (unusable.length) {
      queries = queries.filter(query => !unusable.includes(query));
      if (!queries.length) {
        throw new ConflictException({ error: {
          code: 'DISCOVERY_KEYWORDS_LANGUAGE_MISMATCH',
          message: 'No localized search category could be linked to the selected products',
        } });
      }
      unavailable.push(`[product_language] 缺少能对应本单产品的当地检索词，已移出 ${unusable.length} 条查询`);
    }
    queries = summarizeBuyerSegments(queries, icp.companyAttributes);
    const first = queries[0];
    if (!first) {
      throw new ConflictException({ error: {
        code: 'NO_ENABLED_DISCOVERY_SOURCE',
        message: 'No discovery query covers the selected markets within the available source limits',
      } });
    }
    const covered = new Set(queries.flatMap(query => requestedMarkets(query.filters)));
    const missing = targetCountries.filter(country => !covered.has(country));
    const notes = [
      ...(isHypothesisPreviewPlan
        ? ['[hypothesis_preview] 假设预览计划：对应画像尚未激活或事实尚未核准，仅供预览，确认和执行前需先核准事实并激活画像']
        : []),
      ...(missing.length ? ['[market_coverage] 来源不可用或名额不足，未覆盖 ' + missing.join(', ')] : []),
      ...unavailable,
    ];
    if (notes.length) queries[0] = { ...first, rationale: [first.rationale, ...notes].join('\n') };
    const queryPlanId = result.durableReceipt
      ? domainAggregateIdForReceipt(result.durableReceipt, 'discovery.query_plan')
      : undefined;
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const currentIcp = await tx.icpDefinition.findUnique({
        where: { id: icpId },
        select: { id: true, companyId: true, status: true, version: true, companyAttributes: true },
      });
      if (!currentIcp || !['ACTIVE', 'DRAFT', 'HYPOTHESIS', 'VALIDATING'].includes(currentIcp.status)) {
        throw new ConflictException({
          error: { code: 'INVALID_STATE', message: `icp is ${currentIcp?.status ?? 'MISSING'}; cannot save query plan` },
        });
      }
      if (currentIcp.version !== icp.version) {
        throw new ConflictException({
          error: {
            code: 'VERSION_CONFLICT',
            message: '画像在生成计划期间已更新，请重新生成查询计划',
            details: { expectedVersion: icp.version, currentVersion: currentIcp.version },
          },
        });
      }
      await assertCurrentIcpProducts(tx, ctx.workspaceId, currentIcp);
      await assertCurrentIcpDocumentClaims(tx, ctx.workspaceId, currentIcp);
      const applied = await applyDomainAckConsumerTransaction({
        transaction: tx,
        producerId: 'discovery.query_plan',
        receipt: result.durableReceipt,
        domainAckKey: queryPlanId ?? icpId,
        domainRevision: result.durableReceipt?.resultDigest ?? '1',
        apply: (transaction) => transaction.discoveryQueryPlan.create({
        data: {
          ...(queryPlanId ? { id: queryPlanId } : {}),
          ...(verticalPackSnapshot ? { verticalPackSnapshot } : {}),
          workspaceId: ctx.workspaceId,
          icpId,
          status: 'DRAFT', // 人工确认（→READY）后才可被 Discover 执行
          queries: queries as never,
          // BI-30：模型的估算覆盖它写的全部查询，按留下的比例折算，只计会执行的查询。
          estimatedVolume: scaleEstimatedVolume(
            out.estimated_volume,
            modelQueries.length,
            routing.keptModelQueries,
          ),
        },
      }),
      });
      if (applied.value) return applied.value;
      return tx.discoveryQueryPlan.findUniqueOrThrow({
        where: { id: queryPlanId! },
      });
    });
  }

  /**
   * §2.3 冷路径：把 ICP→CPV 解析出的 TED 中标发现查询前置进计划（priority 1）。
   * fail-safe：解析失败/无覆盖国 → 不阻断计划（其余源照常）；覆盖 warning 附到 rationale，人工门可见。
   * CPV/国别全由确定性 crosswalk 解析注入，planner LLM 绝不臆造码。
   */
  private async injectTedQuery(
    icp: { companyAttributes: Prisma.JsonValue; targetMarkets: Prisma.JsonValue },
    planned: QueryPlanModelOutput['queries'],
    // §8.7 稳健：从 company_attributes + planner 各查询双路采集的行业词（拆逗号），防单字段缺失/合并串漏掉 TED 注入。
    industryTerms: string[],
    execution: { workspaceId: string; runId: string },
  ): Promise<QueryPlanModelOutput['queries']> {
    const attrs = (icp.companyAttributes ?? {}) as Record<string, unknown>;
    const targetCountries = boundedTargetCountries(icp.targetMarkets);
    try {
      const taxonomy = new TaxonomyResolver(this.prisma, this.gateway, this.runtimeTelemetry);
      const cpv = await resolveIcpToCpv(
        taxonomy,
        { industryTerms, product: directProductTerms(readProductIntent(attrs)).join(", ") || (attrs.product ? String(attrs.product) : undefined), targetCountries },
        execution,
      );
      return buildTedQuery(cpv, planned) as QueryPlanModelOutput['queries'];
    } catch (e) {
      if (isExecutionControlError(e)) throw e;
       
      console.warn(`[icp] icp→cpv resolve failed (计划不阻断): ${String(e).slice(0, 120)}`);
      return planned;
    }
  }

  /**
   * §2.3（openFDA）冷路径：把 ICP→FDA 解析出的器械注册发现查询前置进计划（priority 1）。
   * 贸易侧从 company_attributes.trade_side 取（默认进口商）；product code 全由确定性 crosswalk + 有界 LLM 精修解析，
   * planner LLM 绝不臆造码。fail-safe：解析失败 → 不阻断计划。
   */
  private async injectFdaQuery(
    icp: { companyAttributes: Prisma.JsonValue; targetMarkets: Prisma.JsonValue },
    planned: QueryPlanModelOutput['queries'],
    industryTerms: string[],
    execution: { workspaceId: string; runId: string },
  ): Promise<QueryPlanModelOutput['queries']> {
    const attrs = (icp.companyAttributes ?? {}) as Record<string, unknown>;
    try {
      const taxonomy = new TaxonomyResolver(this.prisma, this.gateway, this.runtimeTelemetry);
      const fda = await resolveIcpToFda(
        taxonomy,
        {
          industryTerms,
          product: directProductTerms(readProductIntent(attrs)).join(", ") || (attrs.product ? String(attrs.product) : undefined),
          tradeSide: attrs.trade_side ? String(attrs.trade_side) : undefined,
          targetCountries: boundedTargetCountries(icp.targetMarkets), // openFDA 仅美国市场门（非美国目标 → 不注入）
        },
        execution,
      );
      return buildFdaQuery(fda, planned) as QueryPlanModelOutput['queries'];
    } catch (e) {
      if (isExecutionControlError(e)) throw e;
       
      console.warn(`[icp] icp→fda resolve failed (计划不阻断): ${String(e).slice(0, 120)}`);
      return planned;
    }
  }

  /**
   * Human gate: confirm a DRAFT plan → READY (Discover may execute it).
   * E-260 / E-179：假设预览计划不能直接确认执行——确认前必须保证对应 ICP 已激活（ACTIVE）且企业至少有 1 条已核准事实。
   */
  previewConfirmation(ctx: RequestContext, planId: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      return previewConfirmation(tx, ctx, planId, this.providers);
    }, { isolationLevel: 'RepeatableRead' });
  }

  recordConfirmation(ctx: RequestContext, planId: string, input: ConfirmScopeDto) {
    return this.prisma.withWorkspace(ctx.workspaceId, tx => recordConfirmation(tx, ctx, planId, input, this.providers));
  }

  readConfirmation(ctx: RequestContext, planId: string, attemptId: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, tx => readConfirmation(tx, ctx, planId, attemptId));
  }

  async confirmQueryPlan(ctx: RequestContext, planId: string, expectedVersion?: number) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await tx.$queryRaw`
        SELECT id FROM public.discovery_query_plan
        WHERE id = ${planId}::uuid AND workspace_id = ${ctx.workspaceId}::uuid FOR UPDATE
      `;
      const plan = await tx.discoveryQueryPlan.findUnique({ where: { id: planId, workspaceId: ctx.workspaceId } });
      if (!plan) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'query plan not found' } });
      activePlanPack(plan.verticalPackSnapshot);
      if (expectedVersion !== undefined && expectedVersion !== plan.version) {
        throw new ConflictException({
          error: {
            code: 'VERSION_CONFLICT',
            message: '计划已更新，请刷新后重新核对',
            details: { expectedVersion, currentVersion: plan.version, currentStatus: plan.status },
          },
        });
      }
      if (plan.status !== 'DRAFT') {
        throw new ConflictException({
          error: { code: 'INVALID_STATE', message: `plan is ${plan.status}; only DRAFT can be confirmed` },
        });
      }
      const initialIcp = await tx.icpDefinition.findUnique({
        where: { id: plan.icpId, workspaceId: ctx.workspaceId },
        select: { companyId: true, status: true },
      });
      if (!initialIcp || initialIcp.status !== 'ACTIVE') {
        throw new ConflictException({
          error: {
            code: 'INVALID_STATE',
            message: `icp is ${initialIcp?.status ?? 'MISSING'}; activate the ICP with approved claims before confirming a query plan`,
          },
        });
      }
      await lockCompanyProfile(tx, ctx.workspaceId, initialIcp.companyId);
      await assertCurrentPlanMarkets(tx, ctx.workspaceId, initialIcp.companyId, plan);
      // 市场校验已锁住当前画像。只使用锁内重新读到的修订校验产品和文档、生成响应。
      const icp = await tx.icpDefinition.findUniqueOrThrow({
        where: { id: plan.icpId, workspaceId: ctx.workspaceId },
        select: { companyId: true, companyAttributes: true, version: true },
      });
      const productRequirements = readProductRequirements(icp.companyAttributes);
      const products = await loadConfirmedIcpProducts(tx, ctx.workspaceId, icp);
      if (!products) {
        throw new ConflictException({
          error: { code: 'ICP_PRODUCT_SCOPE_INVALIDATED', message: '卖家产品已变更，请重新核对产品并确认画像' },
        });
      }
      await assertCurrentIcpDocumentClaims(tx, ctx.workspaceId, icp);
      const effectiveClaims = await effectiveApprovedClaimsInTransaction(tx, ctx, icp.companyId, {}, 'icp');
      if (effectiveClaims.claims.length === 0) {
        throw new ConflictException({
          error: {
            code: 'NO_APPROVED_CLAIMS',
            message: '确认查询计划前需至少核准 1 条企业事实',
          },
        });
      }
      const confirmed = await tx.discoveryQueryPlan.update({
        where: { id: planId, workspaceId: ctx.workspaceId, version: plan.version, status: 'DRAFT' },
        data: { status: 'READY', version: { increment: 1 } },
      });
      const queries = Array.isArray(confirmed.queries) ? confirmed.queries : [];
      const markets = new Set<string>();
      for (const query of queries) {
        if (!query || typeof query !== 'object' || Array.isArray(query)) continue;
        const filters = query.filters;
        if (!filters || typeof filters !== 'object' || Array.isArray(filters)) continue;
        for (const market of queryTargetCountries(filters)) markets.add(market);
      }
      const estimate = confirmed.estimatedCostCents;
      const scopeSummary: QueryPlanScopeSummaryDto = {
        sellerCompanyId: icp.companyId,
        confirmedProducts: [...products.values()],
        ...(productRequirements.length ? { productRequirements } : {}),
        markets: [...markets].sort(),
        icpVersion: icp.version,
        planVersion: confirmed.version,
        buyerRoleLimit: planBuyerRoleLimit(icp.companyAttributes),
        initialQueryCount: queries.length,
        followUpScope: null,
        estimatedCostCents: estimate !== null && Number.isSafeInteger(estimate) && estimate >= 0 ? estimate : null,
      };
      return { ...confirmed, scopeSummary };
    });
  }

  /**
   * 查询计划生成的接口入口。工作空间不在 TAXONOMY_NAICS_PLAN_REFINE_WORKSPACES 白名单内时，直接调用
   * generateQueryPlan，请求、计划与费用和改动前完全相同。白名单内时，先照常生成计划，再对这份仍是 DRAFT
   * 的新计划附上 SAM.gov 的 NAICS 精修结果（见 attachNaicsPlanRefinement）。
   */
  async generateQueryPlanForRequest(ctx: RequestContext, icpId: string, attemptId?: string, selection?: unknown) {
    if (!naicsPlanRefineAllowed(ctx.workspaceId)) return this.generateQueryPlan(ctx, icpId, attemptId, selection);
    const operationId = attemptId ?? randomUUID();
    const plan = await this.generateQueryPlan(ctx, icpId, operationId, selection);
    return this.attachNaicsPlanRefinement(ctx, plan.id, operationId);
  }

  /**
   * SAM.gov（美国联邦采购意向）的 NAICS 精修附注，只写本空间刚生成、仍为 DRAFT 的计划：
   * - 已确认或已执行（冻结）的计划、已带结果的计划都不再写；
   * - 产品只认服务端冻结的单一确认产品；美国市场、SAM.gov 启用、行业有确定性 NAICS 子树、平台别名未命中时才可能调用模型；
   *   行业与别名只走确定性路径，不触发其他任务的模型调用；
   * - 当前租户通路没有持久回执与 Domain ACK；同一请求的去重由本空间 execution_operation 操作账本承担
   *   （成功复用、在途不重发、失败有限重试），付费结果先落账本，计划写不成也能被下一份计划复用；
   * - 结果作为服务端元数据挂在首条查询的 naics_refinement 上，rationale 附一行说明，人工确认计划时可见；
   *   失败、在途、多产品等只附说明不带结果；不写平台别名，也不写 ICP；
   * - 写入以计划状态、版本与更新时间为乐观锁，ICP 版本在写入事务里复核；任何一项变了就不写。
   */
  private async attachNaicsPlanRefinement(ctx: RequestContext, planId: string, operationId: string) {
    const snapshot = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const plan = await tx.discoveryQueryPlan.findFirst({ where: { id: planId, workspaceId: ctx.workspaceId } });
      const open = plan?.status === 'DRAFT' && Array.isArray(plan.queries) && plan.queries.length > 0 &&
        readNaicsPlanRefinement(plan.queries) === null;
      const icp = open
        ? await tx.icpDefinition.findFirst({
            where: { id: plan.icpId, workspaceId: ctx.workspaceId, status: 'ACTIVE' },
            select: { id: true, version: true, companyAttributes: true, targetMarkets: true },
          })
        : null;
      if (!plan || !icp) return { plan, icp: null, samgovEnabled: false };
      return { plan, icp, samgovEnabled: await this.providers.providerEnabled(tx, SAMGOV_PROVIDER_KEY) };
    });
    const { plan, icp } = snapshot;
    if (!plan) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'query plan not found' } });
    if (!icp) return plan;
    const planQueries = plan.queries as unknown as PlanQueryShape[];
    const result = await prepareNaicsPlanRefinement(
      new TaxonomyResolver(this.prisma, this.gateway, this.runtimeTelemetry),
      {
        workspaceId: ctx.workspaceId,
        planId,
        icp,
        planQueries,
        samgovEnabled: snapshot.samgovEnabled,
        runId: operationId,
        ledger: createNaicsRefineLedger(this.prisma, ctx.workspaceId, icp.id),
        warn: (message) => console.warn(`[icp] ${message}`),
      },
    );
    const { refinement, note } = result;
    const [first, ...rest] = planQueries;
    if (!refinement && (!note || String(first?.rationale ?? '').split('\n').includes(note))) return plan;
    const noted = note
      ? [{ ...first!, rationale: [first!.rationale, note].filter(Boolean).join('\n') }, ...rest]
      : planQueries;
    const queries = withNaicsPlanRefinement(noted, refinement);
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await tx.$queryRaw`SELECT id FROM public.discovery_query_plan
        WHERE id=${planId}::uuid AND workspace_id=${ctx.workspaceId}::uuid FOR UPDATE`;
      await this.lockPlanningProfile(tx, ctx.workspaceId, icp.id);
      const current = await tx.icpDefinition.findFirst({
        where: { id: icp.id, workspaceId: ctx.workspaceId },
        select: { version: true, status: true },
      });
      if (current?.version === icp.version && current.status === 'ACTIVE') {
        await tx.discoveryQueryPlan.updateMany({
          where: {
            id: planId, workspaceId: ctx.workspaceId, status: 'DRAFT',
            version: plan.version, updatedAt: plan.updatedAt, queries: { equals: planQueries as unknown as Prisma.InputJsonValue },
          },
          data: { queries: queries as unknown as Prisma.InputJsonValue, version: { increment: 1 } },
        });
      }
      return tx.discoveryQueryPlan.findUniqueOrThrow({ where: { id: planId } });
    });
  }

  listQueryPlans(ctx: RequestContext, icpId: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
      tx.discoveryQueryPlan.findMany({ where: { icpId }, orderBy: { createdAt: 'desc' } }),
    );
  }

  private async full(tx: Prisma.TransactionClient, icpId: string) {
    const icp = await tx.icpDefinition.findUnique({
      where: { id: icpId },
      include: { personas: true, roles: true, rules: true },
    });
    if (!icp) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });
    return icp;
  }
}

function preserveServerDocumentClaimDependencies(
  existing: Prisma.JsonValue,
  next: Record<string, unknown>,
): void {
  if (
    existing &&
    typeof existing === 'object' &&
    !Array.isArray(existing) &&
    Object.hasOwn(existing, 'documentClaimDependencies')
  ) {
    next.documentClaimDependencies = (existing as Record<string, unknown>).documentClaimDependencies;
  } else {
    delete next.documentClaimDependencies;
  }
}

function collectNormalizedProductTerms(value: unknown, out: Set<string>): void {
  if (typeof value === 'string') {
    const norm = value.trim().toLowerCase().replace(/\s+/gu, ' ');
    if (norm) out.add(norm);
    return;
  }
  if (Array.isArray(value)) {
    for (const item of value) {
      if (typeof item === 'string') {
        collectNormalizedProductTerms(item, out);
      } else if (item && typeof item === 'object' && !Array.isArray(item)) {
        const obj = item as Record<string, unknown>;
        if (typeof obj.offeringId === 'string') collectNormalizedProductTerms(`id:${obj.offeringId}`, out);
        if (typeof obj.id === 'string') collectNormalizedProductTerms(`id:${obj.id}`, out);
        if (typeof obj.name === 'string') collectNormalizedProductTerms(obj.name, out);
      }
    }
  }
}

/**
 * E-259：从 ICP 的 `companyAttributes` 中提取归一化的产品范围键集合。
 * 空集合表示该画像未限定具体产品（整企业通用画像）。
 */
export function extractIcpProductScopeKeys(companyAttributes: unknown): string[] {
  if (!companyAttributes || typeof companyAttributes !== 'object' || Array.isArray(companyAttributes)) {
    return [];
  }
  const attrs = companyAttributes as Record<string, unknown>;
  const keys = new Set<string>();
  const intent = readProductIntent(attrs);
  collectNormalizedProductTerms(intent.confirmed_products, keys);
  const scope =
    attrs.product_scope && typeof attrs.product_scope === 'object' && !Array.isArray(attrs.product_scope)
      ? (attrs.product_scope as Record<string, unknown>)
      : null;
  if (scope) {
    collectNormalizedProductTerms(scope.confirmed_products, keys);
    collectNormalizedProductTerms(scope.exploratory_products, keys);
    collectNormalizedProductTerms(scope.selected_products, keys);
    collectNormalizedProductTerms(scope.offering_ids, keys);
  }
  collectNormalizedProductTerms(attrs.confirmed_products, keys);
  collectNormalizedProductTerms(attrs.exploratory_products, keys);
  collectNormalizedProductTerms(attrs.inputProducts, keys);
  collectNormalizedProductTerms(attrs.productLines, keys);
  collectNormalizedProductTerms(attrs.product_lines, keys);
  collectNormalizedProductTerms(attrs.product, keys);
  return [...keys].sort();
}

/**
 * E-259：判断两个同企业 ICP 是否属于同一产品范围。
 * - 任一方未限定产品范围（空集合）视为整企业范围，默认替换；
 * - 双方均明确限定产品且有交集 → 同产品，旧版本应被替换（SUPERSEDED）；
 * - 双方均明确限定产品且无交集 → 不同产品，默认并行保留为 ACTIVE。
 */
export function icpSharesProductScope(a: unknown, b: unknown): boolean {
  const keysA = extractIcpProductScopeKeys(a);
  const keysB = extractIcpProductScopeKeys(b);
  if (keysA.length === 0 || keysB.length === 0) return true;
  const setB = new Set(keysB);
  return keysA.some((key) => setB.has(key));
}
