import { Prisma, type PrismaClient } from '@prisma/client';
import {
  ASSOCIATION_DIRECTORY_CATALOG,
  type AssociationDirectoryCountryIso,
  type AssociationDirectoryEntry,
} from './association-directory-catalog';
import {
  canonicalizeDirectoryUrl,
  qualityTierForScore,
} from './discovered-directory-source';

/**
 * 人工审核种子初始质量分：保留为高可信种子（HIGH 下限 70），同时把各项 *_fill_rate
 * 如实保持为 0（未由自动探针实测），待后续探针或寻源 Run 消费后按实测指标重算。
 */
export const CATALOG_SEED_INITIAL_QUALITY_SCORE = 70;

const CATALOG_COUNTRY_DEFAULT_LANGUAGE: Readonly<
  Record<AssociationDirectoryCountryIso, string>
> = Object.freeze({
  DE: 'de',
  MY: 'en',
  GB: 'en',
  CA: 'en',
  BR: 'pt',
  NL: 'nl',
  TR: 'tr',
  AU: 'en',
  EU: 'en',
});

export type DiscoveredDirectorySeedDb = Pick<PrismaClient, 'discoveredDirectorySource'>;

export interface SeedDiscoveredDirectorySourcesResult {
  readonly total: number;
  readonly inserted: number;
  readonly updated: number;
  readonly skipped: number;
  readonly skippedUnchanged: number;
  readonly skippedManuallyEdited: number;
  readonly skippedConflicts: readonly string[];
}

interface CatalogIdentitySeedSpec {
  readonly slug: string;
  readonly fetchUrl: string;
  readonly canonicalUrl: string;
  readonly urlSha256: string;
  readonly domain: string;
  readonly registrableDomain: string;
  readonly organizationName: string;
  readonly organizationAliases: readonly string[];
  readonly selfRelatedDomains: readonly string[];
  readonly countryIso: string;
  readonly region: string;
  readonly language: string;
  readonly internationalMembers: boolean | null;
  readonly industryTags: readonly string[];
  readonly cardOverlay: { readonly kind: string; readonly review: string } | null;
  readonly tosUrl: string;
  readonly createInput: Prisma.DiscoveredDirectorySourceCreateManyInput;
}

function parseVerifiedAt(verifiedAt: string): Date {
  const iso = /^\d{4}-\d{2}-\d{2}$/u.test(verifiedAt)
    ? `${verifiedAt}T00:00:00.000Z`
    : verifiedAt;
  const parsed = new Date(iso);
  if (Number.isNaN(parsed.getTime())) {
    throw new Error(`CATALOG_SEED_VERIFIED_AT_INVALID: ${verifiedAt}`);
  }
  return parsed;
}

function normalizeDomainList(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  return [
    ...new Set(
      values.map((d) => d.trim().toLowerCase().replace(/^(?:www\.)+/u, '')).filter(Boolean),
    ),
  ];
}

function readStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

function stringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function jsonValuesEqual(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null);
}

function buildCatalogSeedSpec(entry: AssociationDirectoryEntry): CatalogIdentitySeedSpec {
  const canonical = canonicalizeDirectoryUrl(entry.directoryUrl);
  const entryDomain = entry.domain.trim().toLowerCase().replace(/^(?:www\.)+/u, '');
  if (canonical.domain !== entryDomain) {
    throw new Error(
      `CATALOG_SEED_DOMAIN_MISMATCH: ${entry.slug} (${canonical.domain} !== ${entryDomain})`,
    );
  }
  const verifiedDate = parseVerifiedAt(entry.verifiedAt);
  const organizationAliases = [...entry.aliases];
  const selfRelatedDomains = normalizeDomainList(entry.selfRelatedDomains);
  const industryTags = [...entry.industryTags];
  const language = CATALOG_COUNTRY_DEFAULT_LANGUAGE[entry.countryIso];
  // M5: 照抄静态目录原值，未填即为 null，与现行单国回填语义保持一致。
  const internationalMembers = entry.internationalMembers ?? null;
  const cardOverlay = entry.cardOverlay
    ? { kind: entry.cardOverlay.kind, review: entry.cardOverlay.review }
    : null;

  const createInput: Prisma.DiscoveredDirectorySourceCreateManyInput = {
    slug: entry.slug,
    fetchUrl: canonical.fetchUrl,
    canonicalUrl: canonical.canonicalUrl,
    urlSha256: canonical.urlSha256,
    domain: canonical.domain,
    registrableDomain: canonical.registrableDomain,
    aliasUrls: [],
    organizationName: entry.name,
    organizationAliases,
    selfRelatedDomains,
    countryIso: entry.countryIso,
    region: entry.region,
    language,
    internationalMembers,
    industryCodes: [],
    industryTags,
    buyerSegments: [],
    ...(cardOverlay ? { cardOverlay } : {}),
    origin: 'catalog_seed',
    manuallyEdited: false,
    discoveredQuery: null,
    discoveredAt: verifiedDate,
    structureKind: 'static_cards',
    requiresRender: false,
    // S6: 未由自动探针实测的 HTTP 状态、字符集与抓取成功时间如实留空。
    charsetHint: null,
    qualityScore: CATALOG_SEED_INITIAL_QUALITY_SCORE,
    qualityTier: qualityTierForScore(CATALOG_SEED_INITIAL_QUALITY_SCORE),
    robotsStatus: entry.robotsStatus,
    crawlDelayMs: 2000,
    lastHttpStatus: null,
    gateResult: null,
    gateReason: null,
    judgeMethod: 'curated',
    estimatedMembers: entry.estimatedCompanies,
    sampleCardsCount: 0,
    websiteFillRate: 0,
    contactFillRate: 0,
    emailFillRate: 0,
    phoneFillRate: 0,
    addressFillRate: 0,
    detailHasWebsite: null,
    detailHasContact: null,
    runsConsumedCount: 0,
    acceptedRawTotal: 0,
    fitMatchTotal: 0,
    extractionYieldEma: null,
    zeroMatchStreak: 0,
    fetchStatus: 'ACTIVE',
    consecutiveFailures: 0,
    lastErrorCode: null,
    tosUrl: entry.tosUrl,
    auditNotes: {
      seedSource: 'ASSOCIATION_DIRECTORY_CATALOG',
      verifiedAt: entry.verifiedAt,
      license: entry.license,
      note: entry.note,
      fillRatesMeasured: false,
    },
    lastCheckedAt: verifiedDate,
    lastSuccessAt: null,
  };

  return {
    slug: entry.slug,
    fetchUrl: canonical.fetchUrl,
    canonicalUrl: canonical.canonicalUrl,
    urlSha256: canonical.urlSha256,
    domain: canonical.domain,
    registrableDomain: canonical.registrableDomain,
    organizationName: entry.name,
    organizationAliases,
    selfRelatedDomains,
    countryIso: entry.countryIso,
    region: entry.region,
    language,
    internationalMembers,
    industryTags,
    cardOverlay,
    tosUrl: entry.tosUrl,
    createInput,
  };
}

/**
 * 由静态 ASSOCIATION_DIRECTORY_CATALOG 派生全部初始种子行（确定性、零 PII）。
 */
export function buildCatalogDirectorySeedRows(): readonly Prisma.DiscoveredDirectorySourceCreateManyInput[] {
  return ASSOCIATION_DIRECTORY_CATALOG.map((entry) => buildCatalogSeedSpec(entry).createInput);
}

/**
 * 幂等同步 ASSOCIATION_DIRECTORY_CATALOG 种子行（origin = 'catalog_seed'）：
 * - 新条目插入；
 * - 已有 origin = 'catalog_seed' 且 manually_edited = false 的行：若静态目录的身份类字段发生变化，
 *   仅同步更新变化的身份类字段（旧 fetch_url 追加进 alias_urls 留痕），绝不动运行期指标、
 *   quality_score、robots_status、consecutive_failures 或 OPERATOR_SUSPENDED 状态；
 * - 已有行若标记 manually_edited = true 或非 catalog_seed 来源，一律跳过并在计数中显式汇报；
 * - 身份字段完全一致时跳过且不触发 UPDATE（重复执行逐字段完全一致）。
 */
export async function seedDiscoveredDirectorySources(
  db: DiscoveredDirectorySeedDb,
): Promise<SeedDiscoveredDirectorySourcesResult> {
  const specs = ASSOCIATION_DIRECTORY_CATALOG.map(buildCatalogSeedSpec);
  let inserted = 0;
  let updated = 0;
  let skippedUnchanged = 0;
  let skippedManuallyEdited = 0;
  const skippedConflicts: string[] = [];

  for (const spec of specs) {
    const existingBySlug = await db.discoveredDirectorySource.findUnique({
      where: { slug: spec.slug },
    });
    const existing =
      existingBySlug ??
      (await db.discoveredDirectorySource.findUnique({
        where: { urlSha256: spec.urlSha256 },
      }));

    if (!existing) {
      await db.discoveredDirectorySource.create({
        data: spec.createInput,
      });
      inserted += 1;
      continue;
    }

    if (existing.manuallyEdited) {
      skippedManuallyEdited += 1;
      continue;
    }

    if (existing.origin !== 'catalog_seed') {
      skippedConflicts.push(`${spec.slug}:non_catalog_origin(${existing.origin})`);
      continue;
    }

    // URL 发生变化时检查目标去重键是否已被其他行占用，避免冲突中断整批播种。
    if (existing.urlSha256 !== spec.urlSha256) {
      const collision = await db.discoveredDirectorySource.findFirst({
        where: {
          id: { not: existing.id },
          OR: [{ urlSha256: spec.urlSha256 }, { canonicalUrl: spec.canonicalUrl }],
        },
        select: { id: true, slug: true },
      });
      if (collision) {
        skippedConflicts.push(
          `${spec.slug}:url_conflict(${collision.slug ?? collision.id})`,
        );
        continue;
      }
    }

    const patch: Prisma.DiscoveredDirectorySourceUncheckedUpdateInput = {};
    if (existing.slug !== spec.slug) patch.slug = spec.slug;
    if (existing.fetchUrl !== spec.fetchUrl) {
      patch.fetchUrl = spec.fetchUrl;
      const existingAliases = readStringArray(existing.aliasUrls);
      if (existing.fetchUrl && !existingAliases.includes(existing.fetchUrl)) {
        patch.aliasUrls = [...existingAliases, existing.fetchUrl];
      }
    }
    if (existing.canonicalUrl !== spec.canonicalUrl) patch.canonicalUrl = spec.canonicalUrl;
    if (existing.urlSha256 !== spec.urlSha256) patch.urlSha256 = spec.urlSha256;
    if (existing.domain !== spec.domain) patch.domain = spec.domain;
    if (existing.registrableDomain !== spec.registrableDomain) {
      patch.registrableDomain = spec.registrableDomain;
    }
    if (existing.organizationName !== spec.organizationName) {
      patch.organizationName = spec.organizationName;
    }
    if (!stringArraysEqual(readStringArray(existing.organizationAliases), spec.organizationAliases)) {
      patch.organizationAliases = [...spec.organizationAliases];
    }
    if (!stringArraysEqual(readStringArray(existing.selfRelatedDomains), spec.selfRelatedDomains)) {
      patch.selfRelatedDomains = [...spec.selfRelatedDomains];
    }
    if (existing.countryIso !== spec.countryIso) patch.countryIso = spec.countryIso;
    if (existing.region !== spec.region) patch.region = spec.region;
    if (existing.language !== spec.language) patch.language = spec.language;
    if (existing.internationalMembers !== spec.internationalMembers) {
      patch.internationalMembers = spec.internationalMembers;
    }
    if (!stringArraysEqual(readStringArray(existing.industryTags), spec.industryTags)) {
      patch.industryTags = [...spec.industryTags];
    }
    if (!jsonValuesEqual(existing.cardOverlay, spec.cardOverlay)) {
      patch.cardOverlay = spec.cardOverlay === null ? Prisma.DbNull : spec.cardOverlay;
    }
    if (existing.tosUrl !== spec.tosUrl) patch.tosUrl = spec.tosUrl;

    if (Object.keys(patch).length === 0) {
      skippedUnchanged += 1;
      continue;
    }

    await db.discoveredDirectorySource.update({
      where: { id: existing.id },
      data: patch,
    });
    updated += 1;
  }

  const skipped = skippedUnchanged + skippedManuallyEdited + skippedConflicts.length;
  return {
    total: specs.length,
    inserted,
    updated,
    skipped,
    skippedUnchanged,
    skippedManuallyEdited,
    skippedConflicts,
  };
}
