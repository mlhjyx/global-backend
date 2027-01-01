import { searchLanguagesForMarkets, partitionSearchTerms, type SearchLanguage } from '../discovery/search-localization';
import { resolveRuntimePacks, type RuntimePackQuery } from '../discovery/pack-runtime-bridge';

export const PLANNER_LANGUAGE_NAMES: Readonly<Record<SearchLanguage, string>> = Object.freeze({
  de: '德语', en: '英语', fr: '法语', it: '意大利语', es: '西班牙语', nl: '荷兰语', pl: '波兰语', zh: '中文',
  ms: '马来语', id: '印度尼西亚语', vi: '越南语', th: '泰语', ja: '日语', ko: '韩语', pt: '葡萄牙语', tr: '土耳其语',
  ar: '阿拉伯语',
});

const EXTRA_MARKET_LANGUAGE_NAMES: Readonly<Record<string, string>> = Object.freeze({
  cs: '捷克语',
  sv: '瑞典语',
  da: '丹麦语',
  no: '挪威语',
  fi: '芬兰语',
  hu: '匈牙利语',
  ro: '罗马尼亚语',
  el: '希腊语',
  he: '希伯来语',
  uk: '乌克兰语',
});

function extractPlannerStrings(value: unknown): string[] {
  if (typeof value === 'string') return value.trim() ? [value.trim()] : [];
  if (Array.isArray(value)) {
    return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  }
  return [];
}

/**
 * Planner keywords go straight into the target market's search engine, so a
 * Chinese keyword wastes the search and every extraction behind it.
 * Wired to PackResolver (Industry × Market × Playbook) so all 195 countries & non-solar industries receive declarative query hints.
 */
export function plannerKeywordLanguage(targetMarkets: unknown, companyAttributes: unknown, verticalPackSnapshot?: RuntimePackQuery['verticalPackSnapshot']): string {
  const list = (value: unknown): unknown[] => (Array.isArray(value) ? value : value == null ? [] : [value]);
  const attrs =
    companyAttributes && typeof companyAttributes === 'object' && !Array.isArray(companyAttributes)
      ? (companyAttributes as Record<string, unknown>)
      : {};
  const country = attrs.country;
  const rawMarkets = [...list(targetMarkets), ...list(country)].filter(
    (item): item is string => typeof item === 'string' && item.trim().length > 0,
  );
  const buyerSpec =
    attrs.buyer_spec && typeof attrs.buyer_spec === 'object' && !Array.isArray(attrs.buyer_spec)
      ? (attrs.buyer_spec as Record<string, unknown>)
      : {};
  const sellerProfile =
    attrs.seller_profile && typeof attrs.seller_profile === 'object' && !Array.isArray(attrs.seller_profile)
      ? (attrs.seller_profile as Record<string, unknown>)
      : {};
  const industries = [
    ...extractPlannerStrings(buyerSpec.industries),
    ...extractPlannerStrings(sellerProfile.industry),
    ...extractPlannerStrings(attrs.industry),
    ...extractPlannerStrings(attrs.sub_industry),
  ];
  const resolvedPacks = resolveRuntimePacks({
    markets: rawMarkets,
    verticalPackSnapshot,
    industries,
  });

  const localizedCodes = searchLanguagesForMarkets([...list(targetMarkets), ...list(country)]);
  const primaryPackLanguageNames = resolvedPacks.markets
    .map((market) => market.languages[0])
    .filter((code): code is string => Boolean(code))
    .map((code) => PLANNER_LANGUAGE_NAMES[code as SearchLanguage] ?? EXTRA_MARKET_LANGUAGE_NAMES[code])
    .filter((name): name is string => Boolean(name));
  const names =
    primaryPackLanguageNames.length > 0
      ? [...new Set(primaryPackLanguageNames)]
      : localizedCodes.map((code) => PLANNER_LANGUAGE_NAMES[code]);

  const rule = names.length > 1
    ? `每条查询的 keywords 必须用该查询 filters.country 所在国家的语言书写（本 ICP 涉及${names.join('、')}）`
    : `keywords 必须全部用${names[0] ?? '目标市场的当地语言'}书写`;
  const fallback = names.length ? '' : '无法确定时用英语。';
  const policyNote = verticalPackSnapshot
    ? '\n行业包约束（不得据此扩大采集、联系或履约权限）：' + resolvedPacks.icpHints.regulatoryNotes.join('\n')
    : '';
  const packNote = resolvedPacks.queryPlanHints.promptNote ? `\n${resolvedPacks.queryPlanHints.promptNote}` : '';
  return `keywords 会直接交给目标市场的搜索引擎。${rule}，使用当地行业的常用说法与同义词。${fallback}filters 里的 industry、country 仍可用中文，供规范词表映射。${packNote}${policyNote}`;
}

/** P2 §2.3：关键词存在却全部不能用于目标语言的检索 → 规划器语言不符（触发一次重写）。 */
export function plannerKeywordsMismatch(
  queries: readonly { keywords?: readonly string[]; filters?: Record<string, unknown> }[],
  fallbackLanguage: SearchLanguage | undefined,
): boolean {
  return queries.some((query) => {
    const keywords = (query.keywords ?? []).filter(
      (keyword): keyword is string => typeof keyword === 'string' && keyword.trim().length > 0,
    );
    if (keywords.length === 0) return false;
    const byCountry = searchLanguagesForMarkets((query.filters ?? {}).country)[0];
    const language = (byCountry ?? fallbackLanguage) as SearchLanguage | undefined;
    if (!language) return false;
    return partitionSearchTerms(keywords, language).usable.length === 0;
  });
}

