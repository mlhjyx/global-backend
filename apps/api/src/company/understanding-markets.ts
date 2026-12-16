import { isIndustryQuestionTitleOnly } from './website-subject-grounding';

export interface MarketEvidence {
  evidence: string;
  sourceUrl: string | null;
}

interface WebsiteText {
  text: string;
  sourceUrl: string | null;
}

const SALES_PATTERNS = [
  /\bexport(?:s|ed|ing)?\b|出口|外销|远销|销往|销至|销售[到至]/iu,
  /\b(?:overseas|international|global|regional)\s+(?:sales|markets?|distribution|distributors?|(?:sales\s+)?(?:offices?|branches)|service|customers?|clients?)\b|海外(?:销售|服务|市场|业务|分公司|办事处|经销|分销|客户)|国际(?:市场|销售|客户)/iu,
  /\b(?:sell(?:s|ing)?|sold|distribut(?:e[sd]?|ing)|deliver(?:s|ed|ing)?|suppl(?:y|ies|ied|ying))\s+(?:products?\s+)?(?:to|in|across)\b/iu,
  /\b(?:serv(?:e[sd]?|ing)|customers?|clients?|distributors?|dealers?|sales|distribution|market presence)\s+(?:(?:customers?|clients?)\s+)?(?:in|to|from|across|throughout|network)\b|销售网络|分销网络|经销商遍布|客户遍布/iu,
  /\b(?:(?:customers?|clients?|subsidiaries)\s+(?:worldwide|globally)|(?:local service|support)\s+in\s+\d+\+?\s+overseas\s+countries)\b/iu,
];
const FIELD_SALES_AREAS =
  /\b(?:sales\s+(?:and|&)\s+service\s+(?:areas?|regions?|territor(?:y|ies))|(?:export|sales|distribution)\s+(?:markets?|destinations?|territories)|countries\s+(?:we|we currently)\s+(?:serve|export to))\s*[:：]\s*|(?:销售及服务区域|销售和服务区域|出口目的地|出口国家)\s*[:：]\s*/iu;
const OFFICE_LABEL =
  /^[#>*\s-]*(?:([\p{L}][\p{L}\s.'’-]{1,55}?)\s+(?:sales\s+)?(?:office|branch)|(?:office|branch)\s+in\s+([\p{L}\s.'’-]{2,55})|([\p{Script=Han}]{2,16})(?:办事处|分公司))(?=\s*(?:[|:：]|$))/iu;
const ADDRESS_LINE =
  /\b(?:address|postal code|zip code|p\.?\s*o\.? box|contact person|attn)\b|\b(?:no\.?\s*\d|\d[\w-]*\s+[\p{L}\s.'-]{0,50}\b(?:road|street|avenue|boulevard|lane|drive|suite|unit|building))\b|\b(?:industrial (?:park|estate)|new mexico|new jersey)\b|(?:地址|邮编|联系人|工业园|产业园|开发区|\d+[号栋幢层室])/iu;
const OFFICE_LOCATION =
  /\b(?:we (?:have|operate)|our)\s+(?:local\s+)?(?:offices?|branches|subsidiaries|dealers|distributors)(?:\s+(?:located|based))?\s+in\b|\b(?:overseas|international|regional|global)\s+(?:offices?|branches|subsidiaries)\s*[:：]|(?:办事处|分公司|经销商)(?:设在|位于|遍布)/iu;
const MARKET_PAGE =
  /(?:^|[/_-])(?:contact|kontakt|distributors?|dealers?|(?:global|overseas|international|regional)[-_](?:branches|offices|network|presence|sales|customer[-_]centers?))(?=$|[/._-])/iu;
const OFFICE_NETWORK_LIST =
  /^[^\n@]{0,400}\b(?:local|overseas|global|regional)\s+(?:agents|offices|branches|dealers|distributors)\b[^\n@]{0,250}\n(?:[ \t]*\n)*((?:[ \t]*(?:[-+*]|\d{1,2}\.)[ \t]+[^\n@]{1,75}(?:\n|$)){1,8})/gimu;
const HOME_OFFICE_HEADING =
  /(?:global[ \t]+)?headquarters?(?:[ \t]+office)?|(?:head|main|corporate|registered|domestic|factory)[ \t]+office|(?:公司|全球)?总部(?:办事处)?|总公司|注册办事处|国内办事处/iu;
const HOME_OFFICE_LABEL = new RegExp(`^[#>*_ \\t-]*(?:${HOME_OFFICE_HEADING.source})[*_ \\t]*[:：]`, 'iu');
const HOME_OFFICE_ADDRESS = new RegExp(
  `^[#>*_ \\t-]*(?:${HOME_OFFICE_HEADING.source})[*_ \\t]*(?:[:：][*_ \\t]*|\\n)(?:[ \\t]*\\n)*([^\\n@]{1,300})`, 'gimu',
);
const SOURCING =
  /\b(?:import(?:ed|s|ing)?|sourc(?:ed|ing)|procur(?:ed|ing))\b|\b(?:components?|parts?|bearings?|motors?|air[- ]?ends?|technology|materials?)\s+from\b|进口|采用|原装|选用|采购自|引进|源自/iu;
const OUTBOUND =
  /\b(?:export(?:s|ed|ing)?|sell(?:s|ing)?|sold|deliver(?:s|ed|ing)?|distribut(?:e[sd]?|ing))\b|(?:产品)?(?:远销|外销|出口|销往|销至|销售[到至])/iu;
const NEGATED_SALES =
  /\b(?:do not|does not|no longer|plans? to|intends? to|will begin to) (?:export|sell|distribute|supply)\b|尚未出口|暂不出口|计划出口/iu;
const DOMESTIC_TRADE = /\bdomestic\s+(?:market|customers?|sales|distribution|branches|operations)\b|国内(?:市场|客户|销售|分销|分公司)/iu;
const EVENTS = /\b(?:exhibitions?|trade\s+(?:shows?|fairs?)|tradefair|expo|messe|booth|conferences?)\b|展会|参展|展位|博览会|展览会/iu;
const EVENT_ANNOUNCEMENT =
  /\b(?:exhibit(?:s|ed|ing)?\s+(?:our|at|in)|salon\s+professionnel|foire\s+(?:de|internationale)|fiera|fiere|conferenza|mostra\s+industriale|ferias?|congreso|expondr[aá]n?|exhibir[aá]|exhibiremos|aussteller|fachmesse)\b|\bparticipaci[oó]n\s+en\b.{1,75}\b20\d{2}\b|\bdal\s+\d{1,2}\s+al\s+\d{1,2}\b.{0,90}\bpresenta\b|\bpresenta\b.{0,90}\bdal\s+\d{1,2}\s+al\s+\d{1,2}\b/iu;
const LOCATION_CONTROL =
  /^(?:find|locate|search(?: for)?|select|choose)\s+(?:(?:a|an|our|your|the|nearest|local|regional|sales|service)\s+)*(?:offices?|dealers?|distributors?|branches|partners?|representatives?)[.!?]?$/iu;
const LOCALIZED_SALES =
  /\b(?:mercato|mercati|mercado|mercados|marché|marchés|absatzmarkt)\s+\p{L}{2,}|\b(?:exportamos|vendemos|distribuimos|exportons|livrons|exportieren|liefern|esportiamo|vendiamo|distribuiamo)\b|(?:销售至|销往|出口到|出口至)/iu;

const FILE_EXPORT = /^(?:export(?: (?:as|to))? (?:pdf|csv|xlsx?|excel|xml|json)|(?:pdf|csv|xlsx?|excel|xml|json) export)$/iu;
const SALES_TITLE = /^(?:[\p{L}-]+ ){0,3}sales(?: regional)? (?:managers?|directors?|administrators?|representatives?|coordinators?|executives?)$/iu;

/** Only discard standalone controls and contact labels. Keep complete sales statements. */
export function isWebsiteFactLabel(type: string, quote: string): boolean {
  const text = quote.normalize('NFKC').replace(/\s+/gu, ' ').trim().replace(/[:.]$/u, '');
  if (type === 'company_fact') return /^(?:headquarters?|head office|总部|公司总部)$/iu.test(text);
  return type === 'market' && (FILE_EXPORT.test(text) || SALES_TITLE.test(text) || /^export sales$/iu.test(text));
}

/** A trade show location or office finder alone does not establish a sales market. */
export function isMarketEvidenceOnlyEventOrControl(quote: string): boolean {
  const text = quote.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (LOCATION_CONTROL.test(text)) return true;
  if (!EVENTS.test(text) && !EVENT_ANNOUNCEMENT.test(text)) return false;
  return !SALES_PATTERNS.some(pattern => pattern.test(text)) && !LOCALIZED_SALES.test(text);
}

// Current headquarters/domicile only: founding/origin place alone must not infer current home country.
const DOMESTIC_COUNTRY =
  /\b(?:headquarters?(?:\s+(?:is|are))?|headquartered|head office|registered office|registered|based)\s+(?:is\s+)?(?:in|at)\s+([^.!?;]{1,100})|(?:总部|注册地|总公司|母公司|总部位于)(?:位于|设在|坐落于|在|[:：])?\s*([^。；！？;]{1,60})/giu;

const NON_MARKET_ORIGIN_OR_HOME =
  /\b(?:headquarters?(?:\s+(?:is|are))?|headquartered|head office|registered office|registered|based|founded|established|originated|born)\s+(?:is\s+)?(?:in|at)\s+([^.!?;]{1,100})|(?:总部|注册地|总公司|母公司|总部位于|创立|始创|创办|发源|起源|成立|诞生)(?:位于|设在|坐落于|于|在|[:：])?\s*([^。；！？;]{1,60})/giu;

function stripNonMarketClause(match: string): string {
  const afterConjunction = match.split(/\s+\b(?:and|but|with|which)\b|并|同时|以及/u).slice(1).join(' ');
  if (afterConjunction) return afterConjunction;
  const salesClause = /[,，]\s*(?:(?:(?:we|our|the\s+company|company)\b|我司|本公司|公司|产品)?[^,，]{0,24}(?:\b(?:export|sell|sold|deliver|distribut|suppl|serv)\w*\b|出口|远销|外销|销往|销至|销售))/iu.exec(match);
  return salesClause ? match.slice(salesClause.index + 1) : '';
}

const COUNTRY_ABBREVIATIONS = [
  { code: 'GB', pattern: /(?<![\p{Script=Latin}\p{N}])(?:UK|U\.K\.)(?![\p{Script=Latin}\p{N}])/u },
  { code: 'US', pattern: /(?<![\p{Script=Latin}\p{N}])(?:USA|US|U\.S\.(?:A\.)?)(?![\p{Script=Latin}\p{N}])/u },
  { code: 'AE', pattern: /(?<![\p{Script=Latin}\p{N}])(?:UAE|U\.A\.E\.)(?![\p{Script=Latin}\p{N}])/u },
];

const REGIONS = [
  { region: 'Southeast Asia', pattern: /\bsouth[- ]?east\s+asia\b|东南亚/iu },
  { region: 'East Asia', pattern: /(?<!south[- ])\beast\s+asia\b|(?<!东南)东亚/iu },
  { region: 'Central Asia', pattern: /\bcentral\s+asia(?:n)?\b|中亚/iu },
  { region: 'South Asia', pattern: /\bsouth\s+asia\b|南亚/iu },
  { region: 'Asia-Pacific', pattern: /\b(?:asia[- ]pacific|apac)\b|亚太/iu },
  { region: 'Asia', pattern: /\basia\b|亚洲/iu },
  { region: 'Northern Europe', pattern: /\bnorth(?:ern)?\s+europe\b|北欧/iu },
  { region: 'Southern Europe', pattern: /\bsouth(?:ern)?\s+europe\b|南欧/iu },
  { region: 'Western Europe', pattern: /\bwest(?:ern)?\s+europe\b|西欧/iu },
  { region: 'Eastern Europe', pattern: /\beast(?:ern)?\s+europe\b|东欧/iu },
  { region: 'Europe', pattern: /\beurope\b|欧洲/iu },
  { region: 'North America', pattern: /\bnorth(?:ern)?\s+america\b|北美/iu },
  { region: 'Latin America', pattern: /\b(?:latin|south(?:ern)?)\s+america\b|拉丁美洲|拉美|南美/iu },
  { region: 'Americas', pattern: /\bamericas\b|美洲/iu },
  { region: 'Middle East', pattern: /\bmiddle\s+east\b|中东/iu },
  { region: 'Africa', pattern: /\bafrica\b|非洲/iu },
  { region: 'Oceania', pattern: /\boceania\b|大洋洲/iu },
  { region: 'Worldwide', pattern: /\b(?:global(?:ly)?|worldwide|around the world|across the world|\d+\s*\+?\s+countries)\b|全球|世界各地|[0-9]+\s*(?:多个|余个?|个)?\s*国家/iu },
] as const;

function sentences(text: string): string[] {
  return text
    .split(/(?<!\b[A-Z]\.)(?<=[.!?])\s+(?=[A-Z\p{Script=Han}])|[。！？；;\n]+/u)
    .map((sentence) => sentence.trim())
    .filter(Boolean);
}

function normalize(value: string): string {
  return value.normalize('NFKC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

function countryAliasPattern(value: string): RegExp | null {
  const alias = normalize(value);
  if (/\p{Script=Han}/u.test(alias) ? alias.length < 2 : alias.length < 4) return null;
  // ISO alpha-2/alpha-3 codes are ambiguous in prose. The uppercase allowlist above covers abbreviations.
  const escaped = alias.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
  return /\p{Script=Han}/u.test(alias)
    ? new RegExp(escaped, 'u')
    : new RegExp(`(?<![\\p{Script=Latin}\\p{N}])${escaped}(?![\\p{Script=Latin}\\p{N}])`, 'u');
}

export function compileMarketCountryAliases(aliases: readonly { term: string; code: string }[]) {
  return aliases.flatMap(({ term, code }) => {
    const pattern = countryAliasPattern(term);
    return pattern ? [{ code, pattern }] : [];
  });
}

function countryCodes(text: string, aliases: ReturnType<typeof compileMarketCountryAliases>): string[] {
  const normalized = normalize(text);
  const uppercase = text.normalize('NFKC');
  const mentions = [...aliases, ...COUNTRY_ABBREVIATIONS].flatMap(({ code, pattern }, index) => {
    if (!/^[A-Z]{2}$/u.test(code)) return [];
    const match = pattern.exec(index < aliases.length ? normalized : uppercase);
    return match ? [{ code, index: match.index, length: match[0].length }] : [];
  });
  mentions.sort((a, b) => a.index - b.index || b.length - a.length || a.code.localeCompare(b.code));
  let end = 0;
  const codes = new Set<string>();
  for (const mention of mentions) {
    if (mention.index >= end) codes.add(mention.code);
    end = Math.max(end, mention.index + mention.length);
  }
  return [...codes];
}

function explicitHomeCountries(
  texts: readonly WebsiteText[],
  aliases: ReturnType<typeof compileMarketCountryAliases>,
): Set<string> {
  const home = new Set<string>();
  for (const { text } of texts) {
    for (const match of text.matchAll(HOME_OFFICE_ADDRESS)) {
      // Prefer the country field over place names earlier in a street address.
      const addressParts = match[1].split(/[,，|]/u);
      const firstPart = addressParts[0].trim();
      const location = /^(?:中国|中华人民共和国)/u.test(firstPart) ? firstPart.match(/^(?:中国|中华人民共和国)/u)![0]
        : addressParts.at(-1)!;
      for (const code of countryCodes(location, aliases)) home.add(code);
    }
    for (const sentence of sentences(text)) {
      if (/\b(?:a|the) Chinese (?:manufacturer|company|supplier|producer|brand)\b|(?:是|为)中国(?:的)?(?:企业|制造商|生产商)/iu.test(sentence)) home.add('CN');
      // Also recognize location evidence such as "In China, the domestic customer center …".
      for (const match of sentence.matchAll(/(?:^in\s+([^,]{1,80}),\s*(?:the\s+)?domestic\b|(?:是|为)(?:一家)?位于([^\s，。的]{1,48})的)/giu)) {
        for (const code of countryCodes(match[1] ?? match[2], aliases)) home.add(code);
      }
      for (const match of sentence.matchAll(DOMESTIC_COUNTRY)) {
        if (/\b(?:overseas|regional|foreign)\s*$/iu.test(sentence.slice(0, match.index))) continue;
        const location = (match[1] ?? match[2]).split(/\s+\b(?:and|but|with|which)\b|并|同时|以及|销售|出口|服务|主要/u)[0];
        for (const code of countryCodes(location, aliases)) home.add(code);
      }
      for (const match of sentence.matchAll(/\bexport(?:s|ed|ing)?\s+from\s+([^;]+?)\s+to\b/giu)) {
        for (const code of countryCodes(match[1], aliases)) home.add(code);
      }
    }
  }
  return home;
}

function marketPagePath(sourceUrl: string | null): string {
  if (!sourceUrl) return '';
  try { return new URL(sourceUrl).pathname; } catch { return ''; }
}

function salesContext(sentence: string): string | null {
  if (!SOURCING.test(sentence)) return sentence;
  const outbound = OUTBOUND.exec(sentence);
  if (!outbound) return null;
  const geography = sentence.slice(outbound.index);
  const supplier = SOURCING.exec(geography);
  if (!supplier) return geography;
  const beforeSupplier = geography.slice(0, supplier.index);
  const boundaries = [...beforeSupplier.matchAll(/[,，]|\b(?:and|while|whereas|but)\b|同时|并且|而/giu)];
  return beforeSupplier.slice(0, boundaries.at(-1)?.index ?? supplier.index);
}

function marketGeography(sentence: string, sourceUrl: string | null): { text: string; office?: true } | null {
  if (HOME_OFFICE_LABEL.test(sentence) || isWebsiteFactLabel('market', sentence) || isIndustryQuestionTitleOnly(sentence)) return null;
  const label = FIELD_SALES_AREAS.exec(sentence);
  const sale = salesContext(label ? sentence.slice(label.index) : sentence);
  if (!sale || DOMESTIC_TRADE.test(sale) || EVENTS.test(sale) || isMarketEvidenceOnlyEventOrControl(sale) || NEGATED_SALES.test(sentence)) return null;
  if (label && sale.startsWith(label[0])) return { text: sale.slice(label[0].length) };
  const selling = SALES_PATTERNS.some((pattern) => pattern.test(sale)) || OFFICE_LOCATION.test(sale);
  if (selling && !ADDRESS_LINE.test(sale)) {
    return {
      text: sale.replace(/\bexport(?:s|ed|ing)?\s+from\s+[^;]+?\s+to\b/giu, 'export to')
        .replace(NON_MARKET_ORIGIN_OR_HOME, stripNonMarketClause),
    };
  }
  if (!MARKET_PAGE.test(marketPagePath(sourceUrl)) || ADDRESS_LINE.test(sentence) ||
      /,\s*[A-Z]{2}(?:\s+\d{5}(?:-\d{4})?)?\s*(?:[.,|]|$)/u.test(sentence)) return null;
  const office = OFFICE_LABEL.exec(sentence);
  // Only the office name can name a market. The rest of the row is an address or contact detail.
  const officeLocation = office && (office[1] ?? office[2] ?? office[3]);
  return officeLocation ? { text: officeLocation, office: true } : null;
}

/** Preserve short, verbatim seller-site evidence before the model can omit a country list. */
export function websiteMarketEvidenceSnippets(text: string, sourceUrl: string): { markets: string[]; home: string[] } {
  const markets = new Set<string>();
  const home = new Set<string>();
  if (MARKET_PAGE.test(marketPagePath(sourceUrl))) {
    for (const match of text.matchAll(OFFICE_NETWORK_LIST)) {
      if (match[0].length <= 400 && markets.size < 4) markets.add(match[0].trim());
    }
  }
  for (const match of text.matchAll(HOME_OFFICE_ADDRESS)) {
    if (home.size < 4) home.add(match[0].trim());
  }
  for (const sentence of sentences(text)) {
    // Keep the evidence useful as a fact quote and leave public contact details to contact extraction.
    const quote = sentence.split(/\s*\|\s*(?=[^|]*@)|\s+(?:E-?mail|Phone|Tel|Whatsapp)\s*[:：]/iu)[0].trim();
    if (quote.length > 400 || /\S+@\S+/u.test(quote)) continue;
    const hasHome = HOME_OFFICE_LABEL.test(quote) || /\b(?:headquarters?|headquartered|head office|a Chinese (?:manufacturer|company|brand))\b|总部|中国(?:企业|制造商)/iu.test(quote);
    if (hasHome && home.size < 4 && !isWebsiteFactLabel('company_fact', quote)) home.add(quote);
    if (markets.size < 12 && marketGeography(quote, sourceUrl)) markets.add(quote);
  }
  return { markets: [...markets], home: [...home] };
}

export function extractWebsiteMarkets(
  texts: readonly WebsiteText[],
  aliases: ReturnType<typeof compileMarketCountryAliases>,
  sellerSummary?: string | null,
): { countries: Map<string, MarketEvidence>; regions: Map<string, MarketEvidence> } {
  const home = explicitHomeCountries(
    sellerSummary ? [...texts, { text: sellerSummary, sourceUrl: null }] : texts, aliases,
  );
  const countries = new Map<string, MarketEvidence>();
  const regions = new Map<string, MarketEvidence>();
  for (const { text, sourceUrl } of texts) {
    if (MARKET_PAGE.test(marketPagePath(sourceUrl))) {
      for (const match of text.matchAll(OFFICE_NETWORK_LIST)) {
        if (match[0].length > 400 || DOMESTIC_TRADE.test(match[0]) ||
            EVENTS.test(match[0]) || NEGATED_SALES.test(match[0])) continue;
        for (const location of match[1].split('\n')) {
          if (ADDRESS_LINE.test(location)) continue;
          const codes = countryCodes(location, aliases);
          // A location tagged with the seller's home country is a domestic office.
          if (codes.some((code) => home.has(code))) continue;
          for (const code of codes) {
            if (!countries.has(code)) countries.set(code, { evidence: match[0].trim(), sourceUrl });
          }
        }
      }
    }
    for (const sentence of sentences(text)) {
      const geography = marketGeography(sentence, sourceUrl);
      if (!geography) continue;
      const evidence = { evidence: sentence.slice(0, 400), sourceUrl };
      if (geography.office && countryCodes(sentence, aliases).some((code) => home.has(code))) continue;
      const geographicText = geography.text.replace(/\]\([^)]*\)|\bhttps?:\/\/\S+/giu, ' ');
      for (const code of countryCodes(geographicText, aliases)) {
        if (!home.has(code) && !countries.has(code)) countries.set(code, evidence);
      }
      let remaining = geographicText;
      for (const { region, pattern } of REGIONS) {
        if (!pattern.test(remaining)) continue;
        if (!regions.has(region)) regions.set(region, evidence);
        remaining = remaining.replace(pattern, ' ');
      }
    }
  }
  return { countries, regions };
}
