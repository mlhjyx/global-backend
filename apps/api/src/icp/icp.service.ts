import { installationDeliveryLineage, planBuyerSegments, profileBuyerSegments, SEGMENT_EVIDENCE } from '../discovery/buyer-segments';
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
import { withIcpTradeRole } from '../discovery/icp-trade-role';
import { withIcpSniperAndSeedFilters } from '../discovery/ecosystem-sniper';
import {
  addConfirmedBuyerScenarioDrafts,
  assertSupportedBuyerScenario,
  buyerScenarioPlannerNote,
  buyerScenarioSupportsSource,
  prepareBuyerScenarioQueries,
  readBuyerProcurementScenario,
} from '../discovery/buyer-procurement-scenarios';
import { loadChannelCatalogCountries } from '../discovery/channel-catalog-query';
import { DiscoveryProviderRegistry } from '../discovery/provider.registry';
import {
  applyBanditSourceBudgets,
  channelCatalogCoversQuery,
  countLineageGatedColdPaths,
  hasPlannableSource,
  icpMatchesRegisteredFairs,
  isSourceRunnable,
  loadRegistryFrameCountries,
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
import { validatePlanSearchCategories } from './icp-query-plan-categories';
import { searchLanguageFor, searchLanguagesForMarkets, type SearchLanguage } from '../discovery/search-localization';
import { executeStructuredTaskWithRuntime } from '../model-runtime/structured-task-runtime-bridge';
import { LangfuseRuntimeTelemetryService } from '../model-runtime';
import { filterUnmatchableIcpRules, sanitizeIcpAttributesInPlace, sanitizeIcpExclusions } from './icp-output-sanitizer';
import { buildMultiIcpPromptFocus, buildThreeLayerIcpAttributes, resolveOfferingsForOverrides, syncThreeLayerOnIcpPatch, type GenerateIcpOverrides } from './icp-three-layer';
import {
  buildIcpGenerationPrompt,
  completeTargetMarkets,
  confirmedMarketCodes,
  icpInputLineage,
  resolveIcpOfferings,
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
    const guardrailsEnabled = process.env.ICP_INPUT_GUARDRAILS === 'on';
    const confirmedMarkets = confirmedMarketCodes(confirmedTargetMarkets);
    const operationId = attemptId ?? randomUUID();
    let documentDependencies: readonly DocumentClaimDependency[] = [];
    const { company, claims, offerings, offeringBasis } = await this.prisma.withWorkspace(
      ctx.workspaceId,
      async (tx) => {
        const company = await tx.companyProfile.findUnique({ where: { id: companyId } });
        if (!company) {
          throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'company not found' } });
        }
        const effectiveClaims = await effectiveApprovedClaimsInTransaction(tx, ctx, companyId, {}, 'icp');
        const claims = effectiveClaims.claims;
        documentDependencies = [...effectiveClaims.dependencies.values()];
        // Fetch enough rows to see selection markers beyond the legacy top-30 window.
        const allOfferings = await tx.offering.findMany({
          where: { companyId },
          orderBy: { confidence: 'desc' },
          take: 200,
        });
        const selection = resolveIcpOfferings(allOfferings, guardrailsEnabled);
        return { company, claims, offerings: selection.chosen, offeringBasis: selection.basis };
      },
    );

    if (claims.length === 0) {
      throw new BadRequestException({
        error: { code: 'NO_APPROVED_CLAIMS', message: '先审批一些企业事实(Claim)再生成 ICP' },
      });
    }

    const contract = getTask('icp.design')!;
    const facts = claims.map((c) => `- [${c.type}] ${c.statement}`).join('\n');
    const profileMarkets = sellerIsoMarkets(company);
    const focusedOfferings = resolveOfferingsForOverrides(offerings, overrides?.productLines);
    const prompt = buildIcpGenerationPrompt({ company, facts, offerings: focusedOfferings, offeringBasis, confirmedMarkets, guardrailsEnabled }) + buildMultiIcpPromptFocus(overrides);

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
    const companyAttributesForIcp = buildThreeLayerIcpAttributes({
      company, offerings: focusedOfferings, exclusions: sanitizedExclusions, targetMarkets: targetMarketsForIcp, overrides,
      companyAttributes: sanitizeIcpAttributesInPlace(icpInputLineage({ modelCompanyAttributes: out.company_attributes, offeringBasis, confirmedMarkets, guardrailsEnabled, offerings: focusedOfferings, modelMarkets })),
    });
    Object.assign(companyAttributesForIcp, installationDeliveryLineage(companyAttributesForIcp));
    addConfirmedBuyerScenarioDrafts(companyAttributesForIcp, offeringBasis, focusedOfferings, confirmedMarkets);
    if (documentDependencies.length > 0) {
      Object.assign(companyAttributesForIcp as unknown as Record<string, unknown>, {
        documentClaimDependencies: documentDependencies,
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
   * Previous ACTIVE ICPs of the same company become SUPERSEDED (版本演进).
   */
  async activate(ctx: RequestContext, icpId: string, opts?: { keepExistingActive?: boolean }) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const icp = await tx.icpDefinition.findUnique({ where: { id: icpId } });
      if (!icp) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });
      if (!['DRAFT', 'HYPOTHESIS', 'VALIDATING'].includes(icp.status)) {
        throw new ConflictException({
          error: { code: 'INVALID_STATE', message: `icp is ${icp.status}; cannot activate` },
        });
      }
      if (!opts?.keepExistingActive) {
        await tx.icpDefinition.updateMany({
          where: { companyId: icp.companyId, status: 'ACTIVE', id: { not: icpId } },
          data: { status: 'SUPERSEDED' },
        });
      }
      await tx.icpDefinition.update({
        where: { id: icpId },
        data: { status: 'ACTIVE', version: { increment: 1 } },
      });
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
      const isolation = patch.companyAttributes !== undefined || patch.exclusions !== undefined
        ? await lockLearningProfile(tx, ctx.workspaceId, icpId)
        : undefined;
      const icp = await tx.icpDefinition.findUnique({ where: { id: icpId } });
      if (!icp) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });
      if (['SUPERSEDED', 'ARCHIVED'].includes(icp.status)) {
        throw new ConflictException({
          error: { code: 'INVALID_STATE', message: `icp is ${icp.status}; not editable` },
        });
      }
      if (expectedVersion != null && icp.version !== expectedVersion) {
        throw new ConflictException({
          error: { code: 'VERSION_CONFLICT', message: 'stale version', details: { current: icp.version } },
        });
      }
      const synced = syncThreeLayerOnIcpPatch(icp.companyAttributes, patch.companyAttributes, patch.exclusions);
      if (synced.companyAttributes && isolation) {
        preserveIsolatedFields(icp.companyAttributes, synced.companyAttributes, isolation.profileFields);
      }
      await tx.icpDefinition.update({
        where: { id: icpId },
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
      return this.full(tx, icpId);
    });
  }

  // ── QualificationRule CRUD（LED-003）──────────────────────────────────────

  async addRule(
    ctx: RequestContext,
    icpId: string,
    rule: { kind: string; field: string; operator: string; value: unknown; weight?: number; rationale?: string },
  ) {
    this.assertRuleShape(rule);
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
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
      const rule = await tx.qualificationRule.findUnique({ where: { id: ruleId } });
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
      const rule = await tx.qualificationRule.findUnique({ where: { id: ruleId } });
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
  async generateQueryPlan(
    ctx: RequestContext,
    icpId: string,
    attemptId?: string,
  ) {
    const operationId = attemptId ?? randomUUID();
    // BI-30：规划时刻的数据源开关（data_provider.status）快照：提示词、查询过滤与冷路径注入都按它。
    const { icp, scenario, enabledSources, trialProviders, adaptiveSignals, verdictFeedback } =
      await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
        const icp = await tx.icpDefinition.findUnique({
          where: { id: icpId },
          include: { rules: true, company: { select: { website: true } } },
        });
        const scenario = readBuyerProcurementScenario(icp?.companyAttributes);
        const enabledSources = (await this.providers.enabledCompanyDiscoverySources(tx))
          .filter((source) => buyerScenarioSupportsSource(scenario, source.providerKey));
        const providerKeys = [...new Set(enabledSources.map((source) => source.providerKey))];
        const trialProviders = await trialSourceProviders(tx, ctx.workspaceId, providerKeys);
        const adaptiveSignals = await loadAdaptiveQueryPlanSignals(tx, { workspaceId: ctx.workspaceId, icpId, icp, providerKeys });
        const verdictFeedback = icp?.status === 'ACTIVE'
          ? await loadQueryPlanVerdictFeedback(tx, {
              workspaceId: ctx.workspaceId, icpId,
              sellerWebsite: icp.company.website, companyAttributes: icp.companyAttributes,
            })
          : { acceptedSeeds: [], families: [] };
        return { icp, scenario, enabledSources, trialProviders, adaptiveSignals, verdictFeedback };
      });
    const targetCountryCount = boundedTargetCountries(icp?.targetMarkets).length;
    const baseSourceBudgets = sourceQueryBudgets(trialProviders, sourceQueryBudgetConfig(), [...new Set(enabledSources.map((s) => s.providerKey))], { targetCountryCount });
    const { banditPlan, sourceBudgets, promptNotes: adaptivePromptNotes } = resolveAdaptiveBanditPlan(adaptiveSignals, baseSourceBudgets, targetCountryCount);
    if (!icp) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'icp not found' } });
    if (icp.status !== 'ACTIVE') {
      throw new ConflictException({
        error: { code: 'INVALID_STATE', message: `icp is ${icp.status}; query plans require an ACTIVE icp` },
      });
    }
    assertSupportedBuyerScenario(icp.companyAttributes, icp.targetMarkets, scenario);
    const channelCatalogCountries = enabledSources.some((source) =>
      source.providerKey === 'channel_catalog' && source.hasCompanyLineage)
      ? await loadChannelCatalogCountries(this.prisma, boundedTargetCountries(icp.targetMarkets), icp.companyAttributes)
      : new Set<string>();
    const plannerSources = plannerVisibleSources(
      enabledSources,
      icpMatchesRegisteredFairs(icp.companyAttributes),
      channelCatalogCountries,
    );
    // 没有任何可规划的已启用数据源时，计划只会是空的：在调用模型之前拒绝，不花钱。
    // ted / openfda 只承载冷路径确定性生成的查询，单独启用它们不足以规划。
    if (!hasPlannableSource(plannerSources)) {
      throw new ConflictException({
        error: {
          code: 'NO_ENABLED_DISCOVERY_SOURCE',
          message: 'no ENABLED discovery data source with governed company lineage that the query planner can use',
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
    const categoryPrompt = intent.confirmed_products.length
      ? `\n额外输出 search_product_categories。为每个检索语言（${categoryLanguages.join('、')}）给 1–4 个当地买家或经销商实际会搜的简短通用品类名。在 confirmedProduct 中逐字引用下方 confirmed_products 的其中一项作为依据，在 reason 中同时引用该产品和品类名，解释从属关系。去掉品牌、型号、规格和角色词。相邻设备、应用行业和无关品类不能入选。公开网页查询优先使用两个不同的常用品类名，另保留一个合适的细分产品名。`
      : '';
    const icpBrief = {
      name: icp.name,
      company_attributes: icp.companyAttributes,
      confirmed_products: intent.confirmed_products,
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
    const channelCatalogNote = channelCatalogCountries.size
      ? `\nchannel_catalog 只允许下列市场：${[...channelCatalogCountries].join('、')}。请填写 filters.country。`
      : '';
    const queryPlanPrompt = `ICP 定义：\n${JSON.stringify(icpBrief, null, 2)}\n\n请生成多源查询计划，输出中文 rationale。\n${plannerSourcePrompt(plannerSources)}${channelCatalogNote}\n${plannerKeywordLanguage(icp.targetMarkets, icp.companyAttributes)}${multiMarketNote}${categoryPrompt}${feedbackNote ? `\n\n${feedbackNote}` : ''}${adaptivePromptNotes}${scenarioNote}`;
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
        enabled: plannerSources,
        registered: this.providers.companyDiscoverySources(),
        channelCatalogCountries,
        sourceBudgets,
        ...(banditPlan ? { banditPlan } : {}),
      },
    );

    let result = await runPlanner(queryPlanPrompt);
    let out = result.data;
    // BI-30：只保留路由得到已启用数据源的查询，每条写明唯一的源（filters.source_hint = 源键）。
    let routing = routePlanned(out);
    // P2 §2.3：关键词语言校验——关键词存在却全部不能用于目标市场语言时，重写一次；
    // 仍不符则显性失败（不再静默产出一份「检索必然全空」的计划）。
    if (plannerKeywordsMismatch(routing.queries, primaryLanguage)) {
      const languageName = primaryLanguage ? PLANNER_LANGUAGE_NAMES[primaryLanguage] : undefined;
      result = await runPlanner(
        `${queryPlanPrompt}\n\n上一次输出的 keywords 语言与目标市场不符：所有 keywords 必须用${languageName ?? '目标市场语言'}书写。请重写整个查询计划。`,
      );
      out = result.data;
      routing = routePlanned(out);
      if (plannerKeywordsMismatch(routing.queries, primaryLanguage)) {
        throw new ConflictException({
          error: {
            code: 'DISCOVERY_KEYWORDS_LANGUAGE_MISMATCH',
            message: `planner keywords do not match the target market language${languageName ? ` (${languageName})` : ''}; adjust the target markets or keywords and retry`,
          },
        });
      }
    }
    const categories = validatePlanSearchCategories(out.search_product_categories, intent, categoryLanguages, icp.companyAttributes);
    const attachSearchCategories = (query: PlanQueryShape): PlanQueryShape => {
      const language = searchLanguageFor(query);
      const terms = categories.get(language);
      if (!terms?.length) return query;
      return { ...query, filters: {
        ...query.filters, search_product_categories: terms, search_product_language: language,
      } };
    };
    const modelQueries = (out.queries ?? []) as QueryPlanModelOutput['queries'];
    // 血缘闸门：已启用却没有受治理血缘的冷路径源（TED/openFDA）不注入，也按 SOURCE_LINEAGE_UNAVAILABLE 记进移出说明。
    const dropped = countLineageGatedColdPaths(routing.dropped, enabledSources, [
      TED_QUERY_SOURCE,
      FDA_QUERY_SOURCE,
    ]);
    // G3 5.3：ICP 的贸易角色（分销商/制造商）确定性写进未带角色的 planner 查询，关键词搜索据此构造角色词。
    const planned = withCheapFirstShadowNote(
      withDroppedQueryNote(
        withIcpTradeRole(routing.queries.map((query) => withProductIntent(attachSearchCategories(query), intent)), icp.companyAttributes),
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
    let queries = isSourceRunnable(enabledSources, TED_QUERY_SOURCE)
      ? await this.injectTedQuery(icp, planned, industryTerms, { workspaceId: ctx.workspaceId, runId: operationId })
      : planned;
    // §2.3/§8.7 冷路径 ICP→FDA：解析 ICP 行业/产品/贸易侧 → FDA product code + importer 过滤，确定性注入 openFDA 发现查询。
    // BI-30：openFDA 未启用或没有受治理血缘时同样不解析、不注入。
    queries = isSourceRunnable(enabledSources, FDA_QUERY_SOURCE)
      ? await this.injectFdaQuery(icp, queries, industryTerms, { workspaceId: ctx.workspaceId, runId: operationId })
      : queries;
    // 规划查询一条不剩、只有冷路径注入的查询时，移出说明记在计划的首条查询上。
    if (planned.length === 0) queries = withDroppedQueryNote(queries, dropped);
    // vNext W4 覆盖补齐：已启用、有血缘、可规划却无查询的源按 ICP 主画像补确定性兜底查询。
    if (queries.length > 0) {
      queries = withSourceCoverage(queries, icp, enabledSources, {
        registryFrameCountries: await loadRegistryFrameCountries(this.prisma),
        channelCatalogCountries,
      });
    }
    queries = withIcpSniperAndSeedFilters(queries, icp.companyAttributes, verdictFeedback.acceptedSeeds);

    queries = prepareBuyerScenarioQueries(queries, scenario, icp.targetMarkets);
    // 场景处理可能重写国家。入计划前再次核对渠道目录的国家覆盖。
    queries = normalizePlanQueryCountries(queries)
      .filter((query) => query.filters.source_hint !== 'channel_catalog' ||
        channelCatalogCoversQuery(query, channelCatalogCountries))
      .map(attachSearchCategories);
    queries = planBuyerSegments(applyAdaptivePostPlanning(queries, adaptiveSignals, banditPlan), icp.companyAttributes);
    queries = applyQueryFamilyFeedback(
      queries,
      verdictFeedback.families,
      applyBanditSourceBudgets(sourceBudgets, banditPlan),
    );

    queries = withSourceCoverage(queries, icp, enabledSources, {
      registryFrameCountries: await loadRegistryFrameCountries(this.prisma),
      channelCatalogCountries,
    });
    const queryPlanId = result.durableReceipt
      ? domainAggregateIdForReceipt(result.durableReceipt, 'discovery.query_plan')
      : undefined;
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const applied = await applyDomainAckConsumerTransaction({
        transaction: tx,
        producerId: 'discovery.query_plan',
        receipt: result.durableReceipt,
        domainAckKey: queryPlanId ?? icpId,
        domainRevision: result.durableReceipt?.resultDigest ?? '1',
        apply: (transaction) => transaction.discoveryQueryPlan.create({
        data: {
          ...(queryPlanId ? { id: queryPlanId } : {}),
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

  /** Human gate: confirm a DRAFT plan → READY (Discover may execute it). */
  async confirmQueryPlan(ctx: RequestContext, planId: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const plan = await tx.discoveryQueryPlan.findUnique({ where: { id: planId } });
      if (!plan) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'query plan not found' } });
      if (plan.status !== 'DRAFT') {
        throw new ConflictException({
          error: { code: 'INVALID_STATE', message: `plan is ${plan.status}; only DRAFT can be confirmed` },
        });
      }
      return tx.discoveryQueryPlan.update({
        where: { id: planId },
        data: { status: 'READY', version: { increment: 1 } },
      });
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
