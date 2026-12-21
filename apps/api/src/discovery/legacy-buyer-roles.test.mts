import assert from 'node:assert/strict';
import test from 'node:test';
import {
  coverageBuyerRole, planBuyerSegments, profileBuyerSegments, resolveLegacyBuyerRoles,
} from './buyer-segments.ts';
import { BUYER_ROLES, RELATIONSHIP_ROLES } from './buyer-verification.ts';

const fixture = {
  priority: 1, keywords: ['pump'], rationale: 'fixture', source_class: 'public_intelligence',
  filters: { country: 'DE', source_hint: 'public_web', trade_side: 'distributor', buyer_segment: 'product_channel' },
};
function plan(attrs: object) {
  return planBuyerSegments([fixture, fixture], { confirmed_products: ['industrial pump'], ...attrs });
}

test('canonical buyers map to themselves, non-buyers and unknowns never become buyer preferences', () => {
  for (const role of RELATIONSHIP_ROLES) {
    const mapped = resolveLegacyBuyerRoles({ trade_side: role });
    if (BUYER_ROLES.some(buyer => buyer === role)) {
      assert.equal(mapped.status, 'mapped');
      assert.deepEqual(mapped.roles, [role]);
    } else {
      assert.equal(mapped.status, 'needs_review');
      assert.deepEqual(mapped.roles, []);
      assert.deepEqual(mapped.routes, []);
    }
  }
});

test('documented aliases resolve consistently without collapsing distinct search terms', () => {
  const cases = [
    ['distributor', 'distributor', 'wholesaler', 'importer', '进口商', '分销商', '批发商', '经销商'],
    ['project_contractor', 'epc', 'installer', 'developer', 'epc_integrator', 'system_integrator', '安装商', '工程总包'],
    ['oem_integrator', 'OEM', 'oem_buyer', '整机厂', '设备配套'],
    ['end_user_factory', 'end_buyer', 'factory_direct', '终端工厂'],
    ['retail_private_label', 'retailer', '零售连锁'],
  ];
  for (const [expected, ...aliases] of cases) {
    for (const alias of aliases) {
      const attrs = { buyer_spec: { trade_side: '  ' + alias + '  ' }, trade_side: '采购方' };
      const result = resolveLegacyBuyerRoles(attrs);
      assert.deepEqual(result.roles, [expected]);
      assert.equal(result.source, 'buyer_spec.trade_side');
      assert.equal(result.status, 'mapped');
    }
  }
  const mixed = { trade_side: ['分销＋EPC 集成', '批发商', 'OEM、终端工厂', 'retailer / brand_sourcing'] };
  assert.deepEqual(resolveLegacyBuyerRoles(mixed).roles, [
    'distributor', 'project_contractor', 'oem_integrator', 'end_user_factory', 'retail_private_label', 'brand_sourcing',
  ]);
  assert.deepEqual(resolveLegacyBuyerRoles(mixed).routes, ['distributor', 'epc', 'wholesaler', 'oem', 'factory_direct']);
  assert.deepEqual(plan({ trade_side: '分销＋EPC 集成' }).map(q => q.filters.trade_side).sort(), ['distributor', 'epc']);
});

test('missing, invalid, ambiguous and negated fields clear stale routes and identify the original field', () => {
  for (const trade_side of ['', ' ', [], 123, {}, '买方', '采购方', '客户', '包装采购方或进口方',
    '非经销商', '非终端工厂，仅分销', 'distributor+unknown_role', '["manufacturer","distributor"]']) {
    const attrs = { buyer_spec: { trade_side, target_roles: ['distributor'] }, trade_side: 'distributor' };
    const result = resolveLegacyBuyerRoles(attrs);
    assert.equal(result.status, 'needs_review');
    assert.equal(result.source, 'buyer_spec.trade_side');
    assert.equal(result.review.length, 1);
    assert.equal(coverageBuyerRole(attrs), null);
    const [q] = plan(attrs);
    assert.equal(q.filters.trade_side, undefined);
    assert.equal(q.filters.buyer_segment, undefined);
    assert.match(q.rationale, /请核对原画像/u);
  }
  for (const attrs of [{}, { business_model: 'distributor' }, { buyer_spec: { target_roles: ['distributor'] } }]) {
    assert.deepEqual(resolveLegacyBuyerRoles(attrs).review, [{ index: null, reason: 'missing' }]);
    assert.equal(plan(attrs)[0].filters.trade_side, undefined);
  }
  assert.equal(coverageBuyerRole({ buyer_spec: { trade_side: null }, trade_side: '批发商' }), 'wholesaler');
});

test('mixed arrays retain independent known roles and source indices without echoing raw text', () => {
  const attrs = { trade_side: ['manufacturer', 'distributor', null, { other: true }, 'private-fixture'] };
  const result = resolveLegacyBuyerRoles(attrs);
  assert.deepEqual(result.roles, ['distributor']);
  assert.equal(result.source, 'trade_side');
  assert.deepEqual(result.review, [
    { index: 0, reason: 'unrecognized' }, { index: 2, reason: 'missing' },
    { index: 3, reason: 'invalid' }, { index: 4, reason: 'unrecognized' },
  ]);
  assert.equal(coverageBuyerRole(attrs), null);
  const [q] = plan(attrs);
  assert.equal(q.filters.trade_side, 'distributor');
  assert.match(q.rationale, /有 4 个买家角色/u);
  assert.doesNotMatch(JSON.stringify([result, q]), /private-fixture/u);
});

test('mapped roles without dedicated search terms preserve product searches and disclose the gap', () => {
  const attrs = { trade_side: '零售连锁' };
  assert.equal(coverageBuyerRole(attrs), null);
  const queries = plan(attrs);
  assert.equal(queries.length, 2);
  assert.match(queries[0].rationale, /暂缺专属检索方向：retail_private_label/u);
  assert.doesNotMatch(queries[0].rationale, /请核对原画像/u);
  assert.equal(queries[0].filters.trade_side, undefined);
  assert.equal(queries[0].filters.country, 'DE');
  assert.deepEqual(queries[0].keywords, ['industrial pump']);
});

test('explicit empty, selected and strict scopes preempt stale history and do not change model segments', () => {
  const attrs = { trade_side: 'distributor', buyer_spec: { selected_roles: [], trade_side: 'distributor' } };
  assert.equal(coverageBuyerRole(attrs), null);
  assert.deepEqual(profileBuyerSegments(attrs), []);
  assert.equal(plan(attrs)[0].filters.trade_side, undefined);
  assert.doesNotMatch(plan(attrs)[0].rationale, /核对原画像/u);
  const selected = { ...attrs, buyer_spec: { selected_roles: ['installer'] } };
  assert.equal(coverageBuyerRole(selected), 'installer');
  const strict = { ...selected, product_scope: { strictBuyerRoles: true, selectedBuyerRoles: ['factory_direct'] } };
  assert.deepEqual(profileBuyerSegments(strict), ['end_user']);
  assert.deepEqual(plan(strict).map(q => q.filters.trade_side), ['factory_direct', 'factory_direct']);
  const system = { trade_side: 'system_integrator' };
  assert.equal(coverageBuyerRole(system), 'epc');
  assert.deepEqual(profileBuyerSegments(system), ['oem_integrator']);
  assert.deepEqual(profileBuyerSegments({ trade_side: '零售连锁' }), []);
});

test('a confirmed scenario keeps its assigned role, market, and query count', () => {
  const q = { ...fixture, filters: { ...fixture.filters, procurement_scenario: 'distribution' } };
  const queries = planBuyerSegments([q], { confirmed_products: ['industrial pump'], trade_side: '买方' });
  assert.equal(queries.length, 1);
  assert.equal(queries[0].filters.trade_side, 'distributor');
  assert.equal(queries[0].filters.country, 'DE');
});
