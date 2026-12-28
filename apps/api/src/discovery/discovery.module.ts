import { ContactAvatarController } from '../contact-avatar/controller';
import { Inject, Module, type MiddlewareConsumer, type NestModule, type OnModuleDestroy } from '@nestjs/common';
import { DiscoveryService } from './discovery.service';
import { ContactEnrichmentService, CONTACT_ENRICHMENT_SAFETY_EXECUTOR } from './enrich-contacts.service';
import { DiscoveryController } from './discovery.controller';
import { DiscoveryAdmissionController, setDiscoveryAdmissionNoStore } from './discovery-admission.controller';
import { DiscoveryProtectionController } from './discovery-protection.controller';
import { StreamingProgressController } from './streaming/streaming-progress.controller';
import { RunResultViewController } from './run-result-view.controller';
import { JudgmentReviewController } from './judgment/judgment-review.controller';
import { DiscoveryProviderRegistry } from './provider.registry';
import { ModelGateway } from '../model-gateway/model-gateway';
import { PrismaService } from '../prisma/prisma.service';
import { LangfuseRuntimeTelemetryService } from '../model-runtime';
import { TOOL_BROKER } from '../tools/tool-broker.tokens';
import type { ExecutionBroker } from '../tools/tool-contract';
import { createFailClosedSafetyExecutor, createManagedContactEnrichmentSafety } from '../enrichment/safety/contact-enrichment-safety.composition';
import { ContactEnrichmentResultsController, CONTACT_ENRICHMENT_RESULTS_PORT } from '../enrichment/safety/contact-enrichment-results.controller';
import { ContactEnrichmentQualityFactsController } from '../enrichment/safety/contact-enrichment-quality-facts.controller';
import { createSharedFactsHookFromEnv, SharedFactsStreamingHook } from './streaming/shared-facts-hook';
import { ManagedAdmissionAuthority, SignedDiscoveryAdmissionAuthority } from './plan-admission';

const CONTACT_ENRICHMENT_SAFETY_COMPOSITION = Symbol('CONTACT_ENRICHMENT_SAFETY_COMPOSITION');
export const SHARED_POOL_RECALL_PORT = Symbol('SHARED_POOL_RECALL_PORT');

@Module({
  controllers: [ContactAvatarController, DiscoveryController, DiscoveryAdmissionController, DiscoveryProtectionController, StreamingProgressController, JudgmentReviewController, RunResultViewController, ContactEnrichmentResultsController, ContactEnrichmentQualityFactsController],
  providers: [
    {
      provide: CONTACT_ENRICHMENT_SAFETY_COMPOSITION,
      useFactory: (prisma: PrismaService, gateway: ModelGateway) =>
        createManagedContactEnrichmentSafety({ prisma, gateway }),
      inject: [PrismaService, ModelGateway],
    },
    {
      provide: TOOL_BROKER,
      useFactory: (composition: Awaited<ReturnType<typeof createManagedContactEnrichmentSafety>>) => composition.broker,
      inject: [CONTACT_ENRICHMENT_SAFETY_COMPOSITION],
    },
    DiscoveryService,
    {
      provide: ManagedAdmissionAuthority,
      useFactory: () => new SignedDiscoveryAdmissionAuthority(process.env.DISCOVERY_STRICT_WORKSPACES ?? ''),
    },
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
    {
      provide: DiscoveryProviderRegistry,
      useFactory: (
        gateway: ModelGateway,
        prisma: PrismaService,
        runtimeTelemetry: LangfuseRuntimeTelemetryService,
        broker: ExecutionBroker,
      ) =>
        new DiscoveryProviderRegistry({
          gateway,
          broker,
          prisma, // 专利缓存读/enqueue 闭包（app_user，平台表无 RLS）
          runtimeTelemetry,
        }),
      inject: [ModelGateway, PrismaService, LangfuseRuntimeTelemetryService, TOOL_BROKER],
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
    consumer.apply(setDiscoveryAdmissionNoStore).forRoutes(DiscoveryAdmissionController, DiscoveryProtectionController);
  }

  async onModuleDestroy(): Promise<void> {
    await this.sharedFacts.close().catch(() => undefined);
  }
}
