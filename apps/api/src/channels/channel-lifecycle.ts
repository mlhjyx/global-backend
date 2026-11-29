import type {
  ChannelLifecycleStage,
  ChannelManifestDocument,
} from '@global/contracts';
import {
  evaluateChannelSourcePolicyGate,
  type ChannelPolicyRow,
  type ChannelPolicyViolation,
} from './channel-source-policy';
import {
  deriveAllowedHosts,
  manifestSha256,
  parseChannelManifest,
  resolveManifestDriver,
} from './connector/channel-manifest';
import { computeEnvelopeCompleteness } from './drivers/html-directory.driver';
import {
  inspectEnvelopeForPii,
  type PiiViolation,
  type RawEntityEnvelope,
} from './drivers/raw-entity-envelope';

export const DEFAULT_PROBE_MIN_RECORDS = 5;
export const DEFAULT_PROBE_MIN_COMPLETENESS = 0.6;
export const DEFAULT_ZERO_RESULT_DEGRADE_THRESHOLD = 2;

export const ALLOWED_LIFECYCLE_TRANSITIONS: Readonly<
  Record<ChannelLifecycleStage, readonly ChannelLifecycleStage[]>
> = Object.freeze({
  DRAFT: ['PROBE'],
  PROBE: ['CANARY', 'DRAFT'],
  CANARY: ['ACTIVE', 'DEGRADED', 'DRAFT'],
  ACTIVE: ['DEGRADED', 'DRAFT'],
  DEGRADED: ['SELF_HEALING', 'PROBE', 'DRAFT'],
  SELF_HEALING: ['PROBE', 'DRAFT'],
});

export type ProbeFailureCode =
  | 'PROBE_GOVERNANCE_INCOMPLETE'
  | 'PROBE_ROBOTS_DISALLOWED'
  | 'PROBE_SOURCE_POLICY_VIOLATION'
  | 'PROBE_PERSONAL_DATA_FORBIDDEN'
  | 'PROBE_INSUFFICIENT_RECORDS'
  | 'PROBE_COMPLETENESS_TOO_LOW'
  | 'PROBE_PII_VIOLATION';

export interface ProbeGateInput {
  readonly manifest: ChannelManifestDocument;
  readonly envelopes: readonly RawEntityEnvelope[];
  /** 可选：原始待检样本或抽样过程中发现的 PII 违规，用于 fail-closed 拦截。 */
  readonly extraPiiViolations?: readonly PiiViolation[];
  readonly rawSamplesToAudit?: readonly unknown[];
  readonly sourcePolicies?: readonly ChannelPolicyRow[];
  readonly robotsAllowed?: boolean;
  /** 默认 5（完整 PROBE 门禁）；AI 单页合成初检可显式传 1（仍会标注 meetsFiveRecordQuota）。 */
  readonly minRecords?: number;
  readonly minCompletenessScore?: number;
  readonly now?: Date;
}

export interface ProbeGateReport {
  readonly passed: boolean;
  readonly manifestSha256: string;
  readonly sampledCount: number;
  readonly totalExtractedCount: number;
  readonly requiredMinRecords: number;
  readonly meetsFiveRecordQuota: boolean;
  readonly completenessScore: number;
  readonly requiredMinCompleteness: number;
  readonly fieldFillRates: Readonly<Record<string, number>>;
  readonly robotsCompliant: boolean;
  readonly policyViolations: readonly ChannelPolicyViolation[];
  readonly piiViolations: readonly PiiViolation[];
  readonly failureCodes: readonly ProbeFailureCode[];
  readonly evaluatedAt: string;
}

function checkGovernanceAndRobots(
  manifest: ChannelManifestDocument,
  sourcePolicies: readonly ChannelPolicyRow[],
  robotsAllowed: boolean | undefined,
): {
  readonly robotsCompliant: boolean;
  readonly policyViolations: readonly ChannelPolicyViolation[];
  readonly failureCodes: ProbeFailureCode[];
} {
  const failureCodes: ProbeFailureCode[] = [];
  const driver = resolveManifestDriver(manifest);
  const gov = manifest.governance;
  const hasCoreGov = Boolean(gov?.license?.trim() && gov?.tosUrl?.trim() && gov?.robotsPolicy);
  if (!hasCoreGov || gov?.robotsPolicy === 'C') {
    failureCodes.push('PROBE_GOVERNANCE_INCOMPLETE');
  }
  if (gov?.personalData === true) {
    failureCodes.push('PROBE_PERSONAL_DATA_FORBIDDEN');
  }
  const requiresCrawlAllow = driver === 'html_directory';
  const robotsCompliant =
    robotsAllowed !== false &&
    gov?.robotsPolicy !== 'C' &&
    (!requiresCrawlAllow || gov?.robotsPolicy === 'A');
  if (!robotsCompliant) {
    failureCodes.push('PROBE_ROBOTS_DISALLOWED');
  }
  const mode = driver === 'html_directory' ? 'crawl' : 'api';
  const hosts = deriveAllowedHosts(manifest);
  const policyViolations = evaluateChannelSourcePolicyGate({
    mode,
    hosts,
    policies: sourcePolicies,
  });
  if (policyViolations.length > 0) {
    failureCodes.push('PROBE_SOURCE_POLICY_VIOLATION');
  }
  return { robotsCompliant, policyViolations, failureCodes };
}

function collectProbePiiViolations(
  sampled: readonly RawEntityEnvelope[],
  rawSamplesToAudit: readonly unknown[] | undefined,
  extra: readonly PiiViolation[] | undefined,
): PiiViolation[] {
  const violations: PiiViolation[] = [...(extra ?? [])];
  sampled.forEach((env, idx) => {
    inspectEnvelopeForPii(env, `envelopes[${idx}]`, violations);
  });
  (rawSamplesToAudit ?? []).slice(0, 5).forEach((raw, idx) => {
    inspectEnvelopeForPii(raw, `rawSamples[${idx}]`, violations);
  });
  return violations;
}

/**
 * 自动化 `PROBE` 准入门禁（晋级 CANARY/ACTIVE 前必过）：
 *   1. robots / ToS / source_policy 白名单合规；
 *   2. 5 条试跑样本（可按场景显式配置）抽取质量；
 *   3. 字段完整度评分（默认 >= 0.60）；
 *   4. 严格零自然人 PII 强制校验（任一命中即 fail-closed 阻断）。
 */
export function evaluateChannelProbeGate(input: ProbeGateInput): ProbeGateReport {
  const manifest = parseChannelManifest(input.manifest);
  const sha = manifestSha256(manifest);
  const minRecords = input.minRecords ?? manifest.lifecycle?.minProbeRecords ?? DEFAULT_PROBE_MIN_RECORDS;
  const minCompleteness =
    input.minCompletenessScore ?? manifest.lifecycle?.minCompletenessScore ?? DEFAULT_PROBE_MIN_COMPLETENESS;

  const govCheck = checkGovernanceAndRobots(
    manifest,
    input.sourcePolicies ?? [],
    input.robotsAllowed,
  );
  const failureCodes: ProbeFailureCode[] = [...govCheck.failureCodes];

  const sampled = input.envelopes.slice(0, Math.max(5, minRecords));
  const { fieldFillRates, completenessScore } = computeEnvelopeCompleteness(sampled);
  const piiViolations = collectProbePiiViolations(
    sampled,
    input.rawSamplesToAudit,
    input.extraPiiViolations,
  );

  if (sampled.length < minRecords) {
    failureCodes.push('PROBE_INSUFFICIENT_RECORDS');
  }
  if (completenessScore < minCompleteness) {
    failureCodes.push('PROBE_COMPLETENESS_TOO_LOW');
  }
  if (piiViolations.length > 0) {
    failureCodes.push('PROBE_PII_VIOLATION');
  }

  return {
    passed: failureCodes.length === 0,
    manifestSha256: sha,
    sampledCount: sampled.length,
    totalExtractedCount: input.envelopes.length,
    requiredMinRecords: minRecords,
    meetsFiveRecordQuota: sampled.length >= DEFAULT_PROBE_MIN_RECORDS,
    completenessScore,
    requiredMinCompleteness: minCompleteness,
    fieldFillRates,
    robotsCompliant: govCheck.robotsCompliant,
    policyViolations: govCheck.policyViolations,
    piiViolations,
    failureCodes,
    evaluatedAt: (input.now ?? new Date()).toISOString(),
  };
}

export interface ChannelLifecycleState {
  readonly stage: ChannelLifecycleStage;
  readonly manifestSha256: string | null;
  readonly lastProbePassed: boolean;
  readonly lastProbeScore: number | null;
  readonly lastProbeAt: string | null;
  readonly canaryPassed: boolean;
  readonly opsApprovedBy: string | null;
  readonly opsApprovedAt: string | null;
  readonly zeroResultStreak: number;
  readonly degradedReason: string | null;
  readonly updatedAt: string;
}

export interface LifecycleTransitionContext {
  readonly manifestSha256?: string | null;
  readonly probeReport?: ProbeGateReport;
  readonly canaryPassed?: boolean;
  readonly opsApprovedBy?: string;
  readonly reason?: string;
  readonly now?: Date;
}

export class ChannelLifecycleError extends Error {
  readonly code: string;
  readonly from: ChannelLifecycleStage;
  readonly to: ChannelLifecycleStage;

  constructor(code: string, from: ChannelLifecycleStage, to: ChannelLifecycleStage, message: string) {
    super(`${code}: ${message}`);
    this.name = 'ChannelLifecycleError';
    this.code = code;
    this.from = from;
    this.to = to;
  }
}

export function createInitialLifecycleState(
  manifestSha: string | null = null,
  now: Date = new Date(),
): ChannelLifecycleState {
  return {
    stage: 'DRAFT',
    manifestSha256: manifestSha,
    lastProbePassed: false,
    lastProbeScore: null,
    lastProbeAt: null,
    canaryPassed: false,
    opsApprovedBy: null,
    opsApprovedAt: null,
    zeroResultStreak: 0,
    degradedReason: null,
    updatedAt: now.toISOString(),
  };
}

function assertTransitionPreconditions(
  current: ChannelLifecycleState,
  target: ChannelLifecycleStage,
  ctx: LifecycleTransitionContext,
): void {
  const allowed = ALLOWED_LIFECYCLE_TRANSITIONS[current.stage];
  if (!allowed.includes(target)) {
    throw new ChannelLifecycleError(
      'CHANNEL_LIFECYCLE_INVALID_TRANSITION',
      current.stage,
      target,
      `transition ${current.stage} -> ${target} is forbidden (allowed: ${allowed.join(', ')})`,
    );
  }
  if (target === 'CANARY') {
    const passed = ctx.probeReport ? ctx.probeReport.passed : current.lastProbePassed;
    if (!passed) {
      throw new ChannelLifecycleError(
        'CHANNEL_PROBE_GATE_FAILED',
        current.stage,
        target,
        'cannot promote to CANARY until automated PROBE gate passes',
      );
    }
  }
  if (target === 'ACTIVE') {
    const canaryOk = ctx.canaryPassed ?? current.canaryPassed;
    const approver = ctx.opsApprovedBy?.trim() || current.opsApprovedBy;
    if (!canaryOk || !approver) {
      throw new ChannelLifecycleError(
        'CHANNEL_OPS_APPROVAL_REQUIRED',
        current.stage,
        target,
        'promoting CANARY -> ACTIVE requires both canaryPassed=true and explicit Ops approval',
      );
    }
  }
}

/** 不可变渠道治理状态机跃迁（fail-closed：禁止跳过 PROBE 或未经人工审批自动上线）。 */
export function transitionChannelLifecycle(
  current: ChannelLifecycleState,
  target: ChannelLifecycleStage,
  ctx: LifecycleTransitionContext = {},
): ChannelLifecycleState {
  assertTransitionPreconditions(current, target, ctx);
  const nowIso = (ctx.now ?? new Date()).toISOString();
  const nextSha = ctx.manifestSha256 ?? ctx.probeReport?.manifestSha256 ?? current.manifestSha256;

  if (target === 'DRAFT') {
    return {
      ...createInitialLifecycleState(nextSha, ctx.now),
      degradedReason: ctx.reason ?? null,
      updatedAt: nowIso,
    };
  }
  if (target === 'PROBE') {
    return {
      ...current,
      stage: 'PROBE',
      manifestSha256: nextSha,
      lastProbePassed: ctx.probeReport ? ctx.probeReport.passed : false,
      lastProbeScore: ctx.probeReport ? ctx.probeReport.completenessScore : null,
      lastProbeAt: ctx.probeReport ? ctx.probeReport.evaluatedAt : null,
      canaryPassed: false,
      opsApprovedBy: null,
      opsApprovedAt: null,
      updatedAt: nowIso,
    };
  }
  if (target === 'CANARY') {
    return {
      ...current,
      stage: 'CANARY',
      manifestSha256: nextSha,
      lastProbePassed: true,
      lastProbeScore: ctx.probeReport?.completenessScore ?? current.lastProbeScore,
      lastProbeAt: ctx.probeReport?.evaluatedAt ?? current.lastProbeAt,
      canaryPassed: ctx.canaryPassed ?? false,
      degradedReason: null,
      updatedAt: nowIso,
    };
  }
  if (target === 'ACTIVE') {
    return {
      ...current,
      stage: 'ACTIVE',
      canaryPassed: true,
      opsApprovedBy: ctx.opsApprovedBy?.trim() ?? current.opsApprovedBy,
      opsApprovedAt: nowIso,
      zeroResultStreak: 0,
      degradedReason: null,
      updatedAt: nowIso,
    };
  }
  if (target === 'DEGRADED') {
    return {
      ...current,
      stage: 'DEGRADED',
      degradedReason: ctx.reason ?? 'HEALTH_DEGRADED',
      updatedAt: nowIso,
    };
  }
  return {
    ...current,
    stage: 'SELF_HEALING',
    degradedReason: ctx.reason ?? current.degradedReason ?? 'SELF_HEALING_TRIGGERED',
    updatedAt: nowIso,
  };
}

/** 从 `source_channel.healthState` JSON 列无迁移读取生命周期状态。 */
export function readLifecycleFromHealthState(
  healthState: unknown,
  fallbackManifestSha: string | null = null,
): ChannelLifecycleState {
  if (healthState && typeof healthState === 'object' && !Array.isArray(healthState)) {
    const lifecycle = (healthState as Record<string, unknown>).lifecycle;
    if (lifecycle && typeof lifecycle === 'object' && !Array.isArray(lifecycle)) {
      const rec = lifecycle as Partial<ChannelLifecycleState>;
      if (rec.stage && rec.stage in ALLOWED_LIFECYCLE_TRANSITIONS) {
        return {
          ...createInitialLifecycleState(fallbackManifestSha),
          ...rec,
          stage: rec.stage,
        };
      }
    }
  }
  return createInitialLifecycleState(fallbackManifestSha);
}

/** 将生命周期状态无迁移回写进 `source_channel.healthState`（保留既有 circuit 等字段）。 */
export function mergeLifecycleIntoHealthState(
  healthState: unknown,
  lifecycle: ChannelLifecycleState,
): Record<string, unknown> {
  const base =
    healthState && typeof healthState === 'object' && !Array.isArray(healthState)
      ? { ...(healthState as Record<string, unknown>) }
      : { circuit: 'closed' };
  return { ...base, lifecycle };
}
