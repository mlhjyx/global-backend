import { PrismaClient } from "@prisma/client";
import {
  MeasurementRunInput,
  MeasurementRunResult,
  runMeasurementRollup,
} from "../measurement/run";

export interface MeasurementActivityDeps {
  /** 客户 Worker 使用受限的 runtime_customer_worker_ops 连接：度量作业是平台级服务写者（ch01 §3.6.9）。 */
  ownerDb: PrismaClient;
}

/** ch01 PR-03：度量聚合活动（单活动完成采集 + 写观测 + 刷 rollup，幂等可重放）。 */
export function createMeasurementActivities({ ownerDb }: MeasurementActivityDeps) {
  return {
    async runMeasurementRollup(
      input: MeasurementRunInput,
    ): Promise<MeasurementRunResult> {
      return runMeasurementRollup(ownerDb, input);
    },
  };
}
