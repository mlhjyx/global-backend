import { cleanEmail } from '../../acquisition/clean';
import { EmailVerifyContext, LawfulBasis, LawfulBasisKind } from '../provider-contract';

/**
 * 邮箱验证门（按产品负责人 2026-12-07 口径更新）：
 *
 *  - 禁联名单（`suppression_list` 全局禁联与本空间公司级/域名禁联）命中 → 一律最先拦截（不探测、不计费）；
 *    按 #1320 口径，单个邮箱的本空间禁联只拦发信，不拦收录与验证。
 *  - 职能邮箱（`kind='role'`）→ 默认自动探测。
 *  - 人名邮箱（`kind='personal'`）→ 默认允许验证（无单条 LIA 亦放行并合成 `legitimate_interest` 依据留痕）；
 *    仅当显式配置 `EMAIL_VERIFY_ALLOW_PERSONAL_WITHOUT_BASIS=false|0|no|off` 或调用方传
 *    `ctx.allowPersonalWithoutBasis = false` 且无有效 `lawfulBasis` 时拦截。
 *  - 验证费用上限、每地址/每公司调用帽与供应商熔断均保持不变。
 *
 * 本模块是**纯逻辑、不触网、不读环境**（env 解析在 {@link resolveEmailVerificationPolicy}），供验证器与服务共用、可单测。
 */

export const LAWFUL_BASIS_KINDS: readonly LawfulBasisKind[] = [
  'legitimate_interest',
  'consent',
  'contract',
  'legal_obligation',
];

/** Read the optional lawful basis from provider configuration. */
export function parseConfiguredLawfulBasis(
  config: unknown,
): LawfulBasis | undefined {
  if (!config || typeof config !== 'object') return undefined;
  const raw = (config as Record<string, unknown>).lawfulBasis;
  if (!raw || typeof raw !== 'object') return undefined;
  const record = raw as Record<string, unknown>;
  if (
    typeof record.basis !== 'string' ||
    !(LAWFUL_BASIS_KINDS as readonly string[]).includes(record.basis)
  ) {
    return undefined;
  }
  return {
    basis: record.basis as LawfulBasisKind,
    ...(typeof record.ref === 'string' ? { ref: record.ref } : {}),
    ...(typeof record.note === 'string' ? { note: record.note } : {}),
  };
}

export interface EmailVerificationPolicy {
  /** 无 lawfulBasis 时是否允许探测人名邮箱（默认 true；显式设 false|0|no|off 关闭）。 */
  allowPersonalWithoutBasis: boolean;
}

export interface EmailGateDecision {
  /** 是否允许对该地址做网络探测（MX/SMTP）。false ⇒ 验证器直接返回 BLOCKED，不触网。 */
  allowed: boolean;
  kind: 'role' | 'personal' | 'invalid';
  /** 该分级是否需要合法性基础（人名邮箱=true）。 */
  requiresLawfulBasis: boolean;
  /** 机器可读的裁决原因（写入 detail / field_evidence）。 */
  reason: string;
  /** 放行人名邮箱所依据的合法性基础（若有）——透传到 verdict 供留痕。 */
  lawfulBasis?: LawfulBasis;
}

/** lawfulBasis 是否有效（basis 必须是已知类型）。ref/note 可空但强烈建议填 LIA 引用。 */
export function isValidLawfulBasis(b?: LawfulBasis | null): b is LawfulBasis {
  return !!b && (LAWFUL_BASIS_KINDS as readonly string[]).includes(b.basis);
}

/**
 * 给要落库的合法性基础补齐审计的「谁/何时」（缺才补，已填则尊重）。用于任何**将被持久化**的 basis——
 * 无论操作者显式断言的还是开关合成的（`allowPersonalWithoutBasis` 合成的 basis 无 who/when），
 * 都必须带断言人 + 时间，审计才可回溯。纯函数（时间由调用方传入，保持可测/不读时钟）。
 */
export function stampLawfulBasis(basis: LawfulBasis, recordedBy: string, recordedAt: string): LawfulBasis {
  return {
    ...basis,
    recordedBy: basis.recordedBy ?? recordedBy,
    recordedAt: basis.recordedAt ?? recordedAt,
  };
}

/**
 * 从 env + 每次调用的显式开关解析策略。
 * 默认允许无单条 LIA 验证人名邮箱（2026-12-07 负责人决策：不设合规卡点，仍遵守禁联与费用熔断）；
 * 仅当显式设置 `EMAIL_VERIFY_ALLOW_PERSONAL_WITHOUT_BASIS=false|0|no|off` 时关闭。
 * `ctx.allowPersonalWithoutBasis` 优先（逐次覆盖）。
 */
export function resolveEmailVerificationPolicy(ctx?: EmailVerifyContext): EmailVerificationPolicy {
  const raw = (process.env.EMAIL_VERIFY_ALLOW_PERSONAL_WITHOUT_BASIS ?? '').trim();
  const envDefault = !/^(0|false|no|off)$/iu.test(raw);
  return { allowPersonalWithoutBasis: ctx?.allowPersonalWithoutBasis ?? envDefault };
}

/**
 * 合规门裁决（纯函数）。分级优先用 ctx.kind，否则用 {@link cleanEmail} 本地部分白名单分级。
 * suppression 命中 > 无效语法 > 职能放行 > 人名（basis / 开关 / 拦截）。
 */
export function evaluateEmailGate(input: {
  email: string;
  kind?: 'role' | 'personal';
  lawfulBasis?: LawfulBasis;
  suppressed?: boolean;
  policy: EmailVerificationPolicy;
}): EmailGateDecision {
  const classified = cleanEmail(input.email);
  const kind = input.kind ?? classified?.kind ?? 'invalid';

  // 禁联名单（deny-list）**永远最先**：先于语法/分级判定。否则畸形但命中禁联的地址会走 invalid
  // 短路→放行，服务层再路由到忽略 ctx 的 sandbox/public_web，可能给禁联地址判非 BLOCKED（Codex P2）。
  if (input.suppressed) {
    return { allowed: false, kind, requiresLawfulBasis: kind === 'personal', reason: 'suppressed' };
  }

  // 无效语法：交给验证器判 INVALID（不探测）；这里不拦，但标 invalid 便于留痕。
  if (kind === 'invalid') {
    return { allowed: true, kind: 'invalid', requiresLawfulBasis: false, reason: 'invalid_syntax' };
  }

  if (kind === 'role') {
    return { allowed: true, kind, requiresLawfulBasis: false, reason: 'role_functional_no_personal_data' };
  }

  // kind === 'personal' —— 处理个人数据，需合法性基础
  if (isValidLawfulBasis(input.lawfulBasis)) {
    return {
      allowed: true,
      kind,
      requiresLawfulBasis: true,
      reason: `personal_with_lawful_basis:${input.lawfulBasis.basis}`,
      lawfulBasis: input.lawfulBasis,
    };
  }
  if (input.policy.allowPersonalWithoutBasis) {
    // 显式开关放行——合成一条 legitimate_interest 依据留痕（note 标明来自开关，供审计追溯）。
    return {
      allowed: true,
      kind,
      requiresLawfulBasis: true,
      reason: 'personal_policy_override',
      lawfulBasis: { basis: 'legitimate_interest', note: 'allowPersonalWithoutBasis switch (no per-record LIA)' },
    };
  }
  return { allowed: false, kind, requiresLawfulBasis: true, reason: 'personal_email_no_lawful_basis' };
}
