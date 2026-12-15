/**
 * 20 列受审计多通道作战清表（Battle CSV）行构造器（Batch 1.4-C + Batch 1.8A 升级）。
 *
 * 将已过 DataRights EXPORT / 制裁 / 合成隔离 / 抑制过滤后的线索、决策人、公司联络点、
 * 真实公司信号（Trigger）、评审准则证据组装为 `BattleCsvRow`，
 * 并经 `renderBattleCsv()` 输出带 UTF-8 BOM 与 CWE-1236 公式中和的正式 CSV。
 */
import type { Prisma } from '@prisma/client';
import { classifyContactEmail } from '../discovery/contact-classifier';
import { formatDisplayContactName } from '../discovery/contact-name-review';
import { IMAGE_OCR_PENDING_DISPLAY_TAG, isPendingImageContact } from '../discovery/contact-image-ocr/config';
import { resolveCompanyJurisdiction } from '../discovery/jurisdiction-resolver';
import {
  buildForwardableBlurb,
  buildLinkedInCoPilotPlaybook,
  buildReferralFirstInfoDraft,
  classifyBuyingCommitteeTrack,
  classifyContactChannelTier,
  countryOutreachWindow,
  effectiveEmailVerificationState,
  isUsableOutreachEmailPoint,
  localizedDepartmentLabel,
  prioritizeBuyingCommitteeContacts,
  validateLinkedInConnectionNote,
} from '../enrichment/buying-committee';
import { evaluateMultiChannelOutreachPolicy } from '../outreach/multi-channel-playbook';
import { isPlaceholderContact } from '../discovery/providers/contact-quality-filter';
import { extractCompanySocialProfiles } from '../discovery/company-channels';
import {
  canonicalizeSuppressionValue,
  formatSuppressionReasonLabel,
  NOT_SUPPRESSED_CHANNEL_STATUS,
  type ChannelSuppressionStatus,
  type WorkspaceChannelSuppressionType,
} from '../discovery/suppression-value';
import {
  projectStoredAndFallbackSignals,
  type LeadPackageCompanySignal,
} from '../signals/enrichment-signal-projection';
import { buildSignalIcebreakers, type SignalIcebreakerSuggestion } from '../signals/signal-icebreaker';
import { renderBattleCsv, type BattleCsvRow } from './battle-csv';
export type { BattleCsvRow } from './battle-csv';

export interface BattleContactPoint {
  readonly pageLocation?: string | null;
  readonly type: string;
  readonly value: string;
  readonly status: string;
  readonly verificationState?: string | null;
  readonly sourceType?: string | null;
  readonly verificationMethod?: string | null;
  readonly suppressed?: boolean;
  readonly suppressionReason?: string | null;
}

export interface BattleDecisionMaker {
  readonly id?: string;
  readonly fullName: string;
  /** 为 true 时表示 fullName 由邮箱推测、待核实，不当真名用于称呼或分级，展示需标「推测·待核」。 */
  readonly nameDerivedPendingReview?: boolean;
  readonly title: string | null;
  readonly department: string | null;
  readonly points: readonly BattleContactPoint[];
}

export interface BattleCompanyFact {
  readonly id: string;
  readonly name: string;
  readonly domain: string | null;
  readonly country: string | null;
  readonly attributes: Prisma.JsonValue;
}

export interface BattleLeadFact {
  readonly id: string;
  readonly canonicalCompanyId: string;
  readonly totalScore: number | null;
  readonly fitVerdict: string | null;
  readonly scoreDetail: Prisma.JsonValue;
}

export interface BattleCompanyChannel {
  readonly channel: string;
  readonly value: string;
  readonly status?: string;
  readonly suppression?: ChannelSuppressionStatus;
  readonly review?: 'PENDING';
  readonly review_reason?: 'IMAGE_OCR';
}

export interface BattleJudgmentRecord {
  readonly verdict?: string | null;
  readonly criteria?: Prisma.JsonValue;
}

export interface BattleRowBuildInput {
  readonly lead: BattleLeadFact;
  readonly company: BattleCompanyFact;
  readonly companyContactPoints: readonly { kind: string; value: string; status?: string }[];
  readonly companyContactChannels?: readonly BattleCompanyChannel[];
  readonly decisionMakers: readonly BattleDecisionMaker[];
  readonly draft: { subject: string; body: string } | null;
  readonly judgmentRecord?: BattleJudgmentRecord | null;
  readonly companySignals?: readonly LeadPackageCompanySignal[];
  readonly sellerName?: string | null;
  readonly sellerProductSummary?: string | null;
  readonly sellerInboundFooter?: string | null;
  readonly suppressedPhones?: ReadonlySet<string>;
  readonly lookupChannelSuppression?: (
    type: WorkspaceChannelSuppressionType,
    rawValue: string,
  ) => ChannelSuppressionStatus;
}

const NOISE_SCORE_NOTE_RE = /无(?:真实)?意图信号|暂无意图信号|未检测到(?:真实)?意图信号|no intent signal/iu;
const CJK_SCRIPT_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const STRIP_LINKEDIN_URL_RE = /\b(?:https?:\/\/|www\.)\S+/giu;
const STRIP_LINKEDIN_PLACEHOLDER_RE = /\[[^\]]{1,40}\]|\{[^}]{1,40}\}|<[^>]{1,40}>/gu;
const MAX_EVIDENCE_CHARS = 260;

const FUNCTIONAL_A_TIER_PRIORITY: Readonly<Record<string, number>> = Object.freeze({
  procurement: 0,
  generic_sales: 1,
  management: 2,
  support: 3,
  finance: 4,
});

function parseLinkedinPathname(rawUrl: string): string | null {
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  try {
    const parsed = /^https?:\/\//iu.test(trimmed) ? new URL(trimmed) : new URL(`https://${trimmed}`);
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null;
    const host = parsed.hostname.toLowerCase();
    if (host !== 'linkedin.com' && !host.endsWith('.linkedin.com')) return null;
    return parsed.pathname.toLowerCase();
  } catch {
    return null;
  }
}

function isPersonalLinkedinUrl(url: string): boolean {
  const path = parseLinkedinPathname(url);
  return path !== null && (path.startsWith('/in/') || path.startsWith('/pub/'));
}

function isCompanyLinkedinUrl(url: string): boolean {
  const path = parseLinkedinPathname(url);
  return path !== null && (path.startsWith('/company/') || path.startsWith('/showcase/'));
}

const DEFAULT_PRODUCT_BY_LANGUAGE: Readonly<Record<string, string>> = Object.freeze({
  it: 'componenti e prodotti industriali OEM/ODM',
  de: 'Industrieprodukte (OEM/ODM)',
  es: 'productos industriales OEM/ODM',
  fr: 'produits industriels OEM/ODM',
  pt: 'produtos industriais OEM/ODM',
  en: 'industrial OEM/ODM products',
});

function asRecord(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function extractCarriedBrands(attrs: Record<string, unknown>): string[] {
  const profile = asRecord(attrs.website_profile);
  if (!Array.isArray(profile.carried_brands)) return [];
  const names: string[] = [];
  for (const item of profile.carried_brands) {
    if (typeof item === 'string' && item.trim()) {
      names.push(item.trim());
    } else if (item && typeof item === 'object' && !Array.isArray(item)) {
      const name = (item as { name?: unknown }).name;
      if (typeof name === 'string' && name.trim()) names.push(name.trim());
    }
  }
  return [...new Set(names)];
}

function judgmentLabelRank(label: string): number {
  const normalized = label.toLowerCase();
  if (normalized === 'pass') return 3;
  if (normalized === 'unclear') return 2;
  if (normalized === 'fail') return 1;
  return 0;
}

function extractJudgmentRationales(judgmentRecord: BattleJudgmentRecord | null | undefined): string[] {
  if (!judgmentRecord || !Array.isArray(judgmentRecord.criteria)) return [];
  const items: Array<{
    id: string;
    label: string;
    labelRank: number;
    rationale: string;
    score: number | null;
    index: number;
  }> = [];
  judgmentRecord.criteria.forEach((raw, index) => {
    const rec = asRecord(raw);
    if (rec.applicable === false) return;
    const label = typeof rec.label === 'string' ? rec.label.replace(/\s+/gu, ' ').trim() : '';
    if (label.toLowerCase() === 'not_applicable') return;
    const rationale = typeof rec.rationale === 'string' ? rec.rationale.replace(/\s+/gu, ' ').trim() : '';
    if (!rationale) return;
    const id = typeof rec.id === 'string' ? rec.id.replace(/\s+/gu, ' ').trim() : '';
    const score = typeof rec.score === 'number' && Number.isFinite(rec.score) ? rec.score : null;
    items.push({ id, label, labelRank: judgmentLabelRank(label), rationale, score, index });
  });
  items.sort((a, b) => {
    if (a.score !== null && b.score !== null && a.score !== b.score) return b.score - a.score;
    if (a.labelRank !== b.labelRank) return b.labelRank - a.labelRank;
    if ((b.score !== null) !== (a.score !== null)) return (b.score !== null ? 1 : 0) - (a.score !== null ? 1 : 0);
    return a.index - b.index;
  });
  return items.slice(0, 3).map((item) => {
    const clipped = item.rationale.slice(0, 80);
    if (item.id && item.label) return `${item.id}(${item.label}): ${clipped}`;
    if (item.id) return `${item.id}: ${clipped}`;
    return item.label ? `${item.label}: ${clipped}` : clipped;
  });
}

function clipText(value: string, maxChars: number): string {
  const chars = Array.from(value);
  return chars.length <= maxChars ? value : `${chars.slice(0, maxChars - 1).join('').trimEnd()}…`;
}

function summarizeEvidence(
  lead: BattleLeadFact,
  company: BattleCompanyFact,
  judgmentRecord?: BattleJudgmentRecord | null,
): string {
  const parts: string[] = [];
  const seen = new Set<string>();
  const push = (raw: string): void => {
    const clean = raw.replace(/\s+/gu, ' ').trim();
    if (!clean) return;
    const key = clean.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    parts.push(clean);
  };

  if (lead.fitVerdict) push(`fit=${lead.fitVerdict}`);
  for (const rationale of extractJudgmentRationales(judgmentRecord)) push(rationale);

  const detail = asRecord(lead.scoreDetail);
  if (typeof detail.summary === 'string' && detail.summary.trim()) {
    push(detail.summary.trim().slice(0, 140));
  } else if (typeof detail.reason === 'string' && detail.reason.trim()) {
    push(detail.reason.trim().slice(0, 140));
  }
  if (Array.isArray(detail.notes)) {
    let addedNotes = 0;
    for (const note of detail.notes) {
      if (addedNotes >= 2) break;
      if (typeof note !== 'string') continue;
      const trimmed = note.trim();
      if (!trimmed || NOISE_SCORE_NOTE_RE.test(trimmed)) continue;
      push(trimmed.slice(0, 100));
      addedNotes += 1;
    }
  }

  const attrs = asRecord(company.attributes);
  const profile = asRecord(attrs.website_profile);
  if (typeof profile.trade_role === 'string' && profile.trade_role.trim()) {
    push(`role=${profile.trade_role.trim()}`);
  }
  const brands = extractCarriedBrands(attrs);
  if (brands.length > 0) {
    push(`brands=${brands.slice(0, 4).join(', ')}`);
  }
  if (parts.length === 0 && typeof attrs.industry === 'string' && attrs.industry.trim()) {
    push(attrs.industry.trim().slice(0, 120));
  }
  const combined = parts.join(' | ');
  return combined ? clipText(combined, MAX_EVIDENCE_CHARS) : '已通过匹配与合规校验';
}

function languageForCountry(country: string | null): string {
  const cc = (country ?? '').trim().toUpperCase();
  if (cc === 'DE' || cc === 'AT' || cc === 'CH') return 'de';
  if (cc === 'IT') return 'it';
  if (cc === 'ES' || cc === 'MX' || cc === 'CO' || cc === 'CL' || cc === 'AR') return 'es';
  if (cc === 'BR' || cc === 'PT') return 'pt';
  if (cc === 'FR' || cc === 'BE') return 'fr';
  return 'en';
}

type ChannelSuppressionLookup = (
  type: WorkspaceChannelSuppressionType,
  rawValue: string,
) => ChannelSuppressionStatus;

function resolveEmailSuppression(
  value: string,
  lookup: ChannelSuppressionLookup | undefined,
  hint?: { suppressed?: boolean; suppressionReason?: string | null; suppression?: ChannelSuppressionStatus },
): { suppressed: boolean; reason: string | null } {
  if (hint?.suppressed) {
    return { suppressed: true, reason: hint.suppressionReason ?? null };
  }
  if (hint?.suppression?.suppressed) {
    return { suppressed: true, reason: hint.suppression.reason };
  }
  const status = lookup ? lookup('email', value) : NOT_SUPPRESSED_CHANNEL_STATUS;
  return status.suppressed
    ? { suppressed: true, reason: status.reason }
    : { suppressed: false, reason: null };
}

function isPhoneChannelSuppressed(
  value: string,
  lookup: ChannelSuppressionLookup | undefined,
  suppressedPhones: ReadonlySet<string> | undefined,
  hint?: { suppressed?: boolean; suppression?: ChannelSuppressionStatus },
): boolean {
  if (hint?.suppressed || hint?.suppression?.suppressed) return true;
  if (lookup) return lookup('phone', value).suppressed;
  const canonical = canonicalizeSuppressionValue('phone', value);
  return Boolean(canonical && suppressedPhones?.has(canonical));
}

function isWhatsappChannelSuppressed(
  value: string,
  lookup: ChannelSuppressionLookup | undefined,
  suppressedPhones: ReadonlySet<string> | undefined,
): boolean {
  if (lookup && lookup('whatsapp', value).suppressed) return true;
  const canonical = canonicalizeSuppressionValue('whatsapp', value);
  return Boolean(canonical && suppressedPhones?.has(canonical));
}

function pickBestEmailPoint(
  points: readonly BattleContactPoint[],
  lookup: ChannelSuppressionLookup | undefined,
): { point: BattleContactPoint | null; firstSuppressedReason: string | null } {
  // 禁止把未证实的 pattern_guess 盲猜邮箱或已禁联邮箱选为作战清表首选触达邮箱。
  const usable = points.filter(isUsableOutreachEmailPoint);
  const emails: BattleContactPoint[] = [];
  let firstSuppressedReason: string | null = null;
  for (const point of usable) {
    const sup = resolveEmailSuppression(point.value, lookup, point);
    if (sup.suppressed) {
      if (firstSuppressedReason === null) firstSuppressedReason = sup.reason ?? 'manual';
      continue;
    }
    emails.push(point);
  }
  if (emails.length === 0) return { point: null, firstSuppressedReason };
  const rank = (point: BattleContactPoint): number => {
    const state = effectiveEmailVerificationState(point);
    if (state === 'VALID') return 4;
    if (state === 'CATCH_ALL_RISKY') return 3;
    if (state === 'UNKNOWN') return 2;
    return 1;
  };
  return {
    point: [...emails].sort((a, b) => rank(b) - rank(a))[0] ?? null,
    firstSuppressedReason,
  };
}

function collectSwitchboardChannels(
  switchboardContacts: readonly BattleDecisionMaker[],
  lookup: ChannelSuppressionLookup | undefined,
  suppressedPhones: ReadonlySet<string> | undefined,
): {
  emails: string[];
  phones: string[];
  firstSuppressedEmailReason: string | null;
} {
  const emails: string[] = [];
  const phones: string[] = [];
  let firstSuppressedEmailReason: string | null = null;
  for (const c of switchboardContacts) {
    for (const p of c.points) {
      if (isUsableOutreachEmailPoint(p)) {
        const sup = resolveEmailSuppression(p.value, lookup, p);
        if (sup.suppressed) {
          if (firstSuppressedEmailReason === null) firstSuppressedEmailReason = sup.reason ?? 'manual';
        } else {
          emails.push(p.value);
        }
      } else if (p.type === 'phone' && p.status !== 'INVALID') {
        if (!isPhoneChannelSuppressed(p.value, lookup, suppressedPhones, p)) {
          phones.push(p.value);
        }
      }
    }
  }
  return { emails, phones, firstSuppressedEmailReason };
}

/** 仅按 A 级职能箱（采购>销售>管理>客服>财务）→ 标准总机 role（info@ 等）→ 其余 other 顺序挑选公司回退箱。 */
function pickCompanyFallbackEmail(companyEmails: readonly string[]): string | null {
  let bestFunctional: { email: string; rank: number } | null = null;
  let firstRole: string | null = null;
  let firstOther: string | null = null;
  for (const email of companyEmails) {
    const type = classifyContactEmail(email).emailType;
    const functionalRank = FUNCTIONAL_A_TIER_PRIORITY[type];
    if (functionalRank !== undefined) {
      if (!bestFunctional || functionalRank < bestFunctional.rank) {
        bestFunctional = { email, rank: functionalRank };
      }
      continue;
    }
    if (type === 'role') {
      if (!firstRole) firstRole = email;
      continue;
    }
    if (!firstOther) firstOther = email;
  }
  return bestFunctional?.email ?? firstRole ?? firstOther ?? null;
}

function resolveBattleChannels(
  companyContactPoints: readonly { kind: string; value: string; status?: string }[],
  companyContactChannels: readonly BattleCompanyChannel[],
  companyAttributes: Prisma.JsonValue,
  switchboardContacts: readonly BattleDecisionMaker[],
  leadContact: BattleDecisionMaker | null,
  lookup: ChannelSuppressionLookup | undefined,
  suppressedPhones: ReadonlySet<string> | undefined,
) {
  const leadEmailPick = leadContact
    ? pickBestEmailPoint(leadContact.points, lookup)
    : { point: null, firstSuppressedReason: null };
  const contactEmailPoint = leadEmailPick.point;
  const contactLinkedinPoints = leadContact?.points.filter((p) => p.type === 'linkedin') ?? [];
  // #96-6：用 URL 主机与路径严格区分个人领英（/in/ 或 /pub/）与公司领英（/company/ 或 /showcase/）。
  const contactLinkedin =
    contactLinkedinPoints.find((p) => isPersonalLinkedinUrl(p.value))?.value ?? null;
  const contactCompanyLinkedin =
    contactLinkedinPoints.find((p) => isCompanyLinkedinUrl(p.value))?.value ?? null;

  const socials = extractCompanySocialProfiles(
    companyContactPoints.map((p) => ({ kind: p.kind, value: p.value, status: p.status ?? 'UNVERIFIED' })),
    companyAttributes,
  );
  const socialLinkedin = socials.find((s) => s.platform === 'linkedin')?.url ?? null;
  const companyLinkedin =
    (socialLinkedin && isCompanyLinkedinUrl(socialLinkedin) ? socialLinkedin : null) ??
    contactCompanyLinkedin;
  const rawSocialWhatsapp = socials.find((s) => s.platform === 'whatsapp')?.url ?? null;
  const socialWhatsapp =
    rawSocialWhatsapp && !isWhatsappChannelSuppressed(rawSocialWhatsapp, lookup, suppressedPhones)
      ? rawSocialWhatsapp
      : null;
  const extraSocials = socials
    .filter((s) => s.platform !== 'linkedin' && s.platform !== 'whatsapp')
    .slice(0, 3)
    .map((s) => `${s.platform.toUpperCase()}:${s.url}`);
  const switchboard = collectSwitchboardChannels(switchboardContacts, lookup, suppressedPhones);
  let companySuppressedEmailReason: string | null = switchboard.firstSuppressedEmailReason;
  const companyEmails: string[] = [];
  let pendingOcrEmail: string | undefined;
  for (const ch of companyContactChannels) {
    if (ch.channel !== 'email' || ch.status === 'INVALID') continue;
    const sup = resolveEmailSuppression(ch.value, lookup, ch);
    if (sup.suppressed) {
      if (companySuppressedEmailReason === null) companySuppressedEmailReason = sup.reason ?? 'manual';
      continue;
    }
    if (isPendingImageContact(ch)) pendingOcrEmail ??= ch.value;
    else companyEmails.push(ch.value);
  }
  for (const pt of companyContactPoints) {
    if (pt.kind !== 'email') continue;
    const sup = resolveEmailSuppression(pt.value, lookup);
    if (sup.suppressed) {
      if (companySuppressedEmailReason === null) companySuppressedEmailReason = sup.reason ?? 'manual';
      continue;
    }
    companyEmails.push(pt.value);
  }
  companyEmails.push(...switchboard.emails);

  // M10：优先采用非待核且未禁联的公司明文电话；若仅有图片 OCR 待核电话，则在战报展示时显式标明「图片识别·待核」。
  const phoneChannels = companyContactChannels.filter(
    (c) =>
      c.channel === 'phone' &&
      c.status !== 'INVALID' &&
      !isPhoneChannelSuppressed(c.value, lookup, suppressedPhones, c),
  );
  const nonPendingPhone = phoneChannels.find((c) => !isPendingImageContact(c));
  const pendingOcrPhone = phoneChannels.find(isPendingImageContact);
  const companyPhone =
    nonPendingPhone?.value ??
    switchboard.phones[0] ??
    (pendingOcrPhone ? `${pendingOcrPhone.value}（${IMAGE_OCR_PENDING_DISPLAY_TAG}）` : null);
  const pointWhatsapp =
    companyContactPoints.find(
      (p) =>
        p.kind === 'whatsapp' &&
        !isWhatsappChannelSuppressed(p.value, lookup, suppressedPhones),
    )?.value ?? null;
  const ordinaryEmail = contactEmailPoint?.value ?? pickCompanyFallbackEmail(companyEmails);
  const pendingPersonalEmail = leadContact?.points.find(p =>
    p.type === 'email' && p.status !== 'INVALID' && p.verificationState !== 'INVALID' &&
    isPendingImageContact(p) && !resolveEmailSuppression(p.value, lookup, p).suppressed,
  )?.value;
  const chosenEmail = ordinaryEmail ?? pendingOcrEmail ?? pendingPersonalEmail ?? null;
  const isContactOwnedEmail = contactEmailPoint !== null;
  const chosenVerificationState = effectiveEmailVerificationState(contactEmailPoint);
  const primarySuppressedEmailReason =
    leadEmailPick.firstSuppressedReason ?? companySuppressedEmailReason;
  const emailVerificationDisplayState = !ordinaryEmail && chosenEmail
    ? IMAGE_OCR_PENDING_DISPLAY_TAG
    : chosenEmail === null
      ? primarySuppressedEmailReason !== null
        ? `禁联：${formatSuppressionReasonLabel(primarySuppressedEmailReason)}`
        : chosenVerificationState
      : !isContactOwnedEmail && leadEmailPick.firstSuppressedReason !== null
        ? `${chosenVerificationState}（决策人邮箱禁联：${formatSuppressionReasonLabel(leadEmailPick.firstSuppressedReason)}）`
        : chosenVerificationState;
  const emailClass = ordinaryEmail ? classifyContactEmail(ordinaryEmail).emailType : null;
  const isPersonalOrOtherEmail = emailClass === 'personal' || emailClass === 'other';
  // #96-2：只有真正的 supplier_page 才作为供应商门户升级 B 级；普通 contact_form/form_url/contact_page 仅作备选展示。
  const supplierPortalUrl =
    companyContactPoints.find((p) => p.kind === 'supplier_page')?.value ?? null;
  const contactFormOrPageUrl =
    companyContactPoints.find((p) => p.kind === 'contact_form')?.value ??
    companyContactChannels.find((c) => c.channel === 'form_url' && c.status !== 'INVALID')?.value ??
    companyContactPoints.find((p) => p.kind === 'contact_page')?.value ??
    null;
  return {
    contactLinkedin,
    companyLinkedin,
    supplierPortalUrl,
    contactFormOrPageUrl,
    companyPhone,
    publicWhatsapp: pointWhatsapp ?? socialWhatsapp,
    extraSocials,
    chosenEmail,
    ordinaryEmail,
    isContactOwnedEmail,
    chosenVerificationState,
    emailVerificationDisplayState,
    emailClass,
    isPersonalEmailForPolicy: isPersonalOrOtherEmail,
    isNamedPersonalEmail: isContactOwnedEmail && isPersonalOrOtherEmail,
  };
}

/** 避免把中文 ICP 名/中文主体名直接拼进意/德/英等外语开发信或 LinkedIn 附言。 */
export function sanitizeOutreachTextForLanguage(
  raw: string | null | undefined,
  language: string,
  fallback: string,
): string {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return fallback;
  if (language === 'zh') return trimmed;
  return CJK_SCRIPT_RE.test(trimmed) ? fallback : trimmed;
}

function englishHookForSignal(signal: SignalIcebreakerSuggestion): string | null {
  const cleaned = signal.signalTitle
    .replace(STRIP_LINKEDIN_URL_RE, '')
    .replace(STRIP_LINKEDIN_PLACEHOLDER_RE, '')
    .replace(/\s+/gu, ' ')
    .trim();
  const title = cleaned && !CJK_SCRIPT_RE.test(cleaned) ? clipText(cleaned, 90) : '';
  switch (signal.signalType) {
    case 'JOB_POSTING':
      return title ? `public recruitment information listing “${title}”` : 'your public recruitment information';
    case 'TENDER_AWARDED':
      return title || 'a public award notice mentioning your company';
    case 'TENDER_PUBLISHED':
      return title || 'a public tender notice associated with your company';
    case 'SOURCING_OPENED':
      return title || 'public sourcing information associated with your company';
    case 'NEWS_MENTION':
      return title || 'a public report mentioning your company';
    default:
      return null;
  }
}

function resolveTriggerHook(
  company: BattleCompanyFact,
  companySignals: readonly LeadPackageCompanySignal[] | undefined,
  draft: { subject: string; body: string } | null,
): { triggerHook: string | null; commonGroundHook: string | null } {
  const attrs = asRecord(company.attributes);
  const projected = projectStoredAndFallbackSignals(attrs, companySignals, company.name);
  const icebreakers = buildSignalIcebreakers({
    companyName: company.name,
    signals: projected,
    maxSuggestions: 1,
  });
  const top = icebreakers[0];
  if (top) {
    const datePart = top.detectedAt.slice(0, 10);
    return {
      triggerHook: `[${top.signalType}] ${top.signalTitle} (${datePart}) | ${top.openerEn}`,
      commonGroundHook: englishHookForSignal(top),
    };
  }
  const brands = extractCarriedBrands(attrs);
  if (brands.length > 0) {
    return {
      triggerHook: `官网在售品牌: ${brands.slice(0, 5).join(', ')}`,
      commonGroundHook: null,
    };
  }
  return {
    triggerHook: draft?.subject ?? null,
    commonGroundHook: null,
  };
}

function cleanLinkedInFragment(raw: string): string {
  return raw
    .replace(STRIP_LINKEDIN_URL_RE, '')
    .replace(STRIP_LINKEDIN_PLACEHOLDER_RE, '')
    .replace(/\b(?:pdf|brochure|catalog(?:ue)?|price\s*list|quotation|quote\s+attached)\b/giu, '')
    .replace(/\s+/gu, ' ')
    .trim();
}

function buildValidatedLinkedInNote(args: {
  firstName: string;
  nameDerivedPendingReview?: boolean;
  companyName: string;
  sellerValueProp: string;
  commonGroundHook: string | null;
}): string | null {
  const playbook = buildLinkedInCoPilotPlaybook({
    firstName: args.nameDerivedPendingReview ? '' : args.firstName,
    nameDerivedPendingReview: args.nameDerivedPendingReview,
    language: 'en',
    companyName: args.companyName,
    sellerValueProp: args.sellerValueProp,
    commonGroundHook: args.commonGroundHook,
  });
  const primary = args.commonGroundHook
    ? playbook.templates.common_ground
    : playbook.templates.differentiated_cold;
  if (validateLinkedInConnectionNote(primary).ok) return primary;

  const safeProp = cleanLinkedInFragment(args.sellerValueProp) || DEFAULT_PRODUCT_BY_LANGUAGE.en;
  const fallback = cleanLinkedInFragment(
    buildLinkedInCoPilotPlaybook({
      firstName: args.nameDerivedPendingReview ? '' : cleanLinkedInFragment(args.firstName),
      nameDerivedPendingReview: args.nameDerivedPendingReview,
      language: 'en',
      companyName: cleanLinkedInFragment(args.companyName) || 'your company',
      sellerValueProp: safeProp,
    }).templates.differentiated_cold,
  );
  return validateLinkedInConnectionNote(fallback).ok ? fallback : null;
}

function buildBattleOutreachCopy(args: {
  input: BattleRowBuildInput;
  effectiveCountry: string | null;
  leadContact: BattleDecisionMaker | null;
  track: ReturnType<typeof classifyBuyingCommitteeTrack>;
  channelTier: ReturnType<typeof classifyContactChannelTier>;
  hasChosenEmail: boolean;
  emailClass: ReturnType<typeof classifyContactEmail>['emailType'] | null;
  isPersonalEmail: boolean;
  contactLinkedin: string | null;
  commonGroundHook: string | null;
}): { linkedinNote: string | null; referralInfoDraft: string | null; forwardableBlurb: string } {
  const {
    input,
    effectiveCountry,
    leadContact,
    track,
    channelTier,
    hasChosenEmail,
    emailClass,
    isPersonalEmail,
    contactLinkedin,
    commonGroundHook,
  } = args;
  const language = languageForCountry(effectiveCountry);
  const productFallback = DEFAULT_PRODUCT_BY_LANGUAGE[language] ?? DEFAULT_PRODUCT_BY_LANGUAGE.en;
  const sellerName = sanitizeOutreachTextForLanguage(input.sellerName, language, 'Our Manufacturing Team');
  const sellerProduct = sanitizeOutreachTextForLanguage(input.sellerProductSummary, language, productFallback);
  const linkedinValueProp = sanitizeOutreachTextForLanguage(
    input.sellerProductSummary,
    'en',
    DEFAULT_PRODUCT_BY_LANGUAGE.en,
  );
  // #96-1：按语种映射部门称呼（零汉字），绝不把中文 track.label 写进外语信。
  const targetDepartmentLabel = localizedDepartmentLabel(track.track, language);
  const nameDerivedPendingReview = leadContact?.nameDerivedPendingReview === true;
  const firstName = nameDerivedPendingReview
    ? ''
    : (leadContact?.fullName?.trim().split(/\s+/u)[0] ?? '');
  const linkedinNote =
    contactLinkedin && (firstName || nameDerivedPendingReview)
      ? buildValidatedLinkedInNote({
          firstName,
          nameDerivedPendingReview,
          companyName: input.company.name,
          sellerValueProp: linkedinValueProp,
          commonGroundHook,
        })
      : null;
  // #96-1：具名个人邮箱绝不生成 C 级 info@ 转介请求信；无可发邮箱时也不生成开发信。
  const referralDraft =
    hasChosenEmail && !isPersonalEmail && (channelTier === 'C' || emailClass === 'role')
      ? buildReferralFirstInfoDraft({
          language,
          buyerCompanyName: input.company.name,
          targetDepartmentLabel,
          sellerProductSummary: sellerProduct,
          sellerLegalName: sellerName,
        })
      : null;
  const forwardableBlurb = buildForwardableBlurb({
    language,
    buyerCompanyName: input.company.name,
    targetDept: targetDepartmentLabel,
    sellerProductSummary: sellerProduct,
    sellerLegalName: sellerName,
  });
  return {
    linkedinNote,
    referralInfoDraft: referralDraft
      ? `${referralDraft.subject} — ${referralDraft.body.replace(/\n+/gu, ' ')}`
      : null,
    forwardableBlurb,
  };
}

function formatBattleAltChannels(args: {
  d3: ReturnType<typeof evaluateMultiChannelOutreachPolicy>;
  supplierPortalUrl: string | null;
  contactFormOrPageUrl: string | null;
  companyLinkedin: string | null;
  companyPhone: string | null;
  publicWhatsapp: string | null;
  extraSocials: readonly string[];
}): string | null {
  const {
    d3,
    supplierPortalUrl,
    contactFormOrPageUrl,
    companyLinkedin,
    companyPhone,
    publicWhatsapp,
    extraSocials,
  } = args;
  const portalOrWa = [
    supplierPortalUrl ? `Portal:${supplierPortalUrl}` : null,
    contactFormOrPageUrl && contactFormOrPageUrl !== supplierPortalUrl
      ? `Contact:${contactFormOrPageUrl}`
      : null,
    companyLinkedin ? `Co-LI:${companyLinkedin}` : null,
    companyPhone ? `Tel:${companyPhone}` : null,
    d3.manualOutboundWhatsappAllowed && publicWhatsapp ? `WA:${publicWhatsapp}` : null,
    ...extraSocials,
  ]
    .filter(Boolean)
    .join(' | ');
  return portalOrWa || null;
}

/** 将单条已核准线索转换为 20 列作战表行。 */
export function buildBattleCsvRow(input: BattleRowBuildInput): BattleCsvRow {
  const { lead, company, companyContactPoints, companyContactChannels = [], decisionMakers } = input;
  const namedDecisionMakers = decisionMakers.filter((dm) => !isPlaceholderContact(dm));
  const switchboardContacts = decisionMakers.filter((dm) => isPlaceholderContact(dm));
  const leadContact = prioritizeBuyingCommitteeContacts(namedDecisionMakers, 1)[0] ?? null;
  const channels = resolveBattleChannels(
    companyContactPoints,
    companyContactChannels,
    company.attributes,
    switchboardContacts,
    leadContact,
    input.lookupChannelSuppression,
    input.suppressedPhones,
  );
  const track = classifyBuyingCommitteeTrack(leadContact?.title ?? null);
  const channelTier = classifyContactChannelTier({
    // 仅当 chosenEmail 确属具名联系人个人邮箱时按具名直邮分级，避免把公司回退 other 箱误抬为 B 级个人直邮。
    fullName: channels.isContactOwnedEmail ? (leadContact?.fullName ?? null) : null,
    nameDerivedPendingReview: leadContact?.nameDerivedPendingReview === true,
    title: leadContact?.title ?? null,
    email: channels.ordinaryEmail,
    emailVerificationState: channels.chosenVerificationState,
    linkedinUrl: channels.contactLinkedin,
    // #96-2：仅真正的 supplier_page 才升级 B 级，普通联系页不虚抬分层。
    vendorPortalUrl: channels.supplierPortalUrl,
    publicWhatsappUrl: channels.publicWhatsapp,
  });
  const effectiveCountry =
    (company.country ?? '').trim().toUpperCase() ||
    resolveCompanyJurisdiction({
      name: company.name,
      domain: company.domain,
      country: company.country,
      attributes: company.attributes,
      // #96-5：传入公司渠道表电话，闭合 +39/+49 电话仍判 UNKNOWN 的 Art.14 Fail-Open 漏洞。
      contactChannels: companyContactChannels,
    })?.iso ||
    null;
  const d3 = evaluateMultiChannelOutreachPolicy({
    country: effectiveCountry,
    companyName: company.name,
    isPersonalEmail: channels.isPersonalEmailForPolicy,
    publicBusinessWhatsappUrl: channels.publicWhatsapp,
    suppressedPhones: input.suppressedPhones,
  });
  const trigger = resolveTriggerHook(company, input.companySignals, input.draft);
  const copy = buildBattleOutreachCopy({
    input,
    effectiveCountry,
    leadContact,
    track,
    channelTier,
    hasChosenEmail: channels.ordinaryEmail !== null,
    emailClass: channels.emailClass,
    isPersonalEmail: channels.isNamedPersonalEmail,
    contactLinkedin: channels.contactLinkedin,
    commonGroundHook: trigger.commonGroundHook,
  });
  const vendorPortalOrWhatsapp = formatBattleAltChannels({
    d3,
    supplierPortalUrl: channels.supplierPortalUrl,
    contactFormOrPageUrl: channels.contactFormOrPageUrl,
    companyLinkedin: channels.companyLinkedin,
    companyPhone: channels.companyPhone,
    publicWhatsapp: channels.publicWhatsapp,
    extraSocials: channels.extraSocials,
  });
  return {
    companyName: company.name,
    country: effectiveCountry || 'UNKNOWN',
    domain: company.domain,
    fitScore: lead.totalScore,
    evidenceSummary: summarizeEvidence(lead, company, input.judgmentRecord),
    channelTier,
    contactName: leadContact
      ? formatDisplayContactName(leadContact.fullName, leadContact.nameDerivedPendingReview)
      : null,
    contactTitle: leadContact?.title ?? null,
    committeeTrack: track.label,
    contactEmail: channels.chosenEmail,
    emailVerificationState: channels.emailVerificationDisplayState,
    // #96-6：LinkedIn 主页列仅展示个人领英（/in/ 或 /pub/），公司领英迁至备选通道 Co-LI。
    linkedinUrl: channels.contactLinkedin,
    triggerHook: trigger.triggerHook,
    linkedinNote: copy.linkedinNote,
    referralInfoDraft: copy.referralInfoDraft,
    vendorPortalOrWhatsapp,
    complianceTag: d3.complianceTag,
    sellerInboundFooter: input.sellerInboundFooter ?? null,
    forwardableBlurb: copy.forwardableBlurb,
    outreachWindow: countryOutreachWindow(effectiveCountry),
  };
}

export function renderBattleCsvFromRows(
  rows: readonly BattleCsvRow[],
  maskEmails: boolean,
): string {
  return renderBattleCsv(rows, { maskEmails });
}
