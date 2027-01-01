import { requiresVerifiedMarketingConsent, OUTREACH_JURISDICTION_VERSION } from './outreach-jurisdiction-policy';
import {
  DataAction,
  DataRightsContext,
  DataRightsDecision,
  JurisdictionRule,
  PolicyEffect,
} from './data-rights.types';

/**
 * 收口⑥ DataRights 判定引擎（**确定性纯函数**，LLM 绝不参与——ADR-010）。
 * 规则来自 jurisdiction_policy 数据行（含 PIPL 法域对）；本文件不触 DB、不读时钟/env。
 *
 * 禁联优先。营销触达另受精确市场底线约束，公司事实可存储不代表可营销。
 */

const ARTICLE14_ACTIONS: ReadonlySet<DataAction> = new Set<DataAction>(['STORE', 'AI_PROCESS', 'DERIVE', 'OUTREACH']);

/** effect 严格度（同特异度冲突时取更严=fail-safe 偏置）。 */
const EFFECT_RANK: Record<PolicyEffect, number> = {
  DENY: 3,
  REQUIRE_APPROVAL: 2,
  ALLOW_WITH_BASIS: 1,
  ALLOW: 0,
};

/** 该行是否匹配 ctx；返回特异度分（精确维各 +1，通配 0），不匹配返回 -1。 */
function matchScore(rule: JurisdictionRule, ctx: DataRightsContext): number {
  let score = 0;
  if (rule.subjectJurisdiction !== '*') {
    if (rule.subjectJurisdiction !== ctx.subjectJurisdiction) return -1;
    score += 1;
  }
  if (rule.processorJurisdiction !== '*') {
    if (rule.processorJurisdiction !== ctx.processorJurisdiction) return -1;
    score += 1;
  }
  if (rule.dataClass !== '*') {
    if (rule.dataClass !== ctx.dataClass) return -1;
    score += 1;
  }
  if (rule.action !== '*') {
    if (rule.action !== ctx.action) return -1;
    score += 1;
  }
  return score;
}

/** 选最具体规则；同特异度取更严 effect（确定性，与输入顺序无关）。 */
function pickRule(ctx: DataRightsContext, rules: readonly JurisdictionRule[]): JurisdictionRule | null {
  let best: JurisdictionRule | null = null;
  let bestScore = -1;
  for (const r of rules) {
    const s = matchScore(r, ctx);
    if (s < 0) continue;
    if (s > bestScore || (s === bestScore && best !== null && EFFECT_RANK[r.effect] > EFFECT_RANK[best.effect])) {
      best = r;
      bestScore = s;
    }
  }
  return best;
}

export function evaluateDataRights(ctx: DataRightsContext, rules: readonly JurisdictionRule[]): DataRightsDecision {
  const derivedArticle14 =
    ctx.dataClass === 'red' &&
    ARTICLE14_ACTIONS.has(ctx.action) &&
    (ctx.subjectJurisdiction === 'EU' || ctx.subjectJurisdiction === 'UK');

  const make = (over: Partial<DataRightsDecision> & { effect: PolicyEffect; allowed: boolean; reason: string }): DataRightsDecision => ({
    ruleId: null,
    ruleVersion: '',
    requiresLawfulBasis: false,
    article14NoticeRequired: derivedArticle14,
    ...over,
  });

  // 1. 禁联最先（对外动作第一道检查，先于一切）。
  if (ctx.suppressed) {
    return make({ effect: 'DENY', allowed: false, reason: 'suppressed' });
  }

  const rule = pickRule(ctx, rules);
  if (ctx.action === 'OUTREACH') {
    const market = ctx.subjectCountry?.trim().toUpperCase();
    const missingMarket = !market && (ctx.subjectJurisdiction === 'EU' || ctx.subjectJurisdiction === 'OTHER');
    const needsConsent = requiresVerifiedMarketingConsent(market) || requiresVerifiedMarketingConsent(ctx.subjectJurisdiction);
    // Explicit restrictions must still win when a caller supplies consent.
    if (rule?.effect !== 'DENY' && rule?.effect !== 'REQUIRE_APPROVAL' &&
        (missingMarket || (needsConsent && !(ctx.verifiedMarketingConsent === true &&
          ctx.lawfulBasis?.basis === 'consent' && ctx.lawfulBasis.ref?.trim())))) {
      return make({
        effect: 'REQUIRE_APPROVAL', allowed: false, requiresLawfulBasis: true,
        reason: missingMarket ? 'outreach_market_unverified' : 'outreach_consent_not_verified',
        ruleVersion: OUTREACH_JURISDICTION_VERSION,
      });
    }
  } else if (ctx.dataClass === 'green') {
    return make({ effect: 'ALLOW', allowed: true, reason: 'green_company_fact' });
  }

  if (!rule) return make({ effect: 'ALLOW', allowed: true, reason: 'default_allow' });

  const approval = rule.effect === 'REQUIRE_APPROVAL';
  const allowed = rule.effect === 'ALLOW' || rule.effect === 'ALLOW_WITH_BASIS';
  return make({
    effect: allowed ? 'ALLOW' : approval ? 'REQUIRE_APPROVAL' : 'DENY',
    allowed,
    reason: allowed ? `allow:${ctx.action}` : approval ? 'require_approval' : 'policy_deny',
    ruleId: rule.id ?? null,
    ruleVersion: rule.ruleVersion,
    article14NoticeRequired: derivedArticle14 || rule.article14Required,
  });
}
