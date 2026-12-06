import {
  BadRequestException,
  ConflictException,
  Inject,
  Injectable,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { createHash, createHmac } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import {
  assertExecutionBudgetPlatformWriterPrincipal,
  EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE,
  ScopedDatabasePrincipalError,
} from '../prisma/platform-writer.database';
import { PrismaService } from '../prisma/prisma.service';
import {
  canonicalizeSuppressionValue,
  isWorkspaceSuppressionRevocable,
  WORKSPACE_CHANNEL_SUPPRESSION_TYPES,
  type GlobalHardBounceFact,
  type WorkspaceChannelSuppressionType,
} from '../discovery/suppression-value';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import { encryptPiiCandidates, parseOutreachDncPeppers, PII_PURPOSE } from '../compliance/pii-crypto';

/** 平台级全局表只接受硬退信（跨空间共享），不再接退订或投诉。 */
export const OUTREACH_GLOBAL_DNC_REASONS = ['hard_bounce', 'bounce'] as const;
export type OutreachGlobalDncReason = (typeof OUTREACH_GLOBAL_DNC_REASONS)[number];

/** 保留旧导出名以减少内部调用点改动，取值范围已收窄为硬退信。 */
export const OUTREACH_DNC_REASONS = OUTREACH_GLOBAL_DNC_REASONS;
export type OutreachDncReason = OutreachGlobalDncReason;

/** 本空间渠道禁联允许写入的原因：recipient_request 可软撤回；unsubscribe_link / unsubscribe / complaint 默认不可撤回。 */
export const WORKSPACE_SUPPRESSION_WRITE_REASONS = [
  'recipient_request',
  'unsubscribe_link',
  'unsubscribe',
  'complaint',
] as const;
export type WorkspaceSuppressionWriteReason = (typeof WORKSPACE_SUPPRESSION_WRITE_REASONS)[number];

export const OUTREACH_DNC_MAX_EMAILS = 50;
const DNC_HMAC_DOMAIN_TAG = 'outreach-dnc:v1:';
const MAX_ACTOR_ID_LENGTH = 256;
const MAX_LIST_LIMIT = 500;

export interface OutreachDncCheckResult {
  emailHash: string;
  suppressed: boolean;
  reasons: string[];
}

export interface WorkspaceChannelCheckInput {
  type: WorkspaceChannelSuppressionType;
  value: string;
}

export interface WorkspaceChannelCheckResult {
  type: WorkspaceChannelSuppressionType;
  valueHash: string;
  suppressed: boolean;
  reasons: string[];
  reason: string | null;
  actorId: string | null;
  suppressedAt: string | null;
  revocable: boolean;
  scope: 'workspace' | 'global' | null;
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

/** Match only tenant-owned contact points and company channels. Review holds are reversible. */
async function sanctionsHeldEmails(tx: Prisma.TransactionClient, workspaceId: string, emails: readonly string[]) {
  const ciphertextToEmail = new Map<string, string>();
  for (const email of emails) {
    for (const ciphertext of encryptPiiCandidates(email, { workspaceId, purpose: PII_PURPOSE.CONTACT_POINT_VALUE })) {
      ciphertextToEmail.set(ciphertext, email);
    }
  }
  const rows = await tx.$queryRaw<{ value: string; named: boolean }[]>`
    WITH held_buyers AS (
      SELECT canonical_company_id FROM sanctions_screening_result
      WHERE workspace_id = ${workspaceId}::uuid AND status = 'potential_match'
        AND review_state <> 'cleared_false_positive'
    )
    SELECT cp.value, true AS named
    FROM contact_point cp
    JOIN canonical_contact cc ON cc.id = cp.contact_id AND cc.workspace_id = cp.workspace_id
    JOIN held_buyers hb ON hb.canonical_company_id = cc.company_id
    WHERE cp.workspace_id = ${workspaceId}::uuid AND cp.type = 'email'
      AND cp.value IN (${Prisma.join([...ciphertextToEmail.keys()])})
    UNION
    SELECT ch.value, false AS named
    FROM company_contact_channel ch
    JOIN held_buyers hb ON hb.canonical_company_id = ch.company_id
    WHERE ch.workspace_id = ${workspaceId}::uuid AND ch.channel = 'email'
      AND ch.value IN (${Prisma.join(emails)})
  `;
  return new Set(rows.map(({ value, named }) => named ? ciphertextToEmail.get(value) : value));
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
    const { activePepper, retiredPeppers } = requirePeppers();
    const allPeppers = [activePepper, ...retiredPeppers];
    const storageHashesByEmail = new Map<string, string[]>();
    const allStorageHashes: string[] = [];
    const seenStorageHashes = new Set<string>();
    for (const email of canonical) {
      const hashesForEmail: string[] = [];
      for (const pepper of allPeppers) {
        const digest = this.storageEmailHash(email, pepper);
        if (!hashesForEmail.includes(digest)) hashesForEmail.push(digest);
        if (!seenStorageHashes.has(digest)) {
          seenStorageHashes.add(digest);
          allStorageHashes.push(digest);
        }
      }
      storageHashesByEmail.set(email, hashesForEmail);
    }

    const [[tenantRows, sanctionsHeld], globalRows] = await Promise.all([
      this.prisma.withWorkspace(workspaceId, (tx) => Promise.all([
        tx.suppressionRecord.findMany({
          where: { type: 'email', value: { in: canonical }, revokedAt: null },
          select: { value: true, reason: true },
        }),
        sanctionsHeldEmails(tx, workspaceId, canonical),
      ])),
      this.prisma.outreachGlobalSuppression.findMany({
        where: {
          emailHash: { in: allStorageHashes },
          reason: { in: [...OUTREACH_GLOBAL_DNC_REASONS] },
        },
        select: { emailHash: true, reason: true },
      }),
    ]);
    const tenant = new Map(
      tenantRows.map((row) => [row.value, row.reason ?? 'manual']),
    );
    const global = new Map(globalRows.map((row) => [row.emailHash, row.reason]));

    return canonical.map((email) => {
      const emailHash = this.emailHash(email);
      const storageHashes = storageHashesByEmail.get(email) ?? [];
      const globalReasons: string[] = [];
      for (const storageHash of storageHashes) {
        const reason = global.get(storageHash);
        if (reason && !globalReasons.includes(`global:${reason}`)) {
          globalReasons.push(`global:${reason}`);
        }
      }
      const reasons = [
        ...(tenant.has(email) ? [`tenant:${tenant.get(email)}`] : []),
        ...(sanctionsHeld.has(email) ? ['tenant:sanctions_hold'] : []),
        ...globalReasons,
      ];
      return { emailHash, suppressed: reasons.length > 0, reasons };
    });
  }

  /** 多通道外联前禁联检查（email / phone / whatsapp），仅计入未撤回本空间记录与全局硬退信。 */
  async checkChannels(
    workspaceId: string,
    channels: readonly WorkspaceChannelCheckInput[],
  ): Promise<WorkspaceChannelCheckResult[]> {
    if (!Array.isArray(channels)) {
      invalid('OUTREACH_DNC_INVALID_BATCH', 'channels must be an array');
    }
    if (channels.length > OUTREACH_DNC_MAX_EMAILS) {
      invalid(
        'OUTREACH_DNC_BATCH_TOO_LARGE',
        `at most ${OUTREACH_DNC_MAX_EMAILS} channels per check`,
      );
    }
    const normalized: Array<{ type: WorkspaceChannelSuppressionType; value: string }> = [];
    const seen = new Set<string>();
    for (const item of channels) {
      const value = this.canonicalChannelValue(item?.type, item?.value);
      const key = `${item.type}\n${value}`;
      if (seen.has(key)) continue;
      seen.add(key);
      normalized.push({ type: item.type, value });
    }
    if (normalized.length === 0) return [];

    const emailValues = normalized.filter((c) => c.type === 'email').map((c) => c.value);
    const phoneValues = normalized.filter((c) => c.type === 'phone').map((c) => c.value);
    const whatsappValues = normalized.filter((c) => c.type === 'whatsapp').map((c) => c.value);

    const storageHashesByEmail = new Map<string, string[]>();
    const allStorageHashes: string[] = [];
    if (emailValues.length > 0) {
      const { activePepper, retiredPeppers } = requirePeppers();
      const allPeppers = [activePepper, ...retiredPeppers];
      const seenHashes = new Set<string>();
      for (const email of emailValues) {
        const hashes: string[] = [];
        for (const pepper of allPeppers) {
          const digest = this.storageEmailHash(email, pepper);
          if (!hashes.includes(digest)) hashes.push(digest);
          if (!seenHashes.has(digest)) {
            seenHashes.add(digest);
            allStorageHashes.push(digest);
          }
        }
        storageHashesByEmail.set(email, hashes);
      }
    }

    const orClauses: Prisma.SuppressionRecordWhereInput[] = [];
    if (emailValues.length) orClauses.push({ type: 'email', value: { in: emailValues } });
    if (phoneValues.length) orClauses.push({ type: 'phone', value: { in: phoneValues } });
    if (whatsappValues.length) orClauses.push({ type: 'whatsapp', value: { in: whatsappValues } });

    const [[tenantRows, sanctionsHeld], globalRows] = await Promise.all([
      this.prisma.withWorkspace(workspaceId, (tx) =>
        Promise.all([
          tx.suppressionRecord.findMany({
            where: { revokedAt: null, OR: orClauses },
            select: {
              type: true,
              value: true,
              reason: true,
              protectionClass: true,
              actorId: true,
              createdAt: true,
              updatedAt: true,
            },
          }),
          emailValues.length ? sanctionsHeldEmails(tx, workspaceId, emailValues) : Promise.resolve(new Set<string>()),
        ]),
      ),
      allStorageHashes.length
        ? this.prisma.outreachGlobalSuppression.findMany({
            where: {
              emailHash: { in: allStorageHashes },
              reason: { in: [...OUTREACH_GLOBAL_DNC_REASONS] },
            },
            select: { emailHash: true, reason: true, createdAt: true },
          })
        : Promise.resolve([]),
    ]);

    const tenantByKey = new Map(tenantRows.map((row) => [`${row.type}\n${row.value}`, row]));
    const globalByHash = new Map(globalRows.map((row) => [row.emailHash, row]));

    return normalized.map(({ type, value }) => {
      const tenantHit = tenantByKey.get(`${type}\n${value}`);
      let globalHit: { reason: string; createdAt: Date } | null = null;
      const globalReasons: string[] = [];
      if (type === 'email') {
        for (const h of storageHashesByEmail.get(value) ?? []) {
          const hit = globalByHash.get(h);
          if (hit) {
            if (!globalHit) globalHit = hit;
            if (!globalReasons.includes(`global:${hit.reason}`)) {
              globalReasons.push(`global:${hit.reason}`);
            }
          }
        }
      }
      const sanctionsHit = type === 'email' && sanctionsHeld.has(value);
      const reasons = [
        ...(tenantHit ? [`tenant:${tenantHit.reason ?? 'manual'}`] : []),
        ...(sanctionsHit ? ['tenant:sanctions_hold'] : []),
        ...globalReasons,
      ];
      if (tenantHit) {
        return {
          type,
          valueHash: this.valueHash(value),
          suppressed: true,
          reasons,
          reason: tenantHit.reason ?? 'manual',
          actorId: tenantHit.actorId,
          suppressedAt: tenantHit.updatedAt.toISOString(),
          revocable: isWorkspaceSuppressionRevocable(tenantHit),
          scope: 'workspace' as const,
        };
      }
      if (globalHit) {
        return {
          type,
          valueHash: this.valueHash(value),
          suppressed: true,
          reasons,
          reason: globalHit.reason,
          actorId: null,
          suppressedAt: globalHit.createdAt.toISOString(),
          revocable: false,
          scope: 'global' as const,
        };
      }
      return {
        type,
        valueHash: this.valueHash(value),
        suppressed: reasons.length > 0,
        reasons,
        reason: sanctionsHit ? 'sanctions_hold' : null,
        actorId: null,
        suppressedAt: null,
        revocable: false,
        scope: sanctionsHit ? ('workspace' as const) : null,
      };
    });
  }

  /**
   * 写入或重新启用本空间渠道禁联（email / phone / whatsapp），记录操作人与时间。
   * - `recipient_request`：写入 PREFERENCE，支持误点后软撤回与重新启用；
   * - `unsubscribe_link` / `unsubscribe` / `complaint`：写入 LEGAL，不可撤回；
   *   若同一地址此前为 `recipient_request`（无论有效或已撤回），单向升级为 LEGAL 不可撤回；
   *   若同一地址已有更严的不可撤回记录，收到 `recipient_request` 时幂等保留原更严记录不降级。
   */
  async suppressWorkspace(
    workspaceId: string,
    input: {
      type: WorkspaceChannelSuppressionType;
      value: unknown;
      reason: WorkspaceSuppressionWriteReason;
      actorId: string;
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
    const now = new Date();

    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      await lockWorkspaceSuppressionPolicy(tx, workspaceId);
      const existing = await tx.suppressionRecord.findUnique({
        where: {
          workspaceId_type_value: { workspaceId, type: input.type, value: canonical },
        },
      });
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

      if (existing.protectionClass === 'LEGAL') {
        return toWorkspaceSuppressionView(existing);
      }

      if (isWorkspaceSuppressionRevocable(existing)) {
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

      // Existing is non-revocable PREFERENCE (e.g. hard_bounce / bounce / manual):
      // never downgrade to recipient_request; allow one-way promotion to LEGAL.
      if (targetProtectionClass === 'LEGAL') {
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
    },
  ): Promise<WorkspaceSuppressionRevokeResult> {
    const canonical = this.canonicalChannelValue(input.type, input.value);
    const actorId = typeof input.actorId === 'string' ? input.actorId.trim() : '';
    if (!actorId || actorId.length > MAX_ACTOR_ID_LENGTH) {
      invalid('WORKSPACE_SUPPRESSION_INVALID_ACTOR', 'actorId must be 1..256 characters');
    }
    const now = new Date();

    return this.prisma.withWorkspace(workspaceId, async (tx) => {
      await lockWorkspaceSuppressionPolicy(tx, workspaceId);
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
          type: opts?.type ? opts.type : { in: [...WORKSPACE_CHANNEL_SUPPRESSION_TYPES] },
          ...(opts?.includeRevoked ? {} : { revokedAt: null }),
        },
        orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }],
        take: limit,
      });
      return rows.map(toWorkspaceSuppressionView);
    });
  }

  /** Record a platform-wide hard bounce suppression fact; duplicate writes are no-ops (append-only). */
  async suppressGlobal(input: {
    email: unknown;
    reason: OutreachGlobalDncReason;
    source: string;
  }): Promise<void> {
    const email = this.canonicalEmail(input.email);
    if (!(OUTREACH_GLOBAL_DNC_REASONS as readonly string[]).includes(input.reason)) {
      invalid(
        'OUTREACH_DNC_GLOBAL_HARD_BOUNCE_ONLY',
        'global suppression only accepts hard_bounce or bounce',
      );
    }
    const source = typeof input.source === 'string' ? input.source.trim() : '';
    if (!source || source.length > 64) {
      invalid('OUTREACH_DNC_INVALID_SOURCE', 'source must be 1..64 characters');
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
  }
}
