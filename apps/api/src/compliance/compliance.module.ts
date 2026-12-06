import { Global, Module } from '@nestjs/common';
import { DataRightsService } from './data-rights.service';

/**
 * 收口⑥ 存储侧合规模块：DataRightsService（判定引擎 + jurisdiction_policy 启动 seed + policy_decision_log）
 * PrismaService 由全局 PrismaModule 提供。PII 加密走 pii-crypto 扩展。
 */
@Global() // 跨切合规服务（同本仓全局 PrismaModule 惯例）：消费方无需逐一 import 即可注入 exports
@Module({
  providers: [DataRightsService],
  exports: [DataRightsService],
})
export class ComplianceModule {}
