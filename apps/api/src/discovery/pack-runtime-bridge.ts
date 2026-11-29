import {
  resolveDomainResolutionHints,
  resolveRuntimePacks,
  type DomainResolutionHints,
  type ResolvedRuntimePacks,
  type RuntimePackQuery,
} from "../skills/packs/runtime-pack-resolver";
import {
  listMarketPacks,
  normalizeMarketCode,
  resolveMarketPack,
  type MarketPackEntry,
} from "../skills/packs/markets/market-pack-registry";
import {
  defaultSynthesizedIndustryPackStore,
  synthesizeColdIndustryDraftPack,
  type ColdIndustrySynthesisInput,
  type SynthesizedIndustryPackRecord,
} from "../skills/packs/cold-industry-synthesizer";

/**
 * G16 模块边界稳定门面：把 `skills/packs` 的三轴运行时解析能力统一暴露给
 * `icp` / `discovery` / `enrichment` / `outreach` / `lead` 五大运行时，
 * 复用既有 `-> discovery -> skills` 模块边，零新增跨模块耦合。
 */
export {
  defaultSynthesizedIndustryPackStore,
  listMarketPacks,
  normalizeMarketCode,
  resolveDomainResolutionHints,
  resolveMarketPack,
  resolveRuntimePacks,
  synthesizeColdIndustryDraftPack,
  type ColdIndustrySynthesisInput,
  type DomainResolutionHints,
  type MarketPackEntry,
  type ResolvedRuntimePacks,
  type RuntimePackQuery,
  type SynthesizedIndustryPackRecord,
};

function formatRoleBooleanClause(roles: readonly string[]): string {
  return roles
    .slice(0, 5)
    .map((role) => {
      const clean = role.replace(/"/gu, "").trim();
      return /\s/u.test(clean) ? `"${clean}"` : clean;
    })
    .filter(Boolean)
    .join(" OR ");
}

export function resolveBuyingCommitteePackClauses(
  country?: string | null,
  industry?: string | null,
): { sourcing: string; technical: string; executive: string; tradeFairs: readonly string[] } {
  const cc = (country ?? "").trim().toUpperCase();
  const resolved = resolveRuntimePacks({
    markets: cc ? [cc] : [],
    industries: industry ? [industry] : [],
  });
  const roles = resolved.l2RoleHints.buyingCommitteeRoles;
  return {
    sourcing: formatRoleBooleanClause(roles.sourcing),
    technical: formatRoleBooleanClause(roles.technical),
    executive: formatRoleBooleanClause(roles.executive),
    tradeFairs: resolved.icpHints.tradeFairs,
  };
}

export type PackBuyingCommitteeTrackMatch = {
  readonly track: "sourcing" | "technical" | "executive" | "assistant";
  readonly priority: number;
  readonly label: string;
};

interface CompiledRoleTerm {
  readonly raw: string;
  readonly regex: RegExp | null;
}

const LATIN_SCRIPT_RE = /\p{Script=Latin}/u;

function escapeRegex(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&");
}

function compileRoleTerm(term: string): CompiledRoleTerm {
  const raw = term.trim().toLowerCase();
  if (LATIN_SCRIPT_RE.test(raw)) {
    return {
      raw,
      regex: new RegExp(`(?<![\\p{L}\\p{N}])${escapeRegex(raw)}(?![\\p{L}\\p{N}])`, "iu"),
    };
  }
  return { raw, regex: null };
}

function matchesCompiledRoleTerm(title: string, lowerTitle: string, compiled: CompiledRoleTerm): boolean {
  if (compiled.regex) return compiled.regex.test(title);
  return lowerTitle.includes(compiled.raw);
}

const TIER1_LOCALIZED_ROLE_INDEX: readonly (PackBuyingCommitteeTrackMatch & {
  readonly terms: readonly CompiledRoleTerm[];
})[] = Object.freeze(
  (() => {
    const tier1 = listMarketPacks({ tier: 1 }).map((entry) => entry.rule.buyingCommitteeRoles);
    const collect = (items: readonly string[]) => [
      ...new Set(items.map((item) => item.trim().toLowerCase()).filter((item) => item.length >= 2)),
    ].map(compileRoleTerm);
    return [
      { track: "sourcing" as const, priority: 1, label: "寻源/采购主轨", terms: collect(tier1.flatMap((r) => r.sourcing)) },
      { track: "technical" as const, priority: 2, label: "技术定标旁路轨", terms: collect(tier1.flatMap((r) => r.technical)) },
      { track: "executive" as const, priority: 3, label: "老板/高管直击轨", terms: collect(tier1.flatMap((r) => r.executive)) },
      { track: "assistant" as const, priority: 4, label: "助理/执行层破门轨", terms: collect(tier1.flatMap((r) => r.assistant ?? [])) },
    ];
  })(),
);

/** 通过 Market Pack 本地化决策委员会词表匹配非英语/非拉丁语种职位头衔。 */
export function matchMarketPackBuyingTrack(
  title: string,
  country?: string | null,
): PackBuyingCommitteeTrackMatch | null {
  const lowerTitle = title.toLowerCase();
  const market = resolveMarketPack(country);
  if (market) {
    const roles = market.rule.buyingCommitteeRoles;
    const buckets: Array<PackBuyingCommitteeTrackMatch & { terms: readonly string[] }> = [
      { track: "sourcing", priority: 1, label: "寻源/采购主轨", terms: roles.sourcing },
      { track: "technical", priority: 2, label: "技术定标旁路轨", terms: roles.technical },
      { track: "executive", priority: 3, label: "老板/高管直击轨", terms: roles.executive },
      { track: "assistant", priority: 4, label: "助理/执行层破门轨", terms: roles.assistant ?? [] },
    ];
    for (const bucket of buckets) {
      if (
        bucket.terms.some(
          (term) => term.length >= 2 && matchesCompiledRoleTerm(title, lowerTitle, compileRoleTerm(term)),
        )
      ) {
        return { track: bucket.track, priority: bucket.priority, label: bucket.label };
      }
    }
  }
  for (const bucket of TIER1_LOCALIZED_ROLE_INDEX) {
    if (
      bucket.terms.some(
        (compiled) => compiled.raw.length >= 4 && matchesCompiledRoleTerm(title, lowerTitle, compiled),
      )
    ) {
      return { track: bucket.track, priority: bucket.priority, label: bucket.label };
    }
  }
  return null;
}

/** 从 ICP 的 companyAttributes 提取活跃行业列表（供 L1 domain-resolver 与 PackResolver 使用）。 */
export function extractIndustriesFromIcpAttributes(companyAttributes: unknown): string[] {
  if (!companyAttributes || typeof companyAttributes !== "object" || Array.isArray(companyAttributes)) {
    return [];
  }
  const attrs = companyAttributes as Record<string, unknown>;
  const asList = (value: unknown): string[] => {
    if (typeof value === "string") return value.trim() ? [value.trim()] : [];
    if (Array.isArray(value)) {
      return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
    }
    return [];
  };
  const buyerSpec =
    attrs.buyer_spec && typeof attrs.buyer_spec === "object" && !Array.isArray(attrs.buyer_spec)
      ? (attrs.buyer_spec as Record<string, unknown>)
      : {};
  const sellerProfile =
    attrs.seller_profile && typeof attrs.seller_profile === "object" && !Array.isArray(attrs.seller_profile)
      ? (attrs.seller_profile as Record<string, unknown>)
      : {};
  return [
    ...new Set([
      ...asList(buyerSpec.industries),
      ...asList(sellerProfile.industry),
      ...asList(attrs.industry),
      ...asList(attrs.sub_industry),
    ]),
  ];
}
