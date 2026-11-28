import { describe, expect, it } from 'vitest';
import {
  buildBuyingCommitteeQueries,
  buildForwardableBlurb,
  buildLinkedInCoPilotPlaybook,
  buildReferralFirstInfoDraft,
  classifyBuyingCommitteeTrack,
  classifyContactBuyingRole,
  classifyContactChannelTier,
  countryOutreachWindow,
  localizedCommitteeXrayQuery,
  localizedDepartmentLabel,
  prioritizeBuyingCommitteeContacts,
  validateLinkedInConnectionNote,
} from './buying-committee';

describe('Batch 1.3-A Anti-info@ 4-track Buying Committee engine', () => {
  it('builds localized Exa People, quoted Serper LinkedIn X-Ray, and Trigger Radar queries', () => {
    const plan = buildBuyingCommitteeQueries({
      companyName: 'ReFeel EPC',
      domain: 'refeel-epc.it',
      country: 'IT',
      industry: 'solar PV',
      tradeFairs: ['KEY Energy Rimini', 'Intersolar Europe'],
    });
    expect(plan.exaPeopleQuery).toContain('ReFeel EPC');
    expect(plan.exaPeopleQuery).toContain('Responsabile Acquisti');
    expect(plan.serperXrayQueries[0]).toContain('site:linkedin.com/in "ReFeel EPC"');
    expect(plan.serperXrayQueries[1]).toContain('Direttore Tecnico');
    expect(plan.serperTriggerQuery).toContain('site:linkedin.com/posts "ReFeel EPC"');
    expect(plan.serperTriggerQuery).toContain('"KEY Energy Rimini"');
  });

  it('classifies multilingual titles into sourcing, technical, executive, and assistant tracks', () => {
    expect(classifyBuyingCommitteeTrack('Strategic Buyer / Einkaufsleiter').track).toBe('sourcing');
    expect(classifyBuyingCommitteeTrack('Coordenador de Compras').track).toBe('sourcing');
    expect(classifyBuyingCommitteeTrack('Head of Engineering & Photovoltaic Division').track).toBe('technical');
    expect(classifyBuyingCommitteeTrack('Geschäftsführer').track).toBe('executive');
    expect(classifyBuyingCommitteeTrack('Referent der Einkaufsleitung').track).toBe('assistant');
    expect(classifyContactBuyingRole('Geschäftsführer')).toMatchObject({
      track: 'executive',
      buyingRole: 'decision_maker',
      seniority: 'c_level',
      isTargetRole: true,
    });
    expect(classifyContactBuyingRole('Vertretungsberechtigte Person', { statutoryExecutive: true })).toMatchObject({
      track: 'executive',
      buyingRole: 'decision_maker',
      seniority: 'c_level',
      isTargetRole: true,
    });
    expect(classifyContactBuyingRole('代表取締役')).toMatchObject({
      track: 'executive',
      buyingRole: 'decision_maker',
      isTargetRole: true,
    });
    expect(classifyContactBuyingRole('Dyrektor Zakupów')).toMatchObject({
      track: 'sourcing',
      buyingRole: 'decision_maker',
      isTargetRole: true,
    });
    expect(classifyContactBuyingRole('Office Coordinator')).toMatchObject({
      track: 'other',
      isTargetRole: false,
    });
  });

  it('separates S / A / B / C contact channel tiers cleanly without treating info@ as A-tier', () => {
    expect(
      classifyContactChannelTier({
        fullName: 'Mattia Masotti',
        email: 'm.masotti@refeel-epc.it',
        emailVerificationState: 'VALID',
      }),
    ).toBe('S');
    expect(classifyContactChannelTier({ email: 'acquisti@refeel-epc.it' })).toBe('A');
    expect(classifyContactChannelTier({ email: 'einkauf@memodo.de' })).toBe('A');
    expect(
      classifyContactChannelTier({
        email: 'info@refeel-epc.it',
        linkedinUrl: 'https://linkedin.com/in/mattia-masotti',
      }),
    ).toBe('B');
    expect(classifyContactChannelTier({ email: 'info@refeel-epc.it' })).toBe('C');
  });

  it('validates LinkedIn 3-sentence notes strictly (<=280 chars, no placeholders/URLs/PDFs/robotic openers)', () => {
    const playbook = buildLinkedInCoPilotPlaybook({
      firstName: 'Mattia',
      companyName: 'ReFeel EPC',
      sellerValueProp: '600-720W HJT bifacial modules with -0.24%/°C temp coeff',
      commonGroundHook: 'your ground-mount solar PM hiring post',
    });
    for (const note of Object.values(playbook.templates)) {
      expect(validateLinkedInConnectionNote(note).ok).toBe(true);
    }
    expect(playbook.pacingLimits.newAccountMaxPerDay).toBe(15);
    expect(playbook.pacingLimits.agedAccountMaxPerDay).toBe(25);

    expect(validateLinkedInConnectionNote('Hi [Name], check https://example.com for our PDF price list').violations).toEqual(
      expect.arrayContaining(['UNREPLACED_PLACEHOLDER', 'CONTAINS_URL', 'CONTAINS_ATTACHMENT_OR_PRICE_PITCH']),
    );
    expect(validateLinkedInConnectionNote('I would like to introduce our company').violations).toContain(
      'ROBOTIC_OPENER',
    );
  });

  it('generates concise multilingual Referral-First forwarding drafts for C-tier info@ fallback', () => {
    const de = buildReferralFirstInfoDraft({
      language: 'de',
      buyerCompanyName: 'Memodo GmbH',
      targetDepartmentLabel: 'Einkauf / Modulbeschaffung',
      sellerProductSummary: 'N-type HJT Solarmodule (600–720 W)',
      sellerLegalName: 'Liansheng PV Co., Ltd.',
    });
    expect(de.subject).toContain('Weiterleitungsbitte');
    expect(de.body).toContain('Memodo GmbH');

    const itDraft = buildReferralFirstInfoDraft({
      language: 'it',
      buyerCompanyName: 'ReFeel EPC',
      targetDepartmentLabel: 'Ufficio Acquisti Fotovoltaico',
      sellerProductSummary: 'moduli bifacciali HJT 600-720W',
      sellerLegalName: 'Liansheng PV Co., Ltd.',
    });
    expect(itDraft.subject).toContain('inoltro');
    expect(itDraft.body).toContain('ReFeel EPC');
  });

  it('prioritizes distinct buying-committee tracks ahead of duplicate or non-buyer roles', () => {
    const ordered = prioritizeBuyingCommitteeContacts(
      [
        { id: 'other-1', title: 'Office Coordinator' },
        { id: 'exec-1', title: 'Managing Director' },
        { id: 'src-1', title: 'Head of Procurement' },
        { id: 'src-2', title: 'Senior Buyer' },
        { id: 'tech-1', title: 'Technical Manager' },
      ],
      4,
    );
    expect(ordered.map((c) => c.id)).toEqual(['src-1', 'tech-1', 'exec-1', 'src-2']);
    expect(localizedCommitteeXrayQuery({ name: 'Coesa Energy', country: 'IT' })).toContain('Responsabile Acquisti');
    expect(localizedCommitteeXrayQuery({ name: 'Coesa Energy' })).toBeNull();
  });

  it('ranks VALID email contacts strictly ahead of usable non-INVALID emails and no-email contacts, breaking ties by track', () => {
    const ordered = prioritizeBuyingCommitteeContacts([
      {
        id: 'vp-no-email',
        title: 'Head of Procurement',
        points: [],
      },
      {
        id: 'exec-invalid-only',
        title: 'Managing Director',
        points: [{ type: 'email', value: 'bad@memodo.it', status: 'INVALID', verificationState: 'INVALID' }],
      },
      {
        id: 'tech-guess-only',
        title: 'Technical Director',
        points: [
          {
            type: 'email',
            value: 'guess@memodo.it',
            status: 'RISKY',
            verificationState: 'CATCH_ALL_RISKY',
            sourceType: 'pattern_guess',
          },
        ],
      },
      {
        id: 'sales-risky',
        title: 'Sales Manager',
        points: [{ type: 'email', value: 's@memodo.it', status: 'RISKY', verificationState: 'CATCH_ALL_RISKY' }],
      },
      {
        id: 'buyer-unknown',
        title: 'Senior Buyer',
        points: [{ type: 'email', value: 'b@memodo.it', status: 'UNVERIFIED', verificationState: 'UNKNOWN' }],
      },
      {
        id: 'sales-valid',
        title: 'Sales Manager Lombardia',
        points: [{ type: 'email', value: 'm.delloglio@memodo.it', status: 'VALID', verificationState: 'VALID' }],
      },
      {
        id: 'exec-valid',
        title: 'Managing Director',
        points: [{ type: 'email', value: 'md@memodo.it', status: 'VALID', verificationState: 'VALID' }],
      },
    ]);

    expect(ordered.map((c) => c.id)).toEqual([
      'exec-valid',
      'sales-valid',
      'buyer-unknown',
      'sales-risky',
      'vp-no-email',
      'tech-guess-only',
      'exec-invalid-only',
    ]);
  });

  it('treats explicit CATCH_ALL_RISKY as authoritative over legacy status=VALID while falling back on UNKNOWN', () => {
    const ordered = prioritizeBuyingCommitteeContacts([
      {
        id: 'proc-reverified-risky',
        title: 'Head of Procurement',
        points: [{ type: 'email', value: 'p@memodo.it', status: 'VALID', verificationState: 'CATCH_ALL_RISKY' }],
      },
      {
        id: 'sales-legacy-valid-unknown',
        title: 'Sales Manager',
        points: [{ type: 'email', value: 's@memodo.it', status: 'VALID', verificationState: 'UNKNOWN' }],
      },
    ]);

    expect(ordered.map((c) => c.id)).toEqual([
      'sales-legacy-valid-unknown',
      'proc-reverified-risky',
    ]);
  });

  it('localizes department labels for all target languages without leaking CJK characters (#96-1)', () => {
    const languages = ['it', 'de', 'es', 'fr', 'pt', 'en', 'unknown'];
    const tracks = ['sourcing', 'technical', 'executive', 'assistant', 'other'] as const;
    for (const lang of languages) {
      for (const track of tracks) {
        const label = localizedDepartmentLabel(track, lang);
        expect(label.length).toBeGreaterThan(2);
        expect(label).not.toMatch(/[\p{Script=Han}]/u);
      }
    }
    expect(localizedDepartmentLabel('sourcing', 'it')).toBe('Ufficio Acquisti');
    expect(localizedDepartmentLabel('executive', 'it')).toBe('Direzione Generale');
    expect(localizedDepartmentLabel('executive', 'de')).toBe('Geschäftsführung');
  });

  it('classifies named decision makers with CATCH_ALL_RISKY or UNKNOWN personal email as B-tier instead of C-tier (#96-1)', () => {
    expect(
      classifyContactChannelTier({
        fullName: 'Marco Rossi',
        email: 'm.rossi@iosolar.it',
        emailVerificationState: 'CATCH_ALL_RISKY',
      }),
    ).toBe('B');
    expect(
      classifyContactChannelTier({
        fullName: 'Marco Rossi',
        email: 'm.rossi@iosolar.it',
        emailVerificationState: 'UNKNOWN',
      }),
    ).toBe('B');
    expect(
      classifyContactChannelTier({
        fullName: 'Marco Rossi',
        email: 'm.rossi@iosolar.it',
        emailVerificationState: 'INVALID',
      }),
    ).toBe('C');
    expect(
      classifyContactChannelTier({
        fullName: null,
        email: 'info@iosolar.it',
        emailVerificationState: 'UNKNOWN',
      }),
    ).toBe('C');
  });

  it('builds <=60-word multilingual forwardable blurbs and maps export country outreach windows', () => {
    for (const lang of ['it', 'de', 'es', 'fr', 'pt', 'en']) {
      const blurb = buildForwardableBlurb({
        language: lang,
        buyerCompanyName: 'ReFeel EPC S.r.l.',
        targetDept: localizedDepartmentLabel('sourcing', lang),
        sellerProductSummary: '600-720W HJT bifacial solar modules',
        sellerLegalName: 'Liansheng PV Co., Ltd.',
      });
      expect(blurb.split(/\s+/u).length).toBeLessThanOrEqual(60);
      expect(blurb).not.toMatch(/[\p{Script=Han}]/u);
      expect(blurb).toContain('ReFeel EPC S.r.l.');
    }
    expect(countryOutreachWindow('IT')).toBe('CET(UTC+1/+2) 09:00-17:30 | Dial:+39');
    expect(countryOutreachWindow('de')).toBe('CET(UTC+1/+2) 08:30-17:00 | Dial:+49');
    expect(countryOutreachWindow('US')).toBe('EST/PST(UTC-5/-8) 09:00-17:00 | Dial:+1');
    expect(countryOutreachWindow('ZZ')).toBeNull();
    expect(countryOutreachWindow(null)).toBeNull();
  });
});
