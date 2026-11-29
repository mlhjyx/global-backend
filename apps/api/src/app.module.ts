import { Module } from '@nestjs/common';
import { APP_GUARD, APP_INTERCEPTOR } from '@nestjs/core';
import { CandidateOperationInterceptor } from './runtime/development-candidate-operation.interceptor';
import { ThrottlerModule } from '@nestjs/throttler';
import { httpThrottlerOptions } from './common/redis-http-throttler.storage';
import { PrismaModule } from './prisma/prisma.module';
import {
  WS_THROTTLER_WORKSPACE_RESOLVER,
  WsThrottlerGuard,
  type WsThrottlerWorkspaceResolver,
} from './common/ws-throttler.guard';
import { AuthModule } from './auth/auth.module';
import { TokenVerifier } from './auth/token-verifier';
import { candidateWorkspaceAllowed } from './runtime/development-candidate';
import { ModelGatewayModule } from './model-gateway/model-gateway.module';
import { TemporalModule } from './temporal/temporal.module';
import { SweepSchedulerService } from './temporal/sweep-scheduler.service';
import { RelayModule } from './relay/relay.module';
import { MemoryModule } from './memory/memory.module';
import { OutreachModule } from './outreach/outreach.module';
import { HealthController } from './health/health.controller';
import { WhoamiController } from './whoami/whoami.controller';
import { CompanyModule } from './company/company.module';
import { ClaimModule } from './claim/claim.module';
import { IcpModule } from './icp/icp.module';
import { DiscoveryModule } from './discovery/discovery.module';
import { ChannelsModule } from './channels/channels.module';
import { LeadModule } from './lead/lead.module';
import { MeasurementModule } from './measurement/measurement.module';
import { EvaluationModule } from './evaluation/evaluation.module';
import { SignalsModule } from './signals/signals.module';
import { EntityModule } from './discovery/entity/entity.module';
import { ReportModule } from './report/report.module';
import { EventsModule } from './events/events.module';
import { ComplianceModule } from './compliance/compliance.module';
import { SanctionsModule } from './sanctions/sanctions.module';
import { SiteBuilderFeatureModule } from './runtime/site-builder-feature.module';
import { SellerKnowledgeModule } from './seller-knowledge/seller-knowledge.module';
import { MarketCandidatesModule } from './market-candidates/market-candidates.module';
import { MarketCandidateGenerationModule } from './market-candidate-generation/market-candidate-generation.module';
import { SkillsModule } from './skills/skills.module';
import { PacksModule } from './skills/packs/packs.module';
import { AgentsModule } from './agents/agents.module';
import { ModelRuntimeModule } from './model-runtime';
import { RuntimeModule } from './runtime/runtime.module';
import { RuntimeClockModule } from './runtime/runtime-clock.module';
import { RuntimeWorkAdmissionGuard } from './runtime/runtime-work-admission.guard';
import { ExecutionBudgetModule } from './execution-budget/execution-budget.module';
import { PlatformAuthorityModule } from './platform-authority/platform-authority.module';
import { PlatformScheduleConfigModule } from './platform-authority/platform-schedule-config.module';
import { PlatformTargetLookupModule } from './platform-authority/platform-target-lookup.module';
import { PlatformRevocationHttpModule } from './platform-authority/platform-revocation-http.module';
import { CampaignPlanModule } from './campaign-plan/campaign-plan.module';
import { WorkspaceModule } from './workspace/workspace.module';
import { DataExportsModule } from './data-exports/data-exports.module';
import { OpsModule } from './ops/ops.module';

/**
 * Root module. Domain modules (company-knowledge, icp, data-hub, lead) are
 * imported here as the AI-acquisition spine lands.
 */
@Module({
  imports: [
    // 请求速率防护：沿用 WsThrottlerGuard tracker，默认 300 req / 分钟。
    ThrottlerModule.forRootAsync({
      useFactory: () => httpThrottlerOptions(process.env),
    }),
    PrismaModule,
    RuntimeModule,
    RuntimeClockModule,
    AuthModule,
    ModelGatewayModule,
    ExecutionBudgetModule,
    PlatformAuthorityModule,
    PlatformScheduleConfigModule,
    PlatformTargetLookupModule,
    PlatformRevocationHttpModule,
    CampaignPlanModule,
    ModelRuntimeModule,
    TemporalModule,
    RelayModule,
    MemoryModule,
    OutreachModule,
    CompanyModule,
    ClaimModule,
    IcpModule,
    DiscoveryModule,
    ChannelsModule,
    LeadModule,
    ReportModule,
    MeasurementModule,
    EvaluationModule,
    SignalsModule,
    EntityModule,
    EventsModule,
    ComplianceModule,
    SanctionsModule,
    SiteBuilderFeatureModule.register(),
    SellerKnowledgeModule,
    MarketCandidatesModule,
    MarketCandidateGenerationModule,
    SkillsModule,
    PacksModule,
    AgentsModule,
    WorkspaceModule,
    DataExportsModule,
    OpsModule,
  ],
  controllers: [HealthController, WhoamiController],
  providers: [
    {
      provide: WS_THROTTLER_WORKSPACE_RESOLVER,
      inject: [TokenVerifier],
      useFactory:
        (tokenVerifier: TokenVerifier): WsThrottlerWorkspaceResolver =>
        async (token: string): Promise<string | undefined> => {
          const verified = await tokenVerifier.verify(token);
          return typeof verified.workspaceId === 'string' &&
            verified.workspaceId.length > 0 &&
            candidateWorkspaceAllowed(verified.workspaceId)
            ? verified.workspaceId
            : undefined;
        },
    },
    { provide: APP_GUARD, useClass: WsThrottlerGuard },
    { provide: APP_GUARD, useClass: RuntimeWorkAdmissionGuard },
    { provide: APP_INTERCEPTOR, useClass: CandidateOperationInterceptor },
    // R7-A：客户侧周期 sweep 的 API 内调度器（StartWorkflowExecution + workflowId 周期桶去重）。
    SweepSchedulerService,
  ],
})
export class AppModule {}
