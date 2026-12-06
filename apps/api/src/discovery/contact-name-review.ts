import type { Prisma } from '@prisma/client';

/**
 * S6 ⑧（产品负责人 2026-12-07 裁定）：名录卡片只有个人邮箱、没有显式姓名时，由清晰的
 * `first.last@` 推出的候选姓名写入 `canonical_contact.full_name` 并落一条
 * `field_evidence(entity_type='contact', field='identity.review', value={status:'PENDING', reason:'EMAIL_DERIVED_NAME'})`。
 *
 * 在核实解除之前，这类姓名不得当真名用于外联称呼、模型事实输入、邮箱格式学习或付费查找，
 * 展示类输出保留姓名时必须明确标出「推测·待核」。`AMBIGUOUS`、`UNBOUND` 等其他复核原因不受本规则影响。
 */

export const IDENTITY_REVIEW_FIELD = 'identity.review' as const;
export const EMAIL_DERIVED_NAME_REASON = 'EMAIL_DERIVED_NAME' as const;
export const DERIVED_NAME_DISPLAY_TAG = '推测·待核' as const;

export interface IdentityReviewValue {
  readonly status: string;
  readonly reason: string;
}

export interface ContactIdentityReviewEvidenceRow {
  readonly entityType?: string;
  readonly entityId: string;
  readonly field: string;
  readonly value: unknown;
  readonly fetchedAt?: Date | string;
  readonly id?: string;
}

const GENERIC_OUTREACH_GREETINGS: Readonly<Record<string, string>> = Object.freeze({
  de: 'Guten Tag,',
  it: 'Buongiorno,',
  es: 'Hola,',
  pt: 'Olá,',
  fr: 'Bonjour,',
  nl: 'Goedendag,',
  en: 'Hello,',
});

export function parseIdentityReviewValue(value: unknown): IdentityReviewValue | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const rec = value as { status?: unknown; reason?: unknown };
  if (typeof rec.status !== 'string' || typeof rec.reason !== 'string') return null;
  return { status: rec.status, reason: rec.reason };
}

export function isEmailDerivedNamePendingValue(value: unknown): boolean {
  const parsed = parseIdentityReviewValue(value);
  return parsed !== null && parsed.status === 'PENDING' && parsed.reason === EMAIL_DERIVED_NAME_REASON;
}

function evidenceTimestampMs(value: Date | string | undefined): number | null {
  if (value instanceof Date) {
    const ms = value.getTime();
    return Number.isFinite(ms) ? ms : null;
  }
  if (typeof value === 'string') {
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }
  return null;
}

function isNewerReviewRow(
  candidate: { readonly fetchedAtMs: number | null; readonly id: string },
  current: { readonly fetchedAtMs: number | null; readonly id: string },
): boolean {
  if (candidate.fetchedAtMs !== null && current.fetchedAtMs !== null) {
    if (candidate.fetchedAtMs !== current.fetchedAtMs) {
      return candidate.fetchedAtMs > current.fetchedAtMs;
    }
    return candidate.id > current.id;
  }
  if (candidate.fetchedAtMs !== null && current.fetchedAtMs === null) return true;
  if (candidate.fetchedAtMs === null && current.fetchedAtMs !== null) return false;
  if (candidate.id && current.id && candidate.id !== current.id) {
    return candidate.id > current.id;
  }
  return false;
}

/**
 * 从已读出的 `field_evidence` 列表中按联系人取最新一条 `identity.review` 证据，返回当前仍处于
 * `{ status: 'PENDING', reason: 'EMAIL_DERIVED_NAME' }` 的联系人 ID 集合。
 *
 * - `AMBIGUOUS` / `UNBOUND` 等其他原因不命中；
 * - 未来若追加新一条非 `PENDING` 的 `identity.review`（如人工核实解除），最新记录覆盖旧记录，自动解除标识。
 */
export function emailDerivedNamePendingContactIdsFromEvidence(
  rows: readonly ContactIdentityReviewEvidenceRow[],
): Set<string> {
  const latestByContact = new Map<
    string,
    { readonly fetchedAtMs: number | null; readonly id: string; readonly value: unknown }
  >();
  for (const row of rows) {
    if (row.field !== IDENTITY_REVIEW_FIELD) continue;
    if (row.entityType !== undefined && row.entityType !== 'contact') continue;
    if (!row.entityId) continue;
    const candidate = {
      fetchedAtMs: evidenceTimestampMs(row.fetchedAt),
      id: typeof row.id === 'string' ? row.id : '',
      value: row.value,
    };
    const existing = latestByContact.get(row.entityId);
    if (!existing || isNewerReviewRow(candidate, existing)) {
      latestByContact.set(row.entityId, candidate);
    }
  }
  const pending = new Set<string>();
  for (const [contactId, latest] of latestByContact) {
    if (isEmailDerivedNamePendingValue(latest.value)) {
      pending.add(contactId);
    }
  }
  return pending;
}

/**
 * 在当前租户事务（withWorkspace / RLS）内批量读取联系人的 `identity.review` 最新证据，
 * 返回当前处于 `PENDING + EMAIL_DERIVED_NAME` 的联系人 ID 集合。
 */
export async function loadEmailDerivedNamePendingContactIds(
  tx: Prisma.TransactionClient,
  contactIds: readonly string[],
): Promise<Set<string>> {
  const uniqueIds = [...new Set(contactIds.filter((id) => typeof id === 'string' && id.length > 0))];
  if (uniqueIds.length === 0) return new Set<string>();
  const delegate = (tx as { fieldEvidence?: { findMany?: unknown } }).fieldEvidence;
  if (typeof delegate?.findMany !== 'function') return new Set<string>();
  const rows = await tx.fieldEvidence.findMany({
    where: {
      entityType: 'contact',
      entityId: { in: uniqueIds },
      field: IDENTITY_REVIEW_FIELD,
    },
    select: {
      id: true,
      entityType: true,
      entityId: true,
      field: true,
      value: true,
      fetchedAt: true,
    },
    orderBy: [{ fetchedAt: 'desc' }, { id: 'desc' }],
  });
  return emailDerivedNamePendingContactIdsFromEvidence(rows);
}

/** 展示类输出（如战报 CSV 姓名列）：保留候选姓名，但对推测待核姓名明确标明「推测·待核」。 */
export function formatDisplayContactName(
  fullName: string,
  nameDerivedPendingReview?: boolean,
): string {
  const trimmed = fullName.trim();
  if (!trimmed) return trimmed;
  return nameDerivedPendingReview ? `${trimmed}（${DERIVED_NAME_DISPLAY_TAG}）` : trimmed;
}

/** 目标语言的通用无姓名问候（供未核实推测姓名或无真名时替代具名称呼）。 */
export function genericOutreachGreeting(language?: string | null): string {
  const lang = (language ?? 'en').trim().toLowerCase().slice(0, 2);
  return (Object.hasOwn(GENERIC_OUTREACH_GREETINGS, lang)
    ? GENERIC_OUTREACH_GREETINGS[lang]
    : GENERIC_OUTREACH_GREETINGS.en) as string;
}
