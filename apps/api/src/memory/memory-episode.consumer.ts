import {
  Injectable,
  Logger,
  OnModuleDestroy,
  OnModuleInit,
  Optional,
} from '@nestjs/common';
import { Prisma, PrismaClient } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import {
  assertScopedDatabasePrincipal,
  inspectScopedDatabaseUrl,
  MEMORY_OUTBOX_DATABASE_ROLE,
} from '../runtime/scoped-database-principal';
import {
  buildProvenance,
  episodePayloadVariants,
  MEMORY_EVENT_TYPES,
  MemoryPayloadError,
  MEMORY_WORKFLOW_DISCOVERY,
  MEMORY_WORKFLOW_OUTREACH_FEEDBACK,
  MemoryConsumerConfig,
  parseLeadsScoredPayload,
  parseOutreachOutcomePayload,
  parseRunCompletedPayload,
  readMemoryConsumerConfig,
  ResultsBackfilledPayload,
  RunCompletedPayload,
} from './memory.contracts';

const UUID_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const DAY_MS = 86_400_000;
const EPISODE_PAYLOAD_LIMIT_BYTES = 16_384;
const MEMORY_FAILURE_SINK = 'memory_episode';

function permanentEpisodeFailure(error: unknown): string | undefined {
  if (error instanceof MemoryPayloadError) return error.code;
  if (error instanceof Prisma.PrismaClientKnownRequestError) {
    if (error.code === 'P2004' && error.message.includes('mem_run_episode_payload_size_check')) {
      return 'PAYLOAD_TOO_LARGE';
    }
    if (['P2000', 'P2004', 'P2006', 'P2007', 'P2011'].includes(error.code)) {
      return 'EPISODE_DATA_REJECTED';
    }
  }
  if (error instanceof Prisma.PrismaClientUnknownRequestError) {
    // Prisma 6 can surface PostgreSQL integrity errors without a Prisma code.
    if (/PostgresError \{ code: "23514"/.test(error.message)) {
      return error.message.includes('mem_run_episode_payload_size_check')
        ? 'PAYLOAD_TOO_LARGE' : 'EPISODE_DATA_REJECTED';
    }
    if (/PostgresError \{ code: "(22001|23502)"/.test(error.message)) {
      return 'EPISODE_DATA_REJECTED';
    }
  }
  return undefined;
}

function safeErrorCode(error: unknown): string {
  return error instanceof Prisma.PrismaClientKnownRequestError
    ? error.code : 'UNCLASSIFIED_ERROR';
}

async function fitEpisodePayload(
  tx: Prisma.TransactionClient,
  payload: RunCompletedPayload | ResultsBackfilledPayload,
): Promise<Prisma.InputJsonValue> {
  for (const variant of episodePayloadVariants(payload)) {
    // CHECK runs before TOAST. Measure the same JSONB representation PostgreSQL
    // will check, including its structural overhead and UTF-8 byte lengths.
    const [{ bytes }] = await tx.$queryRaw<Array<{ bytes: number }>>`
      SELECT pg_column_size(${JSON.stringify(variant)}::jsonb) AS bytes
    `;
    if (bytes <= EPISODE_PAYLOAD_LIMIT_BYTES) {
      return variant as unknown as Prisma.InputJsonValue;
    }
  }
  throw new MemoryPayloadError('episode exceeds the JSONB limit after truncation', 'PAYLOAD_TOO_LARGE');
}

interface OutboxRow {
  id: bigint;
  eventId: string;
  workspaceId: string;
  eventType: string;
  schemaVersion: number;
  producer: string;
  correlationId: string | null;
  causationId: string | null;
  aggregateType: string;
  aggregateId: string;
  payload: unknown;
  occurredAt: Date;
  privacyClassification: string;
}

export interface MemoryConsumerTickResult {
  scanned: number;
  inserted: number;
  failed: number;
}

export interface MemoryConsumerRuntimeStatus {
  readonly enabled: boolean;
  readonly hasOwnerClient: boolean;
  readonly active: boolean;
  readonly pollMs: number;
  readonly lookbackDays: number;
  readonly batchSize: number;
}

/**
 * D-MA-7 episodic memory writer.
 *
 * Scans outbox_event (owner connection, read-only, never marks published/parked)
 * for DiscoveryRunCompleted and LeadsScored, then writes mem_run_episode through
 * app_user + withWorkspace so RLS and the append-only grants apply. Disabled by
 * default (`MEMORY_LAYER_V0_ENABLED`); repeated scans are no-ops thanks to the
 * (workspace, workflow, run, phase) unique index and terminal failure receipts.
 * Outreach events arrive through the relay and are deduplicated by
 * (workspace, source event).
 */
@Injectable()
export class MemoryEpisodeConsumer implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger('MemoryEpisodeConsumer');
  private owner?: PrismaClient;
  private ownsOwnerClient = false;
  private principalVerified = false;
  private readonly config: MemoryConsumerConfig;
  private timer?: NodeJS.Timeout;
  private inFlight = false;
  private shuttingDown = false;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() ownerDb?: PrismaClient,
    @Optional() config?: MemoryConsumerConfig,
  ) {
    this.config = config ?? readMemoryConsumerConfig();
    if (ownerDb) {
      this.owner = ownerDb;
      this.principalVerified = true;
    } else if (this.config.enabled && process.env.MEMORY_OUTBOX_DATABASE_URL) {
      const check = inspectScopedDatabaseUrl(
        'MEMORY_OUTBOX_DATABASE_URL',
        process.env.MEMORY_OUTBOX_DATABASE_URL,
      );
      if (check.status === 'ok') {
        // Construct only when enabled: AppModule tests must not need MEMORY_OUTBOX_DATABASE_URL.
        this.owner = new PrismaClient({
          datasourceUrl: process.env.MEMORY_OUTBOX_DATABASE_URL,
        });
        this.ownsOwnerClient = true;
      } else {
        this.logger.error(
          `memory episode consumer rejected MEMORY_OUTBOX_DATABASE_URL (${check.code}); staying off`,
        );
      }
    }
  }

  onModuleInit(): void {
    if (!this.config.enabled) {
      this.logger.log(
        'memory episode consumer disabled (MEMORY_LAYER_V0_ENABLED!=true)',
      );
      return;
    }
    if (!this.owner) {
      this.logger.error(
        'memory episode consumer requires MEMORY_OUTBOX_DATABASE_URL (runtime_memory_outbox_reader) for the cross-tenant outbox scan; staying off',
      );
      return;
    }
    this.timer = setInterval(() => {
      void this.tick();
    }, this.config.pollMs);
    this.timer.unref();
    this.logger.log(
      `memory episode consumer enabled (pollMs=${this.config.pollMs}, lookbackDays=${this.config.lookbackDays}, batchSize=${this.config.batchSize})`,
    );
  }

  /** Read-only activation status for runtime diagnostics and tests (no secrets). */
  getStatus(): MemoryConsumerRuntimeStatus {
    return {
      enabled: this.config.enabled,
      hasOwnerClient: Boolean(this.owner),
      active: Boolean(this.timer) && !this.shuttingDown,
      pollMs: this.config.pollMs,
      lookbackDays: this.config.lookbackDays,
      batchSize: this.config.batchSize,
    };
  }

  async onModuleDestroy(): Promise<void> {
    this.shuttingDown = true;
    if (this.timer) clearInterval(this.timer);
    if (this.ownsOwnerClient && this.owner) {
      await this.owner.$disconnect().catch(() => undefined);
    }
  }

  private async tick(): Promise<void> {
    if (this.inFlight || this.shuttingDown) return;
    this.inFlight = true;
    try {
      const result = await this.runOnce();
      if (result.scanned > 0) {
        this.logger.log(
          `memory episode tick scanned=${result.scanned} inserted=${result.inserted} failed=${result.failed}`,
        );
      }
    } catch (error: unknown) {
      this.logger.error(`memory episode tick failed (${safeErrorCode(error)})`);
    } finally {
      this.inFlight = false;
    }
  }

  /** One scan pass; public so tests can drive it deterministically. */
  async runOnce(now: Date = new Date()): Promise<MemoryConsumerTickResult> {
    if (this.shuttingDown || !this.owner) {
      return { scanned: 0, inserted: 0, failed: 0 };
    }
    if (this.ownsOwnerClient && !this.principalVerified) {
      await assertScopedDatabasePrincipal(
        this.owner,
        MEMORY_OUTBOX_DATABASE_ROLE,
        'MemoryEpisodeConsumer',
      );
      this.principalVerified = true;
    }
    const since = new Date(
      now.getTime() - this.config.lookbackDays * DAY_MS,
    );
    const events = (await this.owner.outboxEvent.findMany({
      where: {
        eventType: { in: [...MEMORY_EVENT_TYPES] },
        occurredAt: { gte: since },
      },
      // Newest first: v0 does not backfill history, and a fixed ascending scan
      // without a cursor would starve on windows holding more than one batch.
      orderBy: { id: 'desc' },
      take: this.config.batchSize,
      select: {
        id: true,
        eventId: true,
        workspaceId: true,
        eventType: true,
        schemaVersion: true,
        producer: true,
        correlationId: true,
        causationId: true,
        aggregateType: true,
        aggregateId: true,
        payload: true,
        occurredAt: true,
        privacyClassification: true,
      },
    })) as OutboxRow[];

    let inserted = 0;
    let failed = 0;
    for (const event of events) {
      if (this.shuttingDown) break;
      try {
        inserted += await this.handleEvent(event);
      } catch (error: unknown) {
        failed += 1;
        const reason = permanentEpisodeFailure(error);
        const eventRef = `${event.eventId} (${event.eventType})`;
        if (!reason) {
          this.logger.error(`memory episode write failed for event ${eventRef}: ${safeErrorCode(error)}`);
          continue;
        }
        try {
          await this.recordPermanentFailure(event, reason);
          this.logger.error(`memory episode permanently skipped event ${eventRef}: ${reason}`);
        } catch (markerError: unknown) {
          this.logger.error(
            `memory episode could not record permanent failure for event ${eventRef}: ${reason}, ${safeErrorCode(markerError)}`,
          );
        }
      }
    }
    return { scanned: events.length, inserted, failed };
  }

  private async handleEvent(event: OutboxRow): Promise<number> {
    return this.prisma.withWorkspace(event.workspaceId, async (tx) => {
      const failure = await tx.outboxDelivery.findUnique({
        where: {
          eventId_sink: {
            eventId: event.eventId,
            sink: MEMORY_FAILURE_SINK,
          },
        },
        select: { id: true },
      });
      if (failure) return 0;
      if (event.eventType === 'DiscoveryRunCompleted') return this.handleRunCompleted(tx, event);
      if (event.eventType === 'LeadsScored') return this.handleLeadsScored(tx, event);
      return 0;
    });
  }

  private async recordPermanentFailure(event: OutboxRow, reason: string): Promise<void> {
    // The source event can also feed SaaS. Its delivery to this consumer has
    // its own sink and is recorded in a fresh transaction after rollback.
    await this.prisma.withWorkspace(event.workspaceId, async (tx) => {
      await tx.outboxDelivery.createMany({
        data: {
          workspaceId: event.workspaceId,
          eventId: event.eventId,
          sink: MEMORY_FAILURE_SINK,
          status: 'DEAD',
          attempts: 1,
          lastError: reason,
        },
        skipDuplicates: true,
      });
    });
  }

  /** Relay entry point for the internal event, independent of the optional poller. */
  async handleOutreachOutcomeRecorded(event: OutboxRow): Promise<number> {
    const icpId = event.aggregateId;
    if (event.aggregateType !== 'ICP' || !UUID_RE.test(icpId) ||
        event.schemaVersion !== 1 || event.privacyClassification !== 'INTERNAL') {
      throw new MemoryPayloadError('invalid outreach outcome event envelope');
    }
    const payload = parseOutreachOutcomePayload(event.payload);
    if (payload.icpId !== icpId) {
      throw new MemoryPayloadError('outreach outcome payload ICP does not match aggregate');
    }
    const provenance = buildProvenance(event);
    return this.prisma.withWorkspace(event.workspaceId, async (tx) => {
      // Skip the run lookup when the producer or an earlier delivery has already
      // written this event. The unique index also covers concurrent deliveries.
      const existing = await tx.memRunEpisode.findFirst({
        where: {
          workspaceId: event.workspaceId,
          workflowType: MEMORY_WORKFLOW_OUTREACH_FEEDBACK,
          sourceEventId: event.eventId,
        },
        select: { id: true },
      });
      if (existing) return 0;
      const latestRun = await tx.discoveryRun.findFirst({
        where: {
          workspaceId: event.workspaceId,
          icpId,
          completedAt: { lte: event.occurredAt },
        },
        select: { id: true },
        orderBy: [{ completedAt: 'desc' }, { id: 'desc' }],
      });
      const result = await tx.memRunEpisode.createMany({
        data: {
          workspaceId: event.workspaceId,
          workflowType: MEMORY_WORKFLOW_OUTREACH_FEEDBACK,
          runId: latestRun?.id ?? null,
          phase: 'results_backfilled',
          occurredAt: event.occurredAt,
          sourceEventId: event.eventId,
          payload: payload as unknown as Prisma.InputJsonValue,
          provenance: provenance as unknown as Prisma.InputJsonValue,
          privacyClassification: event.privacyClassification,
        },
        skipDuplicates: true,
      });
      return result.count;
    });
  }

  private async handleRunCompleted(tx: Prisma.TransactionClient, event: OutboxRow): Promise<number> {
    if (!UUID_RE.test(event.aggregateId)) {
      throw new MemoryPayloadError('DiscoveryRunCompleted aggregateId is not a run UUID', 'INVALID_AGGREGATE');
    }
    const payload = parseRunCompletedPayload(event.payload, event);
    const provenance = buildProvenance(event);
    const run = await tx.discoveryRun.findUnique({
      where: { id: event.aggregateId },
      select: {
        memEpisodes: {
          where: { workflowType: MEMORY_WORKFLOW_DISCOVERY, phase: 'run_completed' },
          select: { id: true },
          take: 1,
        },
      },
    });
    if (!run || run.memEpisodes.length > 0) return 0;
    const fittedPayload = await fitEpisodePayload(tx, payload);
    const result = await tx.memRunEpisode.createMany({
      data: {
        workspaceId: event.workspaceId,
        workflowType: MEMORY_WORKFLOW_DISCOVERY,
        runId: event.aggregateId,
        phase: 'run_completed',
        occurredAt: event.occurredAt,
        sourceEventId: event.eventId,
        payload: fittedPayload,
        provenance: provenance as unknown as Prisma.InputJsonValue,
        privacyClassification: event.privacyClassification,
      },
      skipDuplicates: true,
    });
    return result.count;
  }

  private async handleLeadsScored(tx: Prisma.TransactionClient, event: OutboxRow): Promise<number> {
    const icpId = event.aggregateId;
    if (!UUID_RE.test(icpId)) {
      throw new MemoryPayloadError('LeadsScored aggregateId is not an ICP UUID', 'INVALID_AGGREGATE');
    }
    const payload = parseLeadsScoredPayload(event.payload);
    const provenance = buildProvenance(event);
    const windowStart = new Date(
      event.occurredAt.getTime() - this.config.lookbackDays * DAY_MS,
    );
    const runs = await tx.discoveryRun.findMany({
      where: {
        icpId,
        completedAt: {
          not: null,
          lte: event.occurredAt,
          gte: windowStart,
        },
      },
      select: { id: true },
      orderBy: { completedAt: 'desc' },
      take: 50,
    });
    if (runs.length === 0) return 0;
    const runIds = runs.map((run) => run.id);
    const [phaseOne, phaseTwo] = await Promise.all([
      tx.memRunEpisode.findMany({
        where: {
          workflowType: MEMORY_WORKFLOW_DISCOVERY,
          phase: 'run_completed',
          runId: { in: runIds },
        },
        select: { runId: true },
      }),
      tx.memRunEpisode.findMany({
        where: {
          workflowType: MEMORY_WORKFLOW_DISCOVERY,
          phase: 'results_backfilled',
          runId: { in: runIds },
        },
        select: { runId: true },
      }),
    ]);
    const hasPhaseOne = new Set(phaseOne.map((row) => row.runId));
    const hasPhaseTwo = new Set(phaseTwo.map((row) => row.runId));
    const candidates = runs.filter(
      (run) => hasPhaseOne.has(run.id) && !hasPhaseTwo.has(run.id),
    );
    if (candidates.length === 0) return 0;
    const fittedPayload = await fitEpisodePayload(tx, payload);
    const result = await tx.memRunEpisode.createMany({
      data: candidates.map((run) => ({
        workspaceId: event.workspaceId,
        workflowType: MEMORY_WORKFLOW_DISCOVERY,
        runId: run.id,
        phase: 'results_backfilled',
        occurredAt: event.occurredAt,
        sourceEventId: event.eventId,
        payload: fittedPayload,
        provenance: provenance as unknown as Prisma.InputJsonValue,
        privacyClassification: event.privacyClassification,
      })),
      skipDuplicates: true,
    });
    return result.count;
  }
}
