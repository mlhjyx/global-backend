import { ConflictException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import {
  documentClaimDependenciesStillCurrent,
  lockDocumentClaimDependencies,
  type DocumentClaimDependency,
} from '../claim/document-claim-basis';
import { channelCatalogTargetCountries } from './channel-catalog-query';
import { splitTerms } from './icp-to-cpv';
import { toAlpha2 } from './providers/ted.provider';
import { COUNTRY_ISO, COUNTRY_QIDS, expandMarketRegions, lookupRegionOsmArea } from './vocab';

const SINGLE_MARKET_PROVIDERS: Readonly<Record<string, string>> = Object.freeze({
  openfda: 'US',
  samgov: 'US',
  companies_house_registry: 'GB',
  companies_house: 'GB',
});

const OSM_SUBDIVISION_COUNTRIES: Readonly<Record<string, string>> = Object.freeze({
  Bayern: 'DE',
  'Baden-Württemberg': 'DE',
});

const QID_TO_ISO2: ReadonlyMap<string, string> = (() => {
  const map = new Map<string, string>();
  for (const [term, qid] of Object.entries(COUNTRY_QIDS)) {
    if (!Object.hasOwn(COUNTRY_ISO, term)) continue;
    const iso = COUNTRY_ISO[term];
    if (iso && !map.has(qid.toUpperCase())) map.set(qid.toUpperCase(), iso.toUpperCase());
  }
  return map;
})();

function splitMarketTerms(value: unknown): string[] {
  return splitTerms(value)
    .flatMap((term) => term.split(/[，；]/u))
    .map((term) => term.trim())
    .filter(Boolean);
}

function normalizeMarketTerms(value: unknown): string[] {
  return expandMarketRegions(splitMarketTerms(value).map((term) => toAlpha2(term) ?? term));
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
      const area = lookupRegionOsmArea(term);
      if (!area) return undefined;
      return Object.hasOwn(OSM_SUBDIVISION_COUNTRIES, area) ? OSM_SUBDIVISION_COUNTRIES[area] : area;
    })
    .filter((item): item is string => Boolean(item));
  return resolved.length ? channelCatalogTargetCountries({ country: normalizeMarketTerms(resolved) }) : [];
}

function providerImpliedCountries(sourceHint: unknown): string[] {
  if (typeof sourceHint !== 'string') return [];
  const key = sourceHint.trim().toLowerCase();
  return Object.hasOwn(SINGLE_MARKET_PROVIDERS, key) ? [SINGLE_MARKET_PROVIDERS[key]!] : [];
}

function queryTargetCountries(filters: Record<string, unknown>): Set<string> {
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
    ...providerImpliedCountries(filters.source_hint),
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
  icp: { companyId: string; companyAttributes: unknown },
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
  await lockDocumentClaimDependencies(tx, context, deps);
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
  plan: { icpId: string; queries: Prisma.JsonValue },
): Promise<void> {
  const [current] = await tx.$queryRaw<Array<{ targetMarkets: Prisma.JsonValue }>>`
    SELECT target_markets AS "targetMarkets" FROM public.icp_definition
    WHERE id = ${plan.icpId}::uuid AND workspace_id = ${workspaceId}::uuid
      AND company_id = ${companyId}::uuid AND status = 'ACTIVE'
    FOR SHARE
  `;
  if (!current) {
    throw new ConflictException({ error: { code: 'INVALID_STATE', message: '画像已失效，请重新核对' } });
  }
  // 生成时可因来源覆盖只选部分市场。历史无明确国家的画像或查询不据此拒绝。
  const allowed = new Set(channelCatalogTargetCountries({
    country: normalizeMarketTerms(current.targetMarkets),
  }));
  if (!allowed.size || !Array.isArray(plan.queries)) return;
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
