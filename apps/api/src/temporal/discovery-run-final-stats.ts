import { projectDeliveryStats } from '../discovery/discovery-query-diagnostics';
import { canonicalCompanyAttributesEqual } from '../discovery/canonical-company-attributes';
import { summarizeDiscoveryQueryReceipts } from '../discovery/discovery-query-receipt';

/**
 * S1: equivalent extraction of the discovery run final-stats computation, plus the
 * persisted `queryDiagnostics` authority rules.
 *
 * The receipt drift/missing checks and the FAILED receipt fill are byte-for-byte
 * the semantics that lived inline in `discovery.activities.ts`; the only addition
 * is that the diagnostics namespace always comes from the row-locked stored stats
 * and never from a workflow-supplied value.
 */
export function finalizeDiscoveryRunStats(
  storedStats: unknown,
  workflowStats: Record<string, unknown>,
  status: 'DONE' | 'PARTIAL' | 'FAILED' | 'CANCELLED',
): Record<string, unknown> {
  if (
    storedStats !== null &&
    (typeof storedStats !== 'object' || Array.isArray(storedStats))
  ) {
    throw new Error('DISCOVERY_QUERY_RECEIPT_STORE_INVALID');
  }
  const stored = (storedStats ?? {}) as Record<string, unknown>;
  const storedDerived = summarizeDiscoveryQueryReceipts(stored);
  let finalStats: Record<string, unknown> = workflowStats;
  if (status === 'FAILED') {
    // 失败的 run 以库内已落盘的收据为准：查询活动可能在落收据之后才失败（429/超时后
    // 重试耗尽），工作流侧的 perQuery 因此必然可能不完整甚至为空；此时核对必「漂移」，
    // 而拒绝写入会让 run 永远停在 RUNNING（2026-11-03 实踩）。用派生值补齐并记录。
    if (Object.keys(storedDerived.perQuery).length) {
      finalStats = {
        ...stored,
        ...workflowStats,
        ...storedDerived,
      };
    }
  } else if (Object.prototype.hasOwnProperty.call(workflowStats, 'perQuery')) {
    if (
      !canonicalCompanyAttributesEqual(
        {
          perQuery: workflowStats.perQuery,
          perSource: workflowStats.perSource,
          rawGovernance: workflowStats.rawGovernance,
        },
        storedDerived,
      )
    ) {
      throw new Error('DISCOVERY_QUERY_RECEIPT_FINALIZE_DRIFT');
    }
    finalStats = {
      ...stored,
      ...workflowStats,
      ...storedDerived,
    };
  } else if (Object.keys(storedDerived.perQuery).length) {
    throw new Error('DISCOVERY_QUERY_RECEIPT_FINALIZE_MISSING');
  }
  // The locked row is the only authority for the diagnostics namespace: keep it
  // when committed (even if it cannot be re-parsed), and never adopt a
  // workflow-injected field of the same name.
  for (const key of ['queryDiagnostics', 'queryLoss', 'directory_pilot', 'deliveryTarget', 'deliveryMode', 'mandateVersion', 'streamingDelivery',
    'streamingResumeRunId', 'streamingResumedCompanyIds', 'streamingEarlyAcceptedCompanyIds', 'streamingEarlyAcceptedRevisions',
    'streamingReusedCount', 'streamingCarriedCompanyIds', 'streamingRecallSatisfied',
    'streamingUnavailableCompanyIds', 'streamingAdditionalCompanyIds', 'streamingL1OverTechnicalLimit', 'l0_admission_snapshot']) {
    if (Object.hasOwn(stored, key)) {
      finalStats = { ...finalStats, [key]: stored[key] };
    } else if (Object.hasOwn(finalStats, key)) {
      const { [key]: _excluded, ...rest } = finalStats;
      finalStats = rest;
    }
  }
  // Wave2 contact pagination persists its continuation cursor in the locked run
  // stats. Finalization must retain it when a lease stop leaves the run PARTIAL,
  // while a completed final page clears the stored key before this function runs.
  if (Object.hasOwn(stored, 'wave2ContactContinuation')) {
    finalStats = { ...finalStats, wave2ContactContinuation: stored.wave2ContactContinuation };
  }
  return finalStats;
}

/**
 * S1: the DiscoveryRunCompleted event, memory consumers and SaaS never receive the
 * diagnostics namespace; every other stats value is unchanged.
 */
export function projectDiscoveryCompletedStats(
  stats: Record<string, unknown>,
): Record<string, unknown> {
  const { queryDiagnostics: _diagnostics, queryLoss: _loss, directory_pilot: _directoryPilot, ...rest } = stats;
  return projectDeliveryStats(rest);
}
