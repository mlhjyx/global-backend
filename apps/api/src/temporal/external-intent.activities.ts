import { PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { TaxonomyResolver } from '../discovery/taxonomy-resolver';
import { resolveIcpToCpv, boundedTargetCountries, collectIndustryTerms, PlanQueryShape } from '../discovery/icp-to-cpv';
import { resolveIcpToFda } from '../discovery/icp-to-fda';
import { readFrozenProductScope } from '../icp/product-selection-scope';
import { resolveIcpToNaics } from '../discovery/icp-to-naics';
import {
  checkPlanNaicsRefinement,
  naicsPlanRefineAllowed,
  type NaicsPlanRefinementCheck,
} from '../discovery/naics-plan-refinement';
import { TedIntentProjectionService, ProjectTendersResult } from '../intent/ted-intent-projection.service';
import { OpenFdaIntentProjectionService, ProjectClearancesResult } from '../intent/openfda-intent-projection.service';
import { SamIntentProjectionService, ProjectSourcesSoughtResult } from '../intent/sam-intent-projection.service';
import { IntentRecomputeService, ProjectionSurface } from '../signals/intent-recompute.service';

const DEFAULT_RECOMPUTE_ROUNDS = 25;
const TED_PROVIDER = 'ted';
const OPENFDA_PROVIDER = 'openfda';
const SAMGOV_PROVIDER = 'samgov';

export interface ExternalIntentTarget {
  workspaceId: string;
  icpId: string;
}

/** ICP → 确定性解析出的查询面（解析与摄取/投影拆层：本身零出网）。 */
export interface ResolvedIntentTarget extends ExternalIntentTarget {
  cpvCodes: string[];
  buyerCountries: string[]; // ISO-3（TED 查询格式；投影端归 alpha-2）
  fdaProductCodes: string[];
  fdaPanelFallbackCodes?: string[];
  naicsCodes: string[]; // SAM.gov（美国联邦市场，无国别维）
  /** 白名单空间在只读别名无码时的核对结果（applied 时 naicsCodes 取自冻结产品的别名或已确认计划里的精修结果）。 */
  naicsPlanRefinement?: NaicsPlanRefinementCheck;
  error?: string;
}

export interface ExternalIntentIcpResult {
  workspaceId: string;
  icpId: string;
  cpvCodes: number;
  fdaProductCodes: number;
  fdaPanelFallbackCodes?: number;
  naicsCodes: number;
  naicsPlanRefinement?: NaicsPlanRefinementCheck;
  tenders?: ProjectTendersResult;
  clearances?: ProjectClearancesResult;
  sourcesSought?: ProjectSourcesSoughtResult;
  error?: string;
}

/** 两 provider 的 live kill-switch 态（`DataProvider.status === 'ENABLED'`）。sweep 摄取后单次重读、thread 给逐 ICP 投影。 */
export interface LiveProviderState {
  ted: boolean;
  openfda: boolean;
  samgov: boolean;
}

/** 过期后 intent 复算汇总（可观测；truncated=达轮上限未扫尽的 workspace 数，下轮 sweep 续）。 */
export interface ExternalIntentRecomputeSummary {
  workspacesRecomputed: number;
  companiesRebuilt: number;
  companiesCleared: number;
  truncated: number;
  error?: string;
}

/** 读取共享信号并通过租户事务更新 ACTIVE ICP 的意向投影。 */
export function createExternalIntentActivities(deps: {
  prisma: PrismaService;
  taxonomy: TaxonomyResolver;
  ownerDb?: PrismaClient;
}) {
  const tedProj = new TedIntentProjectionService({ prisma: deps.prisma });
  const openfdaProj = new OpenFdaIntentProjectionService({ prisma: deps.prisma });
  const samProj = new SamIntentProjectionService({ prisma: deps.prisma });
  const recomputeSvc = new IntentRecomputeService({ prisma: deps.prisma });

  /** live kill-switch：拉取前重读 data_provider 状态（ownerDb 只读；缺失 → 全停）。 */
  async function liveEnabled(): Promise<LiveProviderState> {
    if (!deps.ownerDb) return { ted: false, openfda: false, samgov: false };
    const rows = await deps.ownerDb.dataProvider.findMany({
      where: { key: { in: [TED_PROVIDER, OPENFDA_PROVIDER, SAMGOV_PROVIDER] } },
      select: { key: true, status: true },
    });
    return {
      ted: rows.some((p) => p.key === TED_PROVIDER && p.status === 'ENABLED'),
      openfda: rows.some((p) => p.key === OPENFDA_PROVIDER && p.status === 'ENABLED'),
      samgov: rows.some((p) => p.key === SAMGOV_PROVIDER && p.status === 'ENABLED'),
    };
  }

  return {
    /**
     * 枚举待投影目标（全部 ACTIVE ICP）+ 两 provider 的 data_provider kill-switch 状态（ops 一键停）。
     * ownerDb 缺失（未注入）→ 空，不跑（不误当全启用）。
     */
    async listExternalIntentTargets(args?: { limit?: number }): Promise<{
      targets: ExternalIntentTarget[];
      tedEnabled: boolean;
      openfdaEnabled: boolean;
      samgovEnabled: boolean;
    }> {
      if (!deps.ownerDb) return { targets: [], tedEnabled: false, openfdaEnabled: false, samgovEnabled: false };
      const live = await liveEnabled();
      if (!live.ted && !live.openfda && !live.samgov) return { targets: [], tedEnabled: live.ted, openfdaEnabled: live.openfda, samgovEnabled: live.samgov }; // 全停 → 不枚举

      // **无静默截断**：默认枚举全部 ACTIVE ICP（loop 收口要求每个 ICP 最终都被投影）。给了 arbitrary
      // take 上限 + orderBy updatedAt desc 会**永久饿死**旧 ICP（同 backlog id>cursor 防活锁的教训）。
      // `limit` 仅供单测/有界跑；生产 schedule 不传 → 全量。超大规模再上 lastSweptAt 水位列增量。
      const icps = await deps.ownerDb.icpDefinition.findMany({
        where: { status: 'ACTIVE' },
        select: { id: true, workspaceId: true },
        orderBy: { id: 'asc' }, // 稳定序（非 updatedAt，避免"最近编辑优先"倾斜）
        ...(args?.limit ? { take: args.limit } : {}),
      });
      return { targets: icps.map((i) => ({ workspaceId: i.workspaceId, icpId: i.id })), tedEnabled: live.ted, openfdaEnabled: live.openfda, samgovEnabled: live.samgov };
    },

    /**
     * ICP → 确定性解析 CPV/FDA 码（零出网零 LLM：allowLlm:false，调度里不臆造码、可复现）。
     * 稀疏 companyAttributes 兜底：复用 ICP 已存 discovery 查询计划的 filters.industry 补 industry 词。
     */
    async resolveExternalIntentTarget(args: ExternalIntentTarget): Promise<ResolvedIntentTarget> {
      const out: ResolvedIntentTarget = { ...args, cpvCodes: [], buyerCountries: [], fdaProductCodes: [], naicsCodes: [] };
      if (!deps.ownerDb) return out;

      const icp = await deps.ownerDb.icpDefinition.findUnique({
        where: { id: args.icpId },
        select: { workspaceId: true, version: true, companyAttributes: true, targetMarkets: true },
      });
      if (!icp || icp.workspaceId !== args.workspaceId) return out;

      const plan = await deps.ownerDb.discoveryQueryPlan.findFirst({
        where: { icpId: args.icpId, workspaceId: args.workspaceId },
        orderBy: { updatedAt: 'desc' },
        select: { queries: true },
      });
      const planned = (Array.isArray(plan?.queries) ? plan!.queries : []) as unknown as PlanQueryShape[];

      const attrs = (icp.companyAttributes ?? {}) as Record<string, unknown>;
      const industryTerms = collectIndustryTerms(icp.companyAttributes, planned);
      const targetCountries = boundedTargetCountries(icp.targetMarkets);
      const product = attrs.product ? String(attrs.product) : undefined;
      const tradeSide = attrs.trade_side ? String(attrs.trade_side) : undefined;

      try {
        const cpv = await resolveIcpToCpv(
          deps.taxonomy,
          { industryTerms, product, targetCountries },
          { allowLlm: false, workspaceId: args.workspaceId },
        );
        out.cpvCodes = cpv.cpvCodes;
        out.buyerCountries = cpv.buyerCountries;
      } catch (err) {
        out.error = `cpv: ${String(err).slice(0, 120)}`;
      }
      try {
        const fda = await resolveIcpToFda(
          deps.taxonomy,
          { industryTerms, product, tradeSide, targetCountries },
          { allowLlm: false, workspaceId: args.workspaceId },
        );
        out.fdaProductCodes = fda.productCodes;
        if (fda.panelFallbackCodes.length) out.fdaPanelFallbackCodes = fda.panelFallbackCodes;
      } catch (err) {
        out.error = `${out.error ? out.error + '; ' : ''}fda: ${String(err).slice(0, 120)}`;
      }
      // 试点中有冻结选品时，不能先用可编辑的 product 命中旧别名或回退整个行业。
      const pilot = naicsPlanRefineAllowed(args.workspaceId);
      if (!pilot || !readFrozenProductScope(icp.companyAttributes).isExplicitScope) {
        try {
          const naics = await resolveIcpToNaics(
            deps.taxonomy,
            { industryTerms, product, targetCountries },
            { allowLlm: false, workspaceId: args.workspaceId },
          );
          out.naicsCodes = naics.naicsCodes;
        } catch (err) {
          out.error = `${out.error ? out.error + '; ' : ''}naics: ${String(err).slice(0, 120)}`;
          return out;
        }
      }
      // 只读别名没有得到码时，白名单空间才继续：SAM.gov 开启且 ICP 属于本空间时，读本空间该 ICP 最新一份已确认计划，
      // 先按冻结的单一确认产品只读核对平台别名，再核对计划里的精修结果。只读、不调用模型、不回写计划；
      // 核对失败或读取异常都保持上面只读别名的结果，也不置 error（不影响 TED/FDA 复算）。
      if (!out.naicsCodes.length && pilot) {
        try {
          const live = await liveEnabled();
          const plan = live.samgov && icp.workspaceId === args.workspaceId
            ? await deps.ownerDb.discoveryQueryPlan.findFirst({
                where: { workspaceId: args.workspaceId, icpId: args.icpId, status: { in: ['READY', 'EXECUTED'] } },
                orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
                select: { id: true, workspaceId: true, icpId: true, status: true, queries: true },
              })
            : null;
          const check = await checkPlanNaicsRefinement(deps.taxonomy, {
            workspaceId: args.workspaceId,
            samgovEnabled: live.samgov,
            icp: {
              id: args.icpId, workspaceId: icp.workspaceId, version: icp.version,
              companyAttributes: icp.companyAttributes, targetMarkets: icp.targetMarkets,
            },
            plan,
          });
          out.naicsPlanRefinement = check;
          if (check.status === 'applied') out.naicsCodes = [check.code];
        } catch {
          out.naicsPlanRefinement = { status: 'rejected', reason: 'read_failed' };
          console.warn('[external-intent] naics plan refinement read failed');
        }
      }
      return out;
    },

    /**
     * 从有效的 source_signal 和 web_watch 重建租户投影，清除已过期的属性。
     * 投影面 = 本 workspace 全部 ICP 的 surfaces 之并（`resolved` 逐 ICP 的 cpv/国别/FDA 码）——**必须与增量
     * 投影同一过滤面**，否则跨 CPV/跨 ICP 他源信号会被误注入（见 IntentRecomputeService 头注）。
     * 有界：单 workspace 分页复算至多 DEFAULT_RECOMPUTE_ROUNDS 轮（防单轮 grind 全量）；触顶记 truncated，下轮 sweep 续。
     * 幂等：重建结果与既有实质相同 → 不写（与增量投影有公共不动点）。
     */
    async recomputeExpiredIntent(args: {
      targets: ResolvedIntentTarget[];
      maxRounds?: number;
    }): Promise<ExternalIntentRecomputeSummary> {
      const out: ExternalIntentRecomputeSummary = { workspacesRecomputed: 0, companiesRebuilt: 0, companiesCleared: 0, truncated: 0 };
      // 逐 workspace 聚合投影面（同 workspace 多 ICP → surfaces 之并）。
      // 🔴 解析失败（t.error）的 ICP **绝不**贡献投影面：其空码是"投影面未知"而非"真无 TED/FDA 面"——
      // 若据此以空面复算，recomputeCompany 会把该 workspace 里 TED/FDA-derived 的 intent 当"无匹配事件"清除
      // （一次瞬时解析抖动即抹掉整租户 Intent 维，下轮才自愈）。跳过 → 保留既有 intent 不动（复审 HIGH）。
      const byWs = new Map<string, ProjectionSurface[]>();
      for (const t of args.targets) {
        if (t.error) continue; // 解析失败/不完整：投影面未知，不参与复算（不据空面误清）
        const surfaces = byWs.get(t.workspaceId) ?? [];
        if (t.cpvCodes.length && t.buyerCountries.length) surfaces.push({ provider: 'ted', cpvCodes: t.cpvCodes, buyerCountries: t.buyerCountries });
        if (t.fdaProductCodes.length) surfaces.push({ provider: 'openfda', productCodes: t.fdaProductCodes });
        // 🔴 SAM **不进 recompute 面**（Codex P2 #2/#5）：recompute 不带 provider kill-switch flag，若在此重放缓存
        // samgov 信号会（a）绕过 samgovEnabled 停用闸（DISABLED 仍复活缓存 Sources Sought intent）、
        // （b）先于 projectSourcesSought 建好 intent 事件→投影幂等跳过→漏写 sam_disclaimer/marker/provenance
        // （合规红线：市场信号免责声明缺失）。SAM 投影（projectSourcesSought）幂等、每 sweep 跑、恒写 marker+
        // disclaimer+evidence 且受 samgovEnabled 门——是**唯一权威写入者**。代价：过期 SAM 事件不经 recompute 剪除
        // （评分 60d 半衰期已衰减到≈0；SAM=非 PII 机构事实，存储限制不急）——记档 fast-follow 若需专门过期收敛。
        byWs.set(t.workspaceId, surfaces);
      }
      const maxRounds = Math.max(1, args.maxRounds ?? DEFAULT_RECOMPUTE_ROUNDS);
      for (const [workspaceId, surfaces] of byWs) {
        // 空聚合面（本 workspace 全部 ICP 都无 CPV/FDA 面）→ 跳过：本 sweep 无 TED/FDA 收敛面可算，
        // 绝不以空面调 recomputeWorkspace（否则同样把 TED/FDA intent 误清）。web_watch 收敛归其自身 sweep。
        if (!surfaces.length) continue;
        out.workspacesRecomputed += 1;
        let cursor: string | undefined;
        let rounds = 0;
        for (; rounds < maxRounds; rounds += 1) {
          const r = await recomputeSvc.recomputeWorkspace(workspaceId, { surfaces, cursor });
          out.companiesRebuilt += r.companiesRebuilt;
          out.companiesCleared += r.companiesCleared;
          if (!r.nextCursor) break;
          cursor = r.nextCursor;
        }
        if (rounds >= maxRounds) out.truncated += 1; // 未扫尽（下轮 sweep 从头续；幂等，无副作用）
      }
      return out;
    },

    /**
     * live kill-switch 快照（fast-follow 单次读优化）：workflow 摄取后调**一次**，把结果 thread 给逐 ICP
     * `projectExternalIntentForIcp`——把「每 ICP 一次 owner-DB 读」降到「每 sweep 一次」。取的是**投影阶段开始前一刻**
     * 的 live 态（摄取全程若 ops 关停即反映）；投影仍逐 ICP AND 各自捕获标志。缺省不注入时投影自读兜底（防御纵深）。
     */
    async liveProviderState(): Promise<LiveProviderState> {
      return liveEnabled();
    },

    /**
     * 对一个 ICP 从 source_signal **只读投影**（零出网）：TED 招标 + openFDA 清关 → 本租户 canonical。
     * 各 provider 独立 enabled 门；单 provider 投影失败 fail-safe 不阻断另一个。
     */
    async projectExternalIntentForIcp(args: ResolvedIntentTarget & {
      tedEnabled: boolean;
      openfdaEnabled: boolean;
      samgovEnabled: boolean;
      /** workflow 摄取后单次 liveProviderState 重读的 live 快照；缺省则本活动自读 data_provider（防御纵深）。 */
      live?: LiveProviderState;
    }): Promise<ExternalIntentIcpResult> {
      const out: ExternalIntentIcpResult = {
        workspaceId: args.workspaceId, icpId: args.icpId,
        cpvCodes: args.cpvCodes.length, fdaProductCodes: args.fdaProductCodes.length, naicsCodes: args.naicsCodes?.length ?? 0,
        ...(args.fdaPanelFallbackCodes?.length ? { fdaPanelFallbackCodes: args.fdaPanelFallbackCodes.length } : {}),
        ...(args.naicsPlanRefinement ? { naicsPlanRefinement: args.naicsPlanRefinement } : {}),
        ...(args.error ? { error: args.error } : {}),
      };

      // 投影前 **live 门控 DataProvider kill-switch**（Codex #56 P1 收口 + fast-follow 单次读优化）：
      // tedEnabled/openfdaEnabled 是 sweep 头部 listExternalIntentTargets 捕获的、可能已过时的标志——provider 被
      // ops 中途置 DISABLED（schema DataProvider.status = Kill Switch 执行点）时，若只信捕获门会把缓存 source_signal
      // 投进本租户 canonical 造新线索。故用 live 态 AND 捕获标志：**优先用 workflow 摄取后单次 liveProviderState 重读
      // 的 `args.live` 快照**（省每-ICP owner-DB 读）；未注入时自读 liveEnabled() 兜底（直连调用者=测试/verify/未来
      // 调用不被信任，防御纵深）。provider 中途下线本轮即不投影——kill-switch 成为**非破坏性「停一切新活动」**闸。
      //   ⚠️ 刻意**不**在此加 source_policy SUSPENDED 门：SUSPENDED=**停采不停用**（egress-only，见 architecture
      //   §5 两级撤停语义）——停「用」存量信号的正解是 revokeByProvider（翻 REVOKED，投影已按 status='ACTIVE' 剔除）。
      const live = args.live ?? (await liveEnabled());
      const tedOn = args.tedEnabled && live.ted;
      const openfdaOn = args.openfdaEnabled && live.openfda;
      const samOn = args.samgovEnabled && live.samgov;

      if (tedOn && args.cpvCodes.length && args.buyerCountries.length) {
        try {
          out.tenders = await tedProj.projectTenders(args.workspaceId, {
            cpvCodes: args.cpvCodes,
            buyerCountries: args.buyerCountries,
          });
        } catch (err) {
          out.error = `${out.error ? out.error + '; ' : ''}ted: ${String(err).slice(0, 120)}`;
        }
      }

      if (openfdaOn && args.fdaProductCodes.length) {
        try {
          out.clearances = await openfdaProj.projectClearances(args.workspaceId, {
            productCodes: args.fdaProductCodes,
          });
        } catch (err) {
          out.error = `${out.error ? out.error + '; ' : ''}openfda: ${String(err).slice(0, 120)}`;
        }
      }

      if (samOn && args.naicsCodes?.length) {
        try {
          out.sourcesSought = await samProj.projectSourcesSought(args.workspaceId, {
            naicsCodes: args.naicsCodes,
          });
        } catch (err) {
          out.error = `${out.error ? out.error + '; ' : ''}samgov: ${String(err).slice(0, 120)}`;
        }
      }
      return out;
    },
  };
}

export type ExternalIntentActivities = ReturnType<typeof createExternalIntentActivities>;
