import { Module } from "@nestjs/common";
import { MeasurementController } from "./measurement.controller";
import { MeasurementService } from "./measurement.service";
import { SourceYieldService } from "./source-yield";
import { BillingReconciliationService } from "./billing-reconciliation";
import {
  GATEWAY_SPEND_RECONCILIATION_PORT,
  HttpGatewaySpendReconciliationAdapter,
} from "./gateway-spend-reconciliation.port";

/**
 * ch01 PR-04：度量只读 API（PrismaService 来自全局 PrismaModule）。
 * 获客 vNext W3 追加：源边际产出（source-yield）与三方对账（billing-reconciliation）。
 * Wave 4 追加：new-api 只读人民币实耗对账端口与预充值积分钱包切换就绪检查。
 */
@Module({
  controllers: [MeasurementController],
  providers: [
    MeasurementService,
    SourceYieldService,
    HttpGatewaySpendReconciliationAdapter,
    {
      provide: GATEWAY_SPEND_RECONCILIATION_PORT,
      useExisting: HttpGatewaySpendReconciliationAdapter,
    },
    BillingReconciliationService,
  ],
})
export class MeasurementModule {}
