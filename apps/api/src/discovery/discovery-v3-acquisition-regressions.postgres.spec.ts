import 'reflect-metadata';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { Module, ValidationPipe, VersioningType } from '@nestjs/common';
import { NestFactory, Reflector } from '@nestjs/core';
import type { NestExpressApplication } from '@nestjs/platform-express';
import { PrismaClient, type Prisma } from '@prisma/client';
import { exportJWK, generateKeyPair, SignJWT, type KeyLike } from 'jose';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AuthGuard } from '../auth/auth.guard';
import {
  DISCOVERY_V3_JWT_CLAIM,
  discoveryV3Attempt,
  discoveryV3RequestSha256,
  type DiscoveryV3TaskClaim,
} from '../auth/discovery-v3-admission-contract';
import { JwksTokenVerifier } from '../auth/jwks-token-verifier';
import type { RequestContext } from '../auth/request-context';
import { createRolesToScopesPolicy, ROLES_TO_SCOPES_POLICY } from '../auth/scopes';
import { ScopesGuard } from '../auth/scopes.guard';
import { TokenVerifier } from '../auth/token-verifier';
import { GlobalHttpExceptionFilter } from '../common/http-exception.filter';
import type { ExecutionBudgetAuthorityService } from '../execution-budget/execution-budget-authority.service';
import { EXECUTION_BUDGET_GRANT_HEADER } from '../execution-budget/execution-budget-grant.decorator';
import { ModelRouter } from '../model-gateway/model-router';
import { RouterModelGateway } from '../model-gateway/router-model-gateway';
import {
  createPrismaTenantDailyCostReader,
  TenantDailyCostAnomalyError,
  TenantDailyCostBreaker,
} from '../model-gateway/tenant-daily-cost-breaker';
import { PrismaService } from '../prisma/prisma.service';
import { OutboxRelayService } from '../relay/outbox-relay.service';
import {
  hasVersionedDiscoveryCompletion,
  matchesDiscoveryCompletionV3,
} from '../runtime/discovery-completion-contract';
import { parseDiscoveryV3Dispatch } from '../runtime/discovery-v3-dispatch-contract';
import { claimDiscoveryV3Dispatch } from '../temporal/discovery-v3.worker-activities';
import { formatTenantWorkflowId } from '../temporal/tenant-workflow-id';
import type { TemporalClient } from '../temporal/temporal.client';
import { projectModelResultForReplay } from '../durable-results/model-result-replay';
import { RateLimiter } from '../tools/rate-limiter';
import { wikidataTool } from '../tools/builtin-tools';
import { createSerperSearchTool } from '../tools/search-provider-tools';
import { ToolBroker } from '../tools/tool-broker';
import { ToolRegistry } from '../tools/tool-registry';
import type { BudgetStore } from '../tools/budget-store';
import { serperSearch } from '../adapters/search-providers';
import {
  admitDiscoveryV3,
  type DiscoveryV3Runtime,
} from './discovery-v3-admission';
import { withDiscoveryV3OperationScope } from './discovery-v3-operation-scope';
import {
  DiscoveryV3OperationStore,
  type DiscoveryV3OperationInput,
} from './discovery-v3-operations';
import {
  cancelQueuedDiscoveryV3,
  discoveryV3WatchdogReason,
  finalizeDiscoveryV3,
  readDiscoveryV3RunForUpdate,
} from './discovery-v3-terminal';
import { DiscoveryController } from './discovery.controller';
import { DiscoveryService } from './discovery.service';
import type { DiscoveryProviderRegistry } from './provider.registry';
import { ContactEnrichmentService } from './enrich-contacts.service';
import { DISCOVERY_COMPANY_MATERIALIZATION_CONTRACT_VERSION } from './discovery-company-materialization-ctx';

const adminUrl = process.env.DISCOVERY_V3_TEST_ADMIN_URL;
const relayUrl = process.env.DISCOVERY_V3_TEST_RELAY_URL;
const appUrl = process.env.APP_DATABASE_URL;
const enabled = Boolean(adminUrl && relayUrl && appUrl);

if (enabled) {
  for (const raw of [adminUrl!, relayUrl!, appUrl!]) {
    const parsed = new URL(raw);
    if (
      parsed.hostname !== '127.0.0.1' ||
      parsed.port === '15433' ||
      !parsed.pathname.endsWith('_test')
    ) {
      throw new Error(
        'discovery v3 acquisition regressions require an isolated loopback *_test database',
      );
    }
  }
}

interface SigningKey {
  readonly kid: string;
  readonly privateKey: KeyLike;
  readonly publicJwk: Record<string, unknown>;
}

const JWKS_ISSUER = 'https://saas-identity.example.test/';
const JWKS_AUDIENCE = 'global-api';
const ROLE_POLICY = createRolesToScopesPolicy(
  {
    AUTH_ROLE_SCOPE_MAP_JSON: JSON.stringify({
      'saas-admin': ['acquisition:read', 'acquisition:write'],
      'saas-member': ['acquisition:read', 'acquisition:write'],
      viewer: ['acquisition:read'],
      operator: ['acquisition:read', 'acquisition:write'],
    }),
  },
  'pilot',
);

async function makeSigningKey(kid: string): Promise<SigningKey> {
  const pair = await generateKeyPair('RS256');
  return {
    kid,
    privateKey: pair.privateKey,
    publicJwk: {
      ...(await exportJWK(pair.publicKey)),
      alg: 'RS256',
      use: 'sig',
      kid,
    },
  };
}

async function signTenantJwt(
  key: SigningKey,
  params: {
    readonly workspaceId: string;
    readonly userId: string;
    readonly roles: readonly string[];
    readonly ttl?: string;
    readonly issuer?: string;
    readonly audience?: string;
    readonly discoveryExecutionV3?: unknown;
  },
): Promise<string> {
  return new SignJWT({
    workspace_id: params.workspaceId,
    roles: [...params.roles],
    ...(params.discoveryExecutionV3 !== undefined
      ? { [DISCOVERY_V3_JWT_CLAIM]: params.discoveryExecutionV3 }
      : {}),
  })
    .setProtectedHeader({ alg: 'RS256', kid: key.kid })
    .setIssuer(params.issuer ?? JWKS_ISSUER)
    .setAudience(params.audience ?? JWKS_AUDIENCE)
    .setSubject(params.userId)
    .setIssuedAt()
    .setExpirationTime(params.ttl ?? '60s')
    .sign(key.privateKey);
}

Reflect.defineMetadata('design:paramtypes', [DiscoveryService, ContactEnrichmentService], DiscoveryController);
Reflect.defineMetadata('design:paramtypes', [TokenVerifier, Object], AuthGuard);
Reflect.defineMetadata('design:paramtypes', [Reflector], ScopesGuard);

async function createTenantPlanFixture(owner: PrismaClient, status: 'DRAFT' | 'READY' = 'READY') {
  const workspaceId = randomUUID();
  await owner.workspace.create({ data: { id: workspaceId, name: 'Acquisition regression workspace' } });
  const company = await owner.companyProfile.create({ data: { workspaceId, name: 'Regression Seller' } });
  const icp = await owner.icpDefinition.create({ data: { workspaceId, companyId: company.id, name: 'Regression ICP' } });
  const plan = await owner.discoveryQueryPlan.create({
    data: { workspaceId, icpId: icp.id, status, queries: [] },
  });
  return { workspaceId, company, icp, plan };
}

function buildValidV2BudgetBinding(workspaceId: string, purpose: 'discovery.run' | 'understanding.run', subjectType: 'discovery_run' | 'company') {
  const sha = 'a'.repeat(64);
  return {
    authorityId: randomUUID(),
    replay: false,
    scopeKey: workspaceId,
    accountKey: `${purpose}:${subjectType}:request:${sha}:${sha}`,
    purpose,
    subjectType,
    subjectId: `request:${sha}`,
    requestSha256: sha,
  };
}

describe.runIf(enabled)('A08–A13 Backend acquisition regressions on PostgreSQL', () => {
  let jwksServer: Server;
  let jwksUri: string;
  let trustedKey: SigningKey;
  let untrustedKey: SigningKey;

  beforeAll(async () => {
    [trustedKey, untrustedKey] = await Promise.all([
      makeSigningKey('saas-trusted-k1'),
      makeSigningKey('foreign-untrusted-k1'),
    ]);
    jwksServer = createServer((_req, res) => {
      res.setHeader('Content-Type', 'application/json');
      res.end(JSON.stringify({ keys: [trustedKey.publicJwk] }));
    });
    await new Promise<void>((resolve) => jwksServer.listen(0, '127.0.0.1', resolve));
    const addr = jwksServer.address() as AddressInfo;
    jwksUri = `http://127.0.0.1:${addr.port}/jwks`;
  });

  afterAll(async () => {
    await new Promise<void>((resolve, reject) =>
      jwksServer.close((err) => (err ? reject(err) : resolve())),
    );
  });

  it('A08: admits signed BFF and direct v3 via loopback HTTP 202 without legacy quote/grant, and rejects legacy fields, bad issuers, roles, and mismatched bindings', async () => {
    const owner = new PrismaClient({ datasourceUrl: adminUrl });
    const app = new PrismaService();
    let httpApp: NestExpressApplication | undefined;
    try {
      const { workspaceId, icp, plan } = await createTenantPlanFixture(owner, 'READY');
      const otherPlan = await owner.discoveryQueryPlan.create({
        data: { workspaceId, icpId: icp.id, status: 'READY', queries: [] },
      });
      const draftPlan = await owner.discoveryQueryPlan.create({
        data: { workspaceId, icpId: icp.id, status: 'DRAFT', queries: [] },
      });
      const foreign = await createTenantPlanFixture(owner, 'READY');

      // Legacy budget/grant authority and budget store must never be consulted on v3.
      const legacyAuthority = {
        verifyWorkspaceGrant: vi.fn(async () => {
          throw new Error('legacy grant verifier must not be called on v3');
        }),
        consumeVerifiedWorkspaceGrantInTransaction: vi.fn(async () => {
          throw new Error('legacy grant consumer must not be called on v3');
        }),
      } as unknown as ExecutionBudgetAuthorityService;
      const legacyBudgetStore = {
        reserve: vi.fn(async () => {
          throw new Error('legacy budget store must not be called on v3');
        }),
      } as unknown as BudgetStore;
      const runtime: DiscoveryV3Runtime = {
        readyForNewAdmission: async () => true,
        legacyAdmissionDisabled: false,
      };
      const service = new DiscoveryService(
        app,
        {} as DiscoveryProviderRegistry,
        legacyAuthority,
        legacyBudgetStore,
        undefined,
        runtime,
      );
      const verifier = new JwksTokenVerifier({
        AUTH_JWKS_URI: jwksUri,
        AUTH_ISSUER: JWKS_ISSUER,
        AUTH_AUDIENCE: JWKS_AUDIENCE,
        AUTH_CLOCK_SKEW_S: '1',
      });

      @Module({
        controllers: [DiscoveryController],
        providers: [
          { provide: DiscoveryService, useValue: service },
          { provide: ContactEnrichmentService, useValue: {} as ContactEnrichmentService },
          { provide: TokenVerifier, useValue: verifier },
          { provide: ROLES_TO_SCOPES_POLICY, useValue: ROLE_POLICY },
          { provide: AuthGuard, useValue: new AuthGuard(verifier, ROLE_POLICY) },
          { provide: ScopesGuard, useValue: new ScopesGuard(new Reflector()) },
        ],
      })
      class A08HttpTestModule {}

      httpApp = await NestFactory.create<NestExpressApplication>(A08HttpTestModule, {
        logger: false,
        abortOnError: false,
      });
      httpApp.setGlobalPrefix('api');
      httpApp.enableVersioning({ type: VersioningType.URI, defaultVersion: '1' });
      httpApp.useGlobalPipes(new ValidationPipe({ transform: true, whitelist: true }));
      httpApp.useGlobalFilters(new GlobalHttpExceptionFilter());
      await httpApp.listen(0, '127.0.0.1');
      const origin = `http://127.0.0.1:${(httpApp.getHttpServer().address() as AddressInfo).port}`;

      const executeViaHttp = async (
        token: string,
        targetPlanId: string,
        dto?: Record<string, unknown>,
        grantHeader?: string,
      ) => {
        const res = await fetch(`${origin}/api/v1/query-plans/${targetPlanId}/execute`, {
          method: 'POST',
          headers: {
            authorization: `Bearer ${token}`,
            'content-type': 'application/json',
            ...(grantHeader !== undefined ? { [EXECUTION_BUDGET_GRANT_HEADER]: grantHeader } : {}),
          },
          body: JSON.stringify(dto ?? {}),
        });
        return {
          status: res.status,
          body: (await res.json()) as { data?: Record<string, unknown>; error?: { code?: string } },
        };
      };

      const actorId = randomUUID();
      const attemptId = discoveryV3Attempt(workspaceId, plan.id);
      const task = { taskId: randomUUID(), taskRunId: randomUUID() };
      const digest = discoveryV3RequestSha256({
        workspaceId,
        actorId,
        planId: plan.id,
        attemptId,
        task,
      });
      const validClaim: DiscoveryV3TaskClaim = {
        workspaceId,
        planId: plan.id,
        taskId: task.taskId,
        taskRunId: task.taskRunId,
        attemptId,
        requestSha256: digest,
        expectedIcpId: icp.id,
        admissionMode: 'dispatch',
      };

      // Positive 1: signed BFF task token admits v3 over HTTP 202 with zero legacy budget/grant calls.
      const bffToken = await signTenantJwt(trustedKey, {
        workspaceId,
        userId: actorId,
        roles: ['saas-admin'],
        discoveryExecutionV3: validClaim,
      });
      const bffReply = await executeViaHttp(bffToken, plan.id, {});
      expect(bffReply.status).toBe(202);
      expect(bffReply.body.data).toMatchObject({
        planId: plan.id,
        icpId: icp.id,
        status: 'QUEUED',
        executionContractVersion: 3,
        attemptId,
        requestSha256: digest,
        replayed: false,
      });

      // Positive 2: direct caller (no task claim) with executionContractVersion=3 admits over HTTP 202.
      const directActor = randomUUID();
      const directToken = await signTenantJwt(trustedKey, {
        workspaceId,
        userId: directActor,
        roles: ['saas-member'],
      });
      const directReply = await executeViaHttp(directToken, otherPlan.id, {
        executionContractVersion: 3,
      });
      expect(directReply.status).toBe(202);
      expect(directReply.body.data).toMatchObject({
        planId: otherPlan.id,
        status: 'QUEUED',
        executionContractVersion: 3,
        replayed: false,
      });
      const directRun = await owner.discoveryRun.findUniqueOrThrow({
        where: { id: String(directReply.body.data!.runId) },
      });
      expect(directRun.taskRef).toBeNull();
      const bffRun = await owner.discoveryRun.findUniqueOrThrow({
        where: { id: String(bffReply.body.data!.runId) },
      });
      expect(bffRun.taskRef).toMatchObject({
        taskId: task.taskId,
        taskRunId: task.taskRunId,
        workspaceId,
        planId: plan.id,
        attemptId,
        requestSha256: digest,
      });

      const baselineRuns = await owner.discoveryRun.count({ where: { workspaceId } });
      const baselineOutbox = await owner.outboxEvent.count({ where: { workspaceId } });
      expect(baselineRuns).toBe(2);
      expect(baselineOutbox).toBe(2);

      // Refusal 1: generic BFF legacy taskRef or legacy X-Execution-Budget-Grant header rejected with 400.
      const legacyTaskRefRes = await executeViaHttp(directToken, draftPlan.id, {
        executionContractVersion: 3,
        taskRef: { taskId: randomUUID(), taskRunId: randomUUID() },
      });
      expect(legacyTaskRefRes.status).toBe(400);
      expect(legacyTaskRefRes.body.error?.code).toBe('DISCOVERY_V3_LEGACY_FIELDS');

      const legacyGrantHeaderRes = await executeViaHttp(
        directToken,
        draftPlan.id,
        { executionContractVersion: 3 },
        'legacy.grant.jws',
      );
      expect(legacyGrantHeaderRes.status).toBe(400);
      expect(legacyGrantHeaderRes.body.error?.code).toBe('DISCOVERY_V3_LEGACY_FIELDS');

      // Refusal 2: untrusted signer, wrong issuer, bad role on task claim, viewer role, wrong route for task token.
      const foreignSignerToken = await signTenantJwt(untrustedKey, {
        workspaceId,
        userId: actorId,
        roles: ['saas-admin'],
        discoveryExecutionV3: validClaim,
      });
      const foreignSignerRes = await executeViaHttp(foreignSignerToken, plan.id, {});
      expect(foreignSignerRes.status).toBe(401);
      expect(foreignSignerRes.body.error?.code).toBe('TOKEN_INVALID');

      const wrongIssuerToken = await signTenantJwt(trustedKey, {
        workspaceId,
        userId: actorId,
        roles: ['saas-admin'],
        issuer: 'https://evil-issuer.example.test/',
        discoveryExecutionV3: validClaim,
      });
      const wrongIssuerRes = await executeViaHttp(wrongIssuerToken, plan.id, {});
      expect(wrongIssuerRes.status).toBe(401);
      expect(wrongIssuerRes.body.error?.code).toBe('TOKEN_INVALID');

      const operatorTaskToken = await signTenantJwt(trustedKey, {
        workspaceId,
        userId: actorId,
        roles: ['operator'],
        discoveryExecutionV3: validClaim,
      });
      const operatorTaskRes = await executeViaHttp(operatorTaskToken, plan.id, {});
      expect(operatorTaskRes.status).toBe(401);
      expect(operatorTaskRes.body.error?.code).toBe('TOKEN_INVALID');

      const viewerToken = await signTenantJwt(trustedKey, {
        workspaceId,
        userId: actorId,
        roles: ['viewer'],
      });
      const viewerRes = await executeViaHttp(viewerToken, draftPlan.id, { executionContractVersion: 3 });
      expect(viewerRes.status).toBe(403);
      expect(viewerRes.body.error?.code).toBe('SCOPE_REQUIRED');

      const nonExecuteHttp = await fetch(`${origin}/api/v1/query-plans/${plan.id}/execution-context`, {
        method: 'GET',
        headers: { authorization: `Bearer ${bffToken}` },
      });
      expect(nonExecuteHttp.status).toBe(403);
      expect(((await nonExecuteHttp.json()) as { error?: { code?: string } }).error?.code).toBe('TOKEN_SCOPE_INVALID');

      // Refusal 3: wrong plan, tampered digest, cross-tenant plan, DRAFT plan, expired dispatchNotAfter.
      const wrongPlanRes = await executeViaHttp(bffToken, otherPlan.id, {});
      expect(wrongPlanRes.status).toBe(400);
      expect(wrongPlanRes.body.error?.code).toBe('DISCOVERY_V3_TASK_BINDING_MISMATCH');

      const badDigestToken = await signTenantJwt(trustedKey, {
        workspaceId,
        userId: actorId,
        roles: ['saas-admin'],
        discoveryExecutionV3: { ...validClaim, requestSha256: 'f'.repeat(64) },
      });
      const badDigestRes = await executeViaHttp(badDigestToken, plan.id, {});
      expect(badDigestRes.status).toBe(400);
      expect(badDigestRes.body.error?.code).toBe('DISCOVERY_V3_TASK_BINDING_MISMATCH');

      const crossTenantRes = await executeViaHttp(directToken, foreign.plan.id, { executionContractVersion: 3 });
      expect(crossTenantRes.status).toBe(404);
      expect(crossTenantRes.body.error?.code).toBe('NOT_FOUND');

      const draftPlanRes = await executeViaHttp(directToken, draftPlan.id, { executionContractVersion: 3 });
      expect(draftPlanRes.status).toBe(409);
      expect(draftPlanRes.body.error?.code).toBe('INVALID_STATE');

      const freshPlan = await owner.discoveryQueryPlan.create({
        data: { workspaceId, icpId: icp.id, status: 'READY', queries: [] },
      });
      const freshAttempt = discoveryV3Attempt(workspaceId, freshPlan.id);
      const freshTask = { taskId: randomUUID(), taskRunId: randomUUID() };
      const freshDigest = discoveryV3RequestSha256({
        workspaceId,
        actorId,
        planId: freshPlan.id,
        attemptId: freshAttempt,
        task: freshTask,
      });
      const expiredAuthToken = await signTenantJwt(trustedKey, {
        workspaceId,
        userId: actorId,
        roles: ['saas-admin'],
        discoveryExecutionV3: {
          workspaceId,
          planId: freshPlan.id,
          taskId: freshTask.taskId,
          taskRunId: freshTask.taskRunId,
          attemptId: freshAttempt,
          requestSha256: freshDigest,
          admissionMode: 'dispatch',
          dispatchNotAfter: new Date(Date.now() - 5_000).toISOString(),
        },
      });
      const expiredAuthRes = await executeViaHttp(expiredAuthToken, freshPlan.id, {});
      expect(expiredAuthRes.status).toBe(409);
      expect(expiredAuthRes.body.error?.code).toBe('DISCOVERY_V3_DISPATCH_AUTHORIZATION_EXPIRED');

      // Zero extra rows and zero legacy calls across all refusal paths.
      expect(await owner.discoveryRun.count({ where: { workspaceId } })).toBe(baselineRuns);
      expect(await owner.outboxEvent.count({ where: { workspaceId } })).toBe(baselineOutbox);
      expect(await owner.discoveryRun.count({ where: { workspaceId: foreign.workspaceId } })).toBe(0);
      expect(legacyAuthority.verifyWorkspaceGrant).not.toHaveBeenCalled();
      expect(legacyAuthority.consumeVerifiedWorkspaceGrantInTransaction).not.toHaveBeenCalled();
      expect(legacyBudgetStore.reserve).not.toHaveBeenCalled();
    } finally {
      await httpApp?.close();
      await Promise.all([owner.$disconnect(), app.onModuleDestroy()]);
    }
  }, 45_000);

  it('A09: recovers lost 202 via read-only replay without duplicating start events, rejects same-key mutation, and keeps terminal state monotonic under cancel/watchdog races', async () => {
    const owner = new PrismaClient({ datasourceUrl: adminUrl });
    const app = new PrismaService();
    try {
      const { workspaceId, icp, plan } = await createTenantPlanFixture(owner, 'READY');
      const actorId = randomUUID();
      const baseCtx: RequestContext = { workspaceId, userId: actorId, roles: ['saas-admin'] };
      const options = {
        taskQueue: 'batch-discovery',
        runtime: { readyForNewAdmission: async () => true },
      };

      const initialAttempt = discoveryV3Attempt(workspaceId, plan.id);
      const task = { taskId: randomUUID(), taskRunId: randomUUID() };
      const digest = discoveryV3RequestSha256({
        workspaceId,
        actorId,
        planId: plan.id,
        attemptId: initialAttempt,
        task,
      });
      const readOnlyClaim: DiscoveryV3TaskClaim = {
        workspaceId,
        planId: plan.id,
        ...task,
        attemptId: initialAttempt,
        requestSha256: digest,
        expectedIcpId: icp.id,
        admissionMode: 'read-only',
      };

      // Before admission: read-only recovery reports 404 (not accepted) or 410 (expired not accepted) with 0 DB rows.
      await expect(
        admitDiscoveryV3(app, { ...baseCtx, discoveryV3Task: readOnlyClaim }, plan.id, {}, options),
      ).rejects.toMatchObject({ response: { error: { code: 'DISCOVERY_V3_ATTEMPT_NOT_ACCEPTED' } } });
      await expect(
        admitDiscoveryV3(
          app,
          {
            ...baseCtx,
            discoveryV3Task: {
              ...readOnlyClaim,
              dispatchNotAfter: new Date(Date.now() - 5_000).toISOString(),
            },
          },
          plan.id,
          {},
          options,
        ),
      ).rejects.toMatchObject({
        response: { error: { code: 'DISCOVERY_V3_ATTEMPT_EXPIRED_NOT_ACCEPTED' } },
      });
      expect(await owner.discoveryRun.count({ where: { workspaceId } })).toBe(0);
      expect(await owner.outboxEvent.count({ where: { workspaceId } })).toBe(0);

      // Concurrent same-key admission creates exactly 1 run and 1 DiscoveryRunRequested outbox event.
      const dispatchCtx: RequestContext = {
        ...baseCtx,
        discoveryV3Task: { ...readOnlyClaim, admissionMode: 'dispatch' },
      };
      const [first, second] = await Promise.all([
        admitDiscoveryV3(app, dispatchCtx, plan.id, {}, options),
        admitDiscoveryV3(app, dispatchCtx, plan.id, {}, options),
      ]);
      expect(first.runId).toBe(second.runId);
      expect([first.replayed, second.replayed].sort()).toEqual([false, true]);
      const runId = first.runId;

      const runsBeforeRecovery = await owner.discoveryRun.findMany({
        where: { workspaceId, planId: plan.id },
      });
      expect(runsBeforeRecovery).toHaveLength(1);
      expect(runsBeforeRecovery[0]!.id).toBe(runId);
      const startEventsBeforeRecovery = await owner.outboxEvent.findMany({
        where: { workspaceId, aggregateId: runId, eventType: 'DiscoveryRunRequested' },
      });
      expect(startEventsBeforeRecovery).toHaveLength(1);
      const initialStartEventId = startEventsBeforeRecovery[0]!.eventId;

      // Lost 202 recovery via read-only mode succeeds even when runtime admission is closed
      // and must NOT create any duplicate DiscoveryRun or DiscoveryRunRequested event on the same Run.
      await expect(
        admitDiscoveryV3(
          app,
          { ...baseCtx, discoveryV3Task: readOnlyClaim },
          plan.id,
          { admissionReadOnly: true },
          { taskQueue: 'batch-discovery', runtime: { readyForNewAdmission: async () => false } },
        ),
      ).resolves.toMatchObject({ runId, status: 'QUEUED', replayed: true });

      const runsAfterRecovery = await owner.discoveryRun.findMany({
        where: { workspaceId, planId: plan.id },
      });
      expect(runsAfterRecovery).toHaveLength(1);
      expect(runsAfterRecovery[0]!.id).toBe(runId);
      const startEventsAfterRecovery = await owner.outboxEvent.findMany({
        where: { workspaceId, aggregateId: runId, eventType: 'DiscoveryRunRequested' },
      });
      expect(startEventsAfterRecovery).toHaveLength(1);
      expect(startEventsAfterRecovery[0]!.eventId).toBe(initialStartEventId);
      expect(
        await owner.outboxEvent.count({
          where: { workspaceId, aggregateId: runId, eventType: 'DiscoveryRunCompleted' },
        }),
      ).toBe(0);

      // Single-variable same-key mutation conflicts (task context held constant; only revision or only actor changes).
      const mutatedRevisionDigest = discoveryV3RequestSha256({
        workspaceId,
        actorId,
        planId: plan.id,
        attemptId: initialAttempt,
        manufacturerNetworkRevision: 'manufacturer-network/v2',
        task,
      });
      await expect(
        admitDiscoveryV3(
          app,
          {
            ...baseCtx,
            discoveryV3Task: {
              ...readOnlyClaim,
              admissionMode: 'dispatch',
              requestSha256: mutatedRevisionDigest,
            },
          },
          plan.id,
          { manufacturerNetworkRevision: 'manufacturer-network/v2' },
          options,
        ),
      ).rejects.toMatchObject({ response: { error: { code: 'DISCOVERY_ATTEMPT_REQUEST_CONFLICT' } } });

      const mutatedActorId = randomUUID();
      const mutatedActorDigest = discoveryV3RequestSha256({
        workspaceId,
        actorId: mutatedActorId,
        planId: plan.id,
        attemptId: initialAttempt,
        task,
      });
      await expect(
        admitDiscoveryV3(
          app,
          {
            ...baseCtx,
            userId: mutatedActorId,
            discoveryV3Task: {
              ...readOnlyClaim,
              admissionMode: 'dispatch',
              requestSha256: mutatedActorDigest,
            },
          },
          plan.id,
          {},
          options,
        ),
      ).rejects.toMatchObject({ response: { error: { code: 'DISCOVERY_ATTEMPT_REQUEST_CONFLICT' } } });

      // New attempt while an earlier v3 run is still active is rejected with DISCOVERY_EXECUTION_IN_PROGRESS.
      await expect(
        admitDiscoveryV3(app, baseCtx, plan.id, { attemptId: randomUUID() }, options),
      ).rejects.toMatchObject({ response: { error: { code: 'DISCOVERY_EXECUTION_IN_PROGRESS' } } });

      // Race cancelQueuedDiscoveryV3 against claimDiscoveryV3Dispatch on the same queued run.
      const requestedEvent = await owner.outboxEvent.findFirstOrThrow({
        where: { workspaceId, aggregateId: runId, eventType: 'DiscoveryRunRequested' },
      });
      const command = parseDiscoveryV3Dispatch(requestedEvent.payload);
      const workflowId = formatTenantWorkflowId(workspaceId, 'discovery', runId);

      const [cancelStatus, claimWon] = await Promise.all([
        cancelQueuedDiscoveryV3(app, workspaceId, runId),
        claimDiscoveryV3Dispatch(app, command, workflowId, true),
      ]);
      const afterRace = await owner.discoveryRun.findUniqueOrThrow({ where: { id: runId } });
      let run1TerminalStatus: 'DONE' | 'CANCELLED';
      if (claimWon) {
        expect(cancelStatus).toBe('RUNNING');
        expect(afterRace.status).toBe('RUNNING');
        const finished = await app.withWorkspace(workspaceId, async (tx) => {
          const locked = await readDiscoveryV3RunForUpdate(tx, workspaceId, runId);
          return finalizeDiscoveryV3(tx, locked!, new Date(), 'DONE');
        });
        expect(finished).toBe(true);
        run1TerminalStatus = 'DONE';
      } else {
        expect(cancelStatus).toBe('CANCELLED');
        expect(afterRace.status).toBe('CANCELLED');
        run1TerminalStatus = 'CANCELLED';
      }

      // Duplicate finalize and post-terminal read-only recovery on the SAME runId keep start & completion events unique.
      const lateRun1Finalize = await app.withWorkspace(workspaceId, async (tx) => {
        const locked = await readDiscoveryV3RunForUpdate(tx, workspaceId, runId);
        return finalizeDiscoveryV3(tx, locked!, new Date(), 'FAILED', 'DISCOVERY_RUN_STALE');
      });
      expect(lateRun1Finalize).toBe(false);
      const run1CompletedBeforeReplay = await owner.outboxEvent.findMany({
        where: { workspaceId, aggregateId: runId, eventType: 'DiscoveryRunCompleted' },
      });
      expect(run1CompletedBeforeReplay).toHaveLength(1);
      const run1CompletedEventId = run1CompletedBeforeReplay[0]!.eventId;

      await expect(
        admitDiscoveryV3(
          app,
          { ...baseCtx, discoveryV3Task: readOnlyClaim },
          plan.id,
          { admissionReadOnly: true },
          { taskQueue: 'batch-discovery', runtime: { readyForNewAdmission: async () => false } },
        ),
      ).resolves.toMatchObject({ runId, status: run1TerminalStatus, replayed: true });

      // Final invariants on the exact SAME runId that went through lost-202 read-only recovery:
      expect(await owner.discoveryRun.count({ where: { workspaceId, planId: plan.id } })).toBe(1);
      expect((await owner.discoveryRun.findUniqueOrThrow({ where: { id: runId } })).status).toBe(run1TerminalStatus);
      const run1StartEventsFinal = await owner.outboxEvent.findMany({
        where: { workspaceId, aggregateId: runId, eventType: 'DiscoveryRunRequested' },
      });
      expect(run1StartEventsFinal).toHaveLength(1);
      expect(new Set(run1StartEventsFinal.map((ev) => ev.eventId))).toEqual(new Set([initialStartEventId]));
      const run1CompletedEventsFinal = await owner.outboxEvent.findMany({
        where: { workspaceId, aggregateId: runId, eventType: 'DiscoveryRunCompleted' },
      });
      expect(run1CompletedEventsFinal).toHaveLength(1);
      expect(run1CompletedEventsFinal[0]!.eventId).toBe(run1CompletedEventId);
      expect(await owner.runEvent.count({ where: { runId, type: 'run_finished' } })).toBe(1);

      // Independent second Run: test 3-way terminal monotonicity under concurrent DONE vs watchdog FAILED vs CANCELLED.
      const plan2 = await owner.discoveryQueryPlan.create({
        data: { workspaceId, icpId: icp.id, status: 'READY', queries: [] },
      });
      const run2Reply = await admitDiscoveryV3(app, baseCtx, plan2.id, {}, options);
      const run2Event = await owner.outboxEvent.findFirstOrThrow({
        where: { workspaceId, aggregateId: run2Reply.runId, eventType: 'DiscoveryRunRequested' },
      });
      const run2StartEventId = run2Event.eventId;
      const run2Cmd = parseDiscoveryV3Dispatch(run2Event.payload);
      expect(
        await claimDiscoveryV3Dispatch(
          app,
          run2Cmd,
          formatTenantWorkflowId(workspaceId, 'discovery', run2Reply.runId),
          true,
        ),
      ).toBe(true);

      // Age the run past 215m so watchdog also considers it stale at the same moment DONE arrives.
      await owner.discoveryRun.update({
        where: { id: run2Reply.runId },
        data: { createdAt: new Date(Date.now() - 220 * 60_000) },
      });
      const run2BeforeFinish = await owner.discoveryRun.findUniqueOrThrow({
        where: { id: run2Reply.runId },
      });
      expect(discoveryV3WatchdogReason(run2BeforeFinish, new Date())).toBe('DISCOVERY_RUN_STALE');

      const finishAttempt = (status: 'DONE' | 'FAILED' | 'CANCELLED', reason?: string) =>
        app.withWorkspace(workspaceId, async (tx) => {
          const locked = await readDiscoveryV3RunForUpdate(tx, workspaceId, run2Reply.runId);
          return finalizeDiscoveryV3(tx, locked!, new Date(), status, reason);
        });
      const raceOutcomes = await Promise.all([
        finishAttempt('DONE'),
        finishAttempt('FAILED', 'DISCOVERY_RUN_STALE'),
        finishAttempt('CANCELLED', 'DISCOVERY_V3_CANCELLED'),
      ]);
      expect(raceOutcomes.filter(Boolean)).toHaveLength(1);
      const winningStatus = (
        await owner.discoveryRun.findUniqueOrThrow({ where: { id: run2Reply.runId } })
      ).status;
      expect(['DONE', 'FAILED', 'CANCELLED']).toContain(winningStatus);

      // Subsequent late finalize attempts and late same-key retries never regress terminal status or duplicate events.
      expect(await finishAttempt('FAILED', 'DISCOVERY_RUN_STALE')).toBe(false);
      expect(await finishAttempt('CANCELLED', 'DISCOVERY_V3_CANCELLED')).toBe(false);
      expect(await finishAttempt('DONE')).toBe(false);
      expect(
        await claimDiscoveryV3Dispatch(
          app,
          run2Cmd,
          formatTenantWorkflowId(workspaceId, 'discovery', run2Reply.runId),
          true,
          2,
        ),
      ).toBe(false);
      await expect(admitDiscoveryV3(app, baseCtx, plan2.id, {}, options)).resolves.toMatchObject({
        runId: run2Reply.runId,
        status: winningStatus,
        replayed: true,
      });
      expect(
        (await owner.discoveryRun.findUniqueOrThrow({ where: { id: run2Reply.runId } })).status,
      ).toBe(winningStatus);
      const run2StartEventsFinal = await owner.outboxEvent.findMany({
        where: { aggregateId: run2Reply.runId, eventType: 'DiscoveryRunRequested' },
      });
      expect(run2StartEventsFinal).toHaveLength(1);
      expect(run2StartEventsFinal[0]!.eventId).toBe(run2StartEventId);
      const run2CompletedEventsFinal = await owner.outboxEvent.findMany({
        where: { aggregateId: run2Reply.runId, eventType: 'DiscoveryRunCompleted' },
      });
      expect(run2CompletedEventsFinal).toHaveLength(1);
      expect(
        await owner.runEvent.count({
          where: { runId: run2Reply.runId, type: 'run_finished' },
        }),
      ).toBe(1);

      // Rerun of a completed plan without explicit attemptId fails with RERUN_REQUIRES_ATTEMPT; new attemptId succeeds.
      await expect(
        admitDiscoveryV3(app, { ...baseCtx, userId: randomUUID() }, plan2.id, {}, options),
      ).rejects.toMatchObject({ response: { error: { code: 'DISCOVERY_ATTEMPT_REQUEST_CONFLICT' } } });
      await owner.discoveryQueryPlan.update({
        where: { id: plan2.id },
        data: { status: 'EXECUTED' },
      });
      const plan3 = await owner.discoveryQueryPlan.create({
        data: { workspaceId, icpId: icp.id, status: 'EXECUTED', queries: [] },
      });
      await expect(admitDiscoveryV3(app, baseCtx, plan3.id, {}, options)).rejects.toMatchObject({
        response: { error: { code: 'RERUN_REQUIRES_ATTEMPT' } },
      });
      const explicitRetry = randomUUID();
      await expect(
        admitDiscoveryV3(app, baseCtx, plan3.id, { attemptId: explicitRetry }, options),
      ).resolves.toMatchObject({
        planId: plan3.id,
        attemptId: explicitRetry,
        status: 'QUEUED',
        replayed: false,
      });
    } finally {
      await Promise.all([owner.$disconnect(), app.onModuleDestroy()]);
    }
  }, 45_000);

  interface SourcePolicySnapshot {
    readonly source_type: string;
    readonly access_mode: string;
    readonly allowed_purpose_text: string | null;
    readonly review_status: string;
    readonly terms_status: string;
    readonly retention_days: number;
    readonly updated_at_text: string;
  }

  async function snapshotSourcePolicy(
    owner: PrismaClient,
    domain: string,
  ): Promise<SourcePolicySnapshot | null> {
    const rows = await owner.$queryRaw<SourcePolicySnapshot[]>`
      SELECT
        source_type,
        access_mode,
        allowed_purpose::text AS allowed_purpose_text,
        review_status,
        terms_status,
        retention_days,
        updated_at::text AS updated_at_text
      FROM public.source_policy
      WHERE domain = ${domain}
    `;
    return rows[0] ?? null;
  }

  async function restoreSourcePolicy(
    owner: PrismaClient,
    domain: string,
    snapshot: SourcePolicySnapshot | null,
  ): Promise<void> {
    if (snapshot) {
      await owner.$executeRaw`
        UPDATE public.source_policy
        SET
          source_type = ${snapshot.source_type},
          access_mode = ${snapshot.access_mode},
          allowed_purpose = CASE
            WHEN ${snapshot.allowed_purpose_text}::text IS NULL THEN NULL::jsonb
            ELSE ${snapshot.allowed_purpose_text}::jsonb
          END,
          review_status = ${snapshot.review_status},
          terms_status = ${snapshot.terms_status},
          retention_days = ${snapshot.retention_days},
          updated_at = ${snapshot.updated_at_text}::timestamp(3)
        WHERE domain = ${domain}
      `;
    } else {
      await owner.$executeRaw`
        DELETE FROM public.source_policy
        WHERE domain = ${domain}
      `;
    }
  }

  async function runA10ProtectionFlow(options?: {
    injectFailureAfterPolicyMutation?: boolean;
  }): Promise<void> {
    const owner = new PrismaClient({ datasourceUrl: adminUrl });
    const app = new PrismaService();
    let previousWikidataPolicy: SourcePolicySnapshot | null = null;
    let wikidataPolicyTouched = false;
    try {
      const { workspaceId, plan } = await createTenantPlanFixture(owner, 'READY');
      const actorId = randomUUID();
      const admissionOptions = {
        taskQueue: 'batch-discovery',
        runtime: { readyForNewAdmission: async () => true },
      };
      const admitted = await admitDiscoveryV3(
        app,
        { workspaceId, userId: actorId, roles: ['saas-admin'] },
        plan.id,
        {},
        admissionOptions,
      );
      const requested = await owner.outboxEvent.findFirstOrThrow({
        where: { workspaceId, aggregateId: admitted.runId, eventType: 'DiscoveryRunRequested' },
      });
      const command = parseDiscoveryV3Dispatch(requested.payload);
      expect(
        await claimDiscoveryV3Dispatch(
          app,
          command,
          formatTenantWorkflowId(workspaceId, 'discovery', command.runId),
          true,
        ),
      ).toBe(true);

      const store = new DiscoveryV3OperationStore(app);

      // 1) Daily cost anomaly breaker backed by real PostgreSQL usage_ledger.
      // Pin breaker clock to the committed ledger timestamp after call 1 so UTC midnight rollovers cannot cause flake.
      let breakerNow = new Date();
      const modelCalls = vi.fn().mockResolvedValue({
        data: { code: 'CPV-100' },
        provider: 'fixture-model',
        model: 'fixture-v1',
        usage: { inputTokens: 100, outputTokens: 20, costUsd: 0.006 },
      });
      const breakerAlerts: unknown[] = [];
      const breaker = new TenantDailyCostBreaker({
        reader: createPrismaTenantDailyCostReader(app),
        thresholdUsd: 0.005,
        cacheTtlMs: 0,
        now: () => breakerNow,
        hardCostBreaker: null,
        onAlert: (ev) => {
          breakerAlerts.push(ev);
        },
      });
      const gateway = new RouterModelGateway(
        { route: () => [{ id: 'fixture-model', generateStructured: modelCalls }] } as unknown as ModelRouter,
        undefined,
        undefined,
        breaker,
      );
      const modelInput = {
        task: 'taxonomy.normalize',
        model: 'fixture-v1',
        prompt: 'daily breaker fixture',
        maxTokens: 64,
        schema: { type: 'object', required: ['code'], properties: { code: { type: 'string' } } },
      };
      const aiCtx = {
        workspaceId,
        runId: command.runId,
        durableResultSchema: 'taxonomy-code/v1' as const,
      };
      const invokeModel = (step: string) =>
        withDiscoveryV3OperationScope(
          { command, step, store, signal: new AbortController().signal },
          () => gateway.generateStructured(modelInput, aiCtx),
        );

      // Positive: first model call succeeds (below threshold before call) and records $0.006 confirmed cost.
      await expect(invokeModel('breaker/1')).resolves.toMatchObject({ data: { code: 'CPV-100' } });
      expect(modelCalls).toHaveBeenCalledTimes(1);
      const firstBreakerLedger = await owner.usageLedger.findFirstOrThrow({
        where: { workspaceId },
      });
      breakerNow = firstBreakerLedger.createdAt;
      // Same step replays without a second physical dispatch even though spend now exceeds threshold.
      await expect(invokeModel('breaker/1')).resolves.toMatchObject({ data: { code: 'CPV-100' } });
      expect(modelCalls).toHaveBeenCalledTimes(1);
      // New step trips daily cost breaker -> 0 new physical dispatches, operation recorded FAILED + CONFIRMED_ZERO.
      await expect(invokeModel('breaker/2')).rejects.toBeInstanceOf(TenantDailyCostAnomalyError);
      expect(modelCalls).toHaveBeenCalledTimes(1);
      expect(breakerAlerts).toHaveLength(1);
      const blockedOp = await owner.discoveryV3Operation.findFirstOrThrow({
        where: { workspaceId, runId: command.runId, step: 'breaker/2/model/1' },
      });
      expect(blockedOp).toMatchObject({
        status: 'FAILED',
        sendAuthorizedAt: null,
        cost: { basis: 'CONFIRMED_ZERO', amountMicros: 0 },
      });

      // 2) Suspended source policy via ToolBroker backed by real PG source_policy: APPROVED first, then SUSPENDED -> 0 new wires.
      // Snapshot existing policy row via raw SQL so SQL NULL vs JSON null and exact updated_at are restored in finally.
      previousWikidataPolicy = await snapshotSourcePolicy(owner, 'query.wikidata.org');
      wikidataPolicyTouched = true;
      await owner.sourcePolicy.upsert({
        where: { domain: 'query.wikidata.org' },
        create: {
          domain: 'query.wikidata.org',
          sourceType: 'gov_registry',
          accessMode: 'api',
          allowedPurpose: ['discovery'],
          reviewStatus: 'APPROVED',
          termsStatus: 'REVIEWED_OK',
          retentionDays: 365,
        },
        update: { reviewStatus: 'APPROVED', allowedPurpose: ['discovery'] },
      });
      if (options?.injectFailureAfterPolicyMutation) {
        throw new Error('FORCED_A10_FAILURE_AFTER_POLICY_MUTATION');
      }
      const wikidataWire = vi.fn(async () => ({
        data: { companies: [{ qid: 'Q910000888', name: 'Synthetic Wikidata Buyer', countryCode: 'DE' }] },
        costCents: 0,
      }));
      const searchFetch = vi.fn<typeof fetch>().mockImplementation(async () =>
        new Response(
          JSON.stringify({
            organic: [{ link: 'https://buyer-a10.example/profile', title: 'Synthetic Buyer' }],
          }),
        ),
      );
      const registry = new ToolRegistry();
      registry.register({
        ...wikidataTool,
        executeDiscoveryV3: async (_input, context) => context.dispatchDiscoveryV3Wire!(wikidataWire),
      });
      registry.register(
        createSerperSearchTool({
          resolveApiKey: () => 'fixture-key',
          serperSearch: (input, deps) => serperSearch(input, { ...deps, fetchImpl: searchFetch }),
        }),
      );
      const broker = new ToolBroker({
        registry,
        limiter: new RateLimiter(),
        legacyBudgetMode: 'enforce',
        sourcePolicyReader: async (domain) => {
          const policy = await owner.sourcePolicy.findUnique({ where: { domain } });
          return policy
            ? { suspended: policy.reviewStatus === 'SUSPENDED', allowedPurpose: policy.allowedPurpose }
            : null;
        },
      });
      const invokeWikidata = (step: string, qid: string) =>
        withDiscoveryV3OperationScope(
          { command, step, store, signal: new AbortController().signal },
          () =>
            broker.invoke('wikidata.sparql', { phase: 'exact', industryQids: [qid] }, {
              workspaceId,
              runId: command.runId,
              purpose: 'discovery',
            }),
        );
      const invokeSearch = (step: string, query: string) =>
        withDiscoveryV3OperationScope(
          { command, step, store, signal: new AbortController().signal },
          () =>
            broker.invoke('serper.search', { query }, {
              workspaceId,
              runId: command.runId,
              purpose: 'discovery',
            }),
        );
      await expect(invokeWikidata('source/ok', 'Q192127')).resolves.toMatchObject({
        data: { companies: [{ qid: 'Q910000888' }] },
      });
      expect(wikidataWire).toHaveBeenCalledTimes(1);
      await expect(invokeSearch('search/ok', 'industrial valves')).resolves.toMatchObject({
        data: { results: [{ url: 'https://buyer-a10.example/profile' }] },
      });
      expect(searchFetch).toHaveBeenCalledTimes(1);
      const ledgerBeforeDeny = await owner.usageLedger.count({ where: { workspaceId } });

      await owner.sourcePolicy.update({
        where: { domain: 'query.wikidata.org' },
        data: { reviewStatus: 'SUSPENDED' },
      });
      await expect(invokeWikidata('source/suspended', 'Q192128')).rejects.toMatchObject({
        name: 'ToolPolicyDenied',
      });
      expect(wikidataWire).toHaveBeenCalledTimes(1);
      expect(await owner.usageLedger.count({ where: { workspaceId } })).toBe(ledgerBeforeDeny);

      // 3) ACK verification: wrong digest / wrong workerAttempt / consumer drift fail; valid ACK runs once.
      const op1 = await owner.discoveryV3Operation.findFirstOrThrow({
        where: { workspaceId, runId: command.runId, step: 'breaker/1/model/1' },
      });
      const op1Input: DiscoveryV3OperationInput = {
        step: op1.step,
        kind: 'MODEL',
        ordinal: op1.ordinal,
        provider: op1.provider,
        action: op1.action,
        method: op1.method,
        requestSha256: op1.requestSha256,
        maxDurationMs: op1.deadline.getTime() - op1.claimedAt.getTime(),
      };
      let ackSideEffects = 0;
      const consumerA = '1'.repeat(64);
      const consumerB = '2'.repeat(64);
      await expect(
        store.acknowledge(command, op1Input, op1.id, '0'.repeat(64), consumerA, async () => {
          ackSideEffects += 1;
        }),
      ).rejects.toMatchObject({ code: 'DISCOVERY_V3_OPERATION_CONFLICT' });
      await expect(
        store.acknowledge(command, op1Input, op1.id, op1.resultSha256!, consumerA, async () => {
          ackSideEffects += 1;
        }, 99),
      ).rejects.toMatchObject({ code: 'DISCOVERY_V3_OPERATION_BINDING_MISMATCH' });
      expect(ackSideEffects).toBe(0);
      expect(
        await store.acknowledge(command, op1Input, op1.id, op1.resultSha256!, consumerA, async () => {
          ackSideEffects += 1;
        }, 1),
      ).toBe(true);
      expect(
        await store.acknowledge(command, op1Input, op1.id, op1.resultSha256!, consumerA, async () => {
          ackSideEffects += 1;
        }, 1),
      ).toBe(false);
      await expect(
        store.acknowledge(command, op1Input, op1.id, op1.resultSha256!, consumerB, async () => {
          ackSideEffects += 1;
        }, 1),
      ).rejects.toMatchObject({ code: 'DISCOVERY_V3_OPERATION_CONFLICT' });
      expect(ackSideEffects).toBe(1);

      // 4) Concurrency cap (MAX_CONCURRENT_WIRES = 8): 9th concurrent wire fails with DISCOVERY_V3_OPERATION_LIMIT and 0 new wires.
      const inFlightClaims: Array<{ input: DiscoveryV3OperationInput; claim: Extract<Awaited<ReturnType<DiscoveryV3OperationStore['claim']>>, { status: 'CLAIMED' }> }> = [];
      for (let i = 1; i <= 8; i += 1) {
        const input: DiscoveryV3OperationInput = {
          step: `concurrency/slot-${i}`,
          kind: 'TOOL',
          ordinal: 1,
          provider: 'fixture-tool',
          action: 'fixture.search',
          method: 'invoke',
          requestSha256: `${i}`.padStart(64, 'a'),
          maxDurationMs: 60_000,
        };
        const claimed = await store.claim(command, input);
        expect(claimed.status).toBe('CLAIMED');
        if (claimed.status !== 'CLAIMED') throw new Error('expected CLAIMED');
        inFlightClaims.push({ input, claim: claimed });
      }
      await expect(invokeSearch('concurrency/slot-9', 'ninth concurrent wire')).rejects.toMatchObject({
        code: 'DISCOVERY_V3_OPERATION_LIMIT',
      });
      expect(searchFetch).toHaveBeenCalledTimes(1);

      // Release all 8 slots cleanly so we can test UNKNOWN hold & deadline reserve independently.
      for (const slot of inFlightClaims) {
        await store.finish(command, slot.input, slot.claim, {
          outcome: 'FAILED',
          cost: {
            basis: 'CONFIRMED_ZERO',
            currency: 'USD',
            amountMicros: 0,
            evidenceSha256: '3'.repeat(64),
          },
        });
      }

      // 5) Deadline reserve (10m finalization reserve): wire that cannot finish before reserve fails with 0 new wires.
      // v3DispatchExpiresAt is immutable by PostgreSQL trigger (DISCOVERY_V3_ADMISSION_IMMUTABLE), so insert the near-expiry run directly.
      const plan2 = await owner.discoveryQueryPlan.create({
        data: { workspaceId, icpId: plan.icpId, status: 'READY', queries: [] },
      });
      const nearNow = new Date();
      const nearExpiry = new Date(nearNow.getTime() + 5 * 60_000);
      const nearAttempt = discoveryV3Attempt(workspaceId, plan2.id);
      const nearSha = discoveryV3RequestSha256({
        workspaceId,
        actorId,
        planId: plan2.id,
        attemptId: nearAttempt,
      });
      const nearRun = await owner.discoveryRun.create({
        data: {
          workspaceId,
          planId: plan2.id,
          icpId: plan.icpId,
          status: 'RUNNING',
          executionContractVersion: 3,
          materializationContractVersion: DISCOVERY_COMPANY_MATERIALIZATION_CONTRACT_VERSION,
          v3AttemptId: nearAttempt,
          v3RequestSha256: nearSha,
          v3TaskQueue: 'batch-discovery',
          v3RequestedBy: actorId,
          v3FirstAdmission: true,
          v3AdmittedAt: new Date(nearNow.getTime() - 175 * 60_000),
          v3DispatchExpiresAt: nearExpiry,
          v3WorkerAcceptedAt: nearNow,
          v3WorkerAttempt: 1,
        },
      });
      const cmd2Near = parseDiscoveryV3Dispatch({
        executionContractVersion: 3,
        workspaceId,
        runId: nearRun.id,
        planId: plan2.id,
        icpId: plan.icpId,
        attemptId: nearAttempt,
        requestSha256: nearSha,
        taskQueue: 'batch-discovery',
        dispatchExpiresAt: nearExpiry.toISOString(),
      });
      await expect(
        withDiscoveryV3OperationScope(
          { command: cmd2Near, step: 'deadline/reserve', store, signal: new AbortController().signal },
          () =>
            broker.invoke('serper.search', { query: 'too late for reserve' }, {
              workspaceId,
              runId: nearRun.id,
              purpose: 'discovery',
            }),
        ),
      ).rejects.toMatchObject({ code: 'DISCOVERY_V3_OPERATION_DEADLINE' });
      expect(searchFetch).toHaveBeenCalledTimes(1);

      // 6) Unknown dispatch blocks all subsequent wires on the same run with 0 new physical dispatches.
      const openOp: DiscoveryV3OperationInput = {
        step: 'unknown/wire-1',
        kind: 'TOOL',
        ordinal: 1,
        provider: 'fixture-tool',
        action: 'fixture.search',
        method: 'invoke',
        requestSha256: '9'.repeat(64),
        maxDurationMs: 10_000,
      };
      const unknownClaim = await store.claim(command, openOp);
      if (unknownClaim.status !== 'CLAIMED') throw new Error('expected CLAIMED');
      await store.finish(command, openOp, unknownClaim, {
        outcome: 'UNKNOWN',
        cost: { basis: 'UNKNOWN' },
      });
      await expect(invokeSearch('unknown/blocked-next', 'after unknown')).rejects.toMatchObject({
        code: 'DISCOVERY_V3_OPERATION_UNRESOLVED',
      });
      expect(searchFetch).toHaveBeenCalledTimes(1);
    } finally {
      if (wikidataPolicyTouched) {
        await restoreSourcePolicy(owner, 'query.wikidata.org', previousWikidataPolicy);
      }
      await Promise.all([owner.$disconnect(), app.onModuleDestroy()]);
    }
  }

  it('A10: enforces concurrency cap, deadline reserve, suspended source, unknown hold, daily cost breaker, and ACK verification with 0 extra wires', async () => {
    await runA10ProtectionFlow();
  }, 45_000);

  it('A10: restores pre-existing source_policy SQL NULL allowed_purpose and exact updated_at on both success and forced failure', async () => {
    const owner = new PrismaClient({ datasourceUrl: adminUrl });
    const outerBaseline = await snapshotSourcePolicy(owner, 'query.wikidata.org');
    const fixedUpdatedAt = '2000-01-01 00:00:00.123';

    interface InspectRow {
      readonly review_status: string;
      readonly terms_status: string;
      readonly retention_days: number;
      readonly allowed_purpose_is_sql_null: boolean;
      readonly allowed_purpose_jsonb_typeof: string | null;
      readonly allowed_purpose_text: string | null;
      readonly updated_at_text: string;
      readonly updated_at_matches_fixed: boolean;
    }

    const inspectWikidataPolicy = async (): Promise<InspectRow> => {
      const rows = await owner.$queryRaw<InspectRow[]>`
        SELECT
          review_status,
          terms_status,
          retention_days,
          (allowed_purpose IS NULL) AS allowed_purpose_is_sql_null,
          jsonb_typeof(allowed_purpose) AS allowed_purpose_jsonb_typeof,
          allowed_purpose::text AS allowed_purpose_text,
          updated_at::text AS updated_at_text,
          (updated_at = ${fixedUpdatedAt}::timestamp(3)) AS updated_at_matches_fixed
        FROM public.source_policy
        WHERE domain = 'query.wikidata.org'
      `;
      expect(rows).toHaveLength(1);
      return rows[0]!;
    };

    try {
      // Seed pre-existing row with SQL NULL allowed_purpose and fixed updated_at.
      await owner.$executeRaw`
        INSERT INTO public.source_policy (
          id, domain, source_type, access_mode, allowed_purpose,
          review_status, terms_status, retention_days, created_at, updated_at
        )
        VALUES (
          ${randomUUID()}::uuid,
          'query.wikidata.org',
          'gov_registry',
          'api',
          NULL::jsonb,
          'SUSPENDED',
          'UNREVIEWED',
          90,
          ${fixedUpdatedAt}::timestamp(3),
          ${fixedUpdatedAt}::timestamp(3)
        )
        ON CONFLICT (domain) DO UPDATE SET
          source_type = EXCLUDED.source_type,
          access_mode = EXCLUDED.access_mode,
          allowed_purpose = NULL::jsonb,
          review_status = EXCLUDED.review_status,
          terms_status = EXCLUDED.terms_status,
          retention_days = EXCLUDED.retention_days,
          updated_at = EXCLUDED.updated_at
      `;

      const seeded = await inspectWikidataPolicy();
      expect(seeded.allowed_purpose_is_sql_null).toBe(true);
      expect(seeded.allowed_purpose_jsonb_typeof).toBeNull();
      expect(seeded.allowed_purpose_jsonb_typeof).not.toBe('null');
      expect(seeded.updated_at_matches_fixed).toBe(true);

      // 1) Success path: full A10 mutates source_policy to APPROVED/['discovery'] and then SUSPENDED,
      // and finally must restore SQL NULL (not JSON 'null') and exact original updated_at.
      await runA10ProtectionFlow();
      const afterSuccess = await inspectWikidataPolicy();
      expect(afterSuccess).toMatchObject({
        review_status: 'SUSPENDED',
        terms_status: 'UNREVIEWED',
        retention_days: 90,
        allowed_purpose_is_sql_null: true,
        allowed_purpose_jsonb_typeof: null,
        allowed_purpose_text: null,
        updated_at_text: seeded.updated_at_text,
        updated_at_matches_fixed: true,
      });
      expect(afterSuccess.allowed_purpose_jsonb_typeof).not.toBe('null');

      // 2) Forced failure path (SQL NULL): throw immediately after policy upsert; finally must still
      // restore SQL NULL and exact original updated_at.
      await expect(
        runA10ProtectionFlow({ injectFailureAfterPolicyMutation: true }),
      ).rejects.toThrow('FORCED_A10_FAILURE_AFTER_POLICY_MUTATION');
      const afterForcedFailureNull = await inspectWikidataPolicy();
      expect(afterForcedFailureNull).toMatchObject({
        review_status: 'SUSPENDED',
        terms_status: 'UNREVIEWED',
        retention_days: 90,
        allowed_purpose_is_sql_null: true,
        allowed_purpose_jsonb_typeof: null,
        allowed_purpose_text: null,
        updated_at_text: seeded.updated_at_text,
        updated_at_matches_fixed: true,
      });
      expect(afterForcedFailureNull.allowed_purpose_jsonb_typeof).not.toBe('null');

      // 3) Forced failure path (non-null JSONB array): verify JSONB array & fixed updated_at also restore intact.
      await owner.$executeRaw`
        UPDATE public.source_policy
        SET
          allowed_purpose = '["enrichment"]'::jsonb,
          review_status = 'SUSPENDED',
          updated_at = ${fixedUpdatedAt}::timestamp(3)
        WHERE domain = 'query.wikidata.org'
      `;
      await expect(
        runA10ProtectionFlow({ injectFailureAfterPolicyMutation: true }),
      ).rejects.toThrow('FORCED_A10_FAILURE_AFTER_POLICY_MUTATION');
      const afterForcedFailureArray = await inspectWikidataPolicy();
      expect(afterForcedFailureArray).toMatchObject({
        review_status: 'SUSPENDED',
        allowed_purpose_is_sql_null: false,
        allowed_purpose_jsonb_typeof: 'array',
        allowed_purpose_text: '["enrichment"]',
        updated_at_text: seeded.updated_at_text,
        updated_at_matches_fixed: true,
      });
    } finally {
      await restoreSourcePolicy(owner, 'query.wikidata.org', outerBaseline);
      await owner.$disconnect();
    }
  }, 60_000);

  it('A11: blocks v3 on active v2 run, keeps trusted v2 readable, routes ordinary & streaming v2, and parks mismatched and unattested forged v3 commands with 0 Temporal starts', async () => {
    const owner = new PrismaClient({ datasourceUrl: adminUrl });
    const relayDb = new PrismaClient({ datasourceUrl: relayUrl });
    const app = new PrismaService();
    const previousStreamingEnv = process.env.DISCOVERY_STREAMING_WORKFLOW;
    try {
      const { workspaceId, company, icp, plan } = await createTenantPlanFixture(owner, 'READY');
      const actorId = randomUUID();
      const ctx: RequestContext = { workspaceId, userId: actorId, roles: ['saas-admin'] };

      // Trusted in-flight v2 run exists on this plan.
      const v2Run = await owner.discoveryRun.create({
        data: {
          workspaceId,
          planId: plan.id,
          icpId: icp.id,
          status: 'RUNNING',
          executionContractVersion: 2,
          materializationContractVersion: DISCOVERY_COMPANY_MATERIALIZATION_CONTRACT_VERSION,
        },
      });
      await owner.runEvent.create({
        data: {
          workspaceId,
          runId: v2Run.id,
          seq: BigInt(1),
          level: 'info',
          type: 'phase_started',
          payload: { phase: 'query' },
        },
      });

      // Trusted v2 in-flight run remains readable through DiscoveryService + app_user RLS.
      const service = new DiscoveryService(
        app,
        {} as DiscoveryProviderRegistry,
        {} as ExecutionBudgetAuthorityService,
        undefined,
        undefined,
        { readyForNewAdmission: async () => true, legacyAdmissionDisabled: false },
      );
      const eventsView = await service.listRunEvents(ctx, v2Run.id);
      expect(eventsView).toMatchObject({
        status: 'RUNNING',
        nextAfter: 1,
        events: [{ seq: 1, type: 'phase_started' }],
      });

      // Active v2 run blocks v3 admission on the same plan (cannot retire while unresolved v2 is active).
      await expect(
        service.executePlanV3(ctx, plan.id, {}),
      ).rejects.toMatchObject({
        response: { error: { code: 'DISCOVERY_LEGACY_EXECUTION_UNRESOLVED' } },
      });
      expect(await owner.discoveryRun.count({ where: { workspaceId, executionContractVersion: 3 } })).toBe(0);

      // Observe every real DB call to public.attest_discovery_v3_outbox without altering its behavior.
      const attestationCalls: Array<{ eventId: string; admitted: boolean }> = [];
      const originalQueryRaw = relayDb.$queryRaw.bind(relayDb);
      vi.spyOn(relayDb, '$queryRaw').mockImplementation((async (
        query: TemplateStringsArray | Prisma.Sql,
        ...values: unknown[]
      ) => {
        const result = await originalQueryRaw(query as TemplateStringsArray, ...values);
        const sqlText = Array.isArray(query) ? query.join('') : '';
        if (sqlText.includes('attest_discovery_v3_outbox')) {
          const rows = result as Array<{ admitted?: boolean }>;
          attestationCalls.push({
            eventId: String(values[0]),
            admitted: Boolean(rows[0]?.admitted),
          });
        }
        return result;
      }) as unknown as PrismaClient['$queryRaw']);

      // Real OutboxRelayService using the least-privilege ci_outbox_relay_worker principal.
      const workflowStarts: Array<{ workflowType: string; workflowId: string; taskQueue: string }> = [];
      const temporalStub = {
        client: {
          workflow: {
            start: vi.fn(async (workflowType: string, opts: { workflowId: string; taskQueue: string }) => {
              workflowStarts.push({ workflowType, workflowId: opts.workflowId, taskQueue: opts.taskQueue });
            }),
          },
        },
      } as unknown as TemporalClient;
      const relay = new OutboxRelayService(temporalStub, relayDb);

      // Positive 1a: valid v2 DiscoveryRunRequested with DISCOVERY_STREAMING_WORKFLOW=off dispatches to discoveryWorkflow.
      process.env.DISCOVERY_STREAMING_WORKFLOW = 'off';
      const validV2Event = await owner.outboxEvent.create({
        data: {
          workspaceId,
          eventType: 'DiscoveryRunRequested',
          schemaVersion: 2,
          aggregateType: 'DiscoveryRun',
          aggregateId: v2Run.id,
          payload: {
            planId: plan.id,
            icpId: icp.id,
            executionBudget: buildValidV2BudgetBinding(workspaceId, 'discovery.run', 'discovery_run'),
          },
        },
      });
      await relay.routeEvent(validV2Event);
      expect(
        (await owner.outboxEvent.findUniqueOrThrow({ where: { id: validV2Event.id } })).publishedAt,
      ).toBeInstanceOf(Date);

      // Positive 1b: valid v2 DiscoveryRunRequested with DISCOVERY_STREAMING_WORKFLOW=on dispatches to discoveryStreamingWorkflow.
      process.env.DISCOVERY_STREAMING_WORKFLOW = 'on';
      const v2StreamingRun = await owner.discoveryRun.create({
        data: {
          workspaceId,
          planId: plan.id,
          icpId: icp.id,
          status: 'RUNNING',
          executionContractVersion: 2,
          materializationContractVersion: DISCOVERY_COMPANY_MATERIALIZATION_CONTRACT_VERSION,
        },
      });
      const validV2StreamingEvent = await owner.outboxEvent.create({
        data: {
          workspaceId,
          eventType: 'DiscoveryRunRequested',
          schemaVersion: 2,
          aggregateType: 'DiscoveryRun',
          aggregateId: v2StreamingRun.id,
          payload: {
            planId: plan.id,
            icpId: icp.id,
            executionBudget: buildValidV2BudgetBinding(workspaceId, 'discovery.run', 'discovery_run'),
          },
        },
      });
      await relay.routeEvent(validV2StreamingEvent);
      expect(
        (await owner.outboxEvent.findUniqueOrThrow({ where: { id: validV2StreamingEvent.id } })).publishedAt,
      ).toBeInstanceOf(Date);

      // Positive 2: valid homomorphic v2 CompanyProfileCreated dispatches to understandingWorkflow.
      const validCompanyEvent = await owner.outboxEvent.create({
        data: {
          workspaceId,
          eventType: 'CompanyProfileCreated',
          schemaVersion: 2,
          aggregateType: 'Company',
          aggregateId: company.id,
          payload: {
            website: 'https://seller-a11.example/',
            executionBudget: buildValidV2BudgetBinding(workspaceId, 'understanding.run', 'company'),
          },
        },
      });
      await relay.routeEvent(validCompanyEvent);
      expect(
        (await owner.outboxEvent.findUniqueOrThrow({ where: { id: validCompanyEvent.id } })).publishedAt,
      ).toBeInstanceOf(Date);

      // Positive 3: legitimately admitted v3 DiscoveryRunRequested passes attest_discovery_v3_outbox (true) and dispatches.
      const v3Plan = await owner.discoveryQueryPlan.create({
        data: { workspaceId, icpId: icp.id, status: 'READY', queries: [] },
      });
      const v3Admitted = await service.executePlanV3(ctx, v3Plan.id, {});
      const validV3Event = await owner.outboxEvent.findFirstOrThrow({
        where: { workspaceId, aggregateId: v3Admitted.runId, eventType: 'DiscoveryRunRequested' },
      });
      await relay.routeEvent(validV3Event);
      expect(
        (await owner.outboxEvent.findUniqueOrThrow({ where: { id: validV3Event.id } })).publishedAt,
      ).toBeInstanceOf(Date);
      expect(attestationCalls).toEqual([{ eventId: validV3Event.eventId, admitted: true }]);
      expect(workflowStarts).toHaveLength(4);
      expect(workflowStarts.map((item) => item.workflowType)).toEqual([
        'discoveryWorkflow',
        'discoveryStreamingWorkflow',
        'understandingWorkflow',
        'discoveryExecutionV3Workflow',
      ]);

      // Unattributable commands: parked with 0 new Temporal starts.
      const unattributedPreSql = await Promise.all([
        // Missing executionBudget on v2 DiscoveryRunRequested
        owner.outboxEvent.create({
          data: {
            workspaceId,
            eventType: 'DiscoveryRunRequested',
            schemaVersion: 2,
            aggregateType: 'DiscoveryRun',
            aggregateId: randomUUID(),
            payload: { planId: plan.id, icpId: icp.id },
          },
        }),
        // Wrong legacy schemaVersion=1 on DiscoveryRunRequested
        owner.outboxEvent.create({
          data: {
            workspaceId,
            eventType: 'DiscoveryRunRequested',
            schemaVersion: 1,
            aggregateType: 'DiscoveryRun',
            aggregateId: randomUUID(),
            payload: {
              planId: plan.id,
              icpId: icp.id,
              executionBudget: buildValidV2BudgetBinding(workspaceId, 'discovery.run', 'discovery_run'),
            },
          },
        }),
        // Missing executionBudget on homomorphic CompanyProfileCreated
        owner.outboxEvent.create({
          data: {
            workspaceId,
            eventType: 'CompanyProfileCreated',
            schemaVersion: 2,
            aggregateType: 'Company',
            aggregateId: randomUUID(),
            payload: { website: 'https://unattributed.example/' },
          },
        }),
        // Forged v3 DiscoveryRunRequested with mismatched envelope.aggregateId vs payload.runId (rejected before SQL)
        owner.outboxEvent.create({
          data: {
            workspaceId,
            eventType: 'DiscoveryRunRequested',
            schemaVersion: 3,
            aggregateType: 'DiscoveryRun',
            aggregateId: randomUUID(),
            payload: {
              executionContractVersion: 3,
              workspaceId,
              runId: randomUUID(),
              planId: v3Plan.id,
              icpId: icp.id,
              attemptId: randomUUID(),
              requestSha256: 'c'.repeat(64),
              taskQueue: 'batch-discovery',
              dispatchExpiresAt: new Date(Date.now() + 60_000).toISOString(),
            },
          },
        }),
      ]);

      for (const unattributed of unattributedPreSql) {
        await relay.routeEvent(unattributed);
        const reloaded = await owner.outboxEvent.findUniqueOrThrow({ where: { id: unattributed.id } });
        expect(reloaded.parkedAt).toBeInstanceOf(Date);
        expect(reloaded.publishedAt).toBeNull();
      }
      // Mismatched envelope was rejected before hitting public.attest_discovery_v3_outbox.
      expect(attestationCalls).toHaveLength(1);
      expect(workflowStarts).toHaveLength(4);

      // Forged v3 DiscoveryRunRequested with self-consistent envelope.aggregateId === payload.runId
      // but NO admitted discovery_run row: must reach PostgreSQL attest_discovery_v3_outbox, return false, and park.
      const forgedConsistentRunId = randomUUID();
      const forgedUnattestedV3 = await owner.outboxEvent.create({
        data: {
          workspaceId,
          eventType: 'DiscoveryRunRequested',
          schemaVersion: 3,
          aggregateType: 'DiscoveryRun',
          aggregateId: forgedConsistentRunId,
          payload: {
            executionContractVersion: 3,
            workspaceId,
            runId: forgedConsistentRunId,
            planId: v3Plan.id,
            icpId: icp.id,
            attemptId: randomUUID(),
            requestSha256: 'd'.repeat(64),
            taskQueue: 'batch-discovery',
            dispatchExpiresAt: new Date(Date.now() + 60_000).toISOString(),
          },
        },
      });
      await relay.routeEvent(forgedUnattestedV3);
      const reloadedForgedV3 = await owner.outboxEvent.findUniqueOrThrow({
        where: { id: forgedUnattestedV3.id },
      });
      expect(attestationCalls).toEqual([
        { eventId: validV3Event.eventId, admitted: true },
        { eventId: forgedUnattestedV3.eventId, admitted: false },
      ]);
      expect(reloadedForgedV3.parkedAt).toBeInstanceOf(Date);
      expect(reloadedForgedV3.publishedAt).toBeNull();
      expect(await owner.discoveryRun.count({ where: { id: forgedConsistentRunId } })).toBe(0);
      expect(workflowStarts).toHaveLength(4);
    } finally {
      if (previousStreamingEnv === undefined) {
        delete process.env.DISCOVERY_STREAMING_WORKFLOW;
      } else {
        process.env.DISCOVERY_STREAMING_WORKFLOW = previousStreamingEnv;
      }
      await Promise.all([owner.$disconnect(), relayDb.$disconnect(), app.onModuleDestroy()]);
    }
  }, 45_000);

  it('A12: records one billing fact per wire across all cost states, isolates completion AI snapshot to the target runId, and reconciles late/non-model costs without appending events', async () => {
    const owner = new PrismaClient({ datasourceUrl: adminUrl });
    const app = new PrismaService();
    try {
      const { workspaceId, icp, plan } = await createTenantPlanFixture(owner, 'READY');
      const siblingPlan = await owner.discoveryQueryPlan.create({
        data: { workspaceId, icpId: icp.id, status: 'READY', queries: [] },
      });
      const actorId = randomUUID();
      const admitOpts = { taskQueue: 'batch-discovery', runtime: { readyForNewAdmission: async () => true } };
      const admitted = await admitDiscoveryV3(
        app,
        { workspaceId, userId: actorId, roles: ['saas-admin'] },
        plan.id,
        {},
        admitOpts,
      );
      const requested = await owner.outboxEvent.findFirstOrThrow({
        where: { workspaceId, aggregateId: admitted.runId, eventType: 'DiscoveryRunRequested' },
      });
      const command = parseDiscoveryV3Dispatch(requested.payload);
      expect(
        await claimDiscoveryV3Dispatch(
          app,
          command,
          formatTenantWorkflowId(workspaceId, 'discovery', command.runId),
          true,
        ),
      ).toBe(true);

      // Control fixture: a second real v3 Run in the SAME workspace with $0.10 confirmed AI cost.
      // Primary run's DiscoveryRunCompleted snapshot must exclude this sibling run's cost (0.0075, not 0.1075).
      const siblingAdmitted = await admitDiscoveryV3(
        app,
        { workspaceId, userId: actorId, roles: ['saas-admin'] },
        siblingPlan.id,
        {},
        admitOpts,
      );
      const siblingRequested = await owner.outboxEvent.findFirstOrThrow({
        where: { workspaceId, aggregateId: siblingAdmitted.runId, eventType: 'DiscoveryRunRequested' },
      });
      const siblingCommand = parseDiscoveryV3Dispatch(siblingRequested.payload);
      expect(
        await claimDiscoveryV3Dispatch(
          app,
          siblingCommand,
          formatTenantWorkflowId(workspaceId, 'discovery', siblingCommand.runId),
          true,
        ),
      ).toBe(true);

      const store = new DiscoveryV3OperationStore(app);
      const makeOp = (step: string, kind: 'MODEL' | 'TOOL', shaChar: string): DiscoveryV3OperationInput => ({
        step,
        kind,
        ordinal: 1,
        provider: kind === 'MODEL' ? 'fixture-model' : 'fixture-tool',
        action: kind === 'MODEL' ? 'discovery.qualify_fit' : 'serper.search',
        method: kind === 'MODEL' ? 'generateStructured' : 'invoke',
        requestSha256: shaChar.repeat(64),
        maxDurationMs: 10_000,
      });

      const claimAndAuthorize = async (
        targetCommand: typeof command,
        input: DiscoveryV3OperationInput,
      ) => {
        const claim = await store.claim(targetCommand, input);
        if (claim.status !== 'CLAIMED') throw new Error(`expected CLAIMED for ${input.step}`);
        await store.authorizeSend(targetCommand, input, claim, 1);
        return claim;
      };

      const siblingOp = makeOp('cost/sibling-run-ai', 'MODEL', 'f');
      const siblingClaim = await claimAndAuthorize(siblingCommand, siblingOp);
      await store.finish(siblingCommand, siblingOp, siblingClaim, {
        outcome: 'SUCCEEDED',
        model: 'fixture-model',
        usage: { inputTokens: 200, outputTokens: 50 },
        result: projectModelResultForReplay('taxonomy-code/v1', {
          data: { code: 'CPV-SIBLING' },
          provider: 'fixture-model',
          model: 'fixture-model',
        }),
        cost: { basis: 'PROVIDER_REPORTED', currency: 'USD', amountMicros: 100_000, evidenceSha256: 'f'.repeat(64) },
      });
      const siblingLedgerBefore = await owner.usageLedger.findUniqueOrThrow({
        where: { id: siblingClaim.operationId },
      });
      expect(siblingLedgerBefore).toMatchObject({
        workspaceId,
        refType: 'ai_trace',
        costUsd: 0.1,
        meta: { runId: siblingCommand.runId, costSource: 'provider' },
      });

      // 1) Model succeeded (provider_reported = $0.004)
      const opModelOk = makeOp('cost/model-ok', 'MODEL', '1');
      const c1 = await claimAndAuthorize(command, opModelOk);
      await store.finish(command, opModelOk, c1, {
        outcome: 'SUCCEEDED',
        model: 'fixture-model',
        usage: { inputTokens: 80, outputTokens: 20 },
        result: projectModelResultForReplay('taxonomy-code/v1', {
          data: { code: 'CPV-1' },
          provider: 'fixture-model',
          model: 'fixture-model',
        }),
        cost: { basis: 'PROVIDER_REPORTED', currency: 'USD', amountMicros: 4_000, evidenceSha256: 'a'.repeat(64) },
      });

      // 2) Model billed failure (provider_reported = $0.002)
      const opModelBilledFail = makeOp('cost/model-billed-fail', 'MODEL', '2');
      const c2 = await claimAndAuthorize(command, opModelBilledFail);
      await store.finish(command, opModelBilledFail, c2, {
        outcome: 'FAILED',
        model: 'fixture-model',
        usage: { inputTokens: 40, outputTokens: 10 },
        cost: { basis: 'PROVIDER_REPORTED', currency: 'USD', amountMicros: 2_000, evidenceSha256: 'b'.repeat(64) },
      });

      // 3) Model token estimate (estimated = $0.0015)
      const opModelEstimate = makeOp('cost/model-estimate', 'MODEL', '3');
      const c3 = await claimAndAuthorize(command, opModelEstimate);
      await store.finish(command, opModelEstimate, c3, {
        outcome: 'SUCCEEDED',
        model: 'fixture-model',
        usage: { inputTokens: 20, outputTokens: 10 },
        cost: { basis: 'ESTIMATED', currency: 'USD', source: 'token', amountMicros: 1_500 },
      });

      // 4) Non-model confirmed zero (provider_call = $0)
      const opToolZero = makeOp('cost/tool-zero', 'TOOL', '4');
      const c4 = await claimAndAuthorize(command, opToolZero);
      await store.finish(command, opToolZero, c4, {
        outcome: 'SUCCEEDED',
        cost: { basis: 'CONFIRMED_ZERO', currency: 'USD', amountMicros: 0, evidenceSha256: 'c'.repeat(64) },
      });

      // 5) Non-model tariff estimate (provider_call = $0.01, must NOT enter DiscoveryRunCompleted AI snapshot)
      const opToolPaid = makeOp('cost/tool-paid', 'TOOL', '5');
      const c5 = await claimAndAuthorize(command, opToolPaid);
      await store.finish(command, opToolPaid, c5, {
        outcome: 'SUCCEEDED',
        cost: { basis: 'ESTIMATED', currency: 'USD', source: 'tariff', amountMicros: 10_000 },
      });

      // 6) Model unknown cost (costUsd = null)
      const opModelUnknown = makeOp('cost/model-unknown', 'MODEL', '6');
      const c6 = await claimAndAuthorize(command, opModelUnknown);
      await store.finish(command, opModelUnknown, c6, {
        outcome: 'UNKNOWN',
        cost: { basis: 'UNKNOWN' },
      });

      // Prove transactional atomicity: if outboxEvent.create throws, run status/plan/run_event all roll back.
      await expect(
        app.withWorkspace(workspaceId, async (tx) => {
          const locked = await readDiscoveryV3RunForUpdate(tx, workspaceId, command.runId);
          const failingTx = new Proxy(tx, {
            get(target, prop, receiver) {
              if (prop === 'outboxEvent') {
                return {
                  create: async () => {
                    throw new Error('forced outbox rollback');
                  },
                };
              }
              return Reflect.get(target, prop, receiver);
            },
          }) as Prisma.TransactionClient;
          return finalizeDiscoveryV3(failingTx, locked!, new Date(), 'DONE');
        }),
      ).rejects.toThrow('forced outbox rollback');
      expect((await owner.discoveryRun.findUniqueOrThrow({ where: { id: command.runId } })).status).toBe('RUNNING');
      expect((await owner.discoveryQueryPlan.findUniqueOrThrow({ where: { id: plan.id } })).status).toBe('READY');
      expect(await owner.runEvent.count({ where: { runId: command.runId, type: 'run_finished' } })).toBe(0);
      expect(await owner.outboxEvent.count({ where: { aggregateId: command.runId, eventType: 'DiscoveryRunCompleted' } })).toBe(0);

      // Commit terminal state in one transaction.
      await app.withWorkspace(workspaceId, async (tx) => {
        const locked = await readDiscoveryV3RunForUpdate(tx, workspaceId, command.runId);
        expect(await finalizeDiscoveryV3(tx, locked!, new Date(), 'PARTIAL')).toBe(true);
      });

      const completionEvents = await owner.outboxEvent.findMany({
        where: { aggregateId: command.runId, eventType: 'DiscoveryRunCompleted' },
      });
      expect(completionEvents).toHaveLength(1);
      const completionPayload = completionEvents[0]!.payload as Record<string, unknown>;
      // AI snapshot = 0.004 + 0.002 + 0.0015 = 0.0075
      // (excludes sibling run's $0.10 ai_trace, $0.01 provider_call, and null UNKNOWN).
      expect(completionPayload).toMatchObject({
        executionContractVersion: 3,
        executionOrigin: 'DIRECT',
        status: 'PARTIAL',
        costBasis: 'usage_ledger-runid/v1',
      });
      expect(Number(completionPayload.cost)).toBeCloseTo(0.0075, 6);

      // Verify exact 1 ledger row per physical operation (6 for primary run + 1 for sibling run = 7 total).
      const beforeLedgers = await owner.usageLedger.findMany({
        where: { workspaceId },
        orderBy: { id: 'asc' },
      });
      expect(beforeLedgers).toHaveLength(7);
      const primaryRunLedgers = beforeLedgers.filter(
        (row) => (row.meta as Record<string, unknown> | null)?.runId === command.runId,
      );
      expect(primaryRunLedgers).toHaveLength(6);
      const byId = new Map(beforeLedgers.map((row) => [row.id, row]));
      expect(byId.get(c1.operationId)).toMatchObject({ refType: 'ai_trace', costUsd: 0.004, meta: { runId: command.runId, costSource: 'provider', outcome: 'SUCCEEDED' } });
      expect(byId.get(c2.operationId)).toMatchObject({ refType: 'ai_trace', costUsd: 0.002, meta: { runId: command.runId, costSource: 'provider', outcome: 'FAILED' } });
      expect(byId.get(c3.operationId)).toMatchObject({ refType: 'ai_trace', costUsd: 0.0015, meta: { runId: command.runId, costSource: 'token_estimate' } });
      expect(byId.get(c4.operationId)).toMatchObject({ refType: 'discovery_v3_operation', costUsd: 0, meta: { runId: command.runId, costSource: 'confirmed_zero' } });
      expect(byId.get(c5.operationId)).toMatchObject({ refType: 'discovery_v3_operation', costUsd: 0.01, meta: { runId: command.runId, costSource: 'tariff_estimate' } });
      expect(byId.get(c6.operationId)).toMatchObject({ refType: 'ai_trace', costUsd: null, meta: { runId: command.runId, costSource: 'unknown' } });
      expect(byId.get(siblingClaim.operationId)).toMatchObject({ refType: 'ai_trace', costUsd: 0.1, meta: { runId: siblingCommand.runId, costSource: 'provider' } });

      // Late evidence for both model (UNKNOWN -> $0.003) and non-model tool (ESTIMATED -> $0.012) updates original rows only.
      const lateModelEvidence = {
        basis: 'PROVIDER_REPORTED' as const,
        currency: 'USD',
        amountMicros: 3_000,
        evidenceSha256: 'd'.repeat(64),
      };
      const lateToolEvidence = {
        basis: 'PROVIDER_REPORTED' as const,
        currency: 'USD',
        amountMicros: 12_000,
        evidenceSha256: 'e'.repeat(64),
      };
      await store.recordCostEvidence(command, opModelUnknown, c6.operationId, lateModelEvidence, { inputTokens: 55, outputTokens: 15 });
      await store.recordCostEvidence(command, opModelUnknown, c6.operationId, lateModelEvidence, { inputTokens: 55, outputTokens: 15 });
      await store.recordCostEvidence(command, opToolPaid, c5.operationId, lateToolEvidence);
      await store.recordCostEvidence(command, opToolPaid, c5.operationId, lateToolEvidence);

      expect(await owner.usageLedger.count({ where: { workspaceId } })).toBe(7);
      const updatedModelRow = await owner.usageLedger.findUniqueOrThrow({ where: { id: c6.operationId } });
      expect(updatedModelRow).toMatchObject({
        createdAt: byId.get(c6.operationId)!.createdAt,
        costUsd: 0.003,
        quantity: 70,
        meta: { runId: command.runId, costSource: 'provider', operationId: c6.operationId },
      });
      const updatedToolRow = await owner.usageLedger.findUniqueOrThrow({ where: { id: c5.operationId } });
      expect(updatedToolRow).toMatchObject({
        createdAt: byId.get(c5.operationId)!.createdAt,
        costUsd: 0.012,
        meta: { runId: command.runId, costSource: 'provider', operationId: c5.operationId },
      });
      const siblingLedgerAfter = await owner.usageLedger.findUniqueOrThrow({
        where: { id: siblingClaim.operationId },
      });
      expect(siblingLedgerAfter).toMatchObject({
        createdAt: siblingLedgerBefore.createdAt,
        costUsd: 0.1,
        meta: { runId: siblingCommand.runId, costSource: 'provider' },
      });
      expect(await owner.discoveryV3CostRevision.count({ where: { operationId: c6.operationId } })).toBe(2);
      expect(await owner.discoveryV3CostRevision.count({ where: { operationId: c5.operationId } })).toBe(2);
      expect(await owner.discoveryV3CostRevision.count({ where: { operationId: siblingClaim.operationId } })).toBe(1);

      // Existing DiscoveryRunCompleted outbox event is untouched and never re-emitted.
      const afterCompletionEvents = await owner.outboxEvent.findMany({
        where: { aggregateId: command.runId, eventType: 'DiscoveryRunCompleted' },
      });
      expect(afterCompletionEvents).toHaveLength(1);
      expect(afterCompletionEvents[0]!.eventId).toBe(completionEvents[0]!.eventId);
      expect(afterCompletionEvents[0]!.payload).toEqual(completionPayload);
    } finally {
      await Promise.all([owner.$disconnect(), app.onModuleDestroy()]);
    }
  }, 45_000);

  it('A13: closes new v2 admission while keeping legacy reads, fences v3 plans against v2 re-entry, and validates v2/v3 completion dual-read contract', async () => {
    const owner = new PrismaClient({ datasourceUrl: adminUrl });
    const app = new PrismaService();
    try {
      const { workspaceId, icp, plan } = await createTenantPlanFixture(owner, 'READY');
      const v3FencedPlan = await owner.discoveryQueryPlan.create({
        data: { workspaceId, icpId: icp.id, status: 'READY', queries: [] },
      });
      const actorId = randomUUID();
      const ctx: RequestContext = { workspaceId, userId: actorId, roles: ['saas-admin'] };

      // Existing completed v2 run + progress event on plan.
      const legacyRun = await owner.discoveryRun.create({
        data: {
          workspaceId,
          planId: plan.id,
          icpId: icp.id,
          status: 'DONE',
          executionContractVersion: 2,
          materializationContractVersion: DISCOVERY_COMPANY_MATERIALIZATION_CONTRACT_VERSION,
        },
      });
      await owner.runEvent.create({
        data: {
          workspaceId,
          runId: legacyRun.id,
          seq: BigInt(1),
          level: 'info',
          type: 'run_finished',
          payload: { status: 'DONE' },
        },
      });

      const legacyAuthority = {
        verifyWorkspaceGrant: vi.fn(async () => ({ verified: true })),
        consumeVerifiedWorkspaceGrantInTransaction: vi.fn(async () => {
          throw new Error('must not consume grant when legacy admission is closed or fenced');
        }),
      } as unknown as ExecutionBudgetAuthorityService;

      // 1) When legacyAdmissionDisabled=true, executePlan rejects v2 immediately without touching grant/DB,
      // while existing legacy runs remain readable and v3 execution still admits cleanly.
      const cutoverService = new DiscoveryService(
        app,
        {} as DiscoveryProviderRegistry,
        legacyAuthority,
        undefined,
        undefined,
        { readyForNewAdmission: async () => true, legacyAdmissionDisabled: true },
      );
      await expect(cutoverService.executePlan(ctx, plan.id, 'legacy-grant')).rejects.toMatchObject({
        response: { error: { code: 'DISCOVERY_LEGACY_ADMISSION_CLOSED' } },
      });
      expect(legacyAuthority.verifyWorkspaceGrant).not.toHaveBeenCalled();
      expect(await cutoverService.listRunEvents(ctx, legacyRun.id)).toMatchObject({
        status: 'DONE',
        events: [{ seq: 1, type: 'run_finished' }],
      });
      const v3Reply = await cutoverService.executePlanV3(ctx, v3FencedPlan.id, {});
      expect(v3Reply).toMatchObject({
        planId: v3FencedPlan.id,
        executionContractVersion: 3,
        status: 'QUEUED',
      });

      // 2) Even if legacyAdmissionDisabled=false (rollback/dual-mode), a plan that already has a v3 run
      // is fenced in PostgreSQL by lockLegacyDiscoveryPlan before consuming any legacy Grant.
      const dualModeService = new DiscoveryService(
        app,
        {} as DiscoveryProviderRegistry,
        legacyAuthority,
        undefined,
        undefined,
        { readyForNewAdmission: async () => true, legacyAdmissionDisabled: false },
      );
      await expect(
        dualModeService.executePlan(ctx, v3FencedPlan.id, 'legacy-grant', undefined, randomUUID()),
      ).rejects.toMatchObject({
        response: { error: { code: 'DISCOVERY_LEGACY_ADMISSION_CLOSED' } },
      });
      expect(legacyAuthority.consumeVerifiedWorkspaceGrantInTransaction).not.toHaveBeenCalled();
      expect(
        await owner.discoveryRun.count({
          where: { workspaceId, planId: v3FencedPlan.id, executionContractVersion: 2 },
        }),
      ).toBe(0);

      // 3) Dual-read completion contract: accepts legacy v2, v3 DIRECT, and v3 SAAS_TASK; rejects malformed/cross-tenant v3.
      const envelope = {
        schemaVersion: 1,
        workspaceId,
        aggregateType: 'DiscoveryRun',
        aggregateId: v3Reply.runId,
      };
      const legacyCompletion = {
        planId: plan.id,
        status: 'DONE',
        stats: { rawCount: 1 },
        cost: 0.01,
        costBasis: 'usage_ledger-runid/v1',
      };
      expect(hasVersionedDiscoveryCompletion(legacyCompletion)).toBe(false);

      const v3DirectCompletion = {
        executionContractVersion: 3,
        executionOrigin: 'DIRECT',
        planId: v3FencedPlan.id,
        icpId: icp.id,
        status: 'DONE',
        stats: {},
        cost: 0,
        costBasis: 'usage_ledger-runid/v1',
      };
      expect(hasVersionedDiscoveryCompletion(v3DirectCompletion)).toBe(true);
      expect(matchesDiscoveryCompletionV3(v3DirectCompletion, envelope)).toBe(true);

      const taskRef = {
        workspaceId,
        planId: v3FencedPlan.id,
        taskId: randomUUID(),
        taskRunId: randomUUID(),
        attemptId: v3Reply.attemptId,
        requestSha256: v3Reply.requestSha256,
      };
      const v3SaasCompletion = {
        ...v3DirectCompletion,
        executionOrigin: 'SAAS_TASK',
        taskRef,
      };
      expect(matchesDiscoveryCompletionV3(v3SaasCompletion, envelope)).toBe(true);

      // Negative completion checks: DIRECT carrying taskRef, cross-tenant taskRef, legacy cost_usd leak, wrong runId.
      expect(matchesDiscoveryCompletionV3({ ...v3DirectCompletion, taskRef }, envelope)).toBe(false);
      expect(
        matchesDiscoveryCompletionV3(
          { ...v3SaasCompletion, taskRef: { ...taskRef, workspaceId: randomUUID() } },
          envelope,
        ),
      ).toBe(false);
      expect(
        matchesDiscoveryCompletionV3({ ...v3DirectCompletion, cost_usd: 0.01 }, envelope),
      ).toBe(false);
      expect(
        matchesDiscoveryCompletionV3({ ...v3DirectCompletion, runId: randomUUID() }, envelope),
      ).toBe(false);
    } finally {
      await Promise.all([owner.$disconnect(), app.onModuleDestroy()]);
    }
  }, 45_000);
});
