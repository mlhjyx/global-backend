import { canonicalDigest } from "../../model-runtime/context-engine";
import { BUILTIN_PACKS } from "./generated/builtin-pack-catalog";
import {
  BUILTIN_INDUSTRY_PACKS,
  getBuiltinIndustryPack,
  matchBuiltinIndustryPack,
  resolveIndustryInheritanceChain,
} from "./industries/builtin-industry-packs";
import {
  allMarketExcludedDirectoryHosts,
  allMarketGenericGeoTokens,
  allMarketLegalSuffixTokens,
  resolveMarketPack,
} from "./markets/market-pack-registry";
import {
  DEFAULT_BUYING_COMMITTEE_ROLES,
  DEFAULT_LEGAL_PAGE_PATHS,
  defaultD3OutreachPostureForCountry,
} from "./markets/tier0-iso3166-baseline";
import {
  defaultSynthesizedIndustryPackStore,
  slugifyIndustryName,
  type SynthesizedIndustryPackRecord,
  type SynthesizedIndustryPackStore,
} from "./cold-industry-synthesizer";
import { mergeComplianceRules, type ComplianceMergeResult } from "./pack-merge";
import type {
  GrowthMotionRule,
  IndustryRule,
  MarketBuyingCommitteeRoles,
  MarketD3OutreachPosture,
  MarketRule,
  PackManifest,
  PackType,
} from "./pack-manifest";
import { packMatchesSelectors } from "./strategy-brief";
import { verticalPackRegistry, type VerticalPackSnapshot } from "./vertical/vertical-pack.registry";

/**
 * 三轴正交知识包运行时解析器（Wave 3 支柱 6）：
 * 将 `Industry Pack（树状继承 + 冷门行业 DRAFT 自动合成） × Market Pack（Tier 0 195 国 / Tier 1 Top 30） × Playbook（Growth Motion / Compliance）`
 * 统一投影为五大运行时（ICP / QueryPlan / L1 Fit / L2 Roles / Outreach）与 `domain-resolver.ts` 的确定性规则提示。
 */

export interface RuntimePackQuery {
  readonly industries?: readonly string[];
  readonly markets?: readonly string[];
  readonly motions?: readonly string[];
  readonly sellerOfferings?: readonly string[];
  readonly autoSynthesizeColdIndustry?: boolean;
  readonly extraPacks?: readonly PackManifest[];
  readonly verticalPackSnapshot?: VerticalPackSnapshot | null;
  readonly synthesizedStore?: SynthesizedIndustryPackStore;
}

export interface ResolvedPackRef {
  readonly packKey: string;
  readonly packType: PackType;
  readonly version: string;
  readonly tier?: 0 | 1;
  readonly lifecycle: "BUILTIN" | "DRAFT" | "VERIFIED";
}

export interface DomainResolutionHints {
  readonly excludedDirectoryHosts: readonly string[];
  readonly sldSuffixWords: readonly string[];
  readonly legalSuffixTokens: ReadonlySet<string>;
  readonly genericCompanyTokens: ReadonlySet<string>;
  readonly ccTlds: readonly string[];
  readonly countryLookupHint: string | null;
}

export interface ResolvedRuntimePacks {
  readonly markets: readonly MarketRule[];
  readonly primaryMarket: MarketRule | null;
  readonly industries: readonly IndustryRule[];
  readonly matchedCatalogIndustry: boolean;
  readonly synthesizedDraft: SynthesizedIndustryPackRecord | null;
  readonly playbooks: readonly GrowthMotionRule[];
  readonly compliance: ComplianceMergeResult;
  readonly packRefs: readonly ResolvedPackRef[];
  readonly icpHints: {
    readonly buyerRoles: readonly string[];
    readonly terminology: readonly string[];
    readonly peerExclusionHints: readonly string[];
    readonly certifications: readonly string[];
    readonly tradeFairs: readonly string[];
    readonly marketLanguages: readonly string[];
    readonly regulatoryNotes: readonly string[];
  };
  readonly queryPlanHints: {
    readonly industryQueryKeywords: readonly string[];
    readonly tradeFairs: readonly string[];
    readonly marketLanguages: readonly string[];
    readonly promptNote: string;
  };
  readonly l1FitHints: {
    readonly peerExclusionHints: readonly string[];
    readonly terminology: readonly string[];
    readonly certifications: readonly string[];
    readonly playbookGuidance: readonly string[];
    readonly hasActivePackContext: boolean;
  };
  readonly l2RoleHints: {
    readonly legalPagePaths: readonly string[];
    readonly buyingCommitteeRoles: MarketBuyingCommitteeRoles;
    readonly legalSuffixes: readonly string[];
    readonly vatTaxIdRegexes: readonly string[];
  };
  readonly outreachHints: {
    readonly countryCode: string;
    readonly primaryLanguage: string;
    readonly d3Posture: MarketD3OutreachPosture;
    readonly playbookGuardrails: readonly string[];
  };
  readonly digest: string;
}

function dedupeStrings(values: Iterable<string>, maxItems = 64): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const key = trimmed.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(trimmed);
    if (out.length >= maxItems) break;
  }
  return out;
}

function resolveMarketsFromInput(markets?: readonly string[]): {
  readonly rules: MarketRule[];
  readonly manifests: PackManifest[];
  readonly refs: ResolvedPackRef[];
} {
  const rules: MarketRule[] = [];
  const manifests: PackManifest[] = [];
  const refs: ResolvedPackRef[] = [];
  const seen = new Set<string>();
  for (const raw of markets ?? []) {
    const entry = resolveMarketPack(raw);
    if (!entry || seen.has(entry.countryCode)) continue;
    seen.add(entry.countryCode);
    rules.push(entry.rule);
    manifests.push(entry.manifest);
    refs.push({
      packKey: entry.manifest.packKey,
      packType: "market",
      version: entry.manifest.version,
      tier: entry.tier,
      lifecycle: "BUILTIN",
    });
  }
  return { rules, manifests, refs };
}

function industryParentSlug(manifest: PackManifest): string | null {
  if (manifest.parentPack !== undefined) {
    return manifest.parentPack === null ? null : manifest.parentPack.replace(/^industry\./u, "");
  }
  return (manifest.rules[0] as IndustryRule | undefined)?.parentIndustry ?? "general_b2b";
}

function industryRef(manifest: PackManifest, lifecycle: ResolvedPackRef["lifecycle"]): ResolvedPackRef {
  return { packKey: manifest.packKey, packType: "industry", version: manifest.version, lifecycle };
}

function resolveIndustriesFromInput(
  query: RuntimePackQuery,
  resolvedMarketCodes: readonly string[],
): {
  readonly rules: IndustryRule[];
  readonly manifests: PackManifest[];
  readonly refs: ResolvedPackRef[];
  readonly matchedCatalogIndustry: boolean;
  readonly synthesizedDraft: SynthesizedIndustryPackRecord | null;
  readonly selectedRule?: IndustryRule;
} {
  if (query.verticalPackSnapshot != null) {
    const { chain, rule } = verticalPackRegistry.runtime(query.verticalPackSnapshot);
    return {
      rules: [rule, ...chain.slice(0, -1).flatMap((manifest) => manifest.rules as readonly IndustryRule[])],
      manifests: [...chain],
      refs: chain.map((manifest) => industryRef(manifest, "BUILTIN")),
      matchedCatalogIndustry: true,
      synthesizedDraft: null,
      selectedRule: rule,
    };
  }

  const store = query.synthesizedStore ?? defaultSynthesizedIndustryPackStore;
  const extraBySlug = new Map<string, { readonly manifest: PackManifest; readonly parentSlug: string | null }>();
  for (const rec of store.list()) {
    extraBySlug.set(rec.slug, {
      manifest: rec.manifest,
      parentSlug: industryParentSlug(rec.manifest),
    });
  }
  for (const extra of query.extraPacks ?? []) {
    if (extra.packType !== "industry") continue;
    const slug = extra.packKey.replace(/^industry\./u, "");
    if (extra.vertical) throw new Error("Vertical industry packs require a registered snapshot");
    extraBySlug.set(slug, { manifest: extra, parentSlug: industryParentSlug(extra) });
  }

  const requested = (query.industries ?? []).map((item) => item.trim()).filter(Boolean);
  const manifests: PackManifest[] = [];
  const refs: ResolvedPackRef[] = [];
  const seenKeys = new Set<string>();
  let matchedCatalogIndustry = false;
  let synthesizedDraft: SynthesizedIndustryPackRecord | null = null;

  const pushChain = (leafSlug: string, leafLifecycle: "BUILTIN" | "DRAFT" | "VERIFIED"): void => {
    const chain = resolveIndustryInheritanceChain(leafSlug, extraBySlug);
    for (const manifest of chain) {
      if (seenKeys.has(manifest.packKey)) continue;
      seenKeys.add(manifest.packKey);
      manifests.push(manifest);
      const isLeaf = manifest.packKey === `industry.${leafSlug}`;
      refs.push(industryRef(manifest, isLeaf ? leafLifecycle : "BUILTIN"));
    }
  };

  for (const raw of requested) {
    const slugCandidate = slugifyIndustryName(raw);
    const stored = store.get(raw) ?? store.get(slugCandidate);
    if (stored) {
      matchedCatalogIndustry = true;
      pushChain(stored.slug, stored.lifecycle);
      if (stored.lifecycle === "DRAFT" && !synthesizedDraft) synthesizedDraft = stored;
      continue;
    }
    const explicitSlug = raw.toLowerCase().replace(/^industry\./u, "");
    if (extraBySlug.has(explicitSlug)) {
      matchedCatalogIndustry = true;
      pushChain(explicitSlug, "DRAFT");
      continue;
    }
    const builtin = getBuiltinIndustryPack(raw) ?? matchBuiltinIndustryPack(raw);
    if (builtin) {
      matchedCatalogIndustry = true;
      pushChain(builtin.slug, "BUILTIN");
      continue;
    }
    if (query.autoSynthesizeColdIndustry) {
      let draft: SynthesizedIndustryPackRecord;
      try {
        draft = store.upsertDraft({
          industryName: raw,
          targetMarkets: resolvedMarketCodes,
          motions: query.motions,
          sellerOfferings: query.sellerOfferings,
        });
      } catch {
        // 含 PII 或无法通过 schema 的输入不能生成草案。继承错误须由下方的解析直接拒绝。
        pushChain("general_b2b", "BUILTIN");
        continue;
      }
      extraBySlug.set(draft.slug, { manifest: draft.manifest, parentSlug: industryParentSlug(draft.manifest) });
      synthesizedDraft = draft;
      pushChain(draft.slug, draft.lifecycle);
    }
  }

  if (manifests.length === 0) {
    pushChain("general_b2b", "BUILTIN");
  }

  const rules = manifests.flatMap((manifest) => manifest.rules as readonly IndustryRule[]);
  return { rules, manifests, refs, matchedCatalogIndustry, synthesizedDraft };
}

function resolvePlaybooksAndCompliance(
  selectors: {
    readonly industries: readonly string[];
    readonly markets: readonly string[];
    readonly motions: readonly string[];
  },
  extraPacks: readonly PackManifest[],
): {
  readonly playbooks: GrowthMotionRule[];
  readonly compliance: ComplianceMergeResult;
  readonly refs: ResolvedPackRef[];
} {
  const candidates = [...BUILTIN_PACKS.map((record) => record.manifest), ...extraPacks].filter(
    (manifest) =>
      (manifest.packType === "growth_motion" || manifest.packType === "compliance") &&
      packMatchesSelectors(manifest, selectors),
  );
  const playbooks = candidates
    .filter((manifest) => manifest.packType === "growth_motion")
    .flatMap((manifest) => manifest.rules as readonly GrowthMotionRule[]);
  const compliance = mergeComplianceRules(candidates);
  const refs: ResolvedPackRef[] = candidates.map((manifest) => ({
    packKey: manifest.packKey,
    packType: manifest.packType,
    version: manifest.version,
    lifecycle: "BUILTIN",
  }));
  return { playbooks, compliance, refs };
}

function buildQueryPlanPromptNote(input: {
  readonly markets: readonly MarketRule[];
  readonly industries: readonly IndustryRule[];
  readonly queryKeywords: readonly string[];
  readonly tradeFairs: readonly string[];
}): string {
  const parts: string[] = [];
  if (input.markets.length > 0) {
    const marketSummary = input.markets
      .slice(0, 6)
      .map((m) => `${m.countryCode}(${m.localName}/${m.languages[0]})`)
      .join("、");
    parts.push(`目标市场 Pack：${marketSummary}`);
  }
  if (input.queryKeywords.length > 0) {
    parts.push(`行业 Pack 推荐检索词根：${input.queryKeywords.slice(0, 8).join("、")}`);
  }
  if (input.tradeFairs.length > 0) {
    parts.push(`关联展会线索参考：${input.tradeFairs.slice(0, 4).join("、")}`);
  }
  return parts.length > 0 ? `Pack 策略提示：${parts.join("；")}。` : "";
}

/** 统一解析三轴知识包并生成五大运行时的确定性投影。 */
export function resolveRuntimePacks(query: RuntimePackQuery = {}): ResolvedRuntimePacks {
  const marketRes = resolveMarketsFromInput(query.markets);
  const marketCodes = marketRes.rules.map((rule) => rule.countryCode);
  const industryRes = resolveIndustriesFromInput(query, marketCodes);

  const industrySlugs = industryRes.manifests.map((m) => m.packKey.replace(/^industry\./u, ""));
  const motions = dedupeStrings(query.motions ?? [], 10);
  const pbRes = resolvePlaybooksAndCompliance(
    { industries: industrySlugs, markets: marketCodes, motions },
    query.extraPacks ?? [],
  );

  const primaryMarket = marketRes.rules[0] ?? null;
  const marketLanguages = dedupeStrings(marketRes.rules.flatMap((m) => m.languages), 12);
  const buyerRoles = dedupeStrings(industryRes.rules.flatMap((r) => r.buyerRoles), 20);
  const terminology = dedupeStrings(industryRes.rules.flatMap((r) => r.terminology), 24);
  const peerExclusionHints = dedupeStrings(industryRes.rules.flatMap((r) => r.peerExclusionHints ?? []), 12);
  const certifications = dedupeStrings(industryRes.rules.flatMap((r) => r.certifications ?? []), 16);
  const tradeFairs = dedupeStrings(industryRes.rules.flatMap((r) => r.tradeFairs ?? []), 10);
  const industryQueryKeywords = dedupeStrings(
    (industryRes.selectedRule ? [industryRes.selectedRule] : industryRes.rules)
      .flatMap((r) => r.queryKeywords ?? r.terminology),
    16,
  );
  const regulatoryNotes = dedupeStrings(
    industryRes.rules.flatMap((r) => r.regulations.map((reg) => `[${reg.jurisdiction}] ${reg.note}`)),
    10,
  );
  const playbookGuidance = dedupeStrings(
    pbRes.playbooks.flatMap((rule) => rule.playbook.map((step) => `${step.step}：${step.guidance}`)),
    8,
  );
  const playbookGuardrails = dedupeStrings(
    pbRes.playbooks.flatMap((rule) => rule.guardrails),
    8,
  );

  const legalPagePaths = primaryMarket?.legalPagePaths ?? DEFAULT_LEGAL_PAGE_PATHS;
  const buyingCommitteeRoles = primaryMarket?.buyingCommitteeRoles ?? DEFAULT_BUYING_COMMITTEE_ROLES;
  const legalSuffixes = primaryMarket?.legalSuffixes ?? ["Ltd", "Limited", "LLC", "Inc", "Corp"];
  const vatTaxIdRegexes = primaryMarket?.vatTaxIdRegexes ?? [];
  const outreachCountry = primaryMarket?.countryCode ?? "OTHER";
  const d3Posture =
    primaryMarket?.d3OutreachPosture ?? defaultD3OutreachPostureForCountry(outreachCountry);

  const packRefs = [...marketRes.refs, ...industryRes.refs, ...pbRes.refs];
  const digest = canonicalDigest({
    packRefs,
    markets: marketCodes,
    industries: industrySlugs,
    motions,
    ...(query.verticalPackSnapshot != null ? { verticalPackSnapshot: query.verticalPackSnapshot } : {}),
  });

  return {
    markets: marketRes.rules,
    primaryMarket,
    industries: industryRes.rules,
    matchedCatalogIndustry: industryRes.matchedCatalogIndustry,
    synthesizedDraft: industryRes.synthesizedDraft,
    playbooks: pbRes.playbooks,
    compliance: pbRes.compliance,
    packRefs,
    icpHints: {
      buyerRoles,
      terminology,
      peerExclusionHints,
      certifications,
      tradeFairs,
      marketLanguages,
      regulatoryNotes,
    },
    queryPlanHints: {
      industryQueryKeywords,
      tradeFairs,
      marketLanguages,
      promptNote: buildQueryPlanPromptNote({
        markets: marketRes.rules,
        industries: industryRes.rules,
        queryKeywords: industryQueryKeywords,
        tradeFairs,
      }),
    },
    l1FitHints: {
      peerExclusionHints,
      terminology,
      certifications,
      playbookGuidance,
      hasActivePackContext:
        industryRes.matchedCatalogIndustry ||
        industryRes.synthesizedDraft !== null ||
        marketRes.rules.length > 0 ||
        pbRes.playbooks.length > 0,
    },
    l2RoleHints: {
      legalPagePaths,
      buyingCommitteeRoles,
      legalSuffixes,
      vatTaxIdRegexes,
    },
    outreachHints: {
      countryCode: outreachCountry,
      primaryLanguage: marketLanguages[0] ?? "en",
      d3Posture,
      playbookGuardrails,
    },
    digest,
  };
}

const CACHED_ALL_MARKET_EXCLUDED_HOSTS = allMarketExcludedDirectoryHosts();
const CACHED_ALL_MARKET_LEGAL_SUFFIX_TOKENS = allMarketLegalSuffixTokens();
const CACHED_ALL_MARKET_GENERIC_GEO_TOKENS = allMarketGenericGeoTokens();
const CACHED_ALL_INDUSTRY_EXCLUDED_HOSTS = dedupeStrings(
  BUILTIN_INDUSTRY_PACKS.flatMap((entry) =>
    (entry.manifest.rules as readonly IndustryRule[]).flatMap((r) => r.excludedDirectoryHosts ?? []),
  ),
  128,
);
const CACHED_ALL_INDUSTRY_SLD_WORDS = dedupeStrings(
  BUILTIN_INDUSTRY_PACKS.flatMap((entry) =>
    (entry.manifest.rules as readonly IndustryRule[]).flatMap((r) => r.domainSldKeywords ?? []),
  ),
  160,
).sort((a, b) => b.length - a.length);

/**
 * 为 `domain-resolver.ts` 声明式解析域名/国别/行业词表与目录黑名单（彻底消除光伏与 13 国硬编码）：
 *  - 当显式指定 `industries` 时，只取对应行业继承链（+冷门合成包）的 SLD 词根与目录黑名单；
 *  - 当未指定 `industries` 时，聚合内置行业包目录 + 全部 195 国 Market Pack 元数据以保持旧调用 100% 兼容。
 */
export function resolveDomainResolutionHints(input?: {
  readonly country?: string | null;
  readonly industries?: readonly string[];
  readonly synthesizedStore?: SynthesizedIndustryPackStore;
}): DomainResolutionHints {
  const market = resolveMarketPack(input?.country);
  const hasExplicitIndustry = (input?.industries ?? []).some((item) => item.trim().length > 0);

  let industryExcluded: readonly string[];
  let industrySldWords: readonly string[];

  if (hasExplicitIndustry) {
    const resolved = resolveRuntimePacks({
      industries: input?.industries,
      markets: input?.country ? [input.country] : undefined,
      synthesizedStore: input?.synthesizedStore,
    });
    industryExcluded = dedupeStrings(
      resolved.industries.flatMap((r) => r.excludedDirectoryHosts ?? []),
      64,
    );
    industrySldWords = dedupeStrings(
      resolved.industries.flatMap((r) => r.domainSldKeywords ?? []),
      128,
    ).sort((a, b) => b.length - a.length);
  } else {
    industryExcluded = CACHED_ALL_INDUSTRY_EXCLUDED_HOSTS;
    industrySldWords = CACHED_ALL_INDUSTRY_SLD_WORDS;
  }

  const excludedDirectoryHosts = dedupeStrings(
    [...CACHED_ALL_MARKET_EXCLUDED_HOSTS, ...industryExcluded],
    256,
  );
  const sldSuffixWords = dedupeStrings(
    [
      ...industrySldWords,
      ...(market?.rule.domainGenericTokens ?? []),
      ...CACHED_ALL_MARKET_GENERIC_GEO_TOKENS,
    ],
    256,
  ).sort((a, b) => b.length - a.length);

  const genericCompanyTokens = new Set<string>([
    "the", "and", "for", "von", "der", "die", "das", "und", "de", "del", "la", "le", "les",
    ...CACHED_ALL_MARKET_GENERIC_GEO_TOKENS,
    ...industrySldWords,
  ]);

  return {
    excludedDirectoryHosts,
    sldSuffixWords,
    legalSuffixTokens: CACHED_ALL_MARKET_LEGAL_SUFFIX_TOKENS,
    genericCompanyTokens,
    ccTlds: market?.rule.ccTlds ?? [],
    countryLookupHint: market?.rule.domainLookupHint ?? market?.rule.englishName ?? null,
  };
}
