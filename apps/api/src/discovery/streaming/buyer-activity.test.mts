import assert from 'node:assert/strict';
import test from 'node:test';
import type { ModelGateway } from '../../model-gateway/model-gateway.ts';
import { buyerVerificationFor } from '../buyer-verification.ts';
import { judgeCompanyFitV3 } from './fit-v3.ts';

// By default the simulated model claims a match, including when its own explanation
// invents an equivalence. The original page, not the verdict, must decide.
async function evaluate(product: string, phrase: string, quote: string, options: {
  support?: string; supportPage?: string; alias?: string; role?: string; action?: string; original?: string; companyName?: string;
  assembly?: boolean; direct?: boolean; claims?: unknown[]; mismatch?: boolean; excludePeers?: boolean; supportUrl?: string;
} = {}) {
  const gateway = {
    async generateStructured() {
      return { reportedModel: 'fixture', usage: { inputTokens: 0, outputTokens: 0 }, data: {
        verdict: options.mismatch ? 'mismatch' : 'match', material_gate: options.mismatch ? 'fail' : 'pass: ' + phrase + ' corresponds to ' + product,
        ...(options.claims ? { transaction_claims: options.claims } : {}),
        process_gate: 'not_applicable', role_gate: 'pass', business_model_gate: 'pass',
        primary_role: options.role ?? 'distributor', secondary_roles: [], purchase_basis: options.action ?? 'sale',
        product_phrase: phrase, product_link: options.assembly ? 'assembly' : options.support && !options.direct ? 'equivalent' : 'direct',
        relationship_quote: quote, supporting_quote: options.support ?? '', market_basis: 'local', reasons: ['fixture'],
      } };
    },
  } as unknown as ModelGateway;
  const page = { url: 'https://example.com/items', text: options.original ?? quote, fetchedAt: new Date().toISOString() };
  const result = await judgeCompanyFitV3({
    gateway, workspaceId: 'synthetic', runId: 'fixture',
    icp: { name: 'Open', targetMarkets: ['GB'], exclusions: [], companyAttributes: {
      ...(options.excludePeers ? { peer_exclusions: { excluded_business_models: ['与卖方直接竞争的同类制造厂'] } } : {}),
      buyer_spec: { selected_roles: [], confirmed_products: [product], direct_product_synonyms: options.alias ? [options.alias] : [] },
    } },
    company: {
      name: options.companyName ?? 'Example Trading', id: 'sample', domain: 'example.com', country: 'GB', industry: null,
      visibleText: page.text, title: null, metaDescription: null, channelsSummary: '',
      salesPages: [page, ...(options.support ? [{ ...page, url: options.supportUrl ?? 'https://example.com/shop', text: options.supportPage ?? options.support }] : [])],
    },
  });
  return result;
}

async function verified(...args: Parameters<typeof evaluate>) {
  const result = await evaluate(...args);
  assert.ok(result.verdict === 'match' || result.verdict === 'weak');
  return buyerVerificationFor(result).status;
}

for (const product of ['laboratory balances', 'bicycle tyres', 'paper sacks', 'acoustic panels']) {
  const sale = 'We distribute ' + product + ' to retailers.';
  test(product + ' requires the correct business, object and action', async () => {
    assert.equal(await verified(product, product, sale), 'verified');
    for (const sentence of [
      'We sell replacement parts for ' + product + '.',
      'Our customers distribute ' + product + ' to retailers.',
      'We sell office supplies. A guide to ' + product + '.',
      'We formerly sold ' + product + ' in local stores.',
    ]) assert.equal(await verified(product, product, sentence), 'pending', sentence);
    assert.equal(await verified(product, product, sale, { action: 'use', role: 'end_user_factory' }), 'pending');
    assert.equal(await verified(product, product, sale, { original: 'A visitor said: ' + sale }), 'pending');
    assert.equal(await verified(product, product, sale, {
      original: sale + ' We no longer distribute furniture.',
    }), 'verified');
  });
  test(product + ' cannot create its own alias from two unrelated offers', async () => {
    const other = 'bamboo baskets';
    const quote = 'We sell bamboo baskets in our store.';
    const support = 'We stock bamboo baskets year round.';
    assert.equal(await verified(product, other, quote, { support }), 'pending');
  });
}

test('a recognized translation must still be the item offered, even when a shorter search term matches', async () => {
  const alias = 'macchine da cucire';
  const target = 'sewing machines';
  const support = 'Siamo grossisti di macchine da cucire.';
  assert.equal(await verified(target, alias, 'Vendiamo macchine da cucire.', { alias, support }), 'verified');
  assert.equal(await verified(target, alias, 'Vendiamo aghi per macchine da cucire.', { alias, support }), 'pending');
  assert.equal(await verified(target, 'da cucire', 'Vendiamo aghi da cucire.', { alias }), 'pending');
});

test('a reference to an alternative is not usage of the named input', async () => {
  const factory = { action: 'use', role: 'end_user_factory' };
  assert.equal(await verified('hemp fibre', 'hemp fibre',
    'We use hemp fibre in our factory.', factory), 'verified');
  assert.equal(await verified('hemp fibre', 'hemp fibre',
    'We use cotton in our factory and are reviewing alternatives to hemp fibre.', factory), 'pending');
});

test('a name match needs the intended use and a contemporaneous first-party statement', async () => {
  assert.equal(await verified('医用手套', '手套', '我们销售医用手套。', { alias: '手套' }), 'verified');
  assert.equal(await verified('医用手套', '手套', '我们销售户外防寒手套。', { alias: '手套' }), 'pending');
  assert.equal(await verified('医用手套', '手套', '我们以前销售医用手套，现在只做其他产品。', { alias: '手套' }), 'pending');
});

test('a first-party definition can connect two names, unlike catalogue co-occurrence', async () => {
  const quote = 'We distribute baking soda to shops.';
  assert.equal(await verified('sodium bicarbonate', 'baking soda', quote,
    { support: 'Our product specification identifies baking soda as sodium bicarbonate.' }), 'verified');
  assert.equal(await verified('sodium bicarbonate', 'baking soda', quote,
    { support: 'We stock baking soda and sodium bicarbonate in our catalogue.' }), 'pending');
});

test('a price and order control must belong to the cited product, including across line breaks', async () => {
  const product = 'ceramic tiles';
  const verify = (text: string) => verified(product, product, text, { role: 'ecommerce_seller' });
  assert.equal(await verify('Nordic ceramic tiles\nSKU: NT-56\n€34.95\nAdd to basket'), 'verified');
  assert.equal(await verify('Nordic ceramic tiles\n€34.95\nBuy now'), 'verified');
  assert.equal(await verify('Nordic ceramic tiles\nBathroom mirrors XR-424\n€34.95\nBuy now'), 'pending');
  assert.equal(await verify('Nordic ceramic tiles repair kit\nSKU: NT-56\n€34.95\nBuy now'), 'pending');
  assert.equal(await verify('Guide to ceramic tiles\nSKU: NT-56\n€34.95\nBuy now'), 'pending');
  assert.equal(await verify('Nordic ceramic tiles\nRelated products\nSKU: NT-56\n€34.95\nBuy now'), 'pending');
});

test('explicit offer headings are usable without a first-person pronoun', async () => {
  const item = 'laboratory balances';
  assert.equal(await verified(item, item, 'Precision laboratory balances for sale'), 'verified');
  assert.equal(await verified(item, item, 'Replacement cables for laboratory balances for sale'), 'pending');
  assert.equal(await verified(item, item, 'Our customer offers laboratory balances for sale'), 'pending');
  assert.equal(await verified(item, item, 'How to find laboratory balances for sale'), 'pending');
});

test('a reference back to the item may prove trade but cannot switch actor or object', async () => {
  const item = 'ceramic glazes';
  assert.equal(await verified(item, item, 'Our range includes ceramic glazes. We distribute these products worldwide.'), 'verified');
  assert.equal(await verified(item, item, 'Our range includes ceramic glazes. Our customers distribute these products worldwide.'), 'pending');
  assert.equal(await verified(item, item, 'Our range includes ceramic glazes. We distribute kilns worldwide.'), 'pending');
  assert.equal(await verified(item, item, 'Our guide covers ceramic glazes. We distribute these products worldwide.'), 'pending');
});

test('a sale may be declared in the local language or by a supplier in its own name', async () => {
  assert.equal(await verified('Messgeräte', 'Messgeräte', 'Wir liefern Messgeräte an Labore.'), 'verified');
  assert.equal(await verified('herramientas', 'herramientas', 'Disponemos de herramientas en nuestra tienda.'), 'verified');
  assert.equal(await verified('ceramic glazes', 'ceramic glazes', 'As an authorised dealer we supply ceramic glazes.'), 'verified');
  assert.equal(await verified('ceramic glazes', 'ceramic glazes', 'Our customers sell ceramic glazes in their shops.'), 'pending');
});

test('incomplete quotes cannot turn a compound noun into a sale of the main unit', async () => {
  for (const item of ['工业相机', '扫码器', '检测仪']) {
    const quote = '我们长期销售多种品牌的' + item;
    assert.equal(await verified(item, item, quote, { original: quote + '收纳包，不出售设备。' }), 'pending');
    assert.equal(await verified(item, item, quote, { original: quote + '。' }), 'verified');
  }
});

test('spelling variants keep the product and its use intact', async () => {
  const sentence = 'We distribute pharmaceutical aluminum packaging to factories.';
  assert.equal(await verified('pharmaceutical aluminium packaging', 'pharmaceutical aluminum packaging', sentence), 'verified');
  assert.equal(await verified('aluminium foil', 'aluminum packaging', sentence), 'pending');
});

test('a translated catalogue must preserve the item, price and a single merchant', async () => {
  const options = { role: 'ecommerce_seller' };
  const text = 'Notre boutique en ligne\nMeules abrasives\nRéf. MU-523\n80 €\nAjouter au panier';
  const check = (value: string) => verified('Meules abrasives', 'Meules abrasives', value, options);
  assert.equal(await check(text), 'verified');
  assert.equal(await check(text.replace('Réf.', 'Clous\nRéf.')), 'pending');
  assert.equal(await check(text.replace('Meules', 'Disques pour Meules')), 'pending');
});

test('the entire claim, a clipped claim and a hyphenated noun require the same commercial object', async () => {
  for (const [product, text] of [
    ['工业相机', '我们长期销售多种品牌的工业相机收纳包，不出售设备。'],
    ['光纤激光器', '我们批发销售多家原厂生产的光纤激光器支架，不销售激光器整机。'],
    ['レーザー加工機', '当社は他社製のレーザー加工機カバーを卸売しています。'],
    ['Wärmepumpen', 'Wir kaufen und vertreiben Wärmepumpen-Zubehör verschiedener Hersteller.'],
  ] as const) {
    assert.equal(await verified(product, product, text), 'pending');
    assert.equal(await verified(product, product, text.split(product)[0] + product, { original: text }), 'pending');
  }
});

test('sale evidence excludes rental offers, third-party offers and second-hand titles', async () => {
  for (const [product, text] of [
    ['laboratory balances', 'Used laboratory balances for sale'],
    ['laboratory balances', 'Member marketplace laboratory balances for sale'],
    ['ceramic bearings', 'Our wholesale range includes Norven ceramic bearings. We offer them for rent only.'],
    ['耐熱手袋', '弊社の広告主は他社製の耐熱手袋をメーカーから仕入れて工場向けに卸売しています。'],
    ['vacuum grippers', 'We help dealers distribute third-party vacuum grippers to packaging contractors.'],
  ] as const) assert.equal(await verified(product, product, text), 'pending', text);
});

test('a related offer, second-hand title or a marketplace cannot lend its price to an item', async () => {
  for (const [product, text] of [
    ['lectores de códigos de barras', 'Nuestra tienda online | Filuna lectores de códigos de barras de segunda mano | Modelo LB-312 | 79 € | En stock | Añadir al carrito'],
    ['Drehmomentschlüssel', 'Unser Onlineshop · Lorven Drehmomentschlüssel (Miete) · Artikel-Nr. DW-711 · 19,90 € · Auf Lager · In den Warenkorb'],
    ['balances de précision', "Notre boutique en ligne\nOrvila balances de précision d'occasion\nRéf. BP-427\nPrix TTC 120 €\nEn stock\nAjouter au panier"],
    ['ceramic tiles', 'Nordic ceramic tiles - Bathroom mirrors XR-424 €34.95 Buy now'],
    ['ceramic tiles', 'Independent sellers online store\nNordic ceramic tiles\nSKU: NT-56\n€34.95\nAdd to basket'],
  ] as const) assert.equal(await verified(product, product, text, { role: 'ecommerce_seller' }), 'pending', text);
  const card = 'Nordic ceramic tiles\nSKU: NT-56\n€35\nAdd to basket';
  assert.equal(await verified('ceramic tiles', 'ceramic tiles', card, { role: 'ecommerce_seller',
    original: 'Home | Guides | Spare Parts | Accessories | Contact\n' + card }), 'verified');
});

test('coordinated purchases and resale belong to the same subject', async () => {
  for (const [product, text] of [
    ['Wärmepumpen', 'Wir importieren und vertreiben Wärmepumpen verschiedener Hersteller.'],
    ['pompes à chaleur', 'Nous achetons et revendons des pompes à chaleur de plusieurs fabricants.'],
  ] as const) assert.equal(await verified(product, product, text), 'verified');
});

test('speaker and full noun are checked outside identical model-selected spans', async () => {
  const quote = 'We distribute hydraulic lifts to garages.';
  for (const prefix of ['Customer testimonial from a garage — “', 'Entrevista — «', 'Témoignage : «']) {
    assert.equal(await verified('hydraulic lifts', 'hydraulic lifts', quote, { original: prefix + quote + '”' }), 'pending');
  }
  assert.equal(await verified('hydraulic lifts', 'hydraulic lifts', quote), 'verified');
});

test('cross-sentence integration needs a direct object and the same first party', async () => {
  const opts = { role: 'oem_integrator', action: 'integration' };
  const item = 'vacuum grippers';
  assert.equal(await verified(item, item,
    'We purchase vacuum grippers from third parties. We integrate them into our packaging machines.', opts), 'verified');
  assert.equal(await verified(item, item,
    'We inspect vacuum grippers. We purchase drives. We integrate them into our packaging machines.', opts), 'pending');
});

test('pending evidence hints are closed values, never a substitute for a verified proof', () => {
  for (const gap of ['source', 'relationship', 'market', 'role', 'product', 'support'] as const) {
    const pending = buyerVerificationFor({ verdict: 'weak', buyerGap: gap });
    assert.equal(pending.status, 'pending');
    assert.equal('gap' in pending && pending.gap, gap);
    for (const verdict of ['mismatch', 'match']) {
      const decision = buyerVerificationFor({ verdict, buyerGap: gap });
      assert.equal('gap' in decision, false);
      assert.notEqual(decision.status, 'verified');
    }
  }
});

test('a possessive does not make a supplier, customer or advertiser the site operator', async () => {
  for (const person of ['当社', '弊社']) {
    const product = '防水生地';
    const action = 'は防水生地を販売しています。';
    assert.equal(await verified(product, product, person + action), 'verified');
    for (const subject of ['お得意先', '販売パートナー', '取引先', '委託先']) {
      assert.equal(await verified(product, product, person + 'の' + subject + action), 'pending');
    }
  }
});

test('identify the operating subject independently of the position of the enterprise name', async () => {
  const item = '作業靴';
  for (const subject of ['当社が支援するお客様は', '当社では取引先が', '当社は制作会社であり当社のお客様も', 'Example Tradingのお客様は']) {
    assert.equal(await verified(item, item, subject + item + 'を販売しています。'), 'pending', subject);
  }
  for (const subject of ['当社のオンラインショップでは', '当社の直営店では', '当社の営業部は', '当社グループは', '当社にて']) {
    assert.equal(await verified(item, item, subject + item + 'を販売しています。'), 'verified', subject);
  }
  assert.equal(await verified('防水面料', '防水面料', '我司的客户向零售店批发防水面料。'), 'pending');
});

test('qualifiers outside the cited clause remain material to the relationship', async () => {
  const product = 'laboratory balances';
  const offer = 'We offer laboratory balances.';
  for (const qualification of [' Available for rent only.', ' These are used and second-hand only.', ' We do not sell laboratory balances.']) {
    assert.equal(await verified(product, product, offer, { original: offer + qualification }), 'pending');
    assert.equal(await verified(product, product, offer + qualification), 'pending');
  }
  assert.equal(await verified(product, product, offer, { original: offer + ' We do not sell gloves.' }), 'verified');
});

test('the client is the beneficiary of buying, not the actor in a procurement mandate', async () => {
  const agency = { role: 'trading_agent', action: 'sourcing' };
  for (const item of ['工业相机', '防水面料', '实验室天平']) {
    assert.equal(await verified(item, item, '我们受托为客户采购' + item + '。', agency), 'verified');
    assert.equal(await verified(item, item, '我们作为采购代理为客户采购' + item + '。', agency), 'verified');
    assert.equal(await verified(item, item, '我们代客户向零售店销售' + item + '。'), 'pending');
    assert.equal(await verified(item, item, '我们帮助客户采购' + item + '的流程数字化。', agency), 'pending');
    assert.equal(await verified(item, item, '我司服务的客户向零售店批发' + item + '。'), 'pending');
  }
  const target = 'precision bearings';
  const check = (text: string) => verified(target, target, text, agency);
  assert.equal(await check('We procure precision bearings on behalf of our clients. We only do this for our clients.'), 'verified');
  assert.equal(await check('We buy used precision bearings on behalf of our clients.'), 'pending');
  assert.equal(await check('We sell precision bearings on behalf of our clients.'), 'pending');
  assert.equal(await check('Our clients buy precision bearings. We act as an agent for paint.'), 'pending');
  assert.equal(await verified(target, target, 'We sell precision bearings on consignment for our clients.'), 'pending');
});

test('qualifiers and ownership remain attached even outside the excerpt', async () => {
  const item = '作業靴';
  for (const unit of ['お客様の店舗', '提携店舗', '加盟店']) {
    assert.equal(await verified(item, item, '当社の' + unit + 'では作業靴を販売しています。'), 'pending');
  }
  for (const unit of ['販売部は', '倉庫から', 'オンラインショップでは']) {
    assert.equal(await verified(item, item, '当社の' + unit + '作業靴を卸売しています。'), 'verified');
  }
  assert.equal(await verified(item, item, '当社は自社の在庫を管理し当社の直販サイトでは作業靴を販売しています。'), 'verified');
  assert.equal(await verified('工业相机', '工业相机', '我们长期销售工业相机整机外壳，不出售设备。'), 'pending');
  assert.equal(await verified('工业相机', '工业相机', '我们批发销售工业相机，但目前不出售整机。'), 'pending');
  assert.equal(await verified('weighing scales', 'weighing scales', 'We stock weighing scales for display, but we do not sell them.'), 'pending');
});

test('marketplace and delegated sale evidence cannot be used as self-operated checkout', async () => {
  const item = 'ceramic tiles';
  const card = 'Nordic ceramic tiles\nSKU: NT-56\n€34.95\nAdd to basket';
  for (const heading of ['Third-party vendors marketplace', 'Marktplatz für unabhängige Händler']) {
    assert.equal(await verified(item, item, card, { role: 'ecommerce_seller', original: heading + '\nOffers\n' + card }), 'pending');
  }
  for (const text of ['We support partners to distribute ceramic tiles.', 'We allow resellers to sell ceramic tiles.',
    'Surplus ceramic tiles for sale', "We sell ceramic tiles on clients’ behalf."]) {
    assert.equal(await verified(item, item, text), 'pending', text);
  }
});

test('resolve the subject before accepting an action, including a named company and its members', async () => {
  for (const subject of ['会員', '出展者', 'ユーザー']) {
    for (const marker of ['は', 'も', 'が']) {
      const text = '当社は制作会社であり当社の' + subject + marker + '保護眼鏡を販売しています。';
      assert.equal(await verified('保護眼鏡', '保護眼鏡', text), 'pending', text);
    }
  }
  for (const [companyName, item, claim] of [
    ['青空商事', '保護眼鏡', '青空商事の提携店舗では保護眼鏡を販売しています。'],
    ['青空商事', '保護眼鏡', '青空商事の会員は保護眼鏡を販売しています。'],
    ['星河实业', '实验台', '星河实业平台的入驻商家向各地批发实验台。'],
    ['Oak Supply', 'outdoor desks', 'Oak Supply’s partners distribute outdoor desks.'],
  ] as const) assert.equal(await verified(item, item, claim, { companyName }), 'pending', claim);
});

test('sales recipient, place, stock and catalogue do not replace the actual actor', async () => {
  for (const segment of ['当社の在庫から', '当社のカタログで', '正規代理店で', 'お客様の現場で使用する']) {
    const text = '当社は' + segment + '保護眼鏡を販売しています。';
    assert.equal(await verified('保護眼鏡', '保護眼鏡', text), 'verified', text);
  }
  for (const start of ['我们向东南亚的客户', '我司向各地的经销商', '本公司是授权的经销商向酒店']) {
    assert.equal(await verified('工作服', '工作服', start + '批发工作服。'), 'verified', start);
  }
});

test('purchase mandates need the agent action, not a commission or consignment claim', async () => {
  const buy = { role: 'trading_agent', action: 'sourcing' };
  for (const text of ['我们受工厂委托采购防护眼镜。', '我们受托为法国的客户采购防护眼镜。']) {
    assert.equal(await verified('防护眼镜', '防护眼镜', text, buy), 'verified', text);
  }
  for (const [item, text] of [
    ['手袋', '当社はお客様の代わりに手袋を販売しています。'],
    ['Messgeräte', 'Wir verkaufen Messgeräte auf Kommissionsbasis.'],
    ['balances', 'Nous vendons des balances en consignation.'],
    ['work shoes', 'We sell work shoes on commission for our clients.'],
    ['保温材料', '我们代表供应商批发保温材料。'],
  ] as const) assert.equal(await verified(item, item, text), 'pending', text);
  assert.equal(await verified('手袋', '手袋', '当社はお客様に代わって手袋を代理購入しています。', buy), 'verified');
});

test('unrelated pricing units and other channel notices cannot invalidate an owned card', async () => {
  const item = 'porcelain bowls';
  const card = 'Blue porcelain bowls\nSKU: BW-155\n£26\nAdd to basket';
  for (const header of ['Sold by the box', 'Also available on Amazon marketplace.']) {
    assert.equal(await verified(item, item, card, { role: 'ecommerce_seller', original: header + '\nShop\n' + card }), 'verified');
  }
  assert.equal(await verified(item, item, card, { role: 'ecommerce_seller', original: 'Third-party vendors marketplace\nShop\n' + card }), 'pending');
});

test('retracted sales claims keep their object across changes in tense', async () => {
  for (const denial of ["we don't sell them", 'we are not selling them', 'they are not for sale']) {
    const text = 'We stock security seals for display, but ' + denial + '.';
    assert.equal(await verified('security seals', 'security seals', text), 'pending', text);
  }
  assert.equal(await verified('传感器', '传感器', '我们批发销售传感器，但目前不对外销售。'), 'pending');
  assert.equal(await verified('传感器', '传感器', '我们批发销售传感器，但不销售电池。'), 'verified');
});

test('denial of a different action does not invalidate the transaction', async () => {
  const item = '光学仪器';
  for (const [role, action, text] of [
    ['end_user_factory', 'use', '我们在自家工厂使用光学仪器，不对外销售。'],
    ['oem_integrator', 'integration', '我们在设备制造中装配光学仪器，不对外销售。'],
    ['distributor', 'sale', '我们批发销售光学仪器，不自行使用。'],
  ]) assert.equal(await verified(item, item, text, { role, action }), 'verified', text);
  assert.equal(await verified(item, item, '我们批发销售光学仪器，但不对外销售。'), 'pending');
});

test('only the same specific SKU can join a catalogue to a separate trading statement', async () => {
  const name = 'ceramic tiles';
  const quote = 'Our catalogue lists ceramic tiles under SKU CT92.';
  const support = 'We distribute every unit of SKU CT92 to retailers.';
  const fit = await evaluate(name, name, quote, { direct: true, support });
  assert.equal(fit.verdict, 'match');
  assert.equal(fit.buyerProof?.support?.url, 'https://example.com/shop');
  for (const other of [support.replace('CT92', 'CT921'), support.replace('CT92', 'CT99'),
    'Our client sells SKU CT92 to retailers.', 'We sell covers for SKU CT92.', 'We no longer sell SKU CT92.',
    'We distribute SKU CT92 and SKU CT96 to retailers.']) {
    assert.equal(await verified(name, name, quote, { direct: true, support: other }), 'pending', other);
  }
  assert.equal(await verified(name, name, quote, { direct: true, support, supportUrl: 'https://other.example.org/catalogue' }), 'pending');
});

test('verbatim roles are diagnostic only, unknown payers cannot be inferred from the buyer', async () => {
  const item = 'safety goggles';
  const quote = 'We purchase safety goggles for our own factory.';
  const claim = { role: 'purchaser', quote, item, action: 'purchase', party: 'We' };
  const malformed = await evaluate(item, item, quote, { claims: [{ ...claim, role: 'unknown' }] });
  assert.deepEqual(malformed.transactionReview?.claims, []);
  const fit = await evaluate(item, item, quote, { role: 'end_user_factory', action: 'sourcing',
    claims: [claim, { ...claim, role: 'payer', action: 'paid' }] });
  assert.equal(fit.verdict, 'match');
  assert.deepEqual(fit.transactionReview?.claims.map(t => [t.role,t.state]), [['purchaser','located'],['payer','unlocated']]);
  assert.equal(JSON.stringify(fit.transactionReview).includes(item), false);
  const unrelated = await evaluate(item, item, 'Our customers purchase safety goggles.', { claims: [claim] });
  assert.equal(unrelated.verdict, 'weak');
  assert.equal(unrelated.transactionReview?.reason, 'evidence_unbound');
  assert.equal(unrelated.buyerProof, undefined);
});

test('commissioning the purchase is different from acting as the purchasing agent', async () => {
  const opts = { role: 'trading_agent', action: 'sourcing' };
  const item = 'ceramic tiles';
  assert.equal(await verified(item, item, 'We hire agents to purchase ceramic tiles for us.', opts), 'pending');
  assert.equal(await verified(item, item, 'We procure ceramic tiles for our own business. We are agents for coffee.', opts), 'pending');
  assert.equal(await verified(item, item, 'We purchase ceramic tiles on behalf of our clients.', opts), 'verified');
  assert.equal(await verified('医用手套', '户外防寒手套', '我们销售户外防寒手套。', { alias: '手套' }), 'pending');
});

test('a model rejection with no source stays pending and cannot grant a buyer proof', async () => {
  const fit = await evaluate('industrial pumps', '', '', { original: 'We distribute industrial pumps.', mismatch: true });
  assert.equal(fit.verdict, 'weak');
  assert.equal(fit.transactionReview?.reason, 'unsupported_exclusion');
  assert.equal(fit.buyerProof, undefined);
});

test('the subject of an embedded action owns its object, even for a cropped quote', async () => {
  for (const [item, clause, options] of [
    ['glass jars', 'We host a store that sells glass jars online.', { role: 'ecommerce_seller' }],
    ['surgical masks', 'We design sites for clinics which also purchase surgical masks.', { action: 'sourcing' }],
    ['optical fibres', 'We support a team who distribute optical fibres.', {}],
    ['ceramic beads', 'Our factory trains staff for a plant that uses ceramic beads.', { role: 'end_user_factory', action: 'use' }],
  ] as const) {
    assert.equal(await verified(item, item, clause, options), 'pending', clause);
    const full = clause + ' We distribute ' + item + ' to shops.';
    assert.equal(await verified(item, item, 'We distribute ' + item + ' to shops.', { original: full }), 'verified');
  }
  const original = 'We maintain a website for a shop that sells glass jars | SKU GJ330 | £20 | Buy now';
  assert.equal(await verified('glass jars', 'glass jars', 'glass jars | SKU GJ330 | £20 | Buy now', { original }), 'pending');
  assert.equal(await verified('glass jars', 'glass jars', 'We sell glass jars to shops that stock kitchen tools.'), 'verified');
});

test('an explicit mandate names the commissioned purchaser and the ordered item', async () => {
  const agent = { role: 'trading_agent', action: 'sourcing' };
  for (const text of ['Nobody hired us to procure graphite electrodes.', 'A mill hired us to buy tools for graphite electrodes.']) {
    assert.equal(await verified('graphite electrodes', 'graphite electrodes', text, agent), 'pending');
  }
  assert.equal(await verified('铜管', '铜管', '设备厂并未委托本公司代购铜管。', agent), 'pending');
  for (const [item, positive, reversed] of [
    ['graphite electrodes', 'The mill appointed us to procure graphite electrodes for its furnace.', 'We appointed a mill to procure graphite electrodes for us.'],
    ['铜管', '设备厂委托本公司代购铜管，由我方下单。', '本公司委托设备厂代购铜管，由对方下单。'],
  ] as const) {
    assert.equal(await verified(item, item, positive, agent), 'verified');
    assert.equal(await verified(item, item, reversed, agent), 'pending');
  }
});

test('both catalogue and offer must be owned and cover the same new article', async () => {
  const item = 'glass bowls';
  const catalog = 'Our catalogue lists glass bowls under SKU:GB92.';
  const support = 'We sell SKU GB92 to retailers.';
  const options = { direct: true, support };
  assert.equal(await verified(item, item, catalog, options), 'verified');
  for (const condition of ['refurbished', 'used', 'surplus', 'rental']) {
    assert.equal(await verified(item, item, catalog.replace(item, condition + ' ' + item), options), 'pending');
  }
  const outside = '\nMarketplace for independent sellers.';
  assert.equal(await verified(item, item, catalog, { ...options, original: catalog + outside }), 'pending');
  const card = 'Glass bowls\nSKU: GB92\n£26\nAdd to basket';
  assert.equal(await verified(item, 'Glass bowls', card, { original: card + '.\nFree delivery.' + outside }), 'pending');
});

test('the exclusion proof is independent of the predicted role and product span', async () => {
  const target = 'polishing pads';
  const options = { role: 'unrelated', action: 'unknown', mismatch: true };
  const sale = 'We sell polishing pads.';
  const intro = 'We opened our first office last year.';
  for (const excerpt of [sale, intro]) {
    const actual = await evaluate(target, '', excerpt, { ...options, original: intro + ' ' + sale });
    assert.equal(actual.verdict, 'weak');
    assert.equal(actual.transactionReview?.reason, 'unsupported_exclusion');
  }
  const denied = await evaluate(target, '', 'We never sell polishing pads.', options);
  assert.equal(denied.verdict, 'mismatch');
  assert.equal(denied.transactionReview?.decision, 'excluded');
});

test('a later qualification decision revokes the earlier proof and audit status together', async () => {
  const { channelWeak, channelMismatch } = await import('./buyer-qualification.ts');
  const fit = await evaluate('wood panels', 'wood panels', 'We supply wood panels to local retailers.');
  assert.ok(fit.buyerProof);
  assert.equal(channelWeak(fit, 'hold').transactionReview?.decision, 'pending');
  assert.equal(channelWeak(fit, 'hold').buyerProof, undefined);
  assert.equal(channelMismatch(fit, 'excluded').transactionReview?.decision, 'excluded');
  assert.equal(channelMismatch(fit, 'excluded').buyerProof, undefined);
});

test('advisory statements have token boundaries and do not infer payment from sales', async () => {
  const quote = 'We sell steel blades.';
  const claim = { role: 'seller', party: 'We', action: 'sell', item: 'steel blades', quote };
  const fit = await evaluate(claim.item, claim.item, quote, { claims: [
    { ...claim, role: 'payer' }, { ...claim, party: 'W' }, claim, claim, claim, claim,
  ] });
  assert.deepEqual(fit.transactionReview?.claims.map(c => c.state), ['unlocated', 'unlocated', 'located', 'located', 'located']);
  assert.equal(fit.verdict, 'match');
});

test('a subsequent recipient does not supply the object of a purchase', async () => {
  assert.equal(await verified('工业相机', '工业相机', '我们从厂家采购纸箱，再批发给使用工业相机检测的客户。'), 'pending');
  assert.equal(await verified('保護眼鏡', '保護眼鏡', '当社の会員は、当社の倉庫から保護眼鏡を販売しています。'), 'pending');
  const quote = 'We distribute security seals.';
  assert.equal(await verified('security seals', 'security seals', quote, {
    original: quote + ' Our warehouse is open. We no longer sell spare parts for security seals.',
  }), 'verified');
});

test('a purchasing mandate does not transfer the industry of the principal', async () => {
  for (const [role, client, item] of [
    ['commercial_bulk', 'hotel chain', 'brass hinges'],
    ['institution_public', 'public hospital', 'surgical masks'],
    ['brand_sourcing', 'private label brand', 'linen aprons'],
    ['end_user_factory', 'factory', 'graphite electrodes'],
  ]) {
    const text = 'A ' + client + ' hired us to purchase ' + item + ' for its facilities.';
    assert.equal(await verified(item, item, text, { action: 'sourcing', role }), 'pending');
    assert.equal(await verified(item, item, text, { action: 'sourcing', role: 'trading_agent' }), 'verified');
  }
});

test('self-owned antecedents and independent first-person actions retain their subject', async () => {
  for (const [target, quote, role, action] of [
    ['laboratory balances', 'We are a wholesale distributor that sells laboratory balances to universities.', 'distributor', 'sale'],
    ['linen aprons', 'We are an online shop that sells linen aprons with next-day delivery.', 'ecommerce_seller', 'sale'],
    ['glass jars', 'We own an online store that sells glass jars.', 'ecommerce_seller', 'sale'],
    ['laser marking machines', 'We run a packaging plant that uses laser marking machines on our production line.', 'end_user_factory', 'use'],
    ['wool blankets', 'Our company, which operates three regional warehouses, distributes wool blankets to shops.', 'distributor', 'sale'],
    ['industrial cameras', 'We work with integrators that operate globally, and we distribute industrial cameras directly to factories.', 'distributor', 'sale'],
  ]) assert.equal(await verified(target, target, quote, { role, action }), 'verified', quote);
});

test('quantities, unrelated contracts and logistics do not change the buyer of the item', async () => {
  const options = { role: 'trading_agent', action: 'sourcing' };
  for (const [item, quote] of [
    ['工业相机', '作为采购代理，客户委托我司采购一批工业相机。'],
    ['陶瓷托辊', '码头委托我司代采各类陶瓷托辊。'],
    ['industrial cameras', 'A client hired us to source custom valves. We also procure industrial cameras on behalf of our clients.'],
    ['brass hinges', 'A hotel group hired us to source custom brass hinges, and we procure brass hinges on behalf of the hotel group.'],
    ['brass hinges', 'We procure brass hinges on behalf of our clients, and we have hired local inspectors to verify quality.'],
    ['工业相机', '受客户委托，我司代采工业相机，并由我们委托第三方物流承运。'],
  ]) assert.equal(await verified(item, item, quote, options), 'verified', quote);
  assert.equal(await verified('commercial ovens', 'commercial ovens',
    'We appoint Westbridge to purchase commercial ovens on behalf of our kitchen chain.', options), 'pending');
});

test('venues, software and legal-name mentions do not identify the actual seller', async () => {
  const item = '纯棉围巾';
  for (const venue of ['在我司平台', '通过我们的网站', '经由本公司提供的系统', '在Example Trading商城']) {
    assert.equal(await verified(item, item, '月桥门店' + venue + '销售纯棉围巾。'), 'pending', venue);
  }
  assert.equal(await verified(item, item, '本公司通过其他网站销售纯棉围巾。'), 'verified');
  assert.equal(await verified('lamps', 'lamps', 'Another shop sells lamps through our online store.'), 'pending');
  assert.equal(await verified('lamps', 'lamps', 'We sell lamps through our online store.'), 'verified');
});

test('the same plant must own the purchase and the subsequent use of the material', async () => {
  const role = { role: 'end_user_factory', action: 'use' };
  const first = 'Our mill purchases filter cartridges. ';
  const use = 'We install them in our own production lines.';
  assert.equal(await verified('filter cartridges', 'filter cartridges', first + use, role), 'verified');
  assert.equal(await verified('filter cartridges', 'filter cartridges', first + 'We install them in client workshops.', role), 'pending');
  assert.equal(await verified('filter cartridges', 'filter cartridges', first + 'We also sell saws. ' + use, role), 'pending');
  assert.equal(await verified('涂布纸', '涂布纸', '本厂每月采购涂布纸。车间将这批纸送入本厂的印刷机。', role), 'verified');
  assert.equal(await verified('涂布纸', '涂布纸', '本厂每月采购涂布纸。车间将这批布送入本厂的印刷机。', role), 'pending');
});

test('a delegated purchasing role can be named directly while the principal pays', async () => {
  const target = 'woven fabrics';
  const quote = 'A theatre appointed us as its purchasing agent for woven fabrics. The theatre pays the weaver directly.';
  const options = { role: 'trading_agent', action: 'sourcing' };
  assert.equal(await verified(target, target, quote, options), 'verified');
  assert.equal(await verified(target, target, quote.replace('purchasing agent', 'freight agent'), options), 'pending');
});

test('potential procurement depends on who sources the product, not a listing on a platform', async () => {
  const target = 'glass jars';
  for (const quote of [
    'We operate websites for a shop that sells glass jars.',
    'We are a company that provides hosting for an online shop that sells glass jars.',
    'We only manufacture and sell our own glass jars.',
  ]) assert.equal(await verified(target, target, quote), 'pending');
  assert.equal(await verified(target, target, 'We buy glass jars from suppliers and resell them to shops.'), 'verified');
  assert.equal(await verified('冲压件', '冲压件', '入驻商户在我司平台销售冲压件。商户收款发货，我司仅提供网店软件。', {
    role: 'ecommerce_seller',
  }), 'pending');
  assert.equal(await verified('工业相机', '工业相机', '客户委托我司采购定制阀门，我司也为客户代采工业相机。', {
    role: 'trading_agent', action: 'sourcing',
  }), 'verified');
});

test('evidence identifies the verified activity, never an inferred order', async () => {
  const item = 'stainless sinks';
  for (const [action, role, text] of [
    ['sale', 'ecommerce_seller', 'We sell stainless sinks in our online shop.'],
    ['sourcing', 'trading_agent', 'We source stainless sinks on behalf of a hotel.'],
    ['use', 'end_user_factory', 'Our factory uses stainless sinks in production.'],
    ['contract', 'project_contractor', 'We install stainless sinks for restaurants.'],
    ['integration', 'oem_integrator', 'We integrate stainless sinks into our kitchens.'],
  ]) {
    const result = await evaluate(item, item, text, { action, role });
    assert.equal(result.buyerProof?.activity, action, text);
    assert.equal('purchaseIntent' in result.buyerProof!, false);
    assert.equal('order' in result.buyerProof!, false);
  }
});

test('a competing factory must meet the requested exclusion and have no contrary procurement evidence', async () => {
  const target = 'acoustic panels';
  const quote = 'We manufacture acoustic panels in our own factory.';
  const peer = { role: 'competitor_manufacturer', action: 'unknown', mismatch: true, excludePeers: true };
  assert.equal((await evaluate(target, target, quote, peer)).verdict, 'mismatch');
  for (const original of [
    quote + ' We buy acoustic panels from local suppliers.',
    quote + ' We also import acoustic panels for our stores.',
    'A partner says: "' + quote + '"',
  ]) assert.equal((await evaluate(target, target, quote, { ...peer, original })).verdict, 'weak', original);
  assert.equal((await evaluate(target, target, quote, { ...peer, excludePeers: false })).verdict, 'weak');
  assert.equal((await evaluate(target, target, 'We manufacture moulds for acoustic panels in our own factory.', peer)).verdict, 'weak');
});

test('an unrelated speciality is positive evidence of a different business, an address or isolated listing is not', async () => {
  const negative = { role: 'unrelated', action: 'unknown', mismatch: true };
  for (const quote of ['We specialise in floral arrangements for weddings.', 'Wir sind auf Blumenarrangements für Hochzeiten spezialisiert.',
    'Siamo specializzati in composizioni floreali per matrimoni.', '本公司主营婚礼花艺设计与婚庆鲜花配送。']) {
    assert.equal((await evaluate('industrial heaters', '', quote, negative)).verdict, 'mismatch', quote);
  }
  for (const quote of ['We are a third-generation family company.', 'Our main office is in Lyon.',
    'We sell gift cards.', 'We supply a variety of products.']) {
    assert.equal((await evaluate('industrial heaters', '', quote, negative)).verdict, 'weak', quote);
  }
});

test('explicit channel range and dealer offer require direct ownership and the actual product', async () => {
  for (const [item, quote] of [
    ['industrial valves', 'Our wholesale catalogue includes industrial valves, pressure gauges and water meters.'],
    ['metal fasteners', 'Our range of metal fasteners is available to order in bulk.'],
    ['filter cartridges', 'We are a supplier of process instruments, filter cartridges and gauges.'],
    ['raccordi idraulici', 'Da noi puoi trovare tutta la gamma di raccordi idraulici per professionisti.'],
  ]) assert.equal(await verified(item, item, quote), 'verified', quote);
  for (const text of ['Our catalogue includes a guide to industrial valves.',
    'Our wholesale catalogue includes accessories for industrial valves.',
    'Our wholesale catalogue includes paper towels. An article about industrial valves.',
    'Our customers sell industrial valves, pressure gauges and water meters.']) {
    assert.equal(await verified('industrial valves', 'industrial valves', text), 'pending', text);
  }
});

test('an independent self-description can establish a purchasing role but a client identity cannot', async () => {
  for (const [role, target, sentence] of [
    ['end_user_factory', 'industrial cameras', 'We run a packaging factory in Bavaria. We purchase industrial cameras for our operations.'],
    ['commercial_bulk', 'brass hinges', 'We are a hotel chain operating 20 properties. We procure brass hinges directly from suppliers.'],
    ['brand_sourcing', 'linen aprons', 'We are a private label homeware brand. We source linen aprons directly from overseas makers.'],
  ]) assert.equal(await verified(target, target, sentence, {role, action:'sourcing'}), 'verified', sentence);
  assert.equal(await verified('graphite electrodes', 'graphite electrodes', 'Our company was hired by a steel factory, and we procure graphite electrodes for that factory.',
    {role:'end_user_factory', action:'sourcing'}), 'pending');
  assert.equal(await verified('ceramic tiles', 'ceramic tiles', 'We hired an agent to inspect and to purchase ceramic tiles on our behalf.',
    {role:'trading_agent', action:'sourcing'}), 'pending');
  for (const prefix of ['お客様は大変満足しており、', '取引先は全国にあり、']) {
    assert.equal(await verified('保護眼鏡', '保護眼鏡', prefix + '当社は保護眼鏡を販売しています。'), 'verified');
  }
  assert.equal(await verified('保护眼镜', '保护眼镜', '在我们的在线商城销售保护眼镜。', {role:'ecommerce_seller'}), 'verified');
});

test('a first-person statement quoted from another storefront cannot qualify its host', async () => {
  const target = 'radiation detectors';
  const quote = 'We distribute radiation detectors to hospitals.';
  for (const original of [
    'Featured merchant: East Coast Instruments\n' + quote,
    'Vendor: East Coast Instruments\n' + quote,
    quote + '\nAll products are invoiced by independent merchants.',
    '供货方：其他商家\n' + quote,
  ]) assert.equal(await verified(target, target, quote, { original }), 'pending', original);
  assert.equal(await verified(target, target, quote, { original: 'Our shop\n' + quote }), 'verified');
});

test('explicit in-house manufacture at a plant follows the same scope as manufacture in a plant', async () => {
  const product = 'reading lights';
  const quote = 'We manufacture our own brand of reading lights at our factory.';
  const peer = { role: 'competitor_manufacturer', action: 'unknown', mismatch: true, excludePeers: true };
  assert.equal((await evaluate(product, product, quote, peer)).verdict, 'mismatch');
  assert.equal((await evaluate(product, product, quote, { ...peer, excludePeers: false })).verdict, 'weak');
  assert.equal((await evaluate(product, product, quote, { ...peer, support: 'We also buy reading lights from importers.' })).verdict, 'weak');
});

test('manufacturing downstream equipment does not exclude the buyer of its components', async () => {
  const options = { role:'competitor_manufacturer', action:'unknown', mismatch:true, excludePeers:true };
  for (const [target, quote] of [
    ['stainless sinks', 'We manufacture commercial kitchens in our own factory and integrate stainless sinks into every unit.'],
    ['industrial pumps', 'We manufacture machinery in our own plant and use industrial pumps in production.'],
    ['brass hinges', 'Our cabinets are manufactured in our own factory and fitted with brass hinges.'],
    ['工业泵', '本公司在自有工厂生产成套设备并装配工业泵。'],
  ]) assert.equal((await evaluate(target, target, quote, options)).verdict, 'weak', quote);
});

test('a directory of vendors or an advisory service is not an offer of those products', async () => {
  for (const quote of [
    'Our online catalog lists manufacturers of industrial valves, pressure gauges and water meters.',
    'Our catalog lists suppliers of industrial valves, pressure gauges and water meters.',
    'Our online store offers consulting on industrial valves and water meters.',
  ]) assert.equal(await verified('industrial valves', 'industrial valves', quote), 'pending', quote);
});

test('the evidence activity comes from the clause about the target component', async () => {
  for (const [item, phrase, quote, support, role, action, expected] of [
    ['linear guides', 'steel housings', 'We manufacture CNC machines and buy steel housings for our machinery.',
      'We manufacture CNC units fitted with linear guides in every machine.', 'oem_integrator', 'sourcing', 'integration'],
    ['stainless valves', 'packaging lines', 'Our factory buys packaging lines for production.',
      'Our factory uses stainless valves in our production line.', 'end_user_factory', 'sourcing', 'use'],
    ['copper coils', 'water heaters', 'We manufacture water heaters in our factory.',
      'We buy copper coils for our production line.', 'oem_integrator', 'integration', 'sourcing'],
  ]) {
    const fit = await evaluate(item, phrase, quote, { support, role, action, assembly:true });
    assert.equal(fit.verdict, 'match', quote);
    assert.equal(fit.buyerProof?.activity, expected, support);
  }
});

test('a purchasing agent remains the subject of coordinated delegated actions', async () => {
  for (const [target, quote] of [
    ['陶瓷砖', '我们委托采购代理商验货并采购陶瓷砖。'],
    ['ceramic tiles', 'We commissioned an agent to inspect and to purchase ceramic tiles on our behalf.'],
  ]) assert.equal(await verified(target, target, quote, {role:'trading_agent', action:'sourcing'}), 'pending');
});

test('a self-identified buyer and its own department can supply separate facts', async () => {
  const options = {role:'retail_private_label', action:'sourcing'};
  const item = 'ceramic bowls';
  const order = 'Our buying team orders ceramic bowls from independent suppliers.';
  const owner = 'We run a chain of kitchenware stores.';
  assert.equal(await verified(item, item, order, {...options,original:owner+' '+order}), 'verified');
  for (const original of [
    'We run a directory for kitchenware stores. ' + order,
    'Our partners operate kitchenware stores. ' + order,
    owner + ' Our customers operate their own catering business. ' + order,
  ]) assert.equal(await verified(item, item, order, {...options,original}), 'pending', original);
  assert.equal(await verified(item, item, owner+' Our clients order ceramic bowls.', options), 'pending');
  assert.equal(await verified(item, item, owner+' Our buying team orders containers for ceramic bowls.', options), 'pending');
});

test('a professional activity and a procurement responsibility must belong to the same business', async () => {
  const item = '陶瓷密封圈';
  const options={role:'aftermarket_service', action:'sourcing'};
  const quote='我们经营三家设备维修站。总部向工厂采购陶瓷密封圈，分发给维修团队。';
  assert.equal(await verified(item,item,quote,options),'verified');
  assert.equal(await verified(item,item,quote.replace('总部','客户总部'),options),'pending');
  const job='We deliver refrigeration projects. Our engineers select the compressor units and our contracts team buys them for each project.';
  const contract={role:'project_contractor',action:'contract'};
  assert.equal(await verified('compressor units','compressor units',job,contract),'verified');
  assert.equal(await verified('compressor units','compressor units',job.replace('our contracts team','the customer'),contract),'pending');
});

test('a catalogue must offer the article itself, including later entries in a list', async () => {
  for (const head of ['producers of', 'exporters of', 'a directory of', 'listings of', 'reviews of',
    'advisory on', 'inspection of', 'calibration of', 'testing of', 'certification of', 'a webinar about']) {
    const quote = 'Our online store offers ' + head + ' industrial valves, pressure gauges and water meters.';
    for (const item of ['industrial valves', 'water meters']) {
      assert.equal(await verified(item, item, quote), 'pending', quote + item);
    }
  }
  const item = 'pressure gauges';
  assert.equal(await verified(item, item, 'Our online store offers a range of digital pressure gauges and meters.'), 'verified');
  assert.equal(await verified(item, item, 'We offer calibration of pressure gauges.'), 'pending');
});

test('the principal remains the principal through coordinated tasks and punctuation', async () => {
  for (const [item, quote] of [
    ['ceramic tiles', 'We commissioned a sourcing agent to inspect and to purchase ceramic tiles on our behalf.'],
    ['ceramic tiles', 'We hired a buying agent to inspect and to purchase ceramic tiles on our behalf.'],
    ['ceramic tiles', 'We engaged a local broker to inspect and buy ceramic tiles on our behalf.'],
    ['ceramic tiles', 'We commissioned an intermediary to inspect and to purchase ceramic tiles.'],
    ['陶瓷砖', '我们委托外贸代理验货并采购陶瓷砖。'],
    ['陶瓷砖', '我们委托外贸代理验货，随后采购陶瓷砖。'],
  ]) assert.equal(await verified(item, item, quote, {role: 'trading_agent', action: 'sourcing'}), 'pending', quote);
});

test('an excerpt may inherit the actor but not another product’s action', async () => {
  const quote = 'We manufacture CNC machines and buy steel housings for our machinery.';
  const opts = {role: 'oem_integrator', action: 'sourcing', assembly: true};
  for (const support of ['and integrate linear guides into every unit.', 'and fit linear guides into every machine.']) {
    const fit = await evaluate('linear guides', 'steel housings', quote, {
      ...opts, support, supportPage: 'We purchase bearings ' + support,
    });
    assert.equal(fit.buyerProof?.activity, 'integration', support);
    assert.equal(await verified('linear guides', 'steel housings', quote, {
      ...opts, support, supportPage: 'Our customers buy bearings ' + support,
    }), 'pending');
  }
  const support = 'and inspect linear guides in every machine.';
  assert.equal(await verified('linear guides', 'steel housings', quote, {
    ...opts, support, supportPage: 'We integrate bearings ' + support,
  }), 'pending');
  const fit = await evaluate('solar inverters', 'solar farms', 'We install solar farms for regional utility projects.', {
    support: 'We commission solar inverters for utility projects.', role: 'project_contractor', action: 'contract', assembly: true,
  });
  assert.equal(fit.buyerProof?.activity, 'contract');
});

test('project selection and direct orders support a purchasing role only with the same object', async () => {
  const item = 'conveyor belts';
  const opts = {role: 'project_contractor', action: 'sourcing'};
  const quote = 'Our engineers select the conveyor belts and our project team buys them for each project.';
  assert.equal(await verified(item, item, quote, opts), 'verified');
  assert.equal(await verified(item, item, quote.replace('our project team', 'the client'), opts), 'pending');
  assert.equal(await verified(item, item, quote.replace('conveyor belts', 'boxes for conveyor belts'), opts), 'pending');
});

test('a new subject in an excerpt cannot inherit the first-person subject', async () => {
  const quote = 'We manufacture CNC machines and buy steel housings for our machinery.';
  const support = 'and fit linear guides into every unit.';
  const opts = {role: 'oem_integrator', action: 'sourcing', assembly: true, support};
  for (const head of ['We see other factories source bearings ', 'We help distributors select bearings ',
    'We supply retailers who buy bearings ', 'We tell vendors to buy bearings ']) {
    assert.equal(await verified('linear guides', 'steel housings', quote, {...opts, supportPage: head + support}), 'pending', head);
  }
});

test('an offer for another item cannot be transferred through a nested range', async () => {
  assert.equal(await verified('water meters', 'water meters', 'We offer a range of inspection services on water meters.'), 'pending');
  assert.equal(await verified('garden tools', 'garden tools', 'We offer a range of garden tools for outdoor use.'), 'verified');
});

test('departments cannot use the identity of clients, members or hosted profiles', async () => {
  for (const [item, role, page, quote] of [
    ['电动洗地机', 'commercial_bulk', '我们为连锁酒店提供供应链审计。各分店提交年度清单，总部每月向厂家采购电动洗地机。'],
    ['叉车制动片', 'retail_private_label', '我们为连锁门店提供IT运维。门店向总部申报，总部每月向配件厂采购叉车制动片。'],
    ['双目显微镜', 'institution_public', '我们为大学提供实验楼运维。校方提交预算，采购中心每年采购双目显微镜。'],
    ['电动洗地机', 'commercial_bulk', '我们经营连锁酒店园区。总部每月为入驻商户采购电动洗地机。'],
    ['bath mats', 'retail_private_label', 'We are a retail trade association. Our buying office orders bath mats for member shops.'],
    ['bath mats', 'retail_private_label', 'We run a shared purchasing pool for independent retailers. Our buying team orders bath mats from mills and charges retailers a listing fee.'],
    ['air handling units', 'project_contractor', 'We deliver project management for school districts. For each refurbishment our engineers specify the air handling units and our admin team buys them on the owner account.'],
    ['bath mats', 'retail_private_label', 'Featured client profile. We run homeware shops. Our central buying team orders bath mats directly from mills.', 'Our central buying team orders bath mats directly from mills.'],
    ['bath mats', 'retail_private_label', 'Case study of Brook Stores. We run homeware shops. Our central buying team orders bath mats directly from mills.', 'Our central buying team orders bath mats directly from mills.'],
    ['shipping cartons', 'retail_private_label', 'At our bakery we make biscuits for supermarket chains. Our packaging team buys shipping cartons.'],
    ['电动洗地机', 'institution_public', '我们为公立医院提供保洁服务。我们每年向制造商采购电动洗地机。'],
    ['industrial casters', 'retail_private_label', 'We operate a warehouse for retail stores. Our procurement team buys industrial casters for our shelving racks.'],
    ['cabinet handles', 'trading_agent', 'We operate under strict internal purchasing mandates. We source cabinet handles overseas and place purchase orders for our own factory.'],
    ['industrial valves', 'retail_private_label', 'We run clothing stores. Our factory buys industrial valves for our water treatment plant.'],
    ['industrial casters', 'end_user_factory', 'We act for clients under purchasing mandates. We source industrial casters and negotiate factory prices.'],
    ['电动洗地机', 'converter_processor', '我们每年向制造商采购电动洗地机。'],
    ['电动洗地机', 'oem_integrator', '我们每年向制造商采购电动洗地机。'],
  ]) {
    assert.equal(await verified(item, item, quote ?? page, {original:page, role, action:'sourcing'}), 'pending', page);
  }
});

test('the principal of a buying mandate and the operator of the project are checked independently', async () => {
  const opts = {role: 'trading_agent', action: 'sourcing'};
  for (const customer of ['a British furniture brand', 'two appliance makers']) {
    const text = 'We act for ' + customer + ' under written purchasing mandates. We source castors and place purchase orders in each client’s name.';
    assert.equal(await verified('castors', 'castors', text, opts), 'verified');
    assert.equal(await verified('castors', 'castors', text.replace('in each client’s name', 'for our own factory'), opts), 'pending');
  }
  const text = 'We deliver power projects. Our engineers specify circuit breakers and our procurement office purchases them against the project budget.';
  assert.equal(await verified('circuit breakers', 'circuit breakers', text, {role:'project_contractor',action:'sourcing'}), 'verified');
});

test('a customer specifying a product detail does not make them the purchasing department', async () => {
  const options = {role:'end_user_factory', action:'sourcing'};
  const business = 'We operate a textile mill for retail chains. ';
  const order = 'Our purchasing team buys paper sacks in sizes requested by our customers.';
  assert.equal(await verified('paper sacks','paper sacks',order,{...options,original:business + order}),'verified');
  assert.equal(await verified('paper sacks','paper sacks',order,{...options,role:'retail_private_label',original:business + order}),'pending');
});

test('a separate service cannot invalidate a direct offer for the same article', async () => {
  const item = 'industrial valves';
  for (const page of [
    'We sell industrial valves. We also offer calibration of industrial valves.',
    'We offer maintenance for industrial valves and distribute industrial valves.',
    'We sell directly to distributors and stock industrial valves.',
    'We supply direct to trade buyers: industrial valves and water meters.',
    'We sell wholesale to contractors and supply industrial valves.',
    'Our online store offers a catalog of industrial valves and water meters.',
    'We offer a wide assortment of industrial valves and water meters.',
    'We offer discounts on industrial valves.',
  ]) assert.equal(await verified(item, item, page), 'verified', page);
  for (const page of [
    'We sell pumps. We also offer calibration of industrial valves.',
    'We sell pumps and offer calibration of industrial valves.',
    'We distribute spare parts and offer a directory of industrial valves and water meters.',
    'We provide maintenance for industrial valves and inspect industrial valves.',
  ]) assert.equal(await verified(item, item, page), 'pending', page);
});

test('a buying department appointing another purchasing agent remains the principal', async () => {
  const item = 'ceramic tiles';
  for (const page of [
    'Our purchasing team commissioned a sourcing agent to inspect and purchase ceramic tiles on our behalf.',
    'We retained a sourcing agent to inspect and purchase ceramic tiles on our behalf.',
  ]) assert.equal(await verified(item, item, page), 'pending', page);
});

test('an upstream supplier cannot erase the buyer’s purpose or become the role', async () => {
  for (const [item, role, quote] of [
    ['electric floor scrubbers', 'commercial_bulk', 'We buy electric floor scrubbers from manufacturers for our hotel chain.'],
    ['industrial valves', 'end_user_factory', 'We procure industrial valves from European suppliers for our chemical plant.'],
    ['brake pads', 'aftermarket_service', 'We source brake pads from OEM suppliers for our aftermarket service centers.'],
    ['solar inverters', 'project_contractor', 'We purchase solar inverters for utility-scale solar projects.'],
    ['steel sheets', 'converter_processor', 'We source steel sheets for extrusion and fabrication at our plant.'],
    ['folding chairs', 'institution_public', 'We buy folding chairs for our public university campuses.'],
    ['bath mats', 'retail_private_label', 'We source bath mats from mills for our own-label stores.'],
    ['wool blankets', 'ecommerce_seller', 'We purchase wool blankets from mills for our online store.'],
    ['electric floor scrubbers', 'commercial_bulk', 'We buy electric floor scrubbers from manufacturers for commercial use.'],
    ['双目显微镜', 'institution_public', '本公司为公立医院。采购中心每年采购双目显微镜。'],
    ['电动洗地机', 'commercial_bulk', '本公司为大型综合连锁酒店集团。总部每月向厂家采购电动洗地机。'],
    ['纯棉浴垫', 'retail_private_label', '我们从2010年起经营十八家家居门店。采购部每月直接向工厂采购纯棉浴垫。'],
    ['hydraulic seals', 'converter_processor', 'We are a metal extrusion converter. Our mill buys hydraulic seals for our lines.'],
  ]) assert.equal(await verified(item, item, quote, {role, action:'sourcing'}), 'verified', quote);
});

test('a third party does not transfer its business or delegated actions to the site owner', async () => {
  for (const [item, role, page, quote] of [
    ['电动洗地机', 'commercial_bulk', '我们服务连锁酒店的供应链审计。各分店提交年度清单，总部每月向厂家采购电动洗地机。'],
    ['叉车制动片', 'retail_private_label', '我们承接连锁门店IT运维。门店向总部申报，总部每月向配件厂采购叉车制动片。'],
    ['双目显微镜', 'institution_public', '我们负责大学实验楼物业运维。院系提交预算，采购中心每年采购双目显微镜。'],
    ['电动洗地机', 'commercial_bulk', '我们经营连锁酒店园区。总部每月帮入驻企业采购电动洗地机。'],
    ['电动洗地机', 'institution_public', '我们承接公立医院保洁服务。我们每年向制造商采购电动洗地机。'],
    ['bath mats', 'retail_private_label', 'We manage IT infrastructure across retail chains. Our buying team orders bath mats for participating shops.'],
    ['bath mats', 'commercial_bulk', 'We are a hotel buying syndicate. Our central office orders bath mats for affiliated hotels.'],
    ['bath mats', 'retail_private_label', 'We own a retail franchise network. Our buying office orders bath mats for franchisee shops.'],
    ['bath mats', 'retail_private_label', 'Featured client profile. Brook Stores was founded in 1998. We run homeware shops. Our central buying team orders bath mats directly from mills.', 'Our central buying team orders bath mats directly from mills.'],
    ['bath mats', 'retail_private_label', 'Buyer profile: Brook Stores. We run homeware shops. Our central buying team orders bath mats directly from mills.', 'Our central buying team orders bath mats directly from mills.'],
    ['industrial valves', 'retail_private_label', 'We run clothing stores. Our factory purchasing team buys industrial valves for our water treatment plant.'],
    ['industrial valves', 'retail_private_label', 'We run clothing stores. We buy industrial valves for our water treatment plant.'],
    ['air handling units', 'project_contractor', 'We manage construction projects across school districts. For each project our engineers specify the air handling units and our admin team buys them from the district account.'],
    ['air handling units', 'project_contractor', 'As a project management consultancy for school districts, we oversee refurbishments. For each refurbishment project our engineers specify the air handling units and our admin team buys them using district funds.'],
    ['air handling units', 'project_contractor', 'We deliver construction projects. Our engineers specify the air handling units and our consulting team buys them for our software portal.'],
    ['ceramic tiles', 'trading_agent', 'We commissioned an agency to inspect and act as an agent to purchase ceramic tiles on our behalf.'],
    ['ceramic tiles', 'trading_agent', 'We hired a local firm to inspect and act as the broker to buy ceramic tiles on our behalf.'],
  ]) assert.equal(await verified(item, item, quote ?? page, {original:page, role, action: role === 'project_contractor' ? 'contract' : 'sourcing'}), 'pending', page);
});

test('conjugated offers bind independently, a supplier list never offers the goods', async () => {
  const item = 'industrial valves';
  for (const page of [
    'Our company offers maintenance for industrial valves and distributes industrial valves.',
    'Our store sells directly to distributors and stocks industrial valves.',
  ]) assert.equal(await verified(item, item, page), 'verified', page);
  for (const page of [
    'We offer a catalog of industrial valves suppliers.',
    'We offer a catalogue of industrial valves manufacturers.',
    'We offer a list of industrial valves manufacturers and exporters.',
  ]) assert.equal(await verified(item, item, page), 'pending', page);
});

test('the site format and ownership of a chain do not establish the commercial purpose', async () => {
  for (const [item, first, quote, valid, wrong] of [
    ['garden gloves', 'Example Trading runs a chain of garden shops under its retail brand. ', 'Our buying team purchases garden gloves from mills.', 'retail_private_label', 'commercial_bulk'],
    ['制动软管', 'Example Trading 在英国经营多家汽车维修门店，承接车辆保养和维修。', '我们的维修部从配件经销商处采购制动软管，用于更换旧件。', 'aftermarket_service', 'retail_private_label'],
  ]) {
    for (const role of [valid, wrong]) assert.equal(await verified(item, item, quote,
      {original: first + quote, action: 'sourcing', role}), role === valid ? 'verified' : 'pending', first + role);
  }
});

test('local names need a complete source definition and evidence of trade in that article', async () => {
  const product = 'safety goggles';
  const local = 'lunettes de protection';
  const trading = 'We distribute lunettes de protection to factories.';
  for (const support of [
    'Product name: lunettes de protection (English: safety goggles).',
    'English: safety goggles | Français: lunettes de protection',
    'Lunettes de protection is the French term for safety goggles.',
    'Product name: safety goggles (lunettes de protection).',
  ]) {
    assert.equal(await verified(product, local, trading, {support}), 'verified', support);
    assert.equal(await verified(product, local, 'We distribute accessories for lunettes de protection.', {support}), 'pending');
  }
  for (const support of [
    'We stock safety goggles and lunettes de protection.',
    'Products: safety goggles / lunettes de protection',
    'Accessories for lunettes de protection (English: safety goggles).',
    'Product name: lunettes de protection (English: safety goggles case).',
    'Our supplier calls lunettes de protection another name for safety goggles.',
    'We offer lunettes de protection for use with safety goggles.',
    'Lunettes de protection is another name for safety goggles repair kits.',
  ]) assert.equal(await verified(product, local, trading, {support}), 'pending', support);
  const part = 'lunettes de protection is another name for safety goggles';
  for (const supportPage of [part + ' repair kits.', 'The customer claims ' + part + '.', 'It is not true that ' + part + '.']) {
    assert.equal(await verified(product, local, trading, {support:part, supportPage}), 'pending', supportPage);
  }
});

test('a named purchasing department may use a separately defined local article', async () => {
  const quote = 'Our buying team orders Schutzbrillen from independent suppliers.';
  const options = {role:'retail_private_label', action:'sourcing',
    original:'We operate four hardware shops. ' + quote, support:'Deutsch: Schutzbrillen | English: safety goggles'};
  assert.equal(await verified('safety goggles','Schutzbrillen',quote,options),'verified');
  assert.equal(await verified('safety goggles','Schutzbrillen',quote,{...options,support:'Our products are safety goggles and Schutzbrillen.'}),'pending');
  assert.equal(await verified('safety goggles','Schutzbrillen',quote,{...options,original:'Our clients operate four hardware shops. ' + quote}),'pending');
});

test('merchandise ranges retain source and recipient while directories do not imply inventory', async () => {
  const item = 'industrial valves';
  for (const text of ['We offer a catalog of industrial valves from leading manufacturers.',
    'We offer a catalog of industrial valves for dealers.',
    'Our company offers maintenance for industrial valves and carries industrial valves.']) {
    assert.equal(await verified(item,item,text),'verified',text);
  }
  for (const text of ['We offer a selection of industrial valves suppliers.',
    'We offer a catalog of industrial valves companies.',
    'We offer a directory of industrial valves for dealers.']) {
    assert.equal(await verified(item,item,text),'pending',text);
  }
});

test('multilingual evidence respects source row boundaries and distinct language fields', async () => {
  const quote = 'We distribute guantes de soldadura to factories.';
  const item = 'welding gloves';
  const local = 'guantes de soldadura';
  const rows = ['ES | EN','guantes de soldadura | welding gloves','caretas | face shields'];
  const pair = (lines: string[]) => verified(item,local,quote,{support:lines.join(' ') ,supportPage:lines.join('\n')});
  assert.equal(await pair(rows),'verified');
  assert.equal(await pair(['EN | English',...rows.slice(1)]),'pending');
  assert.equal(await pair(['ES | EN','guantes de soldadura | face shields','caretas | welding gloves']),'pending');
  assert.equal(await pair([...rows,'guantes de soldadura | face shields']),'pending');
  assert.equal(await pair([rows.join(' ')]),'pending');
});

test('an explicit supplier role describes the company rather than the object', async () => {
  const item = 'industrial pumps';
  assert.equal(await verified(item, item, 'We service and sell industrial pumps as an authorized distributor.'), 'verified');
  assert.equal(await verified(item, item, 'We publish a list of industrial pumps suppliers as a directory.'), 'pending');
});

test('first-party definitions keep their author and allow a separate order clause', async () => {
  const name = '亚克力板';
  const product = '丙烯酸玻璃板';
  const page = '我们向广告标牌厂供应亚克力板。';
  for (const support of ['我们批发的丙烯酸玻璃板也称亚克力板，可按尺寸订货。',
    '本公司产品说明书注明，亚克力板即丙烯酸玻璃板。']) {
    assert.equal(await verified(product, name, page, {support}), 'verified');
  }
  for (const support of ['客户批发的丙烯酸玻璃板也称亚克力板，可按尺寸订货。',
    '本公司产品说明书注明，亚克力板即丙烯酸玻璃板配件。']) {
    assert.equal(await verified(product, name, page, {support}), 'pending');
  }
});

test('a caption is not a translation row and a header cannot bind two different rows', async () => {
  const local = 'guantes de soldadura';
  const item = 'welding gloves';
  const quote = 'We distribute guantes de soldadura to factories.';
  const caption = 'Bilingual catalogue';
  for (const [row, outcome] of [
    ['guantes de soldadura | welding gloves', 'verified'],
    ['guantes de soldadura | protective masks\ncaretas | welding gloves','pending'],
  ]) {
    const page = [caption, 'ES | EN', row].join('\n');
    assert.equal(await verified(item,local,quote,{support:page.replaceAll('\n',' '),supportPage:page}),outcome);
  }
  const lot = 'Lot 3: guantes de soldadura = welding gloves.';
  const page = caption + '\n' + lot + ' Lot 4: caretas = protective masks.';
  assert.equal(await verified(item,local,quote,{support:caption + ' ' + lot,supportPage:page}),'verified');
  assert.equal(await verified(item,local,quote,{support:caption + ' ' + lot.slice(0,-1),
    supportPage:page.replace('gloves.', 'gloves accessories.')}),'pending');
});

test('a translated catalogue cannot override transaction exclusions or change its author', async () => {
  const item = 'precision bearings';
  const local = 'rodamientos de precisión';
  const support = 'En el catálogo, «rodamientos de precisión» equivale a «precision bearings».';
  const sale = 'Talora Norte distribuye rodamientos de precisión';
  const options = {companyName: 'Talora Norte', support};
  assert.equal(await verified(item, local, sale + ' desde su almacén.', options), 'verified');
  for (const rest of [' en alquiler.', ' de segunda mano.', ' no disponibles.']) {
    assert.equal(await verified(item, local, sale + rest, options), 'pending');
  }
  for (const text of ['A blog claims “rodamientos de precisión” means “precision bearings”.',
    'No es correcto que «rodamientos de precisión» equivale a «precision bearings».',
    'En el catálogo, «rodamientos de precisión» equivale a «precision bearings», aunque aquí se refiere a juntas.']) {
    assert.equal(await verified(item, local, sale + ' desde su almacén.', {...options,support:text}), 'pending');
  }
  for (const tail of ['suppliers in Europe', 'manufacturers worldwide', 'wholesalers']) {
    assert.equal(await verified(item, item, 'We offer a selection of precision bearings ' + tail + '.'), 'pending');
  }
});

test('repeated table headers do not transfer a name between products', async () => {
  const rows = 'PL | EN\nfiltry oleju | oil filters';
  const quote = 'We distribute filtry oleju to retailers.';
  assert.equal(await verified('oil filters','filtry oleju',quote,
    {support:rows, supportPage:'PL | EN\nkarton | carton\n\n' + rows}), 'verified');
  const support = 'Lot 1: karton = carton. Lot 2: filtry oleju = oil filters.';
  assert.equal(await verified('oil filters','filtry oleju',quote,{support}), 'verified');
  assert.equal(await verified('oil filters','filtry oleju',quote,{support:support.replace('karton','filtry oleju')}),'pending');
});

test('a page heading must not become the governing verb of a supplier statement', async () => {
  const item = 'linen aprons';
  const quote = 'As workwear suppliers, we offer linen aprons and cotton trousers.';
  for (const heading of ['Wholesale Workwear Suppliers', 'Retail Workwear Manufacturers']) {
    assert.equal(await verified(item,item,quote,{original:heading + '\n' + quote}), 'verified');
  }
  for (const verb of ['retail','wholesale']) {
    assert.equal(await verified(item,item,'We offer repairs for linen aprons and ' + verb + ' linen aprons.'),'verified');
  }
});

test('an explicit first-person offer anchors the object even when a page heading has another verb', async () => {
  const product = 'cotton blankets';
  const quote = 'As a bedding supplier, we offer cotton blankets and throws.';
  for (const heading of ['Wholesale supplies for hotels', 'Home supplies by category', 'Shop offers and bedding suppliers']) {
    assert.equal(await verified(product, product, quote, { original: heading + ' Bedding Suppliers\n' + quote }), 'verified', heading);
    const directory = 'As a trade directory, we offer a catalog of cotton blankets suppliers in Europe.';
    assert.equal(await verified(product, product, directory, {original:heading+'\n'+directory}), 'pending');
  }
});

test('item and delegation checks apply equally to first-person and named actors', async () => {
  for (const quote of [
    '本公司向各地农机门店批发充电式修枝剪，全部为本厂自产。',
    '本公司向各地农机门店批发充电式修枝剪（包装盒），每箱六套。',
  ]) assert.equal(await verified('充电式修枝剪', '充电式修枝剪', quote), 'pending', quote);
  assert.equal(await verified('Silikonschläuche','Silikonschläuche',
    'Wir kaufen Silikonschläuche Zubehör für unser Werk.', {role:'end_user_factory', action:'sourcing'}), 'pending');
  const quote = 'Acme Industrial sells lunettes de protection to workshops.';
  const support = 'In our export catalogue, lunettes de protection is also known as safety goggles.';
  assert.equal(await verified('safety goggles','lunettes de protection',quote,{companyName:'Acme Industrial', support}),'verified');
});

test('only a shared actor and a separate sales predicate can establish a coordinated offer', async () => {
  const item = 'linen aprons';
  for (const quote of [
    'We offer repairs for linen aprons to customers who also supply spare parts and wholesale linen aprons.',
    'We offer maintenance for linen aprons to shops that offer installation and retail linen aprons.',
    'We offer guides for linen aprons to partners who provide training and sell linen aprons.',
    'We offer repairs for linen aprons to dealers who provide support and supply linen aprons.',
    'We offer cleaning for linen aprons to clients who offer logistics and distribute linen aprons.',
    'We offer repairs for commercial and wholesale linen aprons.',
    'We offer maintenance for commercial and retail linen aprons.',
    'We offer consulting for industrial and wholesale linen aprons.',
    'We offer guides for home and retail linen aprons.',
    'We offer cleaning for hotel and wholesale linen aprons.',
    'We offer parts for commercial and wholesale linen aprons.',
    'We offer repairs for linen aprons and list linen aprons.',
    'We offer repair guides for linen aprons and feature linen aprons.',
    'We offer training on linen aprons and include linen aprons.',
  ]) assert.equal(await verified(item, item, quote), 'pending', quote);
  for (const quote of [
    'We offer repairs for linen aprons and also retail linen aprons.',
    'We offer repairs for linen aprons and also wholesale linen aprons.',
  ]) assert.equal(await verified(item, item, quote), 'verified', quote);
});
