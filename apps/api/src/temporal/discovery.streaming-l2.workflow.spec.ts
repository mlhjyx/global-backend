import { beforeEach, describe, expect, it, vi } from 'vitest';

const mockActs = vi.hoisted(() => ({
  startStreamingL2Stage: vi.fn(),
  enrichStreamingTopKCompany: vi.fn(),
  registerWatchesForRun: vi.fn(),
  completeStreamingL2Stage: vi.fn(),
}));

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
    proxyActivities: () => mockActs,
    CancelledFailure,
  };
});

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
});
