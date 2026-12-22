import { buyerRoleSearchTerm, safePlannedTerm } from '../buyer-segments';
import { anchorProductSearch, hasProductTerm, hasSolarProduct, productCategorySearchTerms, productSearchAnchors, productTerms, readProductIntent, withProductIntent, type ProductIntent } from '../product-intent';
/**
 * Google Maps Places API「目标国重点城市 × 行业类目」多语种网格规划器（纯函数，无 I/O）。
 *
 * 重点覆盖光伏安装商（PV installer）、光伏 EPC 工程商、电气/光伏分销批发商三类核心通道，
 * 同时兼容非光伏通用行业 ICP（回退到目标国重点城市 × 本地化关键词/行业词）。
 */
import {
  MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_PER_QUERY,
  MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_WITH_TRANSFER,
  MAX_GOOGLE_PLACES_SEARCHES_PER_QUERY,
} from '../execution-envelope';
import type { CompanyDiscoveryQuery } from '../provider-contract';
import {
  searchLanguageFor,
  searchableTerms,
  targetCountryCodes,
  tradeRoleFor,
  tradeRoleTerms,
  type SearchLanguage,
} from '../search-localization';

export type SolarChannelCategory = 'pv_installer' | 'solar_epc' | 'electrical_distributor';

export interface GooglePlacesGridQuery {
  readonly textQuery: string;
  readonly city?: string;
  readonly category: string;
  readonly regionCode?: string;
  readonly languageCode: string;
}

/** 目标国重点工业/新能源与电气分销枢纽城市（按本地惯用拼写）。 */
export const GOOGLE_PLACES_KEY_CITIES: Readonly<Record<string, readonly string[]>> = Object.freeze({
  DE: Object.freeze(['München', 'Frankfurt', 'Stuttgart', 'Hamburg', 'Köln', 'Düsseldorf']),
  IT: Object.freeze(['Milano', 'Bologna', 'Torino', 'Verona', 'Roma', 'Brescia']),
  ES: Object.freeze(['Madrid', 'Barcelona', 'Valencia', 'Sevilla', 'Bilbao', 'Zaragoza']),
  FR: Object.freeze(['Lyon', 'Paris', 'Toulouse', 'Marseille', 'Nantes', 'Bordeaux']),
  NL: Object.freeze(['Rotterdam', 'Eindhoven', 'Amsterdam', 'Utrecht', 'Tilburg']),
  BE: Object.freeze(['Antwerpen', 'Brussel', 'Gent', 'Leuven', 'Liège']),
  AT: Object.freeze(['Wien', 'Graz', 'Linz', 'Salzburg', 'Innsbruck']),
  CH: Object.freeze(['Zürich', 'Basel', 'Bern', 'Genève', 'Winterthur']),
  PL: Object.freeze(['Warszawa', 'Kraków', 'Wrocław', 'Poznań', 'Gdańsk']),
  GB: Object.freeze(['Birmingham', 'London', 'Manchester', 'Glasgow', 'Bristol', 'Leeds']),
  PT: Object.freeze(['Lisboa', 'Porto', 'Braga', 'Coimbra']),
  CZ: Object.freeze(['Praha', 'Brno', 'Ostrava']),
  GR: Object.freeze(['Athens', 'Thessaloniki', 'Patras']),
  RO: Object.freeze(['București', 'Cluj-Napoca', 'Timișoara']),
  SE: Object.freeze(['Stockholm', 'Göteborg', 'Malmö', 'Uppsala']),
  DK: Object.freeze(['København', 'Aarhus', 'Odense']),
  US: Object.freeze(['Houston', 'Los Angeles', 'Phoenix', 'Dallas', 'Miami', 'Austin']),
  CA: Object.freeze(['Toronto', 'Calgary', 'Vancouver', 'Montréal', 'Edmonton']),
  AU: Object.freeze(['Sydney', 'Melbourne', 'Brisbane', 'Perth', 'Adelaide']),
  BR: Object.freeze(['São Paulo', 'Campinas', 'Curitiba', 'Belo Horizonte', 'Recife']),
  MX: Object.freeze(['Monterrey', 'Ciudad de México', 'Guadalajara', 'Querétaro', 'Puebla']),
  CL: Object.freeze(['Santiago', 'Antofagasta', 'Concepción']),
  AE: Object.freeze(['Dubai', 'Abu Dhabi', 'Sharjah']),
  SA: Object.freeze(['Riyadh', 'Jeddah', 'Dammam']),
  ZA: Object.freeze(['Johannesburg', 'Cape Town', 'Durban']),
  TR: Object.freeze(['İstanbul', 'İzmir', 'Ankara', 'Bursa', 'Kocaeli']),
  JP: Object.freeze(['Tokyo', 'Osaka', 'Nagoya', 'Fukuoka', 'Yokohama']),
  KR: Object.freeze(['Seoul', 'Busan', 'Daegu', 'Incheon', 'Ulsan']),
  IN: Object.freeze(['Mumbai', 'Bengaluru', 'Ahmedabad', 'Pune', 'Hyderabad']),
  MY: Object.freeze(['Kuala Lumpur', 'Penang', 'Johor Bahru']),
  ID: Object.freeze(['Jakarta', 'Surabaya', 'Bandung']),
  VN: Object.freeze(['Ho Chi Minh City', 'Hanoi', 'Da Nang']),
  TH: Object.freeze(['Bangkok', 'Chonburi', 'Chiang Mai']),
  SG: Object.freeze(['Singapore']),
});

const SOLAR_CATEGORY_TERMS: Readonly<
  Record<SearchLanguage, Readonly<Record<SolarChannelCategory, string>>>
> = Object.freeze({
  de: Object.freeze({
    pv_installer: 'Photovoltaik Installateur',
    solar_epc: 'Photovoltaik EPC Projektentwicklung',
    electrical_distributor: 'Elektrogroßhandel Photovoltaik',
  }),
  it: Object.freeze({
    pv_installer: 'installatore fotovoltaico',
    solar_epc: 'EPC fotovoltaico impianti solari',
    electrical_distributor: 'grossista materiale elettrico fotovoltaico',
  }),
  es: Object.freeze({
    pv_installer: 'instalador solar fotovoltaico',
    solar_epc: 'EPC solar fotovoltaica',
    electrical_distributor: 'distribuidor material eléctrico fotovoltaico',
  }),
  fr: Object.freeze({
    pv_installer: 'installateur photovoltaïque',
    solar_epc: 'EPC photovoltaïque solaire',
    electrical_distributor: 'grossiste matériel électrique photovoltaïque',
  }),
  nl: Object.freeze({
    pv_installer: 'zonnepanelen installateur',
    solar_epc: 'solar EPC zonne-energie',
    electrical_distributor: 'elektrotechnische groothandel zonnepanelen',
  }),
  pl: Object.freeze({
    pv_installer: 'instalator fotowoltaiki',
    solar_epc: 'wykonawca EPC fotowoltaika',
    electrical_distributor: 'hurtownia elektryczna fotowoltaika',
  }),
  en: Object.freeze({
    pv_installer: 'solar panel installer',
    solar_epc: 'solar EPC contractor',
    electrical_distributor: 'electrical solar distributor wholesaler',
  }),
  pt: Object.freeze({
    pv_installer: 'instalador energia solar fotovoltaica',
    solar_epc: 'engenharia EPC energia solar',
    electrical_distributor: 'distribuidor material elétrico solar',
  }),
  tr: Object.freeze({
    pv_installer: 'güneş enerjisi kurulum firması',
    solar_epc: 'güneş enerjisi EPC mühendislik',
    electrical_distributor: 'elektrik malzeme toptancısı solar',
  }),
  ja: Object.freeze({
    pv_installer: '太陽光発電 施工会社',
    solar_epc: '太陽光発電 EPC 事業者',
    electrical_distributor: '電設資材 卸売 太陽光',
  }),
  ko: Object.freeze({
    pv_installer: '태양광 설치 시공업체',
    solar_epc: '태양광 EPC 시공사',
    electrical_distributor: '전기 자재 도매 태양광',
  }),
  ar: Object.freeze({
    pv_installer: 'solar energy installer',
    solar_epc: 'solar EPC contractor',
    electrical_distributor: 'electrical solar distributor',
  }),
  zh: Object.freeze({
    pv_installer: '光伏安装商',
    solar_epc: '光伏EPC工程总包',
    electrical_distributor: '电气批发 光伏分销商',
  }),
  ms: Object.freeze({
    pv_installer: 'pemasang panel solar',
    solar_epc: 'kontraktor EPC solar',
    electrical_distributor: 'pengedar elektrik solar',
  }),
  id: Object.freeze({
    pv_installer: 'kontraktor instalasi panel surya',
    solar_epc: 'EPC PLTS solar',
    electrical_distributor: 'distributor listrik panel surya',
  }),
  vi: Object.freeze({
    pv_installer: 'lắp đặt điện mặt trời',
    solar_epc: 'tổng thầu EPC điện mặt trời',
    electrical_distributor: 'phân phối thiết bị điện mặt trời',
  }),
  th: Object.freeze({
    pv_installer: 'รับติดตั้งโซล่าเซลล์',
    solar_epc: 'ผู้รับเหมา EPC โซล่าเซลล์',
    electrical_distributor: 'ตัวแทนจำหน่ายอุปกรณ์ไฟฟ้า โซล่าเซลล์',
  }),
});

/** 永远不是 B2B 企业官网的平台/社媒/地图/黄页/商城域名，Places 候选命中这些域名一律丢弃。 */
const NON_COMPANY_DOMAINS: ReadonlySet<string> = new Set([
  'google.com', 'goo.gl', 'maps.app.goo.gl', 'maps.google.com', 'business.site', 'sites.google.com',
  'facebook.com', 'fb.com', 'm.facebook.com', 'instagram.com', 'linkedin.com', 'x.com', 'twitter.com',
  'youtube.com', 'youtu.be', 'tiktok.com', 'pinterest.com', 'reddit.com', 'xing.com', 'whatsapp.com',
  'wa.me', 't.me', 'linktr.ee', 'bio.link',
  'wikipedia.org', 'wikidata.org', 'yelp.com', 'trustpilot.com', 'tripadvisor.com',
  'yellowpages.com', 'paginegialle.it', 'gelbeseiten.de', 'dasoertliche.de', '11880.com',
  'wlw.de', 'wlw.com', 'kompass.com', 'europages.com', 'europages.de', 'europages.it',
  'europages.fr', 'europages.es', 'europages.co.uk', 'thomasnet.com', 'crunchbase.com',
  'amazon.com', 'amazon.de', 'amazon.it', 'amazon.fr', 'amazon.es', 'amazon.co.uk',
  'ebay.com', 'ebay.de', 'ebay.it', 'alibaba.com', '1688.com', 'aliexpress.com',
  'made-in-china.com', 'globalsources.com', 'indiamart.com', 'mercadolibre.com',
  'glassdoor.com', 'indeed.com', 'stepstone.de', 'kununu.com',
]);

const INSTALLER_SIGNAL_RE =
  /installat|install|montag|solarteur|施工|安装|설치|lắp\s+đặt|ติดตั้ง|kurulum/iu;
const EPC_SIGNAL_RE = /\bepc\b|工程总包|总包|turnkey|projektentwickl|contratista|wykonawc/iu;
const DISTRIBUTOR_SIGNAL_RE =
  /distribut|wholesal|grosshand|großhand|groothand|grossist|hurtown|mayorist|分销|经销|批发|代理|도매|卸売/iu;

export function isGooglePlacesNonCompanyDomain(domain: string): boolean {
  const normalized = domain.trim().toLowerCase().replace(/^www\./u, '');
  if (!normalized) return true;
  if (NON_COMPANY_DOMAINS.has(normalized)) return true;
  for (const blocked of NON_COMPANY_DOMAINS) {
    if (normalized.endsWith(`.${blocked}`)) return true;
  }
  return false;
}

function stringList(value: unknown): string[] {
  if (Array.isArray(value)) {
    return value.flatMap((item) => (typeof item === 'string' && item.trim() ? [item.trim()] : []));
  }
  return typeof value === 'string' && value.trim() ? [value.trim()] : [];
}

/** 根据目标国代码与显式 filters.cities / city / area_name 选出重点城市列表。 */
export function selectGooglePlacesKeyCities(
  countryIso2: string | undefined,
  filters: Record<string, unknown> = {},
  maxCities = 3,
): string[] {
  const explicit = [
    ...stringList(filters.cities),
    ...stringList(filters.city),
    ...stringList(filters.area_name),
  ].flatMap((entry) =>
    entry
      .split(/[,/;、，；]/u)
      .map((part) => part.trim())
      .filter((part) => part.length > 1),
  );
  const seen = new Set<string>();
  const picked: string[] = [];
  const push = (city: string): void => {
    const key = city.toLowerCase();
    if (seen.has(key) || picked.length >= maxCities) return;
    seen.add(key);
    picked.push(city);
  };
  for (const city of explicit) push(city);
  const iso = countryIso2?.trim().toUpperCase();
  if (iso && Object.hasOwn(GOOGLE_PLACES_KEY_CITIES, iso)) {
    for (const city of GOOGLE_PLACES_KEY_CITIES[iso]!) push(city);
  }
  return picked;
}

/** 光伏渠道词由确认产品触发，行业和搜索词只用于排列角色。 */
export function detectSolarChannelCategories(
  query: Pick<CompanyDiscoveryQuery, 'keywords' | 'filters'>,
): SolarChannelCategory[] {
  const filters = query.filters ?? {};
  const corpus = [
    ...(query.keywords ?? []),
    ...stringList(filters.industry),
    ...stringList(filters.sub_industry),
    ...stringList(filters.product),
    ...stringList(filters.trade_side),
    ...stringList(filters.business_model),
  ].join(' ');
  const confirmed = readProductIntent(filters).confirmed_products;
  // ICPs written before product intent existed: only explicit solar wording counts,
  // never inverter / electrical / storage terms on their own.
  if (!hasSolarProduct(confirmed.length ? confirmed : [corpus])) return [];

  const ordered: SolarChannelCategory[] = [];
  const add = (cat: SolarChannelCategory): void => {
    if (!ordered.includes(cat)) ordered.push(cat);
  };
  if (DISTRIBUTOR_SIGNAL_RE.test(corpus)) add('electrical_distributor');
  if (EPC_SIGNAL_RE.test(corpus)) add('solar_epc');
  if (INSTALLER_SIGNAL_RE.test(corpus)) add('pv_installer');
  add('pv_installer');
  add('solar_epc');
  add('electrical_distributor');
  return ordered;
}

/**
 * 为 coverageFill 生成 google_places 的目标国重点城市与多语种类目关键词。
 * 供 plan-query-sources.ts 在模型未排 google_places 查询时按 ICP 目标市场确定性补齐。
 */
export function resolveGooglePlacesCoverageFill(input: {
  readonly countryIso2: string | undefined;
  readonly industry: string | undefined;
  readonly tradeSide: string | null;
  readonly borrowedKeywords: readonly string[];
  readonly productIntent: ProductIntent;
}): Readonly<{ cities: readonly string[]; keywords: readonly string[] }> {
  const iso = input.countryIso2?.trim().toUpperCase();
  const cities = selectGooglePlacesKeyCities(iso, {}, MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_PER_QUERY);
  const query = withProductIntent({
    keywords: [...input.borrowedKeywords],
    filters: {
      ...(iso ? { country: iso } : {}),
      ...(input.industry ? { industry: input.industry } : {}),
      ...(input.tradeSide ? { trade_side: input.tradeSide } : {}),
    },
  }, input.productIntent, 'google_places');
  return { cities, keywords: localizedBaseCategoryTerms(query, searchLanguageFor(query)) };
}

function broadPlacesCategories(query: Pick<CompanyDiscoveryQuery, 'filters'>): string[] {
  const words = (term: string) => term.normalize('NFKC').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  const modifiers = new Set(readProductIntent(query.filters).confirmed_products.flatMap(term => words(term).slice(0, -1)));
  // The validated category sharing fewer modifiers with the confirmed SKU is usually broader.
  const specificity = (term: string) => words(term).slice(0, -1).filter(word => modifiers.has(word)).length;
  return productCategorySearchTerms(query).sort((a, b) => specificity(a) - specificity(b));
}

function localizedBaseCategoryTerms(
  query: Pick<CompanyDiscoveryQuery, 'keywords' | 'filters'>,
  language: SearchLanguage,
): string[] {
  const filters = query.filters ?? {};
  const solarCategories = filters.buyer_segment ? [] : detectSolarChannelCategories(query);
  if (solarCategories.length > 0) {
    const vocab = SOLAR_CATEGORY_TERMS[language] ?? SOLAR_CATEGORY_TERMS.en;
    const anchors = productSearchAnchors(query);
    const terms = solarCategories.map((category) => anchorProductSearch(vocab[category], anchors));
    const developer = filters.trade_side === 'developer' ? buyerRoleSearchTerm(query) : undefined;
    return developer ? [developer, ...terms] : terms;
  }
  const anchors = productSearchAnchors(query);
  const legacyTerms = [
    ...(query.keywords ?? []),
    ...stringList(filters.industry),
    ...stringList(filters.sub_industry),
    ...stringList(filters.product),
  ].filter((term) => !hasSolarProduct([term]) && !EPC_SIGNAL_RE.test(term));
  const tradeRole = tradeRoleFor(query);
  const buyerRoles = tradeRoleTerms(tradeRole, language);
  const roleTerm = buyerRoles[0];
  const scoped = filters.buyer_segment === 'oem_integrator' || filters.buyer_segment === 'end_user';
  const englishDistribution = language === 'en' && tradeRole === 'distributor' && !scoped;
  const preferredCategories = englishDistribution ? broadPlacesCategories(query) : [];
  const keywords = (query.keywords ?? []).filter((term) => term.split(/\s+/u).length <= 6);
  const usable = !anchors.length
    ? searchableTerms(legacyTerms, language)
    : scoped || (language !== 'en' && filters.buyer_segment !== 'application_channel')
      ? productTerms([...keywords, ...anchors])
      : productTerms([...preferredCategories, ...anchors, ...keywords]);
  // Replaying product intent may drop EPC wording or promote a broad category. Reserve
  // the first existing search for the selected role without expanding the grid.
  const selected = filters.buyer_segment && filters.buyer_segment !== 'application_channel'
    ? buyerRoleSearchTerm(query) : undefined;
  const deduped: string[] = selected ? [selected] : [];
  for (const raw of usable) {
    // The selected phrase already occupies a role slot. Do not append a
    // second trade role to the very same phrase on the next pass.
    if (raw === selected) continue;
    const candidate = englishDistribution
      ? `${raw.replace(/(?:\s+(?:supplier|distributor|wholesaler|dealer|importer|reseller|stockist)s?)+$/iu, '')} supplier distributor`
      : roleTerm && !hasProductTerm(raw, buyerRoles)
        ? `${raw} ${roleTerm}`
        : raw;
    if (!deduped.some((existing) => existing.toLowerCase() === candidate.toLowerCase())) {
      deduped.push(candidate);
    }
    if (deduped.length >= 3) break;
  }
  // Replace a generic slot instead of adding a category. This preserves the
  // original grid size and the transferred search budget in single-city markets.
  if (deduped.length && !filters.trade_side && !filters.buyer_segment && filters.search_product_language === language) {
    const categories = productCategorySearchTerms(query);
    const intent = readProductIntent(filters);
    const reserved = new Set([...anchors, ...intent.confirmed_products, ...deduped].map((x) => x.toLowerCase()));
    const longer = query.keywords?.find((term) => {
      const count = term.split(/\s+/u).length;
      return count > 6 && count <= 10 && !reserved.has(term.toLowerCase()) &&
        safePlannedTerm(term, intent.confirmed_products[0], 100) && hasProductTerm(term, categories);
    });
    if (longer && categories.includes(deduped[0])) deduped[0] = longer;
  }
  return deduped;
}

export interface GooglePlacesPlanBudget {
  readonly skipSupplementaryGooglePlaces: boolean;
  readonly maxDiscoverQueries: number;
}

/**
 * 同一 run 计划内的 Google Places 配额重分配（纯函数，整轮付费次数严格不超过改前）：
 * - 计划已有会路由到独立 `google_places` 源的查询时，`public_web` 跳过补充 Places 调用，
 *   把省下的 `public_web` Places 额度按序转给独立 `google_places` 源（单组上限 6）；
 * - 计划无 `google_places` 源时，`public_web` 保持既有补充调用不变。
 */
export function resolveGooglePlacesPlanBudget(input: {
  readonly frozenQueries: ReadonlyArray<{
    readonly source_class: string;
    readonly filters?: Record<string, unknown>;
    readonly keywords?: string[];
  }>;
  readonly queryOrdinal: number;
  readonly routedProvidersFor: (sourceClass: string, filters?: Record<string, unknown>) => readonly string[];
  readonly supplementaryPlacesCount: (ordinal: number) => number;
  readonly baseDiscoverCap?: number;
}): GooglePlacesPlanBudget {
  const baseCap = Math.min(
    MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_PER_QUERY,
    Math.max(1, Math.trunc(input.baseDiscoverCap ?? MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_PER_QUERY)),
  );
  const gpOrdinals: number[] = [];
  let transferredTotal = 0;
  for (let ordinal = 0; ordinal < input.frozenQueries.length; ordinal += 1) {
    const q = input.frozenQueries[ordinal]!;
    const providers = input.routedProvidersFor(q.source_class, q.filters);
    if (providers.includes('google_places')) gpOrdinals.push(ordinal);
    if (providers.includes('public_web')) {
      transferredTotal += Math.min(MAX_GOOGLE_PLACES_SEARCHES_PER_QUERY, input.supplementaryPlacesCount(ordinal));
    }
  }
  if (gpOrdinals.length === 0) {
    return { skipSupplementaryGooglePlaces: false, maxDiscoverQueries: baseCap };
  }
  const gpIndex = gpOrdinals.indexOf(input.queryOrdinal);
  if (gpIndex < 0) {
    return { skipSupplementaryGooglePlaces: true, maxDiscoverQueries: baseCap };
  }
  const query = input.frozenQueries[input.queryOrdinal]!;
  const discoverQuery = withProductIntent(
    { keywords: query.keywords ?? [], filters: query.filters ?? {} },
    readProductIntent(query.filters),
  );
  const baseQueries = buildGooglePlacesDiscoveryQueries(discoverQuery, baseCap).length;
  const share = Math.floor(transferredTotal / gpOrdinals.length)
    + (gpIndex < transferredTotal % gpOrdinals.length ? 1 : 0);
  return {
    skipSupplementaryGooglePlaces: true,
    maxDiscoverQueries: Math.min(MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_WITH_TRANSFER, baseQueries + share),
  };
}

/**
 * 构建有界的「重点城市 × 行业类目」Places 文本查询网格，单次查询严格不超过 maxQueries 条。
 *
 * 配对策略：
 *  - 通用行业（品类词按由宽到窄排序）：先用最宽的品类词覆盖各重点及次级工业城市，
 *    剩余次数按城市顺序（大城优先）用第二宽的品类词补扫；
 *  - 光伏多角色通道（安装商/EPC/电气分销）：保持首轮对角线配对，确保 3 条预算覆盖三类角色。
 */
export function buildGooglePlacesDiscoveryQueries(
  query: Pick<CompanyDiscoveryQuery, 'keywords' | 'filters'>,
  maxQueries: number = MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_PER_QUERY,
): GooglePlacesGridQuery[] {
  const cap = Math.min(
    MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_WITH_TRANSFER,
    Math.max(0, Math.trunc(maxQueries)),
  );
  if (cap < 1) return [];

  const filters = query.filters ?? {};
  const language = searchLanguageFor(query);
  const countryIso = targetCountryCodes(query)[0]?.toUpperCase();
  const intent = readProductIntent(filters);
  const intentQuery = withProductIntent(query, intent, 'google_places');
  if (intent.confirmed_products.length && !productSearchAnchors(intentQuery).length) return [];
  const solarChannelGrid = !filters.buyer_segment && detectSolarChannelCategories(intentQuery).length > 0;
  const categories = localizedBaseCategoryTerms(intentQuery, language);
  if (categories.length === 0) return [];

  const cities = selectGooglePlacesKeyCities(countryIso, filters, cap);
  const out: GooglePlacesGridQuery[] = [];
  const seenText = new Set<string>();
  // Installation-channel ICPs (planBuyerSegments sets installation_search) name installers only in the
  // sixth search of a full slot, in that search's city. The first five searches are never displaced,
  // and a slot with fewer searches keeps its terms unchanged.
  const installerSearch = !solarChannelGrid && typeof filters.installation_search === 'string' &&
    filters.installation_search.trim().length <= 80 &&
    hasProductTerm(filters.installation_search, productSearchAnchors(intentQuery))
    ? filters.installation_search.trim()
    : '';
  const withInstallerSearch = (): GooglePlacesGridQuery[] => {
    if (!installerSearch || out.length < MAX_GOOGLE_PLACES_DISCOVER_SEARCHES_WITH_TRANSFER) return out;
    const displaced = out.pop()!;
    const before = out.length;
    pushQuery(installerSearch, displaced.city);
    if (out.length === before) out.push(displaced);
    return out;
  };

  const pushQuery = (category: string, city?: string): void => {
    if (out.length >= cap) return;
    const textQuery = (
      city && !category.toLowerCase().includes(city.toLowerCase())
        ? `${category} ${city}`
        : category
    )
      .trim()
      .slice(0, 300);
    const key = textQuery.toLowerCase();
    if (!textQuery || seenText.has(key)) return;
    seenText.add(key);
    out.push({
      textQuery,
      ...(city ? { city } : {}),
      category,
      ...(countryIso ? { regionCode: countryIso } : {}),
      languageCode: language,
    });
  };

  if (cities.length === 0) {
    for (const category of categories) pushQuery(category);
    return withInstallerSearch();
  }

  if (solarChannelGrid) {
    // 光伏三类角色并重：首轮按对角线配对确保覆盖安装商/EPC/电气分销，再补笛卡尔积。
    const diagonalCount = Math.max(cities.length, categories.length);
    for (let i = 0; i < diagonalCount && out.length < cap; i += 1) {
      pushQuery(categories[i % categories.length]!, cities[i % cities.length]!);
    }
    for (const category of categories) {
      for (const city of cities) {
        if (out.length >= cap) break;
        pushQuery(category, city);
      }
    }
    return out;
  }

  // 通用行业：先用最宽品类词覆盖各重点/次级工业城市，剩余次数在大城用次宽品类词补扫。
  for (const category of categories) {
    for (const city of cities) {
      if (out.length >= cap) break;
      pushQuery(category, city);
    }
    if (out.length >= cap) break;
  }
  return withInstallerSearch();
}
