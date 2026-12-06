import type { Prisma } from '@prisma/client';
import { buyerSegment } from '../discovery/buyer-segments';
import { canonicalDomain } from '../discovery/canonical-domain';
import type { PlanQueryShape } from '../discovery/icp-to-cpv';
import { SYSTEM_PLANNED_SOURCE_KEYS } from '../discovery/plan-query-sources';
import { hasProductTerm, productSearchAnchors, productTerms, readProductIntent, withProductIntent } from '../discovery/product-intent';
import { searchLanguageFor, searchableTerms } from '../discovery/search-localization';
import { inactiveRegisteredCompany } from '../discovery/streaming/qualification-evidence';
import { companyMatchesSuppression } from '../discovery/suppression-value';
import { SUGGESTION_MIN_SAMPLES } from './icp-feedback.service';

const MAX_ACCEPTED_SEEDS = 20;
const ACCEPTED_DECISION_LOOKBACK = 200;
const KEYWORD_SOURCES = new Set(['public_web', 'model_web_search', 'google_places']);

interface QueryFamilyFeedback {
  queryFamily: string;
  samples: number;
  qualityEma: number;
}

function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function domainCoveredBy(domain: string, blocked: string): boolean {
  return domain === blocked || domain.endsWith(`.${blocked}`);
}

export async function loadQueryPlanVerdictFeedback(
  tx: Prisma.TransactionClient,
  input: { workspaceId: string; icpId: string; sellerWebsite: string | null; companyAttributes: unknown },
): Promise<{ acceptedSeeds: string[]; families: QueryFamilyFeedback[] }> {
  const { workspaceId, icpId } = input;
  const [families, decisions] = await Promise.all([
    tx.icpQueryPerformance.findMany({
      where: { workspaceId, icpId, samples: { gte: SUGGESTION_MIN_SAMPLES } },
      select: { queryFamily: true, samples: true, qualityEma: true },
      orderBy: { queryFamily: 'asc' },
    }),
    tx.leadDecision.findMany({
      where: {
        workspaceId,
        action: 'accept',
        lead: {
          workspaceId,
          icpId,
          status: { notIn: ['REJECTED', 'SUPPRESSED'] },
          queue: { notIn: ['rejected', 'suppressed'] },
          canonicalCompany: {
            workspaceId,
            status: { not: 'SUPPRESSED' },
            domain: { not: null },
            legalLinks: {
              none: {
                workspaceId,
                status: 'auto',
                legalEntity: { status: { in: ['inactive', 'dormant', 'dissolved', 'liquidation'] } },
              },
            },
          },
        },
      },
      orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      take: ACCEPTED_DECISION_LOOKBACK,
      select: {
        id: true,
        lead: {
          select: {
            decisions: {
              where: { workspaceId },
              orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
              take: 1,
              select: { id: true },
            },
            canonicalCompany: { select: { domain: true, name: true, attributes: true } },
          },
        },
      },
    }),
  ]);
  if (!decisions.length) return { acceptedSeeds: [], families };

  const suppressions = await tx.suppressionRecord.findMany({
    where: { workspaceId, type: { in: ['domain', 'company_name'] }, revokedAt: null },
    select: { type: true, value: true },
  });
  const peer = record(record(input.companyAttributes).peer_exclusions);
  const excluded = productTerms(peer.excluded_domains)
    .map(canonicalDomain)
    .filter(domain => domain !== null);
  const seller = canonicalDomain(input.sellerWebsite);
  const seeds = new Set<string>();
  for (const decision of decisions) {
    if (decision.id !== decision.lead.decisions[0]?.id) continue;
    const company = decision.lead.canonicalCompany;
    const domain = canonicalDomain(company.domain);
    if (!domain || (seller && (domainCoveredBy(domain, seller) || domainCoveredBy(seller, domain)))) continue;
    if (excluded.some(blocked => domainCoveredBy(domain, blocked)) || companyMatchesSuppression(suppressions, company)) continue;
    // Package B persists these Companies House facts in ch_registry. Older rows may lack them.
    const registry = record(record(company.attributes).ch_registry);
    if (inactiveRegisteredCompany(company.attributes) || registry.last_accounts_type === 'dormant' ||
        registry.long_overdue_accounts === true) continue;
    seeds.add(domain);
    if (seeds.size >= MAX_ACCEPTED_SEEDS) break;
  }
  return { acceptedSeeds: [...seeds], families };
}

export function queryFamilyPlannerNote(families: readonly QueryFamilyFeedback[]): string | null {
  if (!families.length) return null;
  const lines = [...families]
    .sort((a, b) => b.qualityEma - a.qualityEma)
    .map(row => `- ${row.queryFamily}：接受率 ${(row.qualityEma * 100).toFixed(0)}%（样本 ${row.samples}）`);
  return [
    '历史判断反馈（按接受率加权；接受率低的来源少生成、高的多生成）：',
    ...lines,
  ].join('\n');
}

function providerKey(query: PlanQueryShape): string {
  return typeof query.filters.source_hint === 'string' ? query.filters.source_hint : '';
}

function familyKey(query: PlanQueryShape): string {
  // Both manual verdicts and outreach feedback aggregate by source class.
  return `source:${query.source_class}`;
}

function marketKey(query: PlanQueryShape): string {
  return JSON.stringify([query.filters.country ?? null, query.filters.region ?? null, query.filters.iso_country ?? null]);
}

function scopeKey(query: PlanQueryShape): string {
  return JSON.stringify([buyerSegment(query.filters.buyer_segment) ?? null, marketKey(query)]);
}

function canMove(query: PlanQueryShape): boolean {
  const key = providerKey(query);
  return key !== '' && !SYSTEM_PLANNED_SOURCE_KEYS.has(key);
}

function alternativeKeywords(template: PlanQueryShape, donor: PlanQueryShape, used: readonly PlanQueryShape[]): string[] | undefined {
  if (!KEYWORD_SOURCES.has(providerKey(template))) return undefined;
  const anchors = productSearchAnchors(template);
  const language = searchLanguageFor(template);
  const firstTerms = new Set(used.map(query => searchableTerms(query.keywords, language)[0]?.toLowerCase()));
  const terms = searchableTerms([...template.keywords, ...donor.keywords], language);
  const next = terms.find(term => !firstTerms.has(term.toLowerCase()) &&
    (anchors.length === 0 || hasProductTerm(term, anchors)));
  if (!next) return undefined;
  const keywords = [next, ...terms.filter(term => term !== next)].slice(0, 8);
  return Array.isArray(template.filters.search_product_categories)
    ? withProductIntent({ ...template, keywords }, readProductIntent(template.filters)).keywords
    : keywords;
}

/** Move at most one slot per market and buyer segment, retaining exploration and source limits. */
export function applyQueryFamilyFeedback(
  queries: PlanQueryShape[],
  families: readonly QueryFamilyFeedback[],
  sourceBudgets: Readonly<Record<string, number | undefined>>,
): PlanQueryShape[] {
  const known = new Map(families.filter(row => row.samples >= SUGGESTION_MIN_SAMPLES &&
    Number.isFinite(row.qualityEma) && row.qualityEma >= 0 && row.qualityEma <= 1)
    .map(row => [row.queryFamily, row]));
  if (!queries.length || known.size === 0) return queries;
  const next = [...queries];
  const scopes = new Map<string, number[]>();
  const providerCounts = new Map<string, number>();
  queries.forEach((query, index) => {
    const scope = scopeKey(query);
    const members = scopes.get(scope) ?? [];
    members.push(index);
    scopes.set(scope, members);
    const key = providerKey(query);
    providerCounts.set(key, (providerCounts.get(key) ?? 0) + 1);
  });

  const diagnostics = [];
  for (const members of scopes.values()) {
    const rows = members.map(index => queries[index]!);
    const counts = new Map<string, number>();
    for (const row of rows) {
      const family = familyKey(row);
      counts.set(family, (counts.get(family) ?? 0) + 1);
    }
    const sampled = [...known.values()].filter(row => counts.has(row.queryFamily))
      .sort((a, b) => b.qualityEma - a.qualityEma || a.queryFamily.localeCompare(b.queryFamily));
    const highest = sampled[0];
    const lowest = sampled.at(-1);
    let moved = false;
    if (highest && lowest && highest.qualityEma > lowest.qualityEma && (counts.get(lowest.queryFamily) ?? 0) > 1) {
      const donors = members.filter(index => index !== 0 && familyKey(queries[index]!) === lowest.queryFamily)
        .sort((a, b) => queries[b]!.priority - queries[a]!.priority || b - a);
      const recipients = rows.filter(query => familyKey(query) === highest.queryFamily && canMove(query));
      for (const index of donors) {
        const donor = queries[index]!;
        const donorProvider = providerKey(donor);
        if (!canMove(donor) || (providerCounts.get(donorProvider) ?? 0) <= 1) continue;
        for (const template of recipients) {
          const provider = providerKey(template);
          const count = providerCounts.get(provider) ?? 0;
          if (count >= (sourceBudgets[provider] ?? Infinity)) continue;
          const keywords = alternativeKeywords(template, donor, rows.filter(row => providerKey(row) === provider));
          if (!keywords) continue;
          // The market's one installer Places search stays on the original slot.
          const { buyer_segment_counts: _counts, installation_search: _installerSearch, ...filters } = template.filters;
          next[index] = {
            ...template, filters, keywords, priority: donor.priority,
            rationale: '依据本画像历史裁决增加该查询族的检索名额。',
          };
          providerCounts.set(donorProvider, (providerCounts.get(donorProvider) ?? 1) - 1);
          providerCounts.set(provider, count + 1);
          moved = true;
          break;
        }
        if (moved) break;
      }
    }
    const adjusted = new Map<string, number>();
    for (const index of members) {
      const key = familyKey(next[index]!);
      adjusted.set(key, (adjusted.get(key) ?? 0) + 1);
    }
    const first = rows[0]!;
    diagnostics.push({
      segment: buyerSegment(first.filters.buyer_segment) ?? null,
      country: first.filters.country ?? null,
      region: first.filters.region ?? null,
      families: [...counts].map(([family, original]) => ({
        family, original, adjusted: adjusted.get(family) ?? 0,
        samples: known.get(family)?.samples ?? null,
        qualityEma: known.get(family)?.qualityEma ?? null,
      })),
    });
  }
  const first = next[0]!;
  next[0] = {
    ...first,
    filters: { ...first.filters, query_family_feedback: { minSamples: SUGGESTION_MIN_SAMPLES, scopes: diagnostics } },
  };
  return next;
}
