import { createHash } from 'node:crypto';
import type { DirectoryRobotsDecision } from '../adapters/directory-robots-policy';
import type { DirectoryCardPageGate, DirectoryListingEvidence, DirectoryListingProjection } from './directory-card-evidence';
import type { DirectoryVerbatimPageResult } from './directory-verbatim-text';
import type { AdmittedPageResult } from '../adapters/http-first-fetch';
import type { StaticPageBlockSignal } from '../adapters/static-page-evidence';
import type { DirectoryPageHealth } from './directory-source-health';
import type { SourceDomainHealthLedgerEntry } from './source-domain-health';

export const MAX_DIRECTORY_PAGE_ATTEMPTS = 128;

export function directoryPageReceiptsEnabled(): boolean {
  return process.env.DIRECTORY_PAGE_RECEIPTS_ENABLED === '1';
}

type FetchReason = Extract<AdmittedPageResult, { reason: string }>['reason'] |
  'read' | 'cancelled' | 'rendered' | 'render_disabled' | 'render_empty' | 'render_failed' |
  'pdf' | 'pdf_empty' | 'rate_limit' | 'not_dispatched' | 'broker_error' | 'artifact_subject_hold' |
  'domain_blocked';

export interface DirectoryPageFetch {
  status: AdmittedPageResult['kind'];
  reason: FetchReason;
  url?: string | null;
  httpStatus?: number;
  blockSignal?: StaticPageBlockSignal;
  /** When `reason === 'domain_blocked'`, records which prior hard block tripped the breaker without emitting a fake httpStatus/blockSignal. */
  domainBlockedBy?: import('./source-domain-health').BreakerDomainBlockReason;
}

export interface DirectoryPageObserver {
  admit(url: string): boolean;
  delayMs: number;
  onRobots(decision: DirectoryRobotsDecision): void;
  onFetch(fetch: DirectoryPageFetch): void;
  onListing?(listing: DirectoryListingEvidence): void;
  onVerbatimPage?(verbatim: DirectoryVerbatimPageResult): void;
  forceVerbatim?: boolean;
}

export type DirectoryPageDegradedFrom =
  | 'model_timeout'
  | 'model_error'
  | 'model_empty'
  | 'model_budget'
  | 'model_chunk_cap'
  | 'not_inspected';

export type DirectoryModelFallbackReason =
  | 'gate_fail'
  | 'incomplete_cards'
  | 'zero_detail_with_contact_signals';

export type DirectoryModelVerificationSummary = {
  rawMembers: number;
  verifiedMembers: number;
  droppedFields: Record<string, number>;
};

export interface DirectoryPageReceipt {
  ordinal: number;
  recordIndexes?: number[];
  /** Flag on: this page's DOM coverage and the path its whole query took. */
  cardGate?: DirectoryCardPageGate & { query: 'cards' | 'legacy' | 'mixed' };
  /** One physical fetch can produce several independently ACK-bound segments. Ranges are 1-based inclusive. */
  memberRange?: { sourcePageOrdinal: number; first: number; last: number };
  memberCoverage?: { total: number; processedThrough: number; pendingFrom: number | null; truncated: boolean };
  /** Deterministic slots excluded before consuming this round's selection limit. */
  resumeSkippedCount?: number;
  resumeStatus?: 'lease_busy';
  extractionMethod?: 'deterministic' | 'model';
  modelFallbackReason?: DirectoryModelFallbackReason;
  degradedFrom?: DirectoryPageDegradedFrom;
  sourcePageSha256?: string;
  batchFailure?: 'before_raw_commit';
  listingProjection?: DirectoryListingProjection;
  cardRejections?: { ordinal: number; cardKey?: string; clause: string }[];
  modelVerification?: DirectoryModelVerificationSummary;
  url: string | null;
  pageKey: string | null;
  canonicalUrl?: string | null;
  canonicalPageKey?: string | null;
  robots: DirectoryRobotsDecision | { decision: 'not_checked' };
  fetch: Omit<DirectoryPageFetch, 'url'>;
  textLength: number;
  extractedCount: number;
  rejectedCount: number;
  selectedCount: number;
  returnedCount: number;
  health?: DirectoryPageHealth;
  domainHealth?: SourceDomainHealthLedgerEntry;
  outcome: 'budget' | 'cancelled' | 'policy' | 'fetch' | 'thin' | 'extraction_failed' |
    'not_directory' | 'extraction_empty' | 'filtered' | 'deduplicated_or_limited' | 'returned';
}

/** Store reviewed entry paths only. Opaque paths, queries and fragments are never displayed. */
export function directoryPageIdentity(raw: string, reviewedEntry?: string) {
  const url = URL.parse(raw);
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password || url.port) {
    return { url: null, pageKey: null };
  }
  url.hash = '';
  const entry = reviewedEntry ? URL.parse(reviewedEntry) : null;
  const pageKey = createHash('sha256').update(url.href).digest('hex');
  const display = entry?.hostname === url.hostname && entry.pathname === url.pathname
    ? url.origin + url.pathname
    : url.origin;
  return { url: display, pageKey };
}
