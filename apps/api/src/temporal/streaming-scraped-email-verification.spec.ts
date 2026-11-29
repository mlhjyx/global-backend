import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { encryptPii, PII_PURPOSE } from '../compliance/pii-crypto';
import type { EmailVerificationProvider } from '../enrichment/verification/email-verification-provider';
import { emptyCircuitState, type CircuitBreakerStore } from '../enrichment/waterfall/circuit-breaker';
import { verifyDirectlyScrapedCompanyEmails } from './streaming-scraped-email-verification';

const TEST_PII_KEY = 'a'.repeat(64);

const WS = '10000000-0000-4000-8000-000000000001';
const RUN = '20000000-0000-4000-8000-000000000002';
const COMPANY = '30000000-0000-4000-8000-000000000003';
const POINT_1 = '40000000-0000-4000-8000-000000000001';
const POINT_2 = '40000000-0000-4000-8000-000000000002';

function makeMockProvider(
  key: string,
  verifyImpl: EmailVerificationProvider['verify'],
): EmailVerificationProvider {
  return {
    key,
    domain: `${key}.example`,
    isConfigured: () => true,
    verify: vi.fn(verifyImpl),
  };
}

function makeMockDb(points: Array<Record<string, unknown>>, suppressions: Array<{ type: string; value: string }> = []) {
  const recordedEvents: Array<Record<string, unknown>> = [];
  const updatedPoints: Array<{ id: string; data: Record<string, unknown> }> = [];

  const tx = {
    contactPoint: {
      findMany: vi.fn(async () => points),
      update: vi.fn(async ({ where, data }: { where: { id: string }; data: Record<string, unknown> }) => {
        updatedPoints.push({ id: where.id, data });
        return { id: where.id };
      }),
    },
    suppressionRecord: {
      findMany: vi.fn(async () => suppressions),
    },
    contactPointVerificationEvent: {
      findMany: vi.fn(async () => []),
      findFirst: vi.fn(async () => null),
      count: vi.fn(async () => recordedEvents.length),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
        recordedEvents.push(data);
        return { id: `evt-${recordedEvents.length}` };
      }),
    },
    $executeRaw: vi.fn(async () => 1),
    $executeRawUnsafe: vi.fn(async () => 0),
    $queryRaw: vi.fn(async () => []),
  };

  const prisma = {
    dataProvider: {
      findUnique: vi.fn(async () => ({ status: 'ENABLED', config: {} })),
    },
    sourcePolicy: {
      findUnique: vi.fn(async () => ({
        domain: 'millionverifier.example',
        reviewStatus: 'APPROVED',
        allowedPurpose: ['enrichment', 'discovery'],
      })),
    },
    withWorkspace: async <T>(_ws: string, cb: (client: typeof tx) => Promise<T>) => cb(tx),
  };

  return { prisma, tx, recordedEvents, updatedPoints };
}

describe('verifyDirectlyScrapedCompanyEmails (Wave 3 Issue #5 immediate L2 verification)', () => {
  beforeEach(() => {
    vi.stubEnv('PII_ENCRYPTION_KEY', TEST_PII_KEY);
  });

  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('verifies directly scraped official-website emails immediately to VALID via MillionVerifier + official_website_published prior vote', async () => {
    const { prisma, recordedEvents, updatedPoints } = makeMockDb([
      {
        id: POINT_1,
        value: encryptPii('anna.schmidt@aboenergy.com', { workspaceId: WS, purpose: PII_PURPOSE.CONTACT_POINT_VALUE }),
        sourceType: 'contact_page',
        verificationState: 'UNKNOWN',
        validSince: null,
        nextReverifyAt: null,
        legalBasis: 'legitimate_interest',
        contact: {
          fullName: encryptPii('Anna Schmidt', { workspaceId: WS, purpose: PII_PURPOSE.CANONICAL_CONTACT_FULL_NAME }),
          company: {
            name: 'ABO Energy GmbH',
            domain: 'aboenergy.com',
            status: 'ACTIVE',
            dedupeKey: 'aboenergy.com',
          },
        },
      },
      {
        id: POINT_2,
        value: encryptPii('vertrieb@aboenergy.com', { workspaceId: WS, purpose: PII_PURPOSE.CONTACT_POINT_VALUE }),
        sourceType: 'impressum',
        verificationState: 'UNKNOWN',
        validSince: null,
        nextReverifyAt: null,
        legalBasis: null,
        contact: {
          fullName: encryptPii('Vertrieb', { workspaceId: WS, purpose: PII_PURPOSE.CANONICAL_CONTACT_FULL_NAME }),
          company: {
            name: 'ABO Energy GmbH',
            domain: 'aboenergy.com',
            status: 'ACTIVE',
            dedupeKey: 'aboenergy.com',
          },
        },
      },
    ]);

    const mv = makeMockProvider('millionverifier', async ({ email }) => ({
      providerKey: 'millionverifier',
      state: email === 'anna.schmidt@aboenergy.com' ? 'VALID' : 'CATCH_ALL_RISKY',
      catchAll: email === 'anna.schmidt@aboenergy.com' ? 'no' : 'yes',
      catchAllClass: email === 'anna.schmidt@aboenergy.com' ? 'not_catch_all' : 'true_catch_all',
      acceptAll: email !== 'anna.schmidt@aboenergy.com',
      detail: email === 'anna.schmidt@aboenergy.com' ? 'ok' : 'catch_all',
      costMicrousd: 370,
      latencyMs: 95,
      error: null,
    }));

    const circuits: CircuitBreakerStore = {
      load: vi.fn(async () => emptyCircuitState()),
      save: vi.fn(async () => undefined),
    };
    const hardCostBreaker = {
      assertAllowed: vi.fn(async () => undefined),
      recordSpend: vi.fn(async () => undefined),
    };

    const summary = await verifyDirectlyScrapedCompanyEmails(
      {
        prisma: prisma as never,
        providers: [mv],
        catchAllResolver: null,
        circuits,
        hardCostBreaker: hardCostBreaker as never,
        now: () => new Date('2026-11-29T12:00:00Z'),
      },
      {
        workspaceId: WS,
        runId: RUN,
        companyId: COMPANY,
        lawfulBasis: { basis: 'legitimate_interest' },
      },
    );

    expect(summary).toEqual({
      selected: 2,
      verified: 2,
      duplicates: 0,
      skippedSuppressed: 0,
      skippedCompliance: 0,
      providerCalls: 2,
      costMicrousd: 740,
      byState: { VALID: 1, INVALID: 0, CATCH_ALL_RISKY: 1, UNKNOWN: 0 },
    });
    expect(mv.verify).toHaveBeenCalledTimes(2);
    expect(recordedEvents).toHaveLength(2);
    expect(updatedPoints).toHaveLength(2);
    expect(updatedPoints[0]).toMatchObject({
      id: POINT_1,
      data: expect.objectContaining({
        verificationState: 'VALID',
        verificationProvider: 'millionverifier',
      }),
    });
    expect(updatedPoints[1]).toMatchObject({
      id: POINT_2,
      data: expect.objectContaining({
        verificationState: 'CATCH_ALL_RISKY',
        verificationProvider: 'millionverifier',
      }),
    });
    expect(circuits.save).toHaveBeenCalledTimes(2);
  });

  it('skips provider calls when circuit breaker is OPEN or when address is suppressed', async () => {
    const { prisma } = makeMockDb(
      [
        {
          id: POINT_1,
          value: encryptPii('blocked@aboenergy.com', { workspaceId: WS, purpose: PII_PURPOSE.CONTACT_POINT_VALUE }),
          sourceType: 'homepage',
          verificationState: 'UNKNOWN',
          validSince: null,
          nextReverifyAt: null,
          legalBasis: 'legitimate_interest',
          contact: {
            fullName: encryptPii('Blocked Person', { workspaceId: WS, purpose: PII_PURPOSE.CANONICAL_CONTACT_FULL_NAME }),
            company: {
              name: 'ABO Energy GmbH',
              domain: 'aboenergy.com',
              status: 'ACTIVE',
              dedupeKey: 'aboenergy.com',
            },
          },
        },
      ],
      [{ type: 'email', value: 'blocked@aboenergy.com' }],
    );

    const mv = makeMockProvider('millionverifier', async () => {
      throw new Error('must not be called');
    });

    // Case 1: OPEN circuit skips all calls at $0
    const openCircuits: CircuitBreakerStore = {
      load: vi.fn(async () => ({
        ...emptyCircuitState(),
        status: 'OPEN',
        openedAt: '2026-11-29T11:55:00Z',
      })),
      save: vi.fn(async () => undefined),
    };
    const openRes = await verifyDirectlyScrapedCompanyEmails(
      {
        prisma: prisma as never,
        providers: [mv],
        catchAllResolver: null,
        circuits: openCircuits,
        now: () => new Date('2026-11-29T12:00:00Z'),
      },
      { workspaceId: WS, runId: RUN, companyId: COMPANY, lawfulBasis: { basis: 'legitimate_interest' } },
    );
    expect(openRes.providerCalls).toBe(0);
    expect(mv.verify).not.toHaveBeenCalled();

    // Case 2: CLOSED circuit, but email is suppressed -> compliance_gate blocks without calling provider
    const closedCircuits: CircuitBreakerStore = {
      load: vi.fn(async () => emptyCircuitState()),
      save: vi.fn(async () => undefined),
    };
    const supRes = await verifyDirectlyScrapedCompanyEmails(
      {
        prisma: prisma as never,
        providers: [mv],
        catchAllResolver: null,
        circuits: closedCircuits,
        now: () => new Date('2026-11-29T12:00:00Z'),
      },
      { workspaceId: WS, runId: RUN, companyId: COMPANY, lawfulBasis: { basis: 'legitimate_interest' } },
    );
    expect(supRes.skippedSuppressed).toBe(1);
    expect(supRes.providerCalls).toBe(0);
    expect(mv.verify).not.toHaveBeenCalled();
  });

  it('Run 6 Tail #1 regression: verifies already-decrypted PrismaService rows (kw-ph.de & michelau-dach.de) via MillionVerifier + official_website_published prior vote without double-decryption drop', async () => {
    // Production PrismaService uses piiExtension, which transparently decrypts
    // ContactPoint.value and CanonicalContact.fullName inside withWorkspace().
    const { prisma, tx, recordedEvents, updatedPoints } = makeMockDb([
      {
        id: POINT_1,
        type: 'email',
        value: 'info@kw-ph.de',
        sourceType: 'impressum',
        verificationState: 'UNKNOWN',
        validSince: null,
        nextReverifyAt: null,
        legalBasis: 'legitimate_interest',
        contact: {
          fullName: 'Klaus Weber',
          company: {
            name: 'KW Photovoltaik GmbH',
            domain: 'kw-ph.de',
            status: 'ACTIVE',
            dedupeKey: 'kw-ph.de',
          },
        },
      },
      {
        id: POINT_2,
        type: 'email',
        value: 'kontakt@michelau-dach.de',
        sourceType: 'contact_page',
        verificationState: 'UNKNOWN',
        validSince: null,
        nextReverifyAt: null,
        legalBasis: 'legitimate_interest',
        contact: {
          fullName: 'Peter Michelau',
          company: {
            name: 'Michelau Dach & Solar GmbH',
            domain: 'michelau-dach.de',
            status: 'ACTIVE',
            dedupeKey: 'michelau-dach.de',
          },
        },
      },
    ]);

    const mv = makeMockProvider('millionverifier', async () => ({
      providerKey: 'millionverifier',
      state: 'VALID',
      catchAll: 'no',
      catchAllClass: 'not_catch_all',
      acceptAll: false,
      detail: 'ok',
      costMicrousd: 370,
      latencyMs: 80,
      error: null,
    }));

    const circuits: CircuitBreakerStore = {
      load: vi.fn(async () => emptyCircuitState()),
      save: vi.fn(async () => undefined),
    };
    const hardCostBreaker = {
      assertAllowed: vi.fn(async () => undefined),
      recordSpend: vi.fn(async () => undefined),
    };

    const summary = await verifyDirectlyScrapedCompanyEmails(
      {
        prisma: prisma as never,
        providers: [mv],
        catchAllResolver: null,
        circuits,
        hardCostBreaker: hardCostBreaker as never,
        now: () => new Date('2026-11-29T12:00:00Z'),
      },
      {
        workspaceId: WS,
        runId: RUN,
        companyId: COMPANY,
        lawfulBasis: { basis: 'legitimate_interest' },
      },
    );

    expect(tx.contactPoint.findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        select: expect.objectContaining({ type: true, value: true }),
      }),
    );
    expect(summary).toEqual({
      selected: 2,
      verified: 2,
      duplicates: 0,
      skippedSuppressed: 0,
      skippedCompliance: 0,
      providerCalls: 2,
      costMicrousd: 740,
      byState: { VALID: 2, INVALID: 0, CATCH_ALL_RISKY: 0, UNKNOWN: 0 },
    });
    expect(mv.verify).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'info@kw-ph.de' }),
    );
    expect(mv.verify).toHaveBeenCalledWith(
      expect.objectContaining({ email: 'kontakt@michelau-dach.de' }),
    );
    expect(recordedEvents).toHaveLength(2);
    expect(updatedPoints).toHaveLength(2);
    expect(updatedPoints[0]).toMatchObject({
      id: POINT_1,
      data: expect.objectContaining({
        verificationState: 'VALID',
        verificationProvider: 'millionverifier',
      }),
    });
    expect(updatedPoints[1]).toMatchObject({
      id: POINT_2,
      data: expect.objectContaining({
        verificationState: 'VALID',
        verificationProvider: 'millionverifier',
      }),
    });
  });
});
