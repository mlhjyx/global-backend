import { hasDepartureSignal } from '../discovery/contact-provenance';
import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { phoneSuppressionPrefixes } from './phone-suppression-prefixes';
import { createHash, createHmac } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import {
  assertExecutionBudgetPlatformWriterPrincipal,
  EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE,
  ScopedDatabasePrincipalError,
} from '../prisma/platform-writer.database';
import { PrismaService } from '../prisma/prisma.service';
import {
  ACTIVE_EMAIL_SIGNAL_KINDS,
  activeWorkspaceEmailReasons,
  buildChannelSuppressionLookup,
  companyMatchesSuppression,
  EMAIL_SUPPRESSION_REVIEW_REASON,
  emailSuppressionNeedsReview,
  personalEmailSuppressionReasons,
  primaryExplicitEmailRestriction,
  canonicalizeSuppressionValue,
  canonicalizeSuppressionValues,
  isWorkspaceSuppressionRevocable,
  WORKSPACE_CHANNEL_SUPPRESSION_TYPES,
  type GlobalHardBounceFact,
  type WorkspaceChannelSuppressionType,
  type WorkspaceSuppressionFact,
} from '../discovery/suppression-value';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import {
  EMAIL_SIGNAL_MANAGEMENT_SELECT,
  optionalEmailSignalId,
  recordWorkspaceEmailSignal,
  revokeWorkspaceEmailPreference,
} from './workspace-email-personal-signal';
import { encryptPiiCandidates, parseOutreachDncPeppers, PII_PURPOSE } from '../compliance/pii-crypto';

/** 平台级全局表实际写入和读取只认硬退信（跨空间共享），不再接退订或投诉。 */
export const OUTREACH_GLOBAL_DNC_REASONS = ['hard_bounce', 'bounce'] as const;
export type OutreachGlobalDncReason = (typeof OUTREACH_GLOBAL_DNC_REASONS)[number];

/**
 * `/outreach/dnc/suppress` 兼容过渡期可接收的原因集合（在原 5 项枚举上仅做加法补充 hard_bounce，
 * 避免与现网 gain-saas 产生 OpenAPI 破坏性冲突）：硬退信正常落平台表；非硬退信确认收到但不写平台表。
 */
export const OUTREACH_DNC_REASONS = [
  'unsubscribe',
  'bounce',
  'hard_bounce',
  'complaint',
  'manual',
  'legal',
] as const;
export type OutreachDncReason = (typeof OUTREACH_DNC_REASONS)[number];

/** JWT 客户端点仅允许客户手动标记「对方要求不再联系」（可软撤回）。 */
export const WORKSPACE_USER_SUPPRESSION_REASONS = ['recipient_request'] as const;
export type WorkspaceUserSuppressionReason = (typeof WORKSPACE_USER_SUPPRESSION_REASONS)[number];

/** 服务令牌端点仅允许写入外部退订与投诉（不可撤回，LEGAL）。 */
export const WORKSPACE_SERVICE_SUPPRESSION_REASONS = [
  'unsubscribe_link',
  'unsubscribe',
  'complaint',
] as const;
export type WorkspaceServiceSuppressionReason = (typeof WORKSPACE_SERVICE_SUPPRESSION_REASONS)[number];

/** 本空间渠道禁联允许写入的全部原因：recipient_request 可软撤回；退订与投诉默认不可撤回。 */
export const WORKSPACE_SUPPRESSION_WRITE_REASONS = [
  ...WORKSPACE_USER_SUPPRESSION_REASONS,
  ...WORKSPACE_SERVICE_SUPPRESSION_REASONS,
] as const;
export type WorkspaceSuppressionWriteReason = (typeof WORKSPACE_SUPPRESSION_WRITE_REASONS)[number];

const SERVICE_ACTOR_PREFIX = 'service:';
const dncReadLogger = new Logger('OutreachDncRead');

export const OUTREACH_DNC_MAX_EMAILS = 50;
const DNC_HMAC_DOMAIN_TAG = 'outreach-dnc:v1:';
const MAX_ACTOR_ID_LENGTH = 256;
const MAX_LIST_LIMIT = 500;
const EMAIL_TRIM_CHARACTERS = ' \t\n\r\v\f\u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006' +
  '\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff';

export interface OutreachDncCheckResult {
  emailHash: string;
  suppressed: boolean;
  reasons: string[];
  bindingVerified?: true;
}

interface BoundRecipient {
  companyId: string;
  contactId: string;
  contactPointId: string;
  title?: string;
  department?: string;
}

export interface WorkspaceChannelCheckInput {
  type: WorkspaceChannelSuppressionType;
  value: string;
}

interface NormalizedChannel extends WorkspaceChannelCheckInput {
  rawInputs?: Set<string>;
}

function lookupPhone(
  lookup: ReturnType<typeof buildChannelSuppressionLookup>,
  type: 'phone' | 'whatsapp',
  value: string,
  rawInputs?: Iterable<string>,
) {
  let status = lookup(type, value);
  for (const raw of rawInputs ?? []) {
    if (status.suppressed) break;
    if (raw !== value) status = lookup(type, raw);
  }
  return status;
}

/** Fetch only candidates. The shared lookup still decides whether a suffix is
 * an extension or part of a valid, longer national number. */
async function phoneSuppressionClauses(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  phones: readonly NormalizedChannel[],
): Promise<Prisma.SuppressionRecordWhereInput[]> {
  const prefixes = new Set<string>();
  const exact = new Set<string>();
  const patterns = new Set<string>();
  for (const { value, rawInputs } of phones) {
    const candidates = phoneSuppressionPrefixes(value);
    for (const prefix of candidates.prefixes) {
      prefixes.add(prefix);
      patterns.add(prefix.slice(1) + '%');
      // Explicit (0) can precede another legacy prefix, e.g. +52 (0)1 ...
      const cc = candidates.cc;
      if (cc) patterns.add(cc + '0' + prefix.slice(cc.length + 1) + '%');
    }
    for (const key of canonicalizeSuppressionValues('phone', rawInputs ?? [value])) exact.add(key);
  }

  // Under RLS, LIKE alone cannot drive an index scan. Use the leakproof
  // text_pattern_ops bounds for each +digits prefix, then recheck LIKE.
  // ':' sorts just after '9'. Carrier wildcards expand to their digit bounds.
  // OFFSET 0 keeps each range probe correlated with its own prefix.
  const candidates = await tx.$queryRaw<{ value: string }[]>`
    SELECT hit.value
    FROM unnest(${[...prefixes]}::text[]) AS probe(prefix)
    CROSS JOIN LATERAL (
      SELECT value FROM suppression_record
      WHERE workspace_id = ${workspaceId}::uuid AND revoked_at IS NULL
        AND type IN ('phone', 'whatsapp')
        AND value ~>=~ replace(probe.prefix, '_', '0')
        AND value ~<~ (replace(probe.prefix, '_', '9') || ':')
        AND value LIKE (probe.prefix || '%')
      OFFSET 0
    ) AS hit
    UNION ALL
    SELECT value FROM suppression_record
    WHERE workspace_id = ${workspaceId}::uuid AND revoked_at IS NULL
      AND type IN ('phone', 'whatsapp') AND value !~ '^[+][0-9]+$'
      AND regexp_replace(regexp_replace(normalize(value, NFKC), '^.*[?&]phone=', '', 'i'),
        '[^0-9]', '', 'g') LIKE ANY (${[...patterns].flatMap(p => [p, '00' + p])}::text[])
  `;
  for (const row of candidates) exact.add(row.value);
  return [{ type: { in: ['phone', 'whatsapp'] }, value: { in: [...exact] } }];
}

export interface WorkspaceChannelCheckResult {
  type: WorkspaceChannelSuppressionType;
  valueHash: string;
  suppressed: boolean;
  reasons: string[];
  exactWorkspaceReasons: string[];
  hasUnprovenWorkspaceParent: boolean;
  targetSignalId?: string | null;
  reason: string | null;
  actorId: string | null;
  suppressedAt: string | null;
  revocable: boolean;
  scope: 'workspace' | 'global' | null;
}

export interface ChannelDecisions {
  results: WorkspaceChannelCheckResult[];
  legacyPhoneKeysChecked?: true;
}

export interface WorkspaceSuppressionView {
  id: string;
  type: WorkspaceChannelSuppressionType;
  value: string;
  reason: string;
  protectionClass: string;
  actorId: string | null;
  createdAt: string;
  updatedAt: string;
  suppressedAt: string;
  revokedAt: string | null;
  revokedBy: string | null;
  active: boolean;
  revocable: boolean;
  /** Stable target for independently withdrawing an email preference. */
  targetSignalId?: string | null;
  activeReasons?: string[];
  sourcePreferenceWithdrawn?: boolean;
}

export interface WorkspaceSuppressionRevokeResult {
  revoked: boolean;
  alreadyRevoked: boolean;
  suppression: WorkspaceSuppressionView;
}

function invalid(code: string, message: string): never {
  throw new BadRequestException({ error: { code, message } });
}

function pepperUnavailable(): never {
  throw new ServiceUnavailableException({
    error: {
      code: 'OUTREACH_DNC_PEPPER_UNAVAILABLE',
      message:
        'Global DNC suppression requires a valid 32-byte OUTREACH_DNC_HMAC_PEPPER',
    },
  });
}

function requirePeppers(): { activePepper: Buffer; retiredPeppers: Buffer[] } {
  try {
    return parseOutreachDncPeppers(
      process.env.OUTREACH_DNC_HMAC_PEPPER,
      process.env.OUTREACH_DNC_HMAC_RETIRED_PEPPERS,
    );
  } catch {
    pepperUnavailable();
  }
}

function storageEmailHash(email: string, pepper?: Buffer): string {
  const key = pepper ?? requirePeppers().activePepper;
  return createHmac('sha256', key)
    .update(DNC_HMAC_DOMAIN_TAG)
    .update(email, 'utf8')
    .digest('hex');
}

function toWorkspaceSuppressionView(row: {
  id: string;
  type: string;
  value: string;
  reason: string | null;
  protectionClass: string;
  actorId: string | null;
  createdAt: Date;
  updatedAt: Date;
  revokedAt: Date | null;
  revokedBy: string | null;
}): WorkspaceSuppressionView {
  const active = row.revokedAt === null;
  return {
    id: row.id,
    type: row.type as WorkspaceChannelSuppressionType,
    value: row.value,
    reason: row.reason ?? 'manual',
    protectionClass: row.protectionClass,
    actorId: row.actorId,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
    suppressedAt: row.updatedAt.toISOString(),
    revokedAt: row.revokedAt ? row.revokedAt.toISOString() : null,
    revokedBy: row.revokedBy,
    active,
    revocable: isWorkspaceSuppressionRevocable(row),
  };
}

function toEmailManagementView(
  row: Parameters<typeof toWorkspaceSuppressionView>[0],
  activeSignals: readonly { id: string; signalType: string; actorId: string | null; occurredAt: Date }[],
  decision: WorkspaceChannelCheckResult,
): WorkspaceSuppressionView {
  const view = toWorkspaceSuppressionView(row);
  const activeReasons = activeWorkspaceEmailReasons({ ...row, emailSignals: activeSignals });
  const reason = activeReasons[0] ?? view.reason;
  const signal = activeSignals.find(candidate => candidate.signalType === reason);
  const targetSignalId = activeSignals.find(signal => signal.signalType === 'recipient_request')?.id ??
    (view.active && view.revocable ? view.id : null);
  return {
    ...view,
    reason,
    actorId: signal ? signal.actorId : view.actorId,
    suppressedAt: signal?.occurredAt.toISOString() ?? view.suppressedAt,
    protectionClass: activeReasons.some(item =>
      item === 'complaint' || item === 'unsubscribe_link' || item === 'unsubscribe') ? 'LEGAL' : view.protectionClass,
    revocable: view.active && targetSignalId !== null && decision.revocable,
    targetSignalId,
    activeReasons: decision.reasons.map(item => item.replace(/^tenant:/, '')),
  };
}

const EXACT_EMAIL_SIGNAL_TYPES = new Set<string>([
  'complaint', 'unsubscribe_link', 'unsubscribe', 'hard_bounce', 'recipient_request',
]);

function exactWorkspaceParentReason(row: WorkspaceSuppressionFact): string | null {
  const reason = row.reason;
  if (row.protectionClass === 'LEGAL' &&
      (reason === 'complaint' || reason === 'unsubscribe_link' || reason === 'unsubscribe')) {
    return reason;
  }
  if (row.protectionClass === 'PREFERENCE' && (reason === 'recipient_request' ||
      (row.type === 'email' && (reason === 'hard_bounce' || reason === 'bounce')))) {
    return reason;
  }
  return null;
}

/** Select stored variants in this workspace and confirm equivalence with the application canonicalizer. */
async function matchingStoredEmails(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  emails: ReadonlySet<string>,
  includeRevoked = false,
): Promise<string[]> {
  if (!emails.size) return [];
  const rows = await tx.$queryRaw<{ value: string }[]>`
    SELECT value FROM suppression_record
    WHERE workspace_id = ${workspaceId}::uuid AND type = 'email'
      AND (${includeRevoked} OR revoked_at IS NULL)
      AND regexp_replace(
        translate(btrim(value, ${EMAIL_TRIM_CHARACTERS}), 'ABCDEFGHIJKLMNOPQRSTUVWXYZK', 'abcdefghijklmnopqrstuvwxyzk'),
        '@(www[.])+', '@'
      ) IN (${Prisma.join([...emails])})
  `;
  return rows.flatMap(({ value }) => {
    const canonical = canonicalizeSuppressionValue('email', value);
    return canonical && emails.has(canonical) ? [value] : [];
  });
}

/** Batch global hard-bounce lookup inside the caller's transaction. Only hard_bounce/bounce rows apply. */
export async function globalSuppressedEmailFacts(
  tx: Prisma.TransactionClient,
  emails: readonly string[],
): Promise<Map<string, GlobalHardBounceFact>> {
  const candidates = [...new Set(emails)];
  if (!candidates.length) return new Map();
  let peppers: { activePepper: Buffer; retiredPeppers: Buffer[] };
  try {
    peppers = parseOutreachDncPeppers(
      process.env.OUTREACH_DNC_HMAC_PEPPER,
      process.env.OUTREACH_DNC_HMAC_RETIRED_PEPPERS,
    );
  } catch {
    dncReadLogger.warn(
      'OUTREACH_DNC_HMAC_PEPPER unavailable while reading global hard-bounce display facts; falling back to empty set',
    );
    return new Map();
  }
  const byHash = new Map<string, string>();
  for (const email of candidates) {
    for (const pepper of [peppers.activePepper, ...peppers.retiredPeppers]) {
      byHash.set(storageEmailHash(email, pepper), email);
    }
  }
  const rows = await tx.outreachGlobalSuppression.findMany({
    where: {
      emailHash: { in: [...byHash.keys()] },
      reason: { in: [...OUTREACH_GLOBAL_DNC_REASONS] },
    },
    select: { emailHash: true, reason: true, createdAt: true },
  });
  const out = new Map<string, GlobalHardBounceFact>();
  for (const row of rows) {
    const email = byHash.get(row.emailHash);
    if (email && !out.has(email)) {
      out.set(email, { reason: row.reason, createdAt: row.createdAt });
    }
  }
  return out;
}

/** Batch global hard-bounce email set inside the caller's transaction. Plaintext never enters the global table. */
export async function globalSuppressedEmails(
  tx: Prisma.TransactionClient,
  emails: readonly string[],
): Promise<Set<string>> {
  const candidates = [...new Set(emails)];
  if (!candidates.length) return new Set();
  const { activePepper, retiredPeppers } = requirePeppers();
  const byHash = new Map<string, string>();
  for (const email of candidates) {
    for (const pepper of [activePepper, ...retiredPeppers]) byHash.set(storageEmailHash(email, pepper), email);
  }
  const rows = await tx.outreachGlobalSuppression.findMany({
    where: {
      emailHash: { in: [...byHash.keys()] },
      reason: { in: [...OUTREACH_GLOBAL_DNC_REASONS] },
    },
    select: { emailHash: true },
  });
  return new Set(rows.map((row) => byHash.get(row.emailHash)!));
}

export function findSuppressedDomain<Row extends WorkspaceSuppressionFact>(
  rows: readonly Row[],
  rawHost?: string | null,
): Row | undefined {
  const host = rawHost && canonicalizeSuppressionValue('domain', rawHost);
  if (!host) return undefined;
  return rows.find((row) => {
    if (row.revokedAt || row.type !== 'domain') return false;
    const domain = canonicalizeSuppressionValue('domain', row.value);
    return !!domain && (host === domain || host.endsWith(`.${domain}`));
  });
}

type EmailCompany = { name: string; domain: string | null; status: string };

/** Company channels can block an address, but never establish a named recipient binding. */
async function emailCompanyFacts(tx: Prisma.TransactionClient, workspaceId: string, emails: readonly string[]) {
  const sanctionsHeld = new Set<string>();
  const channelCompanies = new Map<string, EmailCompany[]>();
  if (!emails.length) return { sanctionsHeld, channelCompanies };
  const ciphertextToEmail = new Map<string, string>();
  for (const email of emails) {
    for (const ciphertext of encryptPiiCandidates(email, { workspaceId, purpose: PII_PURPOSE.CONTACT_POINT_VALUE })) {
      ciphertextToEmail.set(ciphertext, email);
    }
  }
  const rows = await tx.$queryRaw<Array<{
    value: string; named: boolean; held: boolean;
    name: string | null; domain: string | null; status: string | null;
  }>>`
    WITH held_buyers AS (
      SELECT canonical_company_id FROM sanctions_screening_result
      WHERE workspace_id = ${workspaceId}::uuid AND status = 'potential_match'
        AND review_state <> 'cleared_false_positive'
    )
    SELECT cp.value, true AS named, true AS held,
           NULL::text AS name, NULL::text AS domain, NULL::text AS status
    FROM contact_point cp
    JOIN canonical_contact cc ON cc.id = cp.contact_id AND cc.workspace_id = cp.workspace_id
    JOIN held_buyers hb ON hb.canonical_company_id = cc.company_id
    WHERE cp.workspace_id = ${workspaceId}::uuid AND cp.type = 'email'
      AND cp.value IN (${Prisma.join([...ciphertextToEmail.keys()])})
    UNION
    SELECT ch.value, false AS named, hb.canonical_company_id IS NOT NULL AS held,
           co.name, co.domain, co.status
    FROM company_contact_channel ch
    LEFT JOIN canonical_company co ON co.id = ch.company_id AND co.workspace_id = ch.workspace_id
    LEFT JOIN held_buyers hb ON hb.canonical_company_id = ch.company_id
    WHERE ch.workspace_id = ${workspaceId}::uuid AND ch.channel = 'email'
      AND regexp_replace(
        translate(btrim(ch.value, ${EMAIL_TRIM_CHARACTERS}), 'ABCDEFGHIJKLMNOPQRSTUVWXYZK', 'abcdefghijklmnopqrstuvwxyzk'),
        '@(www[.])+', '@'
      ) IN (${Prisma.join(emails)})
  `;
  for (const row of rows) {
    const email = row.named ? ciphertextToEmail.get(row.value) : canonicalizeSuppressionValue('email', row.value);
    if (!email) continue;
    if (row.held) sanctionsHeld.add(email);
    if (!row.named && row.name !== null && row.status !== null) {
      const companies = channelCompanies.get(email) ?? [];
      companies.push({ name: row.name, domain: row.domain, status: row.status });
      channelCompanies.set(email, companies);
    }
  }
  return { sanctionsHeld, channelCompanies };
}

/**
 * DNC 检查与本空间/平台抑制服务（2026-12-07 精简个人级合规）：
 *   1) 本 workspace 的有效 suppression_record（revoked_at IS NULL，含 email/phone/whatsapp）与未清制裁命中；
 *   2) 平台级 outreach_global_suppression 仅接受并读取硬退信（reason IN ('hard_bounce', 'bounce')），
 *      以 `HMAC-SHA256(pepper, 'outreach-dnc:v1:' + canonical)` 存储 64 位小写 hex；
 *   3) 退订（unsubscribe_link / unsubscribe）、投诉（complaint）与客户手动标记（recipient_request）均只在本空间生效，
 *      且仅 recipient_request 允许软撤回（revoked_at / revoked_by）。
 */
@Injectable()
export class OutreachDncService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional()
    @Inject(EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE)
    private readonly platformWriter?: PrismaClient | null,
  ) {}

  canonicalEmail(raw: unknown): string {
    if (typeof raw !== 'string') {
      invalid('OUTREACH_DNC_INVALID_EMAIL', 'email must be a string');
    }
    const canonical = canonicalizeSuppressionValue('email', raw);
    if (!canonical) {
      invalid('OUTREACH_DNC_INVALID_EMAIL', 'email is not a valid address');
    }
    return canonical;
  }

  canonicalChannelValue(
    type: WorkspaceChannelSuppressionType,
    raw: unknown,
  ): string {
    if (!(WORKSPACE_CHANNEL_SUPPRESSION_TYPES as readonly string[]).includes(type)) {
      invalid('WORKSPACE_SUPPRESSION_INVALID_TYPE', 'type must be email, phone, or whatsapp');
    }
    if (typeof raw !== 'string') {
      invalid('WORKSPACE_SUPPRESSION_INVALID_VALUE', 'value must be a string');
    }
    const canonical = canonicalizeSuppressionValue(type, raw);
    if (!canonical) {
      invalid(
        'WORKSPACE_SUPPRESSION_INVALID_VALUE',
        type === 'email'
          ? 'value is not a valid email address'
          : `value is not a valid E.164 ${type} number`,
      );
    }
    return canonical;
  }

  /** Transient HTTP correlation digest (`sha256(canonical)`) matching gain-saas `EngineOutreachDncChecker`. */
  emailHash(email: string): string {
    return createHash('sha256').update(email).digest('hex');
  }

  valueHash(value: string): string {
    return createHash('sha256').update(value).digest('hex');
  }

  /** Peppered storage digest persisted in `outreach_global_suppression.email_hash`. */
  storageEmailHash(email: string, pepper?: Buffer): string {
    return storageEmailHash(email, pepper);
  }

  /** Storage digest candidates across `[activePepper, ...retiredPeppers]` for zero-downtime rotation. */
  storageEmailHashCandidates(email: string): string[] {
    const { activePepper, retiredPeppers } = requirePeppers();
    const candidates = [this.storageEmailHash(email, activePepper)];
    for (const retired of retiredPeppers) {
      const digest = this.storageEmailHash(email, retired);
      if (!candidates.includes(digest)) candidates.push(digest);
    }
    return candidates;
  }

  async check(
    workspaceId: string,
    emails: readonly unknown[],
    binding?: BoundRecipient,
  ): Promise<OutreachDncCheckResult[]> {
    if (!Array.isArray(emails)) {
      invalid('OUTREACH_DNC_INVALID_BATCH', 'emails must be an array');
    }
    if (emails.length > OUTREACH_DNC_MAX_EMAILS) {
      invalid(
        'OUTREACH_DNC_BATCH_TOO_LARGE',
        `at most ${OUTREACH_DNC_MAX_EMAILS} emails per check`,
      );
    }
    const canonical = [...new Set(emails.map((email) => this.canonicalEmail(email)))];
    if (canonical.length === 0) return [];
    const { results, bindingVerified } = await this.prisma.withWorkspace(workspaceId, tx =>
      this.readChannelDecisions(tx, workspaceId, canonical.map(value => ({ type: 'email', value })), binding),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    return results.map(({ valueHash: emailHash, suppressed, reasons }) => ({
      emailHash, suppressed, reasons, ...(bindingVerified ? { bindingVerified } : {}),
    }));
  }

  /** The internal messaging path only needs a stop bit. It must not
   * expose the suppression list, reasons, owners, or another workspace's data. */
  async isWhatsAppSuppressed(workspaceId: string, phoneE164: string): Promise<boolean> {
    const whatsapp = this.canonicalChannelValue('whatsapp', phoneE164);
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      const workspace = await tx.workspace.findUnique({
        where: { id: workspaceId }, select: { id: true },
      });
      if (!workspace) {
        throw new NotFoundException({ error: { code: 'WORKSPACE_NOT_FOUND', message: 'workspace not found' } });
      }
      const OR = await phoneSuppressionClauses(tx, workspaceId, [
        { type: 'whatsapp', value: whatsapp, rawInputs: new Set([phoneE164]) },
      ]);
      const rows = await tx.suppressionRecord.findMany({
        where: { workspaceId, revokedAt: null, OR },
        select: { type: true, value: true },
      });
      return lookupPhone(buildChannelSuppressionLookup(rows), 'whatsapp', whatsapp, [phoneE164]).suppressed;
    });
  }

  /** 多通道外联前禁联检查（email / phone / whatsapp），仅计入未撤回本空间记录与全局硬退信。 */
  async checkChannels(
    workspaceId: string,
    channels: readonly WorkspaceChannelCheckInput[],
    includePreferenceTarget = false,
  ): Promise<WorkspaceChannelCheckResult[]> {
    return (await this.checkChannelsWithCoverage(workspaceId, channels, includePreferenceTarget)).results;
  }

  async checkChannelsWithCoverage(
    workspaceId: string,
    channels: readonly WorkspaceChannelCheckInput[],
    includePreferenceTarget = false,
  ): Promise<ChannelDecisions> {
    if (!Array.isArray(channels)) {
      invalid('OUTREACH_DNC_INVALID_BATCH', 'channels must be an array');
    }
    if (channels.length > OUTREACH_DNC_MAX_EMAILS) {
      invalid(
        'OUTREACH_DNC_BATCH_TOO_LARGE',
        `at most ${OUTREACH_DNC_MAX_EMAILS} channels per check`,
      );
    }
    const byKey = new Map<string, NormalizedChannel>();
    for (const item of channels) {
      const value = this.canonicalChannelValue(item?.type, item?.value);
      const key = item.type + '\n' + value;
      const channel = byKey.get(key) ?? { type: item.type, value, rawInputs: new Set<string>() };
      if (item.type !== 'email') channel.rawInputs?.add(item.value);
      byKey.set(key, channel);
    }
    const normalized = [...byKey.values()];
    if (normalized.length === 0) return { results: [] };

    const { results, legacyPhoneKeysChecked } = await this.prisma.withWorkspace(workspaceId, tx =>
      this.readChannelDecisions(tx, workspaceId, normalized, undefined, includePreferenceTarget),
    { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
    return legacyPhoneKeysChecked ? { results, legacyPhoneKeysChecked } : { results };
  }

  private async readChannelDecisions(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    channels: readonly NormalizedChannel[],
    binding?: BoundRecipient,
    includePreferenceTarget = false,
  ): Promise<ChannelDecisions & { bindingVerified: boolean }> {
    const emails = channels.filter(channel => channel.type === 'email').map(channel => channel.value);
    const hashesByEmail = new Map(emails.map(email => [email, this.storageEmailHashCandidates(email)]));

    const { owners, unverified, bindingVerified } = await this.resolveEmailOwners(tx, workspaceId, emails, binding);
    const relatedEmails = new Set(emails);
    for (const owner of owners.values()) {
      for (const email of owner.emails) relatedEmails.add(email);
    }
    const storedEmails = await matchingStoredEmails(tx, workspaceId, relatedEmails);
    const orClauses: Prisma.SuppressionRecordWhereInput[] = relatedEmails.size
      ? [{ type: 'email', value: { in: storedEmails } }, { type: 'domain' }, { type: 'company_name' }]
      : [];
    const phones = channels.filter(channel => channel.type !== 'email');
    if (phones.length) orClauses.push(...await phoneSuppressionClauses(tx, workspaceId, phones));

    const [tenantRows, { sanctionsHeld, channelCompanies }, globalRows] = await Promise.all([
      tx.suppressionRecord.findMany({
        where: { workspaceId, revokedAt: null, OR: orClauses },
        select: {
          type: true, value: true, reason: true, protectionClass: true,
          actorId: true, createdAt: true, updatedAt: true, id: includePreferenceTarget,
          emailSignals: {
            ...ACTIVE_EMAIL_SIGNAL_KINDS,
            select: { signalType: true, id: includePreferenceTarget },
          },
        },
      }),
      emailCompanyFacts(tx, workspaceId, emails),
      emails.length ? tx.outreachGlobalSuppression.findMany({
        where: {
          emailHash: { in: [...new Set([...hashesByEmail.values()].flat())] },
          reason: { in: [...OUTREACH_GLOBAL_DNC_REASONS] },
        },
        select: { emailHash: true, reason: true, createdAt: true },
      }) : [],
    ]);
    const phoneLookup = phones.length
      ? buildChannelSuppressionLookup(tenantRows.filter(row => row.type === 'phone' || row.type === 'whatsapp'))
      : undefined;
    const tenantByKey = new Map(tenantRows.map(row => [`${row.type}\n${row.value}`, row]));
    const emailRows = new Map<string, typeof tenantRows>();
    for (const row of tenantRows) {
      if (row.type !== 'email') continue;
      const email = canonicalizeSuppressionValue('email', row.value);
      if (!email) continue;
      const matches = emailRows.get(email) ?? [];
      matches.push(row);
      emailRows.set(email, matches);
    }
    const globalByHash = new Map(globalRows.map(row => [row.emailHash, row]));
    const domainRules = tenantRows.filter(row => row.type === 'domain');
    const companyRules = tenantRows.filter(row => row.type === 'company_name');

    const results = channels.map(({ type, value, rawInputs }): WorkspaceChannelCheckResult => {
      const valueHash = this.valueHash(value);
      const matches = type === 'email' ? emailRows.get(value) ?? [] : [];
      const exact = type === 'email'
        ? matches.length === 1 ? matches[0] : undefined
        : tenantByKey.get(`${type}\n${value}`);
      // Aliases and peer channels block contact but cannot prove or revoke an exact parent.
      const status = type !== 'email' && phoneLookup ? lookupPhone(phoneLookup, type, value, rawInputs) : undefined;
      if (status && !exact) {
        return {
          type, valueHash, ...status, revocable: false,
          reasons: status.suppressed ? [`tenant:${status.reason}`] : [],
          exactWorkspaceReasons: [], hasUnprovenWorkspaceParent: false,
        };
      }
      const exactRows = type === 'email' ? matches : exact ? [exact] : [];
      const exactReasons = new Set<string>();
      const preferenceTargets: string[] = [];
      let hasUnprovenWorkspaceParent = false;
      for (const row of exactRows) {
        // Evaluate each stored parent independently of any active signals on it.
        const parentReason = exactWorkspaceParentReason(row);
        if (parentReason === null) hasUnprovenWorkspaceParent = true;
        else exactReasons.add(parentReason);
        if (row.type === 'email') {
          if (includePreferenceTarget) {
            // One active preference per parent. Legacy rows use the parent ID until
            // first withdrawal. Equivalent spellings may still have independent parents.
            const preference = row.emailSignals.find(signal => signal.signalType === 'recipient_request');
            if (preference) preferenceTargets.push(preference.id);
            else if (isWorkspaceSuppressionRevocable(row)) preferenceTargets.push(row.id);
          }
          for (const signal of row.emailSignals ?? []) {
            if (EXACT_EMAIL_SIGNAL_TYPES.has(signal.signalType)) exactReasons.add(signal.signalType);
          }
        }
      }
      const exactWorkspaceReasons = [...exactReasons].sort();
      const globalHits = (hashesByEmail.get(value) ?? []).flatMap(hash => globalByHash.get(hash) ?? []);
      const exactEmailReasons = [...new Set(matches.flatMap(activeWorkspaceEmailReasons))];
      const exactReason = exactEmailReasons[0] ?? (exact ? exact.reason ?? 'manual' : null);
      const policyReasons = new Set(type === 'email' ? exactEmailReasons : exactReason ? [exactReason] : []);
      let companyPolicyReason: string | undefined;
      let independentRecipientRestriction = false;
      if (type === 'email') {
        const owner = owners.get(value);
        const linked = channelCompanies.get(value) ?? [];
        const companies = owner ? [owner.company, ...linked] : linked;
        if (findSuppressedDomain(domainRules, value.split('@')[1]) ||
            companies.some(company => findSuppressedDomain(domainRules, company.domain))) {
          policyReasons.add('domain_suppressed');
        }
        if (companies.some(company =>
          company.status === 'SUPPRESSED' || companyMatchesSuppression(companyRules, company))) {
          policyReasons.add('company_suppressed');
        }
        if (sanctionsHeld.has(value)) policyReasons.add('sanctions_hold');
        companyPolicyReason = ['domain_suppressed', 'company_suppressed', 'sanctions_hold']
          .find(reason => policyReasons.has(reason));
        let needsReview = false;
        for (const sibling of owner?.emails ?? []) {
          if (sibling === value) continue;
          for (const row of emailRows.get(sibling) ?? []) {
            const siblingReasons = personalEmailSuppressionReasons(row);
            for (const reason of siblingReasons) policyReasons.add(reason);
            if (siblingReasons.length) independentRecipientRestriction = true;
            if (emailSuppressionNeedsReview(row)) needsReview = true;
          }
        }
        if (needsReview) policyReasons.add(EMAIL_SUPPRESSION_REVIEW_REASON);
        if (unverified.has(value) || (binding && !bindingVerified)) policyReasons.add('contact_changed');
      }
      const global = globalHits[0];
      const reasons = [
        ...[...policyReasons].map(reason => `tenant:${reason}`),
        ...new Set(globalHits.map(row => `global:${row.reason}`)),
      ];
      const primaryAddressReason = matches.length > 1
        ? exactEmailReasons.filter(reason => reason !== 'recipient_request').sort()[0]
        : exactReason;
      const tenantReason = (type === 'email' ? primaryExplicitEmailRestriction(policyReasons) : undefined) ??
        primaryAddressReason ??
        companyPolicyReason ??
        (policyReasons.has('recipient_request') ? 'recipient_request' : policyReasons.values().next().value ?? null);
      const primaryExact = exact && tenantReason === exactReason &&
        (!exactEmailReasons.length || exactReason === exact.reason) ? exact : null;
      return {
        type, valueHash, suppressed: reasons.length > 0, reasons, exactWorkspaceReasons, hasUnprovenWorkspaceParent,
        ...(includePreferenceTarget && type === 'email'
          ? { targetSignalId: preferenceTargets.length === 1 ? preferenceTargets[0] : null }
          : {}),
        reason: tenantReason ?? global?.reason ?? null,
        actorId: primaryExact?.actorId ?? null,
        suppressedAt: primaryExact?.updatedAt.toISOString() ??
          (tenantReason === null ? global?.createdAt.toISOString() ?? null : null),
        revocable: !!exact && isWorkspaceSuppressionRevocable(exact) &&
          (type !== 'email' || (!independentRecipientRestriction && !globalHits.length &&
            policyReasons.size === 1 && policyReasons.has('recipient_request'))),
        scope: tenantReason !== null ? 'workspace' : global ? 'global' : null,
      };
    });
    return { results, bindingVerified, ...(phoneLookup ? { legacyPhoneKeysChecked: true as const } : {}) };
  }

  private async resolveEmailOwners(
    tx: Prisma.TransactionClient,
    workspaceId: string,
    emails: readonly string[],
    binding?: BoundRecipient,
  ) {
    const select = {
      id: true, contactId: true, value: true, status: true, verificationState: true,
      contact: { select: {
        companyId: true, affiliationStatus: true, title: !!binding, department: !!binding,
        company: { select: { name: true, domain: true, status: true } },
        contactPoints: {
          where: { workspaceId, type: 'email' }, select: { value: true },
        },
      } },
    } satisfies Prisma.ContactPointSelect;
    type Owner = { company: EmailCompany; emails: string[] };
    const owners = new Map<string, Owner>();
    const unverified = new Set<string>();
    if (!emails.length) return { owners, unverified, bindingVerified: false };

    const storedValues = emails.flatMap(email => encryptPiiCandidates(email, {
      workspaceId, purpose: PII_PURPOSE.CONTACT_POINT_VALUE,
    }));
    const points = await tx.contactPoint.findMany({
      where: {
        workspaceId, type: 'email',
        contact: { workspaceId, company: { workspaceId } },
        OR: [{ value: { in: storedValues } }, ...(binding ? [{ id: binding.contactPointId }] : [])],
      },
      select,
    });
    const byEmail = new Map<string, typeof points>();
    for (const point of points) {
      const email = canonicalizeSuppressionValue('email', point.value);
      if (!email) continue;
      const sameAddress = byEmail.get(email) ?? [];
      sameAddress.push(point);
      byEmail.set(email, sameAddress);
    }
    const normalize = (value?: string | null) => (value ?? '').normalize('NFKC').trim().toLowerCase();
    let bindingVerified = false;
    for (const email of emails) {
      const matches = byEmail.get(email);
      if (!matches?.length) continue;
      const first = matches[0];
      // Affiliation and mailbox quality can invalidate a sending binding.
      // Check competing owners before using either to narrow the matches.
      const departed = hasDepartureSignal(first.contact.affiliationStatus);
      if (matches.some(point => point.contactId !== first.contactId) ||
          (departed && matches.some(point => point.status !== 'INVALID' && point.verificationState !== 'INVALID'))) {
        unverified.add(email);
        continue;
      }
      if (binding && email === emails[0]) {
        bindingVerified = !departed && matches.some(point =>
          point.status === 'VALID' && point.verificationState === 'VALID' &&
          point.id === binding.contactPointId && point.contactId === binding.contactId &&
          point.contact.companyId === binding.companyId &&
          (!binding.title || normalize(binding.title) === normalize(point.contact.title)) &&
          (!binding.department || normalize(binding.department) === normalize(point.contact.department)));
      }
      owners.set(email, {
        company: first.contact.company,
        emails: first.contact.contactPoints.flatMap(point => canonicalizeSuppressionValue('email', point.value) ?? []),
      });
    }
    return { owners, unverified, bindingVerified };
  }

  /**
   * 客户通过 JWT 端点手动写入或重新启用本空间禁联（email / phone / whatsapp）。
   * 仅允许 `recipient_request`（对方要求不再联系，可软撤回）；退订链接与投诉只能由服务令牌或系统回调写入。
   */
  async suppressWorkspaceByUser(
    workspaceId: string,
    input: {
      type: WorkspaceChannelSuppressionType;
      value: unknown;
      reason?: WorkspaceUserSuppressionReason;
      sourceEventId?: string;
      actorId: string;
    },
  ): Promise<WorkspaceSuppressionView> {
    const reason = input.reason ?? 'recipient_request';
    if (!(WORKSPACE_USER_SUPPRESSION_REASONS as readonly string[]).includes(reason)) {
      invalid(
        'WORKSPACE_SUPPRESSION_USER_REASON_ONLY',
        'client endpoint only accepts recipient_request; unsubscribe and complaint must be recorded by service',
      );
    }
    return this.suppressWorkspaceRecord(workspaceId, {
      type: input.type,
      value: input.value,
      reason,
      actorId: input.actorId,
      sourceEventId: input.sourceEventId,
      verifyWorkspaceExists: false,
    });
  }

  /**
   * 服务间端点写入本空间退订或投诉禁联（email / phone / whatsapp）：
   *  - 校验目标工作空间存在（不存在返回 404 WORKSPACE_NOT_FOUND）；
   *  - 仅接受 unsubscribe_link / unsubscribe / complaint（写入 LEGAL，不可撤回）；
   *  - 操作人统一带 `service:` 前缀，缺省按原因区分（unsubscribe / complaint），避免与客户用户 ID 混淆。
   */
  async suppressWorkspaceByService(
    workspaceId: string,
    input: {
      type: WorkspaceChannelSuppressionType;
      value: unknown;
      reason: WorkspaceServiceSuppressionReason;
      sourceEventId?: string;
      actorId?: string;
    },
  ): Promise<WorkspaceSuppressionView> {
    if (!(WORKSPACE_SERVICE_SUPPRESSION_REASONS as readonly string[]).includes(input.reason)) {
      invalid(
        'WORKSPACE_SUPPRESSION_SERVICE_REASON_ONLY',
        'service endpoint only accepts unsubscribe_link, unsubscribe, or complaint',
      );
    }
    const rawActor = typeof input.actorId === 'string' ? input.actorId.trim() : '';
    const defaultActor =
      input.reason === 'complaint' ? 'gain-saas:complaint' : 'gain-saas:unsubscribe';
    let normalizedActor: string;
    if (!rawActor) {
      normalizedActor = `${SERVICE_ACTOR_PREFIX}${defaultActor}`;
    } else if (rawActor.startsWith(SERVICE_ACTOR_PREFIX)) {
      const suffix = rawActor.slice(SERVICE_ACTOR_PREFIX.length).trim();
      if (!suffix) {
        invalid('WORKSPACE_SUPPRESSION_INVALID_ACTOR', 'actorId after service: prefix must not be empty');
      }
      normalizedActor = `${SERVICE_ACTOR_PREFIX}${suffix}`;
    } else {
      normalizedActor = `${SERVICE_ACTOR_PREFIX}${rawActor}`;
    }
    if (normalizedActor.length > MAX_ACTOR_ID_LENGTH) {
      invalid('WORKSPACE_SUPPRESSION_INVALID_ACTOR', 'actorId must be 1..256 characters including service: prefix');
    }
    return this.suppressWorkspaceRecord(workspaceId, {
      type: input.type,
      value: input.value,
      reason: input.reason,
      actorId: normalizedActor,
      sourceEventId: input.sourceEventId,
      verifyWorkspaceExists: true,
    });
  }

  /**
   * 写入或重新启用本空间渠道禁联（内部统一实现，调用方必须经过 user/service 入口的策略校验）。
   * - `recipient_request`：写入 PREFERENCE，支持误点后软撤回与重新启用；
   * - `unsubscribe_link` / `unsubscribe` / `complaint`：写入 LEGAL，不可撤回；
   *   若同一地址此前为 `recipient_request`（无论有效或已撤回），单向升级为 LEGAL 不可撤回；
   *   同一邮箱只有地址级禁联时，原记录保持有效，独立个人信号须另行保存。
   */
  private async suppressWorkspaceRecord(
    workspaceId: string,
    input: {
      type: WorkspaceChannelSuppressionType;
      value: unknown;
      reason: WorkspaceSuppressionWriteReason;
      actorId: string;
      sourceEventId?: string;
      verifyWorkspaceExists: boolean;
    },
  ): Promise<WorkspaceSuppressionView> {
    const canonical = this.canonicalChannelValue(input.type, input.value);
    if (!(WORKSPACE_SUPPRESSION_WRITE_REASONS as readonly string[]).includes(input.reason)) {
      invalid(
        'WORKSPACE_SUPPRESSION_INVALID_REASON',
        'reason must be recipient_request, unsubscribe_link, unsubscribe, or complaint',
      );
    }
    const actorId = typeof input.actorId === 'string' ? input.actorId.trim() : '';
    if (!actorId || actorId.length > MAX_ACTOR_ID_LENGTH) {
      invalid('WORKSPACE_SUPPRESSION_INVALID_ACTOR', 'actorId must be 1..256 characters');
    }
    const targetProtectionClass = input.reason === 'recipient_request' ? 'PREFERENCE' : 'LEGAL';
    workspaceId = workspaceId.toLowerCase();
    const sourceEventId = input.type === 'email' ? optionalEmailSignalId(input.sourceEventId) : undefined;
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      if (input.verifyWorkspaceExists) {
        const workspace = await tx.workspace.findUnique({
          where: { id: workspaceId },
          select: { id: true },
        });
        if (!workspace) {
          throw new NotFoundException({
            error: {
              code: 'WORKSPACE_NOT_FOUND',
              message: 'workspace not found',
            },
          });
        }
      }
      const lock = await lockWorkspaceSuppressionPolicy(tx, workspaceId);
      if (input.type === 'email') {
        const source = input.reason === 'recipient_request'
          ? { sourceKind: 'user' as const, reason: input.reason }
          : { sourceKind: 'service' as const, reason: input.reason };
        const stored = await matchingStoredEmails(tx, workspaceId, new Set([canonical]), true);
        // An existing source event identifies its own parent even if a second spelling was added later.
        const replayParent = sourceEventId ? await tx.suppressionRecord.findFirst({
          where: { workspaceId, type: 'email', value: { in: stored }, emailSignals: {
            some: { workspaceId, sourceKind: source.sourceKind, sourceEventId },
          } },
          select: { value: true },
        }) : null;
        let storedEmail = replayParent?.value ?? (stored.length === 1 ? stored[0] : canonical);
        if (!replayParent && source.sourceKind === 'user' && stored.length > 1) {
          const parents = await tx.suppressionRecord.findMany({
            where: { workspaceId, type: 'email', value: { in: stored } },
            select: {
              type: true, value: true, reason: true, protectionClass: true, revokedAt: true,
              emailSignals: {
                where: { signalType: 'recipient_request' },
                orderBy: { revokedAt: { sort: 'desc', nulls: 'first' } },
                take: 1,
                select: { revokedAt: true },
              },
            },
          });
          const active = parents.filter(row =>
            (!row.revokedAt && isWorkspaceSuppressionRevocable(row)) || row.emailSignals[0]?.revokedAt === null);
          if (active.length > 1) {
            throw new ConflictException({ error: {
              code: 'WORKSPACE_SUPPRESSION_PREFERENCE_ALREADY_ACTIVE',
              message: 'Independent preferences are already active at this email address',
            } });
          }
          if (active.length === 1) {
            storedEmail = active[0].value;
          } else if (!sourceEventId && parents.some(row =>
            isWorkspaceSuppressionRevocable(row) || row.emailSignals.length > 0)) {
            throw new ConflictException({ error: {
              code: 'WORKSPACE_SUPPRESSION_SOURCE_REQUIRED',
              message: 'A new email preference after withdrawal requires a fresh source event ID',
            } });
          }
        }
        const { parent, signal } = await recordWorkspaceEmailSignal(tx, lock, {
          ...source, workspaceId, email: storedEmail, actorId, occurredAt: new Date(), sourceEventId,
        });
        const activeSignals = await tx.emailPersonalSuppressionSignal.findMany({
          ...EMAIL_SIGNAL_MANAGEMENT_SELECT,
          where: { workspaceId, suppressionId: parent.id, revokedAt: null },
        });
        const { results: [decision] } = await this.readChannelDecisions(tx, workspaceId, [
          { type: 'email', value: canonical },
        ]);
        const view = { ...toEmailManagementView(parent, activeSignals, decision), value: canonical };
        if (source.sourceKind === 'service') {
          const { targetSignalId: _targetSignalId, ...serviceView } = view;
          return serviceView;
        }
        // A replay describes the current address state without handing out a later preference's ID.
        return signal.revokedAt ? { ...view, sourcePreferenceWithdrawn: true, targetSignalId: null } : view;
      }
      const existing = await tx.suppressionRecord.findUnique({
        where: {
          workspaceId_type_value: { workspaceId, type: input.type, value: canonical },
        },
      });
      const now = new Date();
      if (!existing) {
        const created = await tx.suppressionRecord.create({
          data: {
            workspaceId,
            type: input.type,
            value: canonical,
            reason: input.reason,
            protectionClass: targetProtectionClass,
            actorId,
            updatedAt: now,
            revokedAt: null,
            revokedBy: null,
          },
        });
        return toWorkspaceSuppressionView(created);
      }

      if (existing.protectionClass !== 'LEGAL' && isWorkspaceSuppressionRevocable(existing)) {
        if (input.reason === 'recipient_request') {
          const updated = await tx.suppressionRecord.update({
            where: { id: existing.id },
            data: {
              actorId,
              updatedAt: now,
              revokedAt: null,
              revokedBy: null,
            },
          });
          return toWorkspaceSuppressionView(updated);
        }
        const escalated = await tx.suppressionRecord.update({
          where: { id: existing.id },
          data: {
            reason: input.reason,
            protectionClass: 'LEGAL',
            actorId,
            updatedAt: now,
            revokedAt: null,
            revokedBy: null,
          },
        });
        return toWorkspaceSuppressionView(escalated);
      }

      // Non-email restrictions are scoped to the channel value.
      if (existing.protectionClass !== 'LEGAL' && targetProtectionClass === 'LEGAL') {
        const promoted = await tx.suppressionRecord.update({
          where: { id: existing.id },
          data: {
            protectionClass: 'LEGAL',
            actorId,
            updatedAt: now,
          },
        });
        return toWorkspaceSuppressionView(promoted);
      }
      return toWorkspaceSuppressionView(existing);
    });
  }

  /**
   * 软撤回本空间渠道禁联：仅允许撤回 `recipient_request`（写入 revoked_at 与 revoked_by，不删行）。
   * 对 `unsubscribe_link` / `unsubscribe` / `complaint` / `hard_bounce` / `bounce` / `LEGAL` 一律返回 409。
   */
  async revokeWorkspaceSuppression(
    workspaceId: string,
    input: {
      type: WorkspaceChannelSuppressionType;
      value: unknown;
      actorId: string;
      targetSignalId?: string;
      revokeCommandId?: string;
    },
  ): Promise<WorkspaceSuppressionRevokeResult> {
    const canonical = this.canonicalChannelValue(input.type, input.value);
    const actorId = typeof input.actorId === 'string' ? input.actorId.trim() : '';
    if (!actorId || actorId.length > MAX_ACTOR_ID_LENGTH) {
      invalid('WORKSPACE_SUPPRESSION_INVALID_ACTOR', 'actorId must be 1..256 characters');
    }
    workspaceId = workspaceId.toLowerCase();
    const targetSignalId = input.type === 'email' ? optionalEmailSignalId(input.targetSignalId) : undefined;
    const revokeCommandId = input.type === 'email' ? optionalEmailSignalId(input.revokeCommandId) : undefined;
    if (input.type === 'email' && (!targetSignalId || !revokeCommandId)) {
      invalid('WORKSPACE_SUPPRESSION_WITHDRAWAL_IDS_REQUIRED', 'Email preference withdrawal requires a target and command ID');
    }
    const now = new Date();

    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      const lock = await lockWorkspaceSuppressionPolicy(tx, workspaceId);
      if (targetSignalId && revokeCommandId) {
        const parents = await tx.suppressionRecord.findMany({
          where: { workspaceId, type: 'email', OR: [
            { id: targetSignalId }, { emailSignals: { some: { workspaceId, id: targetSignalId } } },
          ] },
          select: { value: true },
        });
        const matching = parents.filter(row => canonicalizeSuppressionValue('email', row.value) === canonical);
        if (matching.length > 1) {
          throw new ConflictException({
            error: {
              code: 'WORKSPACE_SUPPRESSION_NOT_REVOCABLE',
              message: 'Withdrawal target does not identify a single preference at this email address',
            },
          });
        }
        const { parent, activeSignals, alreadyRevoked } = await revokeWorkspaceEmailPreference(tx, lock, {
          workspaceId, email: matching[0]?.value ?? canonical, actorId, targetSignalId, revokeCommandId, now,
        });
        const { results: [decision] } = await this.readChannelDecisions(tx, workspaceId, [
          { type: 'email', value: canonical },
        ]);
        return { revoked: true, alreadyRevoked, suppression: toEmailManagementView(parent, activeSignals, decision) };
      }
      const existing = await tx.suppressionRecord.findUnique({
        where: {
          workspaceId_type_value: { workspaceId, type: input.type, value: canonical },
        },
      });
      if (!existing) {
        throw new NotFoundException({
          error: {
            code: 'WORKSPACE_SUPPRESSION_NOT_FOUND',
            message: 'workspace suppression record not found',
          },
        });
      }
      if (!isWorkspaceSuppressionRevocable(existing)) {
        throw new ConflictException({
          error: {
            code: 'WORKSPACE_SUPPRESSION_NOT_REVOCABLE',
            message: 'only recipient_request suppressions can be revoked',
          },
        });
      }
      if (existing.revokedAt !== null) {
        return {
          revoked: true,
          alreadyRevoked: true,
          suppression: toWorkspaceSuppressionView(existing),
        };
      }
      const updated = await tx.suppressionRecord.update({
        where: { id: existing.id },
        data: {
          revokedAt: now,
          revokedBy: actorId,
          updatedAt: now,
        },
      });
      return {
        revoked: true,
        alreadyRevoked: false,
        suppression: toWorkspaceSuppressionView(updated),
      };
    });
  }

  /** 查询当前空间的渠道禁联列表（email / phone / whatsapp），返回原因、操作人、时间与可否撤回。 */
  async listWorkspaceSuppressions(
    workspaceId: string,
    opts?: {
      type?: WorkspaceChannelSuppressionType;
      includeRevoked?: boolean;
      limit?: number;
    },
  ): Promise<WorkspaceSuppressionView[]> {
    if (
      opts?.type !== undefined &&
      !(WORKSPACE_CHANNEL_SUPPRESSION_TYPES as readonly string[]).includes(opts.type)
    ) {
      invalid('WORKSPACE_SUPPRESSION_INVALID_TYPE', 'type must be email, phone, or whatsapp');
    }
    const limit = Math.min(Math.max(opts?.limit ?? 100, 1), MAX_LIST_LIMIT);
    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      const rows = await tx.suppressionRecord.findMany({
        where: {
          workspaceId,
          type: opts?.type ? opts.type : { in: [...WORKSPACE_CHANNEL_SUPPRESSION_TYPES] },
          ...(opts?.includeRevoked ? {} : { revokedAt: null }),
        },
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        take: limit,
        include: { emailSignals: EMAIL_SIGNAL_MANAGEMENT_SELECT },
      });
      const canonicalByValue = new Map(rows.filter(row => row.type === 'email')
        .map(row => [row.value, canonicalizeSuppressionValue('email', row.value)]));
      const emails = [...new Set(canonicalByValue.values())].flatMap(value =>
        value ? [{ type: 'email' as const, value }] : []);
      const { results } = emails.length ? await this.readChannelDecisions(tx, workspaceId, emails) : { results: [] };
      const decisions = new Map(emails.map(({ value }, index) => [value, results[index]]));
      return rows.map(row => {
        if (row.type !== 'email') return toWorkspaceSuppressionView(row);
        const canonical = canonicalByValue.get(row.value);
        const decision = canonical ? decisions.get(canonical) : undefined;
        return decision
          ? toEmailManagementView(row, row.emailSignals, decision)
          : { ...toWorkspaceSuppressionView(row), revocable: false, targetSignalId: null };
      });
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead });
  }

  /**
   * 写入平台级硬退信抑制（幂等 append-only）。
   * 兼容过渡期仍接受旧请求原因（unsubscribe / complaint / manual / legal）：
   * 仅 hard_bounce / bounce 落平台表（返回 `{ written: true }`）；
   * 非硬退信直接确认收到且不写平台表（返回 `{ written: false }`），防止卡住现网 gain-saas 同步队列。
   */
  async suppressGlobal(input: {
    email: unknown;
    reason: OutreachDncReason;
    source: string;
  }): Promise<{ written: boolean }> {
    const email = this.canonicalEmail(input.email);
    if (!(OUTREACH_DNC_REASONS as readonly string[]).includes(input.reason)) {
      invalid(
        'OUTREACH_DNC_INVALID_REASON',
        'reason must be unsubscribe, bounce, hard_bounce, complaint, manual, or legal',
      );
    }
    const source = typeof input.source === 'string' ? input.source.trim() : '';
    if (!source || source.length > 64) {
      invalid('OUTREACH_DNC_INVALID_SOURCE', 'source must be 1..64 characters');
    }
    if (!(OUTREACH_GLOBAL_DNC_REASONS as readonly string[]).includes(input.reason)) {
      return { written: false };
    }
    const storageHash = this.storageEmailHash(email);
    if (!this.platformWriter) {
      throw new ServiceUnavailableException({
        error: {
          code: 'OUTREACH_DNC_WRITER_UNAVAILABLE',
          message:
            'Global DNC suppression requires EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE_URL',
        },
      });
    }
    try {
      await assertExecutionBudgetPlatformWriterPrincipal(
        this.platformWriter,
        'OutreachDncService',
      );
    } catch (error) {
      if (error instanceof ScopedDatabasePrincipalError) {
        throw new ServiceUnavailableException({
          error: {
            code: 'OUTREACH_DNC_WRITER_UNAVAILABLE',
            message:
              'Global DNC suppression requires a valid execution_budget_platform_writer database principal',
          },
        });
      }
      throw error;
    }
    await this.platformWriter.outreachGlobalSuppression.createMany({
      data: [
        {
          emailHash: storageHash,
          reason: input.reason,
          source,
        },
      ],
      skipDuplicates: true,
    });
    return { written: true };
  }
}
