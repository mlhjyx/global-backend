import { Prisma } from '@prisma/client';
import { exaProfilePhotoPath, personNamesCompatible } from '../adapters/exa-people-avatar';
import {
  exaContents,
  liveExaContentsAvatar,
  type ExaContentsItem,
  type SearchProviderDeps,
} from '../adapters/search-providers';
import { decryptPii, encryptPii } from '../compliance/pii-crypto';
import { isContactAffiliationStatus, type ContactAffiliationStatus } from '../discovery/contact-provenance';
import { annotateContactsWithSuppression } from '../discovery/company-channels';
import { isSyntheticDiscoveryProvenance } from '../discovery/evidence-license';
import { normalizedLinkedinForIdentity } from '../discovery/person-binding';
import { normalizePersonName } from '../discovery/person-name';
import { isPlaceholderContact } from '../discovery/providers/contact-quality-filter';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import type { PrismaService } from '../prisma/prisma.service';
import type { AvatarFetchContext } from './fetch';
import { avatarEnabled, photoGrant, type Tx } from './policy';
import { channelAllowed, profileOwners, rememberCandidateId } from './store';
import { processNext } from './worker';

export { personNamesCompatible };

export interface LinkedinBackfillOptions {
  workspaceId: string;
  companyId?: string;
  contactId?: string;
  /** Max eligible LinkedIn contacts to query in this invocation (1..2000, default 20). */
  maxContacts?: number;
  /** Exa /contents URL batch size (1..25, default 20). */
  batchSize?: number;
  maxCostUsd?: number;
  /** Encrypted checkpoint for this exact selection. */
  after?: string;
  /** Dry-run by default: neither calls Exa nor writes candidates. */
  apply?: boolean;
  /** Also download thumbnails and auto-approve queued candidates after queueing. */
  process?: boolean;
  signal?: AbortSignal;
  broker?: AvatarFetchContext['broker'];
  exaDeps?: Pick<SearchProviderDeps, 'apiKey' | 'fetchImpl' | 'sleep'>;
  fetchImage?: (url: string) => Promise<Buffer>;
}

type DB = Pick<PrismaService, 'withWorkspace'>;

const UUID_RE = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/iu;
const PAGE_SIZE = 200;
const CURSOR_PURPOSE = 'contact-avatar.cursor';

function scope({ workspaceId, companyId, contactId }: LinkedinBackfillOptions) {
  return {
    workspaceId,
    companyId: companyId ?? null,
    contactId: contactId ?? null,
  };
}

function checkpoint(options: LinkedinBackfillOptions, lastId: string | null) {
  return encryptPii(JSON.stringify({ ...scope(options), lastId }), {
    workspaceId: options.workspaceId,
    purpose: CURSOR_PURPOSE,
    deterministic: false,
  });
}

function resume(options: LinkedinBackfillOptions): string | null {
  if (options.after === undefined) return null;
  try {
    if (!options.after.startsWith('enc:v2:') || options.after.length > 2048) throw Error();
    const decoded = JSON.parse(
      decryptPii(options.after, {
        workspaceId: options.workspaceId,
        purpose: CURSOR_PURPOSE,
        allowLegacyPlaintext: false,
      }),
    );
    const expected = scope(options);
    if (
      decoded.workspaceId !== expected.workspaceId ||
      decoded.companyId !== expected.companyId ||
      decoded.contactId !== expected.contactId ||
      (decoded.lastId !== null && (typeof decoded.lastId !== 'string' || !UUID_RE.test(decoded.lastId)))
    )
      throw Error();
    return decoded.lastId;
  } catch (cause) {
    throw Error('AVATAR_LINKEDIN_BACKFILL_INVALID_CURSOR', { cause });
  }
}

export function checkLinkedinBackfillOptions(options: LinkedinBackfillOptions) {
  const { workspaceId, companyId, contactId, maxContacts = 20, batchSize = 20, maxCostUsd = 2.5 } = options;
  if (
    !UUID_RE.test(workspaceId) ||
    (companyId !== undefined && !UUID_RE.test(companyId)) ||
    (contactId !== undefined && !UUID_RE.test(contactId)) ||
    !Number.isFinite(maxCostUsd) ||
    maxCostUsd <= 0 ||
    maxCostUsd > 10 ||
    !Number.isInteger(maxContacts) ||
    maxContacts < 1 ||
    maxContacts > 2000 ||
    !Number.isInteger(batchSize) ||
    batchSize < 1 ||
    batchSize > 25
  ) {
    throw Error('AVATAR_LINKEDIN_BACKFILL_INVALID_OPTIONS');
  }
  return { maxContacts, batchSize, maxCostUsd, after: resume(options) };
}

interface EligibleContact {
  contactId: string;
  companyId: string;
  fullName: string;
  title?: string;
  companyName: string;
  companyDomain?: string;
  affiliationStatus?: ContactAffiliationStatus;
  queryUrl: string;
}

const contactInclude = {
  company: { select: { id: true, name: true, domain: true, country: true, status: true } },
  contactPoints: { take: 201 },
} as const;
type Contact = Prisma.CanonicalContactGetPayload<{ include: typeof contactInclude }>;

// Count all namesakes, including people without LinkedIn, only in the selected companies.
async function namesakes(tx: Tx, workspaceId: string, companyIds: string[], signal?: AbortSignal) {
  const names = new Map<string, number>();
  let last: string | undefined;
  for (;;) {
    signal?.throwIfAborted();
    const people = await tx.canonicalContact.findMany({
      where: { workspaceId, companyId: { in: companyIds }, ...(last ? { id: { gt: last } } : {}) },
      select: { id: true, companyId: true, fullName: true },
      orderBy: { id: 'asc' },
      take: PAGE_SIZE,
    });
    for (const member of people) {
      const key = member.companyId + ':' + normalizePersonName(member.fullName);
      names.set(key, (names.get(key) ?? 0) + 1);
    }
    if (people.length < PAGE_SIZE) return names;
    last = people.at(-1)!.id;
  }
}

function exaPermitted(workspaceId: string) {
  return (
    avatarEnabled(workspaceId) &&
    process.env.CONTACT_AVATAR_EXA_ENABLED === 'true' &&
    Boolean(photoGrant(workspaceId, 'exa', 'https://media.licdn.com'))
  );
}

function initialResult(options: LinkedinBackfillOptions, maxCostUsd: number) {
  return {
    dryRun: options.apply !== true,
    enabled: exaPermitted(options.workspaceId),
    scannedContacts: 0,
    eligible: 0,
    skipped: 0,
    exaCalls: 0,
    exaCostUsd: 0,
    exaPhysicalAttempts: 0,
    unknownCostCalls: 0,
    maxCostUsd,
    pauseReason: null as 'aborted' | 'grant' | 'budget' | 'budget_exceeded' | 'failure' | null,
    withPhoto: 0,
    noPhoto: 0,
    nameMismatch: 0,
    employerMismatch: 0,
    duplicatePhoto: 0,
    queued: 0,
    processed: { approved: 0, review: 0, failed: 0, skipped: 0 },
    nextCursor: null as string | null,
    paused: false,
  };
}
type BackfillResult = ReturnType<typeof initialResult>;
type Observation = { target: EligibleContact; item?: ExaContentsItem; observedAt: Date };

// Rebuild the same eligibility decision for scanning, each physical wire
// attempt and the final locked enqueue. Never reuse an earlier ownership map.
async function eligibleContacts(
  tx: Tx,
  { workspaceId, signal }: LinkedinBackfillOptions,
  batchRows: Contact[],
) {
  const allowed = new Map<string, EligibleContact>();
  if (!batchRows.length) return allowed;
  const now = new Date();
  const contactIds = batchRows.map((c) => c.id);
  const companyIds = [...new Set(batchRows.map((c) => c.companyId))];

  const [activeAvatars, holds, evidences] = await Promise.all([
    tx.contactAvatar.findMany({
      take: 5001,
      where: {
        workspaceId,
        contactId: { in: contactIds },
        status: { not: 'REJECTED' },
        expiresAt: { gt: now },
      },
      select: { contactId: true },
    }),
    tx.sanctionsScreeningResult.findMany({
      take: companyIds.length + 1,
      where: {
        workspaceId,
        canonicalCompanyId: { in: companyIds },
        status: 'potential_match',
        reviewState: { not: 'cleared_false_positive' },
      },
      select: { canonicalCompanyId: true },
    }),
    tx.fieldEvidence.findMany({
      take: 5001,
      where: {
        workspaceId,
        entityId: { in: [...contactIds, ...companyIds] },
      },
      orderBy: [{ fetchedAt: 'desc' }, { id: 'desc' }],
      select: {
        entityId: true,
        field: true,
        value: true,
        providerKey: true,
        license: true,
        dataClass: true,
        rawRecordId: true,
      },
    }),
  ]);

  if (activeAvatars.length > 5000) throw Error('AVATAR_ACTIVE_LIMIT');
  if (evidences.length > 5000) throw Error('AVATAR_EVIDENCE_LIMIT');
  const names = await namesakes(tx, workspaceId, companyIds, signal);
  const owners = await profileOwners(tx, workspaceId, signal);
  const activeSet = new Set(activeAvatars.map((a) => a.contactId));
  const heldCompanies = new Set(holds.map((h) => h.canonicalCompanyId));
  const syntheticBlocked = new Set(evidences.filter(isSyntheticDiscoveryProvenance).map((e) => e.entityId));
  const reviewByContact = new Map<string, { status?: string; reason?: string }>();
  for (const ev of evidences) {
    if (ev.field === 'identity.review' && !reviewByContact.has(ev.entityId)) {
      reviewByContact.set(ev.entityId, ev.value as { status?: string; reason?: string });
    }
  }

  // Check suppression per company group.
  const suppressedContacts = new Set<string>();
  const byCompany = new Map<string, typeof batchRows>();
  for (const c of batchRows) {
    const list = byCompany.get(c.companyId) ?? [];
    list.push(c);
    byCompany.set(c.companyId, list);
  }
  for (const group of byCompany.values()) {
    const annotated = await annotateContactsWithSuppression(tx, group, undefined, group[0]?.company);
    for (let i = 0; i < group.length; i++) {
      if (
        annotated[i]!.suppression.suppressed ||
        annotated[i]!.contactPoints.some((p) => p.suppression.suppressed)
      ) {
        suppressedContacts.add(group[i]!.id);
      }
    }
  }

  for (const c of batchRows) {
    const review = reviewByContact.get(c.id);
    if (
      c.contactPoints.length > 200 ||
      activeSet.has(c.id) ||
      heldCompanies.has(c.companyId) ||
      syntheticBlocked.has(c.companyId) ||
      syntheticBlocked.has(c.id) ||
      c.company.status === 'SUPPRESSED' ||
      !c.fullName.trim() ||
      isPlaceholderContact(c) ||
      ['PENDING_VERIFY', 'FORMER_SUSPECTED'].includes(c.affiliationStatus ?? '') ||
      (review?.status === 'PENDING' && review.reason !== 'UNBOUND') ||
      suppressedContacts.has(c.id)
    ) {
      continue;
    }

    const normName = normalizePersonName(c.fullName);
    if (!normName || names.get(`${c.companyId}:${normName}`) !== 1) {
      continue;
    }

    const queryUrl = normalizedLinkedinForIdentity(
      c.contactPoints.find((p) => p.type === 'linkedin')?.value ?? '',
    );
    if (
      !queryUrl ||
      !/^https:\/\/www\.linkedin\.com\/in\/[\p{L}\p{N}\p{M}_-]+$/u.test(queryUrl) ||
      owners.get(queryUrl) !== c.id ||
      !(await channelAllowed(
        tx,
        workspaceId,
        c.id,
        { source: 'exa', pageUrl: queryUrl },
        null,
        async () => owners,
        c.contactPoints,
      ))
    ) {
      continue;
    }

    allowed.set(c.id, {
      contactId: c.id,
      companyId: c.companyId,
      fullName: c.fullName,
      title: c.title ?? undefined,
      companyName: c.company.name,
      companyDomain: c.company.domain ?? undefined,
      affiliationStatus: isContactAffiliationStatus(c.affiliationStatus) ? c.affiliationStatus : undefined,
      queryUrl,
    });
  }
  return allowed;
}

async function stillEligible(tx: Tx, options: LinkedinBackfillOptions, targets: EligibleContact[]) {
  const rows = await tx.canonicalContact.findMany({
    where: { workspaceId: options.workspaceId, id: { in: targets.map((target) => target.contactId) } },
    include: contactInclude,
    take: targets.length,
  });
  const allowed = await eligibleContacts(tx, options, rows);
  return targets.every((target) => {
    const live = allowed.get(target.contactId);
    return (
      live &&
      live.companyId === target.companyId &&
      live.queryUrl === target.queryUrl &&
      live.fullName === target.fullName &&
      live.companyName === target.companyName &&
      live.companyDomain === target.companyDomain
    );
  });
}

async function scanContacts(
  db: DB,
  options: LinkedinBackfillOptions,
  result: BackfillResult,
  maxContacts: number,
  after: string | null,
) {
  const { workspaceId, companyId, contactId, signal } = options;
  const scanLimit = Math.min(maxContacts * 3, 5000);
  const eligible: EligibleContact[] = [];
  let cursor = after;
  let hasMore = false;

  do {
    signal?.throwIfAborted();
    const limit = Math.min(PAGE_SIZE - 1, scanLimit - result.scannedContacts);
    await db.withWorkspace(workspaceId, async (tx) => {
      const rows = await tx.canonicalContact.findMany({
        where: {
          workspaceId,
          ...(companyId ? { companyId } : {}),
          ...(contactId || cursor
            ? {
                id: {
                  ...(contactId ? { equals: contactId } : {}),
                  ...(cursor ? { gt: cursor } : {}),
                },
              }
            : {}),
          contactPoints: { some: { type: 'linkedin' } },
        },
        include: contactInclude,
        orderBy: { id: 'asc' },
        take: limit + 1,
      });

      hasMore = rows.length > limit;
      const batchRows = rows.slice(0, limit);
      if (!batchRows.length) return;

      const allowed = await eligibleContacts(tx, options, batchRows);
      for (const c of batchRows) {
        if (eligible.length >= maxContacts) {
          hasMore = true;
          break;
        }
        cursor = c.id;
        result.scannedContacts++;

        const entry = allowed.get(c.id);
        if (!entry) {
          result.skipped++;
          continue;
        }
        result.eligible++;
        eligible.push(entry);
      }
    });
  } while (hasMore && eligible.length < maxContacts && result.scannedContacts < scanLimit);

  return { eligible, cursor, hasMore };
}

async function fetchObservations(
  db: DB,
  options: LinkedinBackfillOptions,
  result: BackfillResult,
  batchSize: number,
  eligible: EligibleContact[],
) {
  const { workspaceId, signal } = options;
  // Reserve the published /contents highlights rate before each physical
  // attempt. Keep the reservation for retries and missing cost receipts.
  const ceiling = Math.floor(result.maxCostUsd * 1_000_000);
  const microsPerPage = 1000;
  let reserved = 0;
  let rawCostUsd = new Prisma.Decimal(0);
  const photoCounts = new Map<string, number>();
  const observations: Observation[] = [];
  for (let i = 0; i < eligible.length;) {
    const capacity = Math.floor((ceiling - reserved) / microsPerPage);
    if (capacity < 1) {
      result.pauseReason = 'budget';
      break;
    }
    const chunk = eligible.slice(i, i + Math.min(batchSize, capacity));
    const estimate = chunk.length * microsPerPage;
    let response;
    try {
      signal?.throwIfAborted();
      let attempted = false;
      response = await exaContents(
        { workspaceId, photoCounts, urls: chunk.map((c) => c.queryUrl) },
        {
          ...options.exaDeps,
          signal,
          beforeRequest: async () => {
            signal?.throwIfAborted();
            if (!exaPermitted(workspaceId)) {
              result.pauseReason = 'grant';
              throw Error('AVATAR_EXA_DISABLED');
            }
            if (reserved + estimate > ceiling) {
              result.pauseReason = 'budget';
              throw Error('AVATAR_EXA_BUDGET');
            }
            // A long scan or retry may outlive a contact's evidence.
            const permitted = await db.withWorkspace(workspaceId, (tx) => stillEligible(tx, options, chunk));
            signal?.throwIfAborted();
            if (!permitted || !exaPermitted(workspaceId)) {
              result.pauseReason = 'grant';
              throw Error('AVATAR_EXA_DISABLED');
            }
            if (!attempted) result.exaCalls++;
            attempted = true;
            reserved += estimate;
            result.exaPhysicalAttempts++;
            result.unknownCostCalls++;
          },
        },
      );
    } catch {
      result.pauseReason ??= signal?.aborted ? 'aborted' : 'failure';
      break;
    }
    if (response.billed && response.costUsd !== null) {
      result.unknownCostCalls--;
      reserved += Math.ceil(response.costUsd * 1_000_000) - estimate;
      rawCostUsd = rawCostUsd.plus(response.costUsd);
      result.exaCostUsd = Number(rawCostUsd.toFixed(6));
    }
    const byProfile = new Map<string, ExaContentsItem | undefined>();
    for (const item of response.results) {
      const profile = normalizedLinkedinForIdentity(item.url);
      if (!profile) continue;
      byProfile.set(profile, byProfile.has(profile) ? undefined : item);
    }
    const observedAt = new Date();
    for (const target of chunk)
      observations.push({
        target,
        item: byProfile.get(target.queryUrl),
        observedAt,
      });
    i += chunk.length;
    if (rawCostUsd.gt(result.maxCostUsd)) {
      result.pauseReason = 'budget_exceeded';
      break;
    }
  }

  return { observations, photoCounts };
}

async function saveObservation(
  db: DB,
  options: LinkedinBackfillOptions,
  result: BackfillResult,
  { target, item, observedAt }: Observation,
  photoCounts: Map<string, number>,
) {
  const { workspaceId, signal } = options;
  const path = item?.image && exaProfilePhotoPath(item.image);
  if (!item || !path) {
    result.noPhoto++;
    return;
  }
  if (photoCounts.get(path) !== 1) {
    result.duplicatePhoto++;
    return;
  }
  if (!personNamesCompatible(target.fullName, item.entityName ?? item.headlineSegments[0])) {
    result.nameMismatch++;
    return;
  }
  const candidate = liveExaContentsAvatar(item, workspaceId, target.queryUrl, target.fullName, {
    name: target.companyName,
    domain: target.companyDomain,
  });
  if (!candidate) {
    result.employerMismatch++;
    return;
  }
  result.withPhoto++;
  const id = await db.withWorkspace(workspaceId, async (tx) => {
    await lockWorkspaceSuppressionPolicy(tx, workspaceId);
    signal?.throwIfAborted();
    if (!exaPermitted(workspaceId) || !(await stillEligible(tx, options, [target]))) return null;
    signal?.throwIfAborted();
    return rememberCandidateId(
      tx,
      workspaceId,
      target.companyId,
      target.contactId,
      {
        fullName: target.fullName,
        title: target.title,
        affiliationStatus: target.affiliationStatus,
        avatarCandidate: candidate,
      },
      observedAt,
    );
  });
  if (!id) {
    result.skipped++;
    return;
  }
  result.queued++;
  if (options.process) {
    signal?.throwIfAborted();
    const status = await processNext(
      db as PrismaService,
      workspaceId,
      options.fetchImage,
      options.broker,
      signal,
      id,
    );
    if (status === 'APPROVED') result.processed.approved++;
    else if (status === 'REVIEW') result.processed.review++;
    else if (status === 'FAILED') result.processed.failed++;
    else result.processed.skipped++;
  }
}

export async function runLinkedinAvatarBackfill(db: DB, options: LinkedinBackfillOptions) {
  const { maxContacts, batchSize, maxCostUsd, after } = checkLinkedinBackfillOptions(options);
  const { workspaceId, signal } = options;
  const result = initialResult(options, maxCostUsd);
  if (!result.enabled) return result;
  if (options.apply && options.process && !options.fetchImage && !options.broker) {
    throw Error('AVATAR_BROKER_REQUIRED');
  }

  let completed = after;
  let hasMore = false;
  try {
    const scan = await scanContacts(db, options, result, maxContacts, after);
    const { eligible, cursor } = scan;
    hasMore = scan.hasMore;
    signal?.throwIfAborted();
    if (result.dryRun || !eligible.length) {
      result.nextCursor = hasMore ? checkpoint(options, cursor) : null;
      return result;
    }

    const { observations, photoCounts } = await fetchObservations(db, options, result, batchSize, eligible);
    // Wait until all returned batches have contributed to the collision index.
    // A later rendition can disqualify the first observation too.
    for (const observation of observations) {
      signal?.throwIfAborted();
      if (!exaPermitted(workspaceId)) {
        if (result.pauseReason !== 'budget_exceeded') result.pauseReason = 'grant';
        break;
      }
      await saveObservation(db, options, result, observation, photoCounts);
      completed = observation.target.contactId;
    }
    if (!result.pauseReason) completed = cursor;
  } catch {
    if (result.pauseReason !== 'budget_exceeded') {
      result.pauseReason = signal?.aborted ? 'aborted' : 'failure';
    }
  }
  result.paused = result.pauseReason !== null;
  result.nextCursor = result.paused || hasMore ? checkpoint(options, completed) : null;
  return result;
}
