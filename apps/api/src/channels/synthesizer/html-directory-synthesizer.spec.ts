import { describe, expect, it, vi } from 'vitest';
import {
  createInitialLifecycleState,
  evaluateChannelProbeGate,
  transitionChannelLifecycle,
} from '../channel-lifecycle';
import { extractHtmlDirectoryPage } from '../drivers/html-directory.driver';
import {
  createCallbackSynthesisModel,
  HtmlDirectoryManifestSynthesizer,
  prepareSampleHtmlForSynthesis,
} from './html-directory-synthesizer';
import {
  approveSelfHealingProposal,
  evaluateZeroResultObservation,
  ZeroResultSelfHealer,
} from './zero-result-self-healer';

const SAMPLE_HTML_V1 = `
<html>
  <head><style>.x{color:red}</style><script>console.log('strip me')</script></head>
  <body>
    <section class="members">
      <div class="m-card"><h3 class="co-name">Alpen Solar GmbH</h3><a class="co-url" href="https://alpensolar.de">Web</a></div>
      <div class="m-card"><h3 class="co-name">Rhein PV Systems GmbH</h3><a class="co-url" href="https://rheinpv.de">Web</a></div>
      <div class="m-card"><h3 class="co-name">Nordwind Energy AG</h3><a class="co-url" href="https://nordwind-energy.de">Web</a></div>
    </section>
  </body>
</html>
`;

const SAMPLE_HTML_V2_REDESIGNED = `
<html>
  <body>
    <ul class="directory-grid-v2">
      <li class="vendor-row"><span class="vendor-title">Alpen Solar GmbH</span><a class="vendor-link" href="https://alpensolar.de">Site</a></li>
      <li class="vendor-row"><span class="vendor-title">Elbe Storage GmbH</span><a class="vendor-link" href="https://elbestorage.de">Site</a></li>
    </ul>
  </body>
</html>
`;

const APPROVED_POLICY = [
  {
    domain: 'solarwirtschaft.de',
    reviewStatus: 'APPROVED',
    termsStatus: 'REVIEWED_OK',
    robotsStatus: 'ALLOWS',
  },
];

describe('HtmlDirectoryManifestSynthesizer & ZeroResultSelfHealer', () => {
  it('calls model ONCE, validates deterministically + PROBE gate, requires Ops approval, and runs future crawls at 0 LLM cost', async () => {
    const proposeSpy = vi.fn(async () => ({
      model: 'deepseek-v4.1-flash',
      proposal: {
        strategy: 'css' as const,
        itemSelector: 'div.m-card',
        fields: { name: 'h3.co-name', website: 'a.co-url::attr(href)' },
      },
    }));
    const synthesizer = new HtmlDirectoryManifestSynthesizer(createCallbackSynthesisModel(proposeSpy));

    const result = await synthesizer.synthesize({
      directoryUrl: 'https://www.solarwirtschaft.de/unsere-mitglieder/',
      sampleHtml: SAMPLE_HTML_V1,
      channelName: 'BSW Solar Members',
      channelSlug: 'bsw-solar-de',
      category: 'association',
      defaultCountry: 'DE',
      defaultIndustry: 'solar',
      governance: {
        license: 'Public association directory',
        tosUrl: 'https://www.solarwirtschaft.de/impressum/',
        robotsPolicy: 'A',
      },
      sourcePolicies: APPROVED_POLICY,
      robotsAllowed: true,
    });

    expect(proposeSpy).toHaveBeenCalledTimes(1);
    expect(result.status).toBe('PROBE_PASSED');
    expect(result.lifecycleStage).toBe('PROBE');
    expect(result.requiresOpsApproval).toBe(true);
    expect(result.modelCallsUsed).toBe(1);
    expect(result.extraction?.envelopes).toHaveLength(3);
    expect(result.probeReport?.passed).toBe(true);

    // Sample sent to model strips executable scripts & styles
    const sentPrompt = proposeSpy.mock.calls[0]![0]!;
    expect(sentPrompt.sanitizedHtmlSample).not.toContain('strip me');
    expect(prepareSampleHtmlForSynthesis('<script type="application/ld+json">{"@type":"Organization"}</script><script>evil()</script>')).toContain('application/ld+json');

    // Subsequent crawls run deterministically at ZERO LLM cost
    const rerun = extractHtmlDirectoryPage(
      result.manifest!,
      'https://www.solarwirtschaft.de/unsere-mitglieder/',
      SAMPLE_HTML_V1,
    );
    expect(rerun.llmCallsUsed).toBe(0);
    expect(rerun.envelopes).toHaveLength(3);
    expect(proposeSpy).toHaveBeenCalledTimes(1);
  });

  it('rejects SSRF URLs before model call and rejects PII fields / unsafe selectors from model', async () => {
    const proposeSpy = vi.fn(async () => ({
      model: 'deepseek-v4.1-flash',
      proposal: {
        strategy: 'css' as const,
        itemSelector: 'div.m-card',
        fields: { name: 'h3.co-name', email: '.personal-email', contactName: '.ceo' },
      },
    }));
    const synthesizer = new HtmlDirectoryManifestSynthesizer(createCallbackSynthesisModel(proposeSpy));

    const ssrfResult = await synthesizer.synthesize({
      directoryUrl: 'https://169.254.169.254/latest/meta-data',
      sampleHtml: SAMPLE_HTML_V1,
      channelName: 'SSRF Test',
      category: 'directory',
      governance: { license: 'CC0', tosUrl: 'https://example.org/tos', robotsPolicy: 'A' },
    });
    expect(ssrfResult.status).toBe('DRAFT_REJECTED');
    expect(ssrfResult.modelCallsUsed).toBe(0);
    expect(proposeSpy).not.toHaveBeenCalled();

    const piiProposalResult = await synthesizer.synthesize({
      directoryUrl: 'https://www.solarwirtschaft.de/unsere-mitglieder/',
      sampleHtml: SAMPLE_HTML_V1,
      channelName: 'PII Proposal',
      category: 'association',
      governance: { license: 'CC0', tosUrl: 'https://www.solarwirtschaft.de/impressum/', robotsPolicy: 'A' },
      sourcePolicies: APPROVED_POLICY,
    });
    expect(piiProposalResult.status).toBe('DRAFT_REJECTED');
    expect(piiProposalResult.lifecycleStage).toBe('DRAFT');
    expect(piiProposalResult.rejectionReasons).toContain('FORBIDDEN_PII_FIELD:email');
    expect(piiProposalResult.rejectionReasons).toContain('FORBIDDEN_PII_FIELD:contactName');
  });

  it('detects consecutive zero-result crawls, degrades ACTIVE -> DEGRADED, proposes bounded self-healing, and never auto-activates', async () => {
    let callNum = 0;
    const model = createCallbackSynthesisModel(async () => {
      callNum += 1;
      if (callNum === 1) {
        return {
          model: 'deepseek-v4.1-flash',
          proposal: {
            strategy: 'css' as const,
            itemSelector: 'div.m-card',
            fields: { name: 'h3.co-name', website: 'a.co-url::attr(href)' },
          },
        };
      }
      return {
        model: 'deepseek-v4.1-flash',
        proposal: {
          strategy: 'css' as const,
          itemSelector: 'li.vendor-row',
          fields: { name: 'span.vendor-title', website: 'a.vendor-link::attr(href)' },
        },
      };
    });
    const synthesizer = new HtmlDirectoryManifestSynthesizer(model);
    const initial = await synthesizer.synthesize({
      directoryUrl: 'https://www.solarwirtschaft.de/unsere-mitglieder/',
      sampleHtml: SAMPLE_HTML_V1,
      channelName: 'BSW Solar',
      channelSlug: 'bsw-solar-de',
      category: 'association',
      defaultCountry: 'DE',
      governance: { license: 'Public', tosUrl: 'https://www.solarwirtschaft.de/impressum/', robotsPolicy: 'A' },
      sourcePolicies: APPROVED_POLICY,
      robotsAllowed: true,
    });
    const v1Manifest = initial.manifest!;

    // Promote v1 manifest through PROBE -> CANARY -> ACTIVE
    const probePass = evaluateChannelProbeGate({
      manifest: v1Manifest,
      envelopes: initial.extraction!.envelopes,
      sourcePolicies: APPROVED_POLICY,
      robotsAllowed: true,
      minRecords: 1,
    });
    let lifecycle = createInitialLifecycleState(probePass.manifestSha256);
    lifecycle = transitionChannelLifecycle(lifecycle, 'PROBE', { probeReport: probePass });
    lifecycle = transitionChannelLifecycle(lifecycle, 'CANARY', { probeReport: probePass, canaryPassed: true });
    lifecycle = transitionChannelLifecycle(lifecycle, 'ACTIVE', { canaryPassed: true, opsApprovedBy: 'ops-1' });

    // Transient network error must NOT count toward zero-result degradation
    const transient = evaluateZeroResultObservation({
      manifest: v1Manifest,
      lifecycle,
      observation: { recordsFound: 0, pagesFetched: 1, transientTransportFailure: true },
    });
    expect(transient.degraded).toBe(false);
    expect(transient.zeroResultStreak).toBe(0);

    // 1st zero-result crawl: streak=1, stays ACTIVE
    const zero1 = evaluateZeroResultObservation({
      manifest: v1Manifest,
      lifecycle,
      observation: { recordsFound: 0, pagesFetched: 1 },
    });
    expect(zero1.degraded).toBe(false);
    expect(zero1.zeroResultStreak).toBe(1);

    // 2nd consecutive zero-result crawl: degrades ACTIVE -> DEGRADED and requests self-healing
    const zero2 = evaluateZeroResultObservation({
      manifest: v1Manifest,
      lifecycle: zero1.nextState,
      observation: { recordsFound: 0, pagesFetched: 1 },
    });
    expect(zero2.degraded).toBe(true);
    expect(zero2.shouldTriggerSelfHealing).toBe(true);
    expect(zero2.nextState.stage).toBe('DEGRADED');

    // Run bounded self-healing on redesigned V2 HTML
    const healer = new ZeroResultSelfHealer(synthesizer);
    const healed = await healer.proposeHealing({
      channelId: 'ch-1',
      channelSlug: 'bsw-solar-de',
      directoryUrl: 'https://www.solarwirtschaft.de/unsere-mitglieder/',
      currentManifest: v1Manifest,
      lifecycle: zero2.nextState,
      fetchSampleHtml: async () => SAMPLE_HTML_V2_REDESIGNED,
      sourcePolicies: APPROVED_POLICY,
      robotsAllowed: true,
      budget: { recentProposalTimestampsMs: [], maxProposalsPerWindow: 1, windowMs: 86_400_000 },
      now: new Date('2026-11-29T06:00:00Z'),
    });

    expect(healed.proposal.status).toBe('AWAITING_OPS_APPROVAL');
    expect(healed.proposal.autoActivated).toBe(false);
    expect(healed.proposal.requiresOpsApproval).toBe(true);
    expect(healed.nextState.stage).toBe('PROBE'); // NEVER auto-ACTIVE!

    // Rate-limit guard blocks repeated proposals within window
    const rateLimited = await healer.proposeHealing({
      channelId: 'ch-1',
      channelSlug: 'bsw-solar-de',
      directoryUrl: 'https://www.solarwirtschaft.de/unsere-mitglieder/',
      currentManifest: v1Manifest,
      lifecycle: zero2.nextState,
      fetchSampleHtml: async () => SAMPLE_HTML_V2_REDESIGNED,
      sourcePolicies: APPROVED_POLICY,
      robotsAllowed: true,
      budget: {
        recentProposalTimestampsMs: healed.updatedProposalTimestampsMs,
        maxProposalsPerWindow: 1,
        windowMs: 86_400_000,
      },
      now: new Date('2026-11-29T07:00:00Z'),
    });
    expect(rateLimited.proposal.status).toBe('RATE_LIMITED');
    expect(rateLimited.proposal.modelCallsUsed).toBe(0);

    // Explicit Ops approval promotes PROBE -> CANARY -> ACTIVE
    expect(() =>
      approveSelfHealingProposal({
        lifecycle: healed.nextState,
        proposal: healed.proposal,
        opsApprovedBy: '',
        canaryPassed: true,
      }),
    ).toThrow('SELF_HEALING_OPS_APPROVER_REQUIRED');

    const restored = approveSelfHealingProposal({
      lifecycle: healed.nextState,
      proposal: healed.proposal,
      opsApprovedBy: 'ops-lead',
      canaryPassed: true,
    });
    expect(restored.stage).toBe('ACTIVE');
    expect(restored.opsApprovedBy).toBe('ops-lead');
  });
});
