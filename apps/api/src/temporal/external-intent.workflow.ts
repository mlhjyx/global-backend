import { proxyActivities } from '@temporalio/workflow';
import type { ExternalIntentActivities, ExternalIntentIcpResult, ExternalIntentRecomputeSummary, LiveProviderState, ResolvedIntentTarget } from './external-intent.activities';

const acts = proxyActivities<ExternalIntentActivities>({
  startToCloseTimeout: '30 minutes',
  retry: { maximumAttempts: 2 },
});

export interface ExternalIntentSweepResult {
  swept: number;
  recompute?: ExternalIntentRecomputeSummary; // 过期后 intent 复算收敛统计（#56 P2）
  tenderCompaniesTouched: number;
  tenderEvents: number;
  clearanceCompaniesTouched: number;
  clearanceEvents: number;
  samCompaniesTouched: number;
  samEvents: number;
  results: ExternalIntentIcpResult[];
}

/** 每批刷新来源开关，控制读入租户投影的共享信号。 */
const LIVE_REFRESH_EVERY = 25;

export async function externalIntentSweepWorkflow(
  input?: { limit?: number; liveRefreshEvery?: number },
): Promise<ExternalIntentSweepResult> {
  // 默认不传 limit → 枚举全部 ACTIVE ICP（无静默截断/不饿死旧 ICP）；调用方可显式传 limit 做有界跑。
  const { targets, tedEnabled, openfdaEnabled, samgovEnabled } = await acts.listExternalIntentTargets(
    input?.limit ? { limit: input.limit } : {},
  );

  const agg: ExternalIntentSweepResult = {
    swept: 0, tenderCompaniesTouched: 0, tenderEvents: 0, clearanceCompaniesTouched: 0, clearanceEvents: 0, samCompaniesTouched: 0, samEvents: 0, results: [],
  };
  if (!tedEnabled && !openfdaEnabled && !samgovEnabled) return agg; // 三 provider 全停 → 不跑

  // 逐 ICP 确定性解析（零出网）；单 ICP 解析失败记录后继续。
  const resolved: ResolvedIntentTarget[] = [];
  for (const t of targets) {
    try {
      resolved.push(await acts.resolveExternalIntentTarget(t));
    } catch (err) {
      resolved.push({ ...t, cpvCodes: [], buyerCountries: [], fdaProductCodes: [], naicsCodes: [], error: String(err).slice(0, 200) });
    }
  }

  // 从仍有效的共享信号重建租户投影，清除已过期的派生属性。
  try {
    agg.recompute = await acts.recomputeExpiredIntent({ targets: resolved });
  } catch (err) {
    agg.recompute = { workspacesRecomputed: 0, companiesRebuilt: 0, companiesCleared: 0, truncated: 0, error: String(err).slice(0, 200) };
  }

  const refreshEvery = Math.max(1, input?.liveRefreshEvery ?? LIVE_REFRESH_EVERY);
  let live: LiveProviderState | undefined;
  for (let i = 0; i < resolved.length; i++) {
    const t = resolved[i];
    if (i % refreshEvery === 0) {
      try {
        live = await acts.liveProviderState();
      } catch {
        live = undefined;
      }
    }
    let r: ExternalIntentIcpResult;
    try {
      r = await acts.projectExternalIntentForIcp({ ...t, tedEnabled, openfdaEnabled, samgovEnabled, live });
    } catch (err) {
      r = { workspaceId: t.workspaceId, icpId: t.icpId, cpvCodes: 0, fdaProductCodes: 0, naicsCodes: 0, error: String(err).slice(0, 200) };
    }
    agg.results.push(r);
    agg.swept += 1;
    agg.tenderCompaniesTouched += r.tenders?.companiesTouched ?? 0;
    agg.tenderEvents += r.tenders?.eventsProjected ?? 0;
    agg.clearanceCompaniesTouched += r.clearances?.companiesTouched ?? 0;
    agg.clearanceEvents += r.clearances?.eventsProjected ?? 0;
    agg.samCompaniesTouched += r.sourcesSought?.companiesTouched ?? 0;
    agg.samEvents += r.sourcesSought?.eventsProjected ?? 0;
  }
  return agg;
}
