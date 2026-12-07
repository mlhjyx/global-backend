import type { EmailVerificationState } from '../../discovery/contact-point-verification-state';

/**
 * catch-all（CATCH_ALL_RISKY）全市场送达风险控量策略——配置 + 纯函数（2026-12-07 统一口径）。
 *
 * 1. 评分分层：**≥70 正常、40–69 灰度、<40 抑制**（`confidenceForState('CATCH_ALL_RISKY') = 55`，默认落灰度档）。
 * 2. 全市场按送达风险控量：不再限定 US/FR 国家白名单，也不对英国额外要求有限公司法人核验；
 *    德国/奥地利/瑞士/加拿大/阿联酋/沙特等需事先同意的国家仍由 D3/法域合规门拦截，不在本模块重复设合规门。
 * 3. 保守默认限量（env 可调，置 0 即停发）：
 *    - `domainDailyCap = 1`（`CATCH_ALL_DOMAIN_DAILY_CAP`）：同一收件域名每天最多 1 封 catch-all 首封探路，
 *      防止单个全收域格式失准在同日引发成批异步硬退信；
 *    - `mailboxDailyCap = 5`（`CATCH_ALL_MAILBOX_DAILY_CAP`）：单发件信箱每天最多 5 封 catch-all，
 *      按默认信箱日限 30 封、catch-all 15% 经验退信率估算，折算整箱退信率 ~2.5%，低于 3% 退信熔断红线；
 *    - `mode = 'LIMITED'`（`CATCH_ALL_SEND_MODE`）：按控量上限放行；可随时设为 `OFF` 紧急停发。
 */

export type CatchAllSendMode = 'OFF' | 'SHADOW' | 'LIMITED' | 'ON';

/**
 * @deprecated 2026-12-07 起 catch-all 送达控量不再按国家白名单截断（空数组表示适用所有已过法域门的国家）；
 * 保留导出常量避免外部引用断口。
 */
export const CATCH_ALL_GRAY_COUNTRIES = [] as const;

export const DEFAULT_CATCH_ALL_DOMAIN_DAILY_CAP = 1;
export const DEFAULT_CATCH_ALL_MAILBOX_DAILY_CAP = 5;

export interface CatchAllSendPolicyConfig {
  /** 发送模式：LIMITED（默认，按送达风险控量放行）| ON | SHADOW | OFF（一律拒发）。 */
  mode: CatchAllSendMode;
  /** ≥该分数：正常分层。 */
  normalMinScore: number;
  /** ≥该分数且 < normalMinScore：灰度分层；< 该分数抑制。 */
  grayMinScore: number;
  /** 同一收件域名每日 catch-all 首封上限（0 = 停发）。 */
  domainDailyCap: number;
  /** 单发件信箱每日 catch-all 发送上限（0 = 停发）。 */
  mailboxDailyCap: number;
  /**
   * 可选国家白名单覆盖（ISO 3166-1 alpha-2，大写）。
   * 默认空数组 = 不限国家（全市场按送达风险控量，法域合规由 D3/法域门负责）。
   */
  grayCountries: readonly string[];
}

export const DEFAULT_CATCH_ALL_SEND_POLICY: CatchAllSendPolicyConfig = {
  mode: 'LIMITED',
  normalMinScore: 70,
  grayMinScore: 40,
  domainDailyCap: DEFAULT_CATCH_ALL_DOMAIN_DAILY_CAP,
  mailboxDailyCap: DEFAULT_CATCH_ALL_MAILBOX_DAILY_CAP,
  grayCountries: CATCH_ALL_GRAY_COUNTRIES,
};

const VALID_MODES = new Set<CatchAllSendMode>(['OFF', 'SHADOW', 'LIMITED', 'ON']);

/** 从 env 解析策略（缺省用保守默认值；值非法时回退默认并保持区间有效）。 */
export function resolveCatchAllSendPolicyFromEnv(
  env: NodeJS.ProcessEnv = process.env,
): CatchAllSendPolicyConfig {
  const intInRange = (raw: string | undefined, fallback: number, min: number, max: number): number => {
    const parsed = Number.parseInt(raw ?? '', 10);
    return Number.isInteger(parsed) && parsed >= min && parsed <= max ? parsed : fallback;
  };
  const rawMode = (env.CATCH_ALL_SEND_MODE ?? '').trim().toUpperCase() as CatchAllSendMode;
  const mode: CatchAllSendMode = VALID_MODES.has(rawMode)
    ? rawMode
    : DEFAULT_CATCH_ALL_SEND_POLICY.mode;
  const normalMinScore = intInRange(
    env.CATCH_ALL_NORMAL_MIN_SCORE,
    DEFAULT_CATCH_ALL_SEND_POLICY.normalMinScore,
    0,
    100,
  );
  const grayMinScore = Math.min(
    intInRange(env.CATCH_ALL_GRAY_MIN_SCORE, DEFAULT_CATCH_ALL_SEND_POLICY.grayMinScore, 0, 100),
    normalMinScore,
  );
  const domainDailyCap = intInRange(
    env.CATCH_ALL_DOMAIN_DAILY_CAP,
    DEFAULT_CATCH_ALL_SEND_POLICY.domainDailyCap,
    0,
    50,
  );
  const mailboxDailyCap = intInRange(
    env.CATCH_ALL_MAILBOX_DAILY_CAP,
    DEFAULT_CATCH_ALL_SEND_POLICY.mailboxDailyCap,
    0,
    100,
  );
  const countries = (env.CATCH_ALL_GRAY_COUNTRIES ?? '')
    .split(',')
    .map((value) => value.trim().toUpperCase())
    .filter((value) => /^[A-Z]{2}$/u.test(value));
  return {
    mode,
    normalMinScore,
    grayMinScore,
    domainDailyCap,
    mailboxDailyCap,
    grayCountries: countries,
  };
}

export type CatchAllSendTier = 'normal' | 'gray' | 'suppressed';

/** 阈值分层：≥normalMinScore 正常；≥grayMinScore 灰度；其余抑制。 */
export function catchAllSendTier(
  score: number,
  config: Pick<CatchAllSendPolicyConfig, 'normalMinScore' | 'grayMinScore'> = DEFAULT_CATCH_ALL_SEND_POLICY,
): CatchAllSendTier {
  if (score >= config.normalMinScore) return 'normal';
  if (score >= config.grayMinScore) return 'gray';
  return 'suppressed';
}

export interface CatchAllEligibilityInput {
  state: EmailVerificationState;
  score: number;
  /** ISO 3166-1 alpha-2（大小写不敏感；仅在显式配置 grayCountries 覆盖时参与过滤）。 */
  country: string | null | undefined;
}

export interface CatchAllEligibility {
  tier: CatchAllSendTier;
  /** 该地址在 catch-all 送达风控策略下是否允许进入控量发送（仍须通过法域合规门、DNC 与熔断）。 */
  eligible: boolean;
  reason:
    | 'valid_not_catch_all'
    | 'state_not_eligible'
    | 'policy_disabled'
    | 'score_suppressed'
    | 'country_not_whitelisted'
    | 'eligible_normal'
    | 'eligible_gray';
}

/**
 * catch-all 地址的送达风控分层判定（纯函数）：
 *  - VALID 地址不受 catch-all 策略约束（返回 tier=normal、reason=valid_not_catch_all）；
 *  - UNKNOWN / INVALID 一律不可发（UNKNOWN 必须先验证，INVALID 永不发送）；
 *  - CATCH_ALL_RISKY：mode=OFF/SHADOW 或日上限为 0 时拒发；score < grayMinScore 抑制；
 *    其余所有国家（除非显式配置了 grayCountries 白名单覆盖）均允许进入控量发送，
 *    具体收件域日限、信箱日限与退信熔断由发送控制面叠加执行，德国等法域同意门由 D3 策略独立拦停。
 */
export function evaluateCatchAllEligibility(
  input: CatchAllEligibilityInput,
  config: CatchAllSendPolicyConfig = DEFAULT_CATCH_ALL_SEND_POLICY,
): CatchAllEligibility {
  if (input.state === 'VALID') {
    return { tier: 'normal', eligible: true, reason: 'valid_not_catch_all' };
  }
  if (input.state !== 'CATCH_ALL_RISKY') {
    return { tier: 'suppressed', eligible: false, reason: 'state_not_eligible' };
  }
  const tier = catchAllSendTier(input.score, config);
  if (
    config.mode === 'OFF' ||
    config.mode === 'SHADOW' ||
    config.domainDailyCap <= 0 ||
    config.mailboxDailyCap <= 0
  ) {
    return { tier, eligible: false, reason: 'policy_disabled' };
  }
  if (tier === 'suppressed') {
    return { tier, eligible: false, reason: 'score_suppressed' };
  }
  if (config.grayCountries.length > 0) {
    const country = (input.country ?? '').trim().toUpperCase();
    if (!config.grayCountries.includes(country)) {
      return { tier, eligible: false, reason: 'country_not_whitelisted' };
    }
  }
  return {
    tier,
    eligible: true,
    reason: tier === 'normal' ? 'eligible_normal' : 'eligible_gray',
  };
}
