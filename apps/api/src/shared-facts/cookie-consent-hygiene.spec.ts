import { describe, expect, it } from 'vitest';
import {
  isCookieConsentOnlyText,
  isSpaShellHtml,
  stripCookieBoilerplateText,
  stripCookieConsentOverlays,
} from './cookie-consent-hygiene';

describe('cookie-consent-hygiene (Wave 3 Issue #1: SPA & CMP overlay resilience)', () => {
  it('strips Cookiebot, Usercentrics, and OneTrust DOM overlays while preserving business prose', () => {
    const html = `<!doctype html><html><body>
      <div id="CybotCookiebotDialog" class="cookie-banner">
        <div>Diese Website verwendet Cookies. <button>Alle akzeptieren</button><button>Cookie-Einstellungen</button></div>
      </div>
      <div id="usercentrics-root" class="uc-center-container">
        <p>Powered by Usercentrics Consent Management Platform</p>
        <button>Accept all</button>
      </div>
      <section id="onetrust-banner-sdk">We value your privacy. Accept all cookies. Reject all.</section>
      <main>
        <h1>ABO Energy GmbH & Co. KGaA</h1>
        <p>Wir entwickeln und errichten Wind- und Solarparks sowie Batteriespeicher in 16 Laendern weltweit.</p>
      </main>
    </body></html>`;

    const cleaned = stripCookieConsentOverlays(html);
    expect(cleaned).not.toContain('CybotCookiebotDialog');
    expect(cleaned).not.toContain('Alle akzeptieren');
    expect(cleaned).not.toContain('Usercentrics');
    expect(cleaned).not.toContain('onetrust-banner-sdk');
    expect(cleaned).toContain('ABO Energy GmbH');
    expect(cleaned).toContain('Wind- und Solarparks');
  });

  it('never strips a mislabeled outer wrapper that contains <main> or <h1>', () => {
    const html = `<div class="cookie-consent-wrapper"><main><h1>SolarClarity B.V.</h1><p>European wholesale distributor of solar modules and inverters.</p></main></div>`;
    const cleaned = stripCookieConsentOverlays(html);
    expect(cleaned).toContain('SolarClarity B.V.');
    expect(cleaned).toContain('European wholesale distributor');
  });

  it('strips multi-lingual cookie consent boilerplate text while keeping real prose intact', () => {
    expect(
      stripCookieBoilerplateText(
        'Diese Website verwendet Cookies zur Analyse. Alle akzeptieren | Cookie-Einstellungen | Nur notwendige | Powered by Cookiebot',
      ),
    ).toBe('');

    const mixed =
      'We value your privacy. This website uses cookies to improve experience. Accept all cookies. Manage preferences. SolarClarity distributes PV modules and hybrid inverters across Benelux and DACH.';
    const stripped = stripCookieBoilerplateText(mixed);
    expect(stripped).toBe(
      'SolarClarity distributes PV modules and hybrid inverters across Benelux and DACH.',
    );
  });

  it('identifies cookie-consent-only stubs accurately without false positives', () => {
    expect(isCookieConsentOnlyText('Alle akzeptieren Cookie-Einstellungen')).toBe(true);
    expect(isCookieConsentOnlyText('Accept all cookies | Reject all | OneTrust')).toBe(true);
    expect(
      isCookieConsentOnlyText(
        'SolarClarity is a B2B photovoltaic wholesaler supplying installers across Europe.',
      ),
    ).toBe(false);
  });

  it('detects empty/thin (<80 chars) and SPA shell HTML cleanly', () => {
    const spaShell =
      '<!doctype html><html><body><div id="root"></div><noscript>Please enable JavaScript to continue.</noscript><p>Loading solar portal...</p></body></html>';
    expect(isSpaShellHtml(spaShell, 'Loading solar portal...')).toBe(true);

    const thinNuxt =
      '<!doctype html><html><body><div id="__nuxt">' +
      'Short teaser text '.repeat(6) +
      '</div></body></html>';
    expect(isSpaShellHtml(thinNuxt, 'Short teaser text '.repeat(6))).toBe(true);

    const richStatic =
      '<!doctype html><html><body><main><p>' +
      'Photovoltaik Grosshandel fuer Installateure in Deutschland. '.repeat(6) +
      '</p></main></body></html>';
    expect(
      isSpaShellHtml(
        richStatic,
        'Photovoltaik Grosshandel fuer Installateure in Deutschland. '.repeat(6),
      ),
    ).toBe(false);
  });
});
