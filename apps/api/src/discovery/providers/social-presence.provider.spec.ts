import { describe, expect, it, vi } from 'vitest';
import { looksLikeOrganizationName } from './contact-extraction';
import { textMentionsDomain } from './social-role-lexicon';
import {
  buildSocialDorks,
  choosePersonTitle,
  compactExaPeopleQuery,
  EXA_PEOPLE_QUERY_MAX_CHARS,
  htmlToVisibleText,
  isEuOrUkLinkedinBlocked,
  isSocialLoginWall,
  pageTextMentionsName,
  parseSocialHeadline,
  parseSocialResults,
  pickCandidatePerson,
  pickWaybackSnapshot,
  SocialHostCircuit,
  SocialPresenceContactAdapter,
  socialHostKey,
} from './social-presence.provider';

const COMPANY = { name: 'Pumpen Schmid GmbH', domain: 'pumpen-schmid.de' };
const US_COMPANY = { name: 'Pumpen Schmid Inc', domain: 'pumpen-schmid.com', country: 'US' };
const NOW = Date.UTC(2026, 10, 1);

const PROFILE_TEXT =
  'Max Mustermann ist Einkaufsleiter bei der Pumpen Schmid GmbH in Stuttgart. ' +
  'Er verantwortet die Beschaffung von Industriepumpen und berichtet an die Geschäftsführung. ' +
  'Kontakt: max.mustermann@pumpen-schmid.de';

const US_PROFILE_TEXT =
  'Max Mustermann is Purchasing Director at Pumpen Schmid Inc in Chicago. ' +
  'He oversees industrial pump procurement and reports to executive leadership. ' +
  'Contact: max.mustermann@pumpen-schmid.com';

const SNAPSHOT = 'https://web.archive.org/web/20260101/https://www.xing.com/profile/Max_Mustermann';

describe('social presence contact adapter (M2a: search index only)', () => {
  it('builds LinkedIn and Xing dorks with role hints and a domain anchor', () => {
    const dorks = buildSocialDorks(COMPANY, ['Einkauf', 'Geschäftsführer']);

    expect(dorks).toContain('site:linkedin.com/in "Pumpen Schmid GmbH"');
    expect(dorks).toContain('site:xing.com/profile "Pumpen Schmid GmbH"');
    expect(dorks.some((dork) => dork.includes('"Einkauf" OR "Geschäftsführer"'))).toBe(true);
    expect(dorks.some((dork) => dork.includes('"pumpen-schmid.de"'))).toBe(true);
    expect(buildSocialDorks({ name: '   ' }, [])).toEqual([]);
  });

  it('parses a LinkedIn headline into name and role', () => {
    expect(parseSocialHeadline('Max Mustermann – Einkaufsleiter – Pumpen Schmid GmbH | LinkedIn')).toEqual({
      fullName: 'Max Mustermann',
      title: 'Einkaufsleiter',
    });
    expect(parseSocialHeadline('Erika Musterfrau - Geschäftsführerin - Pumpen Schmid | XING')).toEqual({
      fullName: 'Erika Musterfrau',
      title: 'Geschäftsführerin',
    });
    expect(parseSocialHeadline('Singleword | LinkedIn')).toBeNull();
  });

  it('keeps matching person profiles, drops company pages, strangers and non-social URLs', () => {
    const contacts = parseSocialResults(
      [
        { url: 'https://de.linkedin.com/in/max-mustermann-123', title: 'Max Mustermann – Einkaufsleiter – Pumpen Schmid GmbH | LinkedIn' },
        { url: 'https://www.linkedin.com/company/pumpen-schmid', title: 'Pumpen Schmid GmbH | LinkedIn' },
        { url: 'https://www.xing.com/profile/Erika_Musterfrau', title: 'Erika Musterfrau - Geschäftsführerin - Pumpen Schmid | XING' },
        { url: 'https://www.linkedin.com/in/other-person', title: 'Other Person - Sales - Unrelated Corp | LinkedIn' },
        { url: 'https://pumpen-schmid.de/team', title: 'Team – Pumpen Schmid' },
        { url: 'https://de.linkedin.com/in/max-mustermann-123', title: 'Max Mustermann – Einkaufsleiter – Pumpen Schmid GmbH | LinkedIn' },
      ],
      COMPANY,
    );

    expect(contacts).toHaveLength(2);
    expect(contacts[0]).toMatchObject({
      fullName: 'Max Mustermann',
      title: 'Einkaufsleiter',
      linkedin: 'https://de.linkedin.com/in/max-mustermann-123',
      personalData: true,
      license: 'public-index',
    });
    expect(contacts[1]).toMatchObject({ fullName: 'Erika Musterfrau', title: 'Geschäftsführerin' });
    expect(contacts[1]!.linkedin).toBeUndefined();
  });

  it('Wave 3 Issue #6: extracts clean title -> department/seniority/isTargetRole from LinkedIn snippets when headline omits role', () => {
    const contacts = parseSocialResults(
      [
        {
          url: 'https://de.linkedin.com/in/lukas-bauer-pumpen',
          title: 'Lukas Bauer | LinkedIn',
          snippet: 'Lukas Bauer - Head of Procurement at Pumpen Schmid GmbH · Location: Stuttgart',
        },
        {
          url: 'https://de.linkedin.com/in/clara-vogt-pumpen',
          title: 'Clara Vogt - Pumpen Schmid GmbH | LinkedIn',
          snippet: 'Clara Vogt · Vertriebsleitung · Pumpen Schmid GmbH',
        },
      ],
      COMPANY,
    );

    expect(contacts).toHaveLength(2);
    expect(contacts[0]).toMatchObject({
      fullName: 'Lukas Bauer',
      title: 'Head of Procurement',
      department: 'procurement',
      isTargetRole: true,
    });
    expect(contacts[1]).toMatchObject({
      fullName: 'Clara Vogt',
      title: 'Vertriebsleitung',
      department: 'sales',
    });
  });

  it('rejects same-name namesakes and organisation-shaped person names (M5 golden set)', () => {
    const contacts = parseSocialResults(
      [
        // 公司名恰为姓氏：印度同名者的标题里没有该公司，只有自己的名字。
        { url: 'https://www.linkedin.com/in/ravi-abendi', title: 'Ravi Abendi – Guru Nanak Dev Engineering College, BIDAR | LinkedIn' },
        // 同姓但标题里另有独立的公司佐证：保留。
        { url: 'https://www.linkedin.com/in/max-abendi', title: 'Max Abendi – Geschäftsführer – Abendi Pumpen GmbH | LinkedIn' },
        // 机构名冒充人名：丢弃。
        { url: 'https://www.linkedin.com/in/bts-org', title: 'BTS Engineering Consultants (Projects, Training) | LinkedIn' },
      ],
      { name: 'Abendi', domain: 'abendi.de' },
    );
    expect(contacts.map((contact) => contact.fullName)).toEqual(['Max Abendi']);
  });

  it('drops company-only headlines without role evidence (M5 round 3: abendi)', () => {
    const dropped: string[] = [];
    const contacts = parseSocialResults(
      [
        // 垃圾档案：headline 里公司名之外没有任何职位/职能词（URL slug 与姓名一致也不放行）。
        { url: 'https://www.linkedin.com/in/jane-doe-123456789', title: 'Jane Doe - Abendi | LinkedIn' },
        // 正常档案：职位词提供独立的专业佐证。
        { url: 'https://www.linkedin.com/in/max-abendi', title: 'Max Abendi – Geschäftsführer – Abendi Pumpen GmbH | LinkedIn' },
      ],
      { name: 'Abendi', domain: 'abendi.de' },
      (reason) => dropped.push(reason),
    );
    expect(contacts.map((contact) => contact.fullName)).toEqual(['Max Abendi']);
    expect(dropped).toEqual(['uninformative']);
  });

  it('keeps German compound role words and multi-word English roles', () => {
    const contacts = parseSocialResults(
      [
        { url: 'https://www.linkedin.com/in/erika-musterfrau', title: 'Erika Musterfrau - Einkaufsleiterin - Pumpen Schmid GmbH | XING' },
        { url: 'https://www.linkedin.com/in/max-mustermann', title: 'Max Mustermann – Head of Procurement – Pumpen Schmid GmbH | LinkedIn' },
      ],
      COMPANY,
    );
    expect(contacts.map((contact) => contact.fullName)).toEqual(['Erika Musterfrau', 'Max Mustermann']);
  });

  it('does not count accidental substrings as role words (headquarters / Agentur)', () => {
    const dropped: string[] = [];
    const contacts = parseSocialResults(
      [
        { url: 'https://www.linkedin.com/in/jane-doe-1', title: 'Jane Doe - Abendi Headquarters | LinkedIn' },
        { url: 'https://www.linkedin.com/in/jane-doe-2', title: 'Jane Doe - Personalagentur Abendi | LinkedIn' },
      ],
      { name: 'Abendi', domain: 'abendi.de' },
      (reason) => dropped.push(reason),
    );
    expect(contacts).toEqual([]);
    expect(dropped).toEqual(['uninformative', 'uninformative']);
  });

  it('strips hyphenated domain roots word by word before looking for role evidence', () => {
    const dropped: string[] = [];
    const contacts = parseSocialResults(
      [{ url: 'https://www.linkedin.com/in/jane-doe-3', title: 'Jane Doe - IT-Service - PSG | LinkedIn' }],
      { name: 'PSG GmbH', domain: 'it-service.de' },
      (reason) => dropped.push(reason),
    );
    expect(contacts).toEqual([]);
    expect(dropped).toEqual(['uninformative']);
  });

  it('flags organisation-shaped names wherever a person name is extracted', () => {
    expect(looksLikeOrganizationName('BTS Engineering Consultants (Projects, Training)')).toBe(true);
    expect(looksLikeOrganizationName('Pumpen Schmidt GmbH')).toBe(true);
    expect(looksLikeOrganizationName('Max Mustermann')).toBe(false);
    expect(looksLikeOrganizationName('Marek Havlicek')).toBe(false);
    // 姓氏不误伤：`Co` 是真实姓氏，只有带点的 `Co.` 才算公司。
    expect(looksLikeOrganizationName('Jose Co')).toBe(false);
  });

  it('queries multi-track social tools through the broker and tolerates failing tracks', async () => {
    const invoke = vi.fn(async (tool: string, input: { q?: string; query?: string }) => {
      if (tool === 'social.search_exa_people' || tool === 'social.search_serper') {
        return { data: { results: [] }, costCents: 0, degraded: true };
      }
      expect(tool).toBe('social.search');
      if (input.q?.startsWith('site:xing.com/profile')) throw new Error('search down');
      return {
        data: {
          results: [
            {
              url: 'https://de.linkedin.com/in/max-mustermann-123',
              title: 'Max Mustermann – Einkaufsleiter – Pumpen Schmid GmbH | LinkedIn',
            },
          ],
        },
        costCents: 0,
      };
    });
    const adapter = new SocialPresenceContactAdapter({
      broker: { invoke } as never,
    });

    const result = await adapter.discoverContacts(COMPANY, {
      workspaceId: 'ws-1',
      runId: 'run-1',
      correlationId: 'company-1',
    } as never);

    expect(invoke).toHaveBeenCalled();
    expect(result.contacts).toHaveLength(1);
    expect(result.contacts[0]).toMatchObject({ fullName: 'Max Mustermann', personalData: true });
    expect(result.costCents).toBe(0);
  });

  it('counts company-only headlines in diagnostics (social_uninformative_dropped)', async () => {
    const invoke = vi.fn(async (tool: string) => {
      if (tool !== 'social.search') {
        return { data: { results: [] }, costCents: 0, degraded: true };
      }
      return {
        data: {
          results: [
            { url: 'https://www.linkedin.com/in/jane-doe-123456789', title: 'Jane Doe - Abendi | LinkedIn' },
          ],
        },
        costCents: 0,
      };
    });
    const adapter = new SocialPresenceContactAdapter({ broker: { invoke } as never });

    const result = await adapter.discoverContacts(
      { name: 'Abendi', domain: 'abendi.de' },
      { workspaceId: 'ws-1', runId: 'run-1' } as never,
    );

    expect(result.contacts).toEqual([]);
    // 商业轨降级后落回 SearXNG 3 条 dork 各回同一结果 → 计 3 次。
    expect(result.diagnostics).toMatchObject({ social_uninformative_dropped: 3 });
  });

  it('skips the archive/live layers entirely when no extractor is wired (no wasted egress)', async () => {
    const invoke = vi.fn(async (tool: string) => ({
      data: {
        results:
          tool === 'social.search'
            ? [
                {
                  url: 'https://www.linkedin.com/in/max-mustermann',
                  title: 'Max Mustermann – Einkaufsleiter – Pumpen Schmid GmbH | LinkedIn',
                },
              ]
            : [],
      },
      costCents: 0,
      ...(tool === 'social.search' ? {} : { degraded: true }),
    }));
    const adapter = new SocialPresenceContactAdapter({ broker: { invoke } as never });

    await adapter.discoverContacts(COMPANY, { workspaceId: 'ws-1', runId: 'run-1' } as never);

    expect(invoke.mock.calls.some(([tool]) => tool === 'social.fetch')).toBe(false);
  });
});

describe('social presence M5 round 4: generic company names (r14 replay)', () => {
  const TECHNICAL = { name: 'Technical', domain: 'technical.de' };

  it('drops other companies that merely share the generic company word (technical.de replay)', () => {
    // r14 验收 run d6ea63da 的两条真实残留（global_dev canonical_contact 1f98349f / 53d28bef）：
    // 职务段保留生产值（「at Treefrog Cinegraphix」/「at Redline Technical…」），姓名与档案 slug 用虚构值
    // ——守卫只依赖职务段，真实人名/个人档案 URL 不进公开仓。
    const dropped: string[] = [];
    const contacts = parseSocialResults(
      [
        { url: 'https://www.linkedin.com/in/jane-doe-treefrog', title: 'Jane Doe - Technical Director at Treefrog Cinegraphix | LinkedIn' },
        { url: 'https://www.linkedin.com/in/max-mustermann-redline', title: 'Max Mustermann - Technical Manager at Redline Technical... | LinkedIn' },
      ],
      TECHNICAL,
      (reason) => dropped.push(reason),
    );
    expect(contacts).toEqual([]);
    expect(dropped).toEqual(['generic_name', 'generic_name']);
  });

  it('keeps generic-named companies when the headline carries the full company domain', () => {
    const contacts = parseSocialResults(
      [
        { url: 'https://www.linkedin.com/in/max-mustermann-domain', title: 'Max Mustermann – Technical Manager – technical.de | LinkedIn' },
        { url: 'https://www.linkedin.com/in/erika-musterfrau-domain', title: 'Erika Musterfrau – Einkaufsleiterin – www.technical.de | LinkedIn' },
      ],
      TECHNICAL,
    );
    expect(contacts.map((contact) => contact.fullName)).toEqual(['Max Mustermann', 'Erika Musterfrau']);
  });

  it('does not accept a same-prefix TLD as domain evidence', () => {
    const dropped: string[] = [];
    const contacts = parseSocialResults(
      [{ url: 'https://www.linkedin.com/in/jane-doe-9', title: 'Jane Doe – Technische Leiterin – technical.design | LinkedIn' }],
      TECHNICAL,
      (reason) => dropped.push(reason),
    );
    expect(contacts).toEqual([]);
    expect(dropped).toEqual(['generic_name']);
  });

  it('requires the full multi-word name phrase when every name token is generic', () => {
    const dropped: string[] = [];
    const contacts = parseSocialResults(
      [
        { url: 'https://www.linkedin.com/in/jane-doe-1', title: 'Jane Doe – Vertriebsleiterin – Technical Solutions | LinkedIn' },
        { url: 'https://www.linkedin.com/in/jane-doe-2', title: 'Jane Doe – Vertriebsleiterin – Technical | LinkedIn' },
        { url: 'https://www.linkedin.com/in/jane-doe-3', title: 'Jane Doe – Vertriebsleiterin – Solutions | LinkedIn' },
      ],
      { name: 'Technical Solutions GmbH', domain: 'technical-solutions.de' },
      (reason) => dropped.push(reason),
    );
    expect(contacts.map((contact) => contact.fullName)).toEqual(['Jane Doe']);
    expect(dropped).toEqual(['generic_name', 'generic_name']);
  });

  it('keeps distinctive name tokens working and drops headlines that only repeat the generic half', () => {
    const dropped: string[] = [];
    const bts = parseSocialResults(
      [{ url: 'https://www.linkedin.com/in/jane-doe-4', title: 'Jane Doe – Einkaufsleiterin – BTS Engineering GmbH | LinkedIn' }],
      { name: 'BTS Engineering', domain: 'bts-engineering.de' },
      (reason) => dropped.push(reason),
    );
    expect(bts.map((contact) => contact.fullName)).toEqual(['Jane Doe']);

    // 泛词不能单独作证：标题只提 Engineering、没提 BTS 时，说的是别家公司。
    const genericOnly = parseSocialResults(
      [{ url: 'https://www.linkedin.com/in/jane-doe-5', title: 'Jane Doe – Engineering Manager – Redline Engineering | LinkedIn' }],
      { name: 'BTS Engineering', domain: 'bts-engineering.de' },
      (reason) => dropped.push(reason),
    );
    expect(genericOnly).toEqual([]);
    expect(dropped).toEqual(['generic_name']);

    const havlicek = parseSocialResults(
      [{ url: 'https://www.linkedin.com/in/marek-havlicek', title: 'Marek Havlicek – Einkaufsleiter – Havlicek Pumpen GmbH | LinkedIn' }],
      { name: 'Havlicek Pumpen GmbH', domain: 'havlicek-pumpen.de' },
    );
    expect(havlicek.map((contact) => contact.fullName)).toEqual(['Marek Havlicek']);
  });

  it('counts generic-name drops in diagnostics (social_generic_name_dropped)', async () => {
    const invoke = vi.fn(async (tool: string) => {
      if (tool !== 'social.search') {
        return { data: { results: [] }, costCents: 0, degraded: true };
      }
      return {
        data: {
          results: [
            { url: 'https://www.linkedin.com/in/jane-doe-treefrog', title: 'Jane Doe - Technical Director at Treefrog Cinegraphix | LinkedIn' },
          ],
        },
        costCents: 0,
      };
    });
    const adapter = new SocialPresenceContactAdapter({ broker: { invoke } as never });

    const result = await adapter.discoverContacts(TECHNICAL, { workspaceId: 'ws-1', runId: 'run-1' } as never);

    expect(result.contacts).toEqual([]);
    // 商业轨降级后落回 SearXNG 3 条 dork 各回同一结果 → 计 3 次。
    expect(result.diagnostics).toMatchObject({ social_generic_name_dropped: 3 });
  });
});

describe('Batch 1.8A: 4-track commercial social search & multilingual role/legal lexicon', () => {
  it('accepts IT/ES/FR/PT/NL procurement/technical/executive titles and rejects Italian legal-form/generic-solar false positives', () => {
    const italianHits = parseSocialResults(
      [
        { url: 'https://it.linkedin.com/in/marco-rossi', title: 'Marco Rossi - Responsabile Acquisti - Coenergia srl | LinkedIn' },
        { url: 'https://it.linkedin.com/in/elena-bianchi', title: 'Elena Bianchi - Amministratore Delegato - Coenergia srl | LinkedIn' },
        { url: 'https://it.linkedin.com/in/luca-conti', title: 'Luca Conti - Direttore Tecnico - Coenergia srl | LinkedIn' },
        { url: 'https://it.linkedin.com/in/paolo-stranger', title: 'Paolo Verdi - Responsabile Acquisti - Other srl | LinkedIn' },
      ],
      { name: 'Coenergia srl', domain: 'coenergia.com', country: 'IT' },
    );
    expect(italianHits.map((c) => c.fullName)).toEqual(['Marco Rossi', 'Elena Bianchi', 'Luca Conti']);

    const frHit = parseSocialResults(
      [{ url: 'https://fr.linkedin.com/in/jean-dupont', title: 'Jean Dupont - PDG - Heliosun SAS | LinkedIn' }],
      { name: 'Heliosun SAS', domain: 'heliosun.fr', country: 'FR' },
    );
    expect(frHit.map((c) => c.fullName)).toEqual(['Jean Dupont']);

    const genericSolarDropped: string[] = [];
    const solarPoint = parseSocialResults(
      [
        { url: 'https://it.linkedin.com/in/unrelated-solar', title: 'Mario Neri - Ingegnere - Enel Energia Solare | LinkedIn' },
        { url: 'https://it.linkedin.com/in/real-solar-point', title: 'Giulia Ferri - Responsabile Acquisti - Solar Energy Point | LinkedIn' },
      ],
      { name: 'Solar Energy Point S.r.l.', domain: 'solarenergypoint.it', country: 'IT' },
      (reason) => genericSolarDropped.push(reason),
    );
    expect(solarPoint.map((c) => c.fullName)).toEqual(['Giulia Ferri']);
    expect(genericSolarDropped).toEqual(['generic_name']);
  });

  it('runs Exa People -> Serper X-Ray, converges early at >=8 hits without SearXNG fallback, and sums real costCents', async () => {
    const calls: string[] = [];
    const invoke = vi.fn(async (tool: string) => {
      calls.push(tool);
      if (tool === 'social.search_exa_people') {
        return {
          data: {
            results: Array.from({ length: 4 }, (_, idx) => ({
              url: `https://it.linkedin.com/in/exa-person-${idx}`,
              title: `Mario Exa${idx} - Responsabile Acquisti - Coenergia Srl | LinkedIn`,
            })),
          },
          costCents: 1,
        };
      }
      if (tool === 'social.search_serper') {
        return {
          data: {
            results: Array.from({ length: 5 }, (_, idx) => ({
              url: `https://it.linkedin.com/in/serper-person-${idx}`,
              title: `Elena Serper${idx} - Direttore Tecnico - Coenergia Srl | LinkedIn`,
            })),
          },
          costCents: 1,
        };
      }
      throw new Error(`unexpected fallback tool ${tool}`);
    });
    const adapter = new SocialPresenceContactAdapter({ broker: { invoke } as never });
    const result = await adapter.discoverContacts(
      { name: 'Coenergia Srl', domain: 'coenergia.com', country: 'IT' },
      { workspaceId: 'ws-1', runId: 'run-1' } as never,
    );

    // 4 (Exa) + 5 (Serper #1) = 9 >= 8 -> stops before Serper #2 AND skips SearXNG fallback!
    expect(calls).toEqual(['social.search_exa_people', 'social.search_serper']);
    expect(result.contacts).toHaveLength(9);
    expect(result.costCents).toBe(2);
  });
});

describe('social presence M2b: archive copies and live public pages (D1)', () => {
  it('accepts http and https Wayback snapshots, normalizes to https and rejects stale/foreign ones', () => {
    const fresh = {
      archived_snapshots: {
        closest: { available: true, status: '200', url: 'http://web.archive.org/web/20260101000000/https://www.xing.com/profile/Erika_Musterfrau' },
      },
    };
    expect(pickWaybackSnapshot(fresh, NOW)).toBe(
      'https://web.archive.org/web/20260101000000/https://www.xing.com/profile/Erika_Musterfrau',
    );
    const stale = {
      archived_snapshots: {
        closest: { status: '200', url: 'https://web.archive.org/web/20100505/https://www.xing.com/profile/Christian_Klein4' },
      },
    };
    expect(pickWaybackSnapshot(stale, NOW)).toBeNull();
    expect(
      pickWaybackSnapshot({ archived_snapshots: { closest: { status: '301', url: 'https://web.archive.org/web/20260101/https://x.example' } } }, NOW),
    ).toBeNull();
    expect(
      pickWaybackSnapshot({ archived_snapshots: { closest: { status: '200', url: 'https://evil.example/web/20260101/https://x.example' } } }, NOW),
    ).toBeNull();
    // 非法日期（月份 13/00、2 月 30 日）与未来时间戳都不可信，一律拒绝。
    for (const stamp of ['20261301', '20260015', '20260230']) {
      expect(
        pickWaybackSnapshot(
          { archived_snapshots: { closest: { status: '200', url: `https://web.archive.org/web/${stamp}/https://x.example` } } },
          NOW,
        ),
        stamp,
      ).toBeNull();
    }
    expect(
      pickWaybackSnapshot(
        { archived_snapshots: { closest: { status: '200', url: 'https://web.archive.org/web/20301231/https://x.example' } } },
        NOW,
      ),
    ).toBeNull();
    expect(pickWaybackSnapshot(null, NOW)).toBeNull();
    expect(pickWaybackSnapshot('nope', NOW)).toBeNull();
  });

  it('detects only wall-only phrases, not logged-out page chrome', () => {
    // 未登录的公开个人页也带 "Join now"/"Sign in"/"Anmelden" 导航——都不算墙。
    expect(isSocialLoginWall('LinkedIn Home Jobs Games Join now Sign in Bill Gates Seattle')).toBe(false);
    expect(isSocialLoginWall('XING Anmelden Registrieren Profil von Max Mustermann')).toBe(false);
    // 真正的墙页短语。
    expect(isSocialLoginWall('Sign in to view this profile — LinkedIn')).toBe(true);
    expect(isSocialLoginWall('https://www.linkedin.com/authwall?trk=guest')).toBe(true);
    expect(isSocialLoginWall('Bitte melden Sie sich an, um das Profil zu sehen.')).toBe(true);
  });

  it('strips HTML and decodes entities exactly once (no double-unescape)', () => {
    const text = htmlToVisibleText(
      '<html><head><style>.x{}</style><script>var a=1;</script ></head><body><h1>Max Mustermann</h1><p>Einkauf &amp; Vertrieb, O&#x27;Brien &lt;x&gt; &amp;lt;keep&gt;</p></body></html>',
    );
    expect(text).toBe("Max Mustermann Einkauf & Vertrieb, O'Brien <x> &lt;keep>");
    expect(text).not.toContain('var a=1');
    // 结束标签带空白/属性垃圾（HTML 分词器也视作结束标签）必须整体剥掉。
    expect(htmlToVisibleText('<script>alert(1)</script >visible')).toBe('visible');
    expect(htmlToVisibleText('<script>alert(1)</script\t\n bar>visible')).toBe('visible');
  });

  it('matches names across umlaut transliterations and picks only the profile owner', () => {
    const people = [
      { full_name: 'Erika Musterfrau', title: 'Geschäftsführerin' },
      { full_name: 'Max Müller', title: 'Einkaufsleiter' },
    ];
    expect(pickCandidatePerson(people, 'Max Mueller')?.title).toBe('Einkaufsleiter');
    // 反方向转写（索引写 Müller、页面抽取写 Muller）也必须命中（与预检同折叠）。
    expect(pickCandidatePerson([{ full_name: 'Max Muller', title: 'Einkaufsleiter' }], 'Max Müller')?.title).toBe('Einkaufsleiter');
    expect(pickCandidatePerson(people, 'Strauß')?.title).toBeUndefined();
    expect(pickCandidatePerson(people, 'Strauss')).toBeNull();
    expect(pickCandidatePerson(people, 'John Doe')).toBeNull();
    expect(pageTextMentionsName('Dr. Max Müller ist Einkaufsleiter', 'Max Mueller')).toBe(true);
    expect(pageTextMentionsName('Erika Musterfrau ist Geschäftsführerin', 'Max Mueller')).toBe(false);
  });

  it('keeps the index title when the extracted one is not role-shaped', () => {
    expect(choosePersonTitle('Einkaufsleiter', 'Head of Procurement')).toBe('Head of Procurement');
    expect(choosePersonTitle('Einkaufsleiter', 'Max Mustermann ist seit vielen Jahren im Einkauf der Firma tätig und berichtet')).toBe('Einkaufsleiter');
    expect(choosePersonTitle('Einkaufsleiter', undefined)).toBe('Einkaufsleiter');
    expect(choosePersonTitle(undefined, 'Geschäftsführer')).toBe('Geschäftsführer');
  });

  it('keys the circuit and pacer by registrable domain, not the exact subdomain', () => {
    expect(socialHostKey('de.linkedin.com')).toBe('linkedin.com');
    expect(socialHostKey('www.xing.com')).toBe('xing.com');
    expect(socialHostKey('xing.com')).toBe('xing.com');
    expect(socialHostKey('example.com')).toBe('example.com');
  });

  it('enriches an indexed candidate from a Wayback archive copy (no live fetch)', async () => {
    const invoke = vi.fn(async (tool: string, input: { q?: string; url?: string }) => {
      if (tool === 'social.search') {
        return {
          data: {
            results: [
              {
                url: 'https://www.xing.com/profile/Max_Mustermann',
                title: 'Max Mustermann - Einkaufsleiter - Pumpen Schmid GmbH | XING',
              },
            ],
          },
          costCents: 0,
        };
      }
      if (tool === 'social.fetch' && input.url?.startsWith('https://archive.org/wayback/available')) {
        return {
          data: {
            status: 200,
            ok: true,
            text: JSON.stringify({
              archived_snapshots: { closest: { status: '200', url: 'http://web.archive.org/web/20260101/https://www.xing.com/profile/Max_Mustermann' } },
            }),
          },
          costCents: 0,
        };
      }
      if (tool === 'social.fetch' && input.url?.startsWith('https://web.archive.org/')) {
        return {
          data: { status: 200, ok: true, text: `<html><body>${PROFILE_TEXT}</body></html>` },
          costCents: 0,
        };
      }
      throw new Error(`unexpected tool ${tool} ${input.url}`);
    });
    const extract = vi.fn(async () => [
      {
        full_name: 'Max Mustermann',
        title: 'Einkaufsleiter',
        department: 'procurement',
        seniority: 'manager',
        buying_role: 'economic_buyer',
        is_target_role: true,
        email: 'max.mustermann@pumpen-schmid.de',
      },
    ]);
    const adapter = new SocialPresenceContactAdapter({
      broker: { invoke } as never,
      extract,
    });

    const result = await adapter.discoverContacts(COMPANY, {
      workspaceId: 'ws-1',
      runId: 'run-1',
      correlationId: 'company-1',
    } as never);

    expect(result.contacts).toHaveLength(1);
    expect(result.contacts[0]).toMatchObject({
      fullName: 'Max Mustermann',
      title: 'Einkaufsleiter',
      department: 'procurement',
      seniority: 'manager',
      buyingRole: 'economic_buyer',
      isTargetRole: true,
      email: 'max.mustermann@pumpen-schmid.de',
      personalData: true,
      license: 'public-archive',
      sourcePage: SNAPSHOT,
    });
    expect(result.diagnostics).toMatchObject({ social_fetches: 1, social_archive_hits: 1 });
  });

  it('falls back to the live LinkedIn page for non-EU/UK companies and keeps chrome-heavy pages', async () => {
    let liveCalls = 0;
    const invoke = vi.fn(async (tool: string, input: { q?: string; url?: string }) => {
      if (tool === 'social.search') {
        return {
          data: {
            results: [
              {
                url: 'https://www.linkedin.com/in/max-mustermann',
                title: 'Max Mustermann – Einkaufsleiter – Pumpen Schmid Inc | LinkedIn',
              },
            ],
          },
          costCents: 0,
        };
      }
      if (tool === 'social.fetch' && input.url?.startsWith('https://archive.org/wayback/available')) {
        return { data: { status: 200, ok: true, text: '{"archived_snapshots":{}}' }, costCents: 0 };
      }
      if (tool === 'social.fetch') {
        liveCalls += 1;
        return {
          data: {
            status: 200,
            ok: true,
            text: `<html><body>LinkedIn Home Jobs Games Join now Sign in ${US_PROFILE_TEXT}</body></html>`,
          },
          costCents: 0,
        };
      }
      throw new Error(`unexpected tool ${tool}`);
    });
    const extract = vi.fn(async () => [{ full_name: 'Max Mustermann', title: 'Einkaufsleiter' }]);
    const adapter = new SocialPresenceContactAdapter({
      broker: { invoke } as never,
      extract,
    });

    const result = await adapter.discoverContacts(US_COMPANY, { workspaceId: 'ws-1', runId: 'run-1' } as never);

    expect(liveCalls).toBe(1);
    expect(result.contacts[0]).toMatchObject({
      license: 'public-page',
      sourcePage: 'https://www.linkedin.com/in/max-mustermann',
    });
    expect(result.diagnostics).toMatchObject({ social_live_hits: 1 });
    expect(result.diagnostics?.social_blocked).toBeUndefined();
  });

  it('counts only target refusals (403/429/999, login wall) into the circuit for non-EU/UK companies', async () => {
    const refusalInvoke = vi.fn(async (tool: string, input: { q?: string; url?: string }) => {
      if (tool === 'social.search') {
        return {
          data: {
            results: [
              { url: 'https://www.linkedin.com/in/max-mustermann', title: 'Max Mustermann – Einkaufsleiter – Pumpen Schmid Inc | LinkedIn' },
            ],
          },
          costCents: 0,
        };
      }
      if (input.url?.startsWith('https://archive.org/wayback/available')) {
        return { data: { status: 200, ok: true, text: '{"archived_snapshots":{}}' }, costCents: 0 };
      }
      return { data: { status: 999, ok: false, text: '' }, costCents: 0 };
    });
    const circuit = new SocialHostCircuit();
    const adapter = new SocialPresenceContactAdapter({
      broker: { invoke: refusalInvoke } as never,
      extract: async () => [{ full_name: 'Max Mustermann', title: 'Einkaufsleiter' }],
      circuit,
    });
    const first = await adapter.discoverContacts(US_COMPANY, { workspaceId: 'ws-1', runId: 'run-1' } as never);
    expect(first.diagnostics).toMatchObject({ social_blocked: 1 });
    // 索引层的姓名/职务仍保留，只是没有被富化。
    expect(first.contacts[0]).toMatchObject({ title: 'Einkaufsleiter', license: 'public-index' });

    // 本地闸门拦截（status 0 + blocked）不是目标拒绝：不计熔断、不计 social_blocked。
    const blockedInvoke = vi.fn(async (tool: string, input: { q?: string; url?: string }) => {
      if (tool === 'social.search') {
        return {
          data: {
            results: [
              { url: 'https://www.linkedin.com/in/max-mustermann', title: 'Max Mustermann – Einkaufsleiter – Pumpen Schmid Inc | LinkedIn' },
            ],
          },
          costCents: 0,
        };
      }
      if (input.url?.startsWith('https://archive.org/wayback/available')) {
        return { data: { status: 200, ok: true, text: '{"archived_snapshots":{}}' }, costCents: 0 };
      }
      return { data: { status: 0, ok: false, text: '', blocked: 'SSRF_BLOCKED' }, costCents: 0 };
    });
    const blockedResult = await new SocialPresenceContactAdapter({
      broker: { invoke: blockedInvoke } as never,
      extract: async () => [],
      circuit: new SocialHostCircuit(),
    }).discoverContacts(US_COMPANY, { workspaceId: 'ws-1', runId: 'run-1' } as never);
    expect(blockedResult.diagnostics?.social_blocked).toBeUndefined();
  });

  it('keeps enriching from archives while the live circuit is open', async () => {
    const circuit = new SocialHostCircuit({ threshold: 3, cooldownMs: 60_000 });
    for (let i = 0; i < 3; i += 1) circuit.recordRefusal('linkedin.com');
    expect(circuit.isOpen('linkedin.com')).toBe(true);

    let liveCalls = 0;
    const invoke = vi.fn(async (tool: string, input: { q?: string; url?: string }) => {
      if (tool === 'social.search_exa_people' || tool === 'social.search_serper') {
        return { data: { results: [] }, costCents: 0, degraded: true };
      }
      if (tool === 'social.search') {
        return {
          data: {
            results: [
              { url: 'https://www.linkedin.com/in/max-mustermann', title: 'Max Mustermann – Einkaufsleiter – Pumpen Schmid Inc | LinkedIn' },
              { url: 'https://www.linkedin.com/in/erika-musterfrau', title: 'Erika Musterfrau – Einkauf – Pumpen Schmid Inc | LinkedIn' },
            ],
          },
          costCents: 0,
        };
      }
      if (input.url?.startsWith('https://archive.org/wayback/available')) {
        // 只有第一个候选有档案。
        return {
          data: {
            status: 200,
            ok: true,
            text: input.url.includes('max-mustermann')
              ? JSON.stringify({ archived_snapshots: { closest: { status: '200', url: 'http://web.archive.org/web/20260101/https://www.linkedin.com/in/max-mustermann' } } })
              : '{"archived_snapshots":{}}',
          },
          costCents: 0,
        };
      }
      if (input.url?.startsWith('https://web.archive.org/')) {
        return { data: { status: 200, ok: true, text: `<html><body>${US_PROFILE_TEXT}</body></html>` }, costCents: 0 };
      }
      if (tool === 'social.fetch') liveCalls += 1;
      return { data: { status: 200, ok: true, text: `<html><body>${US_PROFILE_TEXT}</body></html>` }, costCents: 0 };
    });
    const adapter = new SocialPresenceContactAdapter({
      broker: { invoke } as never,
      extract: async (_u, text) => (text.includes('Musterfrau')
        ? [{ full_name: 'Erika Musterfrau', title: 'Einkauf' }]
        : [{ full_name: 'Max Mustermann', title: 'Einkaufsleiter' }]),
      circuit,
    });

    const result = await adapter.discoverContacts(US_COMPANY, { workspaceId: 'ws-1', runId: 'run-1' } as never);

    // 候选 1 有档案 → 熔断不影响档案层；候选 2 无档案 → L2 被熔断跳过。
    expect(liveCalls).toBe(0);
    expect(result.contacts.find((c) => c.fullName === 'Max Mustermann')).toMatchObject({ license: 'public-archive' });
    expect(result.contacts.find((c) => c.fullName === 'Erika Musterfrau')).toMatchObject({ license: 'public-index' });
    expect(result.diagnostics).toMatchObject({ social_circuit_open: 1 });
  });

  it('drops an unparseable extracted email without dropping the whole contact', async () => {
    const invoke = vi.fn(async (tool: string, input: { q?: string; url?: string }) => {
      if (tool === 'social.search') {
        return {
          data: {
            results: [
              { url: 'https://www.linkedin.com/in/max-mustermann', title: 'Max Mustermann – Einkaufsleiter – Pumpen Schmid GmbH | LinkedIn' },
            ],
          },
          costCents: 0,
        };
      }
      if (input.url?.startsWith('https://archive.org/wayback/available')) {
        return {
          data: {
            status: 200,
            ok: true,
            text: JSON.stringify({ archived_snapshots: { closest: { status: '200', url: 'http://web.archive.org/web/20260101/https://www.linkedin.com/in/max-mustermann' } } }),
          },
          costCents: 0,
        };
      }
      return { data: { status: 200, ok: true, text: `<html><body>${PROFILE_TEXT}</body></html>` }, costCents: 0 };
    });
    const adapter = new SocialPresenceContactAdapter({
      broker: { invoke } as never,
      extract: async () => [
        { full_name: 'Max Mustermann', title: 'Einkaufsleiter', email: 'max.mustermann(at)pumpen-schmid.de' },
      ],
    });

    const result = await adapter.discoverContacts(COMPANY, { workspaceId: 'ws-1', runId: 'run-1' } as never);

    expect(result.contacts[0]).toMatchObject({ fullName: 'Max Mustermann', title: 'Einkaufsleiter' });
    expect(result.contacts[0]!.email).toBeUndefined();
  });

  it('keeps the circuit open for the cooldown window and resets after it', () => {
    let now = 0;
    const circuit = new SocialHostCircuit({ threshold: 3, cooldownMs: 1_000, now: () => now });
    circuit.recordRefusal('linkedin.com');
    circuit.recordRefusal('linkedin.com');
    expect(circuit.isOpen('linkedin.com')).toBe(false);
    circuit.recordRefusal('linkedin.com');
    expect(circuit.isOpen('linkedin.com')).toBe(true);
    now = 1_001;
    expect(circuit.isOpen('linkedin.com')).toBe(false);
    circuit.recordRefusal('linkedin.com');
    expect(circuit.isOpen('linkedin.com')).toBe(false); // strike counter was reset after cooldown
  });

  it('returns nothing without a broker (fail-closed, no raw egress)', async () => {
    const adapter = new SocialPresenceContactAdapter({});
    await expect(
      adapter.discoverContacts(COMPANY, { workspaceId: 'ws-1' } as never),
    ).resolves.toEqual({ contacts: [], costCents: 0 });
  });

  it('matches domains strictly by character boundary without dynamic RegExp (CodeQL-safe)', () => {
    expect(textMentionsDomain('Visit https://www.coenergia.com/it for solar', 'www.coenergia.com')).toBe(true);
    expect(textMentionsDomain('See technical.design for details', 'technical.de')).toBe(false);
    expect(textMentionsDomain('mycoenergia.com is another firm', 'coenergia.com')).toBe(false);
    expect(textMentionsDomain('sub-coenergia.com is another firm', 'coenergia.com')).toBe(false);
  });

  it('prohibits live L2 LinkedIn social.fetch for DE/IT/GB/EU companies while allowing L1 archive', async () => {
    expect(isEuOrUkLinkedinBlocked({ name: 'Novacrest S.r.l.', domain: 'novacrest.example' }, 'www.linkedin.com')).toBe(true);
    expect(isEuOrUkLinkedinBlocked({ name: 'Acme Ltd', domain: 'acme.co.uk', country: 'GB' }, 'www.linkedin.com')).toBe(true);
    expect(isEuOrUkLinkedinBlocked({ name: 'Solar Bloc', domain: 'solarbloc.eu' }, 'www.linkedin.com')).toBe(true);
    expect(isEuOrUkLinkedinBlocked(US_COMPANY, 'de.linkedin.com')).toBe(true);
    expect(isEuOrUkLinkedinBlocked(US_COMPANY, 'www.linkedin.com')).toBe(false);

    for (const euCompany of [
      { name: 'Pumpen Schmid GmbH', domain: 'pumpen-schmid.de', country: 'DE' },
      { name: 'Novacrest S.r.l.', domain: 'novacrest.example', country: 'IT' },
      { name: 'BritSolar Ltd', domain: 'britsolar.co.uk', country: 'GB' },
      { name: 'Solar Bloc', domain: 'solarbloc.eu', country: 'unknown' },
      { name: 'Example GmbH', domain: 'example.example', country: ' ' },
    ]) {
      let liveCalls = 0;
      const invoke = vi.fn(async (tool: string, input: { url?: string }) => {
        if (tool === 'social.search') {
          return {
            data: {
              results: [
                {
                  url: 'https://www.linkedin.com/in/mario-rossi',
                  title: `Mario Rossi - Purchasing Manager - ${euCompany.name} | LinkedIn`,
                },
              ],
            },
            costCents: 0,
          };
        }
        if (tool === 'social.fetch' && input.url?.startsWith('https://archive.org/wayback/available')) {
          return { data: { status: 200, ok: true, text: '{"archived_snapshots":{}}' }, costCents: 0 };
        }
        if (tool === 'social.fetch') {
          liveCalls += 1;
          return { data: { status: 200, ok: true, text: 'should never be called' }, costCents: 0 };
        }
        return { data: { results: [] }, costCents: 0, degraded: true };
      });

      const adapter = new SocialPresenceContactAdapter({
        broker: { invoke } as never,
        extract: async () => [{ full_name: 'Mario Rossi', title: 'Purchasing Manager' }],
      });
      const result = await adapter.discoverContacts(euCompany, { workspaceId: 'ws-1', runId: 'run-1' } as never);
      expect(liveCalls).toBe(0);
      expect(result.diagnostics).toMatchObject({ social_l2_jurisdiction_blocked: 1 });
      expect(result.contacts[0]).toMatchObject({ fullName: 'Mario Rossi', license: 'public-index' });
    }
  });

  it('Run 6 Tail #2 regression: compacts over-long Exa People buying-committee queries cleanly <= 300 chars on token boundaries preserving company, domain, and priority roles', async () => {
    const longCompany = {
      name: 'Süddeutsche Photovoltaik Energie- und Gebäudetechnik Großhandelsgesellschaft mbH & Co. KG',
      domain: 'sueddeutsche-photovoltaik-grosshandel.de',
      country: 'DE',
    };
    const overlongRaw = `${longCompany.name} ${longCompany.domain} ` +
      '"Head of Procurement" OR "Leiter Einkauf" OR "Einkaufsleiter" OR "Purchasing Manager" OR "Supply Chain Director" ' +
      '"Technischer Leiter" OR "Head of Engineering" OR "Projektleiter Photovoltaik" OR "CTO" OR "System Architect" ' +
      '"Geschäftsführer" OR "Managing Director" OR "Vorstand" OR "Prokurist" OR "CEO"';
    expect(overlongRaw.length).toBeGreaterThan(EXA_PEOPLE_QUERY_MAX_CHARS);

    const compacted = compactExaPeopleQuery({
      rawQuery: overlongRaw,
      companyName: longCompany.name,
      domain: longCompany.domain,
      country: longCompany.country,
    });
    expect(compacted.length).toBeGreaterThanOrEqual(1);
    expect(compacted.length).toBeLessThanOrEqual(EXA_PEOPLE_QUERY_MAX_CHARS);
    expect(compacted).toContain(longCompany.name);
    expect(compacted).toContain(longCompany.domain);
    // No unbalanced double quotes and no trailing dangling OR
    expect((compacted.match(/"/gu) ?? []).length % 2).toBe(0);
    expect(compacted).not.toMatch(/\bOR\s*$/iu);

    // Extreme case: company name itself > 300 chars still preserves domain and never exceeds 300
    const extreme = compactExaPeopleQuery({
      rawQuery: 'x'.repeat(400),
      companyName: 'Very Long International Photovoltaic Solutions Engineering '.repeat(8),
      domain: 'extreme-solar.de',
      country: 'DE',
    });
    expect(extreme.length).toBeLessThanOrEqual(EXA_PEOPLE_QUERY_MAX_CHARS);
    expect(extreme).toContain('extreme-solar.de');

    // End-to-end adapter call verifies social.search_exa_people receives <= 300 chars
    const seenExaQueries: string[] = [];
    const invoke = vi.fn(async (tool: string, input: { query?: string }) => {
      if (tool === 'social.search_exa_people') {
        seenExaQueries.push(String(input.query ?? ''));
        return { data: { results: [] }, costCents: 0 };
      }
      return { data: { results: [] }, costCents: 0 };
    });
    const adapter = new SocialPresenceContactAdapter({
      broker: { invoke } as never,
      extract: async () => [],
    });
    await adapter.discoverContacts(longCompany, { workspaceId: 'ws-1', runId: 'run-1' } as never);
    expect(seenExaQueries).toHaveLength(1);
    expect(seenExaQueries[0]!.length).toBeGreaterThan(0);
    expect(seenExaQueries[0]!.length).toBeLessThanOrEqual(EXA_PEOPLE_QUERY_MAX_CHARS);
    expect(seenExaQueries[0]).toContain(longCompany.domain);
  });
});
