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
  /^(?:[#>*\s-]*)(?:[\p{L}][\p{L}\s.'’-]{1,55}\s+(?:sales\s+)?(?:office|branch)|(?:office|branch)\s+in\s+[\p{L}\s.'’-]{2,55}|[\p{Script=Han}]{2,16}(?:办事处|分公司))(?:\s*[|:：]|$)/iu;
const OFFICE_LOCATION =
  /\b(?:we (?:have|operate)|our)\s+(?:local\s+)?(?:offices?|branches|subsidiaries|dealers|distributors)(?:\s+(?:located|based))?\s+in\b|\b(?:overseas|international|regional|global)\s+(?:offices?|branches|subsidiaries)\s*[:：]|(?:办事处|分公司|经销商)(?:设在|位于|遍布)/iu;
const MARKET_PAGE =
  /(?:^|[/_-])(?:contact|kontakt|distributors?|dealers?|(?:global|overseas|international|regional)[-_](?:branches|offices|network|presence|sales|customer[-_]centers?))(?=$|[/._-])/iu;
const OFFICE_NETWORK_LIST =
  /^[^\n@]{0,400}\b(?:local|overseas|global|regional)\s+(?:agents|offices|branches|dealers|distributors)\b[^\n@]{0,250}\n(?:[ \t]*\n)*((?:[ \t]*(?:[-+*]|\d{1,2}\.)[ \t]+[^\n@]{1,75}(?:\n|$)){1,8})/gimu;
const HOME_OFFICE_BLOCK =
  /^[#*\t ]*(?:global\s+)?headquarters?(?:\s+office)?[\t ]*[:：]?[\t ]*\n(?:[ \t]*\n)*([^\n@]{1,100})/gimu;
const NEGATED_SALES =
  /\b(?:do not|does not|no longer|plans? to|intends? to|will begin to) (?:export|sell|distribute|supply)\b|尚未出口|暂不出口|计划出口/iu;
const DOMESTIC_TRADE = /\bdomestic\s+(?:market|customers?|sales|distribution|branches|operations)\b|国内(?:市场|客户|销售|分销|分公司)/iu;
const EVENTS = /\b(?:exhibitions?|trade\s+(?:shows?|fairs?)|tradefair|expo|messe|booth|conferences?)\b|展会|参展|展位|博览会|展览会/iu;
const DOMESTIC_COUNTRY =
  /\b(?:headquarters?(?:\s+(?:is|are))?|headquartered|head office|registered office|registered|based|founded)\s+(?:is\s+)?(?:in|at)\s+([^.!?;]{1,100})|(?:总部|注册地|总公司|母公司|总部位于)(?:位于|设在|坐落于|在|[:：])?\s*([^。；！？;]{1,60})/giu;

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
    for (const match of text.matchAll(HOME_OFFICE_BLOCK)) {
      for (const code of countryCodes(match[1], aliases)) home.add(code);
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

function marketGeography(sentence: string, sourceUrl: string | null): string | null {
  const label = FIELD_SALES_AREAS.exec(sentence);
  const context = label ? sentence.slice(label.index) : sentence;
  if (DOMESTIC_TRADE.test(context) || EVENTS.test(context) || NEGATED_SALES.test(context)) return null;
  if (label) return context.slice(label[0].length);
  if (
    !SALES_PATTERNS.some((pattern) => pattern.test(context)) && !OFFICE_LOCATION.test(context) &&
    !(MARKET_PAGE.test(marketPagePath(sourceUrl)) && OFFICE_LABEL.test(context))
  ) return null;
  // An address or an export origin is not the destination established by this evidence.
  return context
    .replace(/\bexport(?:s|ed|ing)?\s+from\s+[^;]+?\s+to\b/giu, 'export to')
    .replace(DOMESTIC_COUNTRY, (match) =>
      match.split(/\s+\b(?:and|but|with|which)\b|并|同时|以及/u).slice(1).join(' '),
    );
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
  for (const match of text.matchAll(HOME_OFFICE_BLOCK)) {
    if (home.size < 4) home.add(match[0].trim());
  }
  for (const sentence of sentences(text)) {
    // Keep the evidence useful as a fact quote and leave public contact details to contact extraction.
    const quote = sentence.split(/\s*\|\s*(?=[^|]*@)|\s+(?:E-?mail|Phone|Tel|Whatsapp)\s*[:：]/iu)[0].trim();
    if (quote.length > 400 || /\S+@\S+/u.test(quote)) continue;
    const hasHome = /\b(?:headquarters?|headquartered|head office|a Chinese (?:manufacturer|company|brand))\b|总部|中国(?:企业|制造商)/iu.test(quote);
    if (hasHome && home.size < 4) home.add(quote);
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
      const geographicText = geography.replace(/\]\([^)]*\)|\bhttps?:\/\/\S+/giu, ' ');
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
