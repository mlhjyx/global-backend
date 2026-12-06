import { createHash } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { classifyContactBuyingRole } from '../enrichment/buying-committee';
import {
  canonicalCompanyAttributesEqual,
  mergeCanonicalCompanyAttributes,
  sanitizeCanonicalCompanyAttributes,
  sanitizeStoredCompanyFieldEvidence,
} from './canonical-company-attributes';
import {
  upsertCompanyContactChannels,
  type CompanyChannelInput,
} from './company-contact-channel';
import {
  LAWFUL_BASIS_KINDS,
  stampLawfulBasis,
} from './compliance/email-verification-gate';
import {
  classifyContactEmail,
  isBusinessRoleMailbox,
  type ContactEmailType,
} from './contact-classifier';
import { companyChannelKey, contactRowKey, frozenBinding } from './contact-freeze';
import { persistDiscoveredContacts } from './contact-persist';
import { readDirectoryAddress, type DirectoryAddress } from './directory-address-contract';
import {
  candidateE164Phones,
  decryptDirectoryCardContacts,
} from './directory-card-contacts';
import { directoryMemberContactAddressEnabled } from './directory-card-evidence';
import { isProductDiscoveryRawRecord, resolveEvidenceLicense } from './evidence-license';
import { blockedIdentityTargets, loadCompanyPeople, similarNames } from './person-binding';
import { personNameKeyVariants } from './person-name';
import type {
  LawfulBasis,
  LawfulBasisKind,
  ProviderContactRecord,
} from './provider-contract';
import { partitionGovernedRawRecords } from './raw-source-governance';
import {
  assertWorkspaceSuppressionPolicyLock,
  lockWorkspaceSuppressionPolicy,
  type SuppressionPolicyLockReceipt,
} from './suppression-policy-lock';
import {
  canonicalizeSuppressionValue,
  canonicalizeSuppressionValues,
  companyMatchesSuppression,
} from './suppression-value';

export interface DirectoryCardDetailMaterializeFailure {
  companyId: string;
  reason: string;
}

export interface DirectoryCardDetailMaterializeResult {
  processed: number;
  companiesProcessed: number;
  failedCompanies: number;
  failures: DirectoryCardDetailMaterializeFailure[];
  addressesWritten: number;
  contactsCreated: number;
  contactsMerged: number;
  channelsWritten: number;
  skippedSuppressed: number;
}

export interface WorkspaceTransactionRunner {
  withWorkspace<T>(
    workspaceId: string,
    fn: (tx: Prisma.TransactionClient) => Promise<T>,
    options?: { maxWait?: number; timeout?: number },
  ): Promise<T>;
}

const DIRECTORY_CARD_DETAIL_LOAD_TX_OPTIONS = Object.freeze({
  maxWait: 10_000,
  timeout: 30_000,
});

const DIRECTORY_CARD_DETAIL_COMPANY_TX_OPTIONS = Object.freeze({
  maxWait: 10_000,
  timeout: 30_000,
});

const CHANNEL_EMAIL_SHAPE = /^[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}$/u;
const CHANNEL_PHONE_SHAPE = /^\+?[0-9()/ -]{5,32}$/u;
const PHONE_EXTENSION_TAIL_RE = /\s*(?:(?:ext|ex|extension|durchwahl|dw|int|ramal)\.?\s*|x\s*|#\s*)\d{1,6}\s*$/iu;
const ADDRESS_PART_KEYS = [
  'street',
  'streetNumber',
  'postalCode',
  'city',
  'region',
  'country',
] as const;

function emptyMaterializeResult(): DirectoryCardDetailMaterializeResult {
  return {
    processed: 0,
    companiesProcessed: 0,
    failedCompanies: 0,
    failures: [],
    addressesWritten: 0,
    contactsCreated: 0,
    contactsMerged: 0,
    channelsWritten: 0,
    skippedSuppressed: 0,
  };
}

function safeHttpsSourceUrl(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined;
  const value = raw.trim();
  if (value.length < 8 || value.length > 2048) return undefined;
  if (!value.startsWith('https://') || /\s/u.test(value)) return undefined;
  return value;
}

function stripPhoneExtension(raw: string): string {
  return raw.normalize('NFKC').trim().replace(PHONE_EXTENSION_TAIL_RE, '').trim();
}

function cleanDirectoryChannelPhone(raw: string): string | undefined {
  const base = stripPhoneExtension(raw)
    .replace(/\./gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!CHANNEL_PHONE_SHAPE.test(base)) return undefined;
  const digitCount = base.replace(/\D/gu, '').length;
  if (digitCount < 7 || digitCount > 15) return undefined;
  return base;
}

function normalizedChannelMapKey(channel: string, value: string): string {
  const trimmed = value.trim();
  if (channel === 'email') return `email:${trimmed.toLowerCase()}`;
  if (channel === 'phone') return `phone:${trimmed.replace(/\s+/gu, ' ')}`;
  return `${channel}:${trimmed}`;
}

function directoryAddressPartCount(address: DirectoryAddress): number {
  let count = 0;
  for (const key of ADDRESS_PART_KEYS) {
    if (address[key] !== undefined) count += 1;
  }
  return count;
}

function isRicherDirectoryAddress(
  candidate: DirectoryAddress,
  existing: DirectoryAddress,
): boolean {
  if (canonicalCompanyAttributesEqual(candidate, existing)) return false;
  const candidateParts = directoryAddressPartCount(candidate);
  const existingParts = directoryAddressPartCount(existing);
  if (candidateParts !== existingParts) return candidateParts > existingParts;
  return candidate.raw.length > existing.raw.length;
}

function parseLawfulBasisObject(value: unknown): LawfulBasis | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  const raw = (value as Record<string, unknown>).lawfulBasis;
  const record =
    raw && typeof raw === 'object' && !Array.isArray(raw)
      ? (raw as Record<string, unknown>)
      : (value as Record<string, unknown>);
  if (
    typeof record.basis !== 'string' ||
    !(LAWFUL_BASIS_KINDS as readonly string[]).includes(record.basis)
  ) {
    return undefined;
  }
  return {
    basis: record.basis as LawfulBasisKind,
    ...(typeof record.ref === 'string' ? { ref: record.ref } : {}),
    ...(typeof record.note === 'string' ? { note: record.note } : {}),
  };
}

function resolveMaterializeLawfulBasis(
  envValue: string | undefined,
  providerConfig: unknown,
): LawfulBasis | undefined {
  const raw = envValue?.trim();
  if (!raw) return parseLawfulBasisObject(providerConfig);
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    decoded = raw;
  }
  const nested = typeof decoded === 'string' ? { basis: decoded } : decoded;
  return parseLawfulBasisObject(nested);
}

/** PII-free error summary for per-company skip logs and diagnostics. */
function safeFailureReason(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown_error';
  const rawCode = (error as unknown as { code?: unknown }).code;
  const code = typeof rawCode === 'string' ? `(${rawCode})` : '';
  const scrubbed = error.message
    .replace(/enc:v[12]:[^\s'"]+/gu, '[redacted-ciphertext]')
    .replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/gu, '[redacted-email]')
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 120);
  return `${error.name}${code}${scrubbed ? `: ${scrubbed}` : ''}`;
}

async function createCompanyFieldEvidenceIfAbsent(
  tx: Prisma.TransactionClient,
  input: {
    workspaceId: string;
    companyId: string;
    rawRecordId: string;
    field: string;
    value: unknown;
    license: string;
    sourceUrl?: string;
  },
): Promise<void> {
  const governed = sanitizeStoredCompanyFieldEvidence(input.field, input.value);
  if (governed === undefined) return;
  const existing = await tx.fieldEvidence.findFirst({
    where: {
      workspaceId: input.workspaceId,
      entityType: 'company',
      entityId: input.companyId,
      field: input.field,
      rawRecordId: input.rawRecordId,
    },
    select: { id: true },
  });
  if (existing) return;
  await tx.fieldEvidence.create({
    data: {
      workspaceId: input.workspaceId,
      entityType: 'company',
      entityId: input.companyId,
      field: input.field,
      value: governed as Prisma.InputJsonValue,
      providerKey: 'directory',
      rawRecordId: input.rawRecordId,
      license: input.license,
      ...(input.sourceUrl ? { sourceUrl: input.sourceUrl } : {}),
      allowedActions: ['display', 'match'] as unknown as Prisma.InputJsonValue,
      dataClass: 'green',
    },
  });
}

async function markDetailMaterialized(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  rawRecordId: string,
): Promise<void> {
  await tx.directoryCardDetail.updateMany({
    where: {
      workspaceId,
      rawRecordId,
      materializedAt: null,
    },
    data: { materializedAt: new Date() },
  });
}

interface CompanyCardDetailBatch {
  companyId: string;
  rawRecordIds: string[];
}

/**
 * S6 ⑧ PR-3 (§2.3): materialize staged `directory_card_detail` rows for a run AFTER
 * `materializeRawCompanies` has committed `canonical_company` and `identity_link`.
 *
 * Each company runs in its own `withWorkspace` transaction holding
 * `lockWorkspaceSuppressionPolicy`: a corrupted/undecryptable staged row rolls back and
 * skips only that company (leaving `materialized_at = NULL` for inspection/expiry) without
 * aborting the run or affecting any other company.
 */
export async function materializeRunDirectoryCardDetails(
  prisma: WorkspaceTransactionRunner,
  args: {
    workspaceId: string;
    runId: string;
    rawRecordIds?: string[];
    onCompanySettled?: (done: number, total: number) => void;
  },
): Promise<DirectoryCardDetailMaterializeResult> {
  const result = emptyMaterializeResult();
  if (!directoryMemberContactAddressEnabled()) return result;

  const { batches, lawfulBasis } = await prisma.withWorkspace(
    args.workspaceId,
    async (tx) => {
      const staged = await tx.directoryCardDetail.findMany({
        where: {
          workspaceId: args.workspaceId,
          runId: args.runId,
          materializedAt: null,
          ...(args.rawRecordIds ? { rawRecordId: { in: args.rawRecordIds } } : {}),
        },
        select: {
          rawRecordId: true,
          contactsCiphertext: true,
          createdAt: true,
        },
        orderBy: [{ createdAt: 'asc' }, { rawRecordId: 'asc' }],
      });
      if (staged.length === 0) {
        return { batches: [] as CompanyCardDetailBatch[], lawfulBasis: undefined };
      }

      const rawIds = staged.map((row) => row.rawRecordId);
      const rawRows = await tx.rawSourceRecord.findMany({
        where: {
          workspaceId: args.workspaceId,
          id: { in: rawIds },
          providerKey: 'directory',
          ingestStatus: 'ACCEPTED',
          ingestVersion: 'raw-source/v2',
        },
        select: {
          id: true,
          providerKey: true,
          payload: true,
          ingestStatus: true,
          ingestVersion: true,
        },
      });
      const restricted = rawRows.length
        ? await tx.rawSourceGovernanceDisposition.findMany({
            where: {
              workspaceId: args.workspaceId,
              rawRecordId: { in: rawRows.map((row) => row.id) },
              effect: 'RESTRICT_PROCESSING',
            },
            select: { rawRecordId: true },
          })
        : [];
      const { consumable } = partitionGovernedRawRecords(
        rawRows,
        new Set(restricted.map((row) => row.rawRecordId)),
      );
      const eligibleRawIds = new Set(
        consumable
          .filter((row) => isProductDiscoveryRawRecord(row))
          .map((row) => row.id),
      );
      if (eligibleRawIds.size === 0) {
        return { batches: [] as CompanyCardDetailBatch[], lawfulBasis: undefined };
      }

      const links = await tx.identityLink.findMany({
        where: {
          workspaceId: args.workspaceId,
          canonicalType: 'company',
          rawRecordId: { in: [...eligibleRawIds] },
        },
        select: { rawRecordId: true, canonicalId: true },
      });
      const companyIdByRawId = new Map(
        links.map((link) => [link.rawRecordId, link.canonicalId] as const),
      );

      const rawIdsByCompany = new Map<string, string[]>();
      let hasAnyCiphertext = false;
      for (const row of staged) {
        const companyId = companyIdByRawId.get(row.rawRecordId);
        if (!companyId) continue;
        if (row.contactsCiphertext) hasAnyCiphertext = true;
        const list = rawIdsByCompany.get(companyId);
        if (list) list.push(row.rawRecordId);
        else rawIdsByCompany.set(companyId, [row.rawRecordId]);
      }

      let resolvedBasis: LawfulBasis | undefined;
      if (hasAnyCiphertext) {
        const providerModel = (tx as { dataProvider?: { findUnique?: unknown } })
          .dataProvider;
        const policy =
          typeof providerModel?.findUnique === 'function'
            ? await tx.dataProvider.findUnique({
                where: { key: 'decision_maker' },
                select: { config: true },
              })
            : null;
        const configured = resolveMaterializeLawfulBasis(
          process.env.CONTACT_DISCOVERY_RUN_LAWFUL_BASIS,
          policy?.config,
        );
        if (configured) {
          resolvedBasis = stampLawfulBasis(
            configured,
            `discovery-run:${args.runId}`,
            new Date().toISOString(),
          );
        }
      }

      const grouped: CompanyCardDetailBatch[] = [...rawIdsByCompany.entries()]
        .sort(([left], [right]) => left.localeCompare(right))
        .map(([companyId, ids]) => ({ companyId, rawRecordIds: ids }));

      return { batches: grouped, lawfulBasis: resolvedBasis };
    },
    DIRECTORY_CARD_DETAIL_LOAD_TX_OPTIONS,
  );

  for (let index = 0; index < batches.length; index += 1) {
    const batch = batches[index]!;
    try {
      const companyRes = await prisma.withWorkspace(
        args.workspaceId,
        (tx) =>
          materializeCompanyDirectoryCardDetails(tx, {
            workspaceId: args.workspaceId,
            runId: args.runId,
            companyId: batch.companyId,
            rawRecordIds: batch.rawRecordIds,
            ...(lawfulBasis ? { lawfulBasis } : {}),
          }),
        DIRECTORY_CARD_DETAIL_COMPANY_TX_OPTIONS,
      );
      result.processed += companyRes.processed;
      result.companiesProcessed += companyRes.companiesProcessed;
      result.addressesWritten += companyRes.addressesWritten;
      result.contactsCreated += companyRes.contactsCreated;
      result.contactsMerged += companyRes.contactsMerged;
      result.channelsWritten += companyRes.channelsWritten;
      result.skippedSuppressed += companyRes.skippedSuppressed;
    } catch (error) {
      const reason = safeFailureReason(error);
      result.failedCompanies += 1;
      result.failures.push({ companyId: batch.companyId, reason });
      console.warn(
        `[directory-card-detail-materialize] skipped company=${batch.companyId} run=${args.runId}: ${reason}`,
      );
    }
    args.onCompanySettled?.(index + 1, batches.length);
  }

  return result;
}

/**
 * Single-company transactional materialization of staged `directory_card_detail` rows.
 * Runs inside a dedicated `withWorkspace` transaction per company so failures stay isolated.
 */
export async function materializeCompanyDirectoryCardDetails(
  tx: Prisma.TransactionClient,
  args: {
    workspaceId: string;
    runId: string;
    companyId: string;
    rawRecordIds: string[];
    lawfulBasis?: LawfulBasis;
    policyLock?: SuppressionPolicyLockReceipt;
  },
): Promise<DirectoryCardDetailMaterializeResult> {
  const result = emptyMaterializeResult();
  if (args.rawRecordIds.length === 0) return result;

  if (args.policyLock) {
    assertWorkspaceSuppressionPolicyLock(args.policyLock, args.workspaceId);
  } else {
    await lockWorkspaceSuppressionPolicy(tx, args.workspaceId);
  }

  const details = await tx.directoryCardDetail.findMany({
    where: {
      workspaceId: args.workspaceId,
      runId: args.runId,
      rawRecordId: { in: args.rawRecordIds },
      materializedAt: null,
    },
    orderBy: [{ createdAt: 'asc' }, { rawRecordId: 'asc' }],
  });
  if (details.length === 0) return result;

  const rawIds = details.map((detail) => detail.rawRecordId);
  const rawRows = await tx.rawSourceRecord.findMany({
    where: {
      workspaceId: args.workspaceId,
      id: { in: rawIds },
      providerKey: 'directory',
      ingestStatus: 'ACCEPTED',
      ingestVersion: 'raw-source/v2',
    },
    select: {
      id: true,
      providerKey: true,
      sourceUrl: true,
      payload: true,
      ingestStatus: true,
      ingestVersion: true,
    },
  });
  const restricted = rawRows.length
    ? await tx.rawSourceGovernanceDisposition.findMany({
        where: {
          workspaceId: args.workspaceId,
          rawRecordId: { in: rawRows.map((row) => row.id) },
          effect: 'RESTRICT_PROCESSING',
        },
        select: { rawRecordId: true },
      })
    : [];
  const { consumable } = partitionGovernedRawRecords(
    rawRows,
    new Set(restricted.map((row) => row.rawRecordId)),
  );
  const rawById = new Map(
    consumable
      .filter((row) => isProductDiscoveryRawRecord(row))
      .map((row) => [row.id, row] as const),
  );
  if (rawById.size === 0) return result;

  const links = await tx.identityLink.findMany({
    where: {
      workspaceId: args.workspaceId,
      canonicalType: 'company',
      canonicalId: args.companyId,
      rawRecordId: { in: [...rawById.keys()] },
    },
    select: { rawRecordId: true },
  });
  const linkedRawIds = new Set(links.map((link) => link.rawRecordId));
  if (linkedRawIds.size === 0) return result;

  const company = await tx.canonicalCompany.findUnique({
    where: { id: args.companyId },
    select: {
      id: true,
      name: true,
      domain: true,
      country: true,
      region: true,
      dedupeKey: true,
      status: true,
      attributes: true,
    },
  });
  if (!company) return result;
  let companyCountry = company.country;
  let companyRegion = company.region;
  let companyAttributes: unknown = company.attributes;

  const suppressionRows = await tx.suppressionRecord.findMany({
    where: {
      workspaceId: args.workspaceId,
      type: {
        in: ['domain', 'company_name', 'email', 'phone', 'whatsapp', 'contact_key'],
      },
    },
    select: { type: true, value: true },
  });
  const companySuppressions = suppressionRows.filter(
    (row) => row.type === 'domain' || row.type === 'company_name',
  );
  if (
    company.status === 'SUPPRESSED' ||
    companyMatchesSuppression(companySuppressions, company)
  ) {
    if (company.status !== 'SUPPRESSED') {
      await tx.canonicalCompany.updateMany({
        where: { id: company.id, status: { not: 'SUPPRESSED' } },
        data: { status: 'SUPPRESSED', version: { increment: 1 } },
      });
    }
    for (const detail of details) {
      if (!linkedRawIds.has(detail.rawRecordId)) continue;
      result.skippedSuppressed += 1;
      await markDetailMaterialized(tx, args.workspaceId, detail.rawRecordId);
      result.processed += 1;
    }
    result.companiesProcessed = 1;
    return result;
  }

  const suppressedEmails = canonicalizeSuppressionValues(
    'email',
    suppressionRows.filter((row) => row.type === 'email').map((row) => row.value),
  );
  const suppressedDomains = canonicalizeSuppressionValues(
    'domain',
    suppressionRows.filter((row) => row.type === 'domain').map((row) => row.value),
  );
  const suppressedPhones = new Set<string>([
    ...canonicalizeSuppressionValues(
      'phone',
      suppressionRows.filter((row) => row.type === 'phone').map((row) => row.value),
    ),
    ...canonicalizeSuppressionValues(
      'whatsapp',
      suppressionRows.filter((row) => row.type === 'whatsapp').map((row) => row.value),
    ),
  ]);
  const suppressedContactKeys = new Set<string>(
    suppressionRows
      .filter((row) => row.type === 'contact_key')
      .map((row) => row.value.toLowerCase()),
  );

  // Load existing channels once per company so directory observations never overwrite
  // source_url belonging to another source_type (e.g. impressum / contact_page / homepage).
  const existingChannelRows = await tx.companyContactChannel.findMany({
    where: { workspaceId: args.workspaceId, companyId: company.id },
    select: { channel: true, value: true, sourceType: true, sourceUrl: true },
  });
  const existingChannelsByKey = new Map<
    string,
    { sourceType: string; sourceUrl: string | null }
  >(
    existingChannelRows.map((row) => [
      normalizedChannelMapKey(row.channel, row.value),
      { sourceType: row.sourceType, sourceUrl: row.sourceUrl },
    ]),
  );

  for (const detail of details) {
    const raw = rawById.get(detail.rawRecordId);
    if (!raw || !linkedRawIds.has(detail.rawRecordId)) continue;

    const payloadRecord =
      raw.payload && typeof raw.payload === 'object' && !Array.isArray(raw.payload)
        ? (raw.payload as { license?: unknown; country?: unknown })
        : {};
    const evidenceLicense = resolveEvidenceLicense(
      typeof payloadRecord.license === 'string' ? payloadRecord.license : undefined,
      'directory',
    );
    const evidenceSourceUrl =
      safeHttpsSourceUrl(raw.sourceUrl) ?? safeHttpsSourceUrl(detail.detailUrl);

    const address =
      detail.addressJson !== null ? readDirectoryAddress(detail.addressJson) : undefined;
    if (address) {
      const priorAttributes = sanitizeCanonicalCompanyAttributes(companyAttributes);
      const priorAddress = readDirectoryAddress(priorAttributes.directory_address);
      const shouldUpdateAddress =
        !priorAddress || isRicherDirectoryAddress(address, priorAddress);
      const nextAttributes = shouldUpdateAddress
        ? mergeCanonicalCompanyAttributes(priorAttributes, {
            directory_address: address,
          })
        : priorAttributes;
      const attributesChanged =
        shouldUpdateAddress &&
        !canonicalCompanyAttributesEqual(nextAttributes, priorAttributes);
      const backfillCountry: string | undefined =
        !companyCountry &&
        typeof address.country === 'string' &&
        /^[A-Z]{2}$/u.test(address.country)
          ? address.country
          : undefined;
      const sanitizedRegion =
        typeof address.region === 'string'
          ? sanitizeStoredCompanyFieldEvidence('region', address.region)
          : undefined;
      const backfillRegion: string | undefined =
        !companyRegion && typeof sanitizedRegion === 'string'
          ? sanitizedRegion
          : undefined;

      if (attributesChanged || backfillCountry || backfillRegion) {
        await tx.canonicalCompany.update({
          where: { id: company.id },
          data: {
            ...(backfillCountry ? { country: { set: backfillCountry } } : {}),
            ...(backfillRegion ? { region: { set: backfillRegion } } : {}),
            ...(attributesChanged
              ? { attributes: nextAttributes as Prisma.InputJsonValue }
              : {}),
            version: { increment: 1 },
          },
        });
        if (backfillCountry) companyCountry = backfillCountry;
        if (backfillRegion) companyRegion = backfillRegion;
        if (attributesChanged) {
          companyAttributes = nextAttributes;
          result.addressesWritten += 1;
        }
      }

      await createCompanyFieldEvidenceIfAbsent(tx, {
        workspaceId: args.workspaceId,
        companyId: company.id,
        rawRecordId: detail.rawRecordId,
        field: 'directory.address',
        value: address,
        license: evidenceLicense,
        sourceUrl: evidenceSourceUrl,
      });
      if (address.country) {
        await createCompanyFieldEvidenceIfAbsent(tx, {
          workspaceId: args.workspaceId,
          companyId: company.id,
          rawRecordId: detail.rawRecordId,
          field: 'country',
          value: address.country,
          license: evidenceLicense,
          sourceUrl: evidenceSourceUrl,
        });
      }
      if (typeof sanitizedRegion === 'string') {
        await createCompanyFieldEvidenceIfAbsent(tx, {
          workspaceId: args.workspaceId,
          companyId: company.id,
          rawRecordId: detail.rawRecordId,
          field: 'region',
          value: sanitizedRegion,
          license: evidenceLicense,
          sourceUrl: evidenceSourceUrl,
        });
      }
    }

    if (detail.contactsCiphertext) {
      const decrypted = decryptDirectoryCardContacts(
        detail.contactsCiphertext,
        args.workspaceId,
      );
      const countryHint =
        address?.country ??
        companyCountry ??
        (typeof payloadRecord.country === 'string' ? payloadRecord.country : undefined);

      const existingPeople =
        suppressedContactKeys.size > 0
          ? await loadCompanyPeople(tx, args.workspaceId, company.id)
          : [];
      const blockedIds =
        suppressedContactKeys.size > 0 && existingPeople.length > 0
          ? await blockedIdentityTargets(
              tx,
              args.workspaceId,
              existingPeople.map((person) => person.id),
              suppressedContactKeys,
            )
          : new Set<string>();

      const contactRecords: ProviderContactRecord[] = [];
      for (const contact of decrypted.contacts) {
        let canonicalEmail: string | undefined;
        if (contact.email) {
          const normalized = canonicalizeSuppressionValue('email', contact.email);
          const emailDomain = normalized
            ? canonicalizeSuppressionValue('domain', normalized.split('@')[1])
            : null;
          if (
            !normalized ||
            suppressedEmails.has(normalized) ||
            (emailDomain !== null && suppressedDomains.has(emailDomain))
          ) {
            result.skippedSuppressed += 1;
            continue;
          }
          canonicalEmail = normalized;
        }

        const cleanedPhone = contact.phone ? stripPhoneExtension(contact.phone) : undefined;
        const phoneCandidates = cleanedPhone
          ? candidateE164Phones(cleanedPhone, countryHint)
          : [];
        if (phoneCandidates.some((phone) => suppressedPhones.has(phone))) {
          result.skippedSuppressed += 1;
          continue;
        }

        if (suppressedContactKeys.size > 0) {
          const nameVariants = personNameKeyVariants(contact.fullName);
          const rawBindings: string[] = [
            ...nameVariants,
            ...nameVariants.map((variant) => `${company.dedupeKey}::${variant}`),
            ...nameVariants.map((variant) => `${company.id}::${variant}`),
          ];
          if (canonicalEmail) {
            rawBindings.push(
              companyChannelKey(company.id, { type: 'email', value: canonicalEmail }),
            );
          }
          for (const phone of phoneCandidates) {
            rawBindings.push(
              companyChannelKey(company.id, { type: 'phone', value: phone }),
            );
          }
          let matchedBlockedPerson = false;
          for (const existingPerson of existingPeople) {
            if (similarNames(contact.fullName, existingPerson.fullName)) {
              rawBindings.push(contactRowKey(existingPerson.id));
              if (blockedIds.has(existingPerson.id)) {
                matchedBlockedPerson = true;
                break;
              }
            }
          }
          if (
            matchedBlockedPerson ||
            frozenBinding(suppressedContactKeys, args.workspaceId, rawBindings)
          ) {
            result.skippedSuppressed += 1;
            continue;
          }
        }

        const roleClassification = contact.title?.trim()
          ? classifyContactBuyingRole(contact.title)
          : undefined;
        const personTag = createHash('sha256')
          .update(
            JSON.stringify([
              contact.fullName,
              canonicalEmail ?? '',
              cleanedPhone ?? '',
              contact.title ?? '',
            ]),
          )
          .digest('hex')
          .slice(0, 16);
        const observationRef = `directory:${detail.cardKey}:${personTag}`;
        contactRecords.push({
          observationRef,
          externalId: observationRef,
          fullName: contact.fullName,
          ...(contact.title ? { title: contact.title } : {}),
          ...(roleClassification?.department
            ? { department: roleClassification.department }
            : {}),
          ...(roleClassification?.seniority
            ? { seniority: roleClassification.seniority }
            : {}),
          ...(roleClassification?.buyingRole
            ? { buyingRole: roleClassification.buyingRole }
            : {}),
          ...(roleClassification
            ? { isTargetRole: roleClassification.isTargetRole }
            : {}),
          ...(canonicalEmail ? { email: canonicalEmail } : {}),
          ...(cleanedPhone ? { phone: cleanedPhone } : {}),
          ...(evidenceSourceUrl ? { sourcePage: evidenceSourceUrl } : {}),
          ...(canonicalEmail && evidenceSourceUrl
            ? { emailSourcePage: evidenceSourceUrl }
            : {}),
          personalData: true,
          license: evidenceLicense,
          ...(contact.identityReview === 'PENDING'
            ? { identityReview: 'PENDING' as const }
            : {}),
        });
      }

      let companySuppressedDuringPersist = false;
      if (contactRecords.length > 0) {
        const persisted = await persistDiscoveredContacts(tx, {
          workspaceId: args.workspaceId,
          company: { id: company.id, dedupeKey: company.dedupeKey },
          adapterKey: 'directory',
          contacts: contactRecords,
          suppressedEmails,
          ...(args.lawfulBasis ? { lawfulBasis: args.lawfulBasis } : {}),
        });
        result.contactsCreated += persisted.created;
        result.contactsMerged += persisted.merged;
        result.skippedSuppressed += persisted.skippedSuppressed;
        companySuppressedDuringPersist = persisted.suppressed === true;
      }

      if (!companySuppressedDuringPersist && decrypted.channels.length > 0) {
        const channelInputs: CompanyChannelInput[] = [];
        const seenChannels = new Set<string>();
        for (const channel of decrypted.channels) {
          if (channel.channel === 'email') {
            const email = canonicalizeSuppressionValue('email', channel.value);
            if (!email || email.length > 512 || !CHANNEL_EMAIL_SHAPE.test(email)) {
              continue;
            }
            const emailDomain = canonicalizeSuppressionValue(
              'domain',
              email.split('@')[1],
            );
            if (
              suppressedEmails.has(email) ||
              (emailDomain !== null && suppressedDomains.has(emailDomain)) ||
              frozenBinding(suppressedContactKeys, args.workspaceId, [
                companyChannelKey(company.id, { type: 'email', value: email }),
              ])
            ) {
              result.skippedSuppressed += 1;
              continue;
            }
            const key = normalizedChannelMapKey('email', email);
            if (seenChannels.has(key)) continue;
            seenChannels.add(key);
            const classified = classifyContactEmail(email).emailType;
            // Owner ruling (2026-12-06): only clear first.last@ derives a named contact;
            // all remaining card emails are stored as company channels, where DB CHECK
            // forbids email_type = 'personal'.
            const emailType: Exclude<ContactEmailType, 'personal'> =
              classified === 'personal'
                ? isBusinessRoleMailbox(email)
                  ? 'role'
                  : 'other'
                : classified;
            const existing = existingChannelsByKey.get(key);
            const preserveExistingSourceUrl =
              existing !== undefined &&
              (existing.sourceType !== 'directory' || existing.sourceUrl !== null);
            const channelSourceUrl = preserveExistingSourceUrl
              ? undefined
              : evidenceSourceUrl;
            channelInputs.push({
              channel: 'email',
              value: email,
              emailType,
              sourceType: 'directory',
              ...(channelSourceUrl ? { sourceUrl: channelSourceUrl } : {}),
              ...(args.lawfulBasis ? { legalBasis: args.lawfulBasis.basis } : {}),
              verificationMethod: 'provider_reported',
            });
            if (!existing) {
              existingChannelsByKey.set(key, {
                sourceType: 'directory',
                sourceUrl: channelSourceUrl ?? null,
              });
            }
          } else if (channel.channel === 'phone') {
            const cleanedPhone = cleanDirectoryChannelPhone(channel.value);
            if (!cleanedPhone) continue;
            const phoneCandidates = candidateE164Phones(cleanedPhone, countryHint);
            if (
              phoneCandidates.some((phone) => suppressedPhones.has(phone)) ||
              frozenBinding(
                suppressedContactKeys,
                args.workspaceId,
                phoneCandidates.map((phone) =>
                  companyChannelKey(company.id, { type: 'phone', value: phone }),
                ),
              )
            ) {
              result.skippedSuppressed += 1;
              continue;
            }
            const key = normalizedChannelMapKey('phone', cleanedPhone);
            if (seenChannels.has(key)) continue;
            seenChannels.add(key);
            const existing = existingChannelsByKey.get(key);
            const preserveExistingSourceUrl =
              existing !== undefined &&
              (existing.sourceType !== 'directory' || existing.sourceUrl !== null);
            const channelSourceUrl = preserveExistingSourceUrl
              ? undefined
              : evidenceSourceUrl;
            channelInputs.push({
              channel: 'phone',
              value: cleanedPhone,
              sourceType: 'directory',
              ...(channelSourceUrl ? { sourceUrl: channelSourceUrl } : {}),
              verificationMethod: 'provider_reported',
            });
            if (!existing) {
              existingChannelsByKey.set(key, {
                sourceType: 'directory',
                sourceUrl: channelSourceUrl ?? null,
              });
            }
          }
        }
        if (channelInputs.length > 0) {
          const channelRes = await upsertCompanyContactChannels(tx, {
            workspaceId: args.workspaceId,
            companyId: company.id,
            channels: channelInputs,
          });
          result.channelsWritten += channelRes.written;
        }
      }
    }

    await markDetailMaterialized(tx, args.workspaceId, detail.rawRecordId);
    result.processed += 1;
  }

  result.companiesProcessed = 1;
  return result;
}
