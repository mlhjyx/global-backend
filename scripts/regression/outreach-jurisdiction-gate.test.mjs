import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { evaluateDataRights } from '../../apps/api/dist/compliance/data-rights.engine.js';
import { normalizeJurisdiction } from '../../apps/api/dist/compliance/jurisdiction.js';
import { evaluateMultiChannelOutreachPolicy } from '../../apps/api/dist/outreach/multi-channel-playbook.js';
import { ContactEligibilityService } from '../../apps/api/dist/outreach/contact-eligibility.service.js';

const markets = ['PL', 'CZ', 'DK', 'IT', 'ES', 'CH', 'CA', 'CN'];
for (const country of markets) {
  test(`JURIS-01 ${country}: no default marketing permission for a company or person`, () => {
    for (const isPersonalEmail of [true, false]) {
      const input = { country: ` ${country.toLowerCase()} `, isPersonalEmail, companyName: 'Example' };
      const decision = evaluateMultiChannelOutreachPolicy({ ...input, hasPurposeEvidence: true });
      assert.equal(decision.emailPolicy, 'CONSENT_REQUIRED');
      assert.equal(decision.emailAllowedNow, false);
      assert.ok(decision.recommendedSequence.includes('vendor_portal'));
      assert.ok(decision.recommendedSequence.includes('inbound_inquiry_only'));
      assert.equal(evaluateMultiChannelOutreachPolicy({ ...input, hasExplicitConsent: true }).emailAllowedNow, true);
      assert.equal(evaluateMultiChannelOutreachPolicy({
        ...input, hasExplicitConsent: true, diffusionCommerciale: false,
      }).emailAllowedNow, false);
    }
    for (const dataClass of ['green', 'amber', 'red']) {
      const context = {
        dataClass, action: 'OUTREACH', subjectCountry: country,
        subjectJurisdiction: normalizeJurisdiction(country), processorJurisdiction: 'US',
      };
      const rule = { subjectJurisdiction: '*', processorJurisdiction: '*', dataClass, action: '*', effect: 'ALLOW' };
      const confirmed = { ...context, verifiedMarketingConsent: true, lawfulBasis: { basis: 'consent', ref: 'record' } };
      assert.equal(evaluateDataRights(context, []).allowed, false);
      assert.equal(evaluateDataRights({ ...context, lawfulBasis: confirmed.lawfulBasis }, [rule]).allowed, false);
      assert.equal(evaluateDataRights(confirmed, [rule]).allowed, true);
      assert.equal(evaluateDataRights(confirmed, [{ ...rule, effect: 'DENY' }]).allowed, false);
      assert.equal(evaluateDataRights({ ...confirmed, suppressed: true }, [rule]).reason, 'suppressed');
      assert.equal(evaluateDataRights({ ...context, action: 'STORE' }, []).allowed, true);
    }
  });
}

test('JURIS-01 eligibility exposes reply separately and checks exact consent target', async t => {
  const previous = process.env.PII_KEYRING_JSON;
  t.after(() => {
    if (previous === undefined) delete process.env.PII_KEYRING_JSON;
    else process.env.PII_KEYRING_JSON = previous;
  });
  process.env.PII_KEYRING_JSON = JSON.stringify({ activeKeyId: 'test', keys: { test: randomBytes(32).toString('hex') } });
  const ws = randomUUID(), point = randomUUID(), buyer = randomUUID();
  const email = 'purchasing@example.invalid';
  for (const country of markets) {
    let state = 'VALID';
    const service = new ContactEligibilityService({
      withWorkspace: async (scope, run) => {
        assert.equal(scope, ws);
        return run({ $queryRaw: async (sql, ...params) => sql.join(' ').includes('FROM contact_point cp')
          ? [{ id: point, company_id: buyer, verification_state: state, value: params[1].values[0] }]
          : [{ id: buyer, country, commercial: null }] });
      },
    });
    const target = { contactPointId: point, buyerCompanyId: buyer };
    const [missing] = await service.check(ws, [email], target);
    assert.equal(missing.allowedActions.includes('outreach'), false);
    assert.ok(missing.allowedActions.includes('reply'));
    const [verified] = await service.check(ws, [email], { ...target, hasExplicitConsent: true });
    assert.ok(verified.allowedActions.includes('outreach'));
    const [other] = await service.check(ws, [email], { ...target, contactPointId: randomUUID(), hasExplicitConsent: true });
    assert.deepEqual(other.allowedActions, []);
    state = 'INVALID';
    assert.deepEqual((await service.check(ws, [email], target))[0].allowedActions, ['display', 'match']);
  }
});
