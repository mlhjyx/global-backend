import { classifyContactEmail } from './contact-classifier';
import type { DirectoryPageDegradedFrom, DirectoryPageReceipt } from './directory-page-receipts';

export {
  aggregateDirectoryReceiptHealth,
  classifyFetchHealthOutcome,
  classifyHttpGetHealthOutcome,
  classifyRenderedHtmlHealthOutcome,
  formatSourceDomainHealthLog,
  isBreakerDomainBlockSignal,
  logSourceDomainHealth,
  outcomeFromBlockSignal,
  resolveBlockSignalFromError,
  SourceDomainHealthTracker,
  type BreakerDomainBlockReason,
  type HardDomainBlockReason,
  type SourceDomainAttemptOutcome,
  type SourceDomainBlockCounts,
  type SourceDomainBlockSignal,
  type SourceDomainHealthLedgerEntry,
} from './source-domain-health';

export type DirectoryBlockSignal =
  | 'none'
  | 'http_401'
  | 'http_403'
  | 'http_429'
  | 'captcha'
  | 'login_wall'
  | 'waf'
  | 'robots';

/**
 * Pure aggregate technical & data-quality telemetry persisted inside
 * `directory_page_attempt.receipt.health` (observe-only, never blocks ingestion,
 * strictly zero PII — only bounded numbers and closed ASCII enum labels).
 */
export type DirectoryPageHealth = {
  readonly httpStatus: number | null;
  readonly robotsDecision: 'allowed' | 'denied' | 'deferred' | 'not_checked';
  readonly blockSignal: DirectoryBlockSignal;
  /** True when the page was skipped locally by the same-query domain breaker (no physical request sent). */
  readonly skippedByDomainBreaker?: true;
  readonly cardCount: number;
  readonly namedContactCount: number;
  readonly personalEmailCount: number;
  readonly roleEmailCount: number;
  readonly phoneCount: number;
  readonly cardDensity: number;
  readonly namedContactDensity: number;
  readonly emailDensity: number;
  readonly crossBindRejected: number;
  readonly crossBindRejectionRate: number;
  /** Present when Scheme B degraded this page back to the legacy path (`model_timeout`, `model_error`, etc.). */
  readonly degradedFrom?: DirectoryPageDegradedFrom;
};

export interface DirectoryHealthCardSample {
  readonly contacts?: ReadonlyArray<{
    readonly email?: string;
    readonly phone?: string;
  }>;
  readonly channels?: ReadonlyArray<{
    readonly channel: 'email' | 'phone';
    readonly value: string;
  }>;
}

const CROSS_BIND_REJECTION_CLAUSES = new Set([
  'website.member_boundary',
  'website.ambiguous_domain',
  'detail.contact_cap_exceeded',
  'detail.channel_cap_exceeded',
  'email.out_of_span',
  'phone.out_of_span',
  'address.out_of_span',
  'model.multi_company_line',
  'model.cross_bind',
]);

function round4(value: number): number {
  if (!Number.isFinite(value) || value <= 0) return 0;
  return Math.round(value * 10_000) / 10_000;
}

export function resolveDirectoryBlockSignal(
  receipt: Pick<DirectoryPageReceipt, 'fetch' | 'robots'>,
): DirectoryBlockSignal {
  if (
    receipt.fetch.reason === 'domain_blocked' ||
    receipt.fetch.reason === 'not_dispatched' ||
    receipt.fetch.reason === 'policy' ||
    receipt.fetch.reason === 'error_page'
  ) {
    return 'none';
  }
  const httpStatus = receipt.fetch.httpStatus;
  if (httpStatus === 401) return 'http_401';
  if (httpStatus === 403) return 'http_403';
  if (httpStatus === 429) return 'http_429';
  if (receipt.fetch.blockSignal) return receipt.fetch.blockSignal;
  if (receipt.fetch.reason === 'waf') return 'waf';
  if (receipt.fetch.reason === 'robots' || receipt.robots.decision === 'denied') return 'robots';
  return 'none';
}

export function isCrossBindRejectionClause(clause: string): boolean {
  return CROSS_BIND_REJECTION_CLAUSES.has(clause) || /cross_bind|out_of_span|member_boundary|ambiguous_domain/u.test(clause);
}

/**
 * Compute compact, strictly PII-free technical & quality health metrics for a
 * directory page attempt. Every string is from a closed ASCII enum and every
 * number is finite and non-negative.
 */
export function buildDirectoryPageHealth(input: {
  readonly receipt: Pick<
    DirectoryPageReceipt,
    'fetch' | 'robots' | 'textLength' | 'extractedCount' | 'cardRejections' | 'modelVerification' | 'degradedFrom'
  >;
  readonly cards?: readonly DirectoryHealthCardSample[];
}): DirectoryPageHealth {
  const { receipt, cards } = input;
  const skippedByDomainBreaker = receipt.fetch.reason === 'domain_blocked';
  const nonDispatched = skippedByDomainBreaker || receipt.fetch.reason === 'not_dispatched';
  const httpStatus = nonDispatched
    ? null
    : typeof receipt.fetch.httpStatus === 'number' && Number.isSafeInteger(receipt.fetch.httpStatus)
      ? receipt.fetch.httpStatus
      : receipt.robots.decision !== 'not_checked' &&
          typeof receipt.robots.httpStatus === 'number' &&
          Number.isSafeInteger(receipt.robots.httpStatus)
        ? receipt.robots.httpStatus
        : null;
  const robotsDecision = receipt.robots.decision;
  const blockSignal = resolveDirectoryBlockSignal(receipt);
  const cardCount = cards ? cards.length : Math.max(0, receipt.extractedCount);

  let namedContactCount = 0;
  let personalEmailCount = 0;
  let roleEmailCount = 0;
  let phoneCount = 0;

  if (cards) {
    for (const card of cards) {
      for (const contact of card.contacts ?? []) {
        namedContactCount += 1;
        if (contact.email) {
          const emailType = classifyContactEmail(contact.email).emailType;
          if (emailType === 'role') roleEmailCount += 1;
          else personalEmailCount += 1;
        }
        if (contact.phone) phoneCount += 1;
      }
      for (const ch of card.channels ?? []) {
        if (ch.channel === 'email') {
          const emailType = classifyContactEmail(ch.value).emailType;
          if (emailType === 'personal') personalEmailCount += 1;
          else roleEmailCount += 1;
        } else if (ch.channel === 'phone') {
          phoneCount += 1;
        }
      }
    }
  }

  let crossBindRejected = (receipt.cardRejections ?? []).filter((entry) =>
    isCrossBindRejectionClause(entry.clause),
  ).length;
  if (receipt.modelVerification?.droppedFields) {
    for (const [clause, count] of Object.entries(receipt.modelVerification.droppedFields)) {
      if (isCrossBindRejectionClause(clause) && Number.isFinite(count) && count > 0) {
        crossBindRejected += Math.trunc(count);
      }
    }
  }
  const denominator = Math.max(cardCount, crossBindRejected);
  const crossBindRejectionRate = denominator > 0 ? round4(Math.min(1, crossBindRejected / denominator)) : 0;
  const cardDensity = receipt.textLength > 0 ? round4(cardCount / (receipt.textLength / 1000)) : 0;
  const namedContactDensity = cardCount > 0 ? round4(namedContactCount / cardCount) : 0;
  const emailDensity = cardCount > 0 ? round4((personalEmailCount + roleEmailCount) / cardCount) : 0;

  return {
    httpStatus,
    robotsDecision,
    blockSignal,
    ...(skippedByDomainBreaker ? { skippedByDomainBreaker: true as const } : {}),
    cardCount,
    namedContactCount,
    personalEmailCount,
    roleEmailCount,
    phoneCount,
    cardDensity,
    namedContactDensity,
    emailDensity,
    crossBindRejected,
    crossBindRejectionRate,
    ...(receipt.degradedFrom ? { degradedFrom: receipt.degradedFrom } : {}),
  };
}

export interface DirectorySourceHealthSummary {
  readonly origin: string;
  readonly attempts: number;
  readonly blockedAttempts: number;
  readonly blockSignals: Readonly<Record<string, number>>;
  readonly totalCards: number;
  readonly totalNamedContacts: number;
  readonly totalPersonalEmails: number;
  readonly totalRoleEmails: number;
  readonly totalPhones: number;
  readonly totalCrossBindRejected: number;
  readonly crossBindRejectionRate: number;
  readonly degradedPages: number;
  readonly degradedPageRate: number;
  readonly degradedReasons: Readonly<Record<string, number>>;
}

/** Roll up per-origin health signals from `directory_page_attempt` receipts for ops review / SUSPENDED decisions. */
export function summarizeDirectorySourceHealth(
  attempts: ReadonlyArray<{
    readonly url: string | null;
    readonly fetch?: Pick<DirectoryPageReceipt['fetch'], 'reason'>;
    readonly degradedFrom?: DirectoryPageDegradedFrom;
    readonly health?: DirectoryPageHealth;
  }>,
): DirectorySourceHealthSummary[] {
  const byOrigin = new Map<
    string,
    {
      attempts: number;
      blockedAttempts: number;
      blockSignals: Record<string, number>;
      totalCards: number;
      totalNamedContacts: number;
      totalPersonalEmails: number;
      totalRoleEmails: number;
      totalPhones: number;
      totalCrossBindRejected: number;
      degradedPages: number;
      degradedReasons: Record<string, number>;
    }
  >();

  for (const row of attempts) {
    if (!row.url || !row.health) continue;
    // Skip synthetic rows where no physical HTTP request was dispatched (e.g. post-breaker skip).
    if (
      row.health.skippedByDomainBreaker === true ||
      row.fetch?.reason === 'domain_blocked' ||
      row.fetch?.reason === 'not_dispatched' ||
      row.fetch?.reason === 'policy'
    ) {
      continue;
    }
    const origin = URL.parse(row.url)?.origin;
    if (!origin) continue;
    const acc = byOrigin.get(origin) ?? {
      attempts: 0,
      blockedAttempts: 0,
      blockSignals: {},
      totalCards: 0,
      totalNamedContacts: 0,
      totalPersonalEmails: 0,
      totalRoleEmails: 0,
      totalPhones: 0,
      totalCrossBindRejected: 0,
      degradedPages: 0,
      degradedReasons: {},
    };
    acc.attempts += 1;
    if (row.health.blockSignal !== 'none') {
      acc.blockedAttempts += 1;
      acc.blockSignals[row.health.blockSignal] = (acc.blockSignals[row.health.blockSignal] ?? 0) + 1;
    }
    const degradedReason = row.degradedFrom ?? row.health.degradedFrom;
    if (degradedReason) {
      acc.degradedPages += 1;
      acc.degradedReasons[degradedReason] = (acc.degradedReasons[degradedReason] ?? 0) + 1;
    }
    acc.totalCards += row.health.cardCount;
    acc.totalNamedContacts += row.health.namedContactCount;
    acc.totalPersonalEmails += row.health.personalEmailCount;
    acc.totalRoleEmails += row.health.roleEmailCount;
    acc.totalPhones += row.health.phoneCount;
    acc.totalCrossBindRejected += row.health.crossBindRejected;
    byOrigin.set(origin, acc);
  }

  return [...byOrigin.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([origin, acc]) => {
      const denom = Math.max(acc.totalCards, acc.totalCrossBindRejected);
      return {
        origin,
        ...acc,
        crossBindRejectionRate: denom > 0 ? round4(Math.min(1, acc.totalCrossBindRejected / denom)) : 0,
        degradedPageRate: acc.attempts > 0 ? round4(Math.min(1, acc.degradedPages / acc.attempts)) : 0,
      };
    });
}
