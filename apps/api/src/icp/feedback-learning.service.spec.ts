import { BadRequestException, ConflictException, NotFoundException } from '@nestjs/common';
import { describe, expect, it, vi } from 'vitest';
import type { RequestContext } from '../auth/request-context';
import type { PrismaService } from '../prisma/prisma.service';
import { FeedbackLearningService } from './feedback-learning.service';

const CTX: RequestContext = {
  userId: 'user-1',
  workspaceId: '10000000-0000-4000-8000-000000000001',
  roles: ['admin'],
  scopes: ['acquisition:read', 'acquisition:write'],
};

const ICP_ID = '20000000-0000-4000-8000-000000000001';
const COMPANY_ID = '30000000-0000-4000-8000-000000000001';
const LEAD_ID = '40000000-0000-4000-8000-000000000001';

interface MockIcpRow {
  id: string;
  name: string;
  version: number;
  exclusions: unknown;
  companyAttributes: Record<string, unknown>;
}

function makePrisma(initialIcp: MockIcpRow | null, companyRow?: { id: string; name: string; domain: string | null; industry: string | null }) {
  let stored = initialIcp ? structuredClone(initialIcp) : null;
  const queryRaw = vi.fn(async () => (stored ? [{ id: stored.id }] : []));
  const tx = {
    $queryRaw: queryRaw,
    icpDefinition: {
      findUnique: vi.fn(async () => (stored ? structuredClone(stored) : null)),
      update: vi.fn(async (args: { data: { companyAttributes: Record<string, unknown>; version: { increment: number } } }) => {
        if (!stored) throw new Error('missing icp');
        stored = {
          ...stored,
          companyAttributes: structuredClone(args.data.companyAttributes),
          version: stored.version + args.data.version.increment,
        };
        return structuredClone(stored);
      }),
    },
    canonicalCompany: {
      findUnique: vi.fn(async () => (companyRow ? { ...companyRow } : null)),
    },
    lead: {
      findUnique: vi.fn(async () => (companyRow ? { id: LEAD_ID, canonicalCompanyId: companyRow.id } : null)),
    },
  };
  const prisma = {
    withWorkspace: vi.fn(async (_wsId: string, fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
  } as unknown as PrismaService;
  return { prisma, tx, getStored: () => stored, queryRaw };
}

describe('FeedbackLearningService', () => {
  it('persists peer rejection into peer_exclusions.excluded_domains, excluded_keywords, and fit_counter_examples with PII scrubbed', async () => {
    const { prisma, getStored } = makePrisma(
      {
        id: ICP_ID,
        name: 'EU Solar Distributors',
        version: 2,
        exclusions: ['同行业组件制造厂'],
        companyAttributes: {
          peer_exclusions: {
            excluded_business_models: ['同行业组件制造厂'],
            excluded_keywords: [],
            excluded_domains: ['my-seller.cn'],
            rationale: '排除同行',
          },
        },
      },
      {
        id: COMPANY_ID,
        name: 'Peer Solar Modules GmbH',
        domain: 'www.peer-solar.de',
        industry: 'solar module manufacturing',
      },
    );

    const svc = new FeedbackLearningService(prisma);
    const res = await svc.recordFeedback(CTX, ICP_ID, {
      leadId: LEAD_ID,
      companyId: COMPANY_ID,
      domain: 'https://www.peer-solar.de/products',
      outcome: 'rejected',
      rejectionReason: 'wrong_role_peer',
      excludedKeywords: ['PV module OEM'],
      note: '同行组件厂，联系人 john.doe@peer-solar.de +49 170 1234567',
    });

    expect(res.icpVersion).toBe(3);
    expect(res.appliedRules.addedExcludedDomain).toBe('peer-solar.de');
    expect(res.appliedRules.addedExcludedKeywords).toContain('PV module OEM');
    expect(res.appliedRules.addedCounterExample).toBe(true);
    expect(res.summary.excludedDomains).toEqual(['my-seller.cn', 'peer-solar.de']);
    expect(res.summary.excludedKeywords).toContain('PV module OEM');
    expect(res.summary.counterExamples).toHaveLength(1);
    expect(res.summary.counterExamples[0]).toMatchObject({
      domain: 'peer-solar.de',
      companyName: 'Peer Solar Modules GmbH',
      outcome: 'rejected',
      reason: 'wrong_role_peer',
    });
    // Zero personal PII persisted into ICP attributes
    const serialized = JSON.stringify(getStored()?.companyAttributes);
    expect(serialized).not.toContain('john.doe@peer-solar.de');
    expect(serialized).not.toContain('170 1234567');
  });

  it('caps fit_counter_examples at 5 most recent high-signal entries', async () => {
    const { prisma } = makePrisma({
      id: ICP_ID,
      name: 'Industrial Pumps',
      version: 1,
      exclusions: [],
      companyAttributes: {},
    });
    const svc = new FeedbackLearningService(prisma);

    for (let i = 1; i <= 7; i++) {
      await svc.recordFeedback(CTX, ICP_ID, {
        domain: `peer-${i}.example`,
        companyName: `Peer Co ${i}`,
        outcome: 'rejected',
        rejectionReason: 'wrong_industry',
        note: `wrong industry case ${i}`,
      });
    }

    const summary = await svc.getSummary(CTX, ICP_ID);
    expect(summary.counterExamples).toHaveLength(5);
    expect(summary.counterExamples[0]?.domain).toBe('peer-7.example');
    expect(summary.counterExamples[4]?.domain).toBe('peer-3.example');
    expect(summary.stats.totalRecorded).toBe(7);
    expect(summary.stats.rejectionReasonCounts.wrong_industry).toBe(7);
  });

  it('excludes opt_out domain without classifying bounced/wrong_contact as peer competitor', async () => {
    const { prisma } = makePrisma({
      id: ICP_ID,
      name: 'HVAC Buyers',
      version: 1,
      exclusions: [],
      companyAttributes: {},
    });
    const svc = new FeedbackLearningService(prisma);

    const bounceRes = await svc.recordFeedback(CTX, ICP_ID, {
      domain: 'good-buyer.de',
      companyName: 'Good Buyer GmbH',
      outcome: 'bounced',
    });
    expect(bounceRes.appliedRules.addedExcludedDomain).toBeNull();
    expect(bounceRes.summary.excludedDomains).toEqual([]);

    const optOutRes = await svc.recordFeedback(CTX, ICP_ID, {
      domain: 'optout-co.de',
      companyName: 'OptOut Co',
      outcome: 'opt_out',
    });
    expect(optOutRes.appliedRules.addedExcludedDomain).toBe('optout-co.de');
    expect(optOutRes.summary.excludedDomains).toContain('optout-co.de');
  });

  it('records positive replies and booked meetings in positiveExamples and stats without adding exclusions', async () => {
    const { prisma } = makePrisma({
      id: ICP_ID,
      name: 'Solar EPCs',
      version: 1,
      exclusions: [],
      companyAttributes: {},
    });
    const svc = new FeedbackLearningService(prisma);

    const res = await svc.recordFeedback(CTX, ICP_ID, {
      domain: 'rhein-epc.de',
      companyName: 'Rhein Solar EPC GmbH',
      industry: 'solar epc',
      outcome: 'booked_meeting',
    });

    expect(res.appliedRules.addedExcludedDomain).toBeNull();
    expect(res.summary.positiveExamples).toHaveLength(1);
    expect(res.summary.positiveExamples[0]).toMatchObject({
      domain: 'rhein-epc.de',
      outcome: 'booked_meeting',
    });
    expect(res.summary.stats.outcomeCounts.booked_meeting).toBe(1);
  });

  it('throws 404 NOT_FOUND when ICP does not exist', async () => {
    const { prisma } = makePrisma(null);
    const svc = new FeedbackLearningService(prisma);
    await expect(svc.getSummary(CTX, ICP_ID)).rejects.toBeInstanceOf(NotFoundException);
    await expect(
      svc.recordFeedback(CTX, ICP_ID, { domain: 'x.de', outcome: 'rejected', rejectionReason: 'wrong_role_peer' }),
    ).rejects.toBeInstanceOf(NotFoundException);
  });

  it('normalizes trailing dots and rejects pathological dot strings in linear time (CodeQL ReDoS fix)', async () => {
    const { prisma } = makePrisma({
      id: ICP_ID,
      name: 'Linear Domain Check',
      version: 1,
      exclusions: [],
      companyAttributes: {},
    });
    const svc = new FeedbackLearningService(prisma);
    const normalized = await svc.recordFeedback(CTX, ICP_ID, {
      domain: 'WWW.Solar-Peer.DE...',
      outcome: 'rejected',
      rejectionReason: 'wrong_role_peer',
    });
    expect(normalized.appliedRules.addedExcludedDomain).toBe('solar-peer.de');

    const pathological = await svc.recordFeedback(CTX, ICP_ID, {
      domain: `${'.'.repeat(5000)}a`,
      outcome: 'rejected',
      rejectionReason: 'wrong_role_peer',
    });
    expect(pathological.appliedRules.addedExcludedDomain).toBeNull();
  });

  describe('Wave 4 Pillar 5.3 — recordOutreachOutcome (Outreach Reply / Opportunity -> ICP calibration)', () => {
    const RUN_ID = '50000000-0000-4000-8000-000000000001';
    const RAW_REC_ID = '60000000-0000-4000-8000-000000000001';
    const OUTBOX_EVENT_ID = '70000000-0000-4000-8000-000000000001';

    function makeOutreachPrisma(opts: {
      icp?: MockIcpRow | null;
      lead?: {
        id: string;
        icpId: string;
        canonicalCompanyId: string;
        company: { id: string; name: string; domain: string | null; industry: string | null; country: string | null };
      } | null;
    }) {
      let storedIcp = opts.icp ? structuredClone(opts.icp) : null;
      const leadOutcomes: Array<Record<string, unknown>> = [];
      const outboxEvents: Array<Record<string, unknown>> = [];
      const episodes: Array<Record<string, unknown>> = [];
      const queryPerfUpserts: Array<Record<string, unknown>> = [];

      const tx = {
        $queryRaw: vi.fn(async () => (storedIcp ? [{ id: storedIcp.id }] : [])),
        icpDefinition: {
          findUnique: vi.fn(async () => (storedIcp ? structuredClone(storedIcp) : null)),
          update: vi.fn(
            async (args: { data: { companyAttributes: Record<string, unknown>; version: { increment: number } } }) => {
              if (!storedIcp) throw new Error('missing icp');
              storedIcp = {
                ...storedIcp,
                companyAttributes: structuredClone(args.data.companyAttributes),
                version: storedIcp.version + args.data.version.increment,
              };
              return structuredClone(storedIcp);
            },
          ),
        },
        lead: {
          findUnique: vi.fn(async () => (opts.lead ? structuredClone(opts.lead) : null)),
        },
        canonicalCompany: {
          findUnique: vi.fn(async () => (opts.lead ? structuredClone(opts.lead.company) : null)),
        },
        discoveryRun: {
          findFirst: vi.fn(async () => ({ id: RUN_ID })),
        },
        leadOutcome: {
          create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
            leadOutcomes.push(data);
            return { id: `lo-${leadOutcomes.length}` };
          }),
        },
        identityLink: {
          findFirst: vi.fn(async () => ({ rawRecordId: RAW_REC_ID })),
        },
        rawSourceRecord: {
          findUnique: vi.fn(async () => ({ sourceClass: 'public_intelligence' })),
        },
        icpQueryPerformance: {
          findUnique: vi.fn(async () => ({ samples: 2, accepted: 1, qualityEma: 0.5 })),
          upsert: vi.fn(async (args: Record<string, unknown>) => {
            queryPerfUpserts.push(args);
            return { id: 'qp-1' };
          }),
        },
        outboxEvent: {
          create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => {
            outboxEvents.push(data);
            return { eventId: OUTBOX_EVENT_ID };
          }),
        },
        memRunEpisode: {
          createMany: vi.fn(async ({ data }: { data: Array<Record<string, unknown>> }) => {
            episodes.push(...data);
            return { count: data.length };
          }),
        },
      };
      const prisma = {
        withWorkspace: vi.fn(async (_wsId: string, fn: (client: typeof tx) => Promise<unknown>) => fn(tx)),
      } as unknown as PrismaService;
      return { prisma, tx, getStoredIcp: () => storedIcp, leadOutcomes, outboxEvents, episodes, queryPerfUpserts };
    }

    it('records outreach_reply_positive, opportunity_created, opportunity_won, and outreach_hard_bounce with idempotent eventId and zero PII', async () => {
      const env = makeOutreachPrisma({
        icp: {
          id: ICP_ID,
          name: 'DE Solar Wholesalers',
          version: 1,
          exclusions: [],
          companyAttributes: {},
        },
        lead: {
          id: LEAD_ID,
          icpId: ICP_ID,
          canonicalCompanyId: COMPANY_ID,
          company: {
            id: COMPANY_ID,
            name: 'SonnenGroßhandel GmbH',
            domain: 'sonnen-grosshandel.de',
            industry: 'solar pv wholesale',
            country: 'DE',
          },
        },
      });
      const svc = new FeedbackLearningService(env.prisma);

      // 1. Lead-only lookup resolves icpId automatically
      const replyRes = await svc.recordOutreachOutcome(CTX, {
        leadId: LEAD_ID,
        eventType: 'outreach_reply_positive',
        eventId: 'saas-evt-reply-1',
        intent: 'quote_request',
        stage: 'QGO',
        note: '客户主动索取阶梯报价表',
      });
      expect(replyRes).toMatchObject({
        deduplicated: false,
        icpId: ICP_ID,
        leadId: LEAD_ID,
        canonicalCompanyId: COMPANY_ID,
        eventId: 'saas-evt-reply-1',
        eventType: 'outreach_reply_positive',
        icpVersion: 2,
        leadOutcomeId: 'lo-1',
        memoryRecorded: true,
      });
      expect(replyRes.calibration.scoreDeltaApplied).toBeGreaterThan(0);
      expect(replyRes.calibration.positiveSignals).toBe(1);
      expect(replyRes.calibration.replyPositiveCount).toBe(1);
      expect(env.leadOutcomes).toHaveLength(1);
      expect(env.leadOutcomes[0]).toMatchObject({
        relevance: 5,
        reasonCode: 'GOOD_FIT',
        source: 'customer',
      });
      expect(env.outboxEvents).toHaveLength(1);
      expect(env.outboxEvents[0]?.eventType).toBe('OutreachOutcomeRecorded');
      expect(env.episodes).toHaveLength(1);
      expect(env.queryPerfUpserts).toHaveLength(1);

      // 2. Duplicate eventId is cleanly idempotent (no version bump, no duplicate writes)
      const dupRes = await svc.recordOutreachOutcome(CTX, {
        leadId: LEAD_ID,
        eventType: 'outreach_reply_positive',
        eventId: 'saas-evt-reply-1',
      });
      expect(dupRes.deduplicated).toBe(true);
      expect(dupRes.icpVersion).toBe(2);
      expect(dupRes.calibration.scoreDeltaApplied).toBe(0);
      expect(env.leadOutcomes).toHaveLength(1);
      expect(env.outboxEvents).toHaveLength(1);

      // 3. opportunity_won increases positive calibration even more than reply
      const wonRes = await svc.recordOutreachOutcome(CTX, {
        icpId: ICP_ID,
        leadId: LEAD_ID,
        eventType: 'opportunity_won',
        eventId: 'saas-evt-won-1',
        stage: 'WON',
      });
      expect(wonRes.deduplicated).toBe(false);
      expect(wonRes.icpVersion).toBe(3);
      expect(wonRes.calibration.opportunityWonCount).toBe(1);
      expect(wonRes.calibration.scoreDeltaApplied).toBeGreaterThan(replyRes.calibration.scoreDeltaApplied);

      // 4. outreach_hard_bounce applies negative delta without excluding the domain as a peer
      const bounceRes = await svc.recordOutreachOutcome(CTX, {
        icpId: ICP_ID,
        leadId: LEAD_ID,
        eventType: 'outreach_hard_bounce',
        eventId: 'saas-evt-bounce-1',
      });
      expect(bounceRes.calibration.hardBounceCount).toBe(1);
      expect(bounceRes.calibration.negativeSignals).toBe(1);
      expect(bounceRes.calibration.scoreDeltaApplied).toBeLessThan(0);

      // Verify zero personal PII in stored companyAttributes
      const attrs = env.getStoredIcp()?.companyAttributes as Record<string, unknown>;
      expect(attrs.outreach_outcome_calibration).toBeDefined();
      expect(attrs.fit_positive_examples).toBeDefined();
      expect(JSON.stringify(attrs)).not.toContain('@');
    });

    it('rejects missing identifiers, raw email PII in header fields, missing ICP/lead, and lead/ICP mismatch', async () => {
      const env = makeOutreachPrisma({
        icp: {
          id: ICP_ID,
          name: 'Test ICP',
          version: 1,
          exclusions: [],
          companyAttributes: {},
        },
        lead: {
          id: LEAD_ID,
          icpId: '99999999-0000-4000-8000-000000000009',
          canonicalCompanyId: COMPANY_ID,
          company: {
            id: COMPANY_ID,
            name: 'Mismatch Co',
            domain: 'mismatch.de',
            industry: 'solar',
            country: 'DE',
          },
        },
      });
      const svc = new FeedbackLearningService(env.prisma);

      await expect(
        svc.recordOutreachOutcome(CTX, { eventId: 'evt-no-ref', eventType: 'outreach_reply_positive' }),
      ).rejects.toBeInstanceOf(BadRequestException);

      await expect(
        svc.recordOutreachOutcome(CTX, {
          icpId: ICP_ID,
          eventId: 'evt-email-domain',
          eventType: 'outreach_reply_positive',
          companyDomain: 'hans@buyer.de',
        }),
      ).rejects.toBeInstanceOf(BadRequestException);

      await expect(
        svc.recordOutreachOutcome(CTX, {
          icpId: ICP_ID,
          leadId: LEAD_ID,
          eventId: 'evt-mismatch',
          eventType: 'opportunity_created',
        }),
      ).rejects.toBeInstanceOf(ConflictException);

      const missingEnv = makeOutreachPrisma({ icp: null, lead: null });
      const missingSvc = new FeedbackLearningService(missingEnv.prisma);
      await expect(
        missingSvc.recordOutreachOutcome(CTX, {
          icpId: ICP_ID,
          eventId: 'evt-missing',
          eventType: 'outreach_reply_positive',
        }),
      ).rejects.toBeInstanceOf(NotFoundException);
    });
  });
});
