import { heldContactIds } from '../compliance/binding-review-holds';
import { loadKnownCompanyEmailSamples } from '../enrichment/waterfall/step0-pattern-inference';
import { prioritizeVerificationEmails } from './streaming-email-priority';
import type { PrismaClient } from '@prisma/client';
import { cleanEmail } from '../acquisition/clean';
import {
  decryptPii,
  isEncryptedPii,
  PII_PURPOSE,
} from '../compliance/pii-crypto';
import {
  evaluateEmailGate,
  isValidLawfulBasis,
  resolveEmailVerificationPolicy,
} from '../discovery/compliance/email-verification-gate';
import {
  buildVerificationRequestHash,
  recordContactPointVerificationEvent,
} from '../discovery/contact-point-verification-event';
import {
  emailDomainOfAddress,
  legacyCatchAllFromClass,
  transitionVerificationState,
  verifiedAtStateColumns,
  type EmailVerificationState,
  type VerificationEventVerdict,
} from '../discovery/contact-point-verification-state';
import { setEmailPointState } from '../discovery/contact-point-writer';
import { frozenBinding, contactRowKey } from '../discovery/contact-freeze';
import { loadEmailDerivedNamePendingContactIds } from '../discovery/contact-name-review';
import type { LawfulBasis, LawfulBasisKind } from '../discovery/provider-contract';
import { lockWorkspaceSuppressionPolicy } from '../discovery/suppression-policy-lock';
import {
  canonicalizeSuppressionValue,
  companyMatchesSuppression,
} from '../discovery/suppression-value';
import { checkProviderGates } from '../enrichment/provider-gates';
import type { EmailVerificationProvider } from '../enrichment/verification/email-verification-provider';
import {
  gateConfiguredCatchAllResolver,
  resolveConfiguredVerificationProviders,
  withSmtpProbeFallback,
} from '../enrichment/verification/provider-pool';
import { scoreEmailPoint } from '../enrichment/verification/verification-policy';
import {
  eventVerdictFromProviderResult,
  runVerificationWaterfall,
} from '../enrichment/verification/verification-waterfall';
import {
  applyCircuitOutcome,
  circuitAllowsCall,
  PrismaCircuitBreakerStore,
  type CircuitBreakerStore,
} from '../enrichment/waterfall/circuit-breaker';
import type { PrismaService } from '../prisma/prisma.service';
import type { ExecutionBroker } from '../tools/tool-contract';

export const OFFICIAL_SCRAPED_EMAIL_SOURCES = [
  'impressum',
  'contact_page',
  'homepage',
] as const;

const OFFICIAL_SCRAPED_SOURCE_SET = new Set<string>(OFFICIAL_SCRAPED_EMAIL_SOURCES);
const DEFAULT_MAX_EMAILS_PER_COMPANY = 6;

export interface ScrapedEmailVerificationSummary {
  readonly selected: number;
  readonly verified: number;
  readonly duplicates: number;
  readonly skippedSuppressed: number;
  readonly skippedCompliance: number;
  readonly providerCalls: number;
  readonly costMicrousd: number;
  readonly byState: Record<EmailVerificationState, number>;
}

interface SuppressionRow {
  readonly type: string;
  readonly value: string;
}

function buildSuppressionSets(rows: readonly SuppressionRow[]) {
  const canonicalizeAll = (type: string) =>
    new Set(
      rows
        .filter((row) => row.type === type)
        .map((row) => canonicalizeSuppressionValue(type, row.value))
        .filter((value): value is string => value !== null),
    );
  return {
    emails: canonicalizeAll('email'),
    domains: canonicalizeAll('domain'),
    contactKeys: new Set(
      rows.filter((row) => row.type === 'contact_key').map((row) => row.value.toLowerCase()),
    ),
  };
}

function isPointSuppressed(params: {
  readonly workspaceId: string;
  readonly canonicalEmail: string | null;
  readonly domain: string | null;
  readonly contactId: string;
  readonly company: {
    readonly name: string;
    readonly domain: string | null;
    readonly status: string;
    readonly dedupeKey: string;
  };
  readonly rows: readonly SuppressionRow[];
}): boolean {
  const sets = buildSuppressionSets(params.rows);
  const companySuppressed =
    params.company.status === 'SUPPRESSED' || companyMatchesSuppression(params.rows, params.company);
  const personSuppressed = frozenBinding(sets.contactKeys, params.workspaceId, [contactRowKey(params.contactId)]);
  return (
    !params.canonicalEmail ||
    companySuppressed ||
    personSuppressed ||
    sets.emails.has(params.canonicalEmail) ||
    (Boolean(params.domain) && sets.domains.has(params.domain!))
  );
}

function verdictFromResolvedState(state: EmailVerificationState): VerificationEventVerdict {
  if (state === 'VALID') return 'valid';
  if (state === 'INVALID') return 'invalid';
  if (state === 'CATCH_ALL_RISKY') return 'catch_all';
  return 'unknown';
}

function appendOfficialWebsitePriorVote(
  priorVotes: Array<{
    providerKey: string;
    state: EmailVerificationState;
    catchAllClass: never;
    acceptAll: boolean | null;
  }>,
  sourceType: string | null | undefined,
  emailDomain: string | null,
  companyDomain: string | null | undefined,
): void {
  if (!sourceType || !OFFICIAL_SCRAPED_SOURCE_SET.has(sourceType) || !emailDomain || !companyDomain) {
    return;
  }
  const normalizedCompanyDomain = canonicalizeSuppressionValue('domain', companyDomain);
  if (!normalizedCompanyDomain || emailDomain !== normalizedCompanyDomain) return;
  if (priorVotes.some((vote) => vote.providerKey === 'official_website_published')) return;
  priorVotes.push({
    providerKey: 'official_website_published',
    state: 'VALID',
    catchAllClass: 'unknown' as never,
    acceptAll: null,
  });
}

async function resolveUsableVerificationProviders(deps: {
  readonly prisma: PrismaService;
  readonly broker?: ExecutionBroker;
  readonly providers?: EmailVerificationProvider[];
  readonly catchAllResolver?: EmailVerificationProvider | null;
  readonly circuits: CircuitBreakerStore;
  readonly now: () => Date;
}): Promise<{
  readonly providers: EmailVerificationProvider[];
  readonly catchAllResolver: EmailVerificationProvider | null;
}> {
  const configured = (deps.providers ?? resolveConfiguredVerificationProviders()).filter((p) =>
    p.isConfigured(),
  );
  const gated: EmailVerificationProvider[] = [];
  for (const candidate of configured) {
    const gate = await checkProviderGates(deps.prisma as unknown as PrismaClient, candidate);
    if (gate.ok) gated.push(candidate);
  }
  const withFallback = await withSmtpProbeFallback(gated, {
    prisma: deps.prisma as unknown as PrismaClient,
    ...(deps.broker ? { broker: deps.broker } : {}),
  });

  const currentNow = deps.now();
  const activeProviders: EmailVerificationProvider[] = [];
  for (const provider of withFallback.providers) {
    const state = await deps.circuits.load(provider.key);
    if (circuitAllowsCall(state, currentNow)) {
      activeProviders.push(provider);
    }
  }

  let catchAllResolver =
    deps.catchAllResolver !== undefined
      ? deps.catchAllResolver
      : await gateConfiguredCatchAllResolver(deps.prisma as unknown as PrismaClient);
  if (catchAllResolver) {
    const resolverState = await deps.circuits.load(catchAllResolver.key);
    if (!circuitAllowsCall(resolverState, currentNow)) {
      catchAllResolver = null;
    }
  }

  return { providers: activeProviders, catchAllResolver };
}

/**
 * Immediate lightweight verification of directly scraped official-website emails during L2
 * (Wave 3 Issue #5).
 *
 * When L2 discovers real personal or role emails directly on a company's official website
 * (`impressum`, `contact_page`, `homepage`) — even for `match` companies beyond the 25-company
 * paid finder slot cap — this helper verifies `UNKNOWN` points immediately using configured &
 * gated verifiers (e.g. MillionVerifier) paired with the `official_website_published` prior
 * vote, respecting provider kill-switches, circuit breakers, tenant hard cost breaker,
 * compliance/suppression gates, and daily idempotency hashes.
 */
export async function verifyDirectlyScrapedCompanyEmails(
  deps: {
    readonly prisma: PrismaService;
    readonly broker?: ExecutionBroker;
    readonly providers?: EmailVerificationProvider[];
    readonly catchAllResolver?: EmailVerificationProvider | null;
    readonly circuits?: CircuitBreakerStore;
    readonly now?: () => Date;
    readonly actorId?: string;
  },
  input: {
    readonly workspaceId: string;
    readonly runId: string;
    readonly companyId: string;
    readonly lawfulBasis?: LawfulBasis;
    readonly maxEmails?: number;
  },
): Promise<ScrapedEmailVerificationSummary> {
  const now = deps.now ?? (() => new Date());
  const actorId = deps.actorId ?? 'streaming-l2-verify';
  const circuits =
    deps.circuits ?? new PrismaCircuitBreakerStore(deps.prisma as unknown as PrismaClient);
  const maxEmails = Math.max(
    1,
    Math.min(10, Math.trunc(input.maxEmails ?? DEFAULT_MAX_EMAILS_PER_COMPANY)),
  );
  const summary = {
    selected: 0,
    verified: 0,
    duplicates: 0,
    skippedSuppressed: 0,
    skippedCompliance: 0,
    providerCalls: 0,
    costMicrousd: 0,
    byState: { VALID: 0, INVALID: 0, CATCH_ALL_RISKY: 0, UNKNOWN: 0 } as Record<
      EmailVerificationState,
      number
    >,
  };

  const { providers, catchAllResolver } = await resolveUsableVerificationProviders({
    prisma: deps.prisma,
    broker: deps.broker,
    providers: deps.providers,
    catchAllResolver: deps.catchAllResolver,
    circuits,
    now,
  });
  if (providers.length === 0) return summary;

  const resolveMaybeEncryptedPii = (
    raw: string,
    purpose: string,
  ): string => {
    // PrismaService attaches `piiExtension`, which transparently decrypts
    // `ContactPoint.value` and `CanonicalContact.fullName` inside `withWorkspace(...)`.
    // Only invoke `decryptPii` when the field is still `enc:v1:` / `enc:v2:` ciphertext
    // (e.g. direct/unextended Prisma client or test fixture), avoiding double-decryption
    // `PII_PLAINTEXT_FALLBACK_FORBIDDEN` errors that previously dropped scraped emails.
    return isEncryptedPii(raw)
      ? decryptPii(raw, { workspaceId: input.workspaceId, purpose })
      : raw;
  };

  const { candidates, suppressionRows } = await deps.prisma.withWorkspace(
    input.workspaceId,
    async (tx) => {
      if (typeof tx.contactPoint?.findMany !== 'function') {
        return { candidates: [], suppressionRows: [] as SuppressionRow[] };
      }
      const points = await tx.contactPoint.findMany({
        where: {
          workspaceId: input.workspaceId,
          type: 'email',
          verificationState: 'UNKNOWN',
          OR: [
            { sourceType: { in: [...OFFICIAL_SCRAPED_EMAIL_SOURCES, 'pattern_guess'] } },
            { sourceType: 'directory', sourceUrl: { not: null } },
          ],
          contact: { companyId: input.companyId },
        },
        select: {
          id: true,
          type: true,
          value: true,
          sourceType: true,
          contactId: true,
          emailType: true,
          confidence: true,
          verificationState: true,
          validSince: true,
          nextReverifyAt: true,
          legalBasis: true,
          contact: {
            select: {
              fullName: true,
              title: true,
              company: {
                select: { name: true, domain: true, status: true, dedupeKey: true },
              },
            },
          },
        },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
      });
      if (points.length === 0) {
        return { candidates: points, suppressionRows: [] as SuppressionRow[] };
      }
      const rows = await tx.suppressionRecord.findMany({
        where: {
          workspaceId: input.workspaceId,
          type: { in: ['email', 'domain', 'company_name', 'contact_key'] },
        },
        select: { type: true, value: true },
      });
      const heldIds = await heldContactIds(tx,input.workspaceId,points.map(p=>p.contactId));
      const derivedPendingIds = await loadEmailDerivedNamePendingContactIds(
        tx,
        points.map((point) => point.contactId),
      );
      const readable = points.flatMap(point => {
        if (heldIds.has(point.contactId)) return [];
        try {
          return [{ ...point, value: resolveMaybeEncryptedPii(point.value, PII_PURPOSE.CONTACT_POINT_VALUE),
            contact: {
              ...point.contact,
              fullName: resolveMaybeEncryptedPii(point.contact.fullName, PII_PURPOSE.CANONICAL_CONTACT_FULL_NAME),
              nameDerivedPendingReview: derivedPendingIds.has(point.contactId),
            } }];
        } catch (error) {
          console.warn('[streaming-l2-verify] pii decrypt failed; skipping contact point', error instanceof Error ? error.name : 'unknown');
          return [];
        }
      });
      const samples = readable.some(p => p.sourceType === 'pattern_guess')
        ? await loadKnownCompanyEmailSamples(tx, input.companyId) : [];
      let dedupedReadable = readable;
      if (readable.some(p => p.sourceType === 'directory')) {
        const resolvedPoints = await tx.contactPoint.findMany({
          where: {
            workspaceId: input.workspaceId,
            type: 'email',
            verificationState: { in: ['VALID', 'INVALID', 'CATCH_ALL_RISKY'] },
            contact: { companyId: input.companyId },
          },
          select: { value: true },
        });
        const alreadyResolvedEmails = new Set<string>();
        for (const row of resolvedPoints) {
          try {
            const plain = resolveMaybeEncryptedPii(row.value, PII_PURPOSE.CONTACT_POINT_VALUE);
            const normalized = canonicalizeSuppressionValue('email', plain) ?? plain.trim().toLowerCase();
            if (normalized) alreadyResolvedEmails.add(normalized);
          } catch {
            // Ignore unreadable legacy rows; never fail-open on decryption errors.
          }
        }
        const seenEmails = new Set<string>(
          readable
            .filter(p => p.sourceType !== 'directory')
            .map(p => canonicalizeSuppressionValue('email', p.value) ?? p.value.trim().toLowerCase()),
        );
        dedupedReadable = readable.filter(point => {
          if (point.sourceType !== 'directory') return true;
          const normalized = canonicalizeSuppressionValue('email', point.value) ?? point.value.trim().toLowerCase();
          if (alreadyResolvedEmails.has(normalized) || seenEmails.has(normalized)) return false;
          seenEmails.add(normalized);
          return true;
        });
      }
      return { candidates: prioritizeVerificationEmails(dedupedReadable, maxEmails, samples), suppressionRows: rows };
    },
  );

  summary.selected = candidates.length;
  if (candidates.length === 0) return summary;

  const gatePolicy = resolveEmailVerificationPolicy();
  const requestBucket = now().toISOString().slice(0, 10);
  const requestHashFor = (pointId: string, providerKey: string, value: string) =>
    buildVerificationRequestHash(pointId, providerKey, `${value}|${requestBucket}`);

  for (const point of candidates) {
    const email = point.value;
    const canonicalEmail = canonicalizeSuppressionValue('email', email);
    const hashValueSeed = canonicalEmail ?? email.trim().toLowerCase();

    const candidateHashes = providers.map((provider) => ({
      provider,
      requestHash: requestHashFor(point.id, provider.key, hashValueSeed),
    }));
    const resolverHash =
      catchAllResolver && catchAllResolver.isConfigured()
        ? {
            provider: catchAllResolver,
            requestHash: requestHashFor(point.id, catchAllResolver.key, hashValueSeed),
          }
        : null;

    const existingRows = await deps.prisma.withWorkspace(input.workspaceId, (tx) =>
      tx.contactPointVerificationEvent.findMany({
        where: {
          workspaceId: input.workspaceId,
          contactPointId: point.id,
          OR: [
            ...candidateHashes.map(({ provider, requestHash }) => ({
              providerKey: provider.key,
              requestHash,
            })),
            ...(resolverHash
              ? [{ providerKey: resolverHash.provider.key, requestHash: resolverHash.requestHash }]
              : []),
            {
              providerKey: 'compliance_gate',
              requestHash: requestHashFor(point.id, 'compliance_gate', hashValueSeed),
            },
          ],
        },
        select: { providerKey: true, verdict: true, catchAllClass: true },
      }),
    );

    const doneKeys = new Set(existingRows.map((row) => row.providerKey));
    if (doneKeys.has('compliance_gate')) {
      summary.duplicates += 1;
      continue;
    }
    const pendingProviders = candidateHashes.filter(({ provider }) => !doneKeys.has(provider.key));
    if (pendingProviders.length === 0) {
      summary.duplicates += 1;
      continue;
    }

    const domain = canonicalEmail
      ? canonicalizeSuppressionValue('domain', emailDomainOfAddress(canonicalEmail) ?? '')
      : null;
    const company = point.contact.company;
    const suppressed = isPointSuppressed({
      workspaceId: input.workspaceId,
      canonicalEmail,
      domain,
      contactId: point.contactId,
      company,
      rows: suppressionRows,
    });
    const classified = cleanEmail(email);
    const storedBasis: LawfulBasis | undefined = point.legalBasis
      ? ({ basis: point.legalBasis as LawfulBasisKind } satisfies LawfulBasis)
      : undefined;
    const lawfulBasis = isValidLawfulBasis(storedBasis)
      ? storedBasis
      : isValidLawfulBasis(input.lawfulBasis)
        ? input.lawfulBasis
        : undefined;
    const gate = evaluateEmailGate({
      email,
      kind: classified?.kind,
      lawfulBasis,
      suppressed,
      policy: gatePolicy,
    });

    const attemptedAt = now();
    if (!gate.allowed) {
      if (suppressed) summary.skippedSuppressed += 1;
      else summary.skippedCompliance += 1;
      await deps.prisma.withWorkspace(input.workspaceId, async (tx) => {
        await recordContactPointVerificationEvent(tx, {
          workspaceId: input.workspaceId,
          contactPointId: point.id,
          providerKey: 'compliance_gate',
          method: 'third_party_api',
          verdict: 'blocked',
          detail: `lawful_basis_gate:${gate.reason}`,
          lawfulBasis: (lawfulBasis ?? null) as Record<string, unknown> | null,
          actorId,
          requestHash: requestHashFor(point.id, 'compliance_gate', hashValueSeed),
        });
      });
      continue;
    }

    const priorVotes = existingRows
      .filter((row) => row.providerKey !== 'compliance_gate' && row.verdict !== 'blocked')
      .map((row) => ({
        providerKey: row.providerKey,
        state:
          row.verdict === 'valid'
            ? ('VALID' as const)
            : row.verdict === 'invalid'
              ? ('INVALID' as const)
              : row.verdict === 'catch_all'
                ? ('CATCH_ALL_RISKY' as const)
                : ('UNKNOWN' as const),
        catchAllClass: (row.catchAllClass ?? 'unknown') as never,
        acceptAll: null,
      }));
    appendOfficialWebsitePriorVote(priorVotes, point.sourceType, domain, company.domain);

    const pendingResolver =
      resolverHash && !doneKeys.has(resolverHash.provider.key) ? resolverHash.provider : null;
    const outcome = await runVerificationWaterfall({
      email,
      providers: pendingProviders.map(({ provider }) => provider),
      catchAllResolver: pendingResolver,
      workspaceId: input.workspaceId,
      runId: input.runId,
      priorVotes,
      maxCalls: 2,
      beforeCall: async () => {
        await deps.prisma.withWorkspace(input.workspaceId, async tx => {
          await lockWorkspaceSuppressionPolicy(tx,input.workspaceId);
          if ((await heldContactIds(tx,input.workspaceId,[point.contactId])).size) throw new Error('DSR_CONTACT_HELD');
        });
      },
    });

    const circuitNow = now();
    for (const step of outcome.steps) {
      const prevCircuit = await circuits.load(step.providerKey);
      const nextCircuit = applyCircuitOutcome(
        prevCircuit,
        step.result.error === null ? 'success' : 'failure',
        circuitNow,
      );
      await circuits.save(step.providerKey, nextCircuit);
    }

    if (outcome.steps.length === 0) continue;

    summary.providerCalls += outcome.providerCalls;
    summary.costMicrousd += outcome.costMicrousd;

    const resolved = outcome.resolved;
    const transition = transitionVerificationState(
      {
        state: point.verificationState as EmailVerificationState,
        validSince: point.validSince,
        nextReverifyAt: point.nextReverifyAt,
      },
      { verdict: verdictFromResolvedState(resolved.state), catchAllClass: resolved.catchAllClass },
      attemptedAt,
    );
    const lastStep =
      [...outcome.steps].reverse().find((step) => step.result.error === null) ??
      outcome.steps[outcome.steps.length - 1]!;

    const committed = await deps.prisma.withWorkspace(input.workspaceId, async (tx) => {
      let lastEventId: string | null = null;
      for (const [index, step] of outcome.steps.entries()) {
        const isLast = index === outcome.steps.length - 1;
        const event = await recordContactPointVerificationEvent(tx, {
          workspaceId: input.workspaceId,
          contactPointId: point.id,
          providerKey: step.providerKey,
          method: step.result.method ?? 'third_party_api',
          verdict: eventVerdictFromProviderResult(step.result),
          detail:
            `${step.result.detail}${step.result.error ? `;error=${step.result.error}` : ''}` +
            (isLast ? `;resolved=${resolved.state}/${resolved.reason}` : ''),
          catchAll: step.result.catchAll,
          catchAllClass: step.result.catchAllClass,
          score: scoreEmailPoint({
            state: step.result.state,
            catchAllClass: step.result.catchAllClass,
          }),
          costMicrousd: step.result.costMicrousd,
          lawfulBasis: (lawfulBasis ?? null) as Record<string, unknown> | null,
          actorId,
          requestHash: requestHashFor(point.id, step.providerKey, hashValueSeed),
          latencyMs: step.result.latencyMs,
        });
        if (event.id) lastEventId = event.id;
      }
      if (!lastEventId) return false;

      await lockWorkspaceSuppressionPolicy(tx, input.workspaceId);
      const freshRows = await tx.suppressionRecord.findMany({
        where: {
          workspaceId: input.workspaceId,
          type: { in: ['email', 'domain', 'company_name', 'contact_key'] },
        },
        select: { type: true, value: true },
      });
      if ((await heldContactIds(tx,input.workspaceId,[point.contactId])).size ||
        isPointSuppressed({
          workspaceId: input.workspaceId,
          canonicalEmail,
          domain,
          contactId: point.contactId,
          company,
          rows: freshRows,
        })
      ) {
        summary.skippedSuppressed += 1;
        return false;
      }

      const columns = verifiedAtStateColumns(transition);
      await setEmailPointState(tx, {
        pointId: point.id,
        state: columns.verificationState,
        status: columns.status,
        validSince: columns.validSince,
        verifiedAt: columns.verifiedAt,
        nextReverifyAt: columns.nextReverifyAt,
        confidence: columns.confidence,
        verificationProvider: lastStep.providerKey,
        verificationMethod: lastStep.result.method ?? 'third_party_api',
        ...(resolved.state === 'INVALID'
          ? { catchAll: 'unknown' as const, catchAllClass: null }
          : resolved.state === 'UNKNOWN'
            ? {}
            : {
                catchAll: legacyCatchAllFromClass(resolved.catchAllClass),
                catchAllClass: resolved.catchAllClass,
              }),
        lastVerificationEventId: lastEventId,
      });
      return true;
    });

    if (committed) {
      summary.verified += 1;
      summary.byState[transition.state] += 1;
    }
  }

  return summary;
}
