import { describe, expect, it, vi } from 'vitest';
import { NonRetryableOutboxCommandError } from './discovery-run-command';
import {
  dispatchWebsiteWatchRegisterCommand,
  parseWebsiteWatchRegisterCommand,
  WEBSITE_WATCH_REGISTER_EVENT,
} from './website-watch-register-command';
import {
  enqueueWebsiteWatchesViaOutbox,
  WebsiteWatchRunUpdater,
} from '../temporal/website-watch-enqueue';

const WS = '10000000-0000-4000-8000-000000000001';
const RUN = '20000000-0000-4000-8000-000000000002';
const ICP = '30000000-0000-4000-8000-000000000003';
const C1 = '40000000-0000-4000-8000-000000000001';
const C2 = '40000000-0000-4000-8000-000000000002';
const C3 = '40000000-0000-4000-8000-000000000003';

const VALID_PLATFORM_WRITER_PRINCIPAL = {
  currentUser: 'global_exec_budget_writer',
  sessionUser: 'global_exec_budget_writer',
  sessionRole: 'none',
  rolCanLogin: true,
  rolInherit: true,
  rolSuper: false,
  rolBypassRls: false,
  rolCreateDb: false,
  rolCreateRole: false,
  rolReplication: false,
  memberships: ['execution_budget_platform_writer'],
};

describe('website-watch-register-command (Wave 3 Issue #2 auto watch registration)', () => {
  it('validates zero-PII corporate payload and rejects malformed or extra PII keys', () => {
    const valid = parseWebsiteWatchRegisterCommand({
      schemaVersion: 1,
      aggregateId: RUN,
      payload: {
        runId: RUN,
        icpId: ICP,
        companies: [
          { companyId: C1, domain: 'https://www.ABOEnergy.com/de', name: 'ABO Energy GmbH', region: 'DE' },
          { companyId: C2, domain: 'aboenergy.com', name: 'Duplicate Domain', region: 'DE' },
        ],
      },
    });
    expect(valid.companies).toEqual([
      { companyId: C1, domain: 'aboenergy.com', name: 'ABO Energy GmbH', region: 'DE' },
    ]);

    expect(() =>
      parseWebsiteWatchRegisterCommand({
        schemaVersion: 1,
        aggregateId: RUN,
        payload: {
          runId: RUN,
          icpId: ICP,
          companies: [
            { companyId: C1, domain: 'aboenergy.com', name: 'ABO', email: 'ceo@aboenergy.com' },
          ],
        },
      }),
    ).toThrow(NonRetryableOutboxCommandError);
  });

  it('skips invalid company domains and canonicalizes IDNs in a queued batch', () => {
    const result = parseWebsiteWatchRegisterCommand({
      schemaVersion: 1,
      aggregateId: RUN,
      payload: {
        runId: RUN,
        icpId: ICP,
        companies: ['info@acme.de', 'acme_corp.de', 'https://acme corp.de', 'https://müller-maschinen.de']
          .map((domain) => ({ companyId: C1, domain, name: 'Company' })),
      },
    });
    expect(result.companies).toEqual([
      { companyId: C1, domain: 'xn--mller-maschinen-zvb.de', name: 'Company', region: null },
    ]);
  });

  it('creates missing monitored_source rows idempotently, respects DAT-011 SUSPENDED policy, and updates discovery_run stats', async () => {
    const createdRows: Array<Record<string, unknown>> = [];
    const updatedStats: Array<Record<string, unknown>> = [];

    const relayDb = {
      dataProvider: { findUnique: vi.fn(async () => ({ status: 'ENABLED' })) },
      sourcePolicy: {
        findMany: vi.fn(async ({ where }: { where: { domain?: { in: string[] }; reviewStatus?: string } }) => {
          const policy = { domain: 'müller-maschinen.de', reviewStatus: 'SUSPENDED' };
          return where.domain?.in.includes(policy.domain) || where.reviewStatus === policy.reviewStatus ? [policy] : [];
        }),
      },
    };
    const platformWriter = {
      $queryRaw: vi.fn(async () => [VALID_PLATFORM_WRITER_PRINCIPAL]),
      monitoredSource: {
        findUnique: vi.fn(async ({ where }: { where: { sourceKey: string } }) =>
          where.sourceKey === 'web_watch:already-watched.de' ? { id: 'ms-existing' } : null,
        ),
        create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
          createdRows.push(data);
          return { id: 'ms-new' };
        }),
      },
    };
    const tx = {
      canonicalCompany: {
        findFirst: vi.fn(async () => ({
          id: C1,
          status: 'ACTIVE',
          domain: 'aboenergy.com',
          name: 'ABO Energy',
          dedupeKey: 'aboenergy.com',
        })),
        findUnique: vi.fn(async () => ({
          id: C1,
          status: 'ACTIVE',
          domain: 'aboenergy.com',
          name: 'ABO Energy',
          dedupeKey: 'aboenergy.com',
        })),
      },
      suppressionRecord: { findMany: vi.fn(async () => []) },
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi.fn(async () => [{ id: RUN }]),
      discoveryRun: {
        findUnique: vi.fn(async () => ({
          id: RUN,
          stats: {
            watchesRegistered: 0,
            streaming: { stages: { l2TopKEnrich: { watchesRegistered: 0, enriched: 3 } } },
          },
        })),
        update: vi.fn(async ({ data }: { data: { stats: Record<string, unknown> } }) => {
          updatedStats.push(data.stats);
          return { id: RUN };
        }),
      },
    };
    const prisma = {
      withWorkspace: async <T>(_ws: string, cb: (client: typeof tx) => Promise<T>) => cb(tx),
    };

    const result = await dispatchWebsiteWatchRegisterCommand(
      {
        relayDb: relayDb as never,
        platformWriter: platformWriter as never,
        runState: new WebsiteWatchRunUpdater(prisma as never),
      },
      {
        workspaceId: WS,
        aggregateId: RUN,
        schemaVersion: 1,
        payload: {
          runId: RUN,
          icpId: ICP,
          companies: [
            { companyId: C1, domain: 'aboenergy.com', name: 'ABO Energy GmbH', region: 'Tenant private fixture' },
            { companyId: C2, domain: 'already-watched.de', name: 'Already Watched GmbH', region: 'DE' },
            { companyId: C3, domain: 'xn--mller-maschinen-zvb.de', name: 'Blocked Corp', region: 'DE' },
          ],
        },
      },
    );

    expect(platformWriter.$queryRaw).toHaveBeenCalledTimes(1);

    expect(result).toEqual({
      totalWatched: 2,
      created: 1,
      alreadyActive: 1,
      skipped: 1,
    });
    expect(createdRows).toHaveLength(1);
    expect(createdRows[0]).toMatchObject({
      providerKey: 'web_watch',
      sourceKey: 'web_watch:aboenergy.com',
      label: 'aboenergy.com 官网监控',
      config: {
        company: { name: 'aboenergy.com', domain: 'aboenergy.com' },
        pages: [{ url: 'https://aboenergy.com/', kind: 'generic' }],
      },
      status: 'ACTIVE',
      region: null,
    });
    expect(updatedStats).toHaveLength(1);
    expect(updatedStats[0]).toMatchObject({
      watchesRegistered: 2,
      streaming: { stages: { l2TopKEnrich: { watchesRegistered: 2, enriched: 3 } } },
    });
  });

  it('skips watch creation when data_provider.web_watch is DISABLED', async () => {
    const create = vi.fn();
    const result = await dispatchWebsiteWatchRegisterCommand(
      {
        relayDb: {
          dataProvider: { findUnique: vi.fn(async () => ({ status: 'DISABLED' })) },
          sourcePolicy: { findMany: vi.fn(async () => []) },
        } as never,
        platformWriter: {
          $queryRaw: vi.fn(async () => [VALID_PLATFORM_WRITER_PRINCIPAL]),
          monitoredSource: { findUnique: vi.fn(), create },
        } as never,
      },
      {
        workspaceId: WS,
        aggregateId: RUN,
        schemaVersion: 1,
        payload: {
          runId: RUN,
          icpId: ICP,
          companies: [{ companyId: C1, domain: 'aboenergy.com', name: 'ABO Energy', region: 'DE' }],
        },
      },
    );
    expect(result).toEqual({ totalWatched: 0, created: 0, alreadyActive: 0, skipped: 1 });
    expect(create).not.toHaveBeenCalled();
  });

  it('customer-worker enqueue helper emits idempotent WebsiteWatchRegisterRequested outbox event for missing domains', async () => {
    const outboxCreate = vi.fn(async () => ({ id: BigInt(1) }));
    const tx = {
      canonicalCompany: {
        findFirst: vi.fn(async () => ({
          id: C1,
          status: 'ACTIVE',
          domain: 'solarclarity.com',
          name: 'SolarClarity B.V.',
          dedupeKey: 'solarclarity.com',
        })),
        findUnique: vi.fn(async () => ({
          id: C1,
          status: 'ACTIVE',
          domain: 'solarclarity.com',
          name: 'SolarClarity B.V.',
          dedupeKey: 'solarclarity.com',
        })),
      },
      suppressionRecord: { findMany: vi.fn(async () => []) },
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi.fn(async () => []),
      outboxEvent: {
        findFirst: vi.fn(async () => null),
        create: outboxCreate,
      },
    };
    const prisma = {
      dataProvider: { findUnique: vi.fn(async () => ({ status: 'ENABLED' })) },
      monitoredSource: {
        findMany: vi.fn(async () => [{ sourceKey: 'web_watch:already.de' }]),
      },
      withWorkspace: async <T>(_ws: string, cb: (client: typeof tx) => Promise<T>) => cb(tx),
    };

    const res = await enqueueWebsiteWatchesViaOutbox(prisma as never, {
      workspaceId: WS,
      runId: RUN,
      icpId: ICP,
      companies: [
        { id: C1, domain: 'müller-maschinen.de', name: 'SolarClarity B.V.', region: 'NL' },
        { id: C2, domain: 'already.de', name: 'Already GmbH', region: 'DE' },
        { id: C3, domain: 'acme_corp.de', name: 'Rejected company' },
      ],
    });

    expect(res).toEqual({ alreadyRegistered: 1, enqueued: 1 });
    expect(outboxCreate).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          workspaceId: WS,
          eventType: WEBSITE_WATCH_REGISTER_EVENT,
          aggregateType: 'DiscoveryRun',
          aggregateId: RUN,
          payload: {
            runId: RUN,
            icpId: ICP,
            companies: [
              { companyId: C1, domain: 'xn--mller-maschinen-zvb.de', name: 'SolarClarity B.V.', region: 'NL' },
              { companyId: C2, domain: 'already.de', name: 'Already GmbH', region: 'DE' },
            ],
          },
        }),
      }),
    );
  });

  it('reconciles partial overlap (6 already-watched + 4 missing = 10 total) without undercounting watchesRegistered', async () => {
    const companies = Array.from({ length: 10 }, (_, idx) => ({
      id: `40000000-0000-4000-8000-0000000000${String(idx + 10)}`,
      domain: `solar-${idx + 1}.de`,
      name: `Solar ${idx + 1} GmbH`,
      region: 'DE',
    }));
    const existingKeys = new Set(companies.slice(0, 6).map((c) => `web_watch:${c.domain}`));
    let emittedPayload: unknown = null;
    const updatedStats: Array<Record<string, unknown>> = [];

    const tx = {
      canonicalCompany: {
        findFirst: vi.fn(async ({ where }: { where: { id: string } }) => {
          const match = companies.find((c) => c.id === where.id);
          return match
            ? { id: match.id, status: 'ACTIVE', domain: match.domain, name: match.name, dedupeKey: match.domain }
            : null;
        }),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => {
          const match = companies.find((c) => c.id === where.id);
          return match
            ? { id: match.id, status: 'ACTIVE', domain: match.domain, name: match.name, dedupeKey: match.domain }
            : null;
        }),
      },
      suppressionRecord: { findMany: vi.fn(async () => []) },
      $executeRaw: vi.fn(async () => 1),
      $queryRaw: vi.fn(async () => [{ id: RUN }]),
      outboxEvent: {
        findFirst: vi.fn(async () => null),
        create: vi.fn(async ({ data }: { data: { payload: unknown } }) => {
          emittedPayload = data.payload;
          return { id: BigInt(10) };
        }),
      },
      discoveryRun: {
        findUnique: vi.fn(async () => ({
          id: RUN,
          stats: {
            watchesRegistered: 6,
            streaming: { stages: { l2TopKEnrich: { watchesRegistered: 6, enriched: 10 } } },
          },
        })),
        update: vi.fn(async ({ data }: { data: { stats: Record<string, unknown> } }) => {
          updatedStats.push(data.stats);
          return { id: RUN };
        }),
      },
    };
    const prisma = {
      dataProvider: { findUnique: vi.fn(async () => ({ status: 'ENABLED' })) },
      monitoredSource: {
        findMany: vi.fn(async () => Array.from(existingKeys).map((sourceKey) => ({ sourceKey }))),
      },
      withWorkspace: async <T>(_ws: string, cb: (client: typeof tx) => Promise<T>) => cb(tx),
    };

    const queued = await enqueueWebsiteWatchesViaOutbox(prisma as never, {
      workspaceId: WS,
      runId: RUN,
      icpId: ICP,
      companies,
    });
    expect(queued).toEqual({ alreadyRegistered: 6, enqueued: 4 });
    expect(emittedPayload).toMatchObject({
      runId: RUN,
      icpId: ICP,
      companies: expect.arrayContaining([
        expect.objectContaining({ domain: 'solar-1.de' }),
        expect.objectContaining({ domain: 'solar-10.de' }),
      ]),
    });

    const platformWriter = {
      $queryRaw: vi.fn(async () => [VALID_PLATFORM_WRITER_PRINCIPAL]),
      monitoredSource: {
        findUnique: vi.fn(async ({ where }: { where: { sourceKey: string } }) =>
          existingKeys.has(where.sourceKey) ? { id: `ms-${where.sourceKey}` } : null,
        ),
        create: vi.fn(async ({ data }: { data: { sourceKey: string } }) => {
          existingKeys.add(data.sourceKey);
          return { id: `ms-${data.sourceKey}` };
        }),
      },
    };
    const dispatchResult = await dispatchWebsiteWatchRegisterCommand(
      {
        relayDb: {
          dataProvider: { findUnique: vi.fn(async () => ({ status: 'ENABLED' })) },
          sourcePolicy: { findMany: vi.fn(async () => []) },
        } as never,
        platformWriter: platformWriter as never,
        runState: new WebsiteWatchRunUpdater(prisma as never),
      },
      {
        workspaceId: WS,
        aggregateId: RUN,
        schemaVersion: 1,
        payload: emittedPayload,
      },
    );

    expect(dispatchResult).toEqual({
      totalWatched: 10,
      created: 4,
      alreadyActive: 6,
      skipped: 0,
    });
    expect(updatedStats).toHaveLength(1);
    expect(updatedStats[0]).toMatchObject({
      watchesRegistered: 10,
      streaming: { stages: { l2TopKEnrich: { watchesRegistered: 10, enriched: 10 } } },
    });
  });

  it('WebsiteWatchRunUpdater fails closed when PrismaService is unavailable', async () => {
    const updater = new WebsiteWatchRunUpdater(undefined);
    expect(await updater.companyAllowed(WS, C1)).toBe(false);
  });
});
