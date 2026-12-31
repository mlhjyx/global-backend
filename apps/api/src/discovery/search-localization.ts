/**
 * Search localization for keyword discovery (G3 spec 2026-09-24 §4.3):
 * search language follows the ICP target country, and query strings follow
 * the ICP trade role instead of a hard-coded "manufacturer company" suffix.
 * Pure functions over the query-plan filters; no I/O.
 */

import { MAX_PUBLIC_WEB_SEARCHES_PER_QUERY } from './execution-envelope';
import { lookupMarketRegion } from './vocab';

export type SearchLanguage =
  | 'de' | 'en' | 'fr' | 'it' | 'es' | 'nl' | 'pl' | 'zh'
  | 'ms' | 'id' | 'vi' | 'th' | 'ja' | 'ko' | 'pt' | 'tr' | 'ar';
export type TradeRole = 'distributor' | 'manufacturer';

/** `name` is the country as a search in its own language would write it. */
type CountryEntry = Readonly<{ iso2: string; language: SearchLanguage; name: string; aliases: readonly string[] }>;

const COUNTRIES: readonly CountryEntry[] = Object.freeze([
  { iso2: 'de', language: 'de', name: 'Deutschland', aliases: ['germany', 'deutschland', 'de', 'deu', '德国'] },
  { iso2: 'at', language: 'de', name: 'Österreich', aliases: ['austria', 'österreich', 'oesterreich', 'at', 'aut', '奥地利'] },
  { iso2: 'ch', language: 'de', name: 'Schweiz', aliases: ['switzerland', 'schweiz', 'suisse', 'ch', 'che', '瑞士'] },
  { iso2: 'fr', language: 'fr', name: 'France', aliases: ['france', 'fr', 'fra', '法国'] },
  { iso2: 'it', language: 'it', name: 'Italia', aliases: ['italy', 'italia', 'it', 'ita', '意大利'] },
  { iso2: 'es', language: 'es', name: 'España', aliases: ['spain', 'españa', 'espana', 'es', 'esp', '西班牙'] },
  { iso2: 'nl', language: 'nl', name: 'Nederland', aliases: ['netherlands', 'nederland', 'holland', 'nl', 'nld', '荷兰'] },
  { iso2: 'be', language: 'nl', name: 'België', aliases: ['belgium', 'belgië', 'belgie', 'belgique', 'be', 'bel', '比利时'] },
  { iso2: 'lu', language: 'fr', name: 'Luxembourg', aliases: ['luxembourg', 'lu', 'lux', '卢森堡'] },
  { iso2: 'pl', language: 'pl', name: 'Polska', aliases: ['poland', 'polska', 'pl', 'pol', '波兰'] },
  { iso2: 'cn', language: 'zh', name: '中国', aliases: ['china', 'mainland china', 'cn', 'chn', '中国', '中国大陆', '中国内地'] },
  { iso2: 'hk', language: 'zh', name: '香港', aliases: ['hong kong', 'hk', 'hkg', '香港', '中国香港'] },
  { iso2: 'tw', language: 'zh', name: '台湾', aliases: ['taiwan', 'tw', 'twn', '台湾', '中国台湾'] },
  { iso2: 'my', language: 'ms', name: 'Malaysia', aliases: ['malaysia', 'my', 'mys', '马来西亚'] },
  { iso2: 'id', language: 'id', name: 'Indonesia', aliases: ['indonesia', 'id', 'idn', '印度尼西亚', '印尼'] },
  { iso2: 'vn', language: 'vi', name: 'Việt Nam', aliases: ['vietnam', 'viet nam', 'việt nam', 'vn', 'vnm', '越南'] },
  { iso2: 'th', language: 'th', name: 'ประเทศไทย', aliases: ['thailand', 'th', 'tha', '泰国'] },
  { iso2: 'jp', language: 'ja', name: '日本', aliases: ['japan', 'jp', 'jpn', '日本'] },
  { iso2: 'kr', language: 'ko', name: '대한민국', aliases: ['south korea', 'korea', 'kr', 'kor', '韩国', '南韩'] },
  { iso2: 'pt', language: 'pt', name: 'Portugal', aliases: ['portugal', 'pt', 'prt', '葡萄牙'] },
  { iso2: 'br', language: 'pt', name: 'Brasil', aliases: ['brazil', 'brasil', 'br', 'bra', '巴西'] },
  { iso2: 'mx', language: 'es', name: 'México', aliases: ['mexico', 'méxico', 'mx', 'mex', '墨西哥'] },
  { iso2: 'cl', language: 'es', name: 'Chile', aliases: ['chile', 'cl', 'chl', '智利'] },
  { iso2: 'co', language: 'es', name: 'Colombia', aliases: ['colombia', 'co', 'col', '哥伦比亚'] },
  { iso2: 'ar', language: 'es', name: 'Argentina', aliases: ['argentina', 'ar', 'arg', '阿根廷'] },
  { iso2: 'pe', language: 'es', name: 'Perú', aliases: ['peru', 'perú', 'pe', 'per', '秘鲁'] },
  { iso2: 'tr', language: 'tr', name: 'Türkiye', aliases: ['turkey', 'türkiye', 'turkiye', 'tr', 'tur', '土耳其'] },
  { iso2: 'ae', language: 'ar', name: 'UAE', aliases: ['uae', 'united arab emirates', 'ae', 'are', '阿联酋', '阿拉伯联合酋长国', 'dubai', '迪拜'] },
  { iso2: 'sa', language: 'ar', name: 'Saudi Arabia', aliases: ['saudi arabia', 'saudi', 'sa', 'sau', '沙特', '沙特阿拉伯'] },
  { iso2: 'qa', language: 'ar', name: 'Qatar', aliases: ['qatar', 'qa', 'qat', '卡塔尔'] },
  { iso2: 'om', language: 'ar', name: 'Oman', aliases: ['oman', 'om', 'omn', '阿曼'] },
  { iso2: 'kw', language: 'ar', name: 'Kuwait', aliases: ['kuwait', 'kw', 'kwt', '科威特'] },
  { iso2: 'bh', language: 'ar', name: 'Bahrain', aliases: ['bahrain', 'bh', 'bhr', '巴林'] },
  { iso2: 'eg', language: 'ar', name: 'Egypt', aliases: ['egypt', 'eg', 'egy', '埃及'] },
  { iso2: 'ma', language: 'fr', name: 'Maroc', aliases: ['morocco', 'maroc', 'ma', 'mar', '摩洛哥'] },
  { iso2: 'il', language: 'en', name: 'Israel', aliases: ['israel', 'il', 'isr', '以色列'] },
  { iso2: 'za', language: 'en', name: 'South Africa', aliases: ['south africa', 'za', 'zaf', '南非'] },
  { iso2: 'ng', language: 'en', name: 'Nigeria', aliases: ['nigeria', 'ng', 'nga', '尼日利亚'] },
  { iso2: 'ke', language: 'en', name: 'Kenya', aliases: ['kenya', 'ke', 'ken', '肯尼亚'] },
  { iso2: 'gb', language: 'en', name: 'United Kingdom', aliases: ['united kingdom', 'uk', 'gb', 'gbr', 'great britain', '英国'] },
  { iso2: 'us', language: 'en', name: 'United States', aliases: ['united states', 'usa', 'us', 'america', '美国'] },
  { iso2: 'ca', language: 'en', name: 'Canada', aliases: ['canada', 'ca', 'can', '加拿大'] },
  { iso2: 'au', language: 'en', name: 'Australia', aliases: ['australia', 'au', 'aus', '澳大利亚', '澳洲'] },
  { iso2: 'nz', language: 'en', name: 'New Zealand', aliases: ['new zealand', 'nz', 'nzl', '新西兰'] },
  { iso2: 'sg', language: 'en', name: 'Singapore', aliases: ['singapore', 'sg', 'sgp', '新加坡'] },
  { iso2: 'ph', language: 'en', name: 'Philippines', aliases: ['philippines', 'ph', 'phl', '菲律宾'] },
  { iso2: 'in', language: 'en', name: 'India', aliases: ['india', 'in', 'ind', '印度'] },
  { iso2: 'pk', language: 'en', name: 'Pakistan', aliases: ['pakistan', 'pk', 'pak', '巴基斯坦'] },
  { iso2: 'bd', language: 'en', name: 'Bangladesh', aliases: ['bangladesh', 'bd', 'bgd', '孟加拉国'] },
  { iso2: 'se', language: 'en', name: 'Sweden', aliases: ['sweden', 'sverige', 'se', 'swe', '瑞典'] },
  { iso2: 'no', language: 'en', name: 'Norway', aliases: ['norway', 'norge', 'no', 'nor', '挪威'] },
  { iso2: 'dk', language: 'en', name: 'Denmark', aliases: ['denmark', 'danmark', 'dk', 'dnk', '丹麦'] },
  { iso2: 'fi', language: 'en', name: 'Finland', aliases: ['finland', 'suomi', 'fi', 'fin', '芬兰'] },
  { iso2: 'ie', language: 'en', name: 'Ireland', aliases: ['ireland', 'ie', 'irl', '爱尔兰'] },
  { iso2: 'cz', language: 'en', name: 'Czechia', aliases: ['czechia', 'czech republic', 'cz', 'cze', '捷克'] },
  { iso2: 'hu', language: 'en', name: 'Hungary', aliases: ['hungary', 'magyarország', 'hu', 'hun', '匈牙利'] },
  { iso2: 'ro', language: 'en', name: 'Romania', aliases: ['romania', 'românia', 'ro', 'rou', '罗马尼亚'] },
  { iso2: 'gr', language: 'en', name: 'Greece', aliases: ['greece', 'hellas', 'gr', 'grc', '希腊'] },
  { iso2: 'bg', language: 'en', name: 'Bulgaria', aliases: ['bulgaria', 'bg', 'bgr', '保加利亚'] },
  { iso2: 'hr', language: 'en', name: 'Croatia', aliases: ['croatia', 'hrvatska', 'hr', 'hrv', '克罗地亚'] },
  { iso2: 'sk', language: 'en', name: 'Slovakia', aliases: ['slovakia', 'slovensko', 'sk', 'svk', '斯洛伐克'] },
  { iso2: 'si', language: 'en', name: 'Slovenia', aliases: ['slovenia', 'slovenija', 'si', 'svn', '斯洛文尼亚'] },
  { iso2: 'ua', language: 'en', name: 'Ukraine', aliases: ['ukraine', 'ua', 'ukr', '乌克兰'] },
  { iso2: 'ru', language: 'en', name: 'Russia', aliases: ['russia', 'ru', 'rus', '俄罗斯'] },
]);

/** Exact country aliases only. Region expansion belongs to query planning. */
export const SEARCH_COUNTRY_ALIASES = Object.freeze(COUNTRIES.flatMap(country => country.aliases));

const ISO2_ALPHA = /^[a-z]{2}$/u;
const DYNAMIC_COUNTRIES = new Map<string, CountryEntry>();
const REGION_DISPLAY_EN = (() => {
  try {
    return new Intl.DisplayNames(['en'], { type: 'region', fallback: 'none' });
  } catch {
    return null;
  }
})();

function dynamicCountryByIso2(iso2: string): CountryEntry | undefined {
  if (!ISO2_ALPHA.test(iso2)) return undefined;
  const cached = DYNAMIC_COUNTRIES.get(iso2);
  if (cached) return cached;
  const upper = iso2.toUpperCase();
  // Exclude ISO-3166 user-assigned/macro codes that DisplayNames might resolve (EU/UN/QO/ZZ/XA-XZ).
  if (upper === 'EU' || upper === 'UN' || upper === 'QO' || upper === 'ZZ' || /^X[A-Z]$/u.test(upper)) {
    return undefined;
  }
  const name = REGION_DISPLAY_EN?.of(upper);
  if (!name || name === upper) return undefined;
  const entry: CountryEntry = Object.freeze({ iso2, language: 'en', name, aliases: [iso2, name.toLowerCase()] });
  DYNAMIC_COUNTRIES.set(iso2, entry);
  return entry;
}

/** Han, kana and Hangul：zh/ja/ko 的检索串由这些文字构成，其余支持的语言一律剔除。 */
const CJK_SCRIPT = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const HAN_SCRIPT = /\p{Script=Han}/u;
const KANA_SCRIPT = /[\p{Script=Hiragana}\p{Script=Katakana}]/u;
const HANGUL_SCRIPT = /\p{Script=Hangul}/u;

/**
 * Pure technical specification / standard / model tokens (e.g. "HJT", "600W", "720W+",
 * "TOPCon", "N-type", "BIPV", "DN50", "IEC 61215") that remain valid technical search
 * anchors in CJK markets without admitting generic Latin prose like "Pumpen".
 */
const TECH_SPEC_TOKEN = /^(?:[A-Z0-9][A-Z0-9.+/-]{0,15}|[A-Z]{1,4}-[a-zA-Z0-9]{2,10}|[A-Z]{2,}[a-z]{1,4}[A-Z0-9]*)$/u;
function isPureTechnicalSpec(term: string): boolean {
  const parts = term.split(/\s+/u).filter(Boolean);
  if (parts.length === 0 || parts.length > 4) return false;
  const hasTechSignal = parts.some((p) => /\d/u.test(p) || /^[A-Z]{2,}/u.test(p) || /^[A-Z]-[a-z]/u.test(p));
  return hasTechSignal && parts.every((p) => TECH_SPEC_TOKEN.test(p));
}

/** 词是否属于目标语言的检索文字（P2 §2.3：zh/ja/ko 保留本地文字与纯技术规格码，其余语言剔除 CJK）。 */
function termFitsLanguage(term: string, language: SearchLanguage): boolean {
  switch (language) {
    case 'zh':
      return HAN_SCRIPT.test(term) || isPureTechnicalSpec(term);
    case 'ja':
      return HAN_SCRIPT.test(term) || KANA_SCRIPT.test(term) || isPureTechnicalSpec(term);
    case 'ko':
      return HANGUL_SCRIPT.test(term) || isPureTechnicalSpec(term);
    default:
      return !CJK_SCRIPT.test(term);
  }
}

/**
 * A trailing "(…)" or "（…）" qualifier, as in 「瑞士（德语区优先）」. The body
 * excludes every bracket, which keeps the match linear on any input.
 */
const MARKET_QUALIFIER = /[（(][^（()）]*[）)]\s*$/u;

/** Region names (lower case) that imply a country when no country filter is given. */
const REGION_COUNTRY: Readonly<Record<string, string>> = Object.freeze({
  'baden-württemberg': 'de', 'baden-wuerttemberg': 'de', bayern: 'de', bavaria: 'de',
  berlin: 'de', brandenburg: 'de', bremen: 'de', hamburg: 'de', hessen: 'de', hesse: 'de',
  'mecklenburg-vorpommern': 'de', niedersachsen: 'de', 'lower saxony': 'de',
  'nordrhein-westfalen': 'de', 'north rhine-westphalia': 'de', nrw: 'de',
  'rheinland-pfalz': 'de', 'rhineland-palatinate': 'de', saarland: 'de', sachsen: 'de',
  saxony: 'de', 'sachsen-anhalt': 'de', 'saxony-anhalt': 'de', 'schleswig-holstein': 'de',
  thüringen: 'de', thueringen: 'de', thuringia: 'de',
  wien: 'at', vienna: 'at', niederösterreich: 'at', oberösterreich: 'at', salzburg: 'at',
  steiermark: 'at', styria: 'at', tirol: 'at', tyrol: 'at', kärnten: 'at', vorarlberg: 'at',
  burgenland: 'at',
  '珠三角': 'cn', '长三角': 'cn', '京津冀': 'cn', '粤港澳': 'cn', '粤港澳大湾区': 'cn', '大湾区': 'cn',
  '环渤海': 'cn', '华东': 'cn', '华南': 'cn', '华北': 'cn', '华中': 'cn', '西南': 'cn', '西北': 'cn', '东北': 'cn',
});

/** Two-letter TLDs that are routinely used as generic brands, not as a country. */
const GENERIC_CCTLDS: ReadonlySet<string> = new Set(['io', 'co', 'ai', 'me', 'tv', 'eu', 'cc', 'biz']);

const DISTRIBUTOR_PATTERN =
  /distribut|wholesal|dealer|import|reseller|\btrad(?:er|ing)\b|gro(?:ß|ss)hand|h(?:ä|ae)ndler|vertrieb|经销|分销|进口|批发|代理|grossiste|distributeur|distributore|grossista|distribuidor|mayorista|groothandel|hurtown|dystrybut|موزع|جملة|وكيل/iu;
const MANUFACTURER_PATTERN =
  /manufactur|\boem\b|hersteller|produzent|fabrik|制造|生产|工厂|厂家|fabricant|produttore|fabricante|fabrikant|producent|مصنع|مصنعة/iu;

const ROLE_TERMS: Readonly<Record<TradeRole, Readonly<Record<SearchLanguage, readonly string[]>>>> = Object.freeze({
  distributor: {
    // 前三项是既有检索词序（buildSearchQueries 取前 MAX_SEARCHES_PER_QUERY 项，行为不变）；
    // 获客 vNext W4 起在 de/fr/it/es 各补一组行业角色词（专业渠道/进口/批发的本地说法），
    // 供结构化源与名录检索扩展使用——纯加词表，不改既有行为。
    de: ['Großhandel', 'Händler', 'Vertrieb', 'Fachhandel', 'Importeur', 'Handelsvertretung'],
    en: ['distributor', 'wholesaler', 'dealer'],
    fr: ['distributeur', 'grossiste', 'revendeur', 'importateur', 'négociant', 'fournisseur'],
    it: ['distributore', 'grossista', 'rivenditore', 'importatore', 'commerciante', 'fornitore'],
    es: ['distribuidor', 'mayorista', 'proveedor', 'importador', 'comerciante', 'suministrador'],
    nl: ['groothandel', 'distributeur', 'dealer'],
    pl: ['hurtownia', 'dystrybutor', 'sprzedaż'],
    zh: ['经销商', '分销商', '批发商', '进口商'],
    ms: ['pemborong', 'peniaga', 'pengedar'],
    id: ['distributor', 'grosir', 'penyalur'],
    vi: ['nhà phân phối', 'đại lý', 'bán buôn'],
    th: ['ผู้จัดจำหน่าย', 'ตัวแทนจำหน่าย', 'ค้าส่ง'],
    ja: ['販売代理店', '卸売業者', 'ディーラー'],
    ko: ['유통업체', '도매업체', '대리점'],
    pt: ['distribuidor', 'atacadista', 'revendedor'],
    tr: ['distribütör', 'toptancı', 'bayi'],
    ar: ['distributor', 'موزع', 'wholesaler'],
  },
  manufacturer: {
    de: ['Hersteller'],
    en: ['manufacturer'],
    fr: ['fabricant'],
    it: ['produttore'],
    es: ['fabricante'],
    nl: ['fabrikant'],
    pl: ['producent'],
    zh: ['制造商', '厂家', '工厂'],
    ms: ['pengeluar', 'pembuat'],
    id: ['produsen', 'pabrikan'],
    vi: ['nhà sản xuất'],
    th: ['ผู้ผลิต'],
    ja: ['製造業者', 'メーカー'],
    ko: ['제조업체', '제조사'],
    pt: ['fabricante'],
    tr: ['üretici'],
    ar: ['manufacturer', 'مصنع'],
  },
});

export const MAX_SEARCHES_PER_QUERY = MAX_PUBLIC_WEB_SEARCHES_PER_QUERY;

function strings(value: unknown): string[] {
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === 'string');
  return typeof value === 'string' ? [value] : [];
}

/** Lower-case alpha-2 codes of a multi-country market such as "DACH" (de, at, ch); undefined for any other term. */
function marketRegionCodes(term: string): string[] | undefined {
  return lookupMarketRegion(term)?.map((code) => code.toLowerCase());
}

/**
 * 「意大利（IT）」「瑞士（德语区优先）」「中国大陆｜配电项目」保留市场主体。
 * ICP 的 targetMarkets 常带括号尾注，覆盖补齐会把它原样抄进 filters.country；
 * 不剥掉尾注，下面的别名/区域匹配全部落空、语言回退 en（2026-11-10 run 97a4fa1b：
 * 「意大利（IT）」→ 语言误判 en → 中文行业词被整体剥离 → public_web 空检索串）。
 */
export function stripMarketQualifier(term: string): string {
  const market = term.split(/[｜]/u, 1)[0]!;
  return market.replace(MARKET_QUALIFIER, '').trim();
}

function targetCountries(filters: Record<string, unknown>): CountryEntry[] {
  const values = [...strings(filters.country), ...strings(filters.iso_country), ...strings(filters.buyer_country)]
    .flatMap((v) => v.split(/[,/;、，；]/u))
    .map((v) => stripMarketQualifier(v.trim()).toLowerCase())
    .filter(Boolean);
  const found: CountryEntry[] = [];
  const add = (entry: CountryEntry | undefined): void => {
    if (entry && !found.includes(entry)) found.push(entry);
  };
  const byCode = (iso2: string | undefined): CountryEntry | undefined =>
    iso2 ? (COUNTRIES.find((c) => c.iso2 === iso2) ?? dynamicCountryByIso2(iso2)) : undefined;
  for (const value of values) {
    const members = marketRegionCodes(value);
    if (members) members.forEach((iso2) => add(byCode(iso2)));
    // 国家字段里也可能写区域名（「珠三角」「Bayern」）或任意合法 ISO-3166 alpha-2 码。
    else {
      add(
        COUNTRIES.find((c) => c.aliases.includes(value)) ??
          byCode(REGION_COUNTRY[value]) ??
          dynamicCountryByIso2(value),
      );
    }
  }
  if (found.length) return found;
  // Region-only plans ("industry + country OR region") imply their country, or each country of a "DACH" region.
  for (const region of strings(filters.region).map((v) => v.trim().toLowerCase())) {
    for (const iso2 of marketRegionCodes(region) ?? [REGION_COUNTRY[region]]) add(byCode(iso2));
  }
  return found;
}

export type SearchMarket = Readonly<{
  countryISO2: string;
  language: SearchLanguage;
  locale: string;
}>;

export function searchMarketContextEnabled(env = process.env): boolean {
  return /^(?:on|true|1)$/iu.test(env.SEARCH_MARKET_CONTEXT?.trim() ?? '');
}

export function resolveSearchMarkets(query: { filters?: Record<string, unknown> }): readonly SearchMarket[] {
  const countries = targetCountries(query.filters ?? {});
  return countries.map((country) => {
    const countryISO2 = country.iso2.toUpperCase();
    // Use the same explicit B2B language as keyword generation. Dynamic ISO countries use English.
    const { language } = country;
    return { countryISO2, language, locale: `${language}-${countryISO2}` };
  });
}

/** Preserve display words for query generation and ISO codes for filter resolution. */
export function filtersForSearchMarket(
  filters: Record<string, unknown> | undefined,
  market: SearchMarket,
  multipleMarkets: boolean,
): Record<string, unknown> {
  const crossBorderRegion = strings(filters?.region).some(region => {
    const countries = marketRegionCodes(region);
    return countries && countries.length > 1;
  });
  return {
    ...filters,
    country: searchMarketCountryName(market) ?? market.countryISO2,
    iso_country: market.countryISO2,
    buyer_country: undefined,
    ...(multipleMarkets || crossBorderRegion ? { region: undefined } : {}),
  };
}

/** Existing business identity, e.g. a buyer's registered country or a seller's website. */
export function searchMarketForCountry(country?: string | null, region?: string | null): SearchMarket | undefined {
  return searchMarketContextEnabled() ? resolveSearchMarkets({ filters: { country, region } })[0] : undefined;
}

/** Interleave markets inside the caller's existing query cap. */
export function planMarketSearches(
  query: { filters?: Record<string, unknown> },
  limit: number,
  build: (market?: SearchMarket, multipleMarkets?: boolean) => readonly string[],
): Array<{ q: string; market?: SearchMarket }> {
  const targets = searchMarketContextEnabled() ? resolveSearchMarkets(query) : [];
  const markets = targets.slice(0, limit);
  if (!markets.length) return build().slice(0, limit).map(q => ({ q }));
  const batches = markets.map(market => build(market, targets.length > 1));
  return Array.from({ length: limit }, (_, index) => batches.flatMap((batch, marketIndex) => {
    const q = batch[index];
    return q ? [{ q, market: markets[marketIndex] }] : [];
  })).flat().slice(0, limit);
}

export function searchMarketCountryName(market: SearchMarket): string | undefined {
  const code = market.countryISO2.toLowerCase();
  return (COUNTRIES.find(country => country.iso2 === code) ?? dynamicCountryByIso2(code))?.name;
}

export function searchLanguageFor(query: { filters?: Record<string, unknown> }): SearchLanguage {
  return targetCountries(query.filters ?? {})[0]?.language ?? 'en';
}

/**
 * 把词分成「目标语言可用」与「被剥离」两组（P2 §2.3）：被剥离的词要留痕——它们说明规划器
 * 给的市场语言与关键词语言不一致。未指定语言时按旧行为只看「是否含 CJK」。
 */
export function partitionSearchTerms(
  terms: readonly string[],
  language?: SearchLanguage,
): { usable: string[]; stripped: string[] } {
  const usable: string[] = [];
  const stripped: string[] = [];
  for (const raw of terms) {
    const term = raw.trim();
    if (!term) continue;
    if (language === undefined ? !CJK_SCRIPT.test(term) : termFitsLanguage(term, language)) {
      usable.push(term);
    } else {
      stripped.push(term);
    }
  }
  return { usable, stripped };
}

/** Trimmed, non-empty terms a search in the given language can use. */
export function searchableTerms(terms: readonly string[], language?: SearchLanguage): string[] {
  return partitionSearchTerms(terms, language).usable;
}

/** The first target country as its own language writes it; undefined when unknown. */
export function searchCountryName(query: { filters?: Record<string, unknown> }): string | undefined {
  return targetCountries(query.filters ?? {})[0]?.name;
}

/** Search languages of ICP target markets such as 「德国」 or "Germany (Bavaria)", in first-seen order. */
export function searchLanguagesForMarkets(markets: unknown): SearchLanguage[] {
  const country = strings(markets).map((market) => stripMarketQualifier(market));
  return [...new Set(targetCountries({ country }).map((entry) => entry.language))];
}

/** Target countries as lower-case ISO-3166 alpha-2 codes; empty when unknown. */
export function targetCountryCodes(query: { filters?: Record<string, unknown> }): readonly string[] {
  return targetCountries(query.filters ?? {}).map((c) => c.iso2);
}

/** Target-country ccTLDs; empty when the target country is unknown. */
export function targetCountryTlds(query: { filters?: Record<string, unknown> }): ReadonlySet<string> {
  return new Set(targetCountries(query.filters ?? {}).map((c) => c.iso2 === 'gb' ? 'uk' : c.iso2));
}

/** True when the domain carries another country's ccTLD than the target countries. */
export function isForeignCountryDomain(domain: string, targets: ReadonlySet<string>): boolean {
  if (targets.size === 0) return false;
  const tld = domain.toLowerCase().split('.').pop() ?? '';
  return tld.length === 2 && !GENERIC_CCTLDS.has(tld) && !targets.has(tld);
}

export function tradeRoleFor(query: { filters?: Record<string, unknown> }): TradeRole | null {
  const filters = query.filters ?? {};
  const text = [
    ...strings(filters.trade_side),
    ...strings(filters.business_model),
    ...strings(filters.establishment_type),
  ].join(' ');
  const distributorAt = text.search(DISTRIBUTOR_PATTERN);
  const manufacturerAt = text.search(MANUFACTURER_PATTERN);
  if (distributorAt < 0 && manufacturerAt < 0) return null;
  if (manufacturerAt < 0) return 'distributor';
  if (distributorAt < 0) return 'manufacturer';
  // Both vocabularies present ("manufacturer that imports …"): the role named first wins.
  return distributorAt < manufacturerAt ? 'distributor' : 'manufacturer';
}

/** Closed multilingual role vocabulary for classifying an untrusted search excerpt. */
export function businessSearchRoleTerms(role: TradeRole): readonly string[] {
  return [...new Set(Object.values(ROLE_TERMS[role]).flat())];
}

export function tradeRoleTerms(role: TradeRole | null, language: SearchLanguage): readonly string[] {
  return role ? ROLE_TERMS[role][language] : [];
}
