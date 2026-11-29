import { Module } from '@nestjs/common';
import { ProviderHealthController } from './provider-health.controller';
import { ProviderHealthSweepService } from './provider-health-sweep.service';

/**
 * Wave 4 运营健康巡检模块（外部供应商余额红灯与制裁源巡检）。
 * PrismaService 来自全局 PrismaModule，AuthGuard/ScopesGuard 来自全局 AuthModule。
 */
@Module({
  controllers: [ProviderHealthController],
  providers: [ProviderHealthSweepService],
  exports: [ProviderHealthSweepService],
})
export class OpsModule {}
