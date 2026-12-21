import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelGateway } from '../../model-gateway/model-gateway.ts';
import { judgeCompanyFitV3 } from './fit-v3.ts';

// Keep the model rejection fixed. Only evidence of making the target itself
// should confirm it, even after punctuation normalization by the fit pipeline.
async function checkPeer(product: string, quote: string, excluded: boolean, extra = '', excludePeers = true) {
  const gateway = {
    async generateStructured() {
      return { reportedModel: 'fixture', usage: { inputTokens: 0, outputTokens: 0 }, data: {
        verdict: 'mismatch', material_gate: 'fail', process_gate: 'not_applicable',
        role_gate: 'pass', business_model_gate: 'pass', primary_role: 'competitor_manufacturer',
        secondary_roles: [], purchase_basis: 'unknown', product_phrase: product, product_link: 'direct',
        relationship_quote: quote, supporting_quote: '', market_basis: 'local', reasons: ['fixture'],
      } };
    },
  } as unknown as ModelGateway;
  const text = quote + extra;
  const fit = await judgeCompanyFitV3({
    gateway, workspaceId: 'synthetic', runId: 'fixture',
    icp: { name: 'Open', targetMarkets: ['GB'], exclusions: [], companyAttributes: {
      peer_exclusions: { excluded_business_models: excludePeers ? ['与卖方直接竞争的同类制造厂'] : [] },
      buyer_spec: { selected_roles: [], confirmed_products: [product], direct_product_synonyms: [] },
    } },
    company: {
      name: 'Example Trading', id: 'sample', domain: 'example.com', country: 'GB', industry: null,
      visibleText: text, title: null, metaDescription: null, channelsSummary: '',
      salesPages: [{ url: 'https://example.com/items', text, fetchedAt: new Date().toISOString() }],
    },
  });
  assert.equal(fit.verdict, excluded ? 'mismatch' : 'weak', text);
  assert.equal(fit.transactionReview?.decision, excluded ? 'excluded' : 'pending', text);
  if (!excluded) assert.equal(fit.transactionReview?.reason, 'unsupported_exclusion', text);
  assert.equal(fit.buyerProof, undefined);
}

for (const quote of [
  'We manufacture and assemble industrial pumps in our own factory.',
  'We exclusively manufacture and sell our own industrial pumps and assemble industrial pumps in-house.',
  'Our industrial pumps are manufactured in our own factory.',
  'We manufacture everything in-house, including industrial pumps.',
  'We manufacture and process industrial pumps in our own factory.',
]) {
  test('same product made in-house – ' + quote, () => checkPeer('industrial pumps', quote, true));
}

for (const [product, quote] of [
  ['不锈钢水槽', '本公司在自有工厂生产商用厨房设备，配不锈钢水槽。'],
  ['工业泵', '本公司在自有工厂生产成套设备，含工业泵。'],
  ['工业泵', '本公司在自有工厂生产成套设备；机内含工业泵。'],
  ['Industriepumpen', 'Wir produzieren Anlagen mit Industriepumpen im eigenen Werk.'],
  ['工业泵', '本公司在自有工厂生产成套设备内含工业泵。'],
  ['industrial pumps', 'We manufacture machinery and assemble industrial pumps into every unit in our own factory.'],
  ['industrial pumps', 'We manufacture everything in-house, including systems fitted with industrial pumps.'],
  ['industrial pumps', 'We exclusively manufacture and sell our own equipment with industrial pumps.'],
  ['industrial pumps', 'Our systems with industrial pumps are manufactured in our own plant.'],
]) {
  test('component of a different product – ' + quote, () => checkPeer(product, quote, false));
}

test('same-product manufacturing still requires a peer exclusion and no independent buying evidence', async () => {
  const quote = 'We manufacture and assemble industrial pumps in our own factory.';
  await checkPeer('industrial pumps', quote, false, '', false);
  await checkPeer('industrial pumps', quote, false, ' We also buy industrial pumps from importers.');
  await checkPeer('industrial pumps', quote, false, ' We integrate industrial pumps into our equipment.');
  await checkPeer('industrial pumps', quote, false, ' We also distribute industrial pumps.');
});

test('the object before the component marker remains a peer product', async () => {
  await checkPeer('商用厨房设备', '本公司在自有工厂生产商用厨房设备，配不锈钢水槽。', true);
  await checkPeer('Anlagen', 'Wir produzieren Anlagen mit Industriepumpen im eigenen Werk.', true);
  await checkPeer('industrial pumps', 'We only manufacture and sell our own industrial pumps.', true, '', false);
});

test('a separate downstream object stays relevant even in the same sentence', async () => {
  await checkPeer('industrial pumps',
    'We manufacture industrial pumps in our factory and assemble industrial pumps into packaging lines in-house.', false);
  await checkPeer('industrial pumps',
    'We manufacture and assemble industrial pumps in our factory and use industrial pumps in production.', false);
  await checkPeer('industrial pumps',
    'We exclusively manufacture and sell our own industrial pumps and buy industrial pumps for resale.', false);
  await checkPeer('工业泵', '本公司在自有工厂生产成套设备含工业泵。', false);
  await checkPeer('工业泵', '本公司在自有工厂生产成套设备配工业泵。', false);
  await checkPeer('工业泵', '本公司在自有工厂生产工业泵配件。', false);
});

test('a connector inside the target product name is part of the object', async () => {
  await checkPeer('配电箱', '本公司在自有工厂生产低压配电箱。', true);
  await checkPeer('含油轴承', '本公司在自有工厂生产精密含油轴承。', true);
  await checkPeer('配电箱', '本公司在自有工厂生产开关柜，含低压配电箱。', false);
});

test('a second occurrence under a component predicate cannot complete the first manufacturing object', async () => {
  await checkPeer('配电箱', '本公司在自有工厂生产低压配电箱配件，含配电箱。', false);
  await checkPeer('含油轴承', '本公司在自有工厂生产精密含油轴承外壳，配含油轴承。', false);
});
