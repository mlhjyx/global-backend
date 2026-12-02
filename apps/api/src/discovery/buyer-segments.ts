import type { PlanQueryShape } from './icp-to-cpv';
import { hasProductTerm, productSearchAnchors, productTerms, readProductIntent, withProductIntent } from './product-intent';
import { searchableTerms, searchLanguageFor, tradeRoleTerms, type SearchLanguage } from './search-localization';

export const SEGMENT_EVIDENCE = {
  product_channel: '同品类渠道：官网显示经销、批发或代理目标产品。',
  application_channel: '应用行业渠道：官网显示设备商把目标产品作为配件、选件或配套商品出售，或明确列出随设备供货的目标产品。只有同一应用行业、使用或维修该产品不足以通过。',
  oem_integrator: '配套整机厂与集成商：官网有将目标产品集成到整机或交付项目的证据。',
  end_user: '终端用户：官网有在自身生产或运营中采购、使用目标产品的证据。',
} as const;
export type BuyerSegment = keyof typeof SEGMENT_EVIDENCE;

export function buyerSegment(value: unknown): BuyerSegment | undefined {
  return typeof value === 'string' && Object.hasOwn(SEGMENT_EVIDENCE, value) ? value as BuyerSegment : undefined;
}

export function segmentsForSelectedRoles(roles: readonly string[]): BuyerSegment[] {
  const segments = new Set<BuyerSegment>();
  for (const raw of roles) {
    const role = raw.replace(/[_-]/gu, ' ');
    if (/\b(?:distributors?|resellers?|dealers?|wholesalers?|agents?|importers?)\b|分销|经销|代理|批发|进口商/iu.test(role)) {
      segments.add('product_channel');
      segments.add('application_channel');
    }
    if (/\b(?:oems?|integrators?|manufacturers?)\b|整机厂|设备制造商|制造商|集成商|配套厂/iu.test(role)) segments.add('oem_integrator');
    if (/\bend[ _-]?(?:users?|customers?)\b|终端用户|终端客户|终端工厂/iu.test(role)) segments.add('end_user');
  }
  return [...segments];
}

export function profileBuyerSegments(attributes: unknown): BuyerSegment[] {
  const buyer = (attributes as { buyer_spec?: Record<string, unknown> } | null)?.buyer_spec;
  if (!buyer) return [];
  if (Array.isArray(buyer.selected_roles)) return segmentsForSelectedRoles(productTerms(buyer.selected_roles));
  // Older ICPs merged inferred roles into target_roles. Only recover their primary channel role.
  return segmentsForSelectedRoles(productTerms(buyer.trade_side)).filter(s => s === 'product_channel' || s === 'application_channel');
}

const SEGMENT_TRADE_SIDE: Record<BuyerSegment, string> = {
  product_channel: 'distributor', application_channel: 'distributor', oem_integrator: 'OEM', end_user: 'end user',
};

const TEXT_SOURCES = new Set(['google_places', 'public_web', 'model_web_search']);

// Words describe the purchasing relationship; product names always come from the selected ICP.
const RELATION_TERMS: Record<SearchLanguage, readonly [string, string, string, string]> = {
  en: ['equipment', 'with', 'optional', 'industrial procurement'],
  de: ['Anlagen', 'Zubehör', 'Optionen', 'Industrieeinkauf'],
  es: ['equipos', 'accesorios', 'opciones', 'compras industriales'],
  fr: ['équipements', 'accessoires', 'options', 'achats industriels'],
  it: ['macchinari', 'accessori', 'opzioni', 'acquisti industriali'],
  nl: ['machines', 'accessoires', 'opties', 'industriële inkoop'],
  pl: ['maszyny', 'akcesoria', 'opcje', 'zakupy przemysłowe'],
  zh: ['设备', '配套', '选配', '工业采购'],
  ms: ['peralatan', 'aksesori', 'pilihan', 'perolehan industri'],
  id: ['peralatan', 'aksesori', 'opsi', 'pengadaan industri'],
  vi: ['thiết bị', 'phụ kiện', 'tùy chọn', 'mua sắm công nghiệp'],
  th: ['อุปกรณ์', 'อุปกรณ์เสริม', 'ตัวเลือก', 'จัดซื้ออุตสาหกรรม'],
  ja: ['設備', '付属品', 'オプション', '産業調達'],
  ko: ['설비', '부속품', '옵션', '산업 구매'],
  pt: ['equipamentos', 'acessórios', 'opções', 'compras industriais'],
  tr: ['ekipman', 'aksesuar', 'seçenekler', 'endüstriyel satın alma'],
  ar: ['معدات', 'ملحقات', 'خيارات', 'مشتريات صناعية'],
};

function segmentKeywords(query: PlanQueryShape, segment: BuyerSegment, applications: string[]): string[] {
  const language = searchLanguageFor(query);
  const [equipment, bundled, optional, procurement] = RELATION_TERMS[language];
  const anchors = productSearchAnchors(query);
  const product = anchors[0];
  if (!product || segment === 'product_channel') return query.keywords;
  if (segment === 'end_user') return [`${product} ${procurement}`];
  const contexts = applications.length ? applications : [equipment];
  if (segment === 'oem_integrator') return contexts.map(app => `${app} OEM ${product}`);
  const contextWords = applications.flatMap(app => app.split(/\s+/u)).filter(word => word.length >= 4);
  const applicationProductNames = anchors.filter(anchor => hasProductTerm(anchor, contextWords));
  const anchorNames = new Set(anchors.map(anchor => anchor.toLowerCase()));
  const retained = query.keywords.filter(term => !anchorNames.has(term.toLowerCase()) &&
    hasProductTerm(term, anchors) && hasProductTerm(term, [...applications, ...applicationProductNames]));
  return productTerms([
    `${contexts[0]} ${bundled} ${product}`,
    ...retained,
    ...contexts.map(app => `${app} ${optional} ${product}`),
    ...contexts.map(app => `${app} ${product} ${tradeRoleTerms('distributor', language)[0]}`),
  ]).slice(0, 8);
}

/** Allocate the already routed slots; never add a query or change its market, source or budget. */
export function planBuyerSegments(queries: PlanQueryShape[], attributes: unknown): PlanQueryShape[] {
  const segments = profileBuyerSegments(attributes);
  const intent = readProductIntent(attributes);
  if (!segments.length || !intent.confirmed_products.length) {
    return queries.map(query => withProductIntent(query, intent));
  }
  const bySource = new Map<string, number>();
  const slots = queries.map(query => {
    const source = String(query.filters.source_hint);
    const textSource = TEXT_SOURCES.has(source);
    const applications = searchableTerms(intent.adjacent_applications, searchLanguageFor(query));
    const market = JSON.stringify(query.filters.country ?? '');
    let segment: BuyerSegment = segments.includes('product_channel') ? 'product_channel' : segments[0]!;
    if (source === 'ted' && segments.includes('end_user')) segment = 'end_user';
    if (textSource && segments.includes('application_channel')) {
      // Keep proven Places/web terms when the ICP has no market-language application.
      const applicationFirst = applications.length ? source !== 'model_web_search' : source === 'model_web_search';
      const key = JSON.stringify([market, source]);
      const index = bySource.get(key) ?? 0;
      bySource.set(key, index + 1);
      segment = (index % 2 === 0) === applicationFirst ? 'application_channel' : 'product_channel';
    }
    return { query, segment, applications, textSource, market };
  });

  // Reserve a text slot for each otherwise uncovered role in that market when room permits.
  // Cold-path rows retain their product, geography and provider-specific filters.
  for (const market of new Set(slots.map(slot => slot.market))) {
    const local = slots.filter(slot => slot.market === market);
    const count = (segment: BuyerSegment) => local.filter(slot => slot.segment === segment).length;
    for (const missing of segments.filter(segment => !count(segment))) {
      const spare = local.find(slot => slot.textSource && count(slot.segment) > 1);
      if (spare) spare.segment = missing;
    }
  }
  const totals = Object.fromEntries(segments.map(segment =>
    [segment, slots.filter(slot => slot.segment === segment).length]));
  return slots.map(({ query, segment, applications, textSource }, index) => {
    const filters = {
      ...query.filters,
      buyer_segment: segment,
      ...(index === 0 ? { buyer_segment_counts: totals } : {}),
      ...(textSource || query.filters.trade_side ? { trade_side: SEGMENT_TRADE_SIDE[segment] } : {}),
    };
    const routed = withProductIntent({ ...query, filters }, intent);
    return textSource ? { ...routed, keywords: segmentKeywords(routed, segment, applications) } : routed;
  });
}
