import { readBuyerScenarioFromPlan } from './buyer-procurement-scenarios';
import type { PlanQueryShape } from './icp-to-cpv';
import { hasProductTerm, hasSolarProduct, productCategorySearchTerms, productSearchAnchors, productTerms, readProductIntent, withProductIntent } from './product-intent';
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
    // The six UI choices share the existing evidence categories. Keep the exact
    // role for query wording below, even when two roles share one category.
    switch (raw.trim().toLowerCase()) {
      case 'epc': segments.add('oem_integrator'); continue;
      case 'installer': segments.add('product_channel'); continue;
      case 'developer':
      case 'factory_direct': segments.add('end_user'); continue;
    }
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

/**
 * Installation companies are a channel of the product-channel segment, not a fifth segment: the segment
 * key is an API enum. `icp.design` marks a standalone unit installed and commissioned on site; a buyer
 * may also select an installer. EPC project delivery uses the integration segment. Solar keeps its own installer and EPC path.
 */
export const INSTALLATION_CHANNEL_EVIDENCE = '工程安装渠道：本画像的目标产品需要现场安装。官网用第一方原文明确写明供货并安装（或销售）目标品类整机的工程安装公司，属于目标渠道，不要求列出第三方品牌、库存或报价。只写安装、没写供货或销售的，只做维修、保养、升级、应急抢修的，给 weak。以租赁为主、或者目标品类只卖自有品牌整机的，不是目标买家。安装对象必须是确认产品或其直接同义品，用途要一致：同名设备的楼宇暖通或民用版本与工业版本分开判断。本口径优先于画像排除项里对承包商的笼统表述。直接制造同类整机的同行仍按同行排除。';

const INSTALLER_ROLE = /\b(?:installers?|installation|epc|contractors?)\b|安装|工程总包/iu;

// Places role word for installers of the confirmed unit. Only languages with an established trade phrase;
// other markets keep their current Places terms.
const INSTALLER_SEARCH_TERMS: Partial<Record<SearchLanguage, string>> = {
  en: 'installers', de: 'Fachbetrieb', fr: 'installateur', es: 'instaladores', it: 'installatori', nl: 'installateur', zh: '安装公司',
};

function installerSearchTerm(query: PlanQueryShape): string | undefined {
  const role = INSTALLER_SEARCH_TERMS[searchLanguageFor(query)];
  const product = productSearchAnchors(query)[0];
  return role && product ? `${product} ${role}` : undefined;
}

/**
 * Generic names of whole units that are normally installed, piped or wired in, and commissioned on site.
 * A class goes in only when all of these hold: it names a whole machine sold as such, never a part,
 * consumable, brand, model or seller; its usual delivery needs installation and commissioning at the
 * customer's site; and its English and Chinese names are added together. Plug-in qualifiers name sizes of
 * the same class that are bought and plugged in.
 */
export const SITE_INSTALLED_UNIT_CLASSES = {
  en: ['compressor', 'chiller', 'boiler', 'cooling tower', 'generator set', 'genset'],
  zh: ['压缩机', '空压机', '冷水机', '冷水机组', '锅炉', '冷却塔', '发电机组'],
  plugIn: ['portable', 'mini', 'handheld', 'hand-held', 'desktop', 'benchtop', 'tabletop', '便携', '迷你', '手持', '台式'],
} as const;

const escapeTerm = (term: string) => term.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
const UNIT_HEAD = new RegExp(`(?:\\b(?:${SITE_INSTALLED_UNIT_CLASSES.en.map(escapeTerm).join('|')})s?|${SITE_INSTALLED_UNIT_CLASSES.zh.join('|')})$`, 'iu');
const PLUG_IN = new RegExp(`\\b(?:${SITE_INSTALLED_UNIT_CLASSES.plugIn.filter(t => /^[a-z-]+$/u.test(t)).join('|')})\\b|${
  SITE_INSTALLED_UNIT_CLASSES.plugIn.filter(t => !/^[a-z-]+$/u.test(t)).join('|')}`, 'iu');

/** The unit class when it is the product's head noun, read before any "for ..." use or bracketed note. */
function siteInstalledUnitClass(product: string): string | undefined {
  const head = product.replace(/\s+for\s+.*$/iu, '').replace(/\s*[(（][^)）]*[)）]\s*$/u, '').trim();
  return PLUG_IN.test(head) ? undefined : UNIT_HEAD.exec(head)?.[0].toLowerCase();
}

/**
 * Delivery mode as stored on the ICP, with where it came from. An explicit `icp.design` answer stands.
 * A missing or `unknown` answer becomes `site_installed_unit` only when every confirmed product is one of
 * the classes above; the matched class names are kept so each inference can be audited or rolled back.
 */
export function installationDeliveryLineage(attributes: Record<string, unknown>): Record<string, unknown> {
  const model = attributes.installation_delivery;
  if (model === 'site_installed_unit' || model === 'component_or_plug_in') return { installation_delivery_source: 'model' };
  const products = readProductIntent(attributes).confirmed_products;
  const classes = products.map(siteInstalledUnitClass);
  if (products.length && classes.every(Boolean)) {
    return { installation_delivery: 'site_installed_unit', installation_delivery_source: 'product_name',
      installation_delivery_terms: [...new Set(classes)] };
  }
  return model === 'unknown' ? { installation_delivery_source: 'model' } : {};
}

export function installationChannelEnabled(attributes: unknown): boolean {
  const attrs = (attributes ?? {}) as Record<string, unknown>;
  const products = readProductIntent(attrs).confirmed_products;
  if (!products.length || hasSolarProduct(products) || !profileBuyerSegments(attrs).includes('product_channel')) return false;
  if (attrs.installation_delivery === 'site_installed_unit') return true;
  const buyer = attrs.buyer_spec as { selected_roles?: unknown } | undefined;
  return productTerms(buyer?.selected_roles).some(role => INSTALLER_ROLE.test(role.replace(/[_-]/gu, ' ')));
}

const SEGMENT_TRADE_SIDE: Record<BuyerSegment, string> = {
  product_channel: 'distributor', application_channel: 'distributor', oem_integrator: 'OEM', end_user: 'end user',
};

const TEXT_SOURCES = new Set(['google_places', 'public_web', 'model_web_search']);

// Words describe the purchasing relationship; product names always come from the selected ICP.
const RELATION_TERMS: Record<SearchLanguage, readonly [string, string]> = {
  en: ['equipment', 'industrial procurement'],
  de: ['Anlagen', 'Industrieeinkauf'],
  es: ['equipos', 'compras industriales'],
  fr: ['équipements', 'achats industriels'],
  it: ['macchinari', 'acquisti industriali'],
  nl: ['machines', 'industriële inkoop'],
  pl: ['maszyny', 'zakupy przemysłowe'],
  zh: ['设备', '工业采购'],
  ms: ['peralatan', 'perolehan industri'],
  id: ['peralatan', 'pengadaan industri'],
  vi: ['thiết bị', 'mua sắm công nghiệp'],
  th: ['อุปกรณ์', 'จัดซื้ออุตสาหกรรม'],
  ja: ['設備', '産業調達'],
  ko: ['설비', '산업 구매'],
  pt: ['equipamentos', 'compras industriais'],
  tr: ['ekipman', 'endüstriyel satın alma'],
  ar: ['معدات', 'مشتريات صناعية'],
};

const EN_PROCUREMENT_EVIDENCE = /\b(?:procurement|purchasing|buyers?|tenders?|rfqs?|rfps?|sourcing|end[- ]users?)\b/iu;
const INTERNATIONAL_PROCUREMENT_EVIDENCE = /\b(?:procurement|purchasing|buyers?|rfqs?|rfps?|end[- ]users?)\b/iu;

// Positive recognition of explicit buyer procurement, tender or operator-use wording
// so dispatch never overwrites explicit buyer-side keywords.
const BUYER_PROCUREMENT_EVIDENCE: Readonly<Record<SearchLanguage, RegExp>> = Object.freeze({
  en: EN_PROCUREMENT_EVIDENCE,
  de: /einkauf|beschaffung|ausschreibung|vergabe|eigenbedarf|betreiber/iu,
  es: /\b(?:compras?|adquisici[oó]n(?:es)?|licitaci[oó]n(?:es)?|comprador(?:es)?)\b/iu,
  fr: /\b(?:achats?|approvisionnements?|appels?\s+d['’]offres?|acheteurs?|exploitants?)\b/iu,
  it: /\b(?:acquist[oi]|approvvigionament[oi]|gar[ae]\s+d['’]appalto|appalt[oi]|acquirent[ei])\b/iu,
  nl: /inkoop|\b(?:inkopers?|aanbesteding(?:en)?)\b/iu,
  pl: /\b(?:zakup(?:y|[oó]w)?|zam[oó]wieni[ae]|przetarg(?:i|[oó]w)?|nabywc[ay])\b/iu,
  zh: /采购|招标|自用|求购/u,
  ms: /\b(?:perolehan|pembelian|tender)\b/iu,
  id: /\b(?:pengadaan|pembelian|tender)\b/iu,
  vi: /(?:^|[^\p{L}\p{N}])(?:mua\s+sắm|thu\s+mua|đấu\s+thầu)(?=$|[^\p{L}\p{N}])/iu,
  th: /จัดซื้อ|จัดจ้าง|ประมูล/u,
  ja: /調達|購買|入札/u,
  ko: /구매|조달|입찰/u,
  pt: /\b(?:compras?|aquisi[cç](?:[aã]o|[oõ]es)|licita[cç](?:[aã]o|[oõ]es)|comprador(?:es)?)\b/iu,
  tr: /(?:^|[^\p{L}\p{N}])(?:sat[ıi]n\s+alma|ihale(?:ler)?|al[ıi]c[ıi](?:lar)?)(?=$|[^\p{L}\p{N}])/iu,
  ar: /مشتريات|مناقصة|مناقصات|شراء/u,
});

export function buyerProcurementRelationTerm(language: SearchLanguage): string {
  return RELATION_TERMS[language][1];
}

export function hasBuyerProcurementEvidence(text: string, language: SearchLanguage): boolean {
  return hasProductTerm(text, [RELATION_TERMS[language][1]]) ||
    BUYER_PROCUREMENT_EVIDENCE[language].test(text) ||
    (language !== 'en' && INTERNATIONAL_PROCUREMENT_EVIDENCE.test(text));
}

function segmentKeywords(query: PlanQueryShape, segment: BuyerSegment, applications: string[]): string[] {
  const language = searchLanguageFor(query);
  const [equipment, procurement] = RELATION_TERMS[language];
  const anchors = productSearchAnchors(query);
  const product = anchors[0];
  if (!product || segment === 'product_channel') return query.keywords;
  const categories = productCategorySearchTerms(query);
  if (segment === 'end_user') return productTerms([`${product} ${procurement}`, ...categories]);
  if (segment === 'oem_integrator') {
    const contexts = applications.length ? applications : [equipment];
    return productTerms([...contexts.slice(0, 4).map(app => `${app} OEM ${product}`), ...categories]).slice(0, 8);
  }
  // Use a product name that buyers actually sell in the application, such as “laser chiller”.
  // The segment still governs the required evidence, even if the search engine gets a short query.
  const categoryNames = new Set(categories.map(term => term.toLowerCase()));
  const specific = anchors.find(term => !categoryNames.has(term.toLowerCase()));
  return productTerms([specific, ...categories, ...anchors]).slice(0, 8);
}

const SELECTABLE_ROLES = new Set(['distributor', 'wholesaler', 'installer', 'epc', 'developer', 'factory_direct']);

const WHOLESALE_TERMS: Record<SearchLanguage, string> = {
  en: 'wholesaler', de: 'Großhandel', fr: 'grossiste', es: 'mayorista', it: 'grossista', nl: 'groothandel',
  pl: 'hurtownia', zh: '批发商', ms: 'pemborong', id: 'grosir', vi: 'bán buôn', th: 'ค้าส่ง', ja: '卸売業者',
  ko: '도매업체', pt: 'atacadista', tr: 'toptancı', ar: 'تاجر جملة',
};

// Rebuild from confirmed names at dispatch too. Generic category terms can precede the SKU in search anchors.
export function buyerRoleSearchTerm(query: Pick<PlanQueryShape, 'filters'>): string | undefined {
  const language = searchLanguageFor(query);
  const intent = readProductIntent(query.filters);
  const categories = query.filters.search_product_language === language
    ? productCategorySearchTerms(query)
    : [];
  const confirmed = searchableTerms(intent.confirmed_products, language)[0];
  const product =
    language !== 'en' && language !== 'zh' && categories.length > 0 &&
    (!confirmed || (!/\d/u.test(confirmed) && !hasProductTerm(confirmed, categories)))
      ? categories[0]
      : confirmed ?? productSearchAnchors(query)[0];
  if (!product) return undefined;
  const role = query.filters.trade_side;
  const term = role === 'installer' ? INSTALLER_SEARCH_TERMS[language] ?? 'installer'
    : role === 'epc' ? 'EPC'
    : role === 'developer' ? 'project developer'
    : role === 'factory_direct' ? RELATION_TERMS[language][1]
    : role === 'wholesaler' ? WHOLESALE_TERMS[language]
    : role === 'distributor' ? tradeRoleTerms('distributor', language)[0]
    : undefined;
  return term ? `${product} ${term}` : undefined;
}

/** Allocate the already routed slots; never add a query or change its market, source or budget. */
export function planBuyerSegments(queries: PlanQueryShape[], attributes: unknown): PlanQueryShape[] {
  const segments = profileBuyerSegments(attributes);
  const intent = readProductIntent(attributes);
  const buyer = (attributes as { buyer_spec?: { selected_roles?: unknown } } | null)?.buyer_spec;
  const roles = productTerms(buyer?.selected_roles).map(role => role.toLowerCase()).filter(role => SELECTABLE_ROLES.has(role));
  // prepareBuyerScenarioQueries has already scoped these searches and removed conflicting roles.
  const scenario = readBuyerScenarioFromPlan(queries);
  if (scenario || !segments.length || !intent.confirmed_products.length) {
    return queries.map((query, index) => {
      const routed = withProductIntent(query, intent);
      if (index || !roles.length) return routed;
      const reason = scenario ? '使用已确认采购场景，未单独分配角色查询位' : '缺少已确认产品，未分配角色查询位';
      return { ...routed, rationale: `${query.rationale}\n[buyer_roles] ${reason}：${roles.join(', ')}` };
    });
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
    return { query, segment, applications, textSource, market, role: undefined as string | undefined };
  });

  // Reserve a text slot for each otherwise uncovered role in that market when room permits.
  // Cold-path rows retain their product, geography and provider-specific filters.
  for (const market of new Set(slots.map(slot => slot.market))) {
    const local = slots.filter(slot => slot.market === market);
    const count = (segment: BuyerSegment) => local.filter(slot => slot.segment === segment).length;
    for (const missing of segments.filter(segment => !count(segment))) {
      // An application search is a second channel strategy, not a separate requested role.
      const spare = local.find(slot => slot.textSource && count(slot.segment) > 1)
        ?? (missing !== 'application_channel' && count('product_channel')
          ? local.find(slot => slot.textSource && slot.segment === 'application_channel') : undefined);
      if (spare) spare.segment = missing;
    }
    // Keep separate text slots for choices sharing a segment, e.g. project developers and factories.
    const text = local.filter(slot => slot.textSource);
    const missing: string[] = [];
    for (const role of roles) {
      const eligible = segmentsForSelectedRoles([role]);
      const free = text.filter(slot => !slot.role);
      const slot = free.find(item => item.segment === eligible[0])
        ?? free.find(item => eligible.includes(item.segment))
        ?? free.find(item => local.some(other => other !== item && other.segment === item.segment))
        ?? free.find(item => item.segment === 'application_channel');
      if (!slot) {
        missing.push(role);
        continue;
      }
      if (!eligible.includes(slot.segment)) slot.segment = eligible[0]!;
      slot.role = role;
    }
    for (const slot of text) {
      slot.role ??= roles.find(role => segmentsForSelectedRoles([role]).includes(slot.segment));
    }
    if (missing.length) {
      const first = local[0]!;
      first.query = { ...first.query, rationale: `${first.query.rationale}\n[buyer_roles] 本市场可用文本查询位不足：${missing.join(', ')}` };
    }
  }
  const totals = Object.fromEntries(segments.map(segment =>
    [segment, slots.filter(slot => slot.segment === segment).length]));
  const installation = installationChannelEnabled(attributes);
  const installerSearchMarkets = new Set<string>();
  return slots.map(({ query, segment, applications, textSource, market, role }, index) => {
    const channel = installation && (segment === 'product_channel' || segment === 'application_channel');
    const filters: Record<string, unknown> = {
      ...query.filters,
      buyer_segment: segment,
      ...(index === 0 ? { buyer_segment_counts: totals } : {}),
      ...(textSource || (!roles.length && query.filters.trade_side) ? { trade_side: SEGMENT_TRADE_SIDE[segment] } : {}),
      ...(channel ? { installation_channel: true } : {}),
    };
    if (role) {
      filters.trade_side = role;
      for (const key of ['business_model', 'establishment_type', 'role']) delete filters[key];
      // A segment disables the provider's native solar installer and EPC category grid.
      if (query.filters.source_hint === 'google_places' && hasSolarProduct(intent.confirmed_products) &&
          (role === 'installer' || role === 'epc' || role === 'developer')) delete filters.buyer_segment;
    }
    const routed = withProductIntent({ ...query, filters }, intent);
    if (!textSource) return routed;
    const phrase = role && role !== 'distributor' && segment !== 'application_channel' ? buyerRoleSearchTerm(routed) : undefined;
    const keyworded = { ...routed, keywords: phrase
      ? productTerms([phrase, ...productCategorySearchTerms(routed)]).slice(0, 8)
      : segmentKeywords(routed, segment, applications) };
    // One Places search per market names installers. It takes a search inside the slot, not a slot.
    if (!channel || query.filters.source_hint !== 'google_places' || installerSearchMarkets.has(market)) return keyworded;
    const installerSearch = installerSearchTerm(keyworded);
    if (!installerSearch) return keyworded;
    installerSearchMarkets.add(market);
    return { ...keyworded, filters: { ...keyworded.filters, installation_search: installerSearch } };
  });
}
