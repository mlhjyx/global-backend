import { PrismaClient } from '@prisma/client';
import { CURRENT_RULE_VERSION, DATA_ACTIONS, JURISDICTIONS, JurisdictionRule, PolicyEffect } from './data-rights.types';

/**
 * jurisdiction_policy 系统种子（v2，按主体法域审计）。平台级规则数据行，
 * 部署期经 owner 连接 upsert（同 source_policy/data_provider seed 机制，幂等）。
 * DataRightsService 只读加载。**LLM 绝不参与**——这是确定性数据。
 */

type SeedRow = Omit<JurisdictionRule, 'id'>;
const V = CURRENT_RULE_VERSION;

function row(
  subjectJurisdiction: JurisdictionRule['subjectJurisdiction'],
  processorJurisdiction: JurisdictionRule['processorJurisdiction'],
  dataClass: JurisdictionRule['dataClass'],
  action: JurisdictionRule['action'],
  effect: PolicyEffect,
  opts?: { retentionDays?: number | null; article14Required?: boolean; note?: string },
): SeedRow {
  return {
    subjectJurisdiction,
    processorJurisdiction,
    dataClass,
    action,
    effect,
    requiresLawfulBasis: effect === 'ALLOW_WITH_BASIS',
    article14Required: opts?.article14Required ?? false,
    retentionDays: opts?.retentionDays ?? null,
    ruleVersion: V,
    note: opts?.note ?? null,
  };
}

// 触达许可由 SaaS 发信规则判定。按法域保留独立行，供审计及告知使用。
/** red 保留期上限（天）——RETAIN 判定的元数据，供保留期 sweep 使用（本 PR 不接线）。 */
const RED_RETENTION_DAYS = 730;

function buildSeed(): SeedRow[] {
  const rows: SeedRow[] = [
    row('*', '*', 'green', '*', 'ALLOW', { note: '公司事实无限制（GLEIF/官方 CC0/CC BY）' }),
    row('*', '*', 'amber', '*', 'ALLOW', { note: '职能邮箱 info@/sales@（Recital 14 非个人数据，ePrivacy）' }),
  ];

  for (const subject of JURISDICTIONS) {
    for (const action of DATA_ACTIONS) {
      rows.push(
        row(subject, '*', 'red', action, 'ALLOW', {
          retentionDays: action === 'RETAIN' ? RED_RETENTION_DAYS : null,
          article14Required:
            (subject === 'EU' || subject === 'UK') && (action === 'STORE' || action === 'OUTREACH'),
        }),
      );
    }
  }

  // 不再单独为处理地设置审批行，所有处理地使用相同规则。
  return rows;
}

export const JURISDICTION_POLICY_SEED: readonly SeedRow[] = buildSeed();

/** owner 连接可写 jurisdiction_policy 的最小面。 */
type JurisdictionPolicyDb = { jurisdictionPolicy: PrismaClient['jurisdictionPolicy'] };

/** 幂等 upsert 全部种子行。返回写入行数。 */
export async function seedJurisdictionPolicy(db: JurisdictionPolicyDb): Promise<number> {
  for (const r of JURISDICTION_POLICY_SEED) {
    await db.jurisdictionPolicy.upsert({
      where: {
        subjectJurisdiction_processorJurisdiction_dataClass_action_ruleVersion: {
          subjectJurisdiction: r.subjectJurisdiction,
          processorJurisdiction: r.processorJurisdiction,
          dataClass: r.dataClass,
          action: r.action,
          ruleVersion: r.ruleVersion,
        },
      },
      update: {
        effect: r.effect,
        requiresLawfulBasis: r.requiresLawfulBasis,
        article14Required: r.article14Required,
        retentionDays: r.retentionDays ?? null,
        note: r.note ?? null,
      },
      create: { ...r, retentionDays: r.retentionDays ?? null, note: r.note ?? null },
    });
  }
  return JURISDICTION_POLICY_SEED.length;
}
