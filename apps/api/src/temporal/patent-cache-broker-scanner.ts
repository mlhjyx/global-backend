import type {
  PatentSearchOptions,
  RefreshScanResult,
} from "../adapters/bigquery-patents";
import type { PatentRefreshScanner } from "../adapters/patent-inventor-cache";
import type { ExecutionBroker, ToolContext } from "../tools/tool-contract";
import type { DurableExecutionReceipt } from "../durable-results/durable-execution-receipt";

/**
 * 遗留专利发明人缓存按词扫描器已在 P0 PR-1 退役封禁：
 * 保留函数签名与文件路径以兼容治理登记，不再向 ToolBroker 发起任何 google_patents.search 调用。
 */
export function createPatentCacheBrokerScanner(input: {
  readonly broker: ExecutionBroker;
  readonly accountKey: string;
  readonly onDurableReceipt?: (
    producerId: string,
    receipt: DurableExecutionReceipt,
  ) => void;
  readonly platformEgress?: ToolContext["platformEgress"];
}): PatentRefreshScanner {
  void input;
  return {
    async searchInventorsForAnchorsWithStats(
      _anchors: string[],
      _options: PatentSearchOptions,
    ): Promise<RefreshScanResult> {
      return { rows: [], bytesScanned: null, scanned: false };
    },
  };
}
