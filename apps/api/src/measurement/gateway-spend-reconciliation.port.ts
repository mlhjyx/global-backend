/**
 * Wave 4：new-api 真实人民币（¥）消费对账只读端口与可选 HTTP 适配器。
 *
 * 设计纪律：
 * - 纯端口抽象（GatewaySpendReconciliationPort），绝不在应用代码中直连第三方私有 SQLite；
 * - 未配置 `NEW_API_RECONCILIATION_URL` 时优雅返回 `source: 'unconfigured'`；
 * - 配置后以 5 秒有界超时与 64 KiB 响应体上限发起只读 GET；故障时降级 `source: 'error'`，
 *   绝不抛错阻断三账对账接口，绝不泄露任何 Bearer Token 或 URL 凭据。
 */

import { Inject, Injectable, Optional } from '@nestjs/common';
import {
  formatCny,
  MICROUSD_PER_USD_SCALE,
  microusdToCny,
  roundCny,
} from '../common/cny-currency';

export const GATEWAY_SPEND_RECONCILIATION_PORT = Symbol('GATEWAY_SPEND_RECONCILIATION_PORT');
export const GATEWAY_SPEND_ADAPTER_OPTIONS = Symbol('GATEWAY_SPEND_ADAPTER_OPTIONS');
export const DEFAULT_GATEWAY_RECONCILIATION_TIMEOUT_MS = 5_000;
export const DEFAULT_NEW_API_QUOTA_PER_USD = 500_000;
export const DEFAULT_DRIFT_THRESHOLD_PCT = 15;
const MAX_RECONCILIATION_BODY_BYTES = 64 * 1024;

export type GatewayReconciliationSource = 'live' | 'unconfigured' | 'error';

export interface GatewaySpendQuery {
  readonly workspaceId: string;
  readonly from: string | null;
  readonly to: string | null;
  readonly fxRateCnyPerUsd: number;
}

export interface GatewaySpendResult {
  readonly source: GatewayReconciliationSource;
  readonly actualCostMicrousd: number | null;
  readonly actualCostCny: number | null;
  readonly note: string;
}

export interface GatewaySpendReconciliationPort {
  fetchActualSpend(query: GatewaySpendQuery): Promise<GatewaySpendResult>;
}

export type ReconciliationFetch = (
  input: string | URL,
  init?: RequestInit,
) => Promise<Response>;

export interface GatewayVarianceComputation {
  readonly varianceCny: number | null;
  readonly variancePct: number | null;
  readonly driftThresholdPct: number;
  readonly driftAlert: boolean;
  readonly driftAlertReason: string | null;
}

/** 计算引擎 ai_trace 人民币成本与网关实际人民币成本的偏差与 >15% 漂移告警。 */
export function computeGatewayVariance(input: {
  aiTraceCostCny: number;
  gatewaySource: GatewayReconciliationSource;
  gatewayActualCostCny: number | null;
  driftThresholdPct?: number;
}): GatewayVarianceComputation {
  const threshold = input.driftThresholdPct ?? DEFAULT_DRIFT_THRESHOLD_PCT;
  if (input.gatewaySource !== 'live' || input.gatewayActualCostCny === null) {
    return {
      varianceCny: null,
      variancePct: null,
      driftThresholdPct: threshold,
      driftAlert: false,
      driftAlertReason: null,
    };
  }
  const varianceCny = roundCny(input.aiTraceCostCny - input.gatewayActualCostCny, 4);
  let variancePct: number;
  if (input.gatewayActualCostCny > 0) {
    variancePct =
      Math.round(((input.aiTraceCostCny - input.gatewayActualCostCny) / input.gatewayActualCostCny) * 10_000) /
      100;
  } else if (input.aiTraceCostCny > 0) {
    variancePct = 100;
  } else {
    variancePct = 0;
  }
  const driftAlert = Math.abs(variancePct) > threshold;
  const driftAlertReason = driftAlert
    ? `引擎记录（${formatCny(input.aiTraceCostCny, 4)}）与网关实耗（${formatCny(input.gatewayActualCostCny, 4)}）偏差 ${variancePct > 0 ? '+' : ''}${variancePct.toFixed(2)}%，超过 ${threshold}% 阈值，请先核查模型单价表与网关倍率。`
    : null;
  return {
    varianceCny,
    variancePct,
    driftThresholdPct: threshold,
    driftAlert,
    driftAlertReason,
  };
}

function parseNonNegativeFinite(value: unknown): number | null {
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value;
  if (typeof value === 'string' && value.trim()) {
    const parsed = Number(value.trim());
    if (Number.isFinite(parsed) && parsed >= 0) return parsed;
  }
  return null;
}

/** 解析受批准网关对账接口的 JSON 负载（支持 actualCostCny / actualCostMicrousd / quota）。 */
export function parseGatewayReconciliationPayload(
  raw: unknown,
  fxRateCnyPerUsd: number,
): { actualCostMicrousd: number; actualCostCny: number } | null {
  if (!raw || typeof raw !== 'object') return null;
  const root = raw as Record<string, unknown>;
  const body =
    root.data && typeof root.data === 'object' ? (root.data as Record<string, unknown>) : root;

  const microusd =
    parseNonNegativeFinite(body.actualCostMicrousd) ??
    parseNonNegativeFinite(body.actual_cost_microusd);
  if (microusd !== null) {
    const roundedMicro = Math.round(microusd);
    return {
      actualCostMicrousd: roundedMicro,
      actualCostCny: microusdToCny(roundedMicro, fxRateCnyPerUsd, 4),
    };
  }

  const cny =
    parseNonNegativeFinite(body.actualCostCny) ??
    parseNonNegativeFinite(body.actual_cost_cny);
  if (cny !== null) {
    const safeCny = roundCny(cny, 4);
    const derivedMicro =
      fxRateCnyPerUsd > 0 ? Math.round((safeCny / fxRateCnyPerUsd) * MICROUSD_PER_USD_SCALE) : 0;
    return {
      actualCostMicrousd: derivedMicro,
      actualCostCny: safeCny,
    };
  }

  const quota = parseNonNegativeFinite(body.quota) ?? parseNonNegativeFinite(body.total_quota);
  if (quota !== null) {
    const quotaPerUsd =
      parseNonNegativeFinite(body.quotaPerUsd) ??
      parseNonNegativeFinite(body.quota_per_usd) ??
      DEFAULT_NEW_API_QUOTA_PER_USD;
    if (quotaPerUsd <= 0) return null;
    const derivedMicro = Math.round((quota / quotaPerUsd) * MICROUSD_PER_USD_SCALE);
    return {
      actualCostMicrousd: derivedMicro,
      actualCostCny: microusdToCny(derivedMicro, fxRateCnyPerUsd, 4),
    };
  }

  return null;
}

async function readBoundedResponseText(
  response: Response,
  maxBytes: number,
): Promise<string> {
  if (!response.body) {
    return (await response.text()).slice(0, maxBytes);
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (total < maxBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      const remaining = maxBytes - total;
      chunks.push(value.byteLength > remaining ? value.subarray(0, remaining) : value);
      total += Math.min(value.byteLength, remaining);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  return Buffer.concat(chunks.map((c) => Buffer.from(c))).toString('utf8');
}

function validateEndpointUrl(raw: string | undefined): URL | null {
  const trimmed = raw?.trim();
  if (!trimmed) return null;
  try {
    const url = new URL(trimmed);
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null;
    if (url.username || url.password) return null;
    return url;
  } catch {
    return null;
  }
}

@Injectable()
export class HttpGatewaySpendReconciliationAdapter implements GatewaySpendReconciliationPort {
  private readonly env: NodeJS.ProcessEnv;
  private readonly fetchImpl: ReconciliationFetch;

  constructor(
    @Optional()
    @Inject(GATEWAY_SPEND_ADAPTER_OPTIONS)
    options?: { env?: NodeJS.ProcessEnv; fetchImpl?: ReconciliationFetch },
  ) {
    this.env = options?.env ?? process.env;
    this.fetchImpl = options?.fetchImpl ?? fetch;
  }

  async fetchActualSpend(query: GatewaySpendQuery): Promise<GatewaySpendResult> {
    const rawUrl = this.env.NEW_API_RECONCILIATION_URL?.trim();
    if (!rawUrl) {
      return {
        source: 'unconfigured',
        actualCostMicrousd: null,
        actualCostCny: null,
        note: '未配置 NEW_API_RECONCILIATION_URL 网关只读对账接口，当前仅展示引擎三账（人民币口径）。',
      };
    }

    const endpoint = validateEndpointUrl(rawUrl);
    if (!endpoint) {
      return {
        source: 'error',
        actualCostMicrousd: null,
        actualCostCny: null,
        note: 'NEW_API_RECONCILIATION_URL 地址格式无效（已安全降级，不影响三账查询）。',
      };
    }

    endpoint.searchParams.set('workspaceId', query.workspaceId);
    if (query.from) endpoint.searchParams.set('from', query.from);
    if (query.to) endpoint.searchParams.set('to', query.to);

    const token = this.env.NEW_API_RECONCILIATION_TOKEN?.trim() || null;
    const timeoutRaw = Number.parseInt(this.env.NEW_API_RECONCILIATION_TIMEOUT_MS ?? '', 10);
    const timeoutMs =
      Number.isInteger(timeoutRaw) && timeoutRaw >= 500 && timeoutRaw <= 10_000
        ? timeoutRaw
        : DEFAULT_GATEWAY_RECONCILIATION_TIMEOUT_MS;

    let response: Response;
    try {
      response = await this.fetchImpl(endpoint.toString(), {
        method: 'GET',
        redirect: 'error',
        headers: {
          accept: 'application/json',
          ...(token ? { authorization: `Bearer ${token}` } : {}),
        },
        signal: AbortSignal.timeout(timeoutMs),
      });
    } catch {
      return {
        source: 'error',
        actualCostMicrousd: null,
        actualCostCny: null,
        note: '网关只读对账接口请求超时或不可达（已安全降级，不影响三账查询）。',
      };
    }

    if (!response.ok) {
      return {
        source: 'error',
        actualCostMicrousd: null,
        actualCostCny: null,
        note: `网关只读对账接口返回 HTTP ${response.status}（已安全降级，不影响三账查询）。`,
      };
    }

    let rawJson: unknown;
    try {
      const text = await readBoundedResponseText(response, MAX_RECONCILIATION_BODY_BYTES);
      rawJson = text.trim() ? JSON.parse(text) : null;
    } catch {
      rawJson = null;
    }

    const parsed = parseGatewayReconciliationPayload(rawJson, query.fxRateCnyPerUsd);
    if (!parsed) {
      return {
        source: 'error',
        actualCostMicrousd: null,
        actualCostCny: null,
        note: '网关只读对账响应格式异常（已安全降级，不影响三账查询）。',
      };
    }

    return {
      source: 'live',
      actualCostMicrousd: parsed.actualCostMicrousd,
      actualCostCny: parsed.actualCostCny,
      note: `已实时拉取 new-api 只读消费对账数据（实际耗费 ${formatCny(parsed.actualCostCny, 4)}）。`,
    };
  }
}
