/**
 * D3 法域合规多通道外联路由与护栏（Batch 1.3-A）：
 *
 * 严格落实 D3 法域分流矩阵（零猜测、确定性规则）：
 *  - CA（CASL）/ AE（阿联酋 PDPL）/ SA（沙特 PDPL）：冷邮一律 `CONSENT_REQUIRED`；
 *  - GB / UK：缺少可核验的收件人及本次用途依据时，营销邮件待核，送达风险另判；
 *  - DE / AT / CH / EU 严格法域：冷邮个人箱需记录 LIA + Art.14 通知（DE/AT 优先建议 A 级职能箱、供应商门户、
 *    领英人工 1:1 破冰与邮件附卖方入站 `wa.me`），**严禁主动外呼 WhatsApp**；
 *  - US（CAN-SPAM）：允许 S 级直邮 + 法定主体/物理地址/退订页脚 + 领英 + 卖方入站 `wa.me`；
 *  - 拉美/亚非拉温热白名单市场（BR/MX/CO/CL/PE/AR/IN/ID/MY/TH/VN/PH/ZA）：
 *    仅在满足 4 重护栏（官网显式公开商务 `wa.me` + 未命中 `phone`/`whatsapp` 抑制 + 含退订句 + 纯人工点击）
 *    时允许人工 `wa.me` 外呼，严禁自动化群发。
 */
import { normalizeJurisdiction } from '../compliance/jurisdiction';
import { canonicalizeSuppressionValue } from '../discovery/suppression-value';
import { normalizeMarketCode, resolveRuntimePacks } from '../discovery/pack-runtime-bridge';

export type MultiChannelEmailRule = 'ALLOWED_WITH_FOOTER' | 'LEGITIMATE_INTEREST_STRICT' | 'CONSENT_REQUIRED' | 'REVIEW_REQUIRED';

export interface MultiChannelOutreachInput {
  readonly country: string | null | undefined;
  readonly companyName: string;
  readonly isPersonalEmail: boolean;
  readonly hasExplicitConsent?: boolean;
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
  const normalizedCode = normalizeMarketCode(rawCountry) ?? rawCountry;
  const jurisdiction = normalizeJurisdiction(normalizedCode);
  const { d3Posture } = resolveRuntimePacks({
    markets: normalizedCode ? [normalizedCode] : [],
  }).outreachHints;
  const consent = Boolean(input.hasExplicitConsent);
  const wa = evaluateWhatsappOutbound({
    manualOutboundWhatsappAllowed: d3Posture.manualOutboundWhatsappAllowed,
    publicBusinessWhatsappUrl: input.publicBusinessWhatsappUrl,
    suppressedPhones: input.suppressedPhones,
  });

  if (jurisdiction === 'UK' || d3Posture.emailPolicy === 'REVIEW_REQUIRED' ||
      ['KP', 'IR', 'SY', 'CU'].includes(normalizedCode)) {
    // 本入口判断主动外联。布尔同意和公司名都无法把本次内容绑定至对方明确请求的答复。
    return {
      countryCode: jurisdiction === 'UK' ? 'GB' : normalizedCode,
      emailPolicy: 'REVIEW_REQUIRED',
      emailAllowedNow: false,
      requiresArticle14Notice: input.isPersonalEmail,
      requiresLiaRecord: input.isPersonalEmail,
      ukCorporateSubscriberVerified: null,
      manualLinkedInAllowed: true,
      sellerInboundWhatsappAllowed: true,
      manualOutboundWhatsappAllowed: false,
      outboundWhatsappBlockedReason: 'JURISDICTION_WHATSAPP_OUTBOUND_BLOCKED',
      recommendedSequence: ['inbound_inquiry_only'],
      complianceTag: jurisdiction === 'UK' ? 'GB:REVIEW_REQUIRED' : `${normalizedCode}:REVIEW_REQUIRED`,
    };
  }

  if (d3Posture.emailPolicy === 'CONSENT_REQUIRED') {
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
      complianceTag: d3Posture.complianceTag,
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
