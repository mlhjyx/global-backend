import { createHash } from "node:crypto";
import {
  packManifestDigest,
  validatePackManifest,
  type IndustryRule,
  type PackManifest,
} from "./pack-manifest";
import {
  getBuiltinIndustryPack,
  matchBuiltinIndustryPack,
  resolveIndustryInheritanceChain,
} from "./industries/builtin-industry-packs";
import { normalizeMarketCode, resolveMarketPack } from "./markets/market-pack-registry";

/**
 * 为冷门细分行业合成运行时草案。
 *
 * 硬边界（fail-closed）：
 *  1) 严禁自然人 PII（邮箱、国际电话、领英个人页 `/in/`、WhatsApp 个人链接）进入任何合成包；
 *  2) 自动继承最接近的父行业包 + 目标国家 Market Pack + 出海打法（Playbook）；
 *  3) 合成的草案必须通过 Pack v1 industry schema。
 */

export interface ColdIndustrySynthesisInput {
  readonly industryName: string;
  readonly parentIndustry?: string;
  readonly targetMarkets?: readonly string[];
  readonly motions?: readonly string[];
  readonly sellerOfferings?: readonly string[];
  readonly buyerRoles?: readonly string[];
  readonly terminology?: readonly string[];
  readonly peerExclusionHints?: readonly string[];
  readonly certifications?: readonly string[];
  readonly excludedDirectoryHosts?: readonly string[];
  readonly requestedBy?: string;
}

export interface SynthesizedIndustryPackRecord {
  readonly packKey: string;
  readonly slug: string;
  readonly industryName: string;
  readonly parentPackKey: string;
  readonly lifecycle: "DRAFT";
  readonly manifest: PackManifest;
  readonly content: string;
  readonly manifestDigest: string;
  readonly contentDigest: string;
  readonly synthesizedAt: string;
  readonly synthesizedBy: string;
}

export class ColdIndustrySynthesisError extends Error {
  constructor(
    readonly code:
      | "COLD_INDUSTRY_INVALID_INPUT"
      | "COLD_INDUSTRY_PII_REJECTED"
      | "COLD_INDUSTRY_SCHEMA_INVALID",
    message: string,
  ) {
    super(`${code}: ${message}`);
    this.name = "ColdIndustrySynthesisError";
  }
}

const PII_EMAIL_RE = /\b[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}\b/iu;
const PII_PHONE_RE = /(?:\+|00)[1-9][0-9\s().-]{7,18}/u;

function sha256(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

function parseCandidateUrl(token: string): URL | null {
  const cleaned = token.replace(/^[("'[<{\s]+|[)"'\]}>,.;:!\s]+$/gu, "");
  if (!cleaned || !cleaned.includes(".")) return null;
  try {
    return new URL(/^https?:\/\//iu.test(cleaned) ? cleaned : `https://${cleaned}`);
  } catch {
    return null;
  }
}

function detectContactUrlPii(value: string): "linkedin_person" | "whatsapp" | null {
  for (const token of value.split(/\s+/u)) {
    const parsed = parseCandidateUrl(token);
    if (!parsed) continue;
    const host = parsed.hostname.toLowerCase();
    const pathname = parsed.pathname.toLowerCase();
    if ((host === "linkedin.com" || host.endsWith(".linkedin.com")) && pathname.startsWith("/in/")) {
      return "linkedin_person";
    }
    if (
      host === "wa.me" ||
      host.endsWith(".wa.me") ||
      ((host === "api.whatsapp.com" || host === "web.whatsapp.com") && pathname.startsWith("/send"))
    ) {
      return "whatsapp";
    }
  }
  return null;
}

function assertZeroPiiText(label: string, value: string): void {
  if (PII_EMAIL_RE.test(value)) {
    throw new ColdIndustrySynthesisError("COLD_INDUSTRY_PII_REJECTED", `email detected in ${label}`);
  }
  if (PII_PHONE_RE.test(value)) {
    throw new ColdIndustrySynthesisError("COLD_INDUSTRY_PII_REJECTED", `phone number detected in ${label}`);
  }
  const contactUrlKind = detectContactUrlPii(value);
  if (contactUrlKind === "linkedin_person") {
    throw new ColdIndustrySynthesisError("COLD_INDUSTRY_PII_REJECTED", `personal LinkedIn URL detected in ${label}`);
  }
  if (contactUrlKind === "whatsapp") {
    throw new ColdIndustrySynthesisError("COLD_INDUSTRY_PII_REJECTED", `WhatsApp contact URL detected in ${label}`);
  }
}

export function assertZeroPiiInObject(value: unknown, path = "root"): void {
  if (typeof value === "string") {
    assertZeroPiiText(path, value);
    return;
  }
  if (Array.isArray(value)) {
    value.forEach((item, index) => assertZeroPiiInObject(item, `${path}[${index}]`));
    return;
  }
  if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
      assertZeroPiiInObject(nested, `${path}.${key}`);
    }
  }
}

export function slugifyIndustryName(raw: string): string {
  const ascii = raw
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "_")
    .replace(/^_+|_+$/gu, "")
    .replace(/_+/gu, "_");
  if (ascii.length >= 2) {
    const trimmed = ascii.slice(0, 60).replace(/_+$/u, "");
    return /^[a-z0-9]/u.test(trimmed) ? trimmed : `ind_${trimmed}`;
  }
  // 非拉丁文字行业名（如纯中文冷门细分行业）使用确定性短哈希 slug，确保 packKey 合法唯一。
  return `niche_${sha256(raw.trim().toLowerCase()).slice(0, 12)}`;
}

function dedupeStrings(values: Iterable<string>, maxItems = 30, maxLen = 120): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of values) {
    const clean = raw.trim().slice(0, maxLen);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= maxItems) break;
  }
  return out;
}

function inferParentIndustrySlug(input: ColdIndustrySynthesisInput): string {
  if (input.parentIndustry?.trim()) {
    const explicit = getBuiltinIndustryPack(input.parentIndustry);
    if (explicit) return explicit.slug;
  }
  const probe = [input.industryName, ...(input.sellerOfferings ?? []), ...(input.terminology ?? [])].join(" ");
  const matched = matchBuiltinIndustryPack(probe);
  if (matched) return matched.slug;
  if (/\b(?:energy|battery|power|hydrogen|wind|grid|thermal)\b|能源|电力|电池/iu.test(probe)) {
    return "clean_energy";
  }
  if (/\b(?:machine|valve|pump|sensor|motor|laser|cnc|robot|industrial|alloy|steel|equipment)\b|设备|机械|工业|仪器/iu.test(probe)) {
    return "industrial_manufacturing";
  }
  return "general_b2b";
}

function extractDomainSldTokens(values: readonly string[]): string[] {
  const tokens: string[] = [];
  for (const item of values) {
    const words = item
      .normalize("NFKD")
      .replace(/[\u0300-\u036f]/gu, "")
      .toLowerCase()
      .split(/[^a-z0-9]+/u)
      .filter((word) => word.length >= 4 && word.length <= 24);
    tokens.push(...words);
  }
  return dedupeStrings(tokens, 24, 60);
}

function buildSynthesizedRule(params: {
  readonly slug: string;
  readonly industryName: string;
  readonly parentSlug: string;
  readonly parentRules: readonly IndustryRule[];
  readonly effectiveMarkets: readonly string[];
  readonly input: ColdIndustrySynthesisInput;
}): IndustryRule {
  const { slug, industryName, parentSlug, parentRules, effectiveMarkets, input } = params;
  const marketRules = effectiveMarkets
    .map((code) => resolveMarketPack(code)?.rule)
    .filter((rule): rule is NonNullable<typeof rule> => rule !== undefined);
  const inheritedRoles = parentRules.flatMap((rule) => rule.buyerRoles);
  const marketRoles = marketRules.flatMap((rule) => [
    ...rule.buyingCommitteeRoles.sourcing.slice(0, 2),
    ...rule.buyingCommitteeRoles.technical.slice(0, 1),
    ...rule.buyingCommitteeRoles.executive.slice(0, 1),
  ]);
  const buyerRoles = dedupeStrings([...(input.buyerRoles ?? []), ...inheritedRoles, ...marketRoles], 16, 120);
  const terminology = dedupeStrings(
    [industryName, ...(input.terminology ?? []), ...(input.sellerOfferings ?? []), ...parentRules.flatMap((rule) => rule.terminology)],
    24,
    120,
  );
  const peerExclusionHints = dedupeStrings(
    [
      ...(input.peerExclusionHints ?? []),
      ...parentRules.flatMap((rule) => rule.peerExclusionHints ?? []),
      `排除与「${industryName}」同上游制造环节的直接竞争工厂（除非 ICP 明确要求 OEM 配套）`,
    ],
    12,
    200,
  );
  const domainSldKeywords = dedupeStrings(
    [
      ...extractDomainSldTokens([industryName, ...(input.terminology ?? []), ...(input.sellerOfferings ?? [])]),
      ...parentRules.flatMap((rule) => rule.domainSldKeywords ?? []),
    ],
    32,
    60,
  );
  const excludedDirectoryHosts = dedupeStrings(
    [...(input.excludedDirectoryHosts ?? []), ...parentRules.flatMap((rule) => rule.excludedDirectoryHosts ?? [])],
    20,
    120,
  );
  const certifications = dedupeStrings(
    [...(input.certifications ?? []), ...parentRules.flatMap((rule) => rule.certifications ?? [])],
    16,
    80,
  );
  const regulations = [
    ...parentRules.flatMap((rule) => rule.regulations).slice(0, 3),
    ...marketRules.slice(0, 4).map((market) => ({
      jurisdiction: market.countryCode,
      note: `${market.englishName} (${market.d3OutreachPosture.complianceTag})：遵守当地企业公示与 D3 外联合规护栏。`,
    })),
  ];
  const parentTaxonomy = parentRules.at(-1)?.taxonomy ?? { scheme: "ISIC Rev.4", codes: ["C", "G46"] };
  return {
    id: `${slug}-synthesized-rule`,
    parentIndustry: parentSlug,
    taxonomy: { scheme: parentTaxonomy.scheme, codes: [...parentTaxonomy.codes] },
    buyerRoles,
    terminology,
    regulations,
    peerExclusionHints,
    domainSldKeywords,
    excludedDirectoryHosts,
    queryKeywords: dedupeStrings([industryName, ...(input.terminology ?? []), ...(input.sellerOfferings ?? [])], 12, 120),
    certifications,
    tradeFairs: dedupeStrings(parentRules.flatMap((item) => item.tradeFairs ?? []), 8, 120),
  };
}

/**
 * 合成冷门细分行业 `DRAFT` 知识包：继承父行业 + 目标市场 + 出海打法，零 PII，全量通过 Pack v1 schema 校验。
 */
export function synthesizeColdIndustryDraftPack(
  input: ColdIndustrySynthesisInput,
): SynthesizedIndustryPackRecord {
  const industryName = input.industryName?.trim() ?? "";
  if (industryName.length < 2 || industryName.length > 120) {
    throw new ColdIndustrySynthesisError(
      "COLD_INDUSTRY_INVALID_INPUT",
      "industryName must be between 2 and 120 characters",
    );
  }
  assertZeroPiiInObject(input, "synthesisInput");

  const slug = slugifyIndustryName(industryName);
  const packKey = `industry.${slug}`;
  const parentSlug = inferParentIndustrySlug(input);
  const parentRules = resolveIndustryInheritanceChain(parentSlug).flatMap(
    (pack) => pack.rules as readonly IndustryRule[],
  );

  const marketCodes = dedupeStrings(
    (input.targetMarkets ?? [])
      .map((market) => normalizeMarketCode(market))
      .filter((code): code is string => code !== null),
    15,
    2,
  );
  const effectiveMarkets = marketCodes.length > 0 ? marketCodes : ["DE", "US"];
  const motions = dedupeStrings(input.motions ?? ["distributor_discovery"], 6, 80);
  const rule = buildSynthesizedRule({
    slug,
    industryName,
    parentSlug,
    parentRules,
    effectiveMarkets,
    input,
  });

  const manifest: PackManifest = {
    packKey,
    packType: "industry",
    version: "0.1.0",
    title: `${industryName} 冷门行业合成包 (DRAFT)`,
    description: `继承自 industry.${parentSlug} 与目标市场（${effectiveMarkets.join("/")}）的冷门细分行业声明式草案包（零 PII，待运营转正）。`,
    priorityClass: "industry",
    tags: {
      industries: [slug],
      markets: effectiveMarkets,
      motions,
    },
    owner: input.requestedBy?.trim() || "auto-synthesizer",
    license: "Proprietary",
    rules: [rule],
    sources: [
      {
        label: `Auto-synthesized DRAFT inheriting industry.${parentSlug} + markets [${effectiveMarkets.join(",")}]`,
        retrievedAt: new Date().toISOString().slice(0, 10),
      },
    ],
    exitPlan: "试跑验证高匹配与高回复后由运营在 /ops 转正为 VERIFIED；90 天未转正自动归档。",
  };

  assertZeroPiiInObject(manifest, "synthesizedManifest");
  const validationIssues = validatePackManifest(manifest, { packType: "industry", directory: slug });
  const errors = validationIssues.filter((issue) => issue.severity === "error");
  if (errors.length > 0) {
    throw new ColdIndustrySynthesisError(
      "COLD_INDUSTRY_SCHEMA_INVALID",
      errors.map((issue) => `${issue.code}: ${issue.message}`).join("; "),
    );
  }

  const content = [
    `# ${industryName}（DRAFT · 继承 industry.${parentSlug}）`,
    `- 目标市场：${effectiveMarkets.join(", ")}；打法：${motions.join(", ")}`,
    `- 核心术语：${rule.terminology.slice(0, 8).join(" / ")}`,
    `- 买家决策角色：${rule.buyerRoles.slice(0, 6).join(" / ")}`,
    `- 同行排除提示：${(rule.peerExclusionHints ?? []).slice(0, 3).join("；")}`,
  ]
    .join("\n")
    .slice(0, 2_000);
  assertZeroPiiText("synthesizedContent", content);

  return {
    packKey,
    slug,
    industryName,
    parentPackKey: `industry.${parentSlug}`,
    lifecycle: "DRAFT",
    manifest,
    content,
    manifestDigest: packManifestDigest(manifest),
    contentDigest: sha256(content),
    synthesizedAt: new Date().toISOString(),
    synthesizedBy: input.requestedBy?.trim() || "auto-synthesizer",
  };
}

export class SynthesizedIndustryPackStore {
  private readonly records = new Map<string, SynthesizedIndustryPackRecord>();

  list(): readonly SynthesizedIndustryPackRecord[] {
    return [...this.records.values()].sort((a, b) => a.packKey.localeCompare(b.packKey));
  }

  get(packKeyOrSlug: string): SynthesizedIndustryPackRecord | null {
    const key = packKeyOrSlug.startsWith("industry.") ? packKeyOrSlug : `industry.${packKeyOrSlug}`;
    return this.records.get(key.toLowerCase()) ?? null;
  }

  upsertDraft(input: ColdIndustrySynthesisInput): SynthesizedIndustryPackRecord {
    const record = synthesizeColdIndustryDraftPack(input);
    this.records.set(record.packKey, record);
    return record;
  }
}

export const defaultSynthesizedIndustryPackStore = new SynthesizedIndustryPackStore();
