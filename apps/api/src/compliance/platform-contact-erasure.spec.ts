import { randomBytes } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { platformContactKeys, platformPrivateDigest } from './platform-contact-erasure';

describe('platform contact identity keys', () => {
  beforeEach(() => {
    vi.stubEnv('PLATFORM_CONTACT_ERASURE_KEY', randomBytes(32).toString('base64'));
  });
  afterEach(() => vi.unstubAllEnvs());

  it('binds normalized names to normalized company domains', () => {
    const keys = platformContactKeys({ names: ['Casey Rivera'], companyDomain: 'north.example' });
    expect(keys).toHaveLength(1);
    expect(platformContactKeys({ names: ['  CASEY RIVERA  '], companyDomain: 'https://WWW.North.Example./about' }))
      .toEqual(keys);
    expect(platformContactKeys({ names: ['Casey Rivera'], companyDomain: 'south.example' })).not.toEqual(keys);
    expect(keys).not.toContain(platformPrivateDigest('contact-name', 'casey rivera'));
  });

  it.each([undefined, null, '  ', 'localhost'])('omits the name key when the domain is %s', (companyDomain) => {
    expect(platformContactKeys({ names: ['Casey Rivera'], companyDomain })).toEqual([]);
  });

  it('keeps email and phone keys independent of the company and compatible with existing tombstones', () => {
    const identity = { emails: ['  Fixture@Example.test  '], phones: ['+1 (202) 555-0102'] };
    const keys = [
      platformPrivateDigest('contact-email', 'fixture@example.test'),
      platformPrivateDigest('contact-phone', '+12025550102'),
    ];
    expect(platformContactKeys(identity)).toEqual(keys);
    expect(platformContactKeys({ ...identity, companyDomain: 'south.example' })).toEqual(keys);
  });
});
