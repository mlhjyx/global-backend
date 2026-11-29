import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockActs = vi.hoisted(() => ({
  startStreamingL2Stage: vi.fn(),
  enrichStreamingTopKCompany: vi.fn(),
  registerWatchesForRun: vi.fn(),
  completeStreamingL2Stage: vi.fn(),
}));
const patchDecider = vi.hoisted(() => vi.fn(() => true));

vi.mock('@temporalio/workflow', () => {
  class CancelledFailure extends Error {
    constructor(msg = 'cancelled') {
      super(msg);
      this.name = 'CancelledFailure';
    }
  }
  return {
    ApplicationFailure: {
      nonRetryable: (message: string, type?: string) =>
        Object.assign(new Error(message), { name: 'ApplicationFailure', type: type ?? message, nonRetryable: true }),
    },
    CancellationScope: {
      nonCancellable: async <T>(fn: () => Promise<T>) => fn(),
    },
    isCancellation: (err: unknown) => err instanceof Error && err.name === 'CancelledFailure',
    patched: patchDecider,
    proxyActivities: () => mockActs,
    CancelledFailure,
  };
});

import { STREAMING_L2_PARALLEL_PATCH_ID } from './discovery.streaming-knobs';
import {
  streamingL2EnrichmentWorkflow,
  type StreamingL2EnrichmentInput,
} from './discovery.streaming-l2.workflow';

const WORKSPACE_ID = '10000000-0000-4000-8000-000000000001';
const RUN_ID = '20000000-0000-4000-8000-000000000002';
const ICP_ID = '40000000-0000-4000-8000-000000000004';
const REQUEST_SHA = 'c'.repeat(64);

function makeInput(overrides: Partial<StreamingL2EnrichmentInput> = {}): StreamingL2EnrichmentInput {
  return {
    workspaceId: WORKSPACE_ID,
    runId: RUN_ID,
    icpId: ICP_ID,
    executionContractVersion: 2,
    executionBudget: {
      authorityId: '50000000-0000-4000-8000-000000000005',
      replay: false,
      scopeKey: WORKSPACE_ID,
      accountKey: `discovery.run:discovery_run:${RUN_ID}:${REQUEST_SHA}`,
      purpose: 'discovery.run',
      subjectType: 'discovery_run',
      subjectId: RUN_ID,
      requestSha256: REQUEST_SHA,
    },
    topK: [
      { companyId: 'c-1', verdict: 'match' },
      { companyId: 'c-2', verdict: 'weak' },
    ],
    topKCap: 15,
    l2Concurrency: 2,
    workflowId: `streaming-l2-${RUN_ID}`,
    ...overrides,
  };
}

describe('streamingL2EnrichmentWorkflow (Wave 2 Track B async L2)', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    patchDecider.mockReturnValue(true);
    mockActs.startStreamingL2Stage.mockResolvedValue(undefined);
    mockActs.enrichStreamingTopKCompany.mockResolvedValue({ companyId: 'c-1', contactsCreated: 2 });
    mockActs.registerWatchesForRun.mockResolvedValue({ candidates: 2, registered: 2, skippedSubjects: 0, unreplayable: 0 });
    mockActs.completeStreamingL2Stage.mockResolvedValue(undefined);
  });

  it('executes bounded L2 contact enrichment, registers watches, and marks L2 done', async () => {
    await streamingL2EnrichmentWorkflow(makeInput());

    expect(mockActs.startStreamingL2Stage).toHaveBeenCalledWith(
      expect.objectContaining({ runId: RUN_ID, selectedCount: 2, topKCap: 15 }),
    );
    expect(mockActs.enrichStreamingTopKCompany).toHaveBeenCalledTimes(2);
    expect(mockActs.enrichStreamingTopKCompany.mock.calls[0]![0]).toMatchObject({
      companyId: 'c-1',
      enrichmentSlot: 0,
    });
    expect(mockActs.enrichStreamingTopKCompany.mock.calls[1]![0]).not.toHaveProperty('enrichmentSlot');
    expect(mockActs.registerWatchesForRun).toHaveBeenCalledTimes(1);
    expect(mockActs.completeStreamingL2Stage).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: RUN_ID,
        status: 'done',
        selected: 2,
        enriched: 2,
        contactsFound: 4,
        watchesRegistered: 2,
        failed: 0,
      }),
    );
  });

  it('records cancelled L2 stage inside nonCancellable scope on cancellation without throwing', async () => {
    mockActs.enrichStreamingTopKCompany.mockImplementationOnce(async () => {
      const err = new Error('cancelled');
      err.name = 'CancelledFailure';
      throw err;
    });

    await streamingL2EnrichmentWorkflow(makeInput({ l2Concurrency: 1 }));

    expect(mockActs.completeStreamingL2Stage).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: RUN_ID,
        status: 'cancelled',
      }),
    );
  });

  it('Wave 3 Issue #2: runs bounded 4-way sliding-window parallel L2 under streaming-l2-parallel-and-watch-v1 without lockstep stalls', async () => {
    let inFlight = 0;
    let peakInFlight = 0;
    const resolvers = new Map<string, () => void>();
    const started: string[] = [];

    mockActs.enrichStreamingTopKCompany.mockImplementation(
      ({ companyId }: { companyId: string }) =>
        new Promise<{ companyId: string; contactsCreated: number }>((resolve) => {
          started.push(companyId);
          inFlight += 1;
          peakInFlight = Math.max(peakInFlight, inFlight);
          resolvers.set(companyId, () => {
            inFlight -= 1;
            resolve({ companyId, contactsCreated: 1 });
          });
        }),
    );

    const topK = Array.from({ length: 6 }, (_, i) => ({
      companyId: `c-${i + 1}`,
      verdict: 'match' as const,
    }));
    const pending = streamingL2EnrichmentWorkflow(makeInput({ topK, l2Concurrency: 0 }));

    // Wait for first 4 workers to launch (default upgraded from 2 to 4 under patch)
    await vi.waitFor(() => expect(started).toHaveLength(4));
    expect(patchDecider).toHaveBeenCalledWith(STREAMING_L2_PARALLEL_PATCH_ID);
    expect(peakInFlight).toBe(4);
    expect(started).toEqual(['c-1', 'c-2', 'c-3', 'c-4']);

    // Finish ONLY c-2 while c-1 is still slow -> sliding window must immediately start c-5 without waiting for c-1!
    resolvers.get('c-2')!();
    await vi.waitFor(() => expect(started).toContain('c-5'));
    expect(peakInFlight).toBe(4);

    // Finish remaining companies
    resolvers.get('c-3')!();
    await vi.waitFor(() => expect(started).toContain('c-6'));
    for (const id of ['c-1', 'c-4', 'c-5', 'c-6']) {
      resolvers.get(id)!();
    }

    await pending;
    expect(peakInFlight).toBe(4);
    expect(mockActs.completeStreamingL2Stage).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: RUN_ID,
        status: 'done',
        selected: 6,
        enriched: 6,
        contactsFound: 6,
        failed: 0,
      }),
    );
  });

  it('preserves legacy lockstep batching when streaming-l2-parallel-and-watch-v1 patch is false and keeps watch errors non-blocking', async () => {
    patchDecider.mockReturnValue(false);
    mockActs.registerWatchesForRun.mockRejectedValueOnce(new Error('transient watch lookup failure'));

    const topK = Array.from({ length: 4 }, (_, i) => ({
      companyId: `legacy-${i + 1}`,
      verdict: 'match' as const,
    }));
    await streamingL2EnrichmentWorkflow(makeInput({ topK, l2Concurrency: 0 }));

    expect(mockActs.enrichStreamingTopKCompany).toHaveBeenCalledTimes(4);
    expect(mockActs.completeStreamingL2Stage).toHaveBeenCalledWith(
      expect.objectContaining({
        runId: RUN_ID,
        status: 'done',
        selected: 4,
        enriched: 4,
        watchesRegistered: 0,
      }),
    );
  });
});
