import { searchMarketCountryName, type SearchMarket } from '../discovery/search-localization';

const SEARX_LOCALES = new Set([
  'ar-SA', 'de-AT', 'de-CH', 'de-DE', 'en-AU', 'en-CA', 'en-GB', 'en-IE', 'en-IN',
  'en-NZ', 'en-PH', 'en-PK', 'en-SG', 'en-US', 'en-ZA', 'es-AR', 'es-CL', 'es-CO',
  'es-ES', 'es-MX', 'es-PE', 'fr-FR', 'fi-FI', 'cs-CZ', 'da-DK', 'sv-SE', 'hu-HU', 'ro-RO', 'ru-RU', 'sk-SK', 'sl-SI', 'uk-UA', 'el-GR', 'nb-NO', 'id-ID', 'it-IT', 'ja-JP', 'ko-KR', 'nl-BE',
  'nl-NL', 'pl-PL', 'pt-BR', 'pt-PT', 'th-TH', 'tr-TR', 'vi-VN', 'zh-CN', 'zh-HK', 'zh-TW',
]);
const BRAVE_COUNTRIES = new Set([
  'AR', 'AU', 'AT', 'BE', 'BR', 'CA', 'CL', 'DK', 'FI', 'FR', 'DE', 'GR', 'HK', 'IN', 'ID',
  'IT', 'JP', 'KR', 'MY', 'MX', 'NL', 'NZ', 'NO', 'CN', 'PL', 'PT', 'PH', 'RU', 'SA',
  'ZA', 'ES', 'SE', 'CH', 'TW', 'TR', 'GB', 'US', 'ALL',
]);
const BRAVE_LANGUAGES = new Set([
  'ar', 'eu', 'bn', 'bg', 'ca', 'zh-hans', 'zh-hant', 'hr', 'cs', 'da', 'nl', 'en', 'en-gb',
  'et', 'fi', 'fr', 'gl', 'de', 'el', 'gu', 'he', 'hi', 'hu', 'is', 'it', 'jp', 'kn',
  'ko', 'lv', 'lt', 'ms', 'ml', 'mr', 'nb', 'pl', 'pt-br', 'pt-pt', 'pa', 'ro', 'ru',
  'sr', 'sk', 'sl', 'es', 'sv', 'ta', 'te', 'th', 'tr', 'uk', 'vi',
]);

export function countryHintQuery(query: string, market: SearchMarket, maxChars: number): string {
  const name = searchMarketCountryName(market);
  if (!name) return query;
  const folded = query.normalize('NFKC').toLowerCase();
  const countryWord = name.normalize('NFKC').toLowerCase();
  if (folded.includes(countryWord) || (market.countryISO2 === 'GB' && /\buk\b/u.test(folded))) return query;
  return `${query.slice(0, maxChars - name.length - 1).trimEnd()} ${name}`;
}

const SEARX_LANGUAGES = new Set([
  'ar', 'bg', 'ca', 'cs', 'da', 'de', 'el', 'en', 'es', 'fa', 'fi', 'fil', 'fr', 'he',
  'hi', 'hr', 'hu', 'id', 'it', 'ja', 'ko', 'nb', 'nl', 'pl', 'pt', 'ro', 'ru', 'sk',
  'sl', 'sv', 'th', 'tr', 'uk', 'vi', 'zh',
]);

export function searxMarketLanguage(market: SearchMarket): string {
  if (SEARX_LOCALES.has(market.locale)) return market.locale;
  return SEARX_LANGUAGES.has(market.language) ? market.language : 'all';
}

export function braveSearchMarket(
  country?: string,
  language?: string,
): { country?: string; language?: string } {
  const iso = country?.toUpperCase();
  const lang = language?.toLowerCase();
  const mapped = lang === 'pt' ? (iso === 'PT' ? 'pt-pt' : 'pt-br')
    : lang === 'en' && iso === 'GB' ? 'en-gb'
    : lang === 'ja' ? 'jp'
    : lang === 'zh' ? (iso === 'TW' || iso === 'HK' ? 'zh-hant' : 'zh-hans')
    : lang;
  return {
    country: iso && BRAVE_COUNTRIES.has(iso) ? iso : undefined,
    language: mapped && BRAVE_LANGUAGES.has(mapped) ? mapped : undefined,
  };
}

export function semanticMarketQuery(query: string, market: SearchMarket, maxChars: number): string {
  const country = searchMarketCountryName(market);
  const qualifier = ` (Search language: ${market.language}${country ? `; target country: ${country} (${market.countryISO2})` : ''})`;
  return query.slice(0, maxChars - qualifier.length).trimEnd() + qualifier;
}
