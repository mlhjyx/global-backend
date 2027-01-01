import { LEGACY_OFFERING_SCOPE } from './offering-identity';
import { Injectable, NotFoundException } from '@nestjs/common';
import type { RequestContext } from '../auth/request-context';
import { isIso3166Alpha2 } from '../common/iso3166';
import { hasProductTerm } from '../discovery/product-intent';
import { PrismaService } from '../prisma/prisma.service';
import {
  COMTRADE_HS_CATALOG,
  DEFAULT_FALLBACK_HS_CODE,
  type ComtradeHsCatalogEntry,
} from './comtrade-market-data';
import {
  COMTRADE_MONTHLY_FLOWS,
  COMTRADE_MONTHLY_PERIOD,
  COMTRADE_MONTHLY_PREVIOUS_PERIOD,
} from './comtrade-monthly-2026';

const REGION_NAME_ZH = new Intl.DisplayNames(['zh-CN'], { type: 'region' });
const REGION_NAME_EN = new Intl.DisplayNames(['en'], { type: 'region' });

export interface MarketRecommendationHsBasis {
  readonly code: string;
  readonly label: string;
  readonly labelZh: string;
  readonly matchedFrom: string;
}

export interface MarketRecommendationItem {
  readonly code: string;
  readonly name: string;
  readonly labelEn: string;
  readonly rank: number;
  readonly hsCodes: readonly string[];
  readonly importVolumeUsd: number;
  readonly yoyGrowthPct: number;
  readonly globalImportSharePct: number;
  readonly rationale: string;
  readonly confidence: 'high' | 'medium' | 'low';
  readonly alreadySelected: boolean;
}

interface HsCoverage {
  readonly coveredHsCodes: readonly string[];
  readonly missingHsCodes: readonly string[];
  readonly partialCoverage: boolean;
  readonly comparabilityNote?: string;
}

export interface MarketRecommendationsResponse {
  readonly companyId: string;
  readonly isRecommendationOnly: true;
  readonly basis: HsCoverage & {
    readonly hsCodes: readonly MarketRecommendationHsBasis[];
    readonly inferredFrom: 'query_hs' | 'offerings_and_industry' | 'fallback_general';
    readonly dataSource: 'un_comtrade_baseline_v1' | 'un_comtrade_live';
    readonly referenceYear: number;
    readonly referencePeriod?: string;
    readonly coverage?: number;
    readonly shareBasis?: 'comparable_reporters';
  };
  readonly recommendations: readonly MarketRecommendationItem[];
  readonly generatedAt: string;
}

interface MatchedEntry {
  readonly entry: Pick<ComtradeHsCatalogEntry, 'code' | 'label' | 'labelZh'>;
  readonly matchedFrom: string;
  readonly score: number;
}

function normalizeHsCode(raw: string): string | null {
  const digits = raw.replace(/[^0-9]/gu, '');
  if (digits.length < 4 || digits.length > 10) return null;
  return digits.slice(0, 6);
}

function inferEntriesFromSellerContext(texts: readonly { text: string; source: string }[]): MatchedEntry[] {
  const scored: MatchedEntry[] = [];
  for (const entry of COMTRADE_HS_CATALOG) {
    if (entry.code === DEFAULT_FALLBACK_HS_CODE) continue;
    let bestScore = 0;
    let bestSource = '';
    for (const item of texts) {
      const lower = item.text.toLowerCase();
      if (!lower) continue;
      // Use complete words for Latin product names and acronyms. A script
      // boundary in a mixed label such as LED灯 separates the model from its noun.
      const latinText = lower.replace(/\p{Script=Han}+/gu, ' ');
      const hits = entry.keywords.filter(kw =>
        hasProductTerm(/\p{Script=Han}/u.test(kw) ? lower : latinText, [kw])).length;
      if (hits > bestScore) {
        bestScore = hits;
        bestSource = item.source;
      }
    }
    if (bestScore > 0) {
      scored.push({ entry, matchedFrom: bestSource, score: bestScore });
    }
  }
  scored.sort((a, b) => b.score - a.score || a.entry.code.localeCompare(b.entry.code));
  return scored.slice(0, 3);
}

function resolveMatchedEntries(
  queryHsCodes: string | undefined,
  sellerTexts: readonly { text: string; source: string }[],
): {
  entries: MatchedEntry[];
  inferredFrom: 'query_hs' | 'offerings_and_industry' | 'fallback_general';
} {
  if (queryHsCodes && queryHsCodes.trim()) {
    const requested = queryHsCodes
      .split(/[,，;\s]+/u)
      .map(normalizeHsCode)
      .filter((code): code is string => code !== null);
    const uniqueCodes = [...new Set(requested)].slice(0, 5);
    if (uniqueCodes.length > 0) {
      // A heading and its child include the same flows. Keep the most specific request.
      const codes = uniqueCodes.filter((code) =>
        !uniqueCodes.some((other) => other !== code && other.startsWith(code)),
      );
      return {
        entries: codes.map((code) => ({
          entry: COMTRADE_HS_CATALOG.find((entry) => entry.code === code) ??
            { code, label: `HS ${code}`, labelZh: `HS ${code}` },
          matchedFrom: `query:${code}`,
          score: 10,
        })),
        inferredFrom: 'query_hs',
      };
    }
  }

  // Unmapped products have no basis for a ranking. An explicit HS 847989 remains valid above.
  return { entries: inferEntriesFromSellerContext(sellerTexts), inferredFrom: 'offerings_and_industry' };
}

function aggregateRecommendations(
  matched: readonly MatchedEntry[],
  inferredFrom: 'query_hs' | 'offerings_and_industry' | 'fallback_general',
  selectedMarkets: ReadonlySet<string>,
  limit: number,
): HsCoverage & { coverage: number; recommendations: MarketRecommendationItem[] } {
  const coveredHsCodes: string[] = [];
  const missingHsCodes: string[] = [];
  const byReporter = new Map<string, { currentUsd: number; previousUsd: number; matchedCodes: number }>();

  for (const { entry } of matched) {
    const seenReporters = new Set<string>();
    for (const { code, importValueUsd, previousImportValueUsd } of COMTRADE_MONTHLY_FLOWS[entry.code] ?? []) {
      const reporter = code.trim().toUpperCase();
      // The repository's country helper also accepts XK. This series needs assigned ISO codes.
      if (!isIso3166Alpha2(reporter) || reporter === 'XK' || seenReporters.has(reporter) ||
          !Number.isFinite(importValueUsd) || importValueUsd <= 0 ||
          !Number.isFinite(previousImportValueUsd) || previousImportValueUsd <= 0) continue;

      seenReporters.add(reporter);
      const totals = byReporter.get(reporter) ?? { currentUsd: 0, previousUsd: 0, matchedCodes: 0 };
      totals.currentUsd += importValueUsd;
      totals.previousUsd += previousImportValueUsd;
      totals.matchedCodes += 1;
      byReporter.set(reporter, totals);
    }
    if (seenReporters.size > 0) coveredHsCodes.push(entry.code);
    else missingHsCodes.push(entry.code);
  }

  const confidence: 'high' | 'medium' | 'low' =
    inferredFrom === 'query_hs'
      ? 'high'
      : inferredFrom === 'offerings_and_industry'
        ? 'medium'
        : 'low';

  const comparable = [...byReporter].filter(([, totals]) => totals.matchedCodes === coveredHsCodes.length);
  const comparableImportUsd = comparable.reduce((sum, [, totals]) => sum + totals.currentUsd, 0);
  const recommendations = comparable
    .sort(([codeA, a], [codeB, b]) => b.currentUsd - a.currentUsd || codeA.localeCompare(codeB))
    .slice(0, limit)
    .map(([code, totals], idx) => ({
      code,
      name: REGION_NAME_ZH.of(code) ?? code,
      labelEn: REGION_NAME_EN.of(code) ?? code,
      rank: idx + 1,
      hsCodes: coveredHsCodes,
      importVolumeUsd: totals.currentUsd,
      yoyGrowthPct: Number(((totals.currentUsd / totals.previousUsd - 1) * 100).toFixed(1)),
      globalImportSharePct: Number((totals.currentUsd / comparableImportUsd * 100).toFixed(1)),
      rationale: `UN Comtrade ${COMTRADE_MONTHLY_PERIOD} 进口额与 ${COMTRADE_MONTHLY_PREVIOUS_PERIOD} 同月申报对比。`,
      confidence,
      alreadySelected: selectedMarkets.has(code),
    }));
  const partialCoverage = coveredHsCodes.length > 0 && missingHsCodes.length > 0;
  return {
    coverage: comparable.length,
    coveredHsCodes,
    missingHsCodes,
    partialCoverage,
    ...(partialCoverage ? {
      comparabilityNote: `HS ${missingHsCodes.join(', ')} 缺少两期可比数据，排名与份额仅基于 HS ${coveredHsCodes.join(', ')}，不能代表全部所选商品。`,
    } : {}),
    recommendations,
  };
}

@Injectable()
export class ComtradeMarketRecommendationService {
  constructor(private readonly prisma: PrismaService) {}

  async recommendForCompany(
    ctx: RequestContext,
    companyId: string,
    opts: { hsCodes?: string; limit?: number } = {},
  ): Promise<MarketRecommendationsResponse> {
    const limit = Math.min(Math.max(Math.trunc(opts.limit ?? 8) || 8, 1), 20);
    const { company, offerings } = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const company = await tx.companyProfile.findUnique({ where: { id: companyId } });
      if (!company || company.deletedAt) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'company not found' } });
      }
      const offerings = await tx.offering.findMany({
        where: { companyId, ...LEGACY_OFFERING_SCOPE },
        select: { name: true, description: true, attributes: true },
        orderBy: { createdAt: 'asc' },
        take: 30,
      });
      return { company, offerings };
    });

    const selectedOfferings = offerings.filter(
      (o) =>
        !(
          o.attributes &&
          typeof o.attributes === 'object' &&
          !Array.isArray(o.attributes) &&
          (o.attributes as Record<string, unknown>).selectedByUser === false
        ),
    );
    const sellerTexts: { text: string; source: string }[] = [
      ...selectedOfferings.map((o) => ({
        text: `${o.name} ${o.description ?? ''}`.trim(),
        source: `offering:${o.name}`,
      })),
      ...(company.industry ? [{ text: company.industry, source: 'company:industry' }] : []),
      ...(company.summary ? [{ text: company.summary, source: 'company:summary' }] : []),
    ];

    const { entries, inferredFrom } = resolveMatchedEntries(opts.hsCodes, sellerTexts);
    const selectedMarkets = new Set(
      (company.targetMarkets ?? []).map((code) => code.trim().toUpperCase()),
    );
    const { recommendations, ...coverage } = aggregateRecommendations(entries, inferredFrom, selectedMarkets, limit);

    return {
      companyId: company.id,
      isRecommendationOnly: true,
      basis: {
        hsCodes: entries.map(({ entry, matchedFrom }) => ({
          code: entry.code,
          label: entry.label,
          labelZh: entry.labelZh,
          matchedFrom,
        })),
        inferredFrom,
        dataSource: 'un_comtrade_baseline_v1',
        referenceYear: Number(COMTRADE_MONTHLY_PERIOD.slice(0, 4)),
        referencePeriod: COMTRADE_MONTHLY_PERIOD,
        ...coverage,
        shareBasis: 'comparable_reporters',
      },
      recommendations,
      generatedAt: new Date().toISOString(),
    };
  }
}
