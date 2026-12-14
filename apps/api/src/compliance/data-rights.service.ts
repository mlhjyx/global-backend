import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { evaluateDataRights } from './data-rights.engine';
import {
  CURRENT_RULE_VERSION,
  DataRightsContext,
  DataRightsDecision,
  Jurisdiction,
  JurisdictionRule,
} from './data-rights.types';

/** policy_decision_log 留痕的引用元数据（🔴 只放引用/id，绝不嵌人名/邮箱明文）。 */
export interface PolicyDecisionMeta {
  subjectType?: string | null;
  subjectId?: string | null;
  lawfulBasisRef?: string | null;
  actorId?: string | null;
  correlationId?: string | null;
}

/**
 * 收口⑥ DataRightsService（ADR-010）：确定性存储侧合规判定 + 审计留痕。
 * - 规则来自 jurisdiction_policy（启动 seed，运行时只读加载）；判定走纯引擎 {@link evaluateDataRights}。
 * - **LLM 绝不参与权利判定**。无匹配默认允许，加载错误与无匹配分开处理。
 */
@Injectable()
export class DataRightsService implements OnModuleInit {
  private readonly logger = new Logger(DataRightsService.name);
  private loadFailed = false;
  private rules: JurisdictionRule[] = [];

  constructor(private readonly prisma: PrismaService) {}

  async onModuleInit(): Promise<void> {
    // jurisdiction_policy 由部署期 seed-platform-catalogs 写入；运行时只通过 app_user (this.prisma) 只读加载。
    // 单一产品运行路径：缺 managed dependency 时进程必须能启动做诊断
    // （readiness 由 database 组件关闭）。规则加载失败仅限制依赖政策的判断，
    // 绝不允许在这里抛错杀死 bootstrap。
    try {
      await this.loadRules();
      if (this.rules.length === 0) {
        this.logger.error(
          'jurisdiction_policy is empty — default policy applies until seed-platform-catalogs runs',
        );
      }
    } catch (err) {
      this.loadFailed = true;
      this.logger.error(`jurisdiction_policy loadRules FAILED — DataRights fail-closed with zero rules: ${String(err)}`);
    }
  }

  /** 从 DB 加载当前版本规则到内存缓存（app_user SELECT，无 RLS 平台表）。 */
  async loadRules(): Promise<number> {
    const rows = await this.prisma.jurisdictionPolicy.findMany({
      where: { ruleVersion: CURRENT_RULE_VERSION },
      orderBy: { id: 'asc' },
    });
    this.rules = rows.map(toRule);
    this.loadFailed = false;
    return this.rules.length;
  }

  /** 已加载规则数（测试/健康检查用）。 */
  ruleCount(): number {
    return this.rules.length;
  }

  /** 纯判定（不写日志）——预检/无租户上下文场景。 */
  evaluate(ctx: DataRightsContext): DataRightsDecision {
    const decision = evaluateDataRights(ctx, this.rules);
    if (this.loadFailed && decision.reason === 'default_allow') {
      return { ...decision, allowed: false, effect: 'DENY', reason: 'policy_unavailable' };
    }
    return decision;
  }

  /** 判定 + 写 policy_decision_log（**自开**租户 RLS 事务，append-only）——预检/无外层事务的场景。 */
  async evaluateAndLog(
    workspaceId: string,
    ctx: DataRightsContext,
    meta?: PolicyDecisionMeta,
  ): Promise<DataRightsDecision> {
    const decision = this.evaluate(ctx);
    await this.prisma.withWorkspace(workspaceId, (tx) => this.logDecision(tx, workspaceId, ctx, decision, meta));
    return decision;
  }

  /**
   * 在**调用方提供的事务** tx 内写 policy_decision_log（{@link evaluateAndLog} 的同源 tx 变体）。
   * handoff 类调用方（`LeadService.decide`）要审计留痕与业务写（LeadQualified 交棒）**同事务原子**——
   * 日志与交棒共存亡（不会交棒无日志、也不会日志无交棒），故不另开 withWorkspace（#72 P2）。
   */
  async logDecision(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    ctx: DataRightsContext,
    decision: DataRightsDecision,
    meta?: PolicyDecisionMeta,
  ): Promise<void> {
    await tx.policyDecisionLog.create({
      data: policyDecisionLogRow(workspaceId, { ctx, decision, meta }),
    });
  }

  /**
   * {@link logDecision} 的批量版：一次 INSERT 写多条判定（周报逐行 EXPORT 判权）。
   * 在调用方事务 tx 内执行，与该次导出共存亡；空列表不发语句。
   */
  async logDecisions(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    entries: readonly PolicyDecisionEntry[],
  ): Promise<void> {
    if (entries.length === 0) return;
    await tx.policyDecisionLog.createMany({
      data: entries.map((entry) => policyDecisionLogRow(workspaceId, entry)),
    });
  }
}

/** 一条待留痕的判定：上下文 + 结论 + 引用元数据。 */
export interface PolicyDecisionEntry {
  ctx: DataRightsContext;
  decision: DataRightsDecision;
  meta?: PolicyDecisionMeta;
}

function policyDecisionLogRow(
  workspaceId: string,
  { ctx, decision, meta }: PolicyDecisionEntry,
): Prisma.PolicyDecisionLogCreateManyInput {
  return {
    workspaceId,
    action: ctx.action,
    dataClass: ctx.dataClass,
    subjectJurisdiction: ctx.subjectJurisdiction,
    processorJurisdiction: ctx.processorJurisdiction,
    effect: decision.effect,
    allowed: decision.allowed,
    reason: ctx.action === 'DERIVE' || ctx.action === 'EXPORT'
      ? `${decision.reason}:evidence=${ctx.hasEvidence ?? 'unknown'}`
      : decision.reason,
    ruleId: decision.ruleId,
    ruleVersion: decision.ruleVersion,
    article14Required: decision.article14NoticeRequired,
    subjectType: meta?.subjectType ?? null,
    subjectId: meta?.subjectId ?? null,
    // 🔴 内容最小化：只存 basis 引用（ref），绝不嵌 note/人名/邮箱明文。
    lawfulBasisRef: meta?.lawfulBasisRef ?? ctx.lawfulBasis?.ref ?? null,
    actorId: meta?.actorId ?? null,
    correlationId: meta?.correlationId ?? null,
  };
}

/** DB 行 → 引擎规则（DB 值可信，做类型收敛）。 */
function toRule(r: {
  id: string;
  subjectJurisdiction: string;
  processorJurisdiction: string;
  dataClass: string;
  action: string;
  effect: string;
  requiresLawfulBasis: boolean;
  article14Required: boolean;
  retentionDays: number | null;
  ruleVersion: string;
  note: string | null;
}): JurisdictionRule {
  return {
    id: r.id,
    subjectJurisdiction: r.subjectJurisdiction as Jurisdiction | '*',
    processorJurisdiction: r.processorJurisdiction as Jurisdiction | '*',
    dataClass: r.dataClass as JurisdictionRule['dataClass'],
    action: r.action as JurisdictionRule['action'],
    effect: r.effect as JurisdictionRule['effect'],
    requiresLawfulBasis: r.requiresLawfulBasis,
    article14Required: r.article14Required,
    retentionDays: r.retentionDays,
    ruleVersion: r.ruleVersion,
    note: r.note,
  };
}
