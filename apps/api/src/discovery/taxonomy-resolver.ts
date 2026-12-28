import { cpvSubtreePrefix, inProductSubtree, productAnchors } from './product-taxonomy-scope';
import { Injectable, Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ModelDurableResultProjectionError } from '../model-gateway/router-model-gateway';
import { PrismaService } from '../prisma/prisma.service';
import { ModelGateway } from '../model-gateway/model-gateway';
import { withTaskTimeoutSignal } from '../execution-limits/model-timeout';
import { getTask } from '../ai-tasks/task-registry';
import { executeStructuredTaskWithRuntime, type RuntimeStructuredModelResult } from '../model-runtime/structured-task-runtime-bridge';
import type { RuntimeTelemetry } from '../model-runtime/types';
import { BudgetExceededError } from '../tools/budget-store';
import { isExecutionControlError } from '../execution-limits/execution-control-error';
import { applyDomainAckConsumerTransaction } from '../durable-results/domain-ack-consumer-bindings';
import type { DurableExecutionReceipt } from '../durable-results/durable-execution-receipt';
import {
  buildNaicsRefinePrompt,
  buildNaicsRefineRequestSchema,
  isNaicsReferenceCode,
  longestNaicsCandidateAncestor,
  naicsReferenceAncestors,
} from '../ai-tasks/taxonomy-naics-refine';
import {
  buildTaxonomyNormalizePrompt,
  buildTaxonomyNormalizeSchema,
  cpvDivisionLabelEn,
  longestCpvCandidateAncestor,
  resolveVerifiedTaxonomyCode,
  type TaxonomyNormalizeModelOutput,
} from '../ai-tasks/taxonomy-normalize-decision';

/** taxonomy.refine_naics 的一次精修结果（不落任何平台表，由调用方记进本空间的查询计划）。 */
export interface NaicsOfficialRefinement {
  /** 模型选出的官方原始码；不在对照码表或模型返回 null 时为 null。 */
  officialCode: string | null;
  /** 原始码在产品子树平台节点里的最长现存祖先；子树外或无法核实时为 null。 */
  code: string | null;
}

export type TaxonomyKind = 'industry' | 'country' | 'product';
export type TaxonomyResolveOptions = {
  allowLlm?: boolean;
  workspaceId?: string;
  runId?: string;
  /**
   * Identity of the caller's unit of work (executeQuery sends `${queryKey}:${queryOrdinal}`).
   * The gateway keys a paid model operation by run, task, prompt, schema and this id, so two
   * queries of one run that normalize the same term reserve two operations: a call the gateway
   * settled without a result (upstream 5xx, cut stream) stays confined to its own query instead
   * of meeting every later query of the run as an operation that cannot be replayed.
   */
  correlationId?: string;
};

/** 官方码制对照（§8.2 暴露给 resolveIcpToCpv 等冷路径；schemaless JSON，键按 kind 选用）。 */
export interface TaxonomyCrosswalks {
  cpv?: string[]; // ISIC→CPV 锚（8 位码或 division/class 前缀）
  alpha3?: string[]; // country→ISO-3（TED buyer-country 格式，如 ['DEU']）
  fdaPanels?: string[]; // ISIC→FDA 医疗专科 panel 2 字母码锚（如 ['RA'] 放射）——product code 无前缀层级，靠显式 panel 父维
  fdaProductCodes?: string[]; // 直接锚定的 FDA 3 字母 product code（窄行业可跳过 panel）
  numeric?: string[];
  nace?: string[];
  naics?: string[];
  gb4754?: string[];
}

export interface CanonicalNode {
  kind: string;
  scheme: string;
  code: string;
  labelEn: string;
  labels: Record<string, string> | null;
  wikidataQid: string | null;
  osmTags: { k: string; v?: string }[] | null;
  crosswalks: TaxonomyCrosswalks | null;
}

const norm = (s: string): string => s.normalize('NFC').toLowerCase().trim();

/**
 * CPV 层级前缀（遵循欧盟 eForms cpv_2008_core parentCode）：两位大类保留两位，7 位有效数字叶子码保留全 8 位，
 * 其余 3–6 位有效数字节点去尾零覆盖子树（'42120000'→'4212'）。
 */
export { cpvSubtreePrefix };

/** Serialize the complete bounded catalog in sorted one-line-per-code form and derive the response enum from the same rows. */
export function taxonomyCatalog(
  kind: 'industry' | 'country' | 'product' | 'cpv' | 'naics' | 'fda_product_code',
  rows: readonly {
    code: string;
    parentCode?: string | null;
    labelEn: string;
    labels: unknown;
    crosswalks?: unknown;
  }[],
) {
  const sorted = [...rows].sort((a, b) => {
    if (kind === 'industry') {
      const aLetter = /^[A-Z]$/u.test(a.code);
      const bLetter = /^[A-Z]$/u.test(b.code);
      if (aLetter !== bLetter) return aLetter ? -1 : 1;
    }
    return a.code.localeCompare(b.code, 'en');
  });
  const sortedCodes = sorted.map((row) => row.code);
  const sortedCodeSet = new Set(sortedCodes);
  const lines = sorted.map(({ code, parentCode, labelEn, labels, crosswalks }) => {
    const zh = (labels as Record<string, string> | null)?.zh;
    if (kind === 'fda_product_code') {
      const cfr = (crosswalks as { regulationNumber?: unknown } | null)?.regulationNumber;
      const meta = [
        ...(parentCode ? [`panel ${parentCode}`] : []),
        ...(typeof cfr === 'string' && cfr ? [`21 CFR ${cfr}`] : []),
      ];
      return `${code}${meta.length ? ` [${meta.join(', ')}]` : ''} | ${labelEn}`;
    }
    if (kind === 'cpv') {
      const prefix = cpvSubtreePrefix(code);
      const scope = prefix === code ? 'exact only' : `prefix ${prefix}`;
      const inCatalogParent = longestCpvCandidateAncestor(
        code,
        sortedCodes.filter((candidate) => candidate !== code),
      );
      const displayParent = inCatalogParent ?? parentCode ?? null;
      const divisionRoot = /^\d{8}$/u.test(code) ? `${code.slice(0, 2)}000000` : null;
      const divisionLabel =
        divisionRoot && code !== divisionRoot && !inCatalogParent && !sortedCodeSet.has(divisionRoot)
          ? cpvDivisionLabelEn(code)
          : null;
      const meta = [
        scope,
        ...(displayParent ? [`parent ${displayParent}`] : []),
        ...(divisionLabel ? [`div ${code.slice(0, 2)}: ${divisionLabel}`] : []),
      ];
      return `${code} [${meta.join(', ')}] | ${labelEn}`;
    }
    if (kind === 'industry' && code === 'C') {
      return `${code} [sections 10-33] | ${labelEn}${zh ? ` | ${zh}` : ''}`;
    }
    const meta = parentCode ? ` [parent ${parentCode}]` : '';
    return `${code}${meta} | ${labelEn}${zh ? ` | ${zh}` : ''}`;
  });
  return {
    codes: sortedCodes,
    text: lines.join('\n'),
  };
}

/**
 * 词表归一（混合，docs/backend/vocab-taxonomy.md）：
 * 1) 确定性：normKey → TermAlias 命中 → CanonicalTaxonomy 节点（零成本零延迟）。
 * 2) 冷路径 LLM：未命中 → taxonomy.normalize（enum 约束 code 值域，杜绝幻觉）→
 *    核验编码，仅首选模型结果可写入共享别名。
 * LLM 每词一次：冷路径（ICP 设计 / query-plan 生成），以及发现热路径里路由到了会读归一结果的源
 * （wikidata / openstreetmap）的查询；只路由 public_web 等不读它的源时 executeQuery 传 allowLlm=false。
 * 操作按查询（correlationId）归键，不按 run；调用丢失时 executeQuery 回退内置词表（见其注释）。
 *
 * canonical_taxonomy / term_alias 是无 RLS 平台表（app_user 只读）→ 直接用 prisma 读。
 */
@Injectable()
export class TaxonomyResolver {
  private readonly logger = new Logger('TaxonomyResolver');
  private authorizeExternalAction?: () => Promise<boolean>;

  constructor(
    private readonly prisma: PrismaService,
    private readonly gateway: ModelGateway,
    private readonly runtimeTelemetry?: RuntimeTelemetry,
  ) {}

  // Each query gets a separate resolver. Concurrent runs must never change
  // the injected singleton's authorization or share a cached decision.
  forDiscovery(allowed: () => Promise<boolean>): TaxonomyResolver {
    const scoped = new TaxonomyResolver(this.prisma, this.gateway, this.runtimeTelemetry);
    scoped.authorizeExternalAction = allowed;
    return scoped;
  }

  /** 归一单个词到规范节点；无法归一返回 null。allowLlm=false 则只走确定性。 */
  async resolve(kind: TaxonomyKind, term: string, opts?: TaxonomyResolveOptions): Promise<CanonicalNode | null> {
    const t = norm(term);
    if (!t) return null;

    const alias = await this.prisma.termAlias.findUnique({ where: { kind_term: { kind, term: t } } });
    if (alias) return this.node(kind, alias.code);

    if (opts?.allowLlm === false) return null;
    return this.llmResolve(kind, term, opts);
  }

  /** 批量归一（去重）。 */
  async resolveMany(kind: TaxonomyKind, terms: string[], opts?: TaxonomyResolveOptions): Promise<CanonicalNode[]> {
    const seen = new Map<string, CanonicalNode>();
    for (const term of terms) {
      const n = await this.resolve(kind, term, opts);
      if (n && !seen.has(n.code)) seen.set(n.code, n);
    }
    return [...seen.values()];
  }

  private async node(kind: string, code: string): Promise<CanonicalNode | null> {
    const row = await this.prisma.canonicalTaxonomy.findUnique({ where: { kind_code: { kind, code } } });
    if (!row) return null;
    return {
      kind: row.kind,
      scheme: row.scheme,
      code: row.code,
      labelEn: row.labelEn,
      labels: (row.labels as Record<string, string>) ?? null,
      wikidataQid: row.wikidataQid,
      osmTags: (row.osmTags as { k: string; v?: string }[]) ?? null,
      crosswalks: (row.crosswalks as TaxonomyCrosswalks) ?? null, // §8.2：列已 fetch，此前仅在映射处丢弃
    };
  }

  /** 冷路径：让 LLM 在标准码表内选一个 code（enum 约束），校验后沉淀。 */
  private async llmResolve(kind: TaxonomyKind, term: string, opts?: TaxonomyResolveOptions): Promise<CanonicalNode | null> {
    // 收口②：无真实租户上下文不走 LLM 冷路径——伪 workspace（曾用 'taxonomy'）会令
    // ai_trace/usage_ledger 的 @db.Uuid 列写入静默失败，记账全盲。确定性路径不受影响。
    if (!opts?.workspaceId) return null;
    const contract = getTask('taxonomy.normalize');
    if (!contract) return null;
    const nodes = await this.prisma.canonicalTaxonomy.findMany({
      where: { kind },
      select: { code: true, parentCode: true, labelEn: true, labels: true },
      take: 500,
    });
    if (!nodes.length) return null;
    const catalog = taxonomyCatalog(kind, nodes);

    const schema = buildTaxonomyNormalizeSchema(
      catalog.codes, '归一到的标准码；无适用码则 null',
    );
    try {
      const result = await this.executeModelTask<TaxonomyNormalizeModelOutput>(
        {
          task: contract.id,
          system: contract.description,
          model: contract.model,
          schema,
          prompt: buildTaxonomyNormalizePrompt(kind, term, catalog.text),
        },
        opts.workspaceId,
        opts.runId,
        opts.correlationId,
      );
      const verified = resolveVerifiedTaxonomyCode(kind, result.data, catalog.codes);
      const code = verified.code;
      if (typeof code !== 'string' || !catalog.codes.includes(code)) {
        await this.acknowledgeTaxonomyNoop(
          opts.workspaceId, result.durableReceipt, kind, norm(term),
        );
        return null;
      }
      const node = await this.node(kind, code); // 校验 code 真实存在
      if (!node) {
        await this.acknowledgeTaxonomyNoop(
          opts.workspaceId, result.durableReceipt, kind, norm(term),
        );
        return null;
      }
      await this.persistTermAlias(
        opts.workspaceId,
        result,
        kind,
        norm(term),
        code,
      );
      return node;
    } catch (e) {
      if (e instanceof BudgetExceededError || isExecutionControlError(e) || e instanceof ModelDurableResultProjectionError) throw e;
      this.logger.warn(`llm normalize failed for "${term}": ${String(e).slice(0, 120)}`);
      return null;
    }
  }

  /**
   * §2.3/§8.2 冷路径：把产品自由词精修到 crosswalk 子树内的某个 CPV 码。
   * 候选与枚举使用同一批子树前缀下的 CPV 行（最多 500 行）。
   * 先查 TermAlias 缓存；miss + allowLlm 才请求 LLM（enum 约束 code 值域），命中后校验存在 + 沉淀别名。
   */
  async resolveCpvForProduct(
    product: string,
    subtreePrefixes: string[],
    opts?: TaxonomyResolveOptions,
  ): Promise<string | null> {
    const term = norm(product);
    if (!term || !subtreePrefixes.length) return null;
    const anchors = productAnchors('cpv', subtreePrefixes);
    const prefixes = anchors.map(cpvSubtreePrefix);
    if (!prefixes.length) return null;

    const alias = await this.prisma.termAlias.findUnique({ where: { kind_term: { kind: 'cpv', term } } });
    // 缓存命中须落在**当前子树**内：别名按 (kind,term) 全局缓存、不按子树，跨 ICP 不同行业子树同产品词不可串用。
    if (alias && inProductSubtree('cpv', alias.code, anchors) && await this.node('cpv', alias.code)) return alias.code;
    if (opts?.allowLlm === false) return null;
    // 收口②：无真实租户上下文不走 LLM（伪 workspace 会令 ai_trace 记账静默失败）
    if (!opts?.workspaceId) return null;

    // 有界枚举：仅子树前缀命中的 CPV 码。
    const rows = await this.prisma.canonicalTaxonomy.findMany({
      where: { kind: 'cpv', OR: prefixes.map((p) => ({ code: { startsWith: p } })) },
      select: { code: true, parentCode: true, labelEn: true, labels: true },
      take: 500,
    });
    if (!rows.length) return null;

    const contract = getTask('taxonomy.normalize');
    if (!contract) return null;
    const catalog = taxonomyCatalog('cpv', rows);
    const schema = buildTaxonomyNormalizeSchema(
      catalog.codes, '子树内精确命中或真实前缀祖先的 CPV 码；无适用码则 null',
    );
    try {
      const result = await this.executeModelTask<TaxonomyNormalizeModelOutput>(
        {
          task: contract.id,
          system: contract.description,
          model: contract.model,
          schema,
          prompt: buildTaxonomyNormalizePrompt('cpv', product, catalog.text),
        },
        opts.workspaceId,
        opts.runId,
        opts.correlationId,
      );
      const verified = resolveVerifiedTaxonomyCode('cpv', result.data, catalog.codes);
      const code = verified.code;
      if (!inProductSubtree('cpv', code, anchors) || !catalog.codes.includes(code)) {
        await this.acknowledgeTaxonomyNoop(
          opts.workspaceId, result.durableReceipt, 'cpv', term,
        );
        return null;
      }
      const node = await this.node('cpv', code); // 校验 code 真实存在
      if (!node) {
        await this.acknowledgeTaxonomyNoop(
          opts.workspaceId, result.durableReceipt, 'cpv', term,
        );
        return null;
      }
      await this.persistTermAlias(
        opts.workspaceId,
        result,
        'cpv',
        term,
        code,
      );
      return code;
    } catch (e) {
      if (e instanceof BudgetExceededError || isExecutionControlError(e) || e instanceof ModelDurableResultProjectionError) throw e;
      this.logger.warn(`cpv refine failed for "${product}": ${String(e).slice(0, 120)}`);
      return null;
    }
  }

  /**
   * §2.3（SAM.gov）冷路径：把产品自由词精修到 crosswalk 子树内的某个 NAICS 码。
   * NAICS 是**数字前缀层级**（2→6 位，无 CPV 尾零占位）→ 子树前缀 = 锚码本身（startsWith）。
   * 枚举永远限于子树前缀命中的 NAICS 码（≤ 数百），绝不整表。先查缓存；miss + allowLlm 才请求 LLM（enum 约束）。
   */
  async resolveNaicsForProduct(
    product: string,
    subtreePrefixes: string[],
    opts?: TaxonomyResolveOptions,
  ): Promise<string | null> {
    const term = norm(product);
    if (!term || !subtreePrefixes.length) return null;
    const prefixes = productAnchors('naics', subtreePrefixes);
    if (!prefixes.length) return null;

    const alias = await this.prisma.termAlias.findUnique({ where: { kind_term: { kind: 'naics', term } } });
    // 缓存命中须落在**当前子树**内（别名按 (kind,term) 全局缓存、不按子树，跨 ICP 不同行业子树同产品词不可串用）。
    if (alias && inProductSubtree('naics', alias.code, prefixes) && await this.node('naics', alias.code)) return alias.code;
    if (opts?.allowLlm === false) return null;
    // 收口②：无真实租户上下文不走 LLM（伪 workspace 会令 ai_trace 记账静默失败）
    if (!opts?.workspaceId) return null;

    const rows = await this.prisma.canonicalTaxonomy.findMany({
      where: { kind: 'naics', OR: prefixes.map((p) => ({ code: { startsWith: p } })) },
      select: { code: true, parentCode: true, labelEn: true, labels: true },
      take: 500,
    });
    if (!rows.length) return null;

    const contract = getTask('taxonomy.normalize');
    if (!contract) return null;
    const catalog = taxonomyCatalog('naics', rows);
    const schema = buildTaxonomyNormalizeSchema(
      catalog.codes, '子树内最匹配的 NAICS 码；无适用码则 null',
    );
    try {
      const result = await this.executeModelTask<TaxonomyNormalizeModelOutput>(
        {
          task: contract.id,
          system: contract.description,
          model: contract.model,
          schema,
          prompt: buildTaxonomyNormalizePrompt('naics', product, catalog.text),
        },
        opts.workspaceId,
        opts.runId,
        opts.correlationId,
      );
      const verified = resolveVerifiedTaxonomyCode('naics', result.data, catalog.codes);
      const code = verified.code;
      if (!inProductSubtree('naics', code, prefixes) || !catalog.codes.includes(code)) {
        await this.acknowledgeTaxonomyNoop(
          opts.workspaceId, result.durableReceipt, 'naics', term,
        );
        return null;
      }
      const node = await this.node('naics', code); // 校验 code 真实存在
      if (!node) {
        await this.acknowledgeTaxonomyNoop(
          opts.workspaceId, result.durableReceipt, 'naics', term,
        );
        return null;
      }
      await this.persistTermAlias(
        opts.workspaceId,
        result,
        'naics',
        term,
        code,
      );
      return code;
    } catch (e) {
      if (e instanceof BudgetExceededError || isExecutionControlError(e) || e instanceof ModelDurableResultProjectionError) throw e;
      this.logger.warn(`naics refine failed for "${product}": ${String(e).slice(0, 120)}`);
      return null;
    }
  }

  /**
   * NAICS 产品精修的官方原始码路径（taxonomy.refine_naics）。唯一调用方是查询计划生成
   * （../discovery/naics-plan-refinement.ts：工作空间白名单、美国市场、SAM.gov 已启用、冻结的单一确认产品、
   * 行业有确定性 NAICS 子树且平台别名未命中时才调用；同空间操作账本去重）。
   *
   * - 不查也不写 TermAlias，不做 domain ack：结果由调用方记进本空间的查询计划。
   * - 子树内没有任何平台节点、没有真实租户上下文或产品词为空时不调用模型，返回 null。
   * - 模型从 NAICS 2022 制造业对照投影（含其他制造行业的竞争分类）里选原始码；code 为它在子树内的最长现存祖先
   *   （见 mapNaicsOfficialCode）。原始码不在码表、子树外或模型返回 null 时 code 为 null。
   * - 所有错误都上抛，由调用方区分执行控制错误与普通失败。
   */
  async refineNaicsOfficialLeaf(
    product: string,
    subtreePrefixes: string[],
    opts: { workspaceId: string; runId?: string; correlationId?: string },
  ): Promise<NaicsOfficialRefinement | null> {
    if (!norm(product) || !opts?.workspaceId) return null;
    if (!(await this.naicsSubtreeHasNode(subtreePrefixes))) return null;
    const request = this.naicsRefineRequest(product);
    if (!request) return null;
    const result = await this.executeModelTask<{ code: string | null }>(
      request,
      opts.workspaceId,
      opts.runId,
      opts.correlationId,
    );
    const raw = result.data?.code;
    const officialCode = isNaicsReferenceCode(raw) ? raw : null;
    return { officialCode, code: await this.mapNaicsOfficialCode(officialCode, subtreePrefixes) };
  }

  /** 精修请求（与 2026-12-13 网关比对通过的请求逐字一致）；任务未登记时返回 null。 */
  naicsRefineRequest(product: string): Parameters<ModelGateway['generateStructured']>[0] | null {
    const contract = getTask('taxonomy.refine_naics');
    if (!contract) return null;
    return {
      task: contract.id,
      system: contract.description,
      model: contract.model,
      schema: buildNaicsRefineRequestSchema(),
      prompt: buildNaicsRefinePrompt(product),
    };
  }

  /** 产品子树内是否至少有一个平台 NAICS 节点（没有时不值得调用模型）。 */
  async naicsSubtreeHasNode(subtreePrefixes: string[]): Promise<boolean> {
    const prefixes = productAnchors('naics', subtreePrefixes);
    if (!prefixes.length) return false;
    const node = await this.prisma.canonicalTaxonomy.findFirst({
      where: { kind: 'naics', OR: prefixes.map((p) => ({ code: { startsWith: p } })) },
      select: { code: true },
    });
    return Boolean(node);
  }

  /**
   * 官方原始码在产品子树内的最长现存祖先（含自身）：按祖先精确查平台 canonical_taxonomy，只取落在子树内的。
   * 原始码不在码表或子树内没有现存祖先时返回 null。计划阶段与后台复核共用，词表补了更深节点后旧结果会被识别为过宽。
   */
  async mapNaicsOfficialCode(officialCode: string | null, subtreePrefixes: string[]): Promise<string | null> {
    const prefixes = productAnchors('naics', subtreePrefixes);
    const ancestors = naicsReferenceAncestors(officialCode);
    if (!prefixes.length || !ancestors.length) return null;
    const rows = await this.prisma.canonicalTaxonomy.findMany({
      where: { kind: 'naics', code: { in: ancestors } },
      select: { code: true },
    });
    const mapped = longestNaicsCandidateAncestor(
      officialCode,
      rows.map((row) => row.code).filter((candidate) => inProductSubtree('naics', candidate, prefixes)),
    );
    return inProductSubtree('naics', mapped, prefixes) ? mapped : null;
  }

  /**
   * §2.3（openFDA）冷路径：把产品自由词精修到 **panel 子树内**的某个 FDA product code。
   * FDA product code 无前缀层级，用专科父码圈定候选。
   */
  async resolveFdaProductCode(
    product: string,
    panelCodes: string[],
    opts?: TaxonomyResolveOptions,
  ): Promise<string | null> {
    const term = norm(product);
    if (!term || !panelCodes.length) return null;

    const alias = await this.prisma.termAlias.findUnique({ where: { kind_term: { kind: 'fda_product_code', term } } });
    // 缓存命中须落在**当前 panel 子树**内（别名全局缓存、不按 panel，跨 ICP 不同专科同产品词不可串用）。
    if (alias) {
      const leaf = await this.prisma.canonicalTaxonomy.findUnique({
        where: { kind_code: { kind: 'fda_product_code', code: alias.code } },
        select: { parentCode: true },
      });
      if (leaf?.parentCode && panelCodes.includes(leaf.parentCode)) return alias.code;
    }
    if (opts?.allowLlm === false) return null;
    // 收口②：无真实租户上下文不走 LLM（伪 workspace 会令 ai_trace 记账静默失败）
    if (!opts?.workspaceId) return null;

    const rows = await this.prisma.canonicalTaxonomy.findMany({
      where: { kind: 'fda_product_code', parentCode: { in: panelCodes } },
      select: { code: true, parentCode: true, labelEn: true, labels: true, crosswalks: true },
      take: 500,
    });
    if (!rows.length) return null;

    const contract = getTask('taxonomy.normalize');
    if (!contract) return null;
    const catalog = taxonomyCatalog('fda_product_code', rows);
    const schema = buildTaxonomyNormalizeSchema(
      catalog.codes, 'panel 子树内完全等价的 FDA product code；无适用码则 null',
    );
    try {
      const result = await this.executeModelTask<TaxonomyNormalizeModelOutput>(
        {
          task: contract.id,
          system: contract.description,
          model: contract.model,
          schema,
          prompt: buildTaxonomyNormalizePrompt('fda_product_code', product, catalog.text),
        },
        opts.workspaceId,
        opts.runId,
        opts.correlationId,
      );
      const verified = resolveVerifiedTaxonomyCode('fda_product_code', result.data, catalog.codes);
      const code = verified.code;
      if (typeof code !== 'string' || !catalog.codes.includes(code)) {
        await this.acknowledgeTaxonomyNoop(
          opts.workspaceId, result.durableReceipt,
          'fda_product_code', term,
        );
        return null;
      }
      const node = await this.node('fda_product_code', code); // 校验 code 真实存在
      if (!node) {
        await this.acknowledgeTaxonomyNoop(
          opts.workspaceId, result.durableReceipt,
          'fda_product_code', term,
        );
        return null;
      }
      await this.persistTermAlias(
        opts.workspaceId,
        result,
        'fda_product_code',
        term,
        code,
      );
      return code;
    } catch (e) {
      if (e instanceof BudgetExceededError || isExecutionControlError(e) || e instanceof ModelDurableResultProjectionError) throw e;
      this.logger.warn(`fda refine failed for "${product}": ${String(e).slice(0, 120)}`);
      return null;
    }
  }

  /** panel 子树下全部 FDA product code（宽网：产品词缺失或未精修命中时，按整专科捞）。 */
  async listFdaProductCodes(panelCodes: string[]): Promise<string[]> {
    if (!panelCodes.length) return [];
    const rows = await this.prisma.canonicalTaxonomy.findMany({
      where: { kind: 'fda_product_code', parentCode: { in: panelCodes } },
      select: { code: true },
      take: 500,
    });
    return rows.map((r) => r.code);
  }

  private async executeModelTask<Output>(
    input: Parameters<ModelGateway['generateStructured']>[0],
    workspaceId: string,
    runId?: string,
    correlationId?: string,
  ) {
    return executeStructuredTaskWithRuntime<Output>(
      this.gateway,
      { ...input, signal: withTaskTimeoutSignal(input.signal, getTask(input.task)?.timeoutMs) },
      {
        workspaceId,
        runId,
        ...(correlationId === undefined ? {} : { correlationId }),
        ...(this.authorizeExternalAction ? { authorizeExternalAction: this.authorizeExternalAction } : {}),
        durableResultSchema:
          input.task === 'taxonomy.normalize' ? 'taxonomy-code/v2' : 'taxonomy-code/v1',
      },
      { telemetry: this.runtimeTelemetry },
    );
  }

  private async persistTermAlias(
    workspaceId: string,
    result: RuntimeStructuredModelResult<TaxonomyNormalizeModelOutput>,
    kind: string,
    term: string,
    code: string,
  ): Promise<void> {
    // A fallback may serve this request, but a shared alias would bypass future verification.
    const { durableReceipt, runtimeExecution: source } = result;
    const primary = getTask('taxonomy.normalize')?.model;
    if (!primary || source?.requestedAlias !== primary || source.runtimeResolvedAlias !== primary ||
        source.gatewayResolvedModel !== primary) {
      return this.acknowledgeTaxonomyNoop(workspaceId, durableReceipt, kind, term);
    }
    await this.prisma.withWorkspace(workspaceId, async (tx) => {
      await applyDomainAckConsumerTransaction({
        transaction: tx,
        producerId: 'taxonomy.normalize',
        receipt: durableReceipt,
        domainAckKey: `${kind}:${term}`,
        domainRevision: code,
        apply: (transaction) =>
          transaction.$queryRaw(
            Prisma.sql`SELECT public.upsert_term_alias_v1(${kind}, ${term}, ${code})::text AS ok`,
          ),
      });
    });
  }

  private async acknowledgeTaxonomyNoop(
    workspaceId: string,
    durableReceipt: DurableExecutionReceipt | undefined,
    kind: string,
    term: string,
  ): Promise<void> {
    await this.prisma.withWorkspace(workspaceId, async (transaction) => {
      await applyDomainAckConsumerTransaction({
        transaction,
        producerId: 'taxonomy.normalize',
        receipt: durableReceipt,
        domainAckKey: `${kind}:${term}`,
        domainRevision: durableReceipt?.resultDigest ?? 'noop',
        apply: async () => undefined,
      });
    });
  }
}
