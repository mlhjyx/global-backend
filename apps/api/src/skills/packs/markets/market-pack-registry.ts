import type { MarketRule, PackManifest } from "../pack-manifest";
import {
  buildMarketPackManifest,
  buildTier0MarketRule,
  TIER0_COUNTRY_BASELINES,
} from "./tier0-iso3166-baseline";
import { TIER1_EUROPE_MARKET_RULES } from "./tier1-europe-markets";
import { TIER1_GLOBAL_MARKET_RULES } from "./tier1-global-markets";

/**
 * 全球 195 国声明式 Market Pack 注册表（Tier 1 首批 30 国覆盖 Tier 0 195 国基线）。
 * 纯内存确定性索引，零外部 IO；每条 Pack 均符合 `schemas/market.schema.json`（Pack v1 `market` 槽位）。
 */
export interface MarketPackEntry {
  readonly countryCode: string;
  readonly tier: 0 | 1;
  readonly rule: MarketRule;
  readonly manifest: PackManifest;
}

export const TIER1_TOP30_COUNTRY_CODES: readonly string[] = Object.freeze([
  ...TIER1_EUROPE_MARKET_RULES.map((rule) => rule.countryCode),
  ...TIER1_GLOBAL_MARKET_RULES.map((rule) => rule.countryCode),
]);

const EXTRA_ALIAS_TO_ISO2: Readonly<Record<string, string>> = Object.freeze({
  UK: "GB",
  "GREAT BRITAIN": "GB",
  ENGLAND: "GB",
  SCOTLAND: "GB",
  WALES: "GB",
  USA: "US",
  AMERICA: "US",
  "CZECH REPUBLIC": "CZ",
  HOLLAND: "NL",
  DUBAI: "AE",
  KOREA: "KR",
  "SOUTH KOREA": "KR",
  TURKIYE: "TR",
  "TÜRKIYE": "TR",
  "TÜRKİYE": "TR",
  "中国": "CN",
  "德国": "DE",
  "英国": "GB",
  "法国": "FR",
  "意大利": "IT",
  "西班牙": "ES",
  "荷兰": "NL",
  "比利时": "BE",
  "奥地利": "AT",
  "瑞士": "CH",
  "波兰": "PL",
  "捷克": "CZ",
  "瑞典": "SE",
  "丹麦": "DK",
  "挪威": "NO",
  "美国": "US",
  "加拿大": "CA",
  "墨西哥": "MX",
  "巴西": "BR",
  "澳大利亚": "AU",
  "澳洲": "AU",
  "新西兰": "NZ",
  "日本": "JP",
  "韩国": "KR",
  "新加坡": "SG",
  "马来西亚": "MY",
  "泰国": "TH",
  "越南": "VN",
  "印度": "IN",
  "阿联酋": "AE",
  "沙特": "SA",
  "沙特阿拉伯": "SA",
  "土耳其": "TR",
});

const MARKET_PACK_BY_ISO2 = new Map<string, MarketPackEntry>();
const ALIAS_LOOKUP = new Map<string, string>();
const ALL_MARKET_PACKS: MarketPackEntry[] = [];

function registerMarketRule(rule: MarketRule): void {
  const code = rule.countryCode.toUpperCase();
  const entry: MarketPackEntry = Object.freeze({
    countryCode: code,
    tier: rule.tier,
    rule,
    manifest: buildMarketPackManifest(rule),
  });
  MARKET_PACK_BY_ISO2.set(code, entry);
  ALIAS_LOOKUP.set(code, code);
  ALIAS_LOOKUP.set(rule.englishName.trim().toUpperCase(), code);
  ALIAS_LOOKUP.set(rule.localName.trim().toUpperCase(), code);
  for (const alias of rule.aliases ?? []) {
    ALIAS_LOOKUP.set(alias.trim().toUpperCase(), code);
  }
}

// 1) 注册全部 195 国 Tier 0 基线。
for (const tuple of TIER0_COUNTRY_BASELINES) {
  registerMarketRule(buildTier0MarketRule(tuple));
}

// 2) 用 Tier 1 首批 30 国声明式富配置覆盖同国码条目。
for (const rule of [...TIER1_EUROPE_MARKET_RULES, ...TIER1_GLOBAL_MARKET_RULES]) {
  registerMarketRule(rule);
}

for (const [alias, code] of Object.entries(EXTRA_ALIAS_TO_ISO2)) {
  ALIAS_LOOKUP.set(alias.toUpperCase(), code);
}

for (const entry of [...MARKET_PACK_BY_ISO2.values()].sort((a, b) =>
  a.countryCode.localeCompare(b.countryCode),
)) {
  ALL_MARKET_PACKS.push(entry);
}

const MARKET_QUALIFIER_RE = /[（(][^（()）]*[）)]\s*$/u;

export function normalizeMarketCode(input: string | null | undefined): string | null {
  if (!input || typeof input !== "string") return null;
  const cleaned = input
    .split(/[｜]/u, 1)[0]!
    .replace(MARKET_QUALIFIER_RE, "")
    .trim()
    .toUpperCase();
  if (!cleaned) return null;
  return ALIAS_LOOKUP.get(cleaned) ?? null;
}

export function resolveMarketPack(countryOrAlias: string | null | undefined): MarketPackEntry | null {
  const code = normalizeMarketCode(countryOrAlias);
  if (!code) return null;
  return MARKET_PACK_BY_ISO2.get(code) ?? null;
}

export function listMarketPacks(filter?: { readonly tier?: 0 | 1 }): readonly MarketPackEntry[] {
  if (filter?.tier === undefined) return ALL_MARKET_PACKS;
  return ALL_MARKET_PACKS.filter((entry) => entry.tier === filter.tier);
}

export function marketPackCount(): number {
  return ALL_MARKET_PACKS.length;
}

export function allMarketExcludedDirectoryHosts(): readonly string[] {
  const hosts = new Set<string>();
  for (const entry of ALL_MARKET_PACKS) {
    for (const host of entry.rule.domainExcludeHosts ?? []) {
      hosts.add(host.toLowerCase());
    }
  }
  return [...hosts];
}

export function allMarketLegalSuffixTokens(): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const entry of ALL_MARKET_PACKS) {
    for (const suffix of entry.rule.legalSuffixes) {
      const normalized = suffix
        .normalize("NFKD")
        .replace(/[\u0300-\u036f]/gu, "")
        .toLowerCase();
      for (const token of normalized.split(/[^a-z0-9\u3400-\u9fff]+/u).filter((t) => t.length >= 2)) {
        tokens.add(token);
      }
      const compact = normalized.replace(/[^a-z0-9]/gu, "");
      if (compact.length >= 2) tokens.add(compact);
    }
  }
  return tokens;
}

export function allMarketGenericGeoTokens(): ReadonlySet<string> {
  const tokens = new Set<string>();
  for (const entry of ALL_MARKET_PACKS) {
    for (const token of entry.rule.domainGenericTokens ?? []) {
      tokens.add(token.toLowerCase());
    }
  }
  return tokens;
}
