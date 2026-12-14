/**
 * BI-15 first-contact draft helpers (design `2026-10-10-lead-delivery-loop-design.md` §7).
 *
 * Everything here is pure: the fact table given to the model, the reply-entry footer
 * appended by code after generation, and the weekly-report cell. The model never sees a
 * contact, and the footer never comes from the model.
 */
import { deriveFitReasonCodes } from './reason-codes';
import { leadSignals } from './lead-package';
import { searchLanguagesForMarkets } from '../discovery/search-localization';
import { resolveMarketPack } from '../discovery/pack-runtime-bridge';
import { readSelectionMarker } from '../company/offering-selection';
import { isNavigationNoiseOffering } from '../discovery/offering-noise-filter';
import {
  findLeakedExcludedProductsInDraft,
  scopeSellerMaterialsForOutreach,
  type OutreachClaimCandidate,
  type OutreachOfferingCandidate,
  type ScopedOutreachMaterialsResult,
} from '../icp/product-selection-scope';

export {
  findLeakedExcludedProductsInDraft,
  scopeSellerMaterialsForOutreach,
  type OutreachClaimCandidate,
  type OutreachOfferingCandidate,
  type ScopedOutreachMaterialsResult,
};

export interface OutreachFact {
  readonly key: string;
  readonly text: string;
}

export interface OutreachSellerInput {
  readonly id?: string;
  readonly name: string;
  readonly website: string | null;
  readonly summary: string | null;
  readonly claims: readonly {
    readonly id: string;
    readonly companyId?: string;
    readonly type: string;
    readonly statement: string;
    readonly status?: string;
    readonly validUntil?: Date | string | null;
    readonly hasDocumentEvidence?: boolean;
  }[];
  readonly offerings: readonly {
    readonly id: string;
    readonly companyId?: string;
    readonly name: string;
    readonly description: string | null;
    readonly attributes?: unknown;
  }[];
  readonly icp?: {
    readonly id?: string;
    readonly companyId: string;
    readonly version?: number;
    readonly companyAttributes?: unknown;
  };
  readonly now?: Date;
}

export interface OutreachBuyerInput {
  readonly name: string;
  readonly domain: string | null;
  readonly country: string | null;
  readonly attributes: unknown;
}

export interface OutreachLeadInput {
  readonly fitVerdict: string | null;
  readonly totalScore: number | null;
  readonly queue: string | null;
  readonly scores: unknown;
  readonly scoreDetail: unknown;
}

export interface SellerReplyContact {
  readonly sellerName: string;
  readonly website: string | null;
  readonly email: string | null;
  readonly whatsapp: string | null;
}

/** Design §9: the draft is model output and must never read as ready-to-send. */
export const OUTREACH_DRAFT_LEGAL_NOTE = '草稿，需人工审阅；平台未发送';

/**
 * E-186：当正文已通过事实验证但中文译文缺失且单次重译仍未成功时，保留正文待人工审阅的占位译文。
 * 满足 lead_outreach_draft.body_zh 长度 1..4000 约束，无需改表结构。
 */
export const OUTREACH_DRAFT_TRANSLATION_PENDING_TEXT =
  '[中文译文待补：已自动重试翻译一次未成功，原文正文已保留供人工审阅]';

export const OUTREACH_TRANSLATION_RETRY_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  required: ['body_zh'],
  properties: {
    body_zh: { type: 'string', maxLength: 4000 },
  },
} as const;

export function outreachTranslationRetryPrompt(
  subject: string,
  body: string,
  language: string,
): string {
  const name = LANGUAGE_NAMES[language] ?? language;
  return [
    `请将下面这封已核验的 ${name}（${language}）开发信正文忠实翻译为简体中文，输出 JSON 字段 body_zh。`,
    '严格要求：只做忠实翻译，不得新增、推测或改写任何产品、认证、合作案例、价格、联系人或承诺。',
    `主题（参考上下文）：${subject}`,
    `正文：\n${body}`,
  ].join('\n\n');
}

export interface OutreachDraftStalenessResult {
  readonly stale: boolean;
  readonly reasons: readonly string[];
}

function maxTimestampMs(dates: ReadonlyArray<Date | null | undefined>): number {
  let max = -Infinity;
  for (const date of dates) {
    if (date instanceof Date) {
      const ms = date.getTime();
      if (Number.isFinite(ms) && ms > max) max = ms;
    }
  }
  return max;
}

/**
 * E-184：基于草稿生成时间与引用事实键，确定性判定既有草稿是否因事实版本变化而过期。
 * 事实变化包括：引用的卖方 Claim 被撤销/过期/移除、有效 Claim 发生更新或新增、引用 Offering 移除或更新、
 * 或卖方档案 / ICP / 买家档案在草稿生成之后更新。
 */
export function evaluateOutreachDraftStaleness(
  draft: {
    readonly createdAt: Date;
    readonly usedFacts: unknown;
  },
  current: {
    readonly sellerUpdatedAt?: Date | null;
    readonly icpUpdatedAt?: Date | null;
    readonly buyerUpdatedAt?: Date | null;
    readonly claims: ReadonlyArray<{
      readonly id: string;
      readonly updatedAt?: Date | null;
      readonly verifiedAt?: Date | null;
      readonly createdAt?: Date | null;
    }>;
    readonly offerings: ReadonlyArray<{
      readonly id: string;
      readonly updatedAt?: Date | null;
      readonly createdAt?: Date | null;
    }>;
  },
): OutreachDraftStalenessResult {
  const draftMs = draft.createdAt.getTime();
  if (!Number.isFinite(draftMs)) return { stale: false, reasons: [] };
  const usedFacts = Array.isArray(draft.usedFacts)
    ? draft.usedFacts.filter((item): item is string => typeof item === 'string')
    : [];

  const reasons: string[] = [];
  const currentClaimIds = new Set(current.claims.map((c) => c.id));
  const currentOfferingIds = new Set(current.offerings.map((o) => o.id));

  for (const key of usedFacts) {
    if (key.startsWith('seller.claim:')) {
      const claimId = key.slice('seller.claim:'.length).trim();
      if (claimId && !currentClaimIds.has(claimId)) {
        reasons.push('referenced_claim_changed_or_revoked');
        break;
      }
    }
  }
  for (const key of usedFacts) {
    if (key.startsWith('seller.offering:')) {
      const offeringId = key.slice('seller.offering:'.length).trim();
      if (offeringId && !currentOfferingIds.has(offeringId)) {
        reasons.push('referenced_offering_changed_or_removed');
        break;
      }
    }
  }

  const latestClaimMs = maxTimestampMs(
    current.claims.flatMap((c) => [c.updatedAt, c.verifiedAt, c.createdAt]),
  );
  if (latestClaimMs > draftMs) reasons.push('seller_claims_updated');

  const latestOfferingMs = maxTimestampMs(
    current.offerings.flatMap((o) => [o.updatedAt, o.createdAt]),
  );
  if (latestOfferingMs > draftMs) reasons.push('seller_offerings_updated');

  if (current.sellerUpdatedAt && current.sellerUpdatedAt.getTime() > draftMs) {
    reasons.push('seller_profile_updated');
  }
  if (current.icpUpdatedAt && current.icpUpdatedAt.getTime() > draftMs) {
    reasons.push('icp_updated');
  }
  if (current.buyerUpdatedAt && current.buyerUpdatedAt.getTime() > draftMs) {
    reasons.push('buyer_profile_updated');
  }

  return { stale: reasons.length > 0, reasons };
}

const MAX_CLAIM_FACTS = 20;
const MAX_OFFERING_FACTS = 10;
const MAX_FACT_TEXT = 800;
const E164 = /^\+[1-9][0-9]{7,14}$/u;

const LANGUAGE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  de: '德语（Deutsch）',
  en: '英语（English）',
  fr: '法语（Français）',
  it: '意大利语（Italiano）',
  es: '西班牙语（Español）',
  nl: '荷兰语（Nederlands）',
  pl: '波兰语（Polski）',
  cs: '捷克语（Čeština）',
  sv: '瑞典语（Svenska）',
  da: '丹麦语（Dansk）',
  no: '挪威语（Norsk）',
  pt: '葡萄牙语（Português）',
  ja: '日语（日本語）',
  ko: '韩语（한국어）',
  tr: '土耳其语（Türkçe）',
  ar: '阿拉伯语（العربية）',
  vi: '越南语（Tiếng Việt）',
  th: '泰语（ไทย）',
  ms: '马来语（Bahasa Melayu）',
});

export function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
}

export function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

/** Seller WhatsApp numbers are only linkable in E.164 form. */
export function isE164(value: string): boolean {
  return E164.test(value);
}

function clip(value: string, max = MAX_FACT_TEXT): string {
  return value.length > max ? `${value.slice(0, max - 1)}…` : value;
}

/** The buyer's country decides the draft language via Market Pack + localization; unknown markets fall back to English. */
export function outreachDraftLanguage(country: string | null | undefined): string {
  const fromMarketPack = resolveMarketPack(country)?.rule.languages[0];
  return fromMarketPack ?? searchLanguagesForMarkets([country ?? ''])[0] ?? 'en';
}

export function prepareScopedSellerOutreachFacts(input: {
  readonly seller: {
    readonly id: string;
    readonly name: string;
    readonly website: string | null;
    readonly summary: string | null;
  };
  readonly icp: {
    readonly id?: string;
    readonly companyId: string;
    readonly version?: number;
    readonly companyAttributes?: unknown;
  };
  readonly claims: readonly OutreachClaimCandidate[];
  readonly offerings: readonly OutreachOfferingCandidate[];
  readonly now?: Date;
}): {
  readonly scoped: ScopedOutreachMaterialsResult;
  readonly facts: OutreachFact[];
} {
  const scoped = scopeSellerMaterialsForOutreach(input);
  if (!scoped.ok) {
    return { scoped, facts: [] };
  }
  const facts: OutreachFact[] = [{ key: 'seller.name', text: clip(input.seller.name) }];
  if (input.seller.website) facts.push({ key: 'seller.website', text: clip(input.seller.website) });
  if (scoped.summary) facts.push({ key: 'seller.summary', text: clip(scoped.summary) });
  for (const claim of scoped.claims.slice(0, MAX_CLAIM_FACTS)) {
    facts.push({ key: `seller.claim:${claim.id}`, text: clip(`[${claim.type}] ${claim.statement}`) });
  }
  for (const offering of scoped.offerings.slice(0, MAX_OFFERING_FACTS)) {
    facts.push({
      key: `seller.offering:${offering.id}`,
      text: clip(offering.description ? `${offering.name}：${offering.description}` : offering.name),
    });
  }
  return { scoped, facts };
}

export function sellerOutreachFacts(seller: OutreachSellerInput): OutreachFact[] {
  if (seller.icp) {
    const sellerId = seller.id ?? seller.icp.companyId;
    return prepareScopedSellerOutreachFacts({
      seller: {
        id: sellerId,
        name: seller.name,
        website: seller.website,
        summary: seller.summary,
      },
      icp: seller.icp,
      claims: seller.claims,
      offerings: seller.offerings,
      now: seller.now,
    }).facts;
  }
  const nowMs = (seller.now ?? new Date()).getTime();
  const validClaims = seller.claims.filter((claim) => {
    if (seller.id && claim.companyId && claim.companyId !== seller.id) return false;
    if (claim.status !== undefined && claim.status !== 'APPROVED') return false;
    if (claim.hasDocumentEvidence) return false;
    if (claim.validUntil !== undefined && claim.validUntil !== null) {
      const exp = claim.validUntil instanceof Date ? claim.validUntil.getTime() : new Date(claim.validUntil).getTime();
      if (!Number.isFinite(exp) || exp <= nowMs) return false;
    }
    return true;
  });
  const validOfferings = seller.offerings.filter((offering) => {
    if (seller.id && offering.companyId && offering.companyId !== seller.id) return false;
    if (isNavigationNoiseOffering(offering.name)) return false;
    if (readSelectionMarker(offering.attributes)?.selectedByUser === false) return false;
    return true;
  });
  const facts: OutreachFact[] = [{ key: 'seller.name', text: clip(seller.name) }];
  if (seller.website) facts.push({ key: 'seller.website', text: clip(seller.website) });
  if (seller.summary) facts.push({ key: 'seller.summary', text: clip(seller.summary) });
  for (const claim of validClaims.slice(0, MAX_CLAIM_FACTS)) {
    facts.push({ key: `seller.claim:${claim.id}`, text: clip(`[${claim.type}] ${claim.statement}`) });
  }
  for (const offering of validOfferings.slice(0, MAX_OFFERING_FACTS)) {
    facts.push({
      key: `seller.offering:${offering.id}`,
      text: clip(offering.description ? `${offering.name}：${offering.description}` : offering.name),
    });
  }
  return facts;
}

export function buyerOutreachFacts(buyer: OutreachBuyerInput): OutreachFact[] {
  const profile = record(record(buyer.attributes).website_profile);
  const facts: OutreachFact[] = [{ key: 'buyer.name', text: clip(buyer.name) }];
  if (buyer.domain) facts.push({ key: 'buyer.domain', text: clip(buyer.domain) });
  if (buyer.country) facts.push({ key: 'buyer.country', text: clip(buyer.country) });
  const tradeRole = text(profile.trade_role);
  if (tradeRole) facts.push({ key: 'buyer.trade_role', text: tradeRole });
  if (typeof profile.own_manufacturing === 'boolean') {
    facts.push({ key: 'buyer.own_manufacturing', text: profile.own_manufacturing ? 'true' : 'false' });
  }
  const brands = (Array.isArray(profile.carried_brands) ? profile.carried_brands : [])
    .map((entry) => record(entry))
    .flatMap((entry) => {
      const name = text(entry.name);
      if (!name) return [];
      const country = text(entry.country).toUpperCase();
      return [country ? `${name} (${country})` : name];
    });
  if (brands.length) facts.push({ key: 'buyer.carried_brands', text: clip(brands.join('; ')) });
  return facts;
}

export function fitOutreachFacts(lead: OutreachLeadInput): OutreachFact[] {
  const facts: OutreachFact[] = [];
  if (lead.fitVerdict) facts.push({ key: 'fit.verdict', text: lead.fitVerdict });
  if (typeof lead.totalScore === 'number' && Number.isFinite(lead.totalScore)) {
    facts.push({ key: 'fit.score', text: lead.totalScore.toFixed(3) });
  }
  const codes = deriveFitReasonCodes({
    fitVerdict: lead.fitVerdict,
    queue: lead.queue,
    scores: lead.scores,
    scoreDetail: lead.scoreDetail,
  });
  if (codes.length) facts.push({ key: 'fit.reason_codes', text: clip(codes.join('; ')) });
  return facts;
}

/** One fact per signal; same type on the same day gets a stable #n suffix. */
export function signalOutreachFacts(attributes: unknown): OutreachFact[] {
  const seen = new Map<string, number>();
  return leadSignals(attributes).map((signal) => {
    const base = `signal:${signal.type}@${signal.at.slice(0, 10)}`;
    const count = (seen.get(base) ?? 0) + 1;
    seen.set(base, count);
    const key = count === 1 ? base : `${base}#${count}`;
    return {
      key,
      text: clip(signal.url ? `${signal.type}（${signal.at.slice(0, 10)}）${signal.url}` : `${signal.type}（${signal.at.slice(0, 10)}）`),
    };
  });
}

/**
 * Design §7 / E8: the buyer picks the channel. Only channels taken from the seller's own
 * profile are appended, in a fixed order; with no channel the draft ends where the model
 * stopped.
 */
export function replyEntryFooter(contact: SellerReplyContact): string {
  // Every channel is clipped so a pathological profile cannot push the stored body
  // past the table's 4,000-character bound (the model body itself is capped at 1,200).
  const lines: string[] = [];
  if (contact.website) lines.push(`Website: ${clip(contact.website, 500)}`);
  if (contact.email) lines.push(`Email: ${clip(contact.email, 320)}`);
  if (contact.whatsapp && isE164(contact.whatsapp)) {
    lines.push(`WhatsApp: https://wa.me/${contact.whatsapp.slice(1)}`);
  }
  if (!lines.length) return '';
  return ['—', `Reply directly to ${clip(contact.sellerName, 120)}:`, ...lines].join('\n');
}

export function outreachDraftPrompt(facts: readonly OutreachFact[], language: string): string {
  const name = LANGUAGE_NAMES[language] ?? language;
  return [
    `目标国语言：${name}（${language}）。subject 与 body 必须用它书写；body_zh 写 body 的简体中文译文。`,
    '下面每行是一条可用事实，格式「事实键：内容」。只能引用这些事实；不得写入任何未列出的合作、价格、认证、人名、邮箱或电话。',
    ...facts.map((fact) => `- ${fact.key}: ${fact.text}`),
    `used_facts 只能从上面的事实键中选（至少一个）。正文不要写签名或联系方式——平台会在末尾追加卖方自己的回复入口。`,
  ].join('\n');
}

/** Unknown keys or an empty list mean the draft is ungrounded and must be discarded. */
export function ungroundedFacts(
  usedFacts: readonly string[],
  allowedKeys: ReadonlySet<string>,
): string[] {
  const normalized = [...new Set(usedFacts.map((key) => key.trim()))];
  if (normalized.length === 0) return ['<empty>'];
  return normalized.filter((key) => !allowedKeys.has(key));
}

/** Design §5 column 10: subject + body + Chinese translation + the review note, in one cell. */
export function outreachDraftCell(
  draft: { readonly subject: string; readonly body: string; readonly bodyZh: string } | null | undefined,
): string {
  if (!draft) return '';
  return [
    `主题：${draft.subject}`,
    draft.body,
    `中文译文：\n${draft.bodyZh}`,
    OUTREACH_DRAFT_LEGAL_NOTE,
  ].join('\n\n');
}
