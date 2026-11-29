import { describe, expect, it } from 'vitest';
import {
  extractSocialProfileTitle,
  extractStructuredTeamPageText,
  inferTitleFromPageContext,
} from './team-context-title';

describe('team-context-title (Wave 3 Issue #6: DOM headings & LinkedIn snippet title extraction)', () => {
  it('preserves h2/h3 section headings and card subtitles from team/management HTML', () => {
    const html = `<!doctype html>
<html>
<body>
  <div id="CybotCookiebotDialog">Alle akzeptieren Cookiebot</div>
  <main>
    <h1>Unser Team</h1>
    <section>
      <h2>Geschäftsführung</h2>
      <div class="team-card">
        <div class="name">Dr. Klaus Weber</div>
        <div class="email">k.weber@solarwerk.de</div>
      </div>
    </section>
    <section>
      <h3>Einkauf</h3>
      <div class="team-card">
        <p>Sabine Meier</p>
        <p class="subtitle">Leiterin Beschaffung Photovoltaik</p>
        <a href="mailto:s.meier@solarwerk.de">s.meier@solarwerk.de</a>
      </div>
      <div class="team-card">
        <p>Thomas Lindner</p>
        <a href="mailto:t.lindner@solarwerk.de">t.lindner@solarwerk.de</a>
      </div>
    </section>
    <section>
      <h3>Vertrieb</h3>
      <div class="team-card">
        <p>Jonas Becker</p>
        <a href="mailto:j.becker@solarwerk.de">j.becker@solarwerk.de</a>
      </div>
    </section>
  </main>
</body>
</html>`;

    const structured = extractStructuredTeamPageText(html);
    expect(structured).toContain('## Geschäftsführung');
    expect(structured).toContain('## Einkauf');
    expect(structured).toContain('## Vertrieb');
    expect(structured).not.toContain('Cookiebot');

    expect(inferTitleFromPageContext('Klaus Weber', structured, { name: 'Solarwerk GmbH' })).toBe(
      'Geschäftsführung',
    );
    expect(inferTitleFromPageContext('Sabine Meier', structured, { name: 'Solarwerk GmbH' })).toBe(
      'Leiterin Beschaffung Photovoltaik',
    );
    expect(inferTitleFromPageContext('Thomas Lindner', structured, { name: 'Solarwerk GmbH' })).toBe(
      'Einkauf',
    );
    expect(inferTitleFromPageContext('Jonas Becker', structured, { name: 'Solarwerk GmbH' })).toBe(
      'Vertrieb',
    );
  });

  it('never inherits generic non-role headings like Unser Team or Kontakt', () => {
    const text = ['## Unser Team', 'Max Mustermann', 'max@acme.de'].join('\n');
    expect(inferTitleFromPageContext('Max Mustermann', text, { name: 'Acme GmbH' })).toBeUndefined();
  });

  it('extracts clean LinkedIn titles from Name - Title at Company, Name | Title | Company, Name · Title, and snippets', () => {
    const abo = { name: 'ABO Energy GmbH', domain: 'aboenergy.com' };

    expect(
      extractSocialProfileTitle({
        headlineSegments: ['Anna Schmidt', 'Procurement Manager at ABO Energy'],
        personNames: ['Anna Schmidt'],
        company: abo,
      }),
    ).toBe('Procurement Manager');

    expect(
      extractSocialProfileTitle({
        headlineSegments: ['Anna Schmidt', 'Head of Purchasing', 'ABO Energy'],
        personNames: ['Anna Schmidt'],
        company: abo,
      }),
    ).toBe('Head of Purchasing');

    // Company-only headline falls back to snippet!
    expect(
      extractSocialProfileTitle({
        headlineSegments: ['Lukas Bauer', 'ABO Energy GmbH'],
        personNames: ['Lukas Bauer'],
        snippet: 'Lukas Bauer - Einkaufsleiter bei ABO Energy GmbH · Location: Wiesbaden',
        company: abo,
      }),
    ).toBe('Einkaufsleiter');

    // Name-only headline ("Name | LinkedIn") extracts title from snippet while ignoring Former/Previously clauses!
    expect(
      extractSocialProfileTitle({
        headlineSegments: ['Kieran Nolan'],
        personNames: ['Kieran Nolan'],
        snippet: 'Former Intern at OtherCorp. Purchasing Manager at Tavia Energy S.r.l. (2020-2026)',
        company: { name: 'Tavia Energy S.r.l.', domain: 'taviaenergy.example' },
      }),
    ).toBe('Purchasing Manager');
  });
});
