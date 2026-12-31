import { requiresVerifiedMarketingConsent } from '../compliance/outreach-jurisdiction-policy';
import { isPendingImageContact } from '../discovery/contact-image-ocr/config';
import { BadRequestException, Injectable } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { createHash } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { canonicalizeSuppressionValue } from '../discovery/suppression-value';
import { classifyContactEmail } from '../discovery/contact-classifier';
import { encryptPiiCandidates, PII_PURPOSE } from '../compliance/pii-crypto';
import {
  confidenceForState,
  type EmailVerificationState,
} from '../discovery/contact-point-verification-state';
import {
  evaluateCatchAllEligibility,
  resolveCatchAllSendPolicyFromEnv,
  type CatchAllSendMode,
  type CatchAllSendTier,
} from '../enrichment/verification/catch-all-policy';
import {
  evaluateMultiChannelOutreachPolicy,
  type MultiChannelEmailRule,
} from './multi-channel-playbook';

/**
 * 联系人可触达性查询（P1-16 引擎侧，ch02 §2.3.10.2）：gain-saas 发送门在批次提交前
 * 问「这批邮箱在引擎里的四态是什么」——发送门此前只查同意/法域/DNC，不知道
 * `contact_point` 是 VALID 还是 RISKY，人工填一条 RISKY 也能发（当前发送开关关闭，
 * 风险为零；本端点把缺口先修在引擎侧）。
 *
 * 口径（与写入器一致）：
 *  - 先按 suppression 同一规范化（小写、trim）canonicalize，再用确定性 `encryptPii`
 *    在 `contact_point.value`（密文）上做等值匹配——密文相等即同邮箱；
 *  - 只返回 `emailHash`（sha256(canonical)，与 DNC 端点同口径），不回传明文邮箱/姓名；
 *  - 未找到 → `found=false, state=UNKNOWN`，不得视为已核实的个人联系点。指定 ID 时只匹配该点。
 *  - 未指定联系点时，同一邮箱命中多条点取最强状态（VALID > CATCH_ALL_RISKY > UNKNOWN > INVALID）——
 *    发送面对的是地址本身，任一 VALID 观测即证明地址可达；
 *  - `catchAllPolicy`：全市场按送达风险控量（默认 `mode=LIMITED`、评分 ≥40、同收件域 1 封/天、
 *    单信箱 5 封/天，env 可调或置 `OFF` 停发）；发信资格还要核对目标市场规则，
 *    发送端另行检查退订、禁联、收件域日限与退信熔断。
 */

export const CONTACT_ELIGIBILITY_MAX_EMAILS = 50;

export interface ContactEligibilityPolicy {
  mode: CatchAllSendMode;
  minScore: number;
  allowed: boolean;
  tier: CatchAllSendTier;
  domainDailyCap?: number;
  mailboxDailyCap?: number;
}

export interface ContactEligibilityD3Policy {
  emailPolicy: MultiChannelEmailRule;
  emailAllowedNow: boolean;
  complianceTag: string;
  requiresArticle14Notice: boolean;
  recommendedSequence: readonly string[];
}

export type ContactRecommendedChannel = 'email' | 'linkedin_first' | 'manual_review';

export interface ContactEligibilityResult {
  emailHash: string;
  buyerCompanyId: string | null;
  countryCode: string | null;
  diffusionCommerciale: boolean | null;
  found: boolean;
  state: EmailVerificationState;
  /** contact_point.confidence（0–100；未找到为 null）。 */
  score: number | null;
  /** 命中的 contact_point id（多行取最强态时随获胜行返回；未找到为 null）。
   *  gain-saas 退信回写 POST /contact-points/{id}/bounce-events 以此寻址。 */
  contactPointId: string | null;
  allowedActions: string[];
  catchAllPolicy: ContactEligibilityPolicy | null;
  /** 查无联系点时为 null。市场不明的已匹配联系点仍需核实本次用途。 */
  d3Policy: ContactEligibilityD3Policy | null;
  /** 推荐首触达通道：D3 需同意 → linkedin_first；允许外发（VALID 或通过送达控量门槛的 CATCH_ALL_RISKY）→ email；其余有领英的 Catch-All → linkedin_first，否则 manual_review。 */
  recommendedChannel: ContactRecommendedChannel;
}

const STATE_RANK: Record<EmailVerificationState, number> = {
  VALID: 3,
  CATCH_ALL_RISKY: 2,
  UNKNOWN: 1,
  INVALID: 0,
};

const ALLOWED_ACTIONS: Record<EmailVerificationState, string[]> = {
  VALID: ['display', 'match', 'outreach'],
  CATCH_ALL_RISKY: ['display', 'match'],
  UNKNOWN: ['display', 'match'],
  INVALID: ['display', 'match'],
};

function invalid(code: string, message: string): never {
  throw new BadRequestException({ error: { code, message } });
}

@Injectable()
export class ContactEligibilityService {
  constructor(private readonly prisma: PrismaService) {}

  canonicalEmail(raw: unknown): string {
    if (typeof raw !== 'string') {
      invalid('OUTREACH_ELIGIBILITY_INVALID_EMAIL', 'email must be a string');
    }
    const canonical = canonicalizeSuppressionValue('email', raw);
    if (!canonical) {
      invalid('OUTREACH_ELIGIBILITY_INVALID_EMAIL', 'email is not a valid address');
    }
    return canonical;
  }

  emailHash(email: string): string {
    return createHash('sha256').update(email).digest('hex');
  }

  /**
   * 批量查询（≤50，与 DNC 同上限）。workspace 由调用方（服务令牌端点）显式给出；
   * 查询走 withWorkspace → RLS 强制租户隔离。
   */
  async check(
    workspaceId: string,
    emails: readonly unknown[],
    target: {
      contactPointId?: string; buyerCompanyId?: string;
      hasExplicitConsent?: boolean; hasPurposeEvidence?: boolean;
    } = {},
  ): Promise<ContactEligibilityResult[]> {
    if (!Array.isArray(emails)) {
      invalid('OUTREACH_ELIGIBILITY_INVALID_BATCH', 'emails must be an array');
    }
    if (emails.length > CONTACT_ELIGIBILITY_MAX_EMAILS) {
      invalid(
        'OUTREACH_ELIGIBILITY_BATCH_TOO_LARGE',
        `at most ${CONTACT_ELIGIBILITY_MAX_EMAILS} emails per check`,
      );
    }
    const point = target.contactPointId?.toLowerCase();
    const buyer = target.buyerCompanyId?.toLowerCase();
    if (((target.hasExplicitConsent !== undefined || target.hasPurposeEvidence !== undefined) && !point && !buyer) ||
        ((point || buyer) && emails.length !== 1)) {
      invalid('OUTREACH_ELIGIBILITY_AMBIGUOUS_TARGET', 'a single address and a bound recipient are required');
    }
    const canonical = [...new Set(emails.map((email) => this.canonicalEmail(email)))];
    if (canonical.length === 0) return [];

    // 确定性加密 → 密文等值匹配（与 contact_point 写入路径同一把 key）。用原始 SQL 而不是
    // Prisma 委托：PII 扩展的 encryptWhere 只加密**字符串** where.value，`{ in: [...] }`
    // 数组不会被加密（会拿明文数组比对密文列，永远 0 命中）；原始 SELECT 由 RLS 兜底租户隔离。
    const ciphertextToEmail = new Map<string, string>();
    for (const email of canonical) {
      for (const ciphertext of encryptPiiCandidates(email, {
        workspaceId,
        purpose: PII_PURPOSE.CONTACT_POINT_VALUE,
      })) {
        ciphertextToEmail.set(ciphertext, email);
      }
    }
    const ciphertexts = [...ciphertextToEmail.keys()];
    const rows = await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.$queryRaw<
        Array<{
          id: string;
          value: string;
          verification_state: string;
          page_location: string;
          status: string;
          confidence: number | null;
          company_id: string | null;
          company_name?: string | null;
          has_linkedin?: boolean | null;
        }>
      >`
        SELECT cp.id, cp.value, cp.verification_state, cp.confidence, cp.page_location, cp.status,
               co.id AS company_id,
               co.name AS company_name,
               EXISTS (
                 SELECT 1 FROM contact_point lp
                 WHERE lp.contact_id = cp.contact_id AND lp.type = 'linkedin'
               ) AS has_linkedin
        FROM contact_point cp
        LEFT JOIN canonical_contact cc ON cc.id = cp.contact_id
        LEFT JOIN canonical_company co ON co.id = cc.company_id
        WHERE cp.workspace_id = ${workspaceId}::uuid AND cp.type = 'email' AND cp.value IN (${Prisma.join(ciphertexts)})`,
    );
    const strongest = new Map<
      string,
      {
        state: EmailVerificationState;
        score: number | null;
        contactPointId: string;
        companyId: string | null;
        companyName: string | null;
        pending: boolean;
        hasLinkedin: boolean;
      }
    >();
    for (const row of rows) {
      // Never use an unrelated contact's stronger state for a bound recipient.
      if ((point && row.id !== point) || (buyer && row.company_id !== buyer)) continue;
      const email = ciphertextToEmail.get(row.value);
      if (!email) continue; // 理论不可达：查询按密文集过滤
      const pending = isPendingImageContact({ pageLocation: row.page_location, status: row.status, verificationState: row.verification_state });
      const state = row.verification_state as EmailVerificationState;
      const existing = strongest.get(email);
      // 同态冲突不能由数据库扫描次序决定能否发信。待复核优先保留，
      // 同级通配邮箱取更保守的有效分数，最后按稳定 ID 决定。显式绑定已在上方过滤。
      const riskScore = (score: number | null) =>
        state === 'CATCH_ALL_RISKY' ? score ?? confidenceForState(state) : 0;
      const preferTie = existing && state === existing.state && (
        pending !== existing.pending ? pending :
          riskScore(row.confidence) !== riskScore(existing.score)
            ? riskScore(row.confidence) < riskScore(existing.score)
            : row.id < existing.contactPointId
      );
      if (!existing || STATE_RANK[state] > STATE_RANK[existing.state] || preferTie) {
        strongest.set(email, {
          state,
          pending,
          score: row.confidence ?? null,
          contactPointId: row.id,
          companyId: row.company_id,
          companyName: row.company_name ?? null,
          hasLinkedin: row.has_linkedin === true,
        });
      }
    }

    // 一个职能邮箱可以没有个人联系点。仅使用本空间已绑定的公司和精确登记号，
    // 同时覆盖原始 sourceAttributes 与归一化后只保留 reg_number 的来源。
    const ids = new Set([...strongest.values()].flatMap((hit) => hit.companyId ? [hit.companyId] : []));
    if (buyer) ids.add(buyer);
    const policies = ids.size === 0 ? [] : await this.prisma.withWorkspace(workspaceId, (tx) =>
      tx.$queryRaw<Array<{ id: string; country: string | null; commercial: boolean | null }>>`
        SELECT co.id, co.country,
               bool_and(CASE lower(trim(flag.value)) WHEN 'false' THEN false WHEN 'true' THEN true END) AS commercial
        FROM public.canonical_company co
        LEFT JOIN LATERAL (
          SELECT co.attributes #>> '{registry,sourceAttributes,diffusionCommerciale}' AS value
          UNION ALL
          SELECT e.attributes ->> 'diffusionCommerciale'
          FROM (
            SELECT coalesce(co.attributes #>> '{registry,reg_number}', co.attributes #>> '{registry,regNumber}') AS reg_number
            WHERE co.attributes #>> '{registry,scheme}' = 'fr_siren'
            UNION ALL
            SELECT r.payload #>> '{identifier,value}'
            FROM public.identity_link l
            JOIN public.raw_source_record r ON r.id = l.raw_record_id AND r.workspace_id = l.workspace_id
            WHERE l.workspace_id = co.workspace_id AND l.canonical_type = 'company' AND l.canonical_id = co.id
              AND r.provider_key = 'registry_frame' AND r.ingest_status = 'ACCEPTED'
              AND r.payload #>> '{identifier,scheme}' = 'fr_siren'
          ) refs
          JOIN public.registry_entity e
            ON e.scheme = 'fr_siren' AND e.country = 'FR' AND e.reg_number = refs.reg_number
        ) flag ON true
        WHERE co.workspace_id = ${workspaceId}::uuid AND co.id IN
          (SELECT value::uuid FROM jsonb_array_elements_text(${JSON.stringify([...ids])}::jsonb))
        GROUP BY co.id, co.country
      `,
    );
    const byCompany = new Map(policies.map((company) => [company.id, company]));
    const catchAllConfig = resolveCatchAllSendPolicyFromEnv();

    return canonical.map((email) => {
      const hit = strongest.get(email);
      const company = byCompany.get(buyer ?? hit?.companyId ?? '');
      const countryCode = company?.country?.trim().toUpperCase() || null;
      const diffusionCommerciale = company?.commercial ?? null;
      const state = hit?.state ?? 'UNKNOWN';
      const emailType = classifyContactEmail(email).emailType;
      const isPersonalEmail = emailType === 'personal' || emailType === 'other';
      const d3Decision =
        hit
          ? evaluateMultiChannelOutreachPolicy({
              country: countryCode,
              companyName: hit.companyName ?? '',
              isPersonalEmail,
              // A company channel has no contactPointId. Require the same buyer
              // in both the recipient lookup and the scoped company policy.
              hasExplicitConsent: target.hasExplicitConsent === true &&
                (!!point || (!!buyer && company?.id === buyer && hit.companyId === buyer)),
              hasPurposeEvidence: !!(point || buyer) && target.hasPurposeEvidence === true,
              diffusionCommerciale,
            })
          : null;
      const d3Policy: ContactEligibilityD3Policy | null = d3Decision
        ? {
            emailPolicy: d3Decision.emailPolicy,
            emailAllowedNow: d3Decision.emailAllowedNow,
            complianceTag: d3Decision.complianceTag,
            requiresArticle14Notice: d3Decision.requiresArticle14Notice,
            recommendedSequence: d3Decision.recommendedSequence,
          }
        : null;
      let catchAllPolicy: ContactEligibilityPolicy | null = null;
      if (!hit?.pending && state === 'CATCH_ALL_RISKY') {
        const effectiveScore = hit?.score ?? confidenceForState('CATCH_ALL_RISKY');
        const evalResult = evaluateCatchAllEligibility(
          {
            state: 'CATCH_ALL_RISKY',
            score: effectiveScore,
            country: countryCode,
          },
          catchAllConfig,
        );
        catchAllPolicy = {
          mode: catchAllConfig.mode,
          minScore: catchAllConfig.grayMinScore,
          allowed: evalResult.eligible,
          tier: evalResult.tier,
          domainDailyCap: catchAllConfig.domainDailyCap,
          mailboxDailyCap: catchAllConfig.mailboxDailyCap,
        };
      }
      const baseActions = !hit
        ? []
        : state === 'CATCH_ALL_RISKY' && catchAllPolicy?.allowed
          ? ['display', 'match', 'outreach']
          : ALLOWED_ACTIONS[state];
      const allowedActions =
        hit?.pending || (d3Policy && !d3Policy.emailAllowedNow)
          ? baseActions.filter((action) => action !== 'outreach')
          : [...baseActions];
      // Distinct from outreach. Only a verified, same-thread manual reply may
      // consume this action. Never qualify a pending or undeliverable point.
      if (hit && !hit.pending && baseActions.includes('outreach') &&
          requiresVerifiedMarketingConsent(countryCode) && d3Policy?.emailPolicy === 'CONSENT_REQUIRED') {
        allowedActions.push('reply');
      }
      const recommendedChannel: ContactRecommendedChannel =
        d3Policy && d3Policy.emailPolicy === 'CONSENT_REQUIRED' && !d3Policy.emailAllowedNow
          ? 'linkedin_first'
          : allowedActions.includes('outreach')
            ? 'email'
            : state === 'CATCH_ALL_RISKY' && hit?.hasLinkedin
              ? 'linkedin_first'
              : 'manual_review';
      return {
        emailHash: this.emailHash(email),
        buyerCompanyId: company?.id ?? null,
        countryCode,
        diffusionCommerciale,
        found: hit !== undefined,
        state,
        score: hit ? hit.score : null,
        contactPointId: hit?.contactPointId ?? null,
        allowedActions,
        catchAllPolicy,
        d3Policy,
        recommendedChannel,
      };
    });
  }
}
