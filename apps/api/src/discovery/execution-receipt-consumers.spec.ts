import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { RequestContext } from '../auth/request-context';
import type { DurableExecutionReceipt } from '../durable-results/durable-execution-receipt';
import type { EmailVerifyContext, ExecutionContext } from './provider-contract';
import {
  MAX_CONTACT_DISCOVERY_ADAPTERS,
  MAX_CONTACTS_PER_DISCOVERY_ADAPTER,
  MAX_EMAIL_VERIFY_PHYSICAL_CALLS_PER_TARGET,
} from './email-guess-targets';

const mocks = vi.hoisted(() => ({
  persistDiscoveredContacts: vi.fn(),
  persistGuessedEmail: vi.fn(),
  applyDomainAckConsumerTransactions: vi.fn(),
}));

vi.mock('./contact-persist', () => ({
  persistDiscoveredContacts: mocks.persistDiscoveredContacts,
}));
vi.mock('./email-guess-persist', () => ({
  persistGuessedEmail: mocks.persistGuessedEmail,
}));
vi.mock('../durable-results/domain-ack-consumer-bindings', () => ({
  applyDomainAckConsumerTransactions: mocks.applyDomainAckConsumerTransactions,
}));

import { DiscoveryService } from './discovery.service';
import { BudgetOperationReplayError } from '../tools/budget-store';

const WORKSPACE_ID = '11111111-1111-4111-8111-111111111111';
const COMPANY_ID = '22222222-2222-4222-8222-222222222222';
const CONTACT_ID = '33333333-3333-4333-8333-333333333333';
const POINT_ID = '44444444-4444-4444-8444-444444444444';
const AUTHORITY_ID = '55555555-5555-4555-8555-555555555555';
const CTX: RequestContext = {
  workspaceId: WORKSPACE_ID,
  userId: 'receipt-consumer-test',
  roles: [],
};
const CONTACT_DISCOVERY_OPTIONS = Object.freeze({
  lawfulBasis: Object.freeze({
    basis: 'legitimate_interest' as const,
    ref: 'LIA-42',
  }),
});

function receipt(
  operationId: string,
  resultSchema: string,
  digestCharacter: string,
): DurableExecutionReceipt {
  return Object.freeze({
    schemaVersion: 'durable-execution-receipt/v1',
    scopeKey: WORKSPACE_ID,
    authorityId: AUTHORITY_ID,
    accountId: '66666666-6666-4666-8666-666666666666',
    operationId,
    operationKey: `receipt-consumer:${operationId}`,
    resultStrategy: 'typed_projection',
    resultSchema,
    resultDigest: digestCharacter.repeat(64),
    artifactId: null,
    usage: {
      currency: 'USD', unit: 'microusd', callCount: 1,
      upperBoundMicrousd: '10000',
    },
    costBasis: 'estimated_upper_bound',
  });
}

const TOOL_RECEIPT = receipt(
  '77777777-7777-4777-8777-777777777777',
  'crawl4ai-fetch/v1',
  'a',
);
const MODEL_RECEIPT = receipt(
  '88888888-8888-4888-8888-888888888888',
  'contact-decision-makers/v1',
  'b',
);
const SMTP_RECEIPT = receipt(
  '99999999-9999-4999-8999-999999999999',
  'smtp-rcpt-probe/v1',
  'c',
);

function authority(accountKey: string) {
  return {
    consumeWorkspaceGrant: vi.fn(async () => ({
      authorityId: AUTHORITY_ID,
      replay: false,
      scopeKey: WORKSPACE_ID,
      accountKey,
      purpose: 'test',
      subjectType: 'test',
      subjectId: COMPANY_ID,
      requestSha256: 'd'.repeat(64),
    })),
  };
}

function budgetStore() {
  return {
    attestAuthorized: vi.fn(async () => undefined),
    status: vi.fn(async () => ({ exhausted: false, open: true })),
  };
}

describe('actual discovery receipt consumers', () => {
  beforeEach(() => {
    mocks.persistDiscoveredContacts.mockReset();
    mocks.persistDiscoveredContacts.mockResolvedValue({
      created: 1,
      merged: 0,
      skippedSuppressed: 0,
      skippedInvalid: 0,
    });
    mocks.persistGuessedEmail.mockReset();
    mocks.persistGuessedEmail.mockResolvedValue({
      persisted: true,
      email: 'hans.herold@acme.example',
      status: 'VALID',
    });
    mocks.applyDomainAckConsumerTransactions.mockReset();
    mocks.applyDomainAckConsumerTransactions.mockImplementation(async (input: {
      transaction: unknown;
      apply: (transaction: unknown) => Promise<unknown>;
      acknowledgements: Array<{ producerId: string }>;
    }) => ({
      status: 'APPLIED',
      acknowledgements: input.acknowledgements.map(({ producerId }) => ({
        producerId,
        status: 'APPLIED',
      })),
      value: await input.apply(input.transaction),
    }));
  });

  it('rejects contact discovery without a lawful basis before grant, DB, or provider work', async () => {
    const consumeWorkspaceGrant = vi.fn();
    const withWorkspace = vi.fn();
    const routeContactDiscovery = vi.fn();
    const service = new DiscoveryService(
      { withWorkspace } as never,
      { routeContactDiscovery } as never,
      { consumeWorkspaceGrant } as never,
      budgetStore() as never,
    );

    await expect(service.discoverContacts(CTX, COMPANY_ID, undefined, 'grant'))
      .rejects.toMatchObject({
        response: {
          error: {
            code: 'CONTACT_DISCOVERY_LAWFUL_BASIS_REQUIRED',
          },
        },
        status: 403,
      });
    expect(consumeWorkspaceGrant).not.toHaveBeenCalled();
    expect(withWorkspace).not.toHaveBeenCalled();
    expect(routeContactDiscovery).not.toHaveBeenCalled();
  });

  it('captures contact Tool and Model receipts and ACKs the exact contact persistence transaction', async () => {
    const company = {
      id: COMPANY_ID,
      name: 'Acme GmbH',
      domain: 'acme.example',
      country: 'DE',
      status: 'NEW',
      dedupeKey: 'd:acme.example',
    };
    const adapter = {
      key: 'decision_maker',
      discoverContacts: vi.fn(async (
        _company: unknown,
        executionContext: ExecutionContext,
      ) => {
        executionContext.onDurableReceipt?.('crawl4ai.fetch', TOOL_RECEIPT);
        executionContext.onDurableReceipt?.(
          'contact.find_decision_makers',
          MODEL_RECEIPT,
        );
        return {
          contacts: [{
            externalId: 'public-source-1',
            fullName: 'Named Person',
            personalData: true,
            sourcePage: 'https://acme.example/impressum',
          }],
          costCents: 2,
        };
      }),
    };
    const tx = {
      $queryRaw: vi.fn(async () => [{ locked: true }]),
      canonicalCompany: {
        findUnique: vi.fn(async () => company),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      canonicalContact: {
        findMany: vi.fn(async () => []),
      },
      usageLedger: { create: vi.fn(async () => ({})) },
      fieldEvidence: { findMany: vi.fn(async () => []) },
      suppressionRecord: { findMany: vi.fn(async () => []) },
      personalDataAccessAudit: { create: vi.fn(async () => ({})) },
    };
    const prisma = {
      withWorkspace: vi.fn(async (
        _workspaceId: string,
        callback: (transaction: typeof tx) => Promise<unknown>,
      ) => callback(tx)),
    };
    const service = new DiscoveryService(
      prisma as never,
      { routeContactDiscovery: vi.fn(async () => [adapter]) } as never,
      authority('contact-discovery-account') as never,
      budgetStore() as never,
    );

    await service.discoverContacts(CTX, COMPANY_ID, CONTACT_DISCOVERY_OPTIONS);

    expect(mocks.applyDomainAckConsumerTransactions).toHaveBeenCalledOnce();
    const acknowledgementInput = mocks.applyDomainAckConsumerTransactions.mock.calls[0]?.[0];
    expect(acknowledgementInput).toMatchObject({
      transaction: tx,
      acknowledgements: [
        { producerId: 'crawl4ai.fetch', receipt: TOOL_RECEIPT },
        { producerId: 'contact.find_decision_makers', receipt: MODEL_RECEIPT },
      ],
    });
    expect(mocks.persistDiscoveredContacts).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({
        adapterKey: 'decision_maker',
        lawfulBasis: expect.objectContaining({
          basis: 'legitimate_interest',
          ref: 'LIA-42',
          recordedBy: CTX.userId,
          recordedAt: expect.any(String),
        }),
      }),
    );
    expect(adapter.discoverContacts).toHaveBeenCalledWith(
      expect.any(Object),
      expect.objectContaining({
        lawfulBasis: expect.objectContaining({
          basis: 'legitimate_interest',
          ref: 'LIA-42',
          recordedBy: CTX.userId,
          recordedAt: expect.any(String),
        }),
        // G3 5.5：subject-bound 工件工具（crawl4ai.fetch/http.get）需要公司主体，缺了会被
        // Broker 静默持有——此处锁定 core 必须把公司主体交给每个联系人适配器。
        artifactSubject: { subjectType: 'company', subjectId: COMPANY_ID },
      }),
      expect.objectContaining({
        targetRoles: expect.any(Array),
      }),
    );
    expect(tx.usageLedger.create).toHaveBeenCalledOnce();

    mocks.applyDomainAckConsumerTransactions.mockImplementationOnce(
      async (input: {
        transaction: unknown;
        readback: (transaction: unknown) => Promise<unknown>;
        acknowledgements: Array<{ producerId: string }>;
      }) => ({
        status: 'REPLAYED',
        acknowledgements: input.acknowledgements.map(({ producerId }) => ({
          producerId,
          status: 'REPLAYED',
        })),
        value: await input.readback(input.transaction),
      }),
    );
    await expect(service.discoverContacts(CTX, COMPANY_ID, CONTACT_DISCOVERY_OPTIONS)).resolves.toEqual({
      contacts: [],
      skippedSuppressed: 0,
      skippedInvalid: 0,
    });
    expect(mocks.persistDiscoveredContacts).toHaveBeenCalledOnce();

    adapter.discoverContacts.mockImplementationOnce(async () => ({
      contacts: [],
      costCents: 0,
      diagnostics: { social_fetches: 2, social_blocked: 1 },
    }));
    await expect(service.discoverContacts(CTX, COMPANY_ID, CONTACT_DISCOVERY_OPTIONS)).resolves.toMatchObject({
      diagnostics: { social_fetches: 2, social_blocked: 1 },
    });

    adapter.discoverContacts.mockImplementationOnce(async (
      _company: unknown,
      executionContext: ExecutionContext,
    ) => {
      executionContext.onDurableReceipt?.('unexpected.tool', TOOL_RECEIPT);
      return { contacts: [], costCents: 0 };
    });
    await expect(service.discoverContacts(CTX, COMPANY_ID, CONTACT_DISCOVERY_OPTIONS)).rejects.toThrow(
      'DOMAIN_ACK_CONSUMER_BINDING_MISSING',
    );
  });

  it('absorbs a remnant replay row from one adapter and keeps the others working', async () => {
    const company = {
      id: COMPANY_ID,
      name: 'Acme GmbH',
      domain: 'acme.example',
      country: 'DE',
      status: 'NEW',
      dedupeKey: 'd:acme.example',
    };
    const remnantAdapter = {
      key: 'decision_maker',
      discoverContacts: vi.fn(async () => {
        throw new BudgetOperationReplayError('deadbeef', 'remnant');
      }),
    };
    const survivorAdapter = {
      key: 'public_web',
      discoverContacts: vi.fn(async () => ({
        contacts: [{
          externalId: 'public-source-1',
          fullName: 'Named Person',
          personalData: true,
          sourcePage: 'https://acme.example/kontakt',
        }],
        costCents: 0,
      })),
    };
    const tx = {
      $queryRaw: vi.fn(async () => [{ locked: true }]),
      canonicalCompany: { findUnique: vi.fn(async () => company) },
      suppressionRecord: { findMany: vi.fn(async () => []) },
      canonicalContact: { findMany: vi.fn(async () => []) },
      usageLedger: { create: vi.fn(async () => ({})) },
      fieldEvidence: { findMany: vi.fn(async () => []) },
      personalDataAccessAudit: { create: vi.fn(async () => ({})) },
    };
    const prisma = {
      withWorkspace: vi.fn(async (
        _workspaceId: string,
        callback: (transaction: typeof tx) => Promise<unknown>,
      ) => callback(tx)),
    };
    const service = new DiscoveryService(
      prisma as never,
      { routeContactDiscovery: vi.fn(async () => [remnantAdapter, survivorAdapter]) } as never,
      authority('contact-discovery-account') as never,
      budgetStore() as never,
    );

    await expect(service.discoverContacts(CTX, COMPANY_ID, CONTACT_DISCOVERY_OPTIONS)).resolves.toMatchObject({
      skippedSuppressed: 0,
    });
    expect(survivorAdapter.discoverContacts).toHaveBeenCalledOnce();
    expect(mocks.persistDiscoveredContacts).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ adapterKey: 'public_web' }),
    );

    remnantAdapter.discoverContacts.mockImplementationOnce(async () => {
      throw new BudgetOperationReplayError('feedface', 'live');
    });
    await expect(service.discoverContacts(CTX, COMPANY_ID, CONTACT_DISCOVERY_OPTIONS)).rejects.toThrow(
      'budget operation already exists without a durable result',
    );
  });

  it('rejects an over-cap contact adapter fan-out before any adapter can make a physical call', async () => {
    const discoverContacts = vi.fn();
    const adapter = { key: 'decision_maker', discoverContacts };
    const company = {
      id: COMPANY_ID,
      name: 'Acme GmbH',
      domain: 'acme.example',
      country: 'DE',
      status: 'NEW',
      dedupeKey: 'd:acme.example',
    };
    const tx = {
      $queryRaw: vi.fn(async () => [{ locked: true }]),
      canonicalCompany: { findUnique: vi.fn(async () => company) },
      fieldEvidence: { findMany: vi.fn(async () => []) },
      suppressionRecord: { findMany: vi.fn(async () => []) },
    };
    const service = new DiscoveryService(
      { withWorkspace: async (_workspaceId: string, callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx) } as never,
      {
        routeContactDiscovery: vi.fn(async () =>
          Array.from({ length: MAX_CONTACT_DISCOVERY_ADAPTERS + 1 }, () => adapter),
        ),
      } as never,
      authority('over-cap-contact-adapters') as never,
      budgetStore() as never,
    );

    await expect(service.discoverContacts(CTX, COMPANY_ID, CONTACT_DISCOVERY_OPTIONS)).rejects.toMatchObject({
      response: { error: { code: 'EXECUTION_BUDGET_ENVELOPE_EXCEEDED' } },
    });
    expect(discoverContacts).not.toHaveBeenCalled();
    expect(mocks.persistDiscoveredContacts).not.toHaveBeenCalled();
  });

  it('rejects an adapter result above 25 contacts before any contact persistence', async () => {
    const discoverContacts = vi.fn(async () => ({
      contacts: Array.from({ length: MAX_CONTACTS_PER_DISCOVERY_ADAPTER + 1 }, (_, index) => ({
        externalId: `over-cap-${index}`,
        fullName: `Person ${index}`,
        personalData: true,
      })),
      costCents: 0,
    }));
    const company = {
      id: COMPANY_ID,
      name: 'Acme GmbH',
      domain: 'acme.example',
      country: 'DE',
      status: 'NEW',
      dedupeKey: 'd:acme.example',
    };
    const tx = {
      $queryRaw: vi.fn(async () => [{ locked: true }]),
      canonicalCompany: { findUnique: vi.fn(async () => company) },
      fieldEvidence: { findMany: vi.fn(async () => []) },
      suppressionRecord: { findMany: vi.fn(async () => []) },
    };
    const service = new DiscoveryService(
      { withWorkspace: async (_workspaceId: string, callback: (transaction: typeof tx) => Promise<unknown>) => callback(tx) } as never,
      { routeContactDiscovery: vi.fn(async () => [{ key: 'decision_maker', discoverContacts }]) } as never,
      authority('over-cap-contact-result') as never,
      budgetStore() as never,
    );

    await expect(service.discoverContacts(CTX, COMPANY_ID, CONTACT_DISCOVERY_OPTIONS)).rejects.toMatchObject({
      response: { error: { code: 'EXECUTION_BUDGET_ENVELOPE_EXCEEDED' } },
    });
    expect(discoverContacts).toHaveBeenCalledOnce();
    expect(mocks.persistDiscoveredContacts).not.toHaveBeenCalled();
  });

  it('captures smtp.rcpt_probe and ACKs the exact ContactPoint verdict writes transaction', async () => {
    const company = {
      id: COMPANY_ID,
      name: 'Acme GmbH',
      domain: 'acme.example',
      status: 'ENRICHED',
      dedupeKey: 'd:acme.example',
      attributes: {},
    };
    const point = {
      id: POINT_ID,
      workspaceId: WORKSPACE_ID,
      contactId: CONTACT_ID,
      type: 'email',
      value: 'info@acme.example',
      status: 'UNVERIFIED',
      verifiedAt: null,
      contact: { company },
    };
    const update = vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
      ...point,
      ...data,
    }));
    const tx = {
      $queryRaw: vi.fn(async () => [{ locked: true }]),
      contactPoint: {
        findUnique: vi.fn(async () => point),
        update,
      },
      canonicalContact: {
        findUnique: vi.fn(async () => ({
          id: CONTACT_ID,
          fullName: 'Info Desk',
          company,
        })),
      },
      canonicalCompany: {
        update: vi.fn(async () => company),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      suppressionRecord: { findMany: vi.fn(async () => []) },
      fieldEvidence: { create: vi.fn(async () => ({})) },
      personalDataAccessAudit: { create: vi.fn(async () => ({})) },
      contactPointVerificationEvent: {
        findUnique: vi.fn(async () => null),
        count: vi.fn(async () => 0),
        create: vi.fn(async () => ({ id: 'event-3' })),
      },
      $executeRawUnsafe: vi.fn(async () => 1),
    };
    const prisma = {
      withWorkspace: vi.fn(async (
        _workspaceId: string,
        callback: (transaction: typeof tx) => Promise<unknown>,
      ) => callback(tx)),
    };
    const verifyEmail = vi.fn(async (
      _email: string,
      verifyContext?: EmailVerifyContext,
    ) => {
      const receiptContext = verifyContext as EmailVerifyContext & {
        onDurableReceipt?: (
          producerId: string,
          durableReceipt: DurableExecutionReceipt,
        ) => void;
      };
      receiptContext.onDurableReceipt?.('smtp.rcpt_probe', SMTP_RECEIPT);
      return { status: 'VALID' as const, detail: 'smtp_accepted:250', costCents: 0 };
    });
    const service = new DiscoveryService(
      prisma as never,
      {
        routeEmailVerification: vi.fn(async () => [{
          key: 'smtp_self',
          verifyEmail,
        }]),
      } as never,
      authority('email-verification-account') as never,
      budgetStore() as never,
    );

    await service.verifyContactPoint(CTX, POINT_ID);

    expect(MAX_EMAIL_VERIFY_PHYSICAL_CALLS_PER_TARGET).toBe(1);
    expect(verifyEmail).toHaveBeenCalledOnce();

    expect(mocks.applyDomainAckConsumerTransactions).toHaveBeenCalledOnce();
    expect(mocks.applyDomainAckConsumerTransactions.mock.calls[0]?.[0]).toMatchObject({
      transaction: tx,
      acknowledgements: [{
        producerId: 'smtp.rcpt_probe',
        receipt: SMTP_RECEIPT,
      }],
    });
    expect(update).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: 'VALID' }),
    }));

    mocks.applyDomainAckConsumerTransactions.mockImplementationOnce(
      async (input: {
        transaction: unknown;
        readback: (transaction: unknown) => Promise<unknown>;
        acknowledgements: Array<{ producerId: string }>;
      }) => ({
        status: 'REPLAYED',
        acknowledgements: input.acknowledgements.map(({ producerId }) => ({
          producerId,
          status: 'REPLAYED',
        })),
        value: await input.readback(input.transaction),
      }),
    );
    await expect(service.verifyContactPoint(CTX, POINT_ID)).resolves.toMatchObject({
      verification: { status: 'VALID' },
    });
    expect(update).toHaveBeenCalledOnce();

    verifyEmail.mockImplementationOnce(async (
      _email: string,
      verifyContext?: EmailVerifyContext,
    ) => {
      verifyContext?.onDurableReceipt?.('unexpected.tool', SMTP_RECEIPT);
      return { status: 'VALID' as const, costCents: 0 };
    });
    await expect(service.verifyContactPoint(CTX, POINT_ID)).rejects.toThrow(
      'DOMAIN_ACK_CONSUMER_BINDING_MISSING',
    );
  });

  it('carries every guessed-email SMTP receipt into the exact guessed ContactPoint transaction', async () => {
    const company = {
      id: COMPANY_ID,
      name: 'Acme GmbH',
      domain: 'acme.example',
      status: 'ENRICHED',
      dedupeKey: 'd:acme.example',
      attributes: {},
    };
    const contact = {
      id: CONTACT_ID,
      contactId: CONTACT_ID,
      companyId: COMPANY_ID,
      fullName: 'Hans Herold',
      title: 'Managing Director',
      contactPoints: [],
      company,
    };
    const tx = {
      $queryRaw: vi.fn(async () => [{ locked: true }]),
      canonicalCompany: {
        findUnique: vi.fn(async () => company),
        updateMany: vi.fn(async () => ({ count: 0 })),
      },
      canonicalContact: {
        findMany: vi.fn(async () => [contact]),
        findUnique: vi.fn(async () => contact),
      },
      suppressionRecord: { findMany: vi.fn(async () => []) },
      personalDataAccessAudit: { create: vi.fn(async () => ({})) },
    };
    const prisma = {
      withWorkspace: vi.fn(async (
        _workspaceId: string,
        callback: (transaction: typeof tx) => Promise<unknown>,
      ) => callback(tx)),
    };
    const verifyEmail = vi.fn(async (
      _email: string,
      verifyContext?: EmailVerifyContext,
    ) => {
      verifyContext?.onDurableReceipt?.('smtp.rcpt_probe', SMTP_RECEIPT);
      return {
        status: 'VALID' as const,
        detail: 'smtp_accepted:250',
        costCents: 0,
      };
    });
    const service = new DiscoveryService(
      prisma as never,
      {
        routeEmailVerification: vi.fn(async () => [{
          key: 'smtp_self',
          verifyEmail,
        }]),
      } as never,
      authority('email-guess-account') as never,
      budgetStore() as never,
    );

    await expect(service.guessEmailsForCompany(CTX, COMPANY_ID, {
      lawfulBasis: { basis: 'legitimate_interest', ref: 'LIA-test' },
      maxContacts: 1,
      maxProbe: 1,
    })).resolves.toMatchObject({ persisted: 1, verified: 1 });

    const acknowledgement = mocks.applyDomainAckConsumerTransactions.mock.calls
      .find((call) => call[0]?.acknowledgements?.[0]?.producerId === 'smtp.rcpt_probe')?.[0];
    expect(acknowledgement).toMatchObject({
      transaction: tx,
      acknowledgements: [{
        producerId: 'smtp.rcpt_probe',
        receipt: SMTP_RECEIPT,
      }],
    });
    expect(mocks.persistGuessedEmail).toHaveBeenCalledWith(
      tx,
      expect.objectContaining({ contactId: CONTACT_ID }),
    );
  });
});
