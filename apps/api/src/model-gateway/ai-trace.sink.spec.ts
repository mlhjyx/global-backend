import { describe, expect, it, vi } from 'vitest';
import { AiTraceSink } from './ai-trace.sink';
import type { PrismaService } from '../prisma/prisma.service';

describe('AiTraceSink', () => {
  it('persists the ledger operation and budget disposition of a failed call in ai_trace.meta (D13)', async () => {
    const aiTraceCreate = vi.fn(async () => ({ id: 'trace-d13' }));
    const prisma = {
      withWorkspace: vi.fn(async (_workspaceId: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({ aiTrace: { create: aiTraceCreate }, usageLedger: { create: vi.fn() } }),
      ),
    } as unknown as PrismaService;

    new AiTraceSink(prisma).record({
      workspaceId: '00000000-0000-0000-0000-000000000001',
      task: 'discovery.extract_company',
      op: 'generateStructured',
      provider: 'gateway',
      model: 'deepseek-v4-pro',
      status: 'ERROR',
      errorMessage: 'ProviderTransportError:CHAT_COMPLETIONS_STREAM_UPSTREAM_ERROR',
      latencyMs: 31_527,
      budgetOperationId: '7d5e8f1a-2b3c-4d5e-8f90-a1b2c3d4e5f6',
      budgetDisposition: 'RELEASED_DEFINITE_FAILURE',
    });

    await vi.waitFor(() => expect(aiTraceCreate).toHaveBeenCalledTimes(1));
    expect(aiTraceCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        meta: {
          budgetOperationId: '7d5e8f1a-2b3c-4d5e-8f90-a1b2c3d4e5f6',
          budgetDisposition: 'RELEASED_DEFINITE_FAILURE',
        },
      }),
    });
  });

  it('persists a Site Builder execution policy snapshot in ai_trace.meta', async () => {
    const aiTraceCreate = vi.fn(async () => ({ id: 'trace-1' }));
    const usageLedgerCreate = vi.fn(async () => ({}));
    const prisma = {
      withWorkspace: vi.fn(async (_workspaceId: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          aiTrace: { create: aiTraceCreate },
          usageLedger: { create: usageLedgerCreate },
        }),
      ),
    } as unknown as PrismaService;
    const sink = new AiTraceSink(prisma);

    sink.record({
      workspaceId: '00000000-0000-0000-0000-000000000001',
      task: 'site_builder.copy',
      op: 'generateStructured',
      provider: 'new-api',
      model: 'claude-sonnet-5',
      status: 'OK',
      latencyMs: 12,
      modelPolicy: {
        policyVersion: 'site-builder-model-policy/v1',
        profile: 'copy.premium',
        routeState: 'currentRoute',
        lifecycle: 'active',
        source: 'registry',
        dataPolicy: {
          transport: 'new_api_only',
          region: 'gateway_controlled',
          personalData: 'forbidden',
          dataScope: 'company_facts_only',
        },
        maxCostCents: 20,
        route: { primary: 'deepseek-v4-pro', fallbacks: ['glm-5.2'] },
        fallbackIndex: 1,
      },
    });

    await vi.waitFor(() => expect(aiTraceCreate).toHaveBeenCalledTimes(1));
    expect(aiTraceCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        meta: {
          modelPolicy: expect.objectContaining({
            profile: 'copy.premium',
            fallbackIndex: 1,
            route: { primary: 'deepseek-v4-pro', fallbacks: ['glm-5.2'] },
          }),
        },
      }),
    });
  });

  it('records a charged failed attempt once: its token estimate reaches the ledger exactly one row (1b)', async () => {
    const aiTraceCreate = vi.fn(async () => ({ id: 'trace-error-1' }));
    const usageLedgerCreate = vi.fn(async () => ({}));
    const prisma = {
      withWorkspace: vi.fn(async (_workspaceId: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          aiTrace: { create: aiTraceCreate },
          usageLedger: { create: usageLedgerCreate },
        }),
      ),
    } as unknown as PrismaService;
    const sink = new AiTraceSink(prisma);

    sink.record({
      workspaceId: '00000000-0000-0000-0000-000000000001',
      task: 'site_builder.brand_profile',
      op: 'generateStructured',
      provider: 'new-api',
      model: 'gpt-5.6-terra',
      status: 'ERROR',
      errorMessage: 'task output hard gate rejected',
      latencyMs: 12,
      inputTokens: 7,
      outputTokens: 3,
    });

    await vi.waitFor(() => expect(aiTraceCreate).toHaveBeenCalledTimes(1));
    expect(aiTraceCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        status: 'ERROR',
        inputTokens: 7,
        outputTokens: 3,
      }),
    });
    // The hard gate rejected the output after the provider ran (charged via
    // settle): exactly ONE ledger row carries the spend, no second copy.
    expect(usageLedgerCreate).toHaveBeenCalledTimes(1);
    expect(usageLedgerCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        quantity: 10,
        costUsd: 0.00001,
        meta: expect.objectContaining({ costSource: 'token_estimate', status: 'ERROR' }),
      }),
    });
  });

  it('names a substitute model and keeps the requested model beside it (D14)', async () => {
    const aiTraceCreate = vi.fn(async () => ({ id: 'trace-substitute-1' }));
    const usageLedgerCreate = vi.fn(async () => ({}));
    const prisma = {
      withWorkspace: vi.fn(async (_workspaceId: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          aiTrace: { create: aiTraceCreate },
          usageLedger: { create: usageLedgerCreate },
        }),
      ),
    } as unknown as PrismaService;
    const sink = new AiTraceSink(prisma);

    sink.record({
      workspaceId: '00000000-0000-0000-0000-000000000001',
      task: 'discovery.qualify_fit',
      op: 'generateStructured',
      provider: 'gateway',
      model: 'deepseek-v4-flash',
      status: 'OK',
      latencyMs: 12,
      inputTokens: 7,
      outputTokens: 3,
      runId: '40000000-0000-4000-8000-000000000001',
      modelSubstitution: {
        requestedModel: 'deepseek-v4-pro',
        substituteModels: ['deepseek-v4-flash'],
      },
    });

    await vi.waitFor(() => expect(usageLedgerCreate).toHaveBeenCalledTimes(1));
    expect(aiTraceCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        model: 'deepseek-v4-flash',
        meta: {
          requestedModel: 'deepseek-v4-pro',
          modelSubstituted: true,
          substituteModels: ['deepseek-v4-flash'],
        },
      }),
    });
    expect(usageLedgerCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        // The gateway reported no cost: the ledger carries the microUSD token-based
        // upper-bound estimate (eliminating the legacy $0.01 floor inflation).
        costUsd: 0.00001,
        meta: {
          task: 'discovery.qualify_fit',
          model: 'deepseek-v4-flash',
          requestedModel: 'deepseek-v4-pro',
          modelSubstituted: true,
          substituteModels: ['deepseek-v4-flash'],
          costSource: 'token_estimate',
          runId: '40000000-0000-4000-8000-000000000001',
        },
      }),
    });
  });

  it('records the token estimate of a charged failed call so its spend stays visible (1b)', async () => {
    const aiTraceCreate = vi.fn(async () => ({ id: 'trace-error-1' }));
    const usageLedgerCreate = vi.fn(async () => ({}));
    const prisma = {
      withWorkspace: vi.fn(async (_workspaceId: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          aiTrace: { create: aiTraceCreate },
          usageLedger: { create: usageLedgerCreate },
        }),
      ),
    } as unknown as PrismaService;

    new AiTraceSink(prisma).record({
      workspaceId: '00000000-0000-0000-0000-000000000001',
      task: 'discovery.extract_company',
      op: 'generateStructured',
      provider: 'gateway',
      model: 'deepseek-v4-pro',
      status: 'ERROR',
      errorMessage: 'ProviderOutputError',
      latencyMs: 4000,
      inputTokens: 600_000,
      outputTokens: 400_000,
      runId: '40000000-0000-4000-8000-000000000001',
    });

    await vi.waitFor(() => expect(usageLedgerCreate).toHaveBeenCalledTimes(1));
    expect(usageLedgerCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        // Settled ProviderOutputError: the gateway charged this call and the
        // ledger must carry its upper-bound estimate (cost-dimension rework).
        quantity: 1_000_000,
        costUsd: 1,
        meta: expect.objectContaining({
          costSource: 'token_estimate',
          status: 'ERROR',
          runId: '40000000-0000-4000-8000-000000000001',
        }),
      }),
    });
  });

  it('does not record spend for a released budget operation (D13 release)', async () => {
    const aiTraceCreate = vi.fn(async () => ({ id: 'trace-released-1' }));
    const usageLedgerCreate = vi.fn(async () => ({}));
    const prisma = {
      withWorkspace: vi.fn(async (_workspaceId: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          aiTrace: { create: aiTraceCreate },
          usageLedger: { create: usageLedgerCreate },
        }),
      ),
    } as unknown as PrismaService;

    new AiTraceSink(prisma).record({
      workspaceId: '00000000-0000-0000-0000-000000000001',
      task: 'discovery.extract_company',
      op: 'generateStructured',
      provider: 'gateway',
      model: 'deepseek-v4-pro',
      status: 'ERROR',
      errorMessage: 'ProviderTransportError',
      latencyMs: 50,
      inputTokens: 500,
      outputTokens: 0,
      budgetOperationId: '7d5e8f1a-2b3c-4d5e-8f90-a1b2c3d4e5f6',
      budgetDisposition: 'RELEASED_DEFINITE_FAILURE',
    });

    await vi.waitFor(() => expect(aiTraceCreate).toHaveBeenCalledTimes(1));
    expect(usageLedgerCreate).not.toHaveBeenCalled();
  });

  it('marks an answer whose identity the upstream never stated (D14)', async () => {
    const aiTraceCreate = vi.fn(async () => ({ id: 'trace-unproven-1' }));
    const usageLedgerCreate = vi.fn(async () => ({}));
    const prisma = {
      withWorkspace: vi.fn(async (_workspaceId: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          aiTrace: { create: aiTraceCreate },
          usageLedger: { create: usageLedgerCreate },
        }),
      ),
    } as unknown as PrismaService;
    const sink = new AiTraceSink(prisma);

    sink.record({
      workspaceId: '00000000-0000-0000-0000-000000000001',
      task: 'discovery.qualify_fit',
      op: 'generateStructured',
      provider: 'gateway',
      model: 'deepseek-v4-pro',
      status: 'OK',
      latencyMs: 12,
      inputTokens: 7,
      outputTokens: 3,
      modelIdentityUnproven: true,
    });

    await vi.waitFor(() => expect(usageLedgerCreate).toHaveBeenCalledTimes(1));
    expect(aiTraceCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        model: 'deepseek-v4-pro',
        meta: { modelIdentityUnproven: true },
      }),
    });
    expect(usageLedgerCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        costUsd: 0.00001,
        meta: {
          task: 'discovery.qualify_fit',
          model: 'deepseek-v4-pro',
          modelIdentityUnproven: true,
          costSource: 'token_estimate',
        },
      }),
    });
  });

  it('writes no substitution marker for an exact identity', async () => {
    const aiTraceCreate = vi.fn(async () => ({ id: 'trace-exact-1' }));
    const usageLedgerCreate = vi.fn(async () => ({}));
    const prisma = {
      withWorkspace: vi.fn(async (_workspaceId: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          aiTrace: { create: aiTraceCreate },
          usageLedger: { create: usageLedgerCreate },
        }),
      ),
    } as unknown as PrismaService;
    const sink = new AiTraceSink(prisma);

    sink.record({
      workspaceId: '00000000-0000-0000-0000-000000000001',
      task: 'discovery.qualify_fit',
      op: 'generateStructured',
      provider: 'gateway',
      model: 'deepseek-v4-pro',
      status: 'OK',
      latencyMs: 12,
      inputTokens: 7,
      outputTokens: 3,
    });

    await vi.waitFor(() => expect(usageLedgerCreate).toHaveBeenCalledTimes(1));
    expect(aiTraceCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({ model: 'deepseek-v4-pro', meta: undefined }),
    });
    expect(usageLedgerCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        meta: {
          task: 'discovery.qualify_fit',
          model: 'deepseek-v4-pro',
          costSource: 'token_estimate',
        },
      }),
    });
  });

  it('keeps a provider-reported cost and marks its source (cost-dimension §4.0)', async () => {
    const aiTraceCreate = vi.fn(async () => ({ id: 'trace-cost-1' }));
    const usageLedgerCreate = vi.fn(async () => ({}));
    const prisma = {
      withWorkspace: vi.fn(async (_workspaceId: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          aiTrace: { create: aiTraceCreate },
          usageLedger: { create: usageLedgerCreate },
        }),
      ),
    } as unknown as PrismaService;
    const sink = new AiTraceSink(prisma);

    sink.record({
      workspaceId: '00000000-0000-0000-0000-000000000001',
      task: 'discovery.qualify_fit',
      op: 'generateStructured',
      provider: 'gateway',
      model: 'deepseek-v4-pro',
      status: 'OK',
      latencyMs: 12,
      inputTokens: 7,
      outputTokens: 3,
      costUsd: 0.42,
    });

    await vi.waitFor(() => expect(usageLedgerCreate).toHaveBeenCalledTimes(1));
    expect(aiTraceCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        costUsd: 0.42,
      }),
    });
    expect(usageLedgerCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        costUsd: 0.42,
        meta: expect.objectContaining({ costSource: 'provider' }),
      }),
    });
  });

  it('unifies ai_trace.costUsd with usage_ledger.costUsd when token-estimated, and keeps released failures null', async () => {
    const aiTraceCreate = vi.fn(async () => ({ id: 'trace-unified-1' }));
    const usageLedgerCreate = vi.fn(async () => ({}));
    const prisma = {
      withWorkspace: vi.fn(async (_workspaceId: string, fn: (tx: unknown) => Promise<unknown>) =>
        fn({
          aiTrace: { create: aiTraceCreate },
          usageLedger: { create: usageLedgerCreate },
        }),
      ),
    } as unknown as PrismaService;
    const sink = new AiTraceSink(prisma);

    sink.record({
      workspaceId: '00000000-0000-0000-0000-000000000001',
      task: 'discovery.qualify_fit',
      op: 'generateStructured',
      provider: 'gateway',
      model: 'deepseek-v4-pro',
      status: 'OK',
      latencyMs: 12,
      inputTokens: 7,
      outputTokens: 3,
    });
    await vi.waitFor(() => expect(usageLedgerCreate).toHaveBeenCalledTimes(1));
    expect(aiTraceCreate).toHaveBeenLastCalledWith({
      data: expect.objectContaining({ costUsd: 0.00001 }),
    });

    sink.record({
      workspaceId: '00000000-0000-0000-0000-000000000001',
      task: 'discovery.qualify_fit',
      op: 'generateStructured',
      provider: 'gateway',
      model: 'deepseek-v4-pro',
      status: 'ERROR',
      latencyMs: 12,
      inputTokens: 100,
      outputTokens: 0,
      budgetOperationId: '7d5e8f1a-2b3c-4d5e-8f90-a1b2c3d4e5f6',
      budgetDisposition: 'RELEASED_DEFINITE_FAILURE',
    });
    await vi.waitFor(() => expect(aiTraceCreate).toHaveBeenCalledTimes(2));
    expect(aiTraceCreate).toHaveBeenLastCalledWith({
      data: expect.objectContaining({ costUsd: null }),
    });
    expect(usageLedgerCreate).toHaveBeenCalledTimes(1);
  });
});
