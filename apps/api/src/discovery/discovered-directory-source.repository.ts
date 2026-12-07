import { ServiceUnavailableException } from '@nestjs/common';
import {
  Prisma,
  type DirectoryDiscoveryTopicState,
  type DiscoveredDirectorySource,
  type PrismaClient,
} from '@prisma/client';
import {
  assertExecutionBudgetPlatformWriterPrincipal,
  ScopedDatabasePrincipalError,
} from '../prisma/platform-writer.database';
import {
  canonicalizeDirectoryUrl,
  isCuratedDirectoryOrigin,
  normalizeDirectoryCountryIso,
  normalizeDirectoryTopicKey,
  qualityTierForScore,
  type DirectoryDiscoveryTopicStatus,
  type DiscoveredDirectoryFetchStatus,
  type DiscoveredDirectoryGateResult,
  type DiscoveredDirectoryJudgeMethod,
  type DiscoveredDirectoryOrigin,
  type DiscoveredDirectoryQualityTier,
  type DiscoveredDirectoryRobotsStatus,
  type DiscoveredDirectoryStructureKind,
} from './discovered-directory-source';
import { normalizeDomain } from './identity';

export const DISCOVERED_DIRECTORY_PLATFORM_WRITER_UNAVAILABLE =
  'DISCOVERED_DIRECTORY_PLATFORM_WRITER_UNAVAILABLE';

export type DiscoveredDirectoryReadDb = Pick<
  PrismaClient,
  'discoveredDirectorySource' | 'directoryDiscoveryTopicState'
>;

export type DiscoveredDirectoryWriteDb = Pick<
  PrismaClient,
  'discoveredDirectorySource' | 'directoryDiscoveryTopicState' | '$transaction' | '$queryRaw'
>;

export async function requireDiscoveredDirectoryPlatformWriter<
  T extends Pick<PrismaClient, '$queryRaw'>,
>(platformWriter: T | null | undefined): Promise<T> {
  if (!platformWriter) {
    throw new ServiceUnavailableException({
      error: {
        code: DISCOVERED_DIRECTORY_PLATFORM_WRITER_UNAVAILABLE,
        message:
          'Discovered directory writes require EXECUTION_BUDGET_PLATFORM_WRITER_DATABASE_URL',
      },
    });
  }
  try {
    await assertExecutionBudgetPlatformWriterPrincipal(
      platformWriter as unknown as PrismaClient,
      'DiscoveredDirectorySourceRepository',
    );
  } catch (error) {
    if (error instanceof ScopedDatabasePrincipalError) {
      throw new ServiceUnavailableException({
        error: {
          code: DISCOVERED_DIRECTORY_PLATFORM_WRITER_UNAVAILABLE,
          message:
            'Discovered directory writes require a valid execution_budget_platform_writer database principal',
        },
      });
    }
    throw error;
  }
  return platformWriter;
}

export interface ListActiveDirectorySourcesInput {
  readonly countries?: readonly string[];
  readonly minQualityScore?: number;
  readonly limit?: number;
}

/**
 * 新增或增量更新名录来源的入参：
 * - 命中已有行时严格按部分更新语义执行（仅写入调用方显式传入 !== undefined 的字段）；
 * - 运行期失败计数（consecutiveFailures / lastErrorCode）与消费反馈统计只能由状态/运行期写入方法更新，不通过本接口修改；
 * - 自动来源（origin 非 catalog_seed/curated_seed）不会覆盖人工种子的身份与治理字段。
 */
export interface UpsertDiscoveredDirectorySourceInput {
  readonly url: string;
  readonly slug?: string | null;
  readonly canonicalSourceId?: string | null;
  readonly aliasUrls?: readonly string[];
  readonly organizationName: string;
  readonly organizationAliases?: readonly string[];
  readonly selfRelatedDomains?: readonly string[];
  readonly countryIso: string;
  readonly region?: string | null;
  readonly language?: string | null;
  readonly internationalMembers?: boolean | null;
  readonly industryCodes?: readonly string[];
  readonly industryTags?: readonly string[];
  readonly buyerSegments?: readonly string[];
  readonly cardOverlay?: Prisma.InputJsonValue | null;
  readonly origin: DiscoveredDirectoryOrigin;
  readonly manuallyEdited?: boolean;
  readonly discoveredQuery?: string | null;
  readonly discoveredAt?: Date;
  readonly structureKind?: DiscoveredDirectoryStructureKind;
  readonly requiresRender?: boolean;
  readonly charsetHint?: string | null;
  readonly paginationHint?: Prisma.InputJsonValue | null;
  readonly qualityScore?: number;
  readonly qualityTier?: DiscoveredDirectoryQualityTier;
  readonly robotsStatus?: DiscoveredDirectoryRobotsStatus;
  readonly crawlDelayMs?: number;
  readonly lastHttpStatus?: number | null;
  readonly gateResult?: DiscoveredDirectoryGateResult | null;
  readonly gateReason?: string | null;
  readonly judgeMethod?: DiscoveredDirectoryJudgeMethod;
  readonly estimatedMembers?: number;
  readonly sampleCardsCount?: number;
  readonly websiteFillRate?: number;
  readonly contactFillRate?: number;
  readonly emailFillRate?: number;
  readonly phoneFillRate?: number;
  readonly addressFillRate?: number;
  readonly detailHasWebsite?: boolean | null;
  readonly detailHasContact?: boolean | null;
  readonly fetchStatus?: DiscoveredDirectoryFetchStatus;
  readonly tosUrl?: string | null;
  readonly auditNotes?: Prisma.InputJsonValue | null;
  readonly lastCheckedAt?: Date;
  readonly lastSuccessAt?: Date | null;
  readonly nextRefreshAt?: Date;
  readonly updateFetchUrl?: boolean;
  readonly allowOverrideOperatorSuspended?: boolean;
}

export interface UpdateDiscoveredDirectorySourceStatusInput {
  readonly fetchStatus?: DiscoveredDirectoryFetchStatus;
  readonly canonicalSourceId?: string | null;
  readonly qualityScore?: number;
  readonly qualityTier?: DiscoveredDirectoryQualityTier;
  readonly robotsStatus?: DiscoveredDirectoryRobotsStatus;
  readonly crawlDelayMs?: number;
  readonly lastHttpStatus?: number | null;
  readonly consecutiveFailures?: number;
  readonly lastErrorCode?: string | null;
  readonly lastCheckedAt?: Date;
  readonly lastSuccessAt?: Date | null;
  readonly nextRefreshAt?: Date;
  readonly manuallyEdited?: boolean;
  readonly allowOverrideOperatorSuspended?: boolean;
}

export interface UpsertDirectoryDiscoveryTopicStateInput {
  readonly countryIso: string;
  readonly topicKey: string;
  readonly activeSourcesCount: number;
  readonly lastExploredAt?: Date;
  readonly nextExploreAt?: Date;
  readonly lastStatus: DirectoryDiscoveryTopicStatus;
}

export interface DiscoveredDirectorySourceRepositoryOptions {
  /** 默认 true：所有写方法执行前校验 writer 是合法的 execution_budget_platform_writer 登录主体。 */
  readonly verifyWriterPrincipal?: boolean;
}

function normalizeStringList(values: readonly string[] | undefined): string[] {
  if (!values || values.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const trimmed = raw.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    out.push(trimmed);
  }
  return out;
}

function readJsonStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
}

function clampUnit(value: number | undefined, fallback = 0): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`DISCOVERED_DIRECTORY_RATE_OUT_OF_RANGE: ${value}`);
  }
  return value;
}

function clampQualityScore(value: number | undefined, fallback = 50): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value) || value < 0 || value > 100) {
    throw new Error(`DISCOVERED_DIRECTORY_QUALITY_SCORE_OUT_OF_RANGE: ${value}`);
  }
  return value;
}

function nullableJson(
  value: Prisma.InputJsonValue | null | undefined,
): Prisma.InputJsonValue | Prisma.NullableJsonNullValueInput | undefined {
  if (value === undefined) return undefined;
  return value === null ? Prisma.DbNull : value;
}

async function assertValidMirrorTarget(
  tx: Prisma.TransactionClient,
  sourceId: string | null,
  targetId: string,
): Promise<void> {
  if (sourceId && targetId === sourceId) {
    throw new Error('DISCOVERED_DIRECTORY_MIRROR_SELF_REFERENCE');
  }
  const target = await tx.discoveredDirectorySource.findUnique({
    where: { id: targetId },
    select: { id: true, canonicalSourceId: true },
  });
  if (!target) {
    throw new Error(`DISCOVERED_DIRECTORY_MIRROR_TARGET_NOT_FOUND: ${targetId}`);
  }
  if (target.canonicalSourceId !== null) {
    throw new Error('DISCOVERED_DIRECTORY_MIRROR_CHAIN_FORBIDDEN');
  }
  if (sourceId) {
    const incomingMirror = await tx.discoveredDirectorySource.findFirst({
      where: { canonicalSourceId: sourceId },
      select: { id: true },
    });
    if (incomingMirror) {
      throw new Error('DISCOVERED_DIRECTORY_MIRROR_CHAIN_FORBIDDEN');
    }
  }
}

/**
 * 平台级名录来源沉淀表与探索水位表的基础读写仓储层（严格读写分离）：
 * - `reader` 使用 app_user（或任意只读连接），仅执行 SELECT；
 * - `writer` 必须由调用方显式传入具备写权限的平台连接（execution_budget_platform_writer）；
 *   未传入或身份校验不通过时，所有写方法 fail-closed 拒写；
 * - 不提供物理 DELETE 方法（名录淘汰一律通过状态字段软淘汰）。
 */
export class DiscoveredDirectorySourceRepository {
  private readonly verifyWriterPrincipal: boolean;

  constructor(
    private readonly reader: DiscoveredDirectoryReadDb,
    private readonly writer?: DiscoveredDirectoryWriteDb | null,
    options: DiscoveredDirectorySourceRepositoryOptions = {},
  ) {
    this.verifyWriterPrincipal = options.verifyWriterPrincipal ?? true;
  }

  private async requireWriter(): Promise<DiscoveredDirectoryWriteDb> {
    if (!this.writer) {
      throw new Error('DISCOVERED_DIRECTORY_PLATFORM_WRITER_REQUIRED');
    }
    if (this.verifyWriterPrincipal) {
      await requireDiscoveredDirectoryPlatformWriter(this.writer);
    }
    return this.writer;
  }

  async findById(id: string): Promise<DiscoveredDirectorySource | null> {
    return this.reader.discoveredDirectorySource.findUnique({
      where: { id },
    });
  }

  async findBySlug(slug: string): Promise<DiscoveredDirectorySource | null> {
    const trimmed = slug.trim();
    if (!trimmed) return null;
    return this.reader.discoveredDirectorySource.findUnique({
      where: { slug: trimmed },
    });
  }

  async findByUrl(rawUrl: string): Promise<DiscoveredDirectorySource | null> {
    const canonical = canonicalizeDirectoryUrl(rawUrl);
    return this.reader.discoveredDirectorySource.findUnique({
      where: { urlSha256: canonical.urlSha256 },
    });
  }

  async findByCanonicalUrl(canonicalUrl: string): Promise<DiscoveredDirectorySource | null> {
    const trimmed = canonicalUrl.trim();
    if (!trimmed) return null;
    return this.reader.discoveredDirectorySource.findUnique({
      where: { canonicalUrl: trimmed },
    });
  }

  async listActiveByCountries(
    input: ListActiveDirectorySourcesInput = {},
  ): Promise<DiscoveredDirectorySource[]> {
    const countries = input.countries?.map(normalizeDirectoryCountryIso);
    const take =
      input.limit !== undefined
        ? Math.max(1, Math.min(500, Math.floor(input.limit)))
        : 200;
    return this.reader.discoveredDirectorySource.findMany({
      where: {
        fetchStatus: { in: ['ACTIVE', 'DEGRADED'] },
        ...(countries && countries.length > 0 ? { countryIso: { in: countries } } : {}),
        ...(input.minQualityScore !== undefined
          ? { qualityScore: { gte: clampQualityScore(input.minQualityScore, 0) } }
          : {}),
      },
      orderBy: [
        { qualityScore: 'desc' },
        { estimatedMembers: 'desc' },
        { canonicalUrl: 'asc' },
      ],
      take,
    });
  }

  async listByDomain(domainOrUrl: string): Promise<DiscoveredDirectorySource[]> {
    const normalized = normalizeDomain(domainOrUrl);
    if (!normalized) return [];
    return this.reader.discoveredDirectorySource.findMany({
      where: {
        OR: [{ domain: normalized }, { registrableDomain: normalized }],
      },
      orderBy: [{ qualityScore: 'desc' }, { canonicalUrl: 'asc' }],
    });
  }

  async listDueForRefresh(input?: {
    readonly now?: Date;
    readonly limit?: number;
  }): Promise<DiscoveredDirectorySource[]> {
    const now = input?.now ?? new Date();
    const take =
      input?.limit !== undefined
        ? Math.max(1, Math.min(200, Math.floor(input.limit)))
        : 30;
    return this.reader.discoveredDirectorySource.findMany({
      where: {
        fetchStatus: { in: ['ACTIVE', 'DEGRADED', 'COOLDOWN'] },
        nextRefreshAt: { lte: now },
      },
      orderBy: [{ nextRefreshAt: 'asc' }, { canonicalUrl: 'asc' }],
      take,
    });
  }

  async getTopicState(
    countryIso: string,
    topicKey: string,
  ): Promise<DirectoryDiscoveryTopicState | null> {
    return this.reader.directoryDiscoveryTopicState.findUnique({
      where: {
        countryIso_topicKey: {
          countryIso: normalizeDirectoryCountryIso(countryIso),
          topicKey: normalizeDirectoryTopicKey(topicKey),
        },
      },
    });
  }

  async upsertSource(
    input: UpsertDiscoveredDirectorySourceInput,
  ): Promise<DiscoveredDirectorySource> {
    const writer = await this.requireWriter();
    const canonical = canonicalizeDirectoryUrl(input.url);
    const countryIso = normalizeDirectoryCountryIso(input.countryIso);
    const organizationName = input.organizationName.trim();
    if (!organizationName || organizationName.length > 300) {
      throw new Error('DISCOVERED_DIRECTORY_ORGANIZATION_NAME_INVALID');
    }

    const validatedQualityScore =
      input.qualityScore !== undefined ? clampQualityScore(input.qualityScore) : undefined;
    const validatedWebsiteFill =
      input.websiteFillRate !== undefined ? clampUnit(input.websiteFillRate) : undefined;
    const validatedContactFill =
      input.contactFillRate !== undefined ? clampUnit(input.contactFillRate) : undefined;
    const validatedEmailFill =
      input.emailFillRate !== undefined ? clampUnit(input.emailFillRate) : undefined;
    const validatedPhoneFill =
      input.phoneFillRate !== undefined ? clampUnit(input.phoneFillRate) : undefined;
    const validatedAddressFill =
      input.addressFillRate !== undefined ? clampUnit(input.addressFillRate) : undefined;

    return writer.$transaction(async (tx) => {
      const existing = await tx.discoveredDirectorySource.findUnique({
        where: { urlSha256: canonical.urlSha256 },
      });

      if (!existing) {
        if (input.canonicalSourceId) {
          await assertValidMirrorTarget(tx, null, input.canonicalSourceId);
        }
        const initialScore = validatedQualityScore ?? 50;
        const initialTier = input.qualityTier ?? qualityTierForScore(initialScore);
        const createData: Prisma.DiscoveredDirectorySourceUncheckedCreateInput = {
          slug: input.slug ?? null,
          fetchUrl: canonical.fetchUrl,
          canonicalUrl: canonical.canonicalUrl,
          urlSha256: canonical.urlSha256,
          domain: canonical.domain,
          registrableDomain: canonical.registrableDomain,
          canonicalSourceId: input.canonicalSourceId ?? null,
          aliasUrls: normalizeStringList(input.aliasUrls),
          organizationName,
          organizationAliases: normalizeStringList(input.organizationAliases),
          selfRelatedDomains: normalizeStringList(input.selfRelatedDomains).map((d) =>
            d.toLowerCase().replace(/^(?:www\.)+/u, ''),
          ),
          countryIso,
          region: input.region ?? null,
          language: input.language ?? null,
          internationalMembers: input.internationalMembers ?? null,
          industryCodes: normalizeStringList(input.industryCodes),
          industryTags: normalizeStringList(input.industryTags),
          buyerSegments: normalizeStringList(input.buyerSegments),
          ...(input.cardOverlay !== undefined
            ? { cardOverlay: nullableJson(input.cardOverlay) }
            : {}),
          origin: input.origin,
          manuallyEdited: input.manuallyEdited ?? false,
          discoveredQuery: input.discoveredQuery ?? null,
          ...(input.discoveredAt ? { discoveredAt: input.discoveredAt } : {}),
          structureKind: input.structureKind ?? 'static_cards',
          requiresRender: input.requiresRender ?? false,
          charsetHint: input.charsetHint ?? null,
          ...(input.paginationHint !== undefined
            ? { paginationHint: nullableJson(input.paginationHint) }
            : {}),
          qualityScore: initialScore,
          qualityTier: initialTier,
          robotsStatus: input.robotsStatus ?? 'ALLOWS',
          crawlDelayMs: input.crawlDelayMs ?? 2000,
          lastHttpStatus: input.lastHttpStatus ?? null,
          gateResult: input.gateResult ?? null,
          gateReason: input.gateReason ?? null,
          judgeMethod: input.judgeMethod ?? 'dom_gate',
          estimatedMembers: input.estimatedMembers ?? 0,
          sampleCardsCount: input.sampleCardsCount ?? 0,
          websiteFillRate: validatedWebsiteFill ?? 0,
          contactFillRate: validatedContactFill ?? 0,
          emailFillRate: validatedEmailFill ?? 0,
          phoneFillRate: validatedPhoneFill ?? 0,
          addressFillRate: validatedAddressFill ?? 0,
          detailHasWebsite: input.detailHasWebsite ?? null,
          detailHasContact: input.detailHasContact ?? null,
          fetchStatus: input.fetchStatus ?? 'ACTIVE',
          tosUrl: input.tosUrl ?? null,
          ...(input.auditNotes !== undefined
            ? { auditNotes: nullableJson(input.auditNotes) }
            : {}),
          ...(input.lastCheckedAt ? { lastCheckedAt: input.lastCheckedAt } : {}),
          ...(input.lastSuccessAt !== undefined ? { lastSuccessAt: input.lastSuccessAt } : {}),
          ...(input.nextRefreshAt ? { nextRefreshAt: input.nextRefreshAt } : {}),
        };
        return tx.discoveredDirectorySource.create({ data: createData });
      }

      if (input.canonicalSourceId) {
        await assertValidMirrorTarget(tx, existing.id, input.canonicalSourceId);
      }

      // 已有行为人工种子且本次来自自动发现时，保护全部身份与治理字段不被覆盖（M1）。
      const protectCuratedFields =
        isCuratedDirectoryOrigin(existing.origin) && !isCuratedDirectoryOrigin(input.origin);
      const preserveSuspended =
        existing.fetchStatus === 'OPERATOR_SUSPENDED' &&
        !input.allowOverrideOperatorSuspended;

      const updateData: Prisma.DiscoveredDirectorySourceUncheckedUpdateInput = {};

      if (!protectCuratedFields) {
        updateData.organizationName = organizationName;
        updateData.countryIso = countryIso;
        if (input.slug !== undefined) updateData.slug = input.slug;
        if (input.updateFetchUrl && canonical.fetchUrl !== existing.fetchUrl) {
          updateData.fetchUrl = canonical.fetchUrl;
        }
        if (input.organizationAliases !== undefined) {
          updateData.organizationAliases = normalizeStringList(input.organizationAliases);
        }
        if (input.selfRelatedDomains !== undefined) {
          updateData.selfRelatedDomains = normalizeStringList(input.selfRelatedDomains).map((d) =>
            d.toLowerCase().replace(/^(?:www\.)+/u, ''),
          );
        }
        if (input.region !== undefined) updateData.region = input.region;
        if (input.language !== undefined) updateData.language = input.language;
        if (input.internationalMembers !== undefined) {
          updateData.internationalMembers = input.internationalMembers;
        }
        if (input.industryCodes !== undefined) {
          updateData.industryCodes = normalizeStringList(input.industryCodes);
        }
        if (input.industryTags !== undefined) {
          updateData.industryTags = normalizeStringList(input.industryTags);
        }
        if (input.buyerSegments !== undefined) {
          updateData.buyerSegments = normalizeStringList(input.buyerSegments);
        }
        if (input.cardOverlay !== undefined) {
          updateData.cardOverlay = nullableJson(input.cardOverlay);
        }
        if (input.tosUrl !== undefined) updateData.tosUrl = input.tosUrl;
        if (input.robotsStatus !== undefined) updateData.robotsStatus = input.robotsStatus;
        if (input.crawlDelayMs !== undefined) updateData.crawlDelayMs = input.crawlDelayMs;
        if (input.judgeMethod !== undefined) updateData.judgeMethod = input.judgeMethod;
        if (input.manuallyEdited !== undefined) updateData.manuallyEdited = input.manuallyEdited;
      }

      // 合并 aliasUrls：显式传入或变体 fetchUrl 归并时追加留痕（绝不丢失已有别名）。
      const existingAliases = readJsonStringArray(existing.aliasUrls);
      const incomingAliases = input.aliasUrls ? normalizeStringList(input.aliasUrls) : [];
      const variantAlias =
        canonical.fetchUrl !== existing.fetchUrl &&
        !existingAliases.includes(canonical.fetchUrl)
          ? [canonical.fetchUrl]
          : [];
      if (incomingAliases.length > 0 || variantAlias.length > 0) {
        const mergedAliases = normalizeStringList([
          ...existingAliases,
          ...incomingAliases,
          ...variantAlias,
        ]);
        if (
          mergedAliases.length !== existingAliases.length ||
          mergedAliases.some((item, idx) => item !== existingAliases[idx])
        ) {
          updateData.aliasUrls = mergedAliases;
        }
      }

      // 仅更新显式传入（!== undefined）的技术探测与质量指标；未传字段保持原样。
      if (input.canonicalSourceId !== undefined) {
        updateData.canonicalSourceId = input.canonicalSourceId;
      }
      if (input.discoveredQuery !== undefined && !protectCuratedFields) {
        updateData.discoveredQuery = input.discoveredQuery;
      }
      if (input.structureKind !== undefined) updateData.structureKind = input.structureKind;
      if (input.requiresRender !== undefined) updateData.requiresRender = input.requiresRender;
      if (input.charsetHint !== undefined) updateData.charsetHint = input.charsetHint;
      if (input.paginationHint !== undefined) {
        updateData.paginationHint = nullableJson(input.paginationHint);
      }
      if (validatedQualityScore !== undefined) {
        updateData.qualityScore = validatedQualityScore;
        updateData.qualityTier =
          input.qualityTier ?? qualityTierForScore(validatedQualityScore);
      } else if (input.qualityTier !== undefined) {
        updateData.qualityTier = input.qualityTier;
      }
      if (input.lastHttpStatus !== undefined) updateData.lastHttpStatus = input.lastHttpStatus;
      if (input.gateResult !== undefined) updateData.gateResult = input.gateResult;
      if (input.gateReason !== undefined) updateData.gateReason = input.gateReason;
      if (input.estimatedMembers !== undefined) {
        updateData.estimatedMembers = input.estimatedMembers;
      }
      if (input.sampleCardsCount !== undefined) {
        updateData.sampleCardsCount = input.sampleCardsCount;
      }
      if (validatedWebsiteFill !== undefined) updateData.websiteFillRate = validatedWebsiteFill;
      if (validatedContactFill !== undefined) updateData.contactFillRate = validatedContactFill;
      if (validatedEmailFill !== undefined) updateData.emailFillRate = validatedEmailFill;
      if (validatedPhoneFill !== undefined) updateData.phoneFillRate = validatedPhoneFill;
      if (validatedAddressFill !== undefined) updateData.addressFillRate = validatedAddressFill;
      if (input.detailHasWebsite !== undefined) {
        updateData.detailHasWebsite = input.detailHasWebsite;
      }
      if (input.detailHasContact !== undefined) {
        updateData.detailHasContact = input.detailHasContact;
      }
      if (input.auditNotes !== undefined) {
        updateData.auditNotes = nullableJson(input.auditNotes);
      }
      if (input.lastCheckedAt !== undefined) updateData.lastCheckedAt = input.lastCheckedAt;
      if (input.lastSuccessAt !== undefined) updateData.lastSuccessAt = input.lastSuccessAt;
      if (input.nextRefreshAt !== undefined) updateData.nextRefreshAt = input.nextRefreshAt;
      if (!preserveSuspended && input.fetchStatus !== undefined) {
        updateData.fetchStatus = input.fetchStatus;
      }

      if (Object.keys(updateData).length === 0) {
        return existing;
      }
      return tx.discoveredDirectorySource.update({
        where: { id: existing.id },
        data: updateData,
      });
    });
  }

  async updateStatus(
    id: string,
    patch: UpdateDiscoveredDirectorySourceStatusInput,
  ): Promise<DiscoveredDirectorySource> {
    const writer = await this.requireWriter();
    const qualityScore =
      patch.qualityScore !== undefined ? clampQualityScore(patch.qualityScore) : undefined;

    return writer.$transaction(async (tx) => {
      const current = await tx.discoveredDirectorySource.findUnique({
        where: { id },
        select: { id: true, fetchStatus: true },
      });
      if (!current) {
        throw new Error(`DISCOVERED_DIRECTORY_SOURCE_NOT_FOUND: ${id}`);
      }
      if (
        current.fetchStatus === 'OPERATOR_SUSPENDED' &&
        patch.fetchStatus !== undefined &&
        patch.fetchStatus !== 'OPERATOR_SUSPENDED' &&
        !patch.allowOverrideOperatorSuspended
      ) {
        throw new Error('DISCOVERED_DIRECTORY_OPERATOR_SUSPENDED');
      }
      if (patch.canonicalSourceId) {
        await assertValidMirrorTarget(tx, id, patch.canonicalSourceId);
      }

      return tx.discoveredDirectorySource.update({
        where: { id },
        data: {
          ...(patch.fetchStatus !== undefined ? { fetchStatus: patch.fetchStatus } : {}),
          ...(patch.canonicalSourceId !== undefined
            ? { canonicalSourceId: patch.canonicalSourceId }
            : {}),
          ...(qualityScore !== undefined ? { qualityScore } : {}),
          ...(patch.qualityTier !== undefined
            ? { qualityTier: patch.qualityTier }
            : qualityScore !== undefined
              ? { qualityTier: qualityTierForScore(qualityScore) }
              : {}),
          ...(patch.robotsStatus !== undefined ? { robotsStatus: patch.robotsStatus } : {}),
          ...(patch.crawlDelayMs !== undefined ? { crawlDelayMs: patch.crawlDelayMs } : {}),
          ...(patch.lastHttpStatus !== undefined
            ? { lastHttpStatus: patch.lastHttpStatus }
            : {}),
          ...(patch.consecutiveFailures !== undefined
            ? { consecutiveFailures: patch.consecutiveFailures }
            : {}),
          ...(patch.lastErrorCode !== undefined ? { lastErrorCode: patch.lastErrorCode } : {}),
          ...(patch.lastCheckedAt !== undefined ? { lastCheckedAt: patch.lastCheckedAt } : {}),
          ...(patch.lastSuccessAt !== undefined ? { lastSuccessAt: patch.lastSuccessAt } : {}),
          ...(patch.nextRefreshAt !== undefined ? { nextRefreshAt: patch.nextRefreshAt } : {}),
          ...(patch.manuallyEdited !== undefined
            ? { manuallyEdited: patch.manuallyEdited }
            : {}),
        },
      });
    });
  }

  async upsertTopicState(
    input: UpsertDirectoryDiscoveryTopicStateInput,
  ): Promise<DirectoryDiscoveryTopicState> {
    const writer = await this.requireWriter();
    const countryIso = normalizeDirectoryCountryIso(input.countryIso);
    const topicKey = normalizeDirectoryTopicKey(input.topicKey);
    if (!Number.isInteger(input.activeSourcesCount) || input.activeSourcesCount < 0) {
      throw new Error(
        `DISCOVERED_DIRECTORY_TOPIC_COUNT_INVALID: ${input.activeSourcesCount}`,
      );
    }
    const lastExploredAt = input.lastExploredAt ?? new Date();
    const nextExploreAt =
      input.nextExploreAt ?? new Date(lastExploredAt.getTime() + 14 * 86_400_000);
    return writer.directoryDiscoveryTopicState.upsert({
      where: {
        countryIso_topicKey: {
          countryIso,
          topicKey,
        },
      },
      create: {
        countryIso,
        topicKey,
        activeSourcesCount: input.activeSourcesCount,
        lastExploredAt,
        nextExploreAt,
        lastStatus: input.lastStatus,
      },
      update: {
        activeSourcesCount: input.activeSourcesCount,
        lastExploredAt,
        nextExploreAt,
        lastStatus: input.lastStatus,
      },
    });
  }
}
