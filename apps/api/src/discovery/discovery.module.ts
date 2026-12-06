import { Inject, Module, type MiddlewareConsumer, type NestModule, type OnModuleDestroy } from '@nestjs/common';
import { DiscoveryService } from './discovery.service';
import { ContactEnrichmentService, CONTACT_ENRICHMENT_SAFETY_EXECUTOR } from './enrich-contacts.service';
import { DiscoveryController } from './discovery.controller';
import { DiscoveryAdmissionController, setDiscoveryAdmissionNoStore } from './discovery-admission.controller';
import { StreamingProgressController } from './streaming/streaming-progress.controller';
import { RunResultViewController } from './run-result-view.controller';
import { JudgmentReviewController } from './judgment/judgment-review.controller';
import { DiscoveryProviderRegistry } from './provider.registry';
import { DoclingClient } from '../infra-clients/docling.client';
import { ModelGateway } from '../model-gateway/model-gateway';
import { PrismaService } from '../prisma/prisma.service';
import { LangfuseRuntimeTelemetryService } from '../model-runtime';
import { TOOL_BUDGET_STORE, type BudgetStore } from '../tools/budget-store';
import { createWorkspaceBudgetStore } from '../execution-budget/legacy-execution-budget-mode';
import { TOOL_BROKER } from '../tools/tool-broker.tokens';
import type { ExecutionBroker } from '../tools/tool-contract';
import { ExecutionBudgetModule } from '../execution-budget/execution-budget.module';
import { createFailClosedSafetyExecutor, createManagedContactEnrichmentSafety } from '../enrichment/safety/contact-enrichment-safety.composition';
import { ContactEnrichmentResultsController, CONTACT_ENRICHMENT_RESULTS_PORT } from '../enrichment/safety/contact-enrichment-results.controller';
import { ContactEnrichmentQualityFactsController } from '../enrichment/safety/contact-enrichment-quality-facts.controller';
import { createSharedFactsHookFromEnv, SharedFactsStreamingHook } from './streaming/shared-facts-hook';

const CONTACT_ENRICHMENT_SAFETY_COMPOSITION = Symbol('CONTACT_ENRICHMENT_SAFETY_COMPOSITION');
export const SHARED_POOL_RECALL_PORT = Symbol('SHARED_POOL_RECALL_PORT');

@Module({
  imports: [ExecutionBudgetModule],
  controllers: [DiscoveryController, DiscoveryAdmissionController, StreamingProgressController, JudgmentReviewController, RunResultViewController, ContactEnrichmentResultsController, ContactEnrichmentQualityFactsController],
  providers: [
    {
      provide: TOOL_BUDGET_STORE,
      useFactory: createWorkspaceBudgetStore,
    },
    {
      provide: CONTACT_ENRICHMENT_SAFETY_COMPOSITION,
      useFactory: (prisma: PrismaService, budgetStore: BudgetStore) =>
        createManagedContactEnrichmentSafety({ prisma, budgetStore }),
      inject: [PrismaService, TOOL_BUDGET_STORE],
    },
    {
      provide: TOOL_BROKER,
      useFactory: (composition: Awaited<ReturnType<typeof createManagedContactEnrichmentSafety>>) => composition.broker,
      inject: [CONTACT_ENRICHMENT_SAFETY_COMPOSITION],
    },
    DiscoveryService,
    ContactEnrichmentService,
    {
      provide: CONTACT_ENRICHMENT_SAFETY_EXECUTOR,
      useFactory: (composition: Awaited<ReturnType<typeof createManagedContactEnrichmentSafety>>) =>
        composition.service ?? createFailClosedSafetyExecutor(composition.unavailableReason ?? 'GOVERNANCE_PENDING'),
      inject: [CONTACT_ENRICHMENT_SAFETY_COMPOSITION],
    },
    {
      provide: CONTACT_ENRICHMENT_RESULTS_PORT,
      useExisting: CONTACT_ENRICHMENT_SAFETY_EXECUTOR,
    },
    DoclingClient,
    {
      provide: DiscoveryProviderRegistry,
      // API 侧的联系人发现/邮箱验证走真实 public_web —— 注入全局 ModelGateway 与共享 DoclingClient（S3）。
      useFactory: (
        gateway: ModelGateway,
        prisma: PrismaService,
        runtimeTelemetry: LangfuseRuntimeTelemetryService,
        broker: ExecutionBroker,
        docling: DoclingClient,
      ) =>
        new DiscoveryProviderRegistry({
          gateway,
          broker,
          prisma, // 专利缓存读/enqueue 闭包（app_user，平台表无 RLS）
          runtimeTelemetry,
          docling,
        }),
      inject: [ModelGateway, PrismaService, LangfuseRuntimeTelemetryService, TOOL_BROKER, DoclingClient],
    },
    {
      provide: SharedFactsStreamingHook,
      useFactory: (prisma: PrismaService) =>
        createSharedFactsHookFromEnv(process.env, { pgReader: prisma }),
      inject: [PrismaService],
    },
    {
      provide: SHARED_POOL_RECALL_PORT,
      useExisting: SharedFactsStreamingHook,
    },
  ],
  exports: [DiscoveryProviderRegistry, SharedFactsStreamingHook, SHARED_POOL_RECALL_PORT],
})
export class DiscoveryModule implements NestModule, OnModuleDestroy {
  constructor(
    @Inject(SharedFactsStreamingHook)
    private readonly sharedFacts: SharedFactsStreamingHook,
  ) {}

  configure(consumer: MiddlewareConsumer): void {
    consumer.apply(setDiscoveryAdmissionNoStore).forRoutes(DiscoveryAdmissionController);
  }

  async onModuleDestroy(): Promise<void> {
    await this.sharedFacts.close().catch(() => undefined);
  }
}
