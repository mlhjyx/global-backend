import { Prisma } from '@prisma/client';
import { publicEvidenceSourceUrl } from '../adapters/page-evidence-blocks';
import { isEligibleSellerOfferingUrl, isOfferingPage, sellerWebsiteUrlKey } from '../adapters/site-links';
import { revokedClaimSourceTextKey } from '../claim/profile-claim-drafts';
import { isUniqueOfferingStorageName, LEGACY_OFFERING_SCOPE } from './offering-identity';
import { readSelectionMarker, type OfferingSelectionMarker } from './offering-selection';
import { isSellerMarketplaceStoreUrl } from './seller-source-allowlist';
import { describeWebsiteIndustry } from './understanding-industry';
import {
  belongsToSite,
  DEEP_OFFERING_SOURCE,
  DEEP_UNDERSTANDING_SUPERSEDED_METHOD,
  DEEP_WEBSITE_SOURCE_PREFIX,
  FAST_OFFERING_SOURCE,
  FAST_WEBSITE_SOURCE_PREFIX,
  markUnderstandingStageCompleted,
  matchesStageRunWebsite,
  normalizeWebsiteUrl,
  parseDeepUnderstandingDelta,
  parseSupersededOfferings,
  SUPERSEDED_OFFERINGS_MAX_ITEMS,
  truncateSupersededOfferingEvidence,
  websiteAuthority,
  type DeepUnderstandingDelta,
  type SupersededOfferingSnapshot,
} from './understanding-state';
import { HOME_DRAFT_SOURCE_PREFIX, draftEvidenceId } from './understanding-website-draft';
import {
  hasReviewableWebsiteEvidence,
  hasReviewableWebsiteOfferingEvidence,
  type ExtractedWebsiteClaim,
} from './website-claim-evidence';
import {
  mergeWebsiteClaimsIntoOfferings,
  shouldPreferMergedWebsiteOffering,
} from './website-offering-merge';

export interface WebsiteClaimPage {
  url: string;
  claims: ExtractedWebsiteClaim[];
}

export interface DeepReplacementOffering {
  name: string;
  description?: string;
  attributes?: Record<string, unknown>;
  evidence?: string;
  confidence: number;
}

export interface DeepReplacementOfferingPage {
  url: string;
  offerings: DeepReplacementOffering[];
}

export interface DeepReplacementProfile {
  industry?: string;
  summary?: string;
  businessActivity?: string;
}

export interface ReplaceFastWebsiteArtifactsWithDeepInput {
  authority: {
    workspaceId: string;
    companyId: string;
    commandId: string;
    website: string;
  };
  claimPages: readonly WebsiteClaimPage[];
  offeringPages: readonly DeepReplacementOfferingPage[];
  /** 仅允许传入后台深度的当轮页面文本，严禁混入首屏快抽草稿。 */
  pageTexts?: readonly { url: string; text: string }[];
  mergeClaimsIntoOfferings?: boolean;
  guided?: boolean;
  /** 深度阶段实际成功完成事实抽取的页面 URL 集合（含结果为空的页）；缺省从 claimPages 推导。 */
  processedClaimPageUrls?: readonly string[];
  /** 深度阶段实际成功完成产品抽取的页面 URL 集合（含结果为空的页）；缺省从 offeringPages（合流开启时含 claimPages）推导。 */
  processedOfferingPageUrls?: readonly string[];
  /** 仅重试深度分析时关联的首屏草稿命令号；缺省自动从 understanding_stage_run (stage='fast', state='completed') 关联。 */
  fastCommandId?: string;
  /** 后台深度多页简介结果（缺失时回填；若当前档案仍为未修改的首屏快抽快照且非 ACTIVE/无 PENDING 建议则升级）。 */
  profile?: DeepReplacementProfile | null;
  /** 本轮首屏写入的 profile 快照，用于在不覆盖人工修改的前提下安全升级终稿简介。 */
  fastProfileSnapshot?: DeepReplacementProfile | null;
  /** 本次深度抽取实际作答模型名（如主模型或兜底模型），写入淘汰证明；不可硬编码。 */
  model?: string;
  partialPages?: number;
  similarity?: (a: string, b: string) => number;
  onConflict?: (claimId: string, rivalId: string, claimType: string) => Promise<void>;
  recordStageCompletion?: boolean;
}

export interface ReplaceFastWebsiteArtifactsWithDeepResult {
  delta: DeepUnderstandingDelta;
  supersededOfferings: SupersededOfferingSnapshot[];
  profileUpdated: boolean;
}

type WebsiteAuthority = { workspaceId: string; companyId: string; commandId?: string; website?: string };

const selectClaim = {
  id: true, type: true, statement: true, status: true, confidence: true, originKey: true, factKey: true,
  verificationProof: true,
  source: { select: { ingestKey: true, type: true, uri: true } },
  evidence: { select: { id: true, sourceUrl: true, snippet: true } },
} as const satisfies Prisma.ClaimSelect;
type KnownClaim = Prisma.ClaimGetPayload<{ select: typeof selectClaim }>;

const selectDeepClaim = {
  id: true,
  type: true,
  statement: true,
  status: true,
  confidence: true,
  version: true,
  verifiedBy: true,
  originKey: true,
  factKey: true,
  verificationProof: true,
  sourceId: true,
  source: { select: { id: true, type: true, uri: true, ingestKey: true } },
  evidence: { select: { id: true, sourceUrl: true, snippet: true } },
  documentClaimEvidence: { select: { id: true }, take: 1 },
} as const satisfies Prisma.ClaimSelect;
type DeepKnownClaim = Prisma.ClaimGetPayload<{ select: typeof selectDeepClaim }>;

/**
 * 终稿事实「原文一致」匹配键：仅做 Unicode NFC、大小写与首尾/连续空白折叠，
 * 绝不对数字、千分位、小数点、正负号、范围连字符、标准号冒号、单位或标点做归一化。
 */
export function exactClaimStatementKey(text: string): string {
  return text.normalize('NFC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

const factKey = exactClaimStatementKey;

/** 官网撤销匹配容许句尾与引文排版、独立普通单词首字母差异，保留型号和数值符号。 */
export function revokedClaimStatementKey(text: string): string {
  return revokedClaimSourceTextKey(text)
    .replace(/[!！]$/u, '')
    // 只消除独立短语外的成对排版符号，保留尺寸引号、数字分隔符和技术符号。
    .replace(/(?<!\S)(?:"([^"\n]+)"|“([^”\n]+)”|'([^'\n]+)'|\(([^()\n]+)\))(?=[,，]?\s|$)/gu,
      (original, double, curly, single, parens) => {
        const phrase = double ?? curly ?? single ?? parens;
        return /\p{L}/u.test(phrase) ? phrase : original;
      })
    .replace(/[,，](?=\s)/gu, '')
    .replace(/(?<![\p{L}\p{N}_+./-])(?:The|[A-Z][a-z]{3,})(?![\p{L}\p{N}_+./-])/gu,
      word => word.toLowerCase())
    .trimEnd();
}

function normalizeOfferingKey(name: string): string {
  return name.normalize('NFC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasNonEmptyAttrValue(value: unknown): boolean {
  if (value === undefined || value === null) return false;
  if (typeof value === 'string') return value.trim().length > 0;
  if (Array.isArray(value)) return value.length > 0;
  if (isPlainRecord(value)) return Object.keys(value).length > 0;
  return true;
}

function normalizePageUrlKey(rawUrl: string | null | undefined): string | null {
  if (!rawUrl) return null;
  const trimmed = rawUrl.trim();
  if (!trimmed) return null;
  const normalized = publicEvidenceSourceUrl(trimmed) ?? trimmed;
  try {
    return sellerWebsiteUrlKey(normalized);
  } catch {
    return normalized;
  }
}

function revokedWebsiteSourceKey(url: string): string | null {
  const store = isSellerMarketplaceStoreUrl(url);
  const authority = websiteAuthority(url);
  if (!store.isMarketplace || !authority) return authority;
  if (!store.validStore) return normalizeWebsiteUrl(url);

  const parsed = new URL(url);
  const host = parsed.hostname.replace(/^www\./u, '');
  if (host !== '1688.com' && host !== 'alibaba.com') return authority;
  // 平台公共主机只有显式带店铺标识的路径才按店铺归并。
  const segments = parsed.pathname.match(host === '1688.com'
    ? /^\/(winport|company)\/([^/]+)(?:\/|$)/iu
    : /^\/(company|supplier)\/([^/]+)(?:\/|$)/iu);
  if (!segments) return normalizeWebsiteUrl(url);
  const [, section, slug] = segments;
  return `${authority}/${section.toLowerCase()}/${slug.replace(/\.html?$/iu, '')}`;
}

function homepageClaim(claim: { source?: { ingestKey: string | null } | null }): boolean {
  return claim.source?.ingestKey?.startsWith(HOME_DRAFT_SOURCE_PREFIX) ?? false;
}

function websiteRevocationIndex(claims: readonly KnownClaim[]) {
  const statementsBySource = new Map<string, Set<string>>();
  const rejectedHomepageQuotes = new Map<string, Set<string>>();
  for (const claim of claims) {
    if (claim.status !== 'REVOKED' || claim.source?.type !== 'website') continue;
    const statement = revokedClaimStatementKey(claim.statement);
    const rejectedPlaceholder = homepageClaim(claim) && claim.confidence === null;
    const proof = claim.verificationProof;
    const originalType = isPlainRecord(proof) && typeof proof.originalWebsiteType === 'string'
      ? proof.originalWebsiteType : null;
    for (const url of [claim.source.uri, ...claim.evidence.map(ev => ev.sourceUrl)]) {
      const source = url && revokedWebsiteSourceKey(url);
      if (!source) continue;
      let statements = statementsBySource.get(source);
      if (!statements) statementsBySource.set(source, statements = new Set());
      statements.add(`${claim.type}:${statement}`);
      // 首页占位草稿尚未分类，同站其他页面可能为同一句话补上类别。
      if (rejectedPlaceholder) statements.add(`*:${statement}`);
      if (originalType) statements.add(`${originalType}:${statement}`);
    }
    if (!rejectedPlaceholder) continue;
    for (const { sourceUrl, snippet } of claim.evidence) {
      if (!sourceUrl || !snippet) continue;
      const source = revokedWebsiteSourceKey(sourceUrl);
      if (!source) continue;
      const key = `${source}:${normalizePageUrlKey(sourceUrl)}`;
      let quotes = rejectedHomepageQuotes.get(key);
      if (!quotes) rejectedHomepageQuotes.set(key, quotes = new Set());
      quotes.add(revokedClaimSourceTextKey(snippet));
    }
  }
  return (url: string, pageKey = normalizePageUrlKey(url)) => {
    const source = revokedWebsiteSourceKey(url);
    const statements = source ? statementsBySource.get(source) : undefined;
    const quotes = source ? rejectedHomepageQuotes.get(`${source}:${pageKey}`) : undefined;
    return (fact: ExtractedWebsiteClaim, snippet: string) => {
      const key = revokedClaimStatementKey(fact.statement);
      return statements?.has(`${fact.type}:${key}`) || statements?.has(`*:${key}`) ||
        quotes?.has(revokedClaimSourceTextKey(snippet));
    };
  };
}

function isNonWebsiteProtectedClaim(claim: DeepKnownClaim): boolean {
  if (claim.documentClaimEvidence.length > 0) return true;
  if (claim.source?.type === 'manual' || claim.source?.type === 'onboarding') return true;
  if (homepageClaim(claim)) return true;
  return false;
}

function isUntouchedFastDraftClaim(
  claim: DeepKnownClaim,
  fastPrefixes: readonly string[],
  conflictKeptClaimIds: ReadonlySet<string>,
): boolean {
  const ingestKey = claim.source?.ingestKey;
  if (!ingestKey || !fastPrefixes.some((prefix) => ingestKey.startsWith(prefix))) return false;
  if (claim.source?.type !== 'website') return false;
  if (claim.status !== 'NEEDS_REVIEW') return false;
  if (claim.verifiedBy !== null) return false;
  if (claim.originKey !== null || claim.factKey !== null) return false;
  if (claim.documentClaimEvidence.length > 0) return false;
  if (conflictKeptClaimIds.has(claim.id)) return false;
  return true;
}

function claimAllPagesProcessed(
  claim: DeepKnownClaim,
  processedClaimUrlKeys: ReadonlySet<string>,
): boolean {
  if (processedClaimUrlKeys.size === 0) return false;
  const evidenceUrls = claim.evidence
    .map((ev) => normalizePageUrlKey(ev.sourceUrl))
    .filter((key): key is string => Boolean(key));
  const candidateUrls =
    evidenceUrls.length > 0
      ? evidenceUrls
      : (() => {
          const fallback = normalizePageUrlKey(claim.source?.uri);
          return fallback ? [fallback] : [];
        })();
  if (candidateUrls.length === 0) return false;
  return candidateUrls.every((urlKey) => processedClaimUrlKeys.has(urlKey));
}

function zeroDelta(): DeepUnderstandingDelta {
  return {
    claimsAdded: 0,
    claimsUpdated: 0,
    claimsSuperseded: 0,
    offeringsAdded: 0,
    offeringsUpdated: 0,
    offeringsRemoved: 0,
  };
}

function buildDeepOfferingAttributes(
  existingAttributes: unknown,
  deepAttributes: Record<string, unknown> | undefined,
  marker: OfferingSelectionMarker | null,
): Prisma.InputJsonValue | typeof Prisma.DbNull {
  if (marker !== null) {
    // 已勾选/已标记产品按字段补全：保留所有已有非空规格字段，不整体覆盖。
    const base: Record<string, unknown> = isPlainRecord(existingAttributes)
      ? { ...existingAttributes }
      : {};
    delete base.retainedFromFastDraft;
    if (isPlainRecord(deepAttributes)) {
      for (const [key, value] of Object.entries(deepAttributes)) {
        if (key === 'selectedByUser' || key === 'selectedAt' || key === 'retainedFromFastDraft') {
          continue;
        }
        if (!hasNonEmptyAttrValue(value)) continue;
        if (!hasNonEmptyAttrValue(base[key])) {
          base[key] = value;
        }
      }
    }
    base.selectedByUser = marker.selectedByUser;
    if (marker.selectedAt !== undefined) {
      base.selectedAt = marker.selectedAt;
    } else {
      delete base.selectedAt;
    }
    return base as Prisma.InputJsonValue;
  }
  if (isPlainRecord(deepAttributes)) {
    return deepAttributes as Prisma.InputJsonValue;
  }
  return Prisma.DbNull;
}

function offeringRowPriority(row: { source: string | null; attributes: unknown }): number {
  if (row.source === 'manual' || row.source === 'onboarding' || row.source === 'seller_document') return 4;
  if (readSelectionMarker(row.attributes)?.selectedByUser === true) return 3;
  if (row.source === DEEP_OFFERING_SOURCE || row.source === null) return 2;
  if (row.source === FAST_OFFERING_SOURCE) return 1;
  return 0;
}

/** Call only inside the current-command tenant transaction, with its company row locked. */
export async function persistVersionedWebsiteClaims(
  tx: Prisma.TransactionClient,
  authority: WebsiteAuthority,
  pages: readonly WebsiteClaimPage[],
  options: {
    draft?: true;
    runId?: string;
    stage?: 'fast' | 'deep';
    onConflict?: (claimId: string, rivalId: string, claimType: string) => Promise<void>;
    similarity?: (a: string, b: string) => number;
  },
): Promise<{ created: number; citations: number }> {
  const companyId = authority.companyId;
  const workspaceId = authority.workspaceId;
  const draftKey = `${HOME_DRAFT_SOURCE_PREFIX}${authority.commandId}`;
  const currentDraft = await tx.knowledgeSource.findUnique({
    where: { companyId_ingestKey: { companyId, ingestKey: draftKey } },
    select: { id: true, citations: { select: { locator: true } } },
  });
  if (options.draft && currentDraft) {
    const ids = currentDraft.citations.flatMap(({ locator }) => draftEvidenceId(locator) ?? []);
    if (ids.length) {
      const citations = await tx.evidence.count({ where: { id: { in: ids }, claim: { companyId, status: { not: 'REVOKED' } } } });
      return { created: 0, citations };
    }
    // Pre-citation drafts attached the claims directly to this source.
    await tx.claim.updateMany({
      where: { sourceId: currentDraft.id, companyId, status: 'NEEDS_REVIEW', factKey: null,
        originKey: { not: null }, documentClaimEvidence: { none: {} } },
      data: { originKey: null },
    });
    const citations = await tx.evidence.count({ where: {
      claim: { sourceId: currentDraft.id, companyId, status: { not: 'REVOKED' } },
    } });
    return { created: 0, citations };
  }

  const currentEvidence = new Set(currentDraft?.citations.map(({ locator }) => draftEvidenceId(locator)));
  const existing = await tx.claim.findMany({
    where: { workspaceId, companyId },
    select: selectClaim,
    orderBy: { createdAt: 'asc' },
  });
  const known = existing.filter(claim => claim.status !== 'REVOKED');
  const revokedForPage = websiteRevocationIndex(existing);
  const rivalClaims = known.filter(claim => (claim.status === 'APPROVED' || claim.status === 'NEEDS_REVIEW') &&
    !(homepageClaim(claim) && claim.confidence === null) &&
    !claim.evidence.some(({ id }) => currentEvidence.has(id)));
  let created = 0;
  let citations = 0;
  let conflictBudget = 20;

  for (const page of pages) {
    const claims = page.claims.filter(claim => hasReviewableWebsiteEvidence(claim, undefined, {
      sourceUrl: page.url,
      website: authority.website,
    }));
    if (!claims.length) continue;
    const ingestKey = options.draft
      ? draftKey
      : options.stage === 'fast' && authority.commandId
        ? `${FAST_WEBSITE_SOURCE_PREFIX}${authority.commandId}:${page.url}`
        : options.stage === 'deep' && authority.commandId
          ? `${DEEP_WEBSITE_SOURCE_PREFIX}${authority.commandId}:${page.url}`
          : `${options.runId}:${page.url}`;
    const sourceStatus = !options.draft && options.stage === 'fast' ? 'PARSED_FAST' : 'PARSED';
    const where = { companyId_ingestKey: { companyId, ingestKey } };
    if (!options.draft && await tx.knowledgeSource.findUnique({ where, select: { id: true } })) continue;

    const isRevoked = revokedForPage(page.url);
    let sourceId: string | undefined;
    for (const fact of claims) {
      const snippet = fact.evidence.trim();
      if (isRevoked(fact, snippet)) continue;
      const sameQuote = (claim: KnownClaim) => claim.evidence.some(evidence =>
        evidence.sourceUrl === page.url && evidence.snippet && factKey(evidence.snippet) === factKey(snippet));
      const exact = known.filter(claim => factKey(claim.statement) === factKey(fact.statement));
      // 完整抽取只复用尚未提升（confidence === null）且处于待审的首页原句占位；
      // 已被第一条结构化主张提升的首页记录（confidence !== null）不再吞掉同原句的其它独立主张。
      const isUnpromotedHomepageDraft = (claim: KnownClaim) =>
        homepageClaim(claim) &&
        claim.confidence === null &&
        claim.status === 'NEEDS_REVIEW';
      const quoted = known.filter(claim => (options.draft || isUnpromotedHomepageDraft(claim)) && sameQuote(claim));
      const matches = [...exact, ...quoted];

      sourceId ??= (await tx.knowledgeSource.create({
        data: { workspaceId, companyId, uri: page.url, type: 'website', status: sourceStatus, ingestKey },
        select: { id: true },
      })).id;

      // EXPIRED 历史/淘汰记录不阻断未来合法同文事实落库。
      let claim = matches.find(row => row.status !== 'EXPIRED');
      if (!claim) {
        claim = await tx.claim.create({
          data: {
            workspaceId, companyId, sourceId, type: fact.type, statement: fact.statement,
            status: 'NEEDS_REVIEW', ...(options.draft ? {} : { confidence: fact.confidence }),
          },
          select: selectClaim,
        });
        known.push(claim);
        created++;
        if (!options.draft && options.onConflict && options.similarity && conflictBudget > 0) {
          const rival = rivalClaims.find(prior => prior.type === fact.type &&
            options.similarity!(prior.statement, fact.statement) >= 0.55);
          if (rival) {
            conflictBudget--;
            await options.onConflict(claim.id, rival.id, fact.type);
          }
        }
      } else if (homepageClaim(claim) && claim.status === 'NEEDS_REVIEW' &&
          (claim.originKey !== null || (!options.draft && claim.confidence === null))) {
        // Older unpublished checkpoints could carry an origin key. Clear it only
        // on website drafts with no typed fact or document evidence.
        const promote = !options.draft && claim.confidence === null;
        const patched = await tx.claim.updateMany({
          where: { id: claim.id, status: 'NEEDS_REVIEW', factKey: null, documentClaimEvidence: { none: {} } },
          data: {
            ...(claim.originKey !== null ? { originKey: null } : {}),
            ...(promote ? { statement: fact.statement, type: fact.type, confidence: fact.confidence } : {}),
          },
        });
        if (patched.count && promote) {
          claim.statement = fact.statement;
          claim.type = fact.type;
          claim.confidence = fact.confidence;
        }
      }

      const evidence = claim.evidence.find(row => row.sourceUrl === page.url &&
        row.snippet && factKey(row.snippet) === factKey(snippet)) ?? await tx.evidence.create({
        data: { workspaceId, claimId: claim.id, sourceUrl: page.url, snippet,
          ...(options.draft ? {} : { confidence: fact.confidence }), fetchedAt: new Date() },
        select: { id: true, sourceUrl: true, snippet: true },
      });
      if (!claim.evidence.some(row => row.id === evidence.id)) claim.evidence.push(evidence);
      if (options.draft && !currentEvidence.has(evidence.id)) {
        await tx.citation.create({ data: { workspaceId, sourceId, locator: `evidence:${evidence.id}` } });
        currentEvidence.add(evidence.id);
        citations++;
      }
    }
  }
  return { created, citations };
}

/**
 * 两段式后台深度终稿原子替换函数（设计 §3）：
 * 必须在已持有 `lockCompanyProfile` + `requireCurrentCommand(allowActive: true)` 的租户事务内调用。
 *
 * 铁律：任何人工动作（编辑、勾选、取消勾选、新增、待审建议、审批通过、审批驳回、确认激活）
 * 优先级永远高于模型终稿；终稿只替换本轮首屏快速抽取且至今未经人工触碰的草稿。
 */
export async function replaceFastWebsiteArtifactsWithDeep(
  tx: Prisma.TransactionClient,
  input: ReplaceFastWebsiteArtifactsWithDeepInput,
): Promise<ReplaceFastWebsiteArtifactsWithDeepResult> {
  const { workspaceId, companyId, commandId, website } = input.authority;

  // 活动重试幂等：同一 commandId 的 deep 阶段已落 completed，直接回读已提交结果。
  const existingRun = await tx.understandingStageRun.findUnique({
    where: { companyId_commandId_stage: { companyId, commandId, stage: 'deep' } },
    select: { state: true, delta: true, supersededOfferings: true },
  });
  if (existingRun?.state === 'completed') {
    return {
      delta: parseDeepUnderstandingDelta(existingRun.delta) ?? zeroDelta(),
      supersededOfferings: parseSupersededOfferings(existingRun.supersededOfferings),
      profileUpdated: false,
    };
  }

  const delta = zeroDelta();
  const supersededOfferings: SupersededOfferingSnapshot[] = [];
  let profileUpdated = false;

  // ── 1. CompanyProfile（ACTIVE 时仅允许回填原空字段、绝不改已有值；非 ACTIVE 且无 PENDING 建议时可安全升级未人工改动的快读简介，写入带版本与原值条件防并发覆盖）
  if (input.profile && (input.profile.industry?.trim() || input.profile.summary?.trim())) {
    const [current, pendingSuggestions] = await Promise.all([
      tx.companyProfile.findUnique({
        where: { id: companyId },
        select: { status: true, version: true, industry: true, industryCode: true, summary: true },
      }),
      tx.companyProfileSuggestion.findMany({
        where: { workspaceId, companyId, status: 'PENDING' },
        select: { patch: true },
      }),
    ]);

    if (current) {
      let hasPendingIndustry = false;
      let hasPendingSummary = false;
      for (const suggestion of pendingSuggestions) {
        if (!isPlainRecord(suggestion.patch)) continue;
        if (suggestion.patch.industry !== undefined || suggestion.patch.industryCode !== undefined) {
          hasPendingIndustry = true;
        }
        if (suggestion.patch.productDescription !== undefined || suggestion.patch.summary !== undefined) {
          hasPendingSummary = true;
        }
      }

      const canUpgradeExistingProfile = current.status !== 'ACTIVE';
      const fastIndustryWritten = input.fastProfileSnapshot?.industry?.trim()
        ? describeWebsiteIndustry(
            input.fastProfileSnapshot.industry,
            input.fastProfileSnapshot.businessActivity,
          )
        : undefined;
      const fastSummaryWritten = input.fastProfileSnapshot?.summary?.trim();

      const profilePatch: Prisma.CompanyProfileUpdateManyMutationInput = {};
      const updateWhere: Prisma.CompanyProfileWhereInput = {
        id: companyId,
        workspaceId,
        version: current.version,
      };
      let requiresNonActive = false;

      if (
        input.profile.industry?.trim() &&
        !current.industryCode?.trim() &&
        !hasPendingIndustry
      ) {
        const nextIndustry = describeWebsiteIndustry(
          input.profile.industry,
          input.profile.businessActivity,
        );
        const curIndustry = current.industry?.trim() ?? '';
        const untouchedFastIndustry =
          canUpgradeExistingProfile &&
          Boolean(fastIndustryWritten) &&
          curIndustry === fastIndustryWritten &&
          nextIndustry !== curIndustry;
        if (!curIndustry || untouchedFastIndustry) {
          profilePatch.industry = nextIndustry;
          updateWhere.industry = current.industry;
          if (curIndustry) requiresNonActive = true;
        }
      }
      if (
        input.profile.summary?.trim() &&
        !hasPendingSummary
      ) {
        const nextSummary = input.profile.summary.trim();
        const curSummary = current.summary?.trim() ?? '';
        const untouchedFastSummary =
          canUpgradeExistingProfile &&
          Boolean(fastSummaryWritten) &&
          curSummary === fastSummaryWritten &&
          nextSummary !== curSummary;
        if (!curSummary || untouchedFastSummary) {
          profilePatch.summary = nextSummary;
          updateWhere.summary = current.summary;
          if (curSummary) requiresNonActive = true;
        }
      }

      if (requiresNonActive) {
        updateWhere.status = { not: 'ACTIVE' };
      }

      // 仅实际修改了业务列才递增 version，并以 version + 原值条件防并发覆盖用户刚保存的内容。
      if (Object.keys(profilePatch).length > 0) {
        const updated = await tx.companyProfile.updateMany({
          where: updateWhere,
          data: {
            ...profilePatch,
            version: { increment: 1 },
          },
        });
        profileUpdated = updated.count > 0;
      }
    }
  }

  // ── 2. Offering 终稿合流与保护性替换（仅用当轮深度 claims + offerings + pageTexts）
  const claimsByUrlKey = new Map<string, ExtractedWebsiteClaim[]>();
  for (const claimPage of input.claimPages) {
    try {
      claimsByUrlKey.set(sellerWebsiteUrlKey(claimPage.url), claimPage.claims);
    } catch { /* ignore invalid URL */ }
  }
  const textByUrlKey = new Map<string, string>();
  for (const pageText of input.pageTexts ?? []) {
    try {
      textByUrlKey.set(sellerWebsiteUrlKey(pageText.url), pageText.text);
    } catch { /* ignore invalid URL */ }
  }

  const mergedDeepOfferings = new Map<string, DeepReplacementOffering & { sourceUrl: string }>();
  const seenOfferingPageKeys = new Set<string>();
  const mergeDeepOfferingPage = (url: string, rawOfferings: readonly DeepReplacementOffering[]) => {
    if (!isOfferingPage(url, website, input.guided ? isEligibleSellerOfferingUrl : undefined)) return;
    let urlKey = url;
    try { urlKey = sellerWebsiteUrlKey(url); } catch { /* fallback to raw url */ }
    seenOfferingPageKeys.add(urlKey);
    const pageClaims = input.mergeClaimsIntoOfferings ? claimsByUrlKey.get(urlKey) : undefined;
    const pageText = input.mergeClaimsIntoOfferings ? textByUrlKey.get(urlKey) : undefined;
    const effectiveOfferings =
      pageClaims?.length && pageText
        ? mergeWebsiteClaimsIntoOfferings({
            offerings: rawOfferings,
            claims: pageClaims,
            pageText,
            context: { sourceUrl: url, website },
          }).offerings
        : rawOfferings;
    for (const offering of effectiveOfferings) {
      if (isUniqueOfferingStorageName(offering.name)) continue;
      if (!hasReviewableWebsiteOfferingEvidence(offering, { sourceUrl: url, website })) continue;
      const key = normalizeOfferingKey(offering.name);
      if (!key) continue;
      const prior = mergedDeepOfferings.get(key);
      const candidate = { ...offering, sourceUrl: url };
      if (shouldPreferMergedWebsiteOffering(candidate, prior, website)) {
        mergedDeepOfferings.set(key, candidate);
      }
    }
  };

  for (const page of input.offeringPages) {
    mergeDeepOfferingPage(page.url, page.offerings);
  }
  if (input.mergeClaimsIntoOfferings) {
    for (const claimPage of input.claimPages) {
      let urlKey = claimPage.url;
      try { urlKey = sellerWebsiteUrlKey(claimPage.url); } catch { /* fallback to raw url */ }
      if (seenOfferingPageKeys.has(urlKey)) continue;
      mergeDeepOfferingPage(claimPage.url, []);
    }
  }

  const existingOfferings = await tx.offering.findMany({
    where: { companyId, ...LEGACY_OFFERING_SCOPE },
    select: {
      id: true,
      name: true,
      description: true,
      attributes: true,
      source: true,
      sourceUrl: true,
      evidence: true,
      confidence: true,
    },
    orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
  });

  const existingByExactName = new Map(existingOfferings.map((row) => [row.name, row]));
  const existingByNormName = new Map<string, (typeof existingOfferings)[number]>();
  for (const row of existingOfferings) {
    const key = normalizeOfferingKey(row.name);
    const prior = existingByNormName.get(key);
    if (!prior || offeringRowPriority(row) > offeringRowPriority(prior)) {
      existingByNormName.set(key, row);
    }
  }

  const processedOfferingUrlKeys = new Set<string>();
  const rawProcessedOfferingUrls = input.processedOfferingPageUrls ?? [
    ...input.offeringPages.map((p) => p.url),
    ...(input.mergeClaimsIntoOfferings ? input.claimPages.map((p) => p.url) : []),
  ];
  for (const url of rawProcessedOfferingUrls) {
    const key = normalizePageUrlKey(url);
    if (key) processedOfferingUrlKeys.add(key);
  }

  const matchedOfferingIds = new Set<string>();
  for (const deep of mergedDeepOfferings.values()) {
    const existing =
      existingByExactName.get(deep.name) ??
      existingByNormName.get(normalizeOfferingKey(deep.name));
    if (existing) {
      matchedOfferingIds.add(existing.id);
      // 白名单保护：仅 source === 'understanding_fast' 的首屏草稿允许被终稿升级/替换；
      // manual、onboarding、seller_document（画册）、历史官网（source 为 null 或 understanding）一律不改写来源、不清空描述和属性。
      if (existing.source !== FAST_OFFERING_SOURCE) {
        continue;
      }
      const marker = readSelectionMarker(existing.attributes);
      const nextAttributes = buildDeepOfferingAttributes(
        existing.attributes,
        deep.attributes,
        marker,
      );
      await tx.offering.update({
        where: { id: existing.id },
        data: {
          source: DEEP_OFFERING_SOURCE,
          description:
            marker !== null
              ? (deep.description ?? existing.description ?? null)
              : (deep.description ?? null),
          attributes: nextAttributes,
          sourceUrl: deep.sourceUrl,
          evidence:
            marker !== null
              ? (deep.evidence ?? existing.evidence ?? null)
              : (deep.evidence ?? null),
          confidence: deep.confidence,
        },
      });
      delta.offeringsUpdated += 1;
      continue;
    }

    await tx.offering.create({
      data: {
        workspaceId,
        companyId,
        name: deep.name,
        description: deep.description ?? null,
        attributes: isPlainRecord(deep.attributes)
          ? (deep.attributes as Prisma.InputJsonValue)
          : Prisma.DbNull,
        source: DEEP_OFFERING_SOURCE,
        sourceUrl: deep.sourceUrl,
        evidence: deep.evidence ?? null,
        confidence: deep.confidence,
      },
    });
    delta.offeringsAdded += 1;
  }

  const siteAuth = websiteAuthority(website);
  for (const existing of existingOfferings) {
    if (matchedOfferingIds.has(existing.id)) continue;
    if (existing.source !== FAST_OFFERING_SOURCE) continue;
    if (!belongsToSite(existing.sourceUrl, siteAuth)) continue;
    // 部分页失败保护（R4）：仅当该首屏产品所属页面在深度阶段实际成功处理过，才允许移除或标记保留。
    const offeringUrlKey = normalizePageUrlKey(existing.sourceUrl);
    if (!offeringUrlKey || !processedOfferingUrlKeys.has(offeringUrlKey)) continue;

    const marker = readSelectionMarker(existing.attributes);
    if (marker?.selectedByUser === true) {
      // 用户已勾选的首屏产品绝不删除，仅在 attributes 附 retainedFromFastDraft: true 供审计。
      const existingObj = isPlainRecord(existing.attributes) ? existing.attributes : {};
      if (existingObj.retainedFromFastDraft !== true) {
        await tx.offering.update({
          where: { id: existing.id },
          data: {
            attributes: {
              ...existingObj,
              selectedByUser: true,
              ...(marker.selectedAt !== undefined ? { selectedAt: marker.selectedAt } : {}),
              retainedFromFastDraft: true,
            } as Prisma.InputJsonValue,
          },
        });
      }
      continue;
    }

    await tx.offering.delete({ where: { id: existing.id } });
    delta.offeringsRemoved += 1;
    if (supersededOfferings.length < SUPERSEDED_OFFERINGS_MAX_ITEMS) {
      supersededOfferings.push({
        name: existing.name,
        sourceUrl: existing.sourceUrl ?? null,
        evidence: truncateSupersededOfferingEvidence(existing.evidence),
        reason: marker?.selectedByUser === false ? 'unselected_removed' : 'not_in_deep_final',
      });
    }
  }

  // ── 3. Claim 与 KnowledgeConflict 保护性替换
  // 关联首屏草稿命令号（R5）：除当前命令号与显式 fastCommandId 外，从 understanding_stage_run
  // 查出同站最近一次已完成的 fast 命令，支持「仅重试深度分析」生成新命令号后正确替换原首屏草稿。
  const fastCommandIds = new Set<string>([commandId]);
  if (input.fastCommandId) fastCommandIds.add(input.fastCommandId);
  const latestFastStageRun = await tx.understandingStageRun.findFirst({
    where: {
      workspaceId,
      companyId,
      stage: 'fast',
      state: 'completed',
    },
    orderBy: [{ startedAt: 'desc' }, { id: 'desc' }],
    select: { commandId: true, website: true },
  });
  if (latestFastStageRun && matchesStageRunWebsite(latestFastStageRun.website, website)) {
    fastCommandIds.add(latestFastStageRun.commandId);
  }
  const fastPrefixes = [...fastCommandIds].map((id) => `${FAST_WEBSITE_SOURCE_PREFIX}${id}:`);
  const deepPrefix = `${DEEP_WEBSITE_SOURCE_PREFIX}${commandId}:`;
  const homeDraftKeys = [...fastCommandIds].map((id) => `${HOME_DRAFT_SOURCE_PREFIX}${id}`);

  const [currentHomeDrafts, known, resolvedConflicts] = await Promise.all([
    tx.knowledgeSource.findMany({
      where: { companyId, ingestKey: { in: homeDraftKeys } },
      select: { id: true, citations: { select: { locator: true } } },
    }),
    tx.claim.findMany({
      where: { workspaceId, companyId },
      select: selectDeepClaim,
      orderBy: { createdAt: 'asc' },
    }),
    // 管理员在冲突裁决中明确选择保留的草稿视同人工动作，绝不淘汰（R3）。
    tx.knowledgeConflict.findMany({
      where: {
        workspaceId,
        companyId,
        status: 'RESOLVED',
        resolvedBy: { not: null },
        resolution: { in: ['kept_a', 'kept_b'] },
      },
      select: { claimAId: true, claimBId: true, resolution: true },
    }),
  ]);

  const conflictKeptClaimIds = new Set<string>();
  for (const conflict of resolvedConflicts) {
    if (conflict.resolution === 'kept_a') conflictKeptClaimIds.add(conflict.claimAId);
    else if (conflict.resolution === 'kept_b') conflictKeptClaimIds.add(conflict.claimBId);
  }

  const currentHomeEvidence = new Set(
    currentHomeDrafts.flatMap((draft) =>
      draft.citations.map(({ locator }) => draftEvidenceId(locator)),
    ),
  );

  const processedClaimUrlKeys = new Set<string>();
  for (const url of input.processedClaimPageUrls ?? input.claimPages.map((p) => p.url)) {
    const key = normalizePageUrlKey(url);
    if (key) processedClaimUrlKeys.add(key);
  }

  const filteredClaimPages: Array<{
    url: string;
    urlKey: string | null;
    claims: ExtractedWebsiteClaim[];
  }> = [];
  for (const page of input.claimPages) {
    const sourceUrl = publicEvidenceSourceUrl(page.url);
    if (!sourceUrl) continue;
    const validClaims = page.claims.filter((claim) =>
      hasReviewableWebsiteEvidence(claim, undefined, { sourceUrl, website }),
    );
    if (!validClaims.length) continue;
    filteredClaimPages.push({
      url: sourceUrl,
      urlKey: normalizePageUrlKey(sourceUrl),
      claims: validClaims,
    });
  }

  const untouchedFastDrafts = known.filter((claim) =>
    isUntouchedFastDraftClaim(claim, fastPrefixes, conflictKeptClaimIds),
  );
  const untouchedFastDraftIds = new Set(untouchedFastDrafts.map((claim) => claim.id));
  // 只有当首屏草稿的证据页全部落在深度已处理页集合内，才可能被本轮淘汰。
  const supersedableFastDraftIds = new Set(
    untouchedFastDrafts
      .filter((claim) => claimAllPagesProcessed(claim, processedClaimUrlKeys))
      .map((claim) => claim.id),
  );

  const revokedForPage = websiteRevocationIndex(known);

  const activeClaimRank = (claim: DeepKnownClaim): number => {
    if (claim.status === 'APPROVED') return 0;
    if (!untouchedFastDraftIds.has(claim.id)) return 1;
    return 2;
  };

  // 预匹配阶段（B1-7S 简化为纯原文一致匹配）：
  // - 终稿事实仅按 exactClaimStatementKey（大小写 + 首尾/连续空白，不做数字/单位/符号归一）匹配既有事实；
  // - 深度与首屏按同一站点、类别和原文口径检查撤销，兼容改类前的官网类别和驳回的首页原句；
  // - 其余未命中的未触碰首屏草稿在步骤 4 照常淘汰，终稿新建 NEEDS_REVIEW 并走原有 rivalClaims 冲突检测。
  const preMatchedByPageFact = new Map<string, DeepKnownClaim>();
  const blockedFactKeys = new Set<string>();
  const claimedFastDraftIds = new Set<string>();

  for (let pi = 0; pi < filteredClaimPages.length; pi += 1) {
    const page = filteredClaimPages[pi];
    const isRevoked = revokedForPage(page.url, page.urlKey);
    for (let fi = 0; fi < page.claims.length; fi += 1) {
      const fact = page.claims[fi];
      const mapKey = `${pi}:${fi}`;
      const snippet = fact.evidence?.trim() ?? '';
      if (!snippet || isRevoked(fact, snippet)) {
        blockedFactKeys.add(mapKey);
        continue;
      }
      const stmtKey = factKey(fact.statement);
      const activeExact = known.filter(
        (claim) =>
          (claim.status === 'APPROVED' || claim.status === 'NEEDS_REVIEW') &&
          factKey(claim.statement) === stmtKey,
      );
      if (activeExact.length > 0) {
        activeExact.sort((a, b) => activeClaimRank(a) - activeClaimRank(b));
        const chosen = activeExact[0];
        preMatchedByPageFact.set(mapKey, chosen);
        if (untouchedFastDraftIds.has(chosen.id)) {
          claimedFastDraftIds.add(chosen.id);
        }
      }
    }
  }

  // 冲突对照集排除本轮即将被淘汰的未命中首屏噪音草稿，保留已匹配升级、未处理页和人工裁决保留的事实。
  const rivalClaims = known.filter(
    (claim) =>
      (claim.status === 'APPROVED' || claim.status === 'NEEDS_REVIEW') &&
      !(homepageClaim(claim) && claim.confidence === null) &&
      !claim.evidence.some(({ id }) => currentHomeEvidence.has(id)) &&
      (!supersedableFastDraftIds.has(claim.id) || claimedFastDraftIds.has(claim.id)),
  );

  // 仅真正被保留或原地升级的首屏草稿留在 matchedFastClaimIds 中；被跨页去重合并的旧草稿会照常淘汰。
  const matchedFastClaimIds = new Set<string>();
  const upgradedFastClaimIds = new Set<string>();
  const resolvedDeepClaimsByExactKey = new Map<string, DeepKnownClaim>();
  const emittedConflictPairs = new Set<string>();
  let conflictBudget = 20;

  const registerResolvedDeepClaim = (claim: DeepKnownClaim) => {
    const exactK = factKey(claim.statement);
    if (!resolvedDeepClaimsByExactKey.has(exactK)) {
      resolvedDeepClaimsByExactKey.set(exactK, claim);
    }
  };

  const emitConflictIfAllowed = async (newClaimId: string, rivalId: string, claimType: string) => {
    if (!input.onConflict || conflictBudget <= 0 || newClaimId === rivalId) return;
    const pairKey = `${rivalId}:${newClaimId}`;
    if (emittedConflictPairs.has(pairKey)) return;
    emittedConflictPairs.add(pairKey);
    conflictBudget -= 1;
    await input.onConflict(newClaimId, rivalId, claimType);
  };

  for (let pi = 0; pi < filteredClaimPages.length; pi += 1) {
    const page = filteredClaimPages[pi];
    const ingestKey = `${deepPrefix}${page.url}`;
    let sourceId: string | undefined;
    const ensureDeepSourceId = async (): Promise<string> => {
      if (sourceId) return sourceId;
      const existingSource = await tx.knowledgeSource.findUnique({
        where: { companyId_ingestKey: { companyId, ingestKey } },
        select: { id: true },
      });
      if (existingSource) {
        sourceId = existingSource.id;
        return sourceId;
      }
      sourceId = (
        await tx.knowledgeSource.create({
          data: {
            workspaceId,
            companyId,
            uri: page.url,
            type: 'website',
            status: 'PARSED',
            ingestKey,
          },
          select: { id: true },
        })
      ).id;
      return sourceId;
    };

    for (let fi = 0; fi < page.claims.length; fi += 1) {
      const mapKey = `${pi}:${fi}`;
      if (blockedFactKeys.has(mapKey)) continue;
      const fact = page.claims[fi];
      const stmtKey = factKey(fact.statement);
      const snippet = fact.evidence?.trim() ?? '';
      if (!snippet) continue;
      const snippetKey = factKey(snippet);

      const preMatch = preMatchedByPageFact.get(mapKey);

      // 跨页相同终稿表述去重：若前页已将某条事实升为或新建为相同原文表述，本页直接把证据并到该条，
      // 不生成两条重复的 NEEDS_REVIEW。
      const alreadyResolvedSameFinal = resolvedDeepClaimsByExactKey.get(stmtKey);

      let claim: DeepKnownClaim | undefined;

      if (alreadyResolvedSameFinal) {
        claim = alreadyResolvedSameFinal;
      } else if (preMatch) {
        if (isNonWebsiteProtectedClaim(preMatch)) {
          // 非官网抽取事实（manual / onboarding / 画册 / s2-home-draft）100% 不动。
          continue;
        }
        // 原文一致命中已批准、人工保留或未触碰首屏草稿：直接绑定对应既有记录。
        claim = preMatch;
      }

      if (!claim) {
        const deepSourceId = await ensureDeepSourceId();
        claim = await tx.claim.create({
          data: {
            workspaceId,
            companyId,
            sourceId: deepSourceId,
            type: fact.type,
            statement: fact.statement,
            // 即便企业档案已激活为 ACTIVE，终稿新增事实仍一律落 NEEDS_REVIEW 待审。
            status: 'NEEDS_REVIEW',
            confidence: fact.confidence,
          },
          select: selectDeepClaim,
        });
        known.push(claim);
        registerResolvedDeepClaim(claim);
        delta.claimsAdded += 1;

        if (input.onConflict && input.similarity && conflictBudget > 0) {
          const rival = rivalClaims.find(
            (prior) =>
              prior.type === fact.type &&
              factKey(prior.statement) !== stmtKey &&
              input.similarity!(prior.statement, fact.statement) >= 0.55,
          );
          if (rival) {
            await emitConflictIfAllowed(claim.id, rival.id, fact.type);
          }
        }
      } else if (claim.status === 'APPROVED') {
        registerResolvedDeepClaim(claim);
      } else if (untouchedFastDraftIds.has(claim.id)) {
        matchedFastClaimIds.add(claim.id);
        if (!upgradedFastClaimIds.has(claim.id)) {
          const deepSourceId = await ensureDeepSourceId();
          // 原文一致命中未触碰首屏草稿：保持 claim.id、status='NEEDS_REVIEW'、原表述与 version 不变，
          // 仅将来源切换为终稿页并更新置信度。
          const updated = await tx.claim.updateMany({
            where: {
              id: claim.id,
              companyId,
              status: 'NEEDS_REVIEW',
              verifiedBy: null,
              documentClaimEvidence: { none: {} },
            },
            data: {
              sourceId: deepSourceId,
              confidence: fact.confidence,
            },
          });
          if (updated.count === 1) {
            claim.sourceId = deepSourceId;
            claim.confidence = fact.confidence;
            upgradedFastClaimIds.add(claim.id);
            delta.claimsUpdated += 1;
          }
        }
        registerResolvedDeepClaim(claim);
      } else {
        registerResolvedDeepClaim(claim);
      }

      const existingEvidence = claim.evidence.find(
        (ev) => ev.sourceUrl === page.url && ev.snippet && factKey(ev.snippet) === snippetKey,
      );
      if (!existingEvidence) {
        const createdEvidence = await tx.evidence.create({
          data: {
            workspaceId,
            claimId: claim.id,
            sourceUrl: page.url,
            snippet,
            confidence: fact.confidence,
            fetchedAt: new Date(),
          },
          select: { id: true, sourceUrl: true, snippet: true },
        });
        claim.evidence.push(createdEvidence);
      }
    }
  }

  // ── 4. 软归档被终稿淘汰的未触碰首屏草稿 + 自动关闭关联的未决假冲突 + 标记已处理的首屏源页
  const now = new Date();
  const nowIso = now.toISOString();
  // 记录调用方传入的实际作答模型名，绝不硬编码特定模型名。
  const modelName = input.model?.trim() || 'unknown';
  const supersededClaimIds: string[] = [];

  for (const claim of untouchedFastDrafts) {
    if (matchedFastClaimIds.has(claim.id)) continue;
    if (!supersedableFastDraftIds.has(claim.id)) continue;
    const res = await tx.claim.updateMany({
      where: {
        id: claim.id,
        companyId,
        status: 'NEEDS_REVIEW',
        verifiedBy: null,
        originKey: null,
        factKey: null,
        documentClaimEvidence: { none: {} },
      },
      data: {
        status: 'EXPIRED',
        verificationMethod: DEEP_UNDERSTANDING_SUPERSEDED_METHOD,
        verificationProof: {
          supersededAt: nowIso,
          commandId,
          model: modelName,
        } as Prisma.InputJsonValue,
      },
    });
    if (res.count === 1) {
      supersededClaimIds.push(claim.id);
      delta.claimsSuperseded += 1;
    }
  }

  if (supersededClaimIds.length > 0) {
    await tx.knowledgeConflict.updateMany({
      where: {
        workspaceId,
        companyId,
        status: 'OPEN',
        OR: [
          { claimAId: { in: supersededClaimIds } },
          { claimBId: { in: supersededClaimIds } },
        ],
      },
      data: {
        status: 'RESOLVED',
        resolution: 'superseded_by_deep',
        resolvedAt: now,
      },
    });
  }

  if (processedClaimUrlKeys.size > 0) {
    const fastSources = await tx.knowledgeSource.findMany({
      where: {
        workspaceId,
        companyId,
        type: 'website',
        status: 'PARSED_FAST',
        OR: fastPrefixes.map((prefix) => ({ ingestKey: { startsWith: prefix } })),
      },
      select: { id: true, uri: true },
    });
    const processedFastSourceIds = fastSources
      .filter((src) => {
        const key = normalizePageUrlKey(src.uri);
        return Boolean(key && processedClaimUrlKeys.has(key));
      })
      .map((src) => src.id);
    if (processedFastSourceIds.length > 0) {
      await tx.knowledgeSource.updateMany({
        where: { id: { in: processedFastSourceIds } },
        data: { status: 'SUPERSEDED_BY_DEEP' },
      });
    }
  }

  if (input.recordStageCompletion !== false) {
    await markUnderstandingStageCompleted(tx, {
      workspaceId,
      companyId,
      commandId,
      website,
      stage: 'deep',
      partialPages: input.partialPages ?? 0,
      delta,
      supersededOfferings,
      finishedAt: now,
    });
  }

  return {
    delta,
    supersededOfferings,
    profileUpdated,
  };
}
