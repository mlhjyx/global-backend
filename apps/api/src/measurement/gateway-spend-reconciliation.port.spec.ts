import { describe, expect, it, vi } from 'vitest';
import {
  computeGatewayVariance,
  HttpGatewaySpendReconciliationAdapter,
  parseGatewayReconciliationPayload,
} from './gateway-spend-reconciliation.port';

function jsonRes(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

describe('gateway-spend-reconciliation.port', () => {
  it('returns unconfigured cleanly without network I/O when NEW_API_RECONCILIATION_URL is absent', async () => {
    const fetchImpl = vi.fn();
    const adapter = new HttpGatewaySpendReconciliationAdapter({ env: {}, fetchImpl });
    const res = await adapter.fetchActualSpend({
      workspaceId: '00000000-0000-4000-8000-000000000001',
      from: '2026-11-01',
      to: '2026-11-29',
      fxRateCnyPerUsd: 7.3,
    });
    expect(res.source).toBe('unconfigured');
    expect(res.actualCostCny).toBeNull();
    expect(res.actualCostMicrousd).toBeNull();
    expect(res.note).not.toContain('$');
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it('parses live new-api reconciliation responses (actualCostCny, actualCostMicrousd, and quota) without leaking tokens', async () => {
    expect(parseGatewayReconciliationPayload({ actualCostCny: 1.825 }, 7.3)).toEqual({
      actualCostMicrousd: 250_000,
      actualCostCny: 1.825,
    });
    expect(parseGatewayReconciliationPayload({ data: { actualCostMicrousd: 1_000_000 } }, 7.3)).toEqual({
      actualCostMicrousd: 1_000_000,
      actualCostCny: 7.3,
    });
    // 7,959 quota / 500,000 quota per USD = $0.015918 = 15,918 microusd -> ¥0.1162 (@ 7.3)
    expect(parseGatewayReconciliationPayload({ quota: 7_959 }, 7.3)).toEqual({
      actualCostMicrousd: 15_918,
      actualCostCny: 0.1162,
    });

    const fetchImpl = vi.fn().mockResolvedValueOnce(jsonRes({ data: { quota: 7_959 } }));
    const adapter = new HttpGatewaySpendReconciliationAdapter({
      env: {
        NEW_API_RECONCILIATION_URL: 'http://gateway.local/spend',
        NEW_API_RECONCILIATION_TOKEN: 'demo-token',
      },
      fetchImpl,
    });
    const res = await adapter.fetchActualSpend({
      workspaceId: '00000000-0000-4000-8000-000000000001',
      from: '2026-11-29',
      to: '2026-11-29',
      fxRateCnyPerUsd: 7.3,
    });
    expect(res.source).toBe('live');
    expect(res.actualCostCny).toBe(0.1162);
    expect(res.actualCostMicrousd).toBe(15_918);
    expect(res.note).toContain('¥0.1162');
    expect(res.note).not.toContain('$');
    expect(JSON.stringify(res)).not.toContain('demo-token');
  });

  it('degrades gracefully on invalid URL, HTTP error, timeout, or malformed JSON', async () => {
    const badUrl = new HttpGatewaySpendReconciliationAdapter({
      env: { NEW_API_RECONCILIATION_URL: 'ftp://evil.example/reconcile' },
      fetchImpl: vi.fn(),
    });
    expect(
      (
        await badUrl.fetchActualSpend({
          workspaceId: '00000000-0000-4000-8000-000000000001',
          from: null,
          to: null,
          fxRateCnyPerUsd: 7.3,
        })
      ).source,
    ).toBe('error');

    const http503 = new HttpGatewaySpendReconciliationAdapter({
      env: { NEW_API_RECONCILIATION_URL: 'http://reconciler:3099/spend' },
      fetchImpl: vi.fn().mockResolvedValueOnce(new Response('down', { status: 503 })),
    });
    expect(
      (
        await http503.fetchActualSpend({
          workspaceId: '00000000-0000-4000-8000-000000000001',
          from: null,
          to: null,
          fxRateCnyPerUsd: 7.3,
        })
      ).source,
    ).toBe('error');

    const timeoutAdapter = new HttpGatewaySpendReconciliationAdapter({
      env: { NEW_API_RECONCILIATION_URL: 'http://reconciler:3099/spend' },
      fetchImpl: vi.fn().mockRejectedValueOnce(new Error('timeout')),
    });
    expect(
      (
        await timeoutAdapter.fetchActualSpend({
          workspaceId: '00000000-0000-4000-8000-000000000001',
          from: null,
          to: null,
          fxRateCnyPerUsd: 7.3,
        })
      ).source,
    ).toBe('error');
  });

  it('flags driftAlert strictly when |variancePct| > 15% and formats reason in RMB ¥', () => {
    // 5% drift -> OK
    const ok = computeGatewayVariance({
      aiTraceCostCny: 0.122,
      gatewaySource: 'live',
      gatewayActualCostCny: 0.1162,
    });
    expect(ok.variancePct).toBeCloseTo(4.99, 1);
    expect(ok.driftAlert).toBe(false);
    expect(ok.driftAlertReason).toBeNull();

    // +25% drift -> ALERT
    const high = computeGatewayVariance({
      aiTraceCostCny: 1.25,
      gatewaySource: 'live',
      gatewayActualCostCny: 1.0,
    });
    expect(high.varianceCny).toBe(0.25);
    expect(high.variancePct).toBe(25);
    expect(high.driftAlert).toBe(true);
    expect(high.driftAlertReason).toContain('¥1.2500');
    expect(high.driftAlertReason).not.toContain('$');

    // -20% drift -> ALERT
    const low = computeGatewayVariance({
      aiTraceCostCny: 0.8,
      gatewaySource: 'live',
      gatewayActualCostCny: 1.0,
    });
    expect(low.variancePct).toBe(-20);
    expect(low.driftAlert).toBe(true);

    // Unconfigured -> null variance & false alert
    const unconf = computeGatewayVariance({
      aiTraceCostCny: 10,
      gatewaySource: 'unconfigured',
      gatewayActualCostCny: null,
    });
    expect(unconf.varianceCny).toBeNull();
    expect(unconf.variancePct).toBeNull();
    expect(unconf.driftAlert).toBe(false);
  });
});
