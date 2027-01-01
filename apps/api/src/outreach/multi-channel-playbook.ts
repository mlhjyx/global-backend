/**
 * 邮件和 WhatsApp 分别按目标市场的 Market Pack 决定可用渠道。
 * JURIS-01 市场须有明确营销同意，原线程询盘回复和采购门户独立处理。
 * 德国与奥地利的营销邮件需核实同意。法国来源明确拒绝商业推介时停发。
 *  - GB / UK：缺少可核验的收件人及本次用途依据时，营销邮件待核，送达风险另判；
 *  - US（CAN-SPAM）：允许 S 级直邮 + 法定主体/物理地址/退订页脚 + 领英 + 卖方入站 `wa.me`；
 *  - 拉美/亚非拉温热白名单市场（BR/MX/CO/CL/PE/AR/IN/ID/MY/TH/VN/PH/ZA）：
 *    仅在满足 4 重护栏（官网显式公开商务 `wa.me` + 未命中 `phone`/`whatsapp` 抑制 + 含退订句 + 纯人工点击）
 *    时允许人工 `wa.me` 外呼，严禁自动化群发。
 */
import { requiresVerifiedMarketingConsent } from '../compliance/outreach-jurisdiction-policy';
import { normalizeJurisdiction } from '../compliance/jurisdiction';
import { canonicalizeSuppressionValue } from '../discovery/suppression-value';
import { normalizeMarketCode, resolveRuntimePacks } from '../discovery/pack-runtime-bridge';

export type MultiChannelEmailRule = 'ALLOWED_WITH_FOOTER' | 'LEGITIMATE_INTEREST_STRICT' | 'CONSENT_REQUIRED' | 'REVIEW_REQUIRED';

export interface MultiChannelOutreachInput {
  readonly country: string | null | undefined;
  readonly companyName: string;
  readonly isPersonalEmail: boolean;
  readonly hasExplicitConsent?: boolean;
  readonly hasPurposeEvidence?: boolean;
  readonly diffusionCommerciale?: boolean | null;
  readonly publicBusinessWhatsappUrl?: string | null;
  readonly suppressedPhones?: ReadonlySet<string>;
}

export interface MultiChannelOutreachDecision {
  readonly countryCode: string;
  readonly emailPolicy: MultiChannelEmailRule;
  readonly emailAllowedNow: boolean;
  readonly requiresArticle14Notice: boolean;
  readonly requiresLiaRecord: boolean;
  /** @deprecated 现有输入无法核实订阅者身份，保留字段恒为 null。 */
  readonly ukCorporateSubscriberVerified: boolean | null;
  readonly manualLinkedInAllowed: boolean;
  readonly sellerInboundWhatsappAllowed: boolean;
  readonly manualOutboundWhatsappAllowed: boolean;
  readonly outboundWhatsappBlockedReason: string | null;
  readonly recommendedSequence: readonly string[];
  readonly complianceTag: string;
}

const UK_CORPORATE_SUFFIX_RE =
  /\b(?:ltd\.?|limited|plc|p\.l\.c\.|llp|l\.l\.p\.|lp|cic|cio|inc\.?|corp\.?)\b/iu;

/**
 * @deprecated 仅兼容旧的名称匹配调用。名称后缀不能证明订阅者身份或许可。
 */
export function isUkCorporateSubscriber(companyName: string): boolean {
  return UK_CORPORATE_SUFFIX_RE.test(companyName.trim());
}

function evaluateWhatsappOutbound(input: {
  manualOutboundWhatsappAllowed: boolean;
  publicBusinessWhatsappUrl?: string | null;
  suppressedPhones?: ReadonlySet<string>;
}): { allowed: boolean; reason: string | null } {
  if (!input.manualOutboundWhatsappAllowed) {
    return { allowed: false, reason: 'JURISDICTION_WHATSAPP_OUTBOUND_BLOCKED' };
  }
  const raw = (input.publicBusinessWhatsappUrl ?? '').trim();
  if (!raw) {
    return { allowed: false, reason: 'NO_PUBLIC_BUSINESS_WHATSAPP' };
  }
  const canonical = canonicalizeSuppressionValue('whatsapp', raw);
  if (!canonical) {
    return { allowed: false, reason: 'INVALID_WHATSAPP_E164' };
  }
  if (input.suppressedPhones?.has(canonical)) {
    return { allowed: false, reason: 'PHONE_OR_WHATSAPP_SUPPRESSED' };
  }
  return { allowed: true, reason: null };
}

/** 根据目标买家国别 Market Pack（Tier 0/1 195 国）与通道信号，产出确定性 D3 多通道合规路由裁决。 */
export function evaluateMultiChannelOutreachPolicy(
  input: MultiChannelOutreachInput,
): MultiChannelOutreachDecision {
  const rawCountry = (input.country ?? '').trim().toUpperCase();
  const market = normalizeMarketCode(rawCountry);
  const normalizedCode = market ?? rawCountry;
  const jurisdiction = normalizeJurisdiction(normalizedCode);
  const { d3Posture } = resolveRuntimePacks({
    markets: normalizedCode ? [normalizedCode] : [],
  }).outreachHints;
  const consent = input.hasExplicitConsent === true;
  const wa = evaluateWhatsappOutbound({
    manualOutboundWhatsappAllowed: d3Posture.manualOutboundWhatsappAllowed,
    publicBusinessWhatsappUrl: input.publicBusinessWhatsappUrl,
    suppressedPhones: input.suppressedPhones,
  });

  const embargoed = ['KP', 'IR', 'SY', 'CU'].includes(normalizedCode);
  const refused = input.diffusionCommerciale === false;
  const needsConsent = normalizedCode === 'DE' || normalizedCode === 'AT' || requiresVerifiedMarketingConsent(normalizedCode);
  const needsPurpose = jurisdiction === 'UK' || !market;
  if (refused || embargoed || needsPurpose ||
      (!needsConsent && d3Posture.emailPolicy === 'REVIEW_REQUIRED')) {
    // 用途依据由控制面按当次草稿及接收目标复核。普通同意不能替代，禁运和来源拒绝优先。
    const allowed = needsPurpose && !refused && !embargoed && input.hasPurposeEvidence === true;
    return {
      countryCode: jurisdiction === 'UK' ? 'GB' : normalizedCode,
      emailPolicy: 'REVIEW_REQUIRED',
      emailAllowedNow: allowed,
      requiresArticle14Notice: input.isPersonalEmail,
      requiresLiaRecord: input.isPersonalEmail,
      ukCorporateSubscriberVerified: null,
      manualLinkedInAllowed: true,
      sellerInboundWhatsappAllowed: true,
      manualOutboundWhatsappAllowed: false,
      outboundWhatsappBlockedReason: 'JURISDICTION_WHATSAPP_OUTBOUND_BLOCKED',
      recommendedSequence: allowed ? ['email_with_evidence'] : ['inbound_inquiry_only'],
      complianceTag: jurisdiction === 'UK' ? 'GB:REVIEW_REQUIRED' : `${normalizedCode}:REVIEW_REQUIRED`,
    };
  }

  if (needsConsent || d3Posture.emailPolicy === 'CONSENT_REQUIRED') {
    return {
      countryCode: normalizedCode || 'OTHER',
      emailPolicy: 'CONSENT_REQUIRED',
      emailAllowedNow: consent,
      requiresArticle14Notice: d3Posture.requiresArticle14Notice && input.isPersonalEmail,
      requiresLiaRecord: d3Posture.requiresLiaRecord && input.isPersonalEmail,
      ukCorporateSubscriberVerified: null,
      manualLinkedInAllowed: true,
      sellerInboundWhatsappAllowed: true,
      manualOutboundWhatsappAllowed: false,
      outboundWhatsappBlockedReason: wa.reason,
      recommendedSequence: consent
        ? ['email_consented', 'linkedin_copilot', 'vendor_portal']
        : ['linkedin_copilot', 'vendor_portal', 'inbound_inquiry_only'],
      complianceTag: needsConsent ? `${normalizedCode}:CONSENT_REQUIRED` : d3Posture.complianceTag,
    };
  }

  if (
    d3Posture.emailPolicy === 'LEGITIMATE_INTEREST_STRICT' ||
    jurisdiction === 'EU'
  ) {
    const strictPersonal = Boolean(d3Posture.strictPersonalEmailConsent);
    const emailPolicy: MultiChannelEmailRule =
      strictPersonal && input.isPersonalEmail ? 'CONSENT_REQUIRED' : 'LEGITIMATE_INTEREST_STRICT';
    return {
      countryCode: normalizedCode || 'EU',
      emailPolicy,
      emailAllowedNow: emailPolicy === 'CONSENT_REQUIRED' ? consent : true,
      requiresArticle14Notice: input.isPersonalEmail,
      requiresLiaRecord: input.isPersonalEmail,
      ukCorporateSubscriberVerified: null,
      manualLinkedInAllowed: true,
      sellerInboundWhatsappAllowed: true,
      manualOutboundWhatsappAllowed: false,
      outboundWhatsappBlockedReason: wa.reason,
      recommendedSequence: strictPersonal
        ? ['linkedin_copilot', 'vendor_portal', 'functional_dept_email', 'seller_inbound_wa']
        : ['email_li_art14', 'linkedin_copilot', 'vendor_portal', 'seller_inbound_wa'],
      complianceTag: d3Posture.complianceTag,
    };
  }

  if (jurisdiction === 'US') {
    return {
      countryCode: 'US',
      emailPolicy: 'ALLOWED_WITH_FOOTER',
      emailAllowedNow: true,
      requiresArticle14Notice: false,
      requiresLiaRecord: false,
      ukCorporateSubscriberVerified: null,
      manualLinkedInAllowed: true,
      sellerInboundWhatsappAllowed: true,
      manualOutboundWhatsappAllowed: false,
      outboundWhatsappBlockedReason: wa.reason,
      recommendedSequence: ['direct_email_canspam', 'linkedin_copilot', 'seller_inbound_wa'],
      complianceTag: d3Posture.complianceTag,
    };
  }

  return {
    countryCode: normalizedCode || 'OTHER',
    emailPolicy: 'ALLOWED_WITH_FOOTER',
    emailAllowedNow: true,
    requiresArticle14Notice: false,
    requiresLiaRecord: false,
    ukCorporateSubscriberVerified: null,
    manualLinkedInAllowed: true,
    sellerInboundWhatsappAllowed: true,
    manualOutboundWhatsappAllowed: wa.allowed,
    outboundWhatsappBlockedReason: wa.reason,
    recommendedSequence: wa.allowed
      ? ['direct_email_with_footer', 'linkedin_copilot', 'manual_wa_4guardrail']
      : ['direct_email_with_footer', 'linkedin_copilot', 'seller_inbound_wa'],
    complianceTag: wa.allowed
      ? `${normalizedCode}:B2B_FOOTER+WA_MANUAL_4GUARD`
      : d3Posture.complianceTag,
  };
}
