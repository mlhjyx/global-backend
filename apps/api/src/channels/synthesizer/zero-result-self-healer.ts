import { randomUUID } from 'node:crypto';
import type { ChannelManifestDocument } from '@global/contracts';
import {
  DEFAULT_ZERO_RESULT_DEGRADE_THRESHOLD,
  transitionChannelLifecycle,
  type ChannelLifecycleState,
  type ProbeGateReport,
} from '../channel-lifecycle';
import type { ChannelPolicyRow } from '../channel-source-policy';
import { manifestSha256, resolveManifestDriver } from '../connector/channel-manifest';
import type {
  HtmlDirectoryManifestSynthesizer,
  SynthesizedHtmlManifestResult,
} from './html-directory-synthesizer';

export interface CrawlRunOutcomeObservation {
  readonly recordsFound: number;
  readonly pagesFetched: number;
  /** 网络超时 / 5xx / 熔断属于瞬态上游故障，不误判为页面改版掉零。 */
  readonly transientTransportFailure?: boolean;
  readonly observedAt?: Date;
}

export interface ZeroResultDetectionVerdict {
  readonly nextState: ChannelLifecycleState;
  readonly zeroResultStreak: number;
  readonly degraded: boolean;
  readonly shouldTriggerSelfHealing: boolean;
  readonly reason: string | null;
}

/**
 * 连续零结果改版检测器：
 *  - 仅作用于 `ACTIVE` 态的 `html_directory` 渠道；
 *  - 抓取成功返回页面（`pagesFetched > 0` 且无网络瞬态故障）但 `recordsFound === 0` 时累加连击；
 *  - 达到阈值（默认连续 2 轮）后自动降级 `ACTIVE -> DEGRADED` 并请求有界自愈重合成。
 */
export function evaluateZeroResultObservation(input: {
  readonly manifest: ChannelManifestDocument;
  readonly lifecycle: ChannelLifecycleState;
  readonly observation: CrawlRunOutcomeObservation;
}): ZeroResultDetectionVerdict {
  const { manifest, lifecycle, observation } = input;
  const now = observation.observedAt ?? new Date();
  if (resolveManifestDriver(manifest) !== 'html_directory') {
    return {
      nextState: lifecycle,
      zeroResultStreak: lifecycle.zeroResultStreak,
      degraded: false,
      shouldTriggerSelfHealing: false,
      reason: null,
    };
  }
  if (observation.transientTransportFailure) {
    return {
      nextState: lifecycle,
      zeroResultStreak: lifecycle.zeroResultStreak,
      degraded: false,
      shouldTriggerSelfHealing: false,
      reason: 'TRANSIENT_TRANSPORT_FAILURE_IGNORED',
    };
  }
  if (observation.recordsFound > 0) {
    const reset: ChannelLifecycleState = {
      ...lifecycle,
      zeroResultStreak: 0,
      updatedAt: now.toISOString(),
    };
    return {
      nextState: reset,
      zeroResultStreak: 0,
      degraded: false,
      shouldTriggerSelfHealing: false,
      reason: null,
    };
  }
  if (observation.pagesFetched <= 0) {
    return {
      nextState: lifecycle,
      zeroResultStreak: lifecycle.zeroResultStreak,
      degraded: false,
      shouldTriggerSelfHealing: false,
      reason: 'NO_PAGES_FETCHED',
    };
  }

  const threshold =
    manifest.lifecycle?.zeroResultDegradeThreshold ?? DEFAULT_ZERO_RESULT_DEGRADE_THRESHOLD;
  const streak = lifecycle.zeroResultStreak + 1;
  const withStreak: ChannelLifecycleState = {
    ...lifecycle,
    zeroResultStreak: streak,
    updatedAt: now.toISOString(),
  };

  if (lifecycle.stage === 'ACTIVE' && streak >= threshold) {
    const degradedState = transitionChannelLifecycle(withStreak, 'DEGRADED', {
      reason: `CONSECUTIVE_ZERO_RESULTS:${streak}`,
      now,
    });
    return {
      nextState: degradedState,
      zeroResultStreak: streak,
      degraded: true,
      shouldTriggerSelfHealing: true,
      reason: `CONSECUTIVE_ZERO_RESULTS:${streak}`,
    };
  }

  return {
    nextState: withStreak,
    zeroResultStreak: streak,
    degraded: false,
    shouldTriggerSelfHealing: false,
    reason: null,
  };
}

export interface SelfHealingProposal {
  readonly proposalId: string;
  readonly channelId: string;
  readonly previousManifestSha256: string;
  readonly candidateManifest: ChannelManifestDocument | null;
  readonly candidateManifestSha256: string | null;
  readonly probeReport: ProbeGateReport | null;
  readonly status: 'AWAITING_OPS_APPROVAL' | 'PROPOSAL_FAILED' | 'RATE_LIMITED';
  /** 硬性红线：自愈提案永不自动激活，必须过 PROBE 且经 Ops 显式审批。 */
  readonly autoActivated: false;
  readonly requiresOpsApproval: true;
  readonly modelCallsUsed: number;
  readonly rejectionReasons: readonly string[];
  readonly createdAt: string;
}

export interface SelfHealingBudgetTracker {
  readonly recentProposalTimestampsMs: readonly number[];
  readonly maxProposalsPerWindow: number;
  readonly windowMs: number;
}

export interface SelfHealingRunInput {
  readonly channelId: string;
  readonly channelSlug: string;
  readonly directoryUrl: string;
  readonly currentManifest: ChannelManifestDocument;
  readonly lifecycle: ChannelLifecycleState;
  readonly fetchSampleHtml: (url: string) => Promise<string>;
  readonly sourcePolicies?: readonly ChannelPolicyRow[];
  readonly robotsAllowed?: boolean;
  readonly budget?: SelfHealingBudgetTracker;
  readonly minProbeRecords?: number;
  readonly now?: Date;
}

export interface SelfHealingRunResult {
  readonly nextState: ChannelLifecycleState;
  readonly proposal: SelfHealingProposal;
  readonly updatedProposalTimestampsMs: readonly number[];
}

const DEFAULT_WINDOW_MS = 24 * 60 * 60 * 1000;
const DEFAULT_MAX_PROPOSALS_PER_WINDOW = 2;

/**
 * 零结果自愈编排器：
 *   - 仅处理已处于 `DEGRADED` 的 `html_directory` 渠道；
 *   - 施加时间窗提案上限防无限重合成烧钱；
 *   - 跃迁 `DEGRADED -> SELF_HEALING`，抓 1 份样本页做单次 AI 重合成 + PROBE 门禁；
 *   - 产出待审提案（`autoActivated: false`），绝不绕过 PROBE 与 Ops 审批自动上线。
 */
export class ZeroResultSelfHealer {
  constructor(private readonly synthesizer: HtmlDirectoryManifestSynthesizer) {}

  async proposeHealing(input: SelfHealingRunInput): Promise<SelfHealingRunResult> {
    const now = input.now ?? new Date();
    const nowMs = now.getTime();
    const prevSha = manifestSha256(input.currentManifest);
    const windowMs = input.budget?.windowMs ?? DEFAULT_WINDOW_MS;
    const maxProposals = input.budget?.maxProposalsPerWindow ?? DEFAULT_MAX_PROPOSALS_PER_WINDOW;
    const activeTimestamps = (input.budget?.recentProposalTimestampsMs ?? []).filter(
      (ts) => nowMs - ts < windowMs,
    );

    if (input.lifecycle.stage !== 'DEGRADED') {
      throw new Error(`SELF_HEALING_REQUIRES_DEGRADED_STAGE:${input.lifecycle.stage}`);
    }
    if (activeTimestamps.length >= maxProposals) {
      return {
        nextState: input.lifecycle,
        updatedProposalTimestampsMs: activeTimestamps,
        proposal: {
          proposalId: randomUUID(),
          channelId: input.channelId,
          previousManifestSha256: prevSha,
          candidateManifest: null,
          candidateManifestSha256: null,
          probeReport: null,
          status: 'RATE_LIMITED',
          autoActivated: false,
          requiresOpsApproval: true,
          modelCallsUsed: 0,
          rejectionReasons: ['SELF_HEALING_WINDOW_BUDGET_EXHAUSTED'],
          createdAt: now.toISOString(),
        },
      };
    }

    const healingState = transitionChannelLifecycle(input.lifecycle, 'SELF_HEALING', {
      reason: 'RE_SYNTHESIS_IN_PROGRESS',
      now,
    });
    const sampleHtml = await input.fetchSampleHtml(input.directoryUrl);
    const gov = input.currentManifest.governance ?? {
      license: 'unspecified',
      tosUrl: input.directoryUrl,
      robotsPolicy: 'A' as const,
    };
    const synthesized: SynthesizedHtmlManifestResult = await this.synthesizer.synthesize({
      directoryUrl: input.directoryUrl,
      sampleHtml,
      channelName: input.currentManifest.meta.name,
      channelSlug: input.channelSlug,
      category: input.currentManifest.meta.category,
      defaultCountry: input.currentManifest.htmlDirectory?.defaultCountry,
      defaultIndustry: input.currentManifest.htmlDirectory?.defaultIndustry,
      excludeSelfDomains: input.currentManifest.htmlDirectory?.excludeSelfDomains,
      governance: {
        license: gov.license,
        tosUrl: gov.tosUrl,
        robotsPolicy: gov.robotsPolicy,
      },
      sourcePolicies: input.sourcePolicies,
      robotsAllowed: input.robotsAllowed,
      minProbeRecords: input.minProbeRecords ?? 1,
      now,
    });

    const updatedTimestamps = [...activeTimestamps, nowMs];
    if (synthesized.status === 'PROBE_PASSED' && synthesized.manifest && synthesized.probeReport) {
      const probedState = transitionChannelLifecycle(healingState, 'PROBE', {
        manifestSha256: synthesized.manifestSha256,
        probeReport: synthesized.probeReport,
        now,
      });
      return {
        nextState: probedState,
        updatedProposalTimestampsMs: updatedTimestamps,
        proposal: {
          proposalId: randomUUID(),
          channelId: input.channelId,
          previousManifestSha256: prevSha,
          candidateManifest: synthesized.manifest,
          candidateManifestSha256: synthesized.manifestSha256,
          probeReport: synthesized.probeReport,
          status: 'AWAITING_OPS_APPROVAL',
          autoActivated: false,
          requiresOpsApproval: true,
          modelCallsUsed: synthesized.modelCallsUsed,
          rejectionReasons: [],
          createdAt: now.toISOString(),
        },
      };
    }

    return {
      nextState: healingState,
      updatedProposalTimestampsMs: updatedTimestamps,
      proposal: {
        proposalId: randomUUID(),
        channelId: input.channelId,
        previousManifestSha256: prevSha,
        candidateManifest: synthesized.manifest,
        candidateManifestSha256: synthesized.manifestSha256,
        probeReport: synthesized.probeReport,
        status: 'PROPOSAL_FAILED',
        autoActivated: false,
        requiresOpsApproval: true,
        modelCallsUsed: synthesized.modelCallsUsed,
        rejectionReasons: synthesized.rejectionReasons,
        createdAt: now.toISOString(),
      },
    };
  }
}

/**
 * 人工 Ops 审批准入自愈提案：必须持有 `PROBE_PASSED` 报告且提供审批人标识，
 * 经 `PROBE -> CANARY`（若 `canaryPassed` 则可进一步到 `ACTIVE`）受控恢复。
 */
export function approveSelfHealingProposal(input: {
  readonly lifecycle: ChannelLifecycleState;
  readonly proposal: SelfHealingProposal;
  readonly opsApprovedBy: string;
  readonly canaryPassed?: boolean;
  readonly now?: Date;
}): ChannelLifecycleState {
  if (input.proposal.status !== 'AWAITING_OPS_APPROVAL' || !input.proposal.probeReport?.passed) {
    throw new Error('SELF_HEALING_PROPOSAL_NOT_PROBE_PASSED');
  }
  if (!input.opsApprovedBy.trim()) {
    throw new Error('SELF_HEALING_OPS_APPROVER_REQUIRED');
  }
  const canary = transitionChannelLifecycle(input.lifecycle, 'CANARY', {
    manifestSha256: input.proposal.candidateManifestSha256,
    probeReport: input.proposal.probeReport,
    canaryPassed: input.canaryPassed ?? false,
    now: input.now,
  });
  if (input.canaryPassed) {
    return transitionChannelLifecycle(canary, 'ACTIVE', {
      canaryPassed: true,
      opsApprovedBy: input.opsApprovedBy,
      now: input.now,
    });
  }
  return canary;
}
