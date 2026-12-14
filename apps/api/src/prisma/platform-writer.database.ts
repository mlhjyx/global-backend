import {
  Inject,
  Injectable,
  Logger,
  Module,
  type OnModuleInit,
  type OnModuleDestroy,
} from "@nestjs/common";
import { sourceEntityRetentionEnabled, startSourceEntityRetentionSweep } from '../acquisition/source-entity-retention';
import { PrismaClient } from "@prisma/client";
import {
  assertScopedDatabasePrincipal,
  EXECUTION_BUDGET_PLATFORM_WRITER_ROLE,
  inspectScopedDatabaseUrl,
  ScopedDatabasePrincipalError,
} from "../runtime/scoped-database-principal";

export { ScopedDatabasePrincipalError };

export const EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE = Symbol(
  "EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE",
);

export type PlatformWriterPrismaClient = PrismaClient;
export type PlatformWriterPrismaClientFactory = (
  datasourceUrl: string,
) => PlatformWriterPrismaClient;

const DEFAULT_FACTORY: PlatformWriterPrismaClientFactory = (datasourceUrl) =>
  new PrismaClient({ datasourceUrl });

const verifiedPlatformWriters = new WeakSet<object>();
const verifyingPlatformWriters = new WeakMap<object, Promise<void>>();

export function createExecutionBudgetPlatformWriterClient(
  env: NodeJS.ProcessEnv,
  factory: PlatformWriterPrismaClientFactory = DEFAULT_FACTORY,
): PlatformWriterPrismaClient | undefined {
  const datasourceUrl =
    env.EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE_URL?.trim();
  if (!datasourceUrl) return undefined;
  const check = inspectScopedDatabaseUrl(
    "EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE_URL",
    datasourceUrl,
  );
  if (check.status !== "ok") {
    throw new ScopedDatabasePrincipalError(
      check.code,
      `EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE_URL failed scoped URL validation (${check.code})`,
    );
  }
  return factory(datasourceUrl);
}

export async function assertExecutionBudgetPlatformWriterPrincipal(
  client: PlatformWriterPrismaClient,
  sourceLabel: string,
): Promise<void> {
  if (verifiedPlatformWriters.has(client)) {
    return;
  }
  if (
    !client ||
    typeof (client as { $queryRaw?: unknown }).$queryRaw !== "function"
  ) {
    throw new ScopedDatabasePrincipalError(
      "SCOPED_DATABASE_PRINCIPAL_NOT_FOUND",
      `${sourceLabel}: platformWriter client is missing $queryRaw principal check`,
    );
  }
  let pending = verifyingPlatformWriters.get(client);
  if (!pending) {
    pending = assertScopedDatabasePrincipal(
      client,
      EXECUTION_BUDGET_PLATFORM_WRITER_ROLE,
      sourceLabel,
    )
      .then(() => {
        verifiedPlatformWriters.add(client);
      })
      .finally(() => {
        verifyingPlatformWriters.delete(client);
      });
    verifyingPlatformWriters.set(client, pending);
  }
  await pending;
}

@Injectable()
export class ExecutionBudgetPlatformWriterDatabase implements OnModuleInit, OnModuleDestroy {
  private readonly logger = new Logger(ExecutionBudgetPlatformWriterDatabase.name);
  private stopRetention?: () => void;
  constructor(
    @Inject(EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE)
    readonly client: PlatformWriterPrismaClient | null,
  ) {}

  async onModuleInit(): Promise<void> {
    if (!this.client || !sourceEntityRetentionEnabled()) return;
    const client = this.client;
    let principalReady = false;
    try {
      await assertExecutionBudgetPlatformWriterPrincipal(client, 'source entity retention');
      principalReady = true;
    } catch (error) {
      const detail =
        error instanceof ScopedDatabasePrincipalError
          ? error.code
          : error instanceof Error
            ? error.name
            : 'unknown';
      this.logger.error(
        `source entity retention principal check failed during startup (${detail}) — keeping process alive for health diagnostics`,
      );
    }
    this.stopRetention = startSourceEntityRetentionSweep(client, {
      beforeTick: () => assertExecutionBudgetPlatformWriterPrincipal(client, 'source entity retention'),
      runImmediately: principalReady,
    });
  }

  async onModuleDestroy(): Promise<void> {
    this.stopRetention?.();
    await this.client?.$disconnect();
  }
}

export function platformWriterDatabaseProviderValue(
  env: NodeJS.ProcessEnv = process.env,
  factory: PlatformWriterPrismaClientFactory = DEFAULT_FACTORY,
): PlatformWriterPrismaClient | null {
  return createExecutionBudgetPlatformWriterClient(env, factory) ?? null;
}

@Module({
  providers: [
    {
      provide: EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE,
      useFactory: platformWriterDatabaseProviderValue,
    },
    ExecutionBudgetPlatformWriterDatabase,
  ],
  exports: [EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE],
})
export class ExecutionBudgetPlatformWriterDatabaseModule {}
