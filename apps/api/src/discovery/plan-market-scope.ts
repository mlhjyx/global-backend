import { ConflictException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import {
  documentClaimDependenciesStillCurrent,
  lockDocumentClaimDependencies,
  type DocumentClaimDependency,
} from '../claim/document-claim-basis';
import { registryFrameContract } from '../registry/raw-contract';
import { EU_EEA_MARKET_CODES, TIER0_COUNTRY_BASELINES } from '../skills/packs/markets/tier0-iso3166-baseline';
import { channelCatalogTargetCountries } from './channel-catalog-query';
import { splitTerms } from './icp-to-cpv';
import { toAlpha2 } from './providers/ted.provider';
import { stripMarketQualifier } from './search-localization';
import { COUNTRY_ISO, COUNTRY_QIDS, lookupMarketRegion, lookupRegionOsmArea, normKey } from './vocab';

const SINGLE_MARKET_PROVIDERS: Readonly<Record<string, string>> = Object.freeze({
  openfda: 'US',
  samgov: 'US',
  companies_house_registry: 'GB',
  companies_house: 'GB',
  inpi_rne: 'FR',
});

const OSM_SUBDIVISION_COUNTRIES: Readonly<Record<string, string>> = Object.freeze({
  Bayern: 'DE',
  'Baden-Württemberg': 'DE',
});

function baselineRegionCountries(region: string): readonly string[] {
  return Object.freeze(
    TIER0_COUNTRY_BASELINES.filter((tuple) => tuple[3] === region).map((tuple) => tuple[0]),
  );
}

const EU_COUNTRIES = baselineRegionCountries('EU');
const EUROPE_NON_EU_COUNTRIES = baselineRegionCountries('EUROPE_NON_EU');
const EUROPE_COUNTRIES: readonly string[] = Object.freeze([...EU_COUNTRIES, ...EUROPE_NON_EU_COUNTRIES]);
const EU_EEA_COUNTRIES: readonly string[] = Object.freeze([...EU_EEA_MARKET_CODES]);
const NORTH_AMERICA_COUNTRIES = baselineRegionCountries('NORTH_AMERICA');
const APAC_COUNTRIES = baselineRegionCountries('APAC');
const MEA_COUNTRIES = baselineRegionCountries('MEA');
const EMEA_COUNTRIES: readonly string[] = Object.freeze([...EUROPE_COUNTRIES, ...MEA_COUNTRIES]);
const NORDICS_COUNTRIES: readonly string[] = Object.freeze([...(lookupMarketRegion('nordics') ?? [])]);

/**
 * 复用仓内既有 Tier0 195 国区域划分与 EU/EEA 集合，补齐地区词与具体国家混写时的闭集映射
 * （如「欧洲 + 德国」「EU + DE」「北美 + 美国」「亚太 + 新加坡」），不向未知词或否定词放开范围。
 */
const MACRO_MARKET_REGIONS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  eu: EU_COUNTRIES,
  eu27: EU_COUNTRIES,
  'eu-27': EU_COUNTRIES,
  'eu 27': EU_COUNTRIES,
  'european union': EU_COUNTRIES,
  欧盟: EU_COUNTRIES,
  eea: EU_EEA_COUNTRIES,
  'eu-eea': EU_EEA_COUNTRIES,
  'european economic area': EU_EEA_COUNTRIES,
  欧洲经济区: EU_EEA_COUNTRIES,
  europe_non_eu: EUROPE_NON_EU_COUNTRIES,
  'non-eu europe': EUROPE_NON_EU_COUNTRIES,
  非欧盟欧洲: EUROPE_NON_EU_COUNTRIES,
  europe: EUROPE_COUNTRIES,
  european: EUROPE_COUNTRIES,
  欧洲: EUROPE_COUNTRIES,
  泛欧: EUROPE_COUNTRIES,
  'north america': NORTH_AMERICA_COUNTRIES,
  north_america: NORTH_AMERICA_COUNTRIES,
  'north-america': NORTH_AMERICA_COUNTRIES,
  'northern america': NORTH_AMERICA_COUNTRIES,
  北美: NORTH_AMERICA_COUNTRIES,
  北美洲: NORTH_AMERICA_COUNTRIES,
  apac: APAC_COUNTRIES,
  'asia-pacific': APAC_COUNTRIES,
  'asia pacific': APAC_COUNTRIES,
  亚太: APAC_COUNTRIES,
  mea: MEA_COUNTRIES,
  'middle east & africa': MEA_COUNTRIES,
  'middle east and africa': MEA_COUNTRIES,
  中东非: MEA_COUNTRIES,
  中东与非洲: MEA_COUNTRIES,
  中东和非洲: MEA_COUNTRIES,
  emea: EMEA_COUNTRIES,
  'northern europe': NORDICS_COUNTRIES,
  'north europe': NORDICS_COUNTRIES,
});

const STRIP_MARKET_SUFFIX_RE = /(?:(?:市场|地区|区域)$|\s+(?:markets?|regions?)$)/iu;

const QID_TO_ISO2: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const [term, qid] of Object.entries(COUNTRY_QIDS)) {
    if (!Object.hasOwn(COUNTRY_ISO, term)) continue;
    const iso = COUNTRY_ISO[term];
    if (iso && !map.has(qid.toUpperCase())) map.set(qid.toUpperCase(), iso.toUpperCase());
  }
  return map;
})();

function lookupMacroMarketRegion(term: string): readonly string[] | undefined {
  const key = normKey(term);
  return Object.hasOwn(MACRO_MARKET_REGIONS, key) ? MACRO_MARKET_REGIONS[key] : undefined;
}

function splitMarketTerms(value: unknown): string[] {
  return splitTerms(value)
    .flatMap((term) => term.split(/[，；]/u))
    .map((term) => term.trim())
    .filter(Boolean);
}

function expandMarketTerm(raw: string): string[] {
  const stripped = stripMarketQualifier(raw);
  if (!stripped) return [];
  const alpha2 = toAlpha2(stripped) ?? stripped;
  const direct = lookupMarketRegion(alpha2) ?? lookupMacroMarketRegion(alpha2);
  if (direct) return [...direct];
  const base = alpha2.replace(STRIP_MARKET_SUFFIX_RE, '').trim();
  if (base && base !== alpha2) {
    const fromBase = lookupMarketRegion(base) ?? lookupMacroMarketRegion(base);
    if (fromBase) return [...fromBase];
    return [toAlpha2(base) ?? base];
  }
  return [alpha2];
}

function normalizeMarketTerms(value: unknown): string[] {
  return splitMarketTerms(value).flatMap(expandMarketTerm);
}

// Extract explicit exclusions before splitting lists: the parentheses may
// contain their own list. Never strip an unresolved restriction as a preference.
export function currentMarketScope(targets: unknown, strict = false) {
  const excluded = new Set<string>();
  let unresolved = strict && (!Array.isArray(targets) || targets.some(
    value => typeof value !== 'string' || !value.trim() || value.includes('｜'),
  ));
  const stripExclusions = (value: unknown): unknown => {
    if (Array.isArray(value)) return value.map(stripExclusions);
    if (typeof value !== 'string') return value;
    return value.replace(/[（(]([^（()）]*)[）)]/gu, (group: string, body: string) => {
      const clause = body.trim();
      const prefix = /^(?:不包括|不包含|不含|排除|除去|除|except(?:\s+for)?\b|excluding\b|excl\b\.?|without\b)\s*[:：]?\s*/iu;
      const suffix = /\s*(?:除外|以外|之外|excluded)$/iu;
      if (!prefix.test(clause) && !suffix.test(clause)) {
        if (strict) unresolved = true;
        return group;
      }
      const terms = splitMarketTerms(clause.replace(prefix, '').replace(suffix, '').replace(/\s+(?:or|and)\s+/giu, ','));
      if (!terms.length) unresolved = true;
      for (const term of terms) {
        const codes = channelCatalogTargetCountries({ country: expandMarketTerm(term) });
        if (!codes.length) unresolved = true;
        for (const code of codes) excluded.add(code);
      }
      return '';
    });
  };
  const positive = stripExclusions(targets);
  if (strict && splitMarketTerms(positive).some(term => /[（()）]/u.test(term) ||
    !channelCatalogTargetCountries({ country: expandMarketTerm(term) }).length)) unresolved = true;
  const allowed = new Set(channelCatalogTargetCountries({ country: normalizeMarketTerms(positive) }));
  for (const code of excluded) allowed.delete(code);
  return { allowed, excluded, restricted: excluded.size > 0, unresolved };
}

function jurisdictionCountries(value: unknown): string[] {
  const prefixes = splitMarketTerms(value)
    .map((term) => /^([a-z]{2})(?:_[a-z0-9]{1,3})?$/iu.exec(term)?.[1])
    .filter((code): code is string => Boolean(code));
  return prefixes.length ? channelCatalogTargetCountries({ country: prefixes }) : [];
}

function qidCountries(value: unknown): string[] {
  const codes = splitMarketTerms(value)
    .map((term) => QID_TO_ISO2.get(term.toUpperCase()))
    .filter((code): code is string => Boolean(code));
  return codes.length ? channelCatalogTargetCountries({ country: codes }) : [];
}

function osmAreaCountries(terms: readonly string[]): string[] {
  const resolved = terms
    .map((term) => {
      const area = lookupRegionOsmArea(stripMarketQualifier(term));
      if (!area) return undefined;
      return Object.hasOwn(OSM_SUBDIVISION_COUNTRIES, area) ? OSM_SUBDIVISION_COUNTRIES[area] : area;
    })
    .filter((item): item is string => Boolean(item));
  return resolved.length ? channelCatalogTargetCountries({ country: normalizeMarketTerms(resolved) }) : [];
}

function providerImpliedCountries(filters: Record<string, unknown>): string[] {
  const codes: string[] = [];
  if (typeof filters.source_hint === 'string') {
    const key = filters.source_hint.trim().toLowerCase();
    if (Object.hasOwn(SINGLE_MARKET_PROVIDERS, key)) codes.push(SINGLE_MARKET_PROVIDERS[key]!);
  }
  const contractCountry = registryFrameContract(filters.scheme)?.country;
  if (contractCountry) codes.push(contractCountry);
  return codes;
}

export function queryTargetCountries(filters: Record<string, unknown>): Set<string> {
  const countryTerms = normalizeMarketTerms([
    filters.country,
    filters.iso_country,
    filters.country_code,
    filters.buyer_country,
    filters.buyer_countries,
    filters._buyerCountries,
    filters._countryCode,
  ]);
  const regionTerms = splitMarketTerms([filters.region, filters.area_name]);
  return new Set<string>([
    ...channelCatalogTargetCountries({ country: countryTerms }),
    ...channelCatalogTargetCountries({ region: regionTerms }),
    ...channelCatalogTargetCountries({ country: normalizeMarketTerms(regionTerms) }),
    ...osmAreaCountries(regionTerms),
    ...jurisdictionCountries(filters.jurisdiction_code),
    ...qidCountries(filters._countryQid),
    ...providerImpliedCountries(filters),
  ]);
}

function isDocumentClaimDependency(value: unknown): value is DocumentClaimDependency {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  const nonEmpty = (v: unknown) => typeof v === 'string' && v.trim().length > 0;
  const safeInt = (v: unknown) => typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
  return (
    nonEmpty(item.claimId) &&
    safeInt(item.claimVersion) &&
    nonEmpty(item.referenceId) &&
    nonEmpty(item.bindingHash) &&
    nonEmpty(item.documentId) &&
    nonEmpty(item.documentContentHash) &&
    safeInt(item.parseRevision) &&
    safeInt(item.chunkSeq) &&
    safeInt(item.quoteStartByte) &&
    safeInt(item.quoteEndByte)
  );
}

/**
 * 调用方已持有企业行锁（assertCurrentIcpProducts）。在激活、规划、确认与派发前复核画像依赖的
 * 文档事实是否仍为同一修订、未撤销且未过期，避免存在其他网页事实时静默放行失效文档依赖。
 */
export async function assertCurrentIcpDocumentClaims(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  icp: { companyId: string; companyAttributes: unknown }, preview = false,
): Promise<void> {
  const attrs = icp.companyAttributes;
  if (!attrs || typeof attrs !== 'object' || Array.isArray(attrs)) return;
  const record = attrs as Record<string, unknown>;
  if (!Object.hasOwn(record, 'documentClaimDependencies') || record.documentClaimDependencies === undefined) {
    return;
  }
  const raw = record.documentClaimDependencies;
  if (!Array.isArray(raw) || raw.some((item) => !isDocumentClaimDependency(item))) {
    throw new ConflictException({
      error: {
        code: 'ICP_DOCUMENT_SOURCE_STALE',
        message: '画像文档事实引用无效，请重新核对并生成画像',
      },
    });
  }
  if (raw.length === 0) return;
  const deps: readonly DocumentClaimDependency[] = raw;
  const context = { workspaceId, companyId: icp.companyId };
  if (!preview) await lockDocumentClaimDependencies(tx, context, deps);
  if (!(await documentClaimDependenciesStillCurrent(tx, context, deps))) {
    throw new ConflictException({
      error: {
        code: 'ICP_DOCUMENT_SOURCE_STALE',
        message: '画像所依赖的企业文档事实已失效、过期或变更，请重新核对并生成画像',
      },
    });
  }
}

/** 调用方已依次锁计划、企业。与画像激活保持企业在前，等待编辑结束后读取市场并持锁至提交。 */
export async function assertCurrentPlanMarkets(
  tx: Prisma.TransactionClient, workspaceId: string, companyId: string,
  plan: { icpId: string; queries: Prisma.JsonValue }, preview = false,
): Promise<void> {
  const [current] = await tx.$queryRaw<Array<{ targetMarkets: Prisma.JsonValue }>>`
    SELECT target_markets AS "targetMarkets" FROM public.icp_definition
    WHERE id = ${plan.icpId}::uuid AND workspace_id = ${workspaceId}::uuid
      AND company_id = ${companyId}::uuid AND status = 'ACTIVE'
    ${preview ? Prisma.empty : Prisma.sql`FOR SHARE`}
  `;
  if (!current) {
    throw new ConflictException({ error: { code: 'INVALID_STATE', message: '画像已失效，请重新核对' } });
  }
  // 生成时可因来源覆盖只选部分市场。历史无明确国家的画像或查询不据此拒绝。
  const { allowed, restricted, unresolved } = currentMarketScope(current.targetMarkets);
  if (unresolved) {
    throw new ConflictException({ error: {
      code: 'ICP_MARKET_SCOPE_CHANGED',
      message: '未能识别画像中明确排除的市场，请核对国家或地区后重试',
      details: { outsideMarkets: [], targetMarkets: [...allowed] },
    } });
  }
  if ((!allowed.size && !restricted) || !Array.isArray(plan.queries)) return;
  const outside = new Set<string>();
  for (const query of plan.queries) {
    if (!query || typeof query !== 'object' || Array.isArray(query)) continue;
    const filters = query.filters;
    if (!filters || typeof filters !== 'object' || Array.isArray(filters)) continue;
    for (const code of queryTargetCountries(filters as Record<string, unknown>)) {
      if (!allowed.has(code)) outside.add(code);
    }
  }
  if (outside.size) {
    throw new ConflictException({ error: {
      code: 'ICP_MARKET_SCOPE_CHANGED',
      message: `查询计划包含当前画像范围外的市场（${[...outside].join('、')}），请重新生成并确认计划`,
      details: { outsideMarkets: [...outside], targetMarkets: [...allowed] },
    } });
  }
}
