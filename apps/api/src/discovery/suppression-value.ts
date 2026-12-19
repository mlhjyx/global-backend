import type { Prisma } from '@prisma/client';
import { cleanEmail, cleanName } from '../acquisition/clean';
import { canonicalDomain } from './canonical-domain';

/** 多通道抑制类型（D3：在原有邮箱/域名/公司名之外覆盖 phone 与 whatsapp E.164 号码抑制）。 */
export const CHANNEL_SUPPRESSION_TYPES = ['email', 'domain', 'company_name', 'phone', 'whatsapp'] as const;
export type ChannelSuppressionType = (typeof CHANNEL_SUPPRESSION_TYPES)[number];

/** 仅拦发信/联系（不拦收录/显示）的工作空间渠道禁联类型。 */
export const WORKSPACE_CHANNEL_SUPPRESSION_TYPES = ['email', 'phone', 'whatsapp'] as const;
export type WorkspaceChannelSuppressionType = (typeof WORKSPACE_CHANNEL_SUPPRESSION_TYPES)[number];

/** 读侧返回的渠道禁联状态（当前空间或平台硬退信）。 */
export interface ChannelSuppressionStatus {
  readonly suppressed: boolean;
  readonly reason: string | null;
  readonly actorId: string | null;
  readonly suppressedAt: string | null;
  readonly revocable: boolean;
  readonly scope: 'workspace' | 'global' | null;
}

export const NOT_SUPPRESSED_CHANNEL_STATUS: ChannelSuppressionStatus = Object.freeze({
  suppressed: false,
  reason: null,
  actorId: null,
  suppressedAt: null,
  revocable: false,
  scope: null,
});

export interface WorkspaceSuppressionFact {
  readonly type: string;
  readonly value: string;
  readonly reason?: string | null;
  readonly protectionClass?: string | null;
  readonly actorId?: string | null;
  readonly createdAt?: Date | string | null;
  readonly updatedAt?: Date | string | null;
  readonly revokedAt?: Date | string | null;
  readonly emailSignals?: readonly { readonly signalType: string }[];
}

/** Only select kinds for ordinary projections. Source and withdrawal identifiers stay in management. */
export const ACTIVE_EMAIL_SIGNAL_KINDS = {
  where: { revokedAt: null },
  distinct: ['signalType'] as ['signalType'],
  select: { signalType: true },
} as const;

/** Older callers can supply exact-address rows without the personal-signal projection. */
export async function completeEmailSignalFacts(tx: Prisma.TransactionClient, rows: readonly WorkspaceSuppressionFact[]) {
  const values = [...new Set(rows.flatMap(row => row.type === 'email' && !row.revokedAt &&
    row.emailSignals === undefined ? [row.value] : []))];
  if (!values.length || !tx.suppressionRecord?.findMany) return rows;
  const hydrated = await tx.suppressionRecord.findMany({
    where: { type: 'email', value: { in: values }, revokedAt: null },
    select: { value: true, emailSignals: ACTIVE_EMAIL_SIGNAL_KINDS },
  });
  const byValue = new Map(hydrated.map(row => [row.value, row.emailSignals]));
  return rows.map(row => row.type === 'email' && row.emailSignals === undefined
    ? { ...row, emailSignals: byValue.get(row.value) }
    : row);
}

export const EMAIL_SUPPRESSION_REVIEW_REASON = 'recipient_review';
const EXPLICIT_EMAIL_RESTRICTIONS = ['complaint', 'unsubscribe_link', 'unsubscribe'] as const;
const PERSONAL_EMAIL_REASONS = [...EXPLICIT_EMAIL_RESTRICTIONS, 'recipient_request'] as const;

export function primaryExplicitEmailRestriction(reasons: ReadonlySet<string | null>) {
  return EXPLICIT_EMAIL_RESTRICTIONS.find(reason => reasons.has(reason));
}

export function activeWorkspaceEmailReasons(row: WorkspaceSuppressionFact): string[] {
  if (row.type !== 'email' || row.revokedAt) return [];
  const parentReason = row.reason?.trim().toLowerCase() || 'manual';
  const reasons = new Set([parentReason, ...(row.emailSignals ?? []).map(signal => signal.signalType)]);
  return [...EXPLICIT_EMAIL_RESTRICTIONS.filter(reason => reasons.delete(reason)), ...reasons];
}

export function personalEmailSuppressionReasons(row: WorkspaceSuppressionFact): string[] {
  return activeWorkspaceEmailReasons(row).filter(reason => PERSONAL_EMAIL_REASONS.some(known => known === reason));
}

export function emailSuppressionNeedsReview(row: WorkspaceSuppressionFact): boolean {
  return row.type === 'email' && !row.revokedAt && row.protectionClass === 'LEGAL' &&
    !primaryExplicitEmailRestriction(new Set(activeWorkspaceEmailReasons(row)));
}

export function buildPersonalEmailSuppressionLookup(rows: readonly WorkspaceSuppressionFact[]) {
  const byEmail = new Map<string, string>();
  for (const row of rows) {
    const reason = personalEmailSuppressionReasons(row)[0] ??
      (emailSuppressionNeedsReview(row) ? EMAIL_SUPPRESSION_REVIEW_REASON : null);
    const email = reason && canonicalizeSuppressionValue('email', row.value);
    if (email) byEmail.set(email, reason);
  }
  return (
    points: readonly { type: string; value: string }[],
    exactEmail?: string,
  ): ChannelSuppressionStatus | null => {
    const exclude = exactEmail && canonicalizeSuppressionValue('email', exactEmail);
    const reasons = new Set<string>();
    for (const point of points) {
      if (point.type !== 'email') continue;
      const email = canonicalizeSuppressionValue('email', point.value);
      const reason = email && email !== exclude && byEmail.get(email);
      if (reason) reasons.add(reason);
    }
    const reason = [...PERSONAL_EMAIL_REASONS, EMAIL_SUPPRESSION_REVIEW_REASON].find(candidate => reasons.has(candidate));
    return reason ? { ...NOT_SUPPRESSED_CHANNEL_STATUS, suppressed: true, reason, scope: 'workspace' } : null;
  };
}

/** Show workspace restrictions first while retaining exact workspace protection. */
export function resolveEmailSuppression(
  exact: ChannelSuppressionStatus,
  sibling: ChannelSuppressionStatus | null,
): ChannelSuppressionStatus {
  if (!sibling) return exact;
  if (!exact.suppressed || exact.scope === 'global') return sibling;
  const explicit = primaryExplicitEmailRestriction(new Set([exact.reason, sibling.reason]));
  if (explicit && explicit !== exact.reason) return sibling;
  return exact.revocable ? { ...exact, revocable: false } : exact;
}

/** The battle export displays the first restricted usable mailbox's reason. */
export function emailSuppressionReasonPriority(reason: string | null | undefined): number {
  const personal = PERSONAL_EMAIL_REASONS.findIndex(candidate => candidate === reason);
  if (personal >= 0) return personal;
  if (reason === EMAIL_SUPPRESSION_REVIEW_REASON) return PERSONAL_EMAIL_REASONS.length;
  return PERSONAL_EMAIL_REASONS.length + (reason ? 1 : 2);
}

export interface GlobalHardBounceFact {
  readonly reason: string;
  readonly createdAt?: Date | string | null;
}

/** 仅本空间 email/phone/whatsapp 上由客户手动登记的 recipient_request（PREFERENCE）允许软撤回。 */
export function isWorkspaceSuppressionRevocable(row: {
  readonly type: string;
  readonly reason?: string | null;
  readonly protectionClass?: string | null;
}): boolean {
  return (
    (row.type === 'email' || row.type === 'phone' || row.type === 'whatsapp') &&
    row.protectionClass !== 'LEGAL' &&
    (row.reason ?? '').trim().toLowerCase() === 'recipient_request'
  );
}

const SUPPRESSION_REASON_LABELS: Readonly<Record<string, string>> = Object.freeze({
  recipient_request: '对方要求不再联系',
  recipient_review: '收件人禁联待核',
  unsubscribe_link: '已退订',
  unsubscribe: '已退订',
  complaint: '投诉',
  hard_bounce: '硬退信',
  bounce: '硬退信',
  legal: '法定禁联',
  manual: '手动禁联',
  sanctions_hold: '制裁复核中',
});

/** 导出与界面展示共用的中文禁联原因标签，按原因区分，避免一律写成「已退订」。 */
export function formatSuppressionReasonLabel(reason: string | null | undefined): string {
  const key = (reason ?? '').trim().toLowerCase();
  return Object.hasOwn(SUPPRESSION_REASON_LABELS, key) ? SUPPRESSION_REASON_LABELS[key]! : '已禁联';
}

function isoTimestamp(value: Date | string | null | undefined): string | null {
  if (!value) return null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : null;
}

/**
 * 构建读侧渠道禁联状态查询表：
 *  - 仅计入未撤回（revokedAt == null）的当前空间记录；
 *  - 同 E.164 号码的 `phone` 与 `whatsapp` 双向联动禁联：先查同渠道直接记录（保留其 revocable），
 *    未命中时再查对端渠道同号记录（返回 suppressed=true, scope='workspace', revocable=false，
 *    避免界面在对端无独立记录的渠道上触发 404 撤回）；
 *  - email 若未命中本空间但命中全局硬退信，返回 scope='global' 且 revocable=false。
 */
export function buildChannelSuppressionLookup(
  rows: readonly WorkspaceSuppressionFact[],
  globalHardBounces?: ReadonlyMap<string, GlobalHardBounceFact> | ReadonlySet<string>,
): (type: WorkspaceChannelSuppressionType, rawValue: string) => ChannelSuppressionStatus {
  const byKey = new Map<string, WorkspaceSuppressionFact>();
  for (const row of rows) {
    if (row.revokedAt) continue;
    if (row.type !== 'email' && row.type !== 'phone' && row.type !== 'whatsapp') continue;
    const canonical = canonicalizeSuppressionValue(row.type, row.value);
    if (!canonical) continue;
    byKey.set(`${row.type}\n${canonical}`, row);
  }
  return (type, rawValue) => {
    const canonical = canonicalizeSuppressionValue(type, rawValue);
    if (!canonical) return NOT_SUPPRESSED_CHANNEL_STATUS;
    const tenantHit = byKey.get(`${type}\n${canonical}`);
    if (tenantHit) {
      const parentReason = tenantHit.reason ?? 'manual';
      const emailReasons = activeWorkspaceEmailReasons(tenantHit);
      const reason = emailReasons[0] ?? parentReason;
      return Object.freeze({
        suppressed: true,
        reason,
        actorId: reason === parentReason ? tenantHit.actorId ?? null : null,
        suppressedAt: reason === parentReason ? isoTimestamp(tenantHit.updatedAt ?? tenantHit.createdAt) : null,
        revocable: isWorkspaceSuppressionRevocable(tenantHit) &&
          (type !== 'email' || (!globalHardBounces?.has(canonical) &&
            emailReasons.every(reason => reason === 'recipient_request'))),
        scope: 'workspace' as const,
      });
    }
    if (type === 'phone' || type === 'whatsapp') {
      const peerType: WorkspaceChannelSuppressionType = type === 'phone' ? 'whatsapp' : 'phone';
      const peerHit = byKey.get(`${peerType}\n${canonical}`);
      if (peerHit) {
        return Object.freeze({
          suppressed: true,
          reason: peerHit.reason ?? 'manual',
          actorId: peerHit.actorId ?? null,
          suppressedAt: isoTimestamp(peerHit.updatedAt ?? peerHit.createdAt),
          revocable: false,
          scope: 'workspace' as const,
        });
      }
    }
    if (type === 'email' && globalHardBounces) {
      if (globalHardBounces instanceof Map) {
        const globalHit = globalHardBounces.get(canonical);
        if (globalHit) {
          return Object.freeze({
            suppressed: true,
            reason: globalHit.reason,
            actorId: null,
            suppressedAt: isoTimestamp(globalHit.createdAt),
            revocable: false,
            scope: 'global' as const,
          });
        }
      } else if (globalHardBounces.has(canonical)) {
        return Object.freeze({
          suppressed: true,
          reason: 'hard_bounce',
          actorId: null,
          suppressedAt: null,
          revocable: false,
          scope: 'global' as const,
        });
      }
    }
    return NOT_SUPPRESSED_CHANNEL_STATUS;
  };
}

const MAX_EMAIL_LENGTH = 254;
const MAX_COMPANY_NAME_INPUT_LENGTH = 2048;
const MAX_COMPANY_NAME_LENGTH = 256;

function hasForbiddenCompanyControl(value: string): boolean {
  return Array.from(value).some((character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return (
      codePoint <= 0x08 ||
      codePoint === 0x0b ||
      codePoint === 0x0c ||
      (codePoint >= 0x0e && codePoint <= 0x1f) ||
      codePoint === 0x7f
    );
  });
}

const MAX_PHONE_INPUT_LENGTH = 128;

function canonicalPhone(raw: string): string | null {
  if (!raw.trim() || raw.length > MAX_PHONE_INPUT_LENGTH) return null;
  let candidate = raw.trim();
  const waPath = /^(?:https?:\/\/)?(?:www\.)?wa\.me\/(\+?[0-9][0-9\s\-().]{5,30})/iu.exec(candidate);
  if (waPath) {
    candidate = `+${waPath[1]!.replace(/\D/gu, '')}`;
  } else {
    const waApi = /[?&]phone=(\+?[0-9][0-9\s\-().]{5,30})/iu.exec(candidate);
    if (waApi) {
      candidate = `+${waApi[1]!.replace(/\D/gu, '')}`;
    } else {
      candidate = candidate.replace(/^tel:/iu, '').trim();
    }
  }
  const normalized = candidate
    .replace(/^\+{2,}\s*/u, '+')
    .replace(/^\(\s*\+{1,2}\s*(\d{1,3})\s*\)/u, '+$1')
    .replace(/^\(\s*00\s*([1-9]\d{0,2})\s*\)/u, '+$1')
    .replace(/^\+\s+(?=\d)/u, '+')
    .replace(/^00[\s.\-–—]*(?=[1-9])/u, '+')
    .replace(/^(\+(?!39(?:\D|$)|378(?:\D|$))\d{1,3})[\s.\-–—/]*\(\s*0\s*\)[\s.\-–—/]*/u, '$1 ')
    .replace(/[^\d+]/gu, '');
  if (!normalized.startsWith('+')) return null;
  const digits = normalized.slice(1).replace(/\D/gu, '');
  if (digits.length < 7 || digits.length > 15 || digits.startsWith('0')) return null;
  return `+${digits}`;
}

/**
 * Canonical key shared by suppression writes and company matching.
 * Invalid or unbounded values return null so callers can fail closed before persistence.
 */
export function canonicalizeSuppressionValue(type: string, raw: string): string | null {
  if (typeof raw !== 'string') return null;
  if (type === 'email') {
    if (raw.length > MAX_EMAIL_LENGTH + 2) return null;
    const email = cleanEmail(raw)?.value ?? null;
    if (!email || email.length > MAX_EMAIL_LENGTH) return null;
    const separator = email.lastIndexOf('@');
    const local = email.slice(0, separator);
    if (!local || local.length > 64 || local.startsWith('.') || local.endsWith('.') || local.includes('..')) return null;
    const domain = canonicalDomain(email.slice(separator + 1));
    return domain ? `${local}@${domain}` : null;
  }
  if (type === 'domain') return canonicalDomain(raw);
  if (type === 'company_name') {
    if (raw.length > MAX_COMPANY_NAME_INPUT_LENGTH || hasForbiddenCompanyControl(raw)) return null;
    const name = cleanName(raw.normalize('NFC')).toLowerCase();
    return name && name.length <= MAX_COMPANY_NAME_LENGTH ? name : null;
  }
  if (type === 'phone' || type === 'whatsapp') return canonicalPhone(raw);
  return null;
}

/** Canonicalize legacy stored values at each read boundary; invalid rows stay visible for manual governance. */
export function canonicalizeSuppressionValues(type: string, values: Iterable<string>): Set<string> {
  const canonical = new Set<string>();
  for (const value of values) {
    const normalized = canonicalizeSuppressionValue(type, value);
    if (normalized) canonical.add(normalized);
  }
  return canonical;
}

export function emailDomainMatchesSuppression(
  suppressions: readonly { type: string; value: string; revokedAt?: Date | string | null }[],
  value: string,
): boolean {
  const email = canonicalizeSuppressionValue('email', value);
  if (!email) return false;
  const domain = canonicalizeSuppressionValue('domain', email.split('@')[1]);
  return (
    domain !== null &&
    suppressions.some(
      (row) => !row.revokedAt && row.type === 'domain' && canonicalizeSuppressionValue(row.type, row.value) === domain,
    )
  );
}

export function companyMatchesSuppression(
  rows: ReadonlyArray<{ type: string; value: string; revokedAt?: Date | string | null }>,
  company: { domain?: string | null; name: string },
): boolean {
  const activeRows = rows.filter((row) => !row.revokedAt);
  const domain = company.domain ? canonicalizeSuppressionValue('domain', company.domain) : null;
  const name = canonicalizeSuppressionValue('company_name', company.name);
  const domains = canonicalizeSuppressionValues(
    'domain',
    activeRows.filter((row) => row.type === 'domain').map((row) => row.value),
  );
  const names = canonicalizeSuppressionValues(
    'company_name',
    activeRows.filter((row) => row.type === 'company_name').map((row) => row.value),
  );
  return (!!domain && domains.has(domain)) || (!!name && names.has(name));
}
