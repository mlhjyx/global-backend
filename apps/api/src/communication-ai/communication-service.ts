import {
  Injectable,
  Optional,
  HttpException,
  Logger,
  type OnModuleInit,
  type OnModuleDestroy,
} from '@nestjs/common';
import {
  parseCommunicationRequest,
  parseCommunicationResult,
  type CommunicationRequest,
} from '@global/contracts';
import { PrismaService } from '../prisma/prisma.service';
import { CommunicationReceipts } from './communication-receipts';
import { CommunicationStub } from './communication-stub';
import {
  fail,
  fingerprint,
  HOUR,
  type Identity,
  OPS_ENGINE_WORKSPACE,
  openResult,
  receiptKey,
  seal,
  TIMEOUT,
  workspaces,
} from './communication-policy';

const ISO_DATETIME = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/u;

function checkCommitmentAccess({ workspaceId }: Identity, req: CommunicationRequest) {
  if (req?.task === 'communication.whatsapp_commitment' &&
      !(process.env.COMMUNICATION_COMMITMENT_WORKSPACES ?? '').split(',').some(id => id.trim() === workspaceId)) {
    fail(404, 'NOT_FOUND');
  }
}

function validateEngineResult(req: CommunicationRequest, raw: unknown): Record<string, unknown> {
  const result = parseCommunicationResult(req, raw);
  if (
    (req.task === 'communication.mail_reply' || req.task === 'communication.whatsapp_suggest') &&
    req.input.targetLanguage !== undefined &&
    result.kind === 'needs_language'
  ) {
    throw new Error('OUTPUT_INVALID');
  }
  return result;
}

type Reply = { requestId: string; taskVersion: '1' } & (
  { result: Record<string, unknown> } | { status: 'running' }
);

@Injectable()
export class CommunicationService implements OnModuleInit, OnModuleDestroy {
  private readonly receipts: CommunicationReceipts;
  private timer?: NodeJS.Timeout;
  private cleaning = false;
  // A revoked workspace remains eligible for expiry cleanup only, still under tenant RLS.
  private readonly cleanupScopes = new Set<string>();

  constructor(
    db: PrismaService,
    @Optional()
    private readonly stub: CommunicationStub = new CommunicationStub(),
  ) {
    this.receipts = new CommunicationReceipts(db);
  }

  onModuleInit() {
    if (process.env.NODE_ENV !== 'test' || process.env.COMMUNICATION_MODE !== 'stub') return;
    void this.cleanup();
    this.timer = setInterval(() => void this.cleanup(), 60000);
    this.timer.unref();
  }
  onModuleDestroy() {
    clearInterval(this.timer);
  }
  async cleanup() {
    if (this.cleaning || process.env.NODE_ENV !== 'test' || process.env.COMMUNICATION_MODE !== 'stub') return;
    this.cleaning = true;
    try {
      for (const workspaceId of workspaces()) this.cleanupScopes.add(workspaceId);
      for (const id of (process.env.COMMUNICATION_CLEANUP_WORKSPACES ?? '').split(',')) {
        const trimmed = id.trim();
        if (/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/u.test(trimmed) && trimmed !== OPS_ENGINE_WORKSPACE) {
          this.cleanupScopes.add(trimmed);
        }
      }
      for (const workspaceId of this.cleanupScopes) {
        try {
          await this.receipts.cleanup(workspaceId);
        } catch {
          Logger.error('Communication receipt cleanup failed');
        }
      }
    } finally {
      this.cleaning = false;
    }
  }

  async run(identity: Identity, req: CommunicationRequest): Promise<Reply> {
    checkCommitmentAccess(identity, req);
    const key = receiptKey(identity);
    this.cleanupScopes.add(identity.workspaceId);
    const now = Date.now();
    if (
      typeof req?.startedAt === 'string' &&
      ISO_DATETIME.test(req.startedAt) &&
      now - Date.parse(req.startedAt) >= 24 * HOUR
    ) {
      fail(409, 'RESULT_EXPIRED');
    }
    let parsed: CommunicationRequest;
    try {
      parsed = parseCommunicationRequest(req, now);
    } catch {
      return fail(422, 'INPUT_INVALID');
    }
    try {
      return await this.execute(identity, parsed, key);
    } catch (error) {
      if (error instanceof HttpException) throw error;
      return fail(503, 'TASK_UNAVAILABLE');
    }
  }

  private async execute(
    identity: Identity,
    req: CommunicationRequest,
    key: Buffer,
  ): Promise<Reply> {
    const { workspaceId, userId } = identity;
    const { requestId, taskVersion } = req;
    const hmac = fingerprint(key, { workspaceId, userId, req });
    const previous = await this.receipts.reserve(identity, req, hmac);
    try {
      checkCommitmentAccess(identity, req);
      receiptKey(identity);
    } catch (error) {
      if (!previous) {
        try {
          await this.receipts.finish(workspaceId, requestId, hmac, 'OUTCOME_UNKNOWN');
        } catch {
          // Best-effort cleanup of newly reserved slot after mid-flight revocation.
        }
      }
      throw error;
    }
    if (previous) {
      if (previous.status === 'running' && Date.now() - previous.createdAt.getTime() < TIMEOUT)
        return { requestId, taskVersion, status: 'running' };
      if (previous.status === 'OUTPUT_INVALID') fail(422, 'OUTPUT_INVALID');
      if (previous.status !== 'completed') fail(409, 'OUTCOME_UNKNOWN');
      if (
        !previous.ciphertext ||
        !previous.resultExpiresAt ||
        previous.resultExpiresAt.getTime() <= Date.now()
      )
        fail(409, 'RESULT_EXPIRED');
      try {
        return {
          requestId,
          taskVersion,
          result: validateEngineResult(req, openResult(key, hmac, previous.ciphertext)),
        };
      } catch {
        return fail(409, 'OUTCOME_UNKNOWN');
      }
    }

    let timer: NodeJS.Timeout | undefined;
    let raw: unknown;
    try {
      raw = await Promise.race([
        this.stub.invoke(req),
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => reject(new Error('timeout')), TIMEOUT);
          timer.unref?.();
        }),
      ]);
    } catch {
      try {
        await this.receipts.finish(workspaceId, requestId, hmac, 'OUTCOME_UNKNOWN');
      } catch {
        // Already marked unknown or timed out during cleanup; never re-dispatch.
      }
      return fail(503, 'UPSTREAM_TIMEOUT');
    } finally {
      clearTimeout(timer);
    }

    try {
      checkCommitmentAccess(identity, req);
      receiptKey(identity);
    } catch (error) {
      try {
        await this.receipts.finish(workspaceId, requestId, hmac, 'OUTCOME_UNKNOWN');
      } catch {
        // Best-effort release of reserved slot without persisting ciphertext after mid-flight revocation.
      }
      throw error;
    }

    let result: Record<string, unknown>;
    try {
      result = validateEngineResult(req, raw);
    } catch {
      await this.receipts.finish(workspaceId, requestId, hmac, 'OUTPUT_INVALID');
      return fail(422, 'OUTPUT_INVALID');
    }
    try {
      await this.receipts.finish(
        workspaceId,
        requestId,
        hmac,
        'completed',
        seal(key, hmac, result),
      );
    } catch {
      return fail(409, 'OUTCOME_UNKNOWN');
    }
    checkCommitmentAccess(identity, req);
    receiptKey(identity);
    return { requestId, taskVersion, result };
  }
}
