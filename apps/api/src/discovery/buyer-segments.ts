import { productCode } from './product-taxonomy-scope';
import { isSafeBusinessText } from './raw-source-field-contract';
import { createLegacyBuyerRoleMapper, type SearchRole } from './legacy-buyer-roles';
import { readBuyerScenarioFromPlan } from './buyer-procurement-scenarios';
import type { PlanQueryShape } from './icp-to-cpv';
import { categorySearchForms, hasProductTerm, hasSolarProduct, normalizeProductSearchText, productCategorySearchTerms, productSearchAnchors, productTerms, readProductIntent, withProductIntent } from './product-intent';
import { searchableTerms, searchLanguageFor, tradeRoleTerms, type SearchLanguage } from './search-localization';

export { addConfirmedBuyerScenarioDrafts as addNeutralScenarioDrafts } from './buyer-procurement-scenarios';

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

// These are search routes, not proof of a company's purchasing role. Match complete
// expressions only: a substring such as "非经销商" must never select a distributor.
const ROLE_ROUTES = {
  distributor: ['product_channel', 'application_channel'],
  wholesaler: ['product_channel', 'application_channel'],
  installer: ['product_channel'],
  epc: ['oem_integrator'],
  oem: ['oem_integrator'],
  developer: ['end_user'],
  factory_direct: ['end_user'],
} as const satisfies Record<SearchRole, readonly BuyerSegment[]>;

const ROLE_ALIASES = new Map<string, SearchRole>();
function registerRole(role: SearchRole, ...aliases: string[]) {
  for (const name of [role, ...aliases]) ROLE_ALIASES.set(name, role);
}
registerRole('distributor', 'distributors', 'reseller', 'resellers', 'dealer', 'dealers',
  'importer', 'importers', '分销', '分销商', '经销', '经销商', '代理商', '进口商');
registerRole('wholesaler', 'wholesalers', '批发', '批发商');
registerRole('installer', 'installers', '安装商');
registerRole('epc', 'epc_integrator', 'epc_集成', '工程总包', '工程总包商');
registerRole('oem', 'oems', 'oem_buyer', 'oem_integrator', 'system_integrator', 'integrator',
  'integrators', '整机厂', '设备配套', '系统集成商', '集成商', '配套厂');
registerRole('developer', '项目开发商');
registerRole('factory_direct', 'end_buyer', 'end_user_factory', 'end_user', 'end_users',
  'end_customer', 'end_customers', '终端客户', '终端用户', '终端工厂', '工厂直采');

export const resolveLegacyBuyerRoles = createLegacyBuyerRoleMapper(ROLE_ALIASES);

function roleValues(value: unknown): string[] {
  const list = Array.isArray(value) ? value : [value];
  return list.filter((item): item is string => typeof item === 'string' && !!item.trim());
}

function resolveRoles(values: readonly string[]) {
  const roles = new Set<SearchRole>();
  const unresolved = new Set<string>();
  for (const raw of values) {
    const text = raw.normalize('NFKC').trim().toLowerCase();
    const parts = text.split('+').map(part => ROLE_ALIASES.get(part.trim().replace(/[\s-]+/gu, '_')));
    // A mixed phrase containing a negation or an unknown term needs human review.
    if (!parts.every((part): part is SearchRole => part !== undefined)) unresolved.add(text);
    else for (const part of parts) roles.add(part);
  }
  const segments = [...new Set<BuyerSegment>([...roles].flatMap(role => [...ROLE_ROUTES[role]]))];
  return { roles: [...roles], segments, unresolved: unresolved.size };
}

export function segmentsForSelectedRoles(roles: readonly string[]): BuyerSegment[] {
  return resolveRoles(roles).segments;
}

function strictSelectedRoles(attributes: unknown): string[] | undefined {
  if (!attributes || typeof attributes !== 'object' || Array.isArray(attributes)) return undefined;
  const scope = (attributes as { product_scope?: unknown }).product_scope;
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return undefined;
  if ((scope as { strictBuyerRoles?: unknown }).strictBuyerRoles !== true) return undefined;
  const selected = (scope as { selectedBuyerRoles?: unknown }).selectedBuyerRoles;
  return Array.isArray(selected) ? roleValues(selected) : [];
}

function selectedProfileRoles(attributes: unknown) {
  const strictRoles = strictSelectedRoles(attributes);
  if (strictRoles !== undefined) return { ...resolveRoles(strictRoles), strict: true };
  const buyer = (attributes as { buyer_spec?: Record<string, unknown> } | null)?.buyer_spec;
  // A new explicit empty selection means exploration, even if a model inferred a trade side.
  if (Array.isArray(buyer?.selected_roles)) {
    return { ...resolveRoles(roleValues(buyer.selected_roles)), strict: false };
  }
}

function profileRoles(attributes: unknown) {
  const selected = selectedProfileRoles(attributes);
  if (selected) return selected;
  const attrs = attributes as { trade_side?: unknown; business_model?: unknown; buyer_spec?: Record<string, unknown> } | null;
  const buyer = attrs?.buyer_spec;
  // Historical target_roles mixed in guesses. Use the original trade-side expression instead,
  // falling back to business_model when trade_side is absent so legacy negated/unknown values
  // cannot inherit a regex-stamped distributor role silently.
  const inner = roleValues(buyer?.trade_side);
  const top = inner.length ? inner : roleValues(attrs?.trade_side);
  const legacy = top.length ? top : roleValues(attrs?.business_model);
  return { ...resolveRoles(legacy), strict: false };
}

// Search planning can report unresolved legacy fields without changing model evidence or strict scope.
function plannedRoles(attributes: unknown) {
  const selected = selectedProfileRoles(attributes);
  if (selected) return { ...selected, legacy: undefined };
  const legacy = resolveLegacyBuyerRoles(attributes);
  return { ...resolveRoles(legacy.routes), unresolved: legacy.review.length, legacy };
}

export function profileBuyerSegments(attributes: unknown): BuyerSegment[] {
  return profileRoles(attributes).segments;
}

/**
 * Installation companies are a channel of the product-channel segment, not a fifth segment: the segment
 * key is an API enum. `icp.design` marks a standalone unit installed and commissioned on site; a buyer
 * may also select an installer. EPC project delivery uses the integration segment. Solar keeps its own installer and EPC path.
 */
export const INSTALLATION_CHANNEL_EVIDENCE = '工程安装渠道：本画像的目标产品需要现场安装。官网用第一方原文明确写明供货并安装（或销售）目标品类整机的工程安装公司，属于目标渠道，不要求列出第三方品牌、库存或报价。只写安装、没写供货或销售的，只做维修、保养、升级、应急抢修的，给 weak。以租赁为主、或者目标品类只卖自有品牌整机的，不是目标买家。安装对象必须是确认产品或其直接同义品，用途要一致：同名设备的楼宇暖通或民用版本与工业版本分开判断。本口径优先于画像排除项里对承包商的笼统表述。直接制造同类整机的同行仍按同行排除。';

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
  const { segments, roles, strict } = profileRoles(attrs);
  if (!products.length || hasSolarProduct(products) || !segments.includes('product_channel')) return false;
  if (strict) return roles.includes('installer');
  if (attrs.installation_delivery === 'site_installed_unit') return true;
  return roles.includes('installer') || roles.includes('epc');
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
  fr: /\b(?:achats?|approvisionnements?|appels?\s+d['’ ]offres?|acheteurs?|exploitants?)\b/iu,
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

const WHOLESALE_TERMS: Record<SearchLanguage, string> = {
  en: 'wholesaler', de: 'Großhandel', fr: 'grossiste', es: 'mayorista', it: 'grossista', nl: 'groothandel',
  pl: 'hurtownia', zh: '批发商', ms: 'pemborong', id: 'grosir', vi: 'bán buôn', th: 'ค้าส่ง', ja: '卸売業者',
  ko: '도매업체', pt: 'atacadista', tr: 'toptancı', ar: 'تاجر جملة',
};

// Search vocabulary only. These terms never determine buyer eligibility.
const DEVELOPER_TERMS: Record<SearchLanguage, string> = {
  en: 'project developer', de: 'Projektentwickler', fr: 'développeur de projets',
  it: 'sviluppatore di progetti', es: 'promotor de proyectos', nl: 'projectontwikkelaar',
  pl: 'deweloper projektów', zh: '项目开发商', ms: 'pemaju projek', id: 'pengembang proyek',
  vi: 'nhà phát triển dự án', th: 'ผู้พัฒนาโครงการ', ja: 'プロジェクト開発会社',
  ko: '프로젝트 개발사', pt: 'desenvolvedor de projetos', tr: 'proje geliştiricisi', ar: 'مطور مشاريع',
};

// Aliases route the planner's wording to an existing search slot only.
// They do not establish a company's role or change buyer eligibility.
const DEVELOPER_ALIASES: Partial<Record<SearchLanguage, readonly string[]>> = {
  en: ['developer'], de: ['Projektentwicklung'],
  fr: ['développeur de projet', 'développeurs de projets', 'maître d’ouvrage'],
  es: ['promotores de proyectos', 'desarrollador de proyectos', 'desarrolladores de proyectos'],
  it: ['sviluppatori di progetti'], pt: ['desenvolvedores de projetos'],
  tr: ['proje geliştirici'], ko: ['프로젝트개발사'], ja: ['デベロッパー'],
  ar: ['مطور المشاريع'], vi: ['chủ đầu tư'],
};

const INSTALLER_ALIASES: Partial<Record<SearchLanguage, readonly string[]>> = {
  en: ['installer'], de: ['Installateur'], ja: ['設置業者', '施工会社'], pt: ['instalador'], ko: ['설치업체'],
};

export function safePlannedTerm(term: string, confirmed: string | undefined, maxChars: number): boolean {
  const text = term.normalize('NFKC');
  if (text.length > maxChars) return false;
  const code = confirmed && productCode(confirmed);
  // Check a normalized copy, keeping the original language and units for search.
  const checked = code ? text.replace(/\S+/gu, (token) => {
    const raw = token.replace(/^\(|\)$/gu, '');
    return raw.toLowerCase() === code.toLowerCase() ? 'SKU' : token;
  }) : text;
  return isSafeBusinessText(checked, maxChars, maxChars * 4);
}

function plannedRoleTerm(
  keywords: readonly string[], language: SearchLanguage, anchors: readonly string[], role: string,
  confirmed: string | undefined, maxWords: number,
): string | undefined {
  const languages: SearchLanguage[] = language === 'en' ? ['en'] : [language, 'en'];
  const labels = (lang: SearchLanguage): Record<string, string[]> => ({
    developer: [DEVELOPER_TERMS[lang], ...(DEVELOPER_ALIASES[lang] ?? [])],
    installer: [INSTALLER_SEARCH_TERMS[lang] ?? '', ...(INSTALLER_ALIASES[lang] ?? [])],
    wholesaler: [WHOLESALE_TERMS[lang], ...(lang === 'zh' ? ['批发'] : [])],
    factory_direct: [RELATION_TERMS[lang][1]],
    epc: ['EPC', '工程总包'],
    OEM: ['OEM', 'system integrator', '系统集成商'],
  });
  const local = labels(language);
  const expected = local[role];
  if (!Array.isArray(expected)) return undefined;
  // English vocabulary can identify a conflict, but cannot validate a local role.
  const otherRoles = ['supplier', '终端客户', ...languages.flatMap((lang) => [
    ...tradeRoleTerms('distributor', lang), ...tradeRoleTerms('manufacturer', lang),
    ...Object.values(lang === language ? local : labels(lang)).flat(),
  ])].filter((word) => word && !expected.includes(word));
  const products = anchors.map(normalizeProductSearchText).sort((a, b) => b.length - a.length);
  // Preserve the first valid expression even if a later SKU variant uses
  // the preferred dictionary spelling. Replaying the plan must be stable.
  return searchableTerms(productTerms(keywords), language).find((raw) => {
    const words = raw.split(/\s+/u);
    // A single-slot query may have appended its own confirmed SKU on the first pass.
    const appended = words.length === maxWords + 1 && (role === 'factory_direct' || role === 'developer') &&
      confirmed && words.at(-1) === productCode(confirmed);
    if (words.length > maxWords + (appended ? 1 : 0) || !safePlannedTerm(raw, confirmed, 200)) return false;
    const lower = normalizeProductSearchText(raw);
    const anchor = products.find((word) => hasProductTerm(lower, [word]));
    if (!anchor || products.includes(lower)) return false;
    const qualifier = lower.replace(anchor, ' ').trim();
    const procurement = hasBuyerProcurementEvidence(qualifier, language);
    if (!qualifier || hasProductTerm(qualifier, otherRoles)) return false;
    if (role === 'factory_direct') return hasProductTerm(qualifier, expected) || BUYER_PROCUREMENT_EVIDENCE[language].test(qualifier);
    return !procurement && hasProductTerm(qualifier, expected);
  });
}

// Rebuild from confirmed names at dispatch too. Generic category terms can precede the SKU in search anchors.
export function buyerRoleSearchTerm(
  query: Pick<PlanQueryShape, 'filters'> & { keywords?: readonly string[] },
  mode: 'search' | 'rotation' = 'search',
): string | undefined {
  const language = searchLanguageFor(query);
  const intent = readProductIntent(query.filters);
  const categories = query.filters.search_product_language === language
    ? productCategorySearchTerms(query)
    : [];
  const confirmed = searchableTerms(productTerms(intent.confirmed_products), language)[0];
  const product =
    language !== 'en' && language !== 'zh' && categories.length > 0 &&
    (!confirmed || (!/\d/u.test(confirmed) && !hasProductTerm(confirmed, categories)))
      ? categories[0]
      : confirmed ?? productSearchAnchors(query)[0];
  if (!product) return undefined;
  const role = query.filters.trade_side;
  if (role === 'OEM' && searchableTerms(intent.adjacent_applications, language).length) return undefined;
  if (mode === 'search' && typeof role === 'string' && role !== 'distributor') {
    const channel = query.filters.buyer_segment === 'product_channel' && query.filters.source_hint === 'public_web';
    const original = plannedRoleTerm(query.keywords ?? [], language,
      [...categories, ...categorySearchForms(categories, language), ...productSearchAnchors(query)], role, intent.confirmed_products[0], channel ? 6 : 10);
    if (original) return original;
  }
  if (role === 'developer') {
    const local = language === 'en' ? product : categories[0] ?? product;
    return productTerms([local + ' ' + DEVELOPER_TERMS[language], local])[0];
  }
  const term = role === 'installer' ? INSTALLER_SEARCH_TERMS[language] ?? 'installer'
    : role === 'epc' ? 'EPC'
    : role === 'factory_direct' ? RELATION_TERMS[language][1]
    : role === 'wholesaler' ? WHOLESALE_TERMS[language]
    : role === 'distributor' ? tradeRoleTerms('distributor', language)[0]
    : undefined;
  if (!term) return undefined;
  const primary = product + ' ' + term;
  // Count the original product/role combination before compacting it for display in a slot.
  if (mode === 'rotation') return primary;
  const compact = categories[0] && categories[0] + ' ' + term;
  const channel = query.filters.source_hint === 'public_web' && query.filters.buyer_segment === 'product_channel';
  return productTerms([primary, compact]).find((word) => !channel || word.split(/\s+/u).length <= 6) ?? compact ?? primary;
}

const STALE_ROLE_FILTER_KEYS = [
  'trade_side',
  'buyer_segment',
  'buyer_segment_counts',
  'installation_channel',
  'installation_search',
  'business_model',
  'establishment_type',
  'role',
] as const;

function stripRoleFilters(query: PlanQueryShape): PlanQueryShape {
  const filters: Record<string, unknown> = { ...query.filters };
  let changed = false;
  for (const key of STALE_ROLE_FILTER_KEYS) {
    if (key in filters) {
      delete filters[key];
      changed = true;
    }
  }
  return changed ? { ...query, filters } : query;
}

/** Only an unambiguous selection may contribute a role to localized fill keywords. */
export function coverageBuyerRole(attributes: unknown): string | null {
  const { roles, unresolved, legacy } = plannedRoles(attributes);
  return !unresolved && !legacy?.unrouted.length && roles.length === 1 ? roles[0]! : null;
}

/** Allocate the already routed slots; never add a query or change its market, source or budget. */
export function allocateBuyerSegments(queries: PlanQueryShape[], attributes: unknown): PlanQueryShape[] {
  const { segments, roles } = plannedRoles(attributes);
  const intent = readProductIntent(attributes);
  const scenario = readBuyerScenarioFromPlan(queries);
  if (scenario || !segments.length || !intent.confirmed_products.length) {
    // Only a confirmed scenario owns its role filters when no segments can be allocated.
    return queries.map(query => withProductIntent(scenario ? query : stripRoleFilters(query), intent));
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
    for (const role of roles) {
      const eligible: readonly BuyerSegment[] = ROLE_ROUTES[role];
      const free = text.filter(slot => !slot.role);
      const slot = free.find(item => item.segment === eligible[0])
        ?? free.find(item => eligible.includes(item.segment))
        ?? free.find(item => local.some(other => other !== item && other.segment === item.segment))
        ?? free.find(item => item.segment === 'application_channel');
      if (!slot) continue;
      if (!eligible.includes(slot.segment)) slot.segment = eligible[0]!;
      slot.role = role;
    }
    for (const slot of text) {
      slot.role ??= roles.find(role => ROLE_ROUTES[role].some(segment => segment === slot.segment));
    }
  }
  const installation = installationChannelEnabled(attributes);
  const installerSearchMarkets = new Set<string>();
  return slots.map(({ query, segment, applications, textSource, market, role }) => {
    const channel = installation && (segment === 'product_channel' || segment === 'application_channel');
    const filters: Record<string, unknown> = {
      ...query.filters,
      buyer_segment: segment,
      ...(textSource || (!roles.length && query.filters.trade_side) ? { trade_side: SEGMENT_TRADE_SIDE[segment] } : {}),
      ...(channel ? { installation_channel: true } : {}),
    };
    if (role) {
      filters.trade_side = role === 'oem' ? 'OEM' : role;
      for (const key of ['business_model', 'establishment_type', 'role']) delete filters[key];
      // A segment disables the provider's native solar installer and EPC category grid.
      if (query.filters.source_hint === 'google_places' && hasSolarProduct(intent.confirmed_products) &&
          (role === 'installer' || role === 'epc' || role === 'developer')) delete filters.buyer_segment;
    } else if (
      filters.trade_side !== undefined ||
      filters.business_model !== undefined ||
      filters.establishment_type !== undefined ||
      filters.role !== undefined
    ) {
      const existingValues = [
        ...roleValues(filters.trade_side),
        ...roleValues(filters.business_model),
        ...roleValues(filters.establishment_type),
        ...roleValues(filters.role),
      ];
      const existing = resolveRoles(existingValues);
      if (existing.unresolved > 0 || !existing.roles.length || !existing.roles.every(item => roles.includes(item))) {
        for (const key of ['trade_side', 'business_model', 'establishment_type', 'role']) delete filters[key];
      }
    }
    const routed = withProductIntent({ ...query, filters }, intent);
    if (!textSource) return routed;
    let phrase = role && role !== 'distributor' && segment !== 'application_channel' ? buyerRoleSearchTerm(routed) : undefined;
    // Public web consumes the first two end-user terms. Keep the specific
    // product alongside the local role query instead of losing the SKU.
    const language = searchLanguageFor(routed);
    const confirmed = role === 'developer' || role === 'factory_direct' ? intent.confirmed_products[0] : undefined;
    const code = confirmed && productCode(confirmed);
    const categories = productCategorySearchTerms(routed);
    const localized = confirmed && searchableTerms(productTerms([confirmed]), language)[0];
    const label = role === 'factory_direct' ? buyerProcurementRelationTerm(language) : DEVELOPER_TERMS[language];
    const detail = localized || (code && categories[0] ? categories[0] + ' ' + code : undefined);
    // A factory-direct slot originally covering its only category already
    // has one complete search. Keep a missing code in that same query.
    const baseline = role === 'factory_direct' && query.filters.source_hint === 'public_web'
      ? buyerRoleSearchTerm({ filters: routed.filters }) : undefined;
    const singleSearch = !!baseline && categories.length > 0 && categories.every((item) => hasProductTerm(baseline, [item]));
    const needsDetail = detail && phrase && (code || role === 'factory_direct') && !hasProductTerm(phrase, [code || detail]);
    // A non-local product name has no grid slot of its own. Keep its SKU in
    // the selected local query instead of adding a third Places category.
    const mergeCode = singleSearch || (query.filters.source_hint === 'google_places' && !localized);
    if (mergeCode && needsDetail && code) {
      phrase = productTerms([phrase + ' ' + code, baseline, phrase])[0];
    }
    const specific = !mergeCode && needsDetail && detail
      ? productTerms([detail + ' ' + label, detail])[0] : undefined;
    const keyworded = { ...routed, keywords: phrase
      ? productTerms([phrase, specific, ...categories.filter(item =>
        !hasProductTerm(phrase, [item, ...categorySearchForms([item], language)])), ...categories]).slice(0, 8)
      : segmentKeywords(routed, segment, applications) };
    // One Places search per market names installers. It takes a search inside the slot, not a slot.
    if (!channel || query.filters.source_hint !== 'google_places' || installerSearchMarkets.has(market)) return keyworded;
    const installerSearch = installerSearchTerm(keyworded);
    if (!installerSearch) return keyworded;
    installerSearchMarkets.add(market);
    return { ...keyworded, filters: { ...keyworded.filters, installation_search: installerSearch } };
  });
}

/** Restored slots, feedback and language filtering can all change the final denominator. */
export function summarizeBuyerSegments(queries: PlanQueryShape[], attributes: unknown): PlanQueryShape[] {
  if (!queries.length) return queries;
  const { roles, segments, unresolved, legacy } = plannedRoles(attributes);
  const scenario = readBuyerScenarioFromPlan(queries);
  const segmented = !scenario && segments.length > 0 && readProductIntent(attributes).confirmed_products.length > 0;
  const counts = segmented ? Object.fromEntries(segments.map(segment =>
    [segment, queries.filter(query => query.filters.buyer_segment === segment).length])) : undefined;
  const markets = new Set<string>();
  return queries.map((query, index) => {
    const filters = { ...query.filters };
    delete filters.buyer_segment_counts;
    const notes: string[] = [];
    if (!index) {
      if (counts) filters.buyer_segment_counts = counts;
      if (unresolved) notes.push(`有 ${unresolved} 个买家角色无法分配检索方向，请核对原画像。`);
      if (legacy?.unrouted.length) {
        notes.push(`已识别的买家角色暂缺专属检索方向：${legacy.unrouted.join(', ')}。`);
      }
      if (!segmented && roles.length) {
        const reason = scenario ? '使用已确认采购场景，未单独分配角色查询位' : '缺少已确认产品，未分配角色查询位';
        notes.push(`${reason}。\n[buyer_roles] ${roles.join(', ')}`);
      }
    }
    const market = JSON.stringify(filters.country ?? '');
    if (segmented && !markets.has(market)) {
      markets.add(market);
      const local = queries.filter(q => JSON.stringify(q.filters.country ?? '') === market &&
        TEXT_SOURCES.has(String(q.filters.source_hint)));
      const missing = roles.filter(role => !local.some(q => q.filters.trade_side === (role === 'oem' ? 'OEM' : role)));
      if (missing.length) notes.push(`本市场可用文本查询位不足，部分角色未单独检索。\n[buyer_roles] ${missing.join(', ')}`);
    }
    return { ...query, filters, rationale: [query.rationale, ...notes].join('\n') };
  });
}

export function planBuyerSegments(queries: PlanQueryShape[], attributes: unknown): PlanQueryShape[] {
  return summarizeBuyerSegments(allocateBuyerSegments(queries, attributes), attributes);
}
