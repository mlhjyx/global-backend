import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { companyChannelDelivery } from '../../apps/api/dist/lead/company-channel-delivery.js';
import { buildLeadQualifiedSnapshot } from '../../apps/api/dist/lead/lead-qualified-snapshot.js';
import { validateIntegrationEvent } from '../../apps/api/dist/relay/event-registry.js';

const portal = { channel: 'supplier_portal', value: 'https://sourcing.example.org/buyer/register',
  source_url: 'https://buyer.example.com/procurement', status: 'VALID' };
const row = { ...portal, subject_verified: true };
const project = (...rows) => companyChannelDelivery({ company_channels: rows, social_profiles: [], contact_points: [] });

test('consumer-first rollout, verified public HTTPS only, no upgrade of unreviewed sources', () => {
  delete process.env.LEAD_SUPPLIER_PORTAL_DELIVERY;
  assert.deepEqual(project(row).company_channels, []);
  process.env.LEAD_SUPPLIER_PORTAL_DELIVERY = 'on';
  for (const change of [{ subject_verified: false }, { subject_verified: undefined }, { review: 'PENDING' },
    { source_url: null }, { source_url: 'http://buyer.example.com' }, { suppression: { suppressed: true } },
    { status: 'INVALID' }, ...['http://buyer.example.com', 'https://127.0.0.1', 'https://id@buyer.example.com',
      portal.value + '?token=test', portal.value + '#fragment'].map(value => ({ value }))]) {
    assert.deepEqual(project({ ...row, ...change }).company_channels, [], JSON.stringify(change));
  }
  assert.deepEqual(project(row, row).company_channels, [portal]);
  const alias = { ...row, channel: 'form_url', value: row.value + '/' };
  assert.deepEqual(project(alias, row).company_channels, [portal]);
  assert.deepEqual(project(row, alias).company_channels, [portal]);
});

test('initial and refresh relay preserve a pure C1 portal and mixed channels without personal refs', () => {
  process.env.LEAD_SUPPLIER_PORTAL_DELIVERY = 'on';
  const lead = { id: randomUUID(), workspaceId: randomUUID(), icpId: randomUUID(), fitVerdict: 'match',
    totalScore: 88, scores: {}, scoreDetail: null, fitReasons: null };
  const company = { id: randomUUID(), name: 'Buyer', domain: 'buyer.example.com', country: null, contacts: [] };
  const envelope = { workspaceId: lead.workspaceId, aggregateType: 'Lead', aggregateId: lead.id };
  for (const channels of [[row], [row, { ...row, channel: 'email', value: 'info@buyer.example.com' }]]) {
    const delivery = { company_channels: channels, social_profiles: [], contact_points: [], identifiers: {},
      company_profile: { carried_brands: [] }, signals: [], evidence: [], fit: { reason_codes: [] } };
    const payload = buildLeadQualifiedSnapshot({ lead, company, icpVersion: 1, delivery });
    assert.deepEqual(payload.company_channels[0], portal);
    assert.equal(payload.company_channels.length, channels.length);
    assert.deepEqual(payload.contact_refs, []);
    assert.equal(payload.personal_data_class, 'company_facts_only');
    assert.ok(validateIntegrationEvent({ ...envelope, eventType: 'LeadQualified', schemaVersion: 2, payload }));
    const refresh = { ...envelope, eventType: 'LeadQualifiedContactsRefreshed', schemaVersion: 1,
      payload: { lead_id: lead.id, canonical_company_id: company.id, qualification_event_id: randomUUID(),
        revision: 2, contact_refs: [], ...project(...channels) } };
    assert.deepEqual(refresh.payload.company_channels, payload.company_channels);
    assert.ok(validateIntegrationEvent(refresh));
    refresh.payload.company_channels[0].source_url = null;
    assert.equal(validateIntegrationEvent(refresh), false);
  }
});
