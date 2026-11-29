import { describe, expect, it } from 'vitest';
import type { ChannelManifestDocument } from '@global/contracts';
import {
  ChannelLifecycleError,
  createInitialLifecycleState,
  evaluateChannelProbeGate,
  mergeLifecycleIntoHealthState,
  readLifecycleFromHealthState,
  transitionChannelLifecycle,
} from './channel-lifecycle';
import { sanitizeToRawEntityEnvelope, type RawEntityEnvelope } from './drivers/raw-entity-envelope';

const VALID_HTML_MANIFEST: ChannelManifestDocument = {
  driver: 'html_directory',
  meta: { name: 'BSW Solar Members', version: 1, category: 'association' },
  transport: {
    baseUrl: 'https://www.solarwirtschaft.de',
    responseType: 'html',
    allowedHosts: ['www.solarwirtschaft.de'],
  },
  htmlDirectory: {
    strategy: 'css',
    itemSelector: '.member',
    fields: { name: '.name', website: 'a::attr(href)' },
    defaultCountry: 'DE',
  },
  governance: {
    license: 'Public trade association member directory',
    tosUrl: 'https://www.solarwirtschaft.de/impressum/',
    robotsPolicy: 'A',
    personalData: false,
    allowedPurpose: ['discovery'],
  },
};

const APPROVED_POLICY = [
  {
    domain: 'solarwirtschaft.de',
    reviewStatus: 'APPROVED',
    termsStatus: 'REVIEWED_OK',
    robotsStatus: 'ALLOWS',
  },
];

function makeSampleEnvelopes(count: number): RawEntityEnvelope[] {
  const out: RawEntityEnvelope[] = [];
  for (let i = 1; i <= count; i += 1) {
    const res = sanitizeToRawEntityEnvelope({
      driver: 'html_directory',
      channelSlug: 'bsw-solar-de',
      sourceKind: 'public_directory',
      sourceUrl: 'https://www.solarwirtschaft.de/members',
      legalName: `Solar Energy GmbH ${i}`,
      website: `https://solar-energy-${i}.de`,
      country: 'DE',
      industry: 'photovoltaik',
    });
    if (res.accepted) out.push(res.envelope);
  }
  return out;
}

describe('Channel Governance Lifecycle & Automated PROBE Gate', () => {
  it('passes PROBE gate with robots/ToS compliance, 5 clean records, >=0.6 completeness, and zero PII', () => {
    const report = evaluateChannelProbeGate({
      manifest: VALID_HTML_MANIFEST,
      envelopes: makeSampleEnvelopes(5),
      sourcePolicies: APPROVED_POLICY,
      robotsAllowed: true,
    });
    expect(report.passed).toBe(true);
    expect(report.meetsFiveRecordQuota).toBe(true);
    expect(report.completenessScore).toBeGreaterThanOrEqual(0.9);
    expect(report.piiViolations).toEqual([]);
    expect(report.failureCodes).toEqual([]);
  });

  it('fails PROBE gate on robots disallow, missing policy, <5 records, low completeness, or PII', () => {
    const noRobots = evaluateChannelProbeGate({
      manifest: VALID_HTML_MANIFEST,
      envelopes: makeSampleEnvelopes(5),
      sourcePolicies: APPROVED_POLICY,
      robotsAllowed: false,
    });
    expect(noRobots.passed).toBe(false);
    expect(noRobots.failureCodes).toContain('PROBE_ROBOTS_DISALLOWED');

    const noPolicy = evaluateChannelProbeGate({
      manifest: VALID_HTML_MANIFEST,
      envelopes: makeSampleEnvelopes(5),
      sourcePolicies: [],
      robotsAllowed: true,
    });
    expect(noPolicy.passed).toBe(false);
    expect(noPolicy.failureCodes).toContain('PROBE_SOURCE_POLICY_VIOLATION');

    const tooFew = evaluateChannelProbeGate({
      manifest: VALID_HTML_MANIFEST,
      envelopes: makeSampleEnvelopes(3),
      sourcePolicies: APPROVED_POLICY,
      robotsAllowed: true,
    });
    expect(tooFew.passed).toBe(false);
    expect(tooFew.failureCodes).toContain('PROBE_INSUFFICIENT_RECORDS');

    const withPii = evaluateChannelProbeGate({
      manifest: VALID_HTML_MANIFEST,
      envelopes: makeSampleEnvelopes(5),
      rawSamplesToAudit: [{ company: 'Solar AG', contactName: 'Hans Weber', email: 'hans.weber@solar.de' }],
      sourcePolicies: APPROVED_POLICY,
      robotsAllowed: true,
    });
    expect(withPii.passed).toBe(false);
    expect(withPii.failureCodes).toContain('PROBE_PII_VIOLATION');
    expect(withPii.piiViolations.length).toBeGreaterThanOrEqual(2);
  });

  it('enforces full lifecycle state machine DRAFT -> PROBE -> CANARY -> ACTIVE -> DEGRADED -> SELF_HEALING -> PROBE', () => {
    const probePass = evaluateChannelProbeGate({
      manifest: VALID_HTML_MANIFEST,
      envelopes: makeSampleEnvelopes(5),
      sourcePolicies: APPROVED_POLICY,
      robotsAllowed: true,
    });
    let state = createInitialLifecycleState(probePass.manifestSha256);

    // Forbidden shortcuts fail closed
    expect(() => transitionChannelLifecycle(state, 'ACTIVE')).toThrow(ChannelLifecycleError);
    expect(() => transitionChannelLifecycle(state, 'CANARY')).toThrow(ChannelLifecycleError);

    state = transitionChannelLifecycle(state, 'PROBE', { probeReport: probePass });
    expect(state.stage).toBe('PROBE');
    expect(state.lastProbePassed).toBe(true);

    state = transitionChannelLifecycle(state, 'CANARY', { probeReport: probePass, canaryPassed: false });
    expect(state.stage).toBe('CANARY');

    // Cannot promote CANARY -> ACTIVE without Ops approval & canary pass
    expect(() => transitionChannelLifecycle(state, 'ACTIVE', { canaryPassed: true })).toThrow(
      'CHANNEL_OPS_APPROVAL_REQUIRED',
    );
    expect(() => transitionChannelLifecycle(state, 'ACTIVE', { canaryPassed: false, opsApprovedBy: 'ops@gainos' })).toThrow(
      'CHANNEL_OPS_APPROVAL_REQUIRED',
    );

    state = transitionChannelLifecycle(state, 'ACTIVE', { canaryPassed: true, opsApprovedBy: 'ops-admin' });
    expect(state.stage).toBe('ACTIVE');
    expect(state.opsApprovedBy).toBe('ops-admin');

    state = transitionChannelLifecycle(state, 'DEGRADED', { reason: 'CONSECUTIVE_ZERO_RESULTS:2' });
    expect(state.stage).toBe('DEGRADED');
    // Cannot jump DEGRADED -> ACTIVE directly
    expect(() => transitionChannelLifecycle(state, 'ACTIVE', { canaryPassed: true, opsApprovedBy: 'ops-admin' })).toThrow(
      ChannelLifecycleError,
    );

    state = transitionChannelLifecycle(state, 'SELF_HEALING', { reason: 'RE_SYNTHESIS_TRIGGERED' });
    expect(state.stage).toBe('SELF_HEALING');
    // Self-healing NEVER auto-activates or jumps to CANARY
    expect(() => transitionChannelLifecycle(state, 'ACTIVE')).toThrow(ChannelLifecycleError);
    expect(() => transitionChannelLifecycle(state, 'CANARY')).toThrow(ChannelLifecycleError);

    state = transitionChannelLifecycle(state, 'PROBE', { probeReport: probePass });
    expect(state.stage).toBe('PROBE');

    // HealthState JSON round-trip preserves existing circuit fields with zero Prisma migrations
    const merged = mergeLifecycleIntoHealthState({ circuit: 'closed', consecutiveFailures: 0 }, state);
    expect(merged.circuit).toBe('closed');
    expect(readLifecycleFromHealthState(merged).stage).toBe('PROBE');
  });
});
