import {
  spawn as namedChildSpawn,
  spawnSync as namedChildSpawnSync,
} from 'node:child_process';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { createServer, request as namedHttpRequest, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';
import { Worker as NamedNodeWorker } from 'node:worker_threads';
import { Connection as TemporalClientConnection } from '@temporalio/client';
import {
  ActivityFailure,
  ApplicationFailure,
  defaultFailureConverter,
  defaultPayloadConverter,
} from '@temporalio/common';
import { temporal } from '@temporalio/proto';
import {
  NativeConnection,
  Runtime,
  Worker,
  bundleWorkflowCode,
  type WorkflowBundle,
} from '@temporalio/worker';
import { beforeAll, describe, expect, it, vi } from 'vitest';

const nodeRequire = createRequire(import.meta.url);

class OfflineReplayNetworkError extends Error {
  readonly channel: string;
  readonly target: string;

  constructor(channel: string, target: string) {
    super(`Offline Temporal replay blocked outbound ${channel} attempt (${target})`);
    this.name = 'OfflineReplayNetworkError';
    this.channel = channel;
    this.target = target;
  }
}

interface BlockedNetworkAttempt {
  readonly channel: string;
  readonly target: string;
}

function describeNetworkTarget(args: readonly unknown[]): string {
  const first = args[0];
  if (typeof first === 'string' || first instanceof URL) return String(first);
  if (first && typeof first === 'object') {
    const obj = first as Record<string, unknown>;
    const host = obj.file ?? obj.hostname ?? obj.host ?? obj.address ?? obj.path ?? 'unknown-target';
    const port = obj.port !== undefined ? `:${String(obj.port)}` : '';
    return `${String(host)}${port}`;
  }
  return typeof first === 'number' ? `port:${first}` : 'unknown';
}

/**
 * Installs a fail-closed JS/Node offline boundary for replay execution covering:
 * - 7 in-process host network channels:
 *   - `globalThis.fetch` (restored via exact property descriptor, never `vi.unstubAllGlobals()`)
 *   - `node:http` (`request`, `get`) and `node:https` (`request`, `get`)
 *   - `node:http2` (`connect`)
 *   - `node:net` (`connect`, `createConnection`, `Socket.prototype.connect`)
 *   - `node:tls` (`connect`)
 * - Child process & worker thread creation:
 *   - `node:child_process` (`spawn`, `spawnSync`, `exec`, `execSync`, `execFile`, `execFileSync`,
 *     `fork`, plus `ChildProcess.prototype.spawn` for pre-bound ESM references)
 *   - `node:worker_threads` (`Worker` constructor; empirically `@temporalio/worker@1.24.0`
 *     `Worker.runReplayHistory({ workflowBundle })` defaults to `debugMode: true` and uses
 *     in-thread `ReusableVMWorkflowCreator`, creating 0 worker threads, so all `Worker`
 *     constructions are blocked unconditionally)
 * - Temporal server connection entry points:
 *   - `@temporalio/worker`: `NativeConnection.connect`, `NativeConnection.create`, and
 *     `Runtime.prototype.createNativeClient`
 *   - `@temporalio/client`: `Connection.connect`, `Connection.lazy`, and
 *     `Connection.prototype.ensureConnected`
 *
 * `syncBuiltinESMExports()` is called on install and restore so named ESM imports from Node
 * builtins observe the patched/restored bindings immediately.
 *
 * Scope boundary: native Rust/C extension networking inside `@temporalio/core-bridge` cannot be
 * intercepted by JS hooks; offline replay relies on `Worker.runReplayHistory` constructing a
 * replay worker via `native.newReplayWorker` with no server connection (`_connection = undefined`),
 * corroborated by the Temporal connection entry guards and the no-connection assertion in
 * `runOfflineReplay`.
 */
function installOfflineNetworkGuard() {
  const httpMod = nodeRequire('node:http') as Record<string, unknown>;
  const httpsMod = nodeRequire('node:https') as Record<string, unknown>;
  const http2Mod = nodeRequire('node:http2') as Record<string, unknown>;
  const netMod = nodeRequire('node:net') as {
    connect: (...args: unknown[]) => unknown;
    createConnection: (...args: unknown[]) => unknown;
    Socket: { prototype: { connect: (...args: unknown[]) => unknown } };
  };
  const tlsMod = nodeRequire('node:tls') as Record<string, unknown>;
  const childProcessMod = nodeRequire('node:child_process') as {
    ChildProcess: { prototype: { spawn: (...args: unknown[]) => unknown } };
    [key: string]: unknown;
  };
  const workerThreadsMod = nodeRequire('node:worker_threads') as Record<string, unknown>;

  const attempts: BlockedNetworkAttempt[] = [];
  const blockSync = (channel: string) => (...args: unknown[]): never => {
    const target = describeNetworkTarget(args);
    attempts.push({ channel, target });
    throw new OfflineReplayNetworkError(channel, target);
  };
  const blockAsync = (channel: string) => (...args: unknown[]): Promise<never> => {
    const target = describeNetworkTarget(args);
    attempts.push({ channel, target });
    return Promise.reject(new OfflineReplayNetworkError(channel, target));
  };

  const restoreFns: Array<() => void> = [];
  const patchOwnOrProtoProperty = (
    obj: Record<string, unknown>,
    key: string,
    replacement: unknown,
  ) => {
    const hadOwn = Object.prototype.hasOwnProperty.call(obj, key);
    const originalDescriptor = hadOwn ? Object.getOwnPropertyDescriptor(obj, key) : undefined;
    const originalValue = obj[key];
    Object.defineProperty(obj, key, {
      value: replacement,
      writable: true,
      enumerable: originalDescriptor?.enumerable ?? true,
      configurable: true,
    });
    restoreFns.push(() => {
      if (hadOwn && originalDescriptor) {
        Object.defineProperty(obj, key, originalDescriptor);
      } else if (!hadOwn) {
        Reflect.deleteProperty(obj, key);
      } else {
        obj[key] = originalValue;
      }
    });
  };

  const patchSync = (obj: Record<string, unknown>, key: string, channel: string) => {
    patchOwnOrProtoProperty(obj, key, blockSync(channel));
  };
  const patchAsync = (obj: Record<string, unknown>, key: string, channel: string) => {
    patchOwnOrProtoProperty(obj, key, blockAsync(channel));
  };

  // Preserve caller globals & any existing Vitest stub by saving/restoring only globalThis.fetch's
  // own property descriptor (never invoking vi.unstubAllGlobals()).
  const fetchSpy = vi.fn<typeof fetch>((input) => {
    const target = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
    attempts.push({ channel: 'fetch', target });
    return Promise.reject(new OfflineReplayNetworkError('fetch', target));
  });
  patchOwnOrProtoProperty(globalThis as unknown as Record<string, unknown>, 'fetch', fetchSpy);

  // 7 in-process Node network channels (net.createConnection / Socket.prototype.connect also
  // catch pre-bound named ESM imports such as `import { request } from 'node:http'`).
  patchSync(httpMod, 'request', 'node:http.request');
  patchSync(httpMod, 'get', 'node:http.get');
  patchSync(httpsMod, 'request', 'node:https.request');
  patchSync(httpsMod, 'get', 'node:https.get');
  patchSync(http2Mod, 'connect', 'node:http2.connect');
  patchSync(netMod as unknown as Record<string, unknown>, 'connect', 'node:net.connect');
  patchSync(
    netMod as unknown as Record<string, unknown>,
    'createConnection',
    'node:net.createConnection',
  );
  patchSync(
    netMod.Socket.prototype as unknown as Record<string, unknown>,
    'connect',
    'node:net.Socket.connect',
  );
  patchSync(tlsMod, 'connect', 'node:tls.connect');

  // Child process creation (7 entry points + ChildProcess.prototype.spawn for pre-bound imports).
  for (const fnName of [
    'spawn',
    'spawnSync',
    'exec',
    'execSync',
    'execFile',
    'execFileSync',
    'fork',
  ] as const) {
    patchSync(childProcessMod, fnName, `node:child_process.${fnName}`);
  }
  patchSync(
    childProcessMod.ChildProcess.prototype as unknown as Record<string, unknown>,
    'spawn',
    'node:child_process.ChildProcess.spawn',
  );

  // Worker threads: block all worker_threads.Worker construction (normal function supports `new`).
  function BlockedWorkerThread(...args: unknown[]): never {
    const target = describeNetworkTarget(args);
    attempts.push({ channel: 'node:worker_threads.Worker', target });
    throw new OfflineReplayNetworkError('node:worker_threads.Worker', target);
  }
  patchOwnOrProtoProperty(workerThreadsMod, 'Worker', BlockedWorkerThread);

  // Temporal connection entry points (worker NativeConnection/Runtime + client Connection).
  patchAsync(
    NativeConnection as unknown as Record<string, unknown>,
    'connect',
    '@temporalio/worker.NativeConnection.connect',
  );
  patchAsync(
    NativeConnection as unknown as Record<string, unknown>,
    'create',
    '@temporalio/worker.NativeConnection.create',
  );
  patchAsync(
    Runtime.prototype as unknown as Record<string, unknown>,
    'createNativeClient',
    '@temporalio/worker.Runtime.createNativeClient',
  );
  patchAsync(
    TemporalClientConnection as unknown as Record<string, unknown>,
    'connect',
    '@temporalio/client.Connection.connect',
  );
  patchSync(
    TemporalClientConnection as unknown as Record<string, unknown>,
    'lazy',
    '@temporalio/client.Connection.lazy',
  );
  patchAsync(
    TemporalClientConnection.prototype as unknown as Record<string, unknown>,
    'ensureConnected',
    '@temporalio/client.Connection.ensureConnected',
  );

  syncBuiltinESMExports();

  let restored = false;
  return {
    attempts,
    restore() {
      if (restored) return;
      restored = true;
      for (let i = restoreFns.length - 1; i >= 0; i -= 1) {
        restoreFns[i]!();
      }
      syncBuiltinESMExports();
    },
  };
}

async function withOfflineNetworkGuard<T>(fn: () => Promise<T>): Promise<T> {
  const guard = installOfflineNetworkGuard();
  let result: T;
  let caught: unknown;
  let failed = false;
  try {
    result = await fn();
  } catch (error) {
    caught = error;
    failed = true;
  } finally {
    guard.restore();
  }
  if (guard.attempts.length > 0) {
    const summary = guard.attempts.map((a) => `${a.channel}(${a.target})`).join(', ');
    throw new OfflineReplayNetworkError(
      'offline-guard',
      `detected ${guard.attempts.length} outbound attempt(s): ${summary}`,
    );
  }
  if (failed) {
    throw caught;
  }
  return result!;
}

async function runOfflineReplay(
  options: Parameters<typeof Worker.runReplayHistory>[0],
  history: Parameters<typeof Worker.runReplayHistory>[1],
  workflowId: string,
): Promise<void> {
  expect('connection' in options).toBe(false);
  expect((options as Record<string, unknown>).connection).toBeUndefined();
  await withOfflineNetworkGuard(() => Worker.runReplayHistory(options, history, workflowId));
}

/**
 * A11 / AC-004 offline Temporal replay regressions:
 * - Both legacy v2 discovery modes (ordinary `discoveryWorkflow` and streaming
 *   `discoveryStreamingWorkflow` + `streamingL2EnrichmentWorkflow`), covering
 *   both enforce (real grant) and bypass (synthetic binding) shaped inputs.
 * - Homomorphic v2 `understandingWorkflow` (success + failure-record path).
 * - Native v3 `discoveryExecutionV3Workflow` (success + failure finalization).
 * - Negative determinism counterexample proving replay fails on mutated history.
 * - Offline guard boundary: intercepts 7 in-process Node network channels (`fetch`,
 *   `node:http`/`https`, `node:http2`, `node:net`/`Socket.prototype.connect`, `node:tls`),
 *   child process & worker thread creation (`node:child_process` 7 entry points +
 *   `ChildProcess.prototype.spawn`, `node:worker_threads.Worker`), and Temporal connection
 *   entry points (`NativeConnection.connect`/`create`, `Runtime.prototype.createNativeClient`,
 *   `Connection.connect`/`lazy`/`ensureConnected`), plus asserts replay options pass no
 *   connection. Native `@temporalio/core-bridge` networking is outside JS guard scope and
 *   relies on `Worker.runReplayHistory` creating a connectionless replay worker.
 */
const WORKSPACE = '10000000-0000-4000-8000-000000000001';
const RUN_ID = '20000000-0000-4000-8000-000000000002';
const PLAN_ID = '30000000-0000-4000-8000-000000000003';
const ICP_ID = '40000000-0000-4000-8000-000000000004';
const COMPANY_ID = '50000000-0000-4000-8000-000000000005';
const ATTEMPT_ID = '60000000-0000-4000-8000-000000000006';

function budgetBinding(
  purpose: 'discovery.run' | 'understanding.run',
  subjectType: 'discovery_run' | 'company',
  authorityId: string,
  shaChar: string,
) {
  const sha = shaChar.repeat(64);
  return Object.freeze({
    authorityId,
    replay: false,
    scopeKey: WORKSPACE,
    accountKey: `${purpose}:${subjectType}:request:${sha}:${sha}`,
    purpose,
    subjectType,
    subjectId: `request:${sha}`,
    requestSha256: sha,
  });
}

// Enforce (real Grant) and bypass (synthetic binding) carry identical v2 binding shape
// with distinct authorityId / requestSha256 provenance.
const ENFORCE_DISCOVERY_AUTHORITY = Object.freeze({
  executionContractVersion: 2 as const,
  executionBudget: budgetBinding(
    'discovery.run',
    'discovery_run',
    '70000000-0000-4000-8000-000000000001',
    'a',
  ),
});
const BYPASS_DISCOVERY_AUTHORITY = Object.freeze({
  executionContractVersion: 2 as const,
  executionBudget: budgetBinding(
    'discovery.run',
    'discovery_run',
    '70000000-0000-4000-8000-000000000002',
    'b',
  ),
});
const UNDERSTANDING_AUTHORITY = Object.freeze({
  executionContractVersion: 2 as const,
  executionBudget: budgetBinding(
    'understanding.run',
    'company',
    '70000000-0000-4000-8000-000000000003',
    'c',
  ),
});

const QUERY_RECEIPT_MODE = 'raw-governance-query-receipt/v1';
const PLAN_QUERY = {
  source_class: 'official_registry',
  filters: {},
  keywords: ['hydraulic pumps'],
  priority: 1,
};

function payload(value: unknown) {
  return temporal.api.common.v1.Payload.toObject(
    defaultPayloadConverter.toPayload(value)!,
    { bytes: String },
  );
}

function failureJSON(error: Error) {
  return temporal.api.failure.v1.Failure.toObject(
    temporal.api.failure.v1.Failure.create(
      defaultFailureConverter.errorToFailure(error, defaultPayloadConverter),
    ),
    { bytes: String, longs: String, enums: String },
  );
}

class OfflineReplayHistory {
  readonly events: Record<string, unknown>[] = [];
  private readonly taskQueue = {
    name: 'acquisition-v2-offline-replay',
    kind: 'TASK_QUEUE_KIND_NORMAL',
  };
  private activities = 0;
  private children = 0;

  constructor(workflowType: string, startInput: Record<string, unknown>) {
    this.add('WORKFLOW_EXECUTION_STARTED', 'workflowExecutionStartedEventAttributes', {
      workflowType: { name: workflowType },
      taskQueue: this.taskQueue,
      input: { payloads: [payload(startInput)] },
      workflowExecutionTimeout: '0s',
      workflowRunTimeout: '0s',
      workflowTaskTimeout: '10s',
      originalExecutionRunId: '00000000-0000-4000-8000-000000000001',
      firstExecutionRunId: '00000000-0000-4000-8000-000000000001',
      identity: 'offline-replay-fixture',
      attempt: 1,
      firstWorkflowTaskBackoff: '0s',
    });
  }

  private add(kind: string, field: string, attributes: object): string {
    const eventId = String(this.events.length + 1);
    this.events.push({
      eventId,
      eventTime: '2026-11-27T00:00:00Z',
      eventType: `EVENT_TYPE_${kind}`,
      taskId: eventId,
      [field]: attributes,
    });
    return eventId;
  }

  workflowTask(): string {
    const scheduled = this.add('WORKFLOW_TASK_SCHEDULED', 'workflowTaskScheduledEventAttributes', {
      taskQueue: this.taskQueue,
      startToCloseTimeout: '10s',
      attempt: 1,
    });
    const started = this.add('WORKFLOW_TASK_STARTED', 'workflowTaskStartedEventAttributes', {
      scheduledEventId: scheduled,
      identity: 'offline-replay-fixture',
      requestId: '00000000-0000-4000-8000-000000000002',
      historySizeBytes: '0',
    });
    return this.add('WORKFLOW_TASK_COMPLETED', 'workflowTaskCompletedEventAttributes', {
      scheduledEventId: scheduled,
      startedEventId: started,
      identity: 'offline-replay-fixture',
      sdkMetadata: { coreUsedFlags: [1, 2, 3] },
      meteringMetadata: {},
    });
  }

  patch(patchId: string, task: string): void {
    this.add('MARKER_RECORDED', 'markerRecordedEventAttributes', {
      markerName: 'core_patch',
      details: { 'patch-data': { payloads: [payload({ id: patchId, deprecated: false })] } },
      workflowTaskCompletedEventId: task,
    });
    this.add('UPSERT_WORKFLOW_SEARCH_ATTRIBUTES', 'upsertWorkflowSearchAttributesEventAttributes', {
      workflowTaskCompletedEventId: task,
      searchAttributes: { indexedFields: { TemporalChangeVersion: payload([patchId]) } },
    });
  }

  activity(
    task: string,
    activityType: string,
    input: unknown,
    opts: {
      startToCloseTimeout: string;
      heartbeatTimeout?: string;
      maximumAttempts?: number;
      initialInterval?: string;
      outcome: { result: unknown } | { failure: Error };
    },
  ): void {
    this.activities += 1;
    const maxAttempts = opts.maximumAttempts ?? 3;
    const scheduled = this.add('ACTIVITY_TASK_SCHEDULED', 'activityTaskScheduledEventAttributes', {
      activityId: String(this.activities),
      activityType: { name: activityType },
      taskQueue: this.taskQueue,
      header: {},
      input: { payloads: [payload(input)] },
      scheduleToCloseTimeout: '0s',
      scheduleToStartTimeout: '0s',
      startToCloseTimeout: opts.startToCloseTimeout,
      heartbeatTimeout: opts.heartbeatTimeout ?? '0s',
      workflowTaskCompletedEventId: task,
      retryPolicy: {
        initialInterval: opts.initialInterval ?? '1s',
        backoffCoefficient: 2,
        maximumInterval: '100s',
        maximumAttempts: maxAttempts,
        nonRetryableErrorTypes: [],
      },
      useWorkflowBuildId: true,
    });
    const attempt = 'failure' in opts.outcome ? maxAttempts : 1;
    const started = this.add('ACTIVITY_TASK_STARTED', 'activityTaskStartedEventAttributes', {
      scheduledEventId: scheduled,
      identity: 'offline-replay-fixture',
      requestId: '00000000-0000-4000-8000-000000000003',
      attempt,
    });
    if ('failure' in opts.outcome) {
      this.add('ACTIVITY_TASK_FAILED', 'activityTaskFailedEventAttributes', {
        scheduledEventId: scheduled,
        startedEventId: started,
        identity: 'offline-replay-fixture',
        failure: failureJSON(opts.outcome.failure),
        retryState: 'RETRY_STATE_MAXIMUM_ATTEMPTS_REACHED',
      });
      return;
    }
    this.add('ACTIVITY_TASK_COMPLETED', 'activityTaskCompletedEventAttributes', {
      scheduledEventId: scheduled,
      startedEventId: started,
      identity: 'offline-replay-fixture',
      result: { payloads: [payload(opts.outcome.result)] },
    });
  }

  startAbandonedChild(task: string, workflowType: string, workflowId: string, childInput: unknown): void {
    this.children += 1;
    const initiated = this.add(
      'START_CHILD_WORKFLOW_EXECUTION_INITIATED',
      'startChildWorkflowExecutionInitiatedEventAttributes',
      {
        namespace: 'default',
        workflowId,
        workflowType: { name: workflowType },
        taskQueue: this.taskQueue,
        input: { payloads: [payload(childInput)] },
        parentClosePolicy: 'PARENT_CLOSE_POLICY_ABANDON',
        workflowIdReusePolicy: 'WORKFLOW_ID_REUSE_POLICY_REJECT_DUPLICATE',
        workflowExecutionTimeout: '0s',
        workflowRunTimeout: '0s',
        workflowTaskTimeout: '10s',
        header: {},
        workflowTaskCompletedEventId: task,
      },
    );
    const runId = `00000000-0000-4000-8000-0000000001${String(this.children).padStart(2, '0')}`;
    this.add('CHILD_WORKFLOW_EXECUTION_STARTED', 'childWorkflowExecutionStartedEventAttributes', {
      namespace: 'default',
      workflowExecution: { workflowId, runId },
      workflowType: { name: workflowType },
      initiatedEventId: initiated,
      header: {},
    });
  }

  workflowCompleted(task: string, result: unknown = undefined): void {
    this.add('WORKFLOW_EXECUTION_COMPLETED', 'workflowExecutionCompletedEventAttributes', {
      result: { payloads: result === undefined ? [] : [payload(result)] },
      workflowTaskCompletedEventId: task,
    });
  }

  workflowFailed(task: string, failure: Error): void {
    this.add('WORKFLOW_EXECUTION_FAILED', 'workflowExecutionFailedEventAttributes', {
      workflowTaskCompletedEventId: task,
      retryState: 'RETRY_STATE_RETRY_POLICY_NOT_SET',
      failure: failureJSON(failure),
    });
  }
}

function buildOrdinaryDiscoveryV2History(
  authority: typeof ENFORCE_DISCOVERY_AUTHORITY | typeof BYPASS_DISCOVERY_AUTHORITY,
): OfflineReplayHistory {
  const history = new OfflineReplayHistory('discoveryWorkflow', {
    workspaceId: WORKSPACE,
    runId: RUN_ID,
    planId: PLAN_ID,
    icpId: ICP_ID,
    ...authority,
  });
  let task = history.workflowTask();
  for (const patchId of [
    'discovery-workspace-authority-v2',
    'discovery-raw-governance-dispositions-v1',
    'discovery-query-receipt-input-v1',
    'discovery-run2-quick-scan-v1',
  ]) {
    history.patch(patchId, task);
  }
  history.activity(task, 'loadPlanQueries', { workspaceId: WORKSPACE, planId: PLAN_ID, ...authority }, {
    startToCloseTimeout: '120s',
    outcome: { result: { queries: [] } },
  });
  task = history.workflowTask();
  history.activity(task, 'canonicalizeRun', { workspaceId: WORKSPACE, runId: RUN_ID, ...authority }, {
    startToCloseTimeout: '120s',
    outcome: { result: { companies: 0, suppressed: 0 } },
  });
  task = history.workflowTask();
  history.patch('discovery-website-profile-v1', task);
  history.activity(
    task,
    'profileWebsitesForRun',
    { workspaceId: WORKSPACE, runId: RUN_ID, icpId: ICP_ID, ...authority },
    {
      startToCloseTimeout: '1800s',
      outcome: {
        result: { profiled: 0, matched: 0, skippedSubjects: 0, budgetTruncated: false, unclassified: 0 },
      },
    },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'qualifyFitForRun',
    { workspaceId: WORKSPACE, runId: RUN_ID, icpId: ICP_ID, ...authority },
    {
      startToCloseTimeout: '900s',
      outcome: {
        result: {
          evaluated: 0,
          matched: 0,
          weak: 0,
          mismatched: 0,
          skippedSubjects: 0,
          budgetTruncated: false,
          remaining: 0,
        },
      },
    },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'enrichRun',
    { workspaceId: WORKSPACE, runId: RUN_ID, icpId: ICP_ID, ...authority },
    {
      startToCloseTimeout: '120s',
      outcome: {
        result: { matched: 0, enriched: 0, provider: null, budgetTruncated: false },
      },
    },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'enrichSignalsRun',
    { workspaceId: WORKSPACE, runId: RUN_ID, icpId: ICP_ID, ...authority },
    {
      startToCloseTimeout: '1800s',
      maximumAttempts: 2,
      outcome: {
        result: { matched: 0, enriched: 0, provider: null, budgetTruncated: false },
      },
    },
  );
  task = history.workflowTask();
  history.patch('discovery-run-contacts-v1', task);
  history.activity(
    task,
    'discoverRunContacts',
    { workspaceId: WORKSPACE, runId: RUN_ID, icpId: ICP_ID, ...authority },
    {
      startToCloseTimeout: '1800s',
      maximumAttempts: 2,
      outcome: {
        result: { companies: 0, people: 0, emails: 0, phones: 0, skipped: false, budgetTruncated: false },
      },
    },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'registerWatchesForRun',
    { workspaceId: WORKSPACE, runId: RUN_ID, icpId: ICP_ID, ...authority },
    {
      startToCloseTimeout: '1800s',
      maximumAttempts: 2,
      outcome: { result: { candidates: 0, registered: 0 } },
    },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'enqueuePatentLookupsForRun',
    { workspaceId: WORKSPACE, runId: RUN_ID, icpId: ICP_ID, ...authority },
    {
      startToCloseTimeout: '120s',
      outcome: { result: { candidates: 0, enqueued: 0 } },
    },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'finalizeRun',
    { workspaceId: WORKSPACE, runId: RUN_ID, planId: PLAN_ID, icpId: ICP_ID, status: 'DONE', stats: {}, ...authority },
    { startToCloseTimeout: '120s', outcome: { result: undefined } },
  );
  history.workflowCompleted(history.workflowTask());
  return history;
}

function buildStreamingDiscoveryV2History(
  authority: typeof ENFORCE_DISCOVERY_AUTHORITY | typeof BYPASS_DISCOVERY_AUTHORITY,
  mode: 'async-l2-microbatch' | 'legacy-inline-l2',
): OfflineReplayHistory {
  const history = new OfflineReplayHistory('discoveryStreamingWorkflow', {
    workspaceId: WORKSPACE,
    runId: RUN_ID,
    planId: PLAN_ID,
    icpId: ICP_ID,
    streamingTopKCap: 10,
    ...authority,
  });
  const streamOpts = { startToCloseTimeout: '900s', heartbeatTimeout: '300s', maximumAttempts: 2, initialInterval: '5s' };
  let task = history.workflowTask();
  history.activity(task, 'loadPlanQueries', { workspaceId: WORKSPACE, planId: PLAN_ID, ...authority }, {
    ...streamOpts,
    outcome: { result: { queries: [PLAN_QUERY] } },
  });
  task = history.workflowTask();
  history.activity(
    task,
    'initStreamingRun',
    { workspaceId: WORKSPACE, runId: RUN_ID, icpId: ICP_ID, queriesTotal: 1, topKCap: 10, ...authority },
    { ...streamOpts, outcome: { result: undefined } },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'executeQuery',
    {
      workspaceId: WORKSPACE,
      runId: RUN_ID,
      planId: PLAN_ID,
      queryReceiptMode: QUERY_RECEIPT_MODE,
      queryOrdinal: 0,
      query: PLAN_QUERY,
      ...authority,
    },
    {
      ...streamOpts,
      outcome: {
        result: {
          rawCount: 1,
          quarantinedCount: 0,
          rejectedCount: 0,
          duplicateCount: 0,
          provider: 'gleif',
          budgetTruncated: false,
        },
      },
    },
  );
  task = history.workflowTask();
  history.activity(task, 'canonicalizeRun', { workspaceId: WORKSPACE, runId: RUN_ID, ...authority }, {
    ...streamOpts,
    outcome: { result: { companies: 1, suppressed: 0 } },
  });
  task = history.workflowTask();
  history.activity(
    task,
    'recordStreamingL0Complete',
    {
      workspaceId: WORKSPACE,
      runId: RUN_ID,
      icpId: ICP_ID,
      queriesTotal: 1,
      queriesCompleted: 1,
      candidatesRecalled: 1,
      canonicalUpserted: 1,
      ...authority,
    },
    { ...streamOpts, outcome: { result: { companyIds: [COMPANY_ID] } } },
  );
  task = history.workflowTask();

  if (mode === 'async-l2-microbatch') {
    history.patch('streaming-l1-micro-batch-v1', task);
    history.activity(
      task,
      'processStreamingL1MicroBatch',
      { workspaceId: WORKSPACE, runId: RUN_ID, icpId: ICP_ID, companyIds: [COMPANY_ID], ...authority },
      {
        ...streamOpts,
        outcome: {
          result: {
            results: [{ companyId: COMPANY_ID, verdict: 'match', score: 0.92 }],
            failedCount: 0,
          },
        },
      },
    );
    task = history.workflowTask();
    history.patch('streaming-l2-match-only-v1', task);
    history.patch('streaming-l1-l2-async-decouple-v1', task);
    history.patch('streaming-l2-parallel-and-watch-v1', task);
    history.startAbandonedChild(task, 'streamingL2EnrichmentWorkflow', `streaming-l2-${RUN_ID}`, {
      workspaceId: WORKSPACE,
      runId: RUN_ID,
      icpId: ICP_ID,
      topK: [{ companyId: COMPANY_ID, verdict: 'match' }],
      topKCap: 10,
      l2Concurrency: 4,
      workflowId: `streaming-l2-${RUN_ID}`,
      ...authority,
    });
    task = history.workflowTask();
  } else {
    history.activity(
      task,
      'processStreamingL1Company',
      { workspaceId: WORKSPACE, runId: RUN_ID, icpId: ICP_ID, companyId: COMPANY_ID, ...authority },
      {
        ...streamOpts,
        outcome: { result: { companyId: COMPANY_ID, verdict: 'match', score: 0.92 } },
      },
    );
    task = history.workflowTask();
    history.activity(
      task,
      'startStreamingL2Stage',
      { workspaceId: WORKSPACE, runId: RUN_ID, icpId: ICP_ID, topKCap: 10, selectedCount: 1, ...authority },
      { ...streamOpts, outcome: { result: undefined } },
    );
    task = history.workflowTask();
    history.patch('streaming-contact-enrichment-v1', task);
    history.activity(
      task,
      'enrichStreamingTopKCompany',
      {
        workspaceId: WORKSPACE,
        runId: RUN_ID,
        icpId: ICP_ID,
        companyId: COMPANY_ID,
        enrichmentSlot: 0,
        ...authority,
      },
      { ...streamOpts, outcome: { result: { contactsCreated: 2 } } },
    );
    task = history.workflowTask();
    history.activity(
      task,
      'registerWatchesForRun',
      { workspaceId: WORKSPACE, runId: RUN_ID, icpId: ICP_ID, ...authority },
      { ...streamOpts, outcome: { result: { registered: 1 } } },
    );
    task = history.workflowTask();
  }

  history.activity(
    task,
    'finalizeStreamingRun',
    { workspaceId: WORKSPACE, runId: RUN_ID, planId: PLAN_ID, icpId: ICP_ID, status: 'DONE', summary: {}, ...authority },
    { ...streamOpts, outcome: { result: undefined } },
  );
  history.workflowCompleted(history.workflowTask());
  return history;
}

function buildStreamingL2ChildHistory(
  authority: typeof ENFORCE_DISCOVERY_AUTHORITY | typeof BYPASS_DISCOVERY_AUTHORITY,
): OfflineReplayHistory {
  const history = new OfflineReplayHistory('streamingL2EnrichmentWorkflow', {
    workspaceId: WORKSPACE,
    runId: RUN_ID,
    icpId: ICP_ID,
    topK: [{ companyId: COMPANY_ID, verdict: 'match' }],
    topKCap: 10,
    l2Concurrency: 4,
    workflowId: `streaming-l2-${RUN_ID}`,
    ...authority,
  });
  const l2Opts = { startToCloseTimeout: '900s', heartbeatTimeout: '300s', maximumAttempts: 2, initialInterval: '5s' };
  let task = history.workflowTask();
  history.patch('streaming-l2-parallel-and-watch-v1', task);
  history.activity(
    task,
    'startStreamingL2Stage',
    { workspaceId: WORKSPACE, runId: RUN_ID, icpId: ICP_ID, topKCap: 10, selectedCount: 1, ...authority },
    { ...l2Opts, outcome: { result: undefined } },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'enrichStreamingTopKCompany',
    { workspaceId: WORKSPACE, runId: RUN_ID, icpId: ICP_ID, companyId: COMPANY_ID, enrichmentSlot: 0, ...authority },
    { ...l2Opts, outcome: { result: { contactsCreated: 1 } } },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'registerWatchesForRun',
    { workspaceId: WORKSPACE, runId: RUN_ID, icpId: ICP_ID, ...authority },
    { ...l2Opts, outcome: { result: { registered: 1 } } },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'completeStreamingL2Stage',
    {
      workspaceId: WORKSPACE,
      runId: RUN_ID,
      status: 'done',
      selected: 1,
      enriched: 1,
      contactsFound: 1,
      watchesRegistered: 1,
      failed: 0,
      workflowId: `streaming-l2-${RUN_ID}`,
      ...authority,
    },
    { ...l2Opts, outcome: { result: undefined } },
  );
  history.workflowCompleted(history.workflowTask());
  return history;
}

function buildUnderstandingV2History(): OfflineReplayHistory {
  const history = new OfflineReplayHistory('understandingWorkflow', {
    workspaceId: WORKSPACE,
    companyId: COMPANY_ID,
    website: 'https://seller-replay.example/',
    ...UNDERSTANDING_AUTHORITY,
  });
  let task = history.workflowTask();
  history.patch('understanding-workspace-authority-v2', task);
  history.activity(
    task,
    'setStatus',
    { workspaceId: WORKSPACE, companyId: COMPANY_ID, status: 'ENRICHING', ...UNDERSTANDING_AUTHORITY },
    { startToCloseTimeout: '60s', outcome: { result: undefined } },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'crawlWebsite',
    { workspaceId: WORKSPACE, companyId: COMPANY_ID, website: 'https://seller-replay.example/', ...UNDERSTANDING_AUTHORITY },
    {
      startToCloseTimeout: '300s',
      heartbeatTimeout: '120s',
      outcome: { result: { url: 'https://seller-replay.example/', text: 'Synthetic seller homepage' } },
    },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'selectSubpages',
    { workspaceId: WORKSPACE, markdown: 'Synthetic seller homepage', website: 'https://seller-replay.example/', ...UNDERSTANDING_AUTHORITY },
    { startToCloseTimeout: '60s', outcome: { result: [] } },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'crawlPages',
    { workspaceId: WORKSPACE, companyId: COMPANY_ID, urls: [], ...UNDERSTANDING_AUTHORITY },
    { startToCloseTimeout: '300s', heartbeatTimeout: '120s', outcome: { result: { pages: [] } } },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'extractClaims',
    { workspaceId: WORKSPACE, text: 'Synthetic seller homepage', ...UNDERSTANDING_AUTHORITY },
    { startToCloseTimeout: '900s', heartbeatTimeout: '120s', maximumAttempts: 5, initialInterval: '5s', outcome: { result: { claims: [] } } },
  );
  history.activity(
    task,
    'extractOfferings',
    { workspaceId: WORKSPACE, text: 'Synthetic seller homepage', ...UNDERSTANDING_AUTHORITY },
    { startToCloseTimeout: '900s', heartbeatTimeout: '120s', maximumAttempts: 5, initialInterval: '5s', outcome: { result: { offerings: [] } } },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'persistClaims',
    { workspaceId: WORKSPACE, companyId: COMPANY_ID, website: 'https://seller-replay.example/', pages: [], ...UNDERSTANDING_AUTHORITY },
    { startToCloseTimeout: '60s', outcome: { result: undefined } },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'persistOfferings',
    { workspaceId: WORKSPACE, companyId: COMPANY_ID, website: 'https://seller-replay.example/', pages: [], ...UNDERSTANDING_AUTHORITY },
    { startToCloseTimeout: '60s', outcome: { result: undefined } },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'persistPublicContacts',
    { workspaceId: WORKSPACE, companyId: COMPANY_ID, website: 'https://seller-replay.example/', pages: [], ...UNDERSTANDING_AUTHORITY },
    { startToCloseTimeout: '60s', outcome: { result: undefined } },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'extractAndPersistProfile',
    { workspaceId: WORKSPACE, companyId: COMPANY_ID, website: 'https://seller-replay.example/', text: 'Synthetic seller homepage', ...UNDERSTANDING_AUTHORITY },
    { startToCloseTimeout: '900s', heartbeatTimeout: '120s', maximumAttempts: 5, initialInterval: '5s', outcome: { result: undefined } },
  );
  task = history.workflowTask();
  history.activity(
    task,
    'setStatus',
    { workspaceId: WORKSPACE, companyId: COMPANY_ID, status: 'REVIEW', ...UNDERSTANDING_AUTHORITY },
    { startToCloseTimeout: '60s', outcome: { result: undefined } },
  );
  history.workflowCompleted(history.workflowTask());
  return history;
}

function buildDiscoveryV3History(outcome: 'completed' | 'failed'): OfflineReplayHistory {
  const command = {
    executionContractVersion: 3 as const,
    workspaceId: WORKSPACE,
    runId: RUN_ID,
    planId: PLAN_ID,
    icpId: ICP_ID,
    attemptId: ATTEMPT_ID,
    requestSha256: 'd'.repeat(64),
    taskQueue: 'batch-discovery' as const,
    dispatchExpiresAt: '2026-11-27T03:00:00.000Z',
  };
  const history = new OfflineReplayHistory('discoveryExecutionV3Workflow', command);
  let task = history.workflowTask();
  if (outcome === 'completed') {
    history.activity(task, 'dispatchDiscoveryV3', command, {
      startToCloseTimeout: '11700s',
      heartbeatTimeout: '60s',
      maximumAttempts: 2,
      outcome: { result: undefined },
    });
    history.workflowCompleted(history.workflowTask());
    return history;
  }
  const cause = ApplicationFailure.create({
    message: 'DISCOVERY_V3_EXECUTOR_UNAVAILABLE',
    type: 'DISCOVERY_V3_EXECUTOR_UNAVAILABLE',
    nonRetryable: true,
  });
  history.activity(task, 'dispatchDiscoveryV3', command, {
    startToCloseTimeout: '11700s',
    heartbeatTimeout: '60s',
    maximumAttempts: 2,
    outcome: { failure: cause },
  });
  task = history.workflowTask();
  history.activity(task, 'failDiscoveryV3', command, {
    startToCloseTimeout: '60s',
    maximumAttempts: 3,
    outcome: { result: undefined },
  });
  history.workflowFailed(
    history.workflowTask(),
    new ActivityFailure('Activity task failed', 'dispatchDiscoveryV3', '1', 'NON_RETRYABLE_FAILURE', 'offline-replay-fixture', cause),
  );
  return history;
}

describe('A11 offline Temporal replay for both v2 modes, understanding, and v3 (0 external calls)', () => {
  let workflowBundle: WorkflowBundle;

  beforeAll(async () => {
    workflowBundle = await withOfflineNetworkGuard(() =>
      bundleWorkflowCode({
        workflowsPath: resolve(import.meta.dirname, 'customer-workflows.ts'),
      }),
    );
  }, 180_000);

  it.each([
    ['enforce', ENFORCE_DISCOVERY_AUTHORITY],
    ['bypass', BYPASS_DISCOVERY_AUTHORITY],
  ] as const)('replays ordinary v2 discoveryWorkflow (%s binding) with 0 external calls', async (label, authority) => {
    const history = buildOrdinaryDiscoveryV2History(authority);
    await runOfflineReplay(
      { workflowBundle },
      { events: history.events },
      `ordinary-v2-${label}`,
    );
  }, 60_000);

  it.each([
    ['enforce-async-l2', ENFORCE_DISCOVERY_AUTHORITY, 'async-l2-microbatch'],
    ['bypass-async-l2', BYPASS_DISCOVERY_AUTHORITY, 'async-l2-microbatch'],
    ['enforce-inline-l2', ENFORCE_DISCOVERY_AUTHORITY, 'legacy-inline-l2'],
  ] as const)(
    'replays streaming v2 discoveryStreamingWorkflow (%s) with 0 external calls',
    async (label, authority, mode) => {
      const history = buildStreamingDiscoveryV2History(authority, mode);
      await runOfflineReplay(
        { workflowBundle },
        { events: history.events },
        `streaming-v2-${label}`,
      );
    },
    60_000,
  );

  it.each([
    ['enforce', ENFORCE_DISCOVERY_AUTHORITY],
    ['bypass', BYPASS_DISCOVERY_AUTHORITY],
  ] as const)('replays streamingL2EnrichmentWorkflow (%s binding) with 0 external calls', async (label, authority) => {
    const history = buildStreamingL2ChildHistory(authority);
    await runOfflineReplay(
      { workflowBundle },
      { events: history.events },
      `streaming-l2-${label}`,
    );
  }, 60_000);

  it('replays homomorphic v2 understandingWorkflow with 0 external calls', async () => {
    const history = buildUnderstandingV2History();
    await runOfflineReplay(
      { workflowBundle },
      { events: history.events },
      'understanding-v2',
    );
  }, 60_000);

  it.each(['completed', 'failed'] as const)(
    'replays native v3 discoveryExecutionV3Workflow (%s) with 0 external calls',
    async (outcome) => {
      const history = buildDiscoveryV3History(outcome);
      await runOfflineReplay(
        { workflowBundle },
        { events: history.events },
        `discovery-v3-${outcome}`,
      );
    },
    60_000,
  );

  it('fails closed on nondeterministic streaming history mutation (anti-false-green)', async () => {
    const mutated = buildStreamingDiscoveryV2History(ENFORCE_DISCOVERY_AUTHORITY, 'async-l2-microbatch');
    const firstActivity = mutated.events.find(
      (ev) => ev.eventType === 'EVENT_TYPE_ACTIVITY_TASK_SCHEDULED',
    ) as { activityTaskScheduledEventAttributes: { activityType: { name: string } } };
    firstActivity.activityTaskScheduledEventAttributes.activityType.name = 'unexpectedMutatedActivity';

    await expect(
      runOfflineReplay(
        { workflowBundle },
        { events: mutated.events },
        'streaming-v2-mutated-negative',
      ),
    ).rejects.toMatchObject({
      name: 'DeterminismViolationError',
      message: expect.stringContaining('Nondeterminism'),
    });
  }, 60_000);

  it('blocks outbound fetch, node:http/https, raw net/tls sockets, child processes, worker threads, and Temporal connections inside the offline guard (local negative control)', async () => {
    let loopbackHits = 0;
    const receiver: Server = createServer((_req, res) => {
      loopbackHits += 1;
      res.statusCode = 200;
      res.end('ok');
    });
    await new Promise<void>((done) => receiver.listen(0, '127.0.0.1', done));
    const { port } = receiver.address() as AddressInfo;
    const loopbackUrl = `http://127.0.0.1:${port}/probe`;

    try {
      const httpMod = nodeRequire('node:http') as typeof import('node:http');
      const httpsMod = nodeRequire('node:https') as typeof import('node:https');
      const netMod = nodeRequire('node:net') as typeof import('node:net');
      const tlsMod = nodeRequire('node:tls') as typeof import('node:tls');
      const cpMod = nodeRequire('node:child_process') as typeof import('node:child_process');
      const wtMod = nodeRequire('node:worker_threads') as typeof import('node:worker_threads');

      // 1) global fetch blocked
      await expect(
        withOfflineNetworkGuard(async () => {
          await fetch(loopbackUrl);
        }),
      ).rejects.toBeInstanceOf(OfflineReplayNetworkError);

      // 2) node:http default module get/request blocked
      await expect(
        withOfflineNetworkGuard(async () => {
          httpMod.get(loopbackUrl);
        }),
      ).rejects.toBeInstanceOf(OfflineReplayNetworkError);

      // 3) pre-bound named ESM import `request` from node:http blocked at net.createConnection / Socket.connect
      await expect(
        withOfflineNetworkGuard(async () => {
          await new Promise<void>((resolveReq, rejectReq) => {
            const req = namedHttpRequest(loopbackUrl, () => resolveReq());
            req.on('error', rejectReq);
            req.end();
          });
        }),
      ).rejects.toBeInstanceOf(OfflineReplayNetworkError);

      // 4) node:https request blocked
      await expect(
        withOfflineNetworkGuard(async () => {
          httpsMod.request(`https://127.0.0.1:${port}/probe`);
        }),
      ).rejects.toBeInstanceOf(OfflineReplayNetworkError);

      // 5) raw net.connect and Socket.prototype.connect blocked
      await expect(
        withOfflineNetworkGuard(async () => {
          netMod.connect({ host: '127.0.0.1', port });
        }),
      ).rejects.toBeInstanceOf(OfflineReplayNetworkError);
      await expect(
        withOfflineNetworkGuard(async () => {
          new netMod.Socket().connect({ host: '127.0.0.1', port });
        }),
      ).rejects.toBeInstanceOf(OfflineReplayNetworkError);

      // 6) raw tls.connect blocked
      await expect(
        withOfflineNetworkGuard(async () => {
          tlsMod.connect({ host: '127.0.0.1', port });
        }),
      ).rejects.toBeInstanceOf(OfflineReplayNetworkError);

      // 7) child_process creation blocked (including reviewer repro: spawning Node for native HTTP)
      const childHttpProbeScript = `const http = require('node:http'); console.log(typeof http.request);`;
      await expect(
        withOfflineNetworkGuard(async () => {
          cpMod.spawn(process.execPath, ['-e', childHttpProbeScript]);
        }),
      ).rejects.toMatchObject({
        name: 'OfflineReplayNetworkError',
        channel: 'offline-guard',
        target: expect.stringContaining('node:child_process.spawn'),
      });
      await expect(
        withOfflineNetworkGuard(async () => {
          namedChildSpawn(process.execPath, ['-e', childHttpProbeScript]);
        }),
      ).rejects.toBeInstanceOf(OfflineReplayNetworkError);
      await expect(
        withOfflineNetworkGuard(async () => {
          cpMod.fork(resolve(import.meta.dirname, 'customer-workflows.ts'));
        }),
      ).rejects.toMatchObject({
        name: 'OfflineReplayNetworkError',
        channel: 'offline-guard',
        target: expect.stringContaining('node:child_process.fork'),
      });
      await expect(
        withOfflineNetworkGuard(async () => {
          cpMod.execFile(process.execPath, ['-e', 'process.exit(0)']);
        }),
      ).rejects.toMatchObject({
        name: 'OfflineReplayNetworkError',
        channel: 'offline-guard',
        target: expect.stringContaining('node:child_process.execFile'),
      });
      await expect(
        withOfflineNetworkGuard(async () => {
          cpMod.spawnSync(process.execPath, ['-e', childHttpProbeScript]);
        }),
      ).rejects.toMatchObject({
        name: 'OfflineReplayNetworkError',
        channel: 'offline-guard',
        target: expect.stringContaining('node:child_process.spawnSync'),
      });
      await expect(
        withOfflineNetworkGuard(async () => {
          namedChildSpawnSync(process.execPath, ['-e', childHttpProbeScript]);
        }),
      ).rejects.toBeInstanceOf(OfflineReplayNetworkError);
      await expect(
        withOfflineNetworkGuard(async () => {
          cpMod.exec(`${process.execPath} -e "process.exit(0)"`);
        }),
      ).rejects.toMatchObject({
        name: 'OfflineReplayNetworkError',
        channel: 'offline-guard',
        target: expect.stringContaining('node:child_process.exec'),
      });
      await expect(
        withOfflineNetworkGuard(async () => {
          cpMod.execSync(`${process.execPath} -e "process.exit(0)"`);
        }),
      ).rejects.toMatchObject({
        name: 'OfflineReplayNetworkError',
        channel: 'offline-guard',
        target: expect.stringContaining('node:child_process.execSync'),
      });
      await expect(
        withOfflineNetworkGuard(async () => {
          cpMod.execFileSync(process.execPath, ['-e', 'process.exit(0)']);
        }),
      ).rejects.toMatchObject({
        name: 'OfflineReplayNetworkError',
        channel: 'offline-guard',
        target: expect.stringContaining('node:child_process.execFileSync'),
      });

      // 8) worker_threads.Worker blocked (non-allowlisted eval & file entry, both CJS and ESM)
      await expect(
        withOfflineNetworkGuard(async () => {
          new wtMod.Worker('process.exit(0)', { eval: true });
        }),
      ).rejects.toMatchObject({
        name: 'OfflineReplayNetworkError',
        channel: 'offline-guard',
        target: expect.stringContaining('node:worker_threads.Worker'),
      });
      await expect(
        withOfflineNetworkGuard(async () => {
          new NamedNodeWorker(resolve(import.meta.dirname, 'customer-workflows.ts'));
        }),
      ).rejects.toMatchObject({
        name: 'OfflineReplayNetworkError',
        channel: 'offline-guard',
        target: expect.stringContaining('node:worker_threads.Worker'),
      });

      // 9) Temporal connection entry points blocked (NativeConnection & client Connection)
      await expect(
        withOfflineNetworkGuard(async () => {
          await NativeConnection.connect({ address: `127.0.0.1:${port}` });
        }),
      ).rejects.toMatchObject({
        name: 'OfflineReplayNetworkError',
        channel: 'offline-guard',
        target: expect.stringContaining('@temporalio/worker.NativeConnection.connect'),
      });
      await expect(
        withOfflineNetworkGuard(async () => {
          await TemporalClientConnection.connect({ address: `127.0.0.1:${port}` });
        }),
      ).rejects.toMatchObject({
        name: 'OfflineReplayNetworkError',
        channel: 'offline-guard',
        target: expect.stringContaining('@temporalio/client.Connection.connect'),
      });
      await expect(
        withOfflineNetworkGuard(async () => {
          TemporalClientConnection.lazy({ address: `127.0.0.1:${port}` });
        }),
      ).rejects.toMatchObject({
        name: 'OfflineReplayNetworkError',
        channel: 'offline-guard',
        target: expect.stringContaining('@temporalio/client.Connection.lazy'),
      });

      // 10) even if caller swallows the error (network, child_process, worker, or Temporal connect),
      // the offline guard still counts the attempt and fails closed on exit
      await expect(
        withOfflineNetworkGuard(async () => {
          try {
            httpMod.get(loopbackUrl);
          } catch {
            // intentionally swallowed
          }
          try {
            cpMod.spawn(process.execPath, ['-e', childHttpProbeScript]);
          } catch {
            // intentionally swallowed
          }
          try {
            await NativeConnection.connect({ address: `127.0.0.1:${port}` });
          } catch {
            // intentionally swallowed
          }
        }),
      ).rejects.toMatchObject({
        name: 'OfflineReplayNetworkError',
        channel: 'offline-guard',
        target: expect.stringContaining('detected 3 outbound attempt(s)'),
      });

      expect(loopbackHits).toBe(0);
    } finally {
      await new Promise<void>((done, fail) => receiver.close((err) => (err ? fail(err) : done())));
    }
  }, 30_000);

  it('preserves unrelated caller global stubs and restores fetch and module identities on both normal return and thrown errors', async () => {
    const httpMod = nodeRequire('node:http') as typeof import('node:http');
    const cpMod = nodeRequire('node:child_process') as typeof import('node:child_process');
    const wtMod = nodeRequire('node:worker_threads') as typeof import('node:worker_threads');
    const originalFetch = globalThis.fetch;
    const originalHttpRequest = httpMod.request;
    const originalSpawn = cpMod.spawn;
    const originalWorker = wtMod.Worker;
    const originalNativeConnect = NativeConnection.connect;
    const originalClientLazy = TemporalClientConnection.lazy;

    const outerFetch = vi.fn<typeof fetch>(() => Promise.resolve(new Response('outer-fetch')));
    // Install the two outer stubs by property descriptor and restore exactly those two
    // afterwards, so stubs registered by enclosing fixtures survive this test.
    const fetchDescriptor = Object.getOwnPropertyDescriptor(globalThis, 'fetch');
    const sentinelDescriptor = Object.getOwnPropertyDescriptor(globalThis, '__offlineGuardOuterSentinel');
    const originalSentinel = Reflect.get(globalThis, '__offlineGuardOuterSentinel');
    const restoreOwn = (key: string, descriptor: PropertyDescriptor | undefined) => {
      if (descriptor) Object.defineProperty(globalThis, key, descriptor);
      else Reflect.deleteProperty(globalThis, key);
    };
    Object.defineProperty(globalThis, '__offlineGuardOuterSentinel', {
      value: 'outer',
      configurable: true,
      enumerable: true,
      writable: true,
    });
    Object.defineProperty(globalThis, 'fetch', {
      value: outerFetch,
      configurable: true,
      enumerable: fetchDescriptor?.enumerable ?? true,
      writable: true,
    });

    try {
      // Normal return preserves unrelated outer stub and outer fetch stub
      await expect(withOfflineNetworkGuard(async () => 'ok')).resolves.toBe('ok');
      expect(Reflect.get(globalThis, '__offlineGuardOuterSentinel')).toBe('outer');
      expect(globalThis.fetch).toBe(outerFetch);
      expect(httpMod.request).toBe(originalHttpRequest);
      expect(cpMod.spawn).toBe(originalSpawn);
      expect(wtMod.Worker).toBe(originalWorker);
      expect(NativeConnection.connect).toBe(originalNativeConnect);
      expect(TemporalClientConnection.lazy).toBe(originalClientLazy);

      // Thrown user error preserves unrelated outer stub and outer fetch stub
      await expect(
        withOfflineNetworkGuard(async () => {
          throw new Error('caller-boom');
        }),
      ).rejects.toThrow('caller-boom');
      expect(Reflect.get(globalThis, '__offlineGuardOuterSentinel')).toBe('outer');
      expect(globalThis.fetch).toBe(outerFetch);

      // Blocked fetch inside guard does not invoke outerFetch, then restores outerFetch and sentinel
      await expect(
        withOfflineNetworkGuard(async () => {
          await fetch('http://127.0.0.1:1/blocked');
        }),
      ).rejects.toBeInstanceOf(OfflineReplayNetworkError);
      expect(outerFetch).not.toHaveBeenCalled();
      expect(Reflect.get(globalThis, '__offlineGuardOuterSentinel')).toBe('outer');
      expect(globalThis.fetch).toBe(outerFetch);
      expect(httpMod.request).toBe(originalHttpRequest);
      expect(cpMod.spawn).toBe(originalSpawn);
      expect(wtMod.Worker).toBe(originalWorker);
      expect(NativeConnection.connect).toBe(originalNativeConnect);
      expect(TemporalClientConnection.lazy).toBe(originalClientLazy);
    } finally {
      restoreOwn('fetch', fetchDescriptor);
      restoreOwn('__offlineGuardOuterSentinel', sentinelDescriptor);
    }

    expect(globalThis.fetch).toBe(originalFetch);
    expect(Reflect.get(globalThis, '__offlineGuardOuterSentinel')).toBe(originalSentinel);
  }, 15_000);
});
