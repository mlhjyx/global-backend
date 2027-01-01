import { LEGACY_OFFERING_SCOPE } from './offering-identity';
import { Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { hasValidDocumentClaimApprovalAudit, loadDocumentClaimBindingsInTransaction } from '../claim/document-claim-basis';
import { readStuckUnderstanding } from './understanding-recovery';
import { TemporalClient } from '../temporal/temporal.client';
import { PrismaService } from '../prisma/prisma.service';
import { RequestContext } from '../auth/request-context';
import { isExcludedUnderstandingPage } from '../adapters/site-links';
import { hasReviewableWebsiteOfferingEvidence } from './website-claim-evidence';
import { isNonManufacturingIndustry, suggestEquipmentIndustry } from './understanding-industry';
import { compileMarketCountryAliases, extractWebsiteMarkets, type MarketEvidence } from './understanding-markets';
import {
  classifySellerWebsiteChannel,
  type SellerWebsiteChannel,
} from './seller-source-allowlist';
import { evidenceBlocksEnabled } from '../adapters/page-evidence-blocks';
import { HOME_DRAFT_SOURCE_PREFIX, WEBSITE_PROGRESS_SOURCE_PREFIX, draftEvidenceId } from './understanding-website-draft';
import {
  belongsToSite,
  parseUnderstandingFailure,
  readLatestDeepStageRun,
  readUnderstandingState,
  toDeepAnalysisProjection,
  websiteAuthority,
  type DeepAnalysisProjection,
  type UnderstandingState,
} from './understanding-state';

/**
 * 理解预览（注册即建档第 1 步，2026-11-10）：读取理解状态和已落库的候选。
 * **只读**：超时后仅核验 Temporal 状态，不新增 AI Task、不抓取官网、不消费预算，
 * 因此不触 execution-authority 的封闭清单。
 *
 * 数据来源：
 * - 状态/失败：档案状态、失败标记和已受理的出箱命令
 * - 已分析页数：knowledge_source(type=website) 行数（有内容并被解析的页）
 * - 行业建议：profile.industry（extract_profile 回填的自由文本）→ term_alias 精确/子串归一到
 *   canonical_taxonomy(kind=industry)；归不上就只给原文，由客户从受控词表选。
 * - 产品建议：offering（理解抽取，带来源页 URL 与原文片段）
 * - 市场建议：从官网证据里的出口和销售语境识别国家及大区，附原句并排除总部所在国。
 */

export interface IndustryOption {
  code: string;
  labelEn: string;
  label: string;
  labels: Record<string, string>;
  parentCode: string | null;
  nace: string[];
}

export interface IndustrySuggestion {
  raw: string | null;
  code: string | null;
  label: string | null;
  labelEn: string | null;
  matched: boolean;
}

export interface UnderstandingPreviewDocumentParsedMeta {
  chunks?: number;
  mode?: 'priority_pages' | 'full';
  parsedPages?: number;
  totalPages?: number;
  fullParsePending?: boolean;
  tailParsePartial?: boolean;
  aiProductsCount?: number;
  aiClaimsCount?: number;
  visionUsed?: boolean;
}

export interface UnderstandingPreviewDocumentItem {
  id: string;
  filename: string;
  status: string;
  mime: string;
  chunkCount: number;
  parsedMeta?: UnderstandingPreviewDocumentParsedMeta | null;
  createdAt: string;
}

export interface UnderstandingPreviewDocumentClaim {
  claimId: string;
  type: string;
  statement: string;
  status: string;
  documentId: string | null;
  filename: string | null;
}

export interface UnderstandingPreviewDocumentsSummary {
  total: number;
  ready: number;
  processing: number;
  failed: number;
  items: UnderstandingPreviewDocumentItem[];
  extractedClaims: UnderstandingPreviewDocumentClaim[];
}

export interface UnderstandingPreview {
  companyId: string;
  name: string;
  website: string | null;
  websiteChannel: SellerWebsiteChannel | null;
  summary: string | null;
  status: string;
  state: UnderstandingState;
  failure: { stage: string; code: string } | null;
  deepAnalysis?: DeepAnalysisProjection;
  partial?: true;
  pagesAnalyzed: number;
  websiteDraft?: {
    quotes: { quote: string; sourceUrl: string }[];
    selected: number | null;
    fetched: number | null;
    withEvidence: number | null;
    unfinished: number | null;
  };
  industry: { raw: string | null; suggested: IndustrySuggestion; options: IndustryOption[] };
  products: { name: string; source: string | null; sourceUrl: string | null; evidence: string | null }[];
  markets: {
    code: string;
    name: string;
    labelEn: string;
    labels: Record<string, string>;
    evidence: string;
    sourceUrl: string | null;
  }[];
  marketRegions: ({ region: string } & MarketEvidence)[];
  documents: UnderstandingPreviewDocumentsSummary;
  updatedAt: string;
}

const CJK = /[㐀-鿿豈-﫿]/u;

function normalizeTerm(value: string): string {
  return value.normalize('NFC').toLowerCase().replace(/\s+/gu, ' ').trim();
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** Short Chinese aliases match only a complete segment; Latin ones need word boundaries. */
function industryAliasMention(text: string, alias: string): boolean {
  if (!alias) return false;
  if (CJK.test(alias)) {
    if (alias.length >= 4) return text.includes(alias);
    return text.split(/[\s\p{P}\p{S}]+/u).includes(alias);
  }
  if (alias.length < 4) return false;
  return new RegExp(`(?<![\\p{Script=Latin}\\p{N}])${escapeRegExp(alias)}(?![\\p{Script=Latin}\\p{N}])`, 'u').test(text);
}

function toOption(node: {
  code: string;
  labelEn: string;
  labels: unknown;
  parentCode: string | null;
  crosswalks: unknown;
}): IndustryOption {
  const labels = (node.labels as Record<string, string> | null) ?? {};
  const nace = ((node.crosswalks as { nace?: string[] } | null)?.nace ?? []).slice(0, 8);
  return {
    code: node.code,
    labelEn: node.labelEn,
    label: labels.zh ?? labels.de ?? node.labelEn,
    labels,
    parentCode: node.parentCode,
    nace,
  };
}

interface TaxonomyRow {
  code: string;
  labelEn: string;
  labels: unknown;
  parentCode: string | null;
  crosswalks: unknown;
}

interface AliasRow {
  term: string;
  code: string;
}

/**
 * 词表是 seed 出来的静态平台数据；前端每 4s 轮询一次预览，不缓存会把
 * ~1000 条国家别名反复拉取。60s 过期足够短，seed 变更最迟一分钟生效。
 */
const TAXONOMY_TTL_MS = 60_000;

@Injectable()
export class UnderstandingPreviewService {
  constructor(private readonly prisma: PrismaService, private readonly temporal: TemporalClient) {}

  private taxonomyCache:
    | {
        at: number;
        industryNodes: TaxonomyRow[];
        industryAliases: AliasRow[];
        countryAliases: ReturnType<typeof compileMarketCountryAliases>;
        countryNodes: TaxonomyRow[];
      }
    | null = null;

  async get(ctx: RequestContext, companyId: string): Promise<UnderstandingPreview> {
    return this.prisma.withWorkspace(
      ctx.workspaceId,
      async (tx) => {
        const company = await tx.companyProfile.findUnique({ where: { id: companyId } });
        if (!company || company.deletedAt) {
          throw new NotFoundException({
            error: { code: 'NOT_FOUND', message: 'company not found' },
          });
        }

        const [state, latestDeep, pageRows, taxonomy, offerings, claims] = await Promise.all([
          readUnderstandingState(tx, company),
          readLatestDeepStageRun(tx, company),
          tx.knowledgeSource.findMany({
            where: { companyId, type: 'website' },
            select: { uri: true },
            distinct: ['uri'],
          }),
          this.taxonomy(tx),
          tx.offering.findMany({
            where: { companyId, ...LEGACY_OFFERING_SCOPE },
            select: { name: true, source: true, sourceUrl: true, evidence: true },
            orderBy: { createdAt: 'asc' },
            take: 128,
          }),
          tx.claim.findMany({
            // S1a：理解预览只呈现官网同站有效溯源（排除已撤销及后台深度淘汰的 EXPIRED 草稿）；文档来源 Claim 显式排除。
            where: {
              companyId,
              status: { in: ['NEEDS_REVIEW', 'APPROVED'] },
              documentClaimEvidence: { none: {} },
            },
            select: {
              evidence: { select: { sourceUrl: true, snippet: true }, take: 4 },
            },
            orderBy: { createdAt: 'asc' },
            take: 200,
          }),
        ]);
        const recovery = await readStuckUnderstanding(tx, this.temporal, company);
        const { industryNodes, industryAliases } = taxonomy;
        // 换官网重试时旧站点的理解结果仍在库里（run 的落库数据不按站点清理）：
        // 只保留与当前官网同站的溯源，避免把 A 站的产品/市场混进 B 站的预览。
        const authority = websiteAuthority(company.website);

        // 重试会让同一页在不同 run 下各留一行（ingestKey=runId:url），按 URI 去重才是"已分析页数"。
        const pagesAnalyzed = pageRows.filter(
          (row) => Boolean(row.uri) && belongsToSite(row.uri, authority),
        ).length;
        const options = industryNodes.map(toOption);
        const suggested = this.suggestIndustry(
          company.industry,
          company.industryCode,
          options,
          industryAliases,
        );
        // Keep existing catalog entries from older runs while dropping news and known slogans.
        const products = offerings
          .filter((row) =>
            belongsToSite(row.sourceUrl, authority) &&
            (!row.sourceUrl || row.source === 'manual' || row.source === 'onboarding' ||
              (!isExcludedUnderstandingPage(row.sourceUrl) && hasReviewableWebsiteOfferingEvidence(
                { name: row.name, evidence: row.evidence ?? undefined },
                { sourceUrl: row.sourceUrl, website: company.website, companyName: company.name },
              ))),
          )
          .slice(0, 24)
          .map((row) => ({
            name: row.name,
            source: row.source,
            sourceUrl: row.sourceUrl,
            evidence: row.evidence,
          }));
        const { markets, marketRegions } = this.suggestMarkets(
          taxonomy.countryAliases,
          taxonomy.countryNodes,
          company.summary,
          claims.flatMap((claim) => claim.evidence.flatMap(({ sourceUrl, snippet }) =>
            authority && sourceUrl && snippet && belongsToSite(sourceUrl, authority) && !isExcludedUnderstandingPage(sourceUrl)
              ? [{ text: snippet, sourceUrl }]
              : [],
          )),
        );

        const documents = await this.loadDocumentsSummary(tx, companyId, ctx.workspaceId);
        const websiteDraft = authority && (evidenceBlocksEnabled() || company.status === 'ENRICHING' || company.status === 'REVIEW')
          ? await this.readWebsiteDraft(tx, companyId, company.website) : undefined;

        return {
          companyId: company.id,
          name: company.name,
          website: company.website,
          websiteChannel: classifySellerWebsiteChannel(company.website),
          summary: company.summary ?? null,
          status: company.status,
          state: recovery ? 'failed' : state,
          failure: recovery?.failure ?? parseUnderstandingFailure(company.understandingLastError),
          deepAnalysis: toDeepAnalysisProjection(latestDeep),
          ...(state === 'ready' && company.understandingPartial ? { partial: true } : {}),
          pagesAnalyzed,
          ...(websiteDraft ? { websiteDraft } : {}),
          industry: { raw: company.industry, suggested, options },
          products,
          markets,
          marketRegions,
          documents,
          updatedAt: company.updatedAt.toISOString(),
        };
      },
      { maxWait: 10_000, timeout: 15_000 },
    );
  }

  private async readWebsiteDraft(tx: Prisma.TransactionClient, companyId: string,
    website: string | null): Promise<UnderstandingPreview['websiteDraft']> {
    const latest = await tx.outboxEvent.findFirst({
      where: { aggregateId: companyId, eventType: 'CompanyProfileCreated' },
      orderBy: { id: 'desc' },
      select: { eventId: true, payload: true },
    });
    if (!latest || !latest.payload || typeof latest.payload !== 'object' || Array.isArray(latest.payload) ||
        latest.payload.website !== website) return undefined;
    const [draft, pages] = await Promise.all([
      tx.knowledgeSource.findUnique({
        where: { companyId_ingestKey: { companyId, ingestKey: `${HOME_DRAFT_SOURCE_PREFIX}${latest.eventId}` } },
        select: { citations: { select: { locator: true }, take: 8 }, claims: {
          where: { status: { not: 'REVOKED' } },
          select: { evidence: { select: { sourceUrl: true, snippet: true }, take: 1 } },
          take: 8,
        } },
      }),
      tx.knowledgeSource.findMany({
        where: { companyId, type: 'website_progress', ingestKey: { startsWith: `${WEBSITE_PROGRESS_SOURCE_PREFIX}${latest.eventId}:` } },
        select: { status: true },
      }),
    ]);
    if (!draft && !pages.length) return undefined;
    const ids = draft?.citations.flatMap(({ locator }) => draftEvidenceId(locator) ?? []) ?? [];
    const evidence = ids.length ? await tx.evidence.findMany({
      where: { id: { in: ids }, claim: { companyId, status: { not: 'REVOKED' } } },
      select: { sourceUrl: true, snippet: true }, orderBy: { createdAt: 'asc' },
    }) : (draft?.claims ?? []).flatMap(row => row.evidence);
    return {
      quotes: evidence.flatMap(({ sourceUrl, snippet }) =>
        sourceUrl && snippet ? [{ sourceUrl, quote: snippet }] : []),
      selected: pages.length || null,
      fetched: pages.length ? pages.filter(({ status }) => status !== 'UNFINISHED').length : draft ? 1 : null,
      withEvidence: pages.length ? pages.filter(({ status }) => status === 'WITH_EVIDENCE').length : draft ? 1 : null,
      unfinished: pages.length ? pages.filter(({ status }) => status === 'UNFINISHED').length : null,
    };
  }

  private normalizeParsedMeta(raw: unknown): UnderstandingPreviewDocumentParsedMeta | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const obj = raw as Record<string, unknown>;
    const meta: UnderstandingPreviewDocumentParsedMeta = {};
    if (typeof obj.chunks === 'number' && Number.isFinite(obj.chunks)) meta.chunks = obj.chunks;
    if (obj.mode === 'priority_pages' || obj.mode === 'full') meta.mode = obj.mode;
    if (typeof obj.parsedPages === 'number' && Number.isFinite(obj.parsedPages)) meta.parsedPages = obj.parsedPages;
    if (typeof obj.totalPages === 'number' && Number.isFinite(obj.totalPages)) meta.totalPages = obj.totalPages;
    if (typeof obj.fullParsePending === 'boolean') meta.fullParsePending = obj.fullParsePending;
    if (typeof obj.tailParsePartial === 'boolean') meta.tailParsePartial = obj.tailParsePartial;
    if (typeof obj.aiProductsCount === 'number' && Number.isFinite(obj.aiProductsCount)) {
      meta.aiProductsCount = obj.aiProductsCount;
    }
    if (typeof obj.aiClaimsCount === 'number' && Number.isFinite(obj.aiClaimsCount)) {
      meta.aiClaimsCount = obj.aiClaimsCount;
    }
    if (typeof obj.visionUsed === 'boolean') meta.visionUsed = obj.visionUsed;
    return Object.keys(meta).length > 0 ? meta : null;
  }

  /** S1a 溯源隔离：PDF 画册与文档派生 Claim 单独汇总，绝不冒充官网抽取结果。 */
  private async loadDocumentsSummary(
    tx: Prisma.TransactionClient,
    companyId: string,
    workspaceId: string,
  ): Promise<UnderstandingPreviewDocumentsSummary> {
    const docClient = (tx as unknown as {
      sellerDocument?: {
        findMany: (args: unknown) => Promise<
          Array<{
            id: string;
            filename: string;
            status: string;
            mime: string;
            parsedMeta?: unknown;
            createdAt: Date;
            _count?: { chunks?: number };
          }>
        >;
      };
    }).sellerDocument;
    if (!docClient?.findMany) {
      return { total: 0, ready: 0, processing: 0, failed: 0, items: [], extractedClaims: [] };
    }
    const rows = await docClient.findMany({
      // 过滤未提交的 pending_upload 半截记录，避免中途取消/断传的占位行在前端误显示为「已上传排队解析」。
      where: { companyId, deletedAt: null, status: { not: 'pending_upload' } },
      select: {
        id: true,
        filename: true,
        status: true,
        mime: true,
        parsedMeta: true,
        createdAt: true,
        _count: { select: { chunks: true } },
      },
      orderBy: { createdAt: 'desc' },
      take: 20,
    });
    if (rows.length === 0) {
      return { total: 0, ready: 0, processing: 0, failed: 0, items: [], extractedClaims: [] };
    }
    const filenameByDocId = new Map(rows.map((r) => [r.id, r.filename]));
    const docClaims = await tx.claim.findMany({
      where: { companyId, status: { not: 'REVOKED' }, documentClaimEvidence: { some: {} } },
      orderBy: { createdAt: 'desc' },
      take: 30,
    });
    // 原引用保留供审计。只有当前资料、分块和逐字引文一致才显示，已批项另验审批凭据。
    const bindings = await loadDocumentClaimBindingsInTransaction(tx, { workspaceId, companyId }, docClaims);
    const now = Date.now();
    return {
      total: rows.length,
      ready: rows.filter((r) => r.status === 'ready').length,
      processing: rows.filter((r) => r.status === 'queued' || r.status === 'processing').length,
      failed: rows.filter((r) => r.status === 'failed_terminal' || r.status === 'rejected').length,
      items: rows.map((r) => ({
        id: r.id,
        filename: r.filename,
        status: r.status,
        mime: r.mime,
        chunkCount: r._count?.chunks ?? 0,
        parsedMeta: this.normalizeParsedMeta(r.parsedMeta),
        createdAt: r.createdAt.toISOString(),
      })),
      extractedClaims: docClaims.flatMap((claim) => {
        const binding = bindings.get(claim.id);
        if (!binding || claim.status === 'EXPIRED' || (claim.validUntil && claim.validUntil.getTime() <= now) ||
            (claim.status === 'APPROVED' && !hasValidDocumentClaimApprovalAudit(claim, binding))) return [];
        const docId = binding.documentId;
        return {
          claimId: claim.id,
          type: claim.type,
          statement: claim.statement,
          status: claim.status,
          documentId: docId,
          filename: filenameByDocId.get(docId) ?? null,
        };
      }),
    };
  }

  private suggestIndustry(
    raw: string | null,
    storedCode: string | null,
    options: IndustryOption[],
    aliases: { term: string; code: string }[],
  ): IndustrySuggestion {
    const empty: IndustrySuggestion = {
      raw,
      code: null,
      label: null,
      labelEn: null,
      matched: false,
    };
    if (storedCode) {
      const option = options.find((row) => row.code === storedCode);
      if (option) {
        return {
          raw,
          code: option.code,
          label: option.label,
          labelEn: option.labelEn,
          matched: true,
        };
      }
    }
    if (!raw) return empty;
    const term = normalizeTerm(raw);
    const nonManufacturing = isNonManufacturingIndustry(raw);

    const fromAlias = (code: string): IndustrySuggestion | null => {
      const option = options.find((row) => row.code === code);
      if (!option || (nonManufacturing && /^(27|28)\d*$/u.test(code))) return null;
      return {
        raw,
        code: option.code,
        label: option.label,
        labelEn: option.labelEn,
        matched: true,
      };
    };

    for (const alias of aliases) {
      if (normalizeTerm(alias.term) === term) {
        const hit = fromAlias(alias.code);
        if (hit) return hit;
      }
    }
    for (const option of options) {
      const labels = [option.labelEn, ...Object.values(option.labels)].map(normalizeTerm);
      if (labels.includes(term) && term.length > 0) {
        const match = fromAlias(option.code);
        if (match) return match;
      }
    }
    const equipmentCode = suggestEquipmentIndustry(raw);
    const equipment = equipmentCode && fromAlias(equipmentCode);
    if (equipment) return equipment;

    let best: { code: string; length: number } | null = null;
    for (const alias of aliases) {
      const aliasTerm = normalizeTerm(alias.term);
      if (!industryAliasMention(term, aliasTerm) || !fromAlias(alias.code)) continue;
      if (!best || aliasTerm.length > best.length) {
        best = { code: alias.code, length: aliasTerm.length };
      }
    }
    return (best && fromAlias(best.code)) || empty;
  }

  private suggestMarkets(
    aliases: ReturnType<typeof compileMarketCountryAliases>,
    nodes: TaxonomyRow[],
    summary: string | null,
    quotes: { text: string; sourceUrl: string }[],
  ): Pick<UnderstandingPreview, 'markets' | 'marketRegions'> {
    const { countries, regions } = extractWebsiteMarkets(quotes, aliases, summary);
    const nodeByCode = new Map(nodes.map((row) => [row.code, row]));
    return {
      markets: [...countries].flatMap(([code, hit]) => {
        const node = nodeByCode.get(code);
        if (!node) return [];
        const labels = (node.labels as Record<string, string> | null) ?? {};
        return [{ code, name: labels.zh ?? node.labelEn, labelEn: node.labelEn, labels, ...hit }];
      }).slice(0, 6),
      marketRegions: [...regions].map(([region, hit]) => ({ region, ...hit })),
    };
  }

  /** 受控词表（行业节点/别名 + 国家节点/别名）的短 TTL 缓存。 */
  private async taxonomy(tx: Prisma.TransactionClient) {
    const now = Date.now();
    if (this.taxonomyCache && now - this.taxonomyCache.at < TAXONOMY_TTL_MS) {
      return this.taxonomyCache;
    }
    const [industryNodes, industryAliases, countryAliases, countryNodes] = await Promise.all([
      tx.canonicalTaxonomy.findMany({
        where: { kind: 'industry' },
        select: {
          code: true,
          labelEn: true,
          labels: true,
          parentCode: true,
          crosswalks: true,
        },
        orderBy: { code: 'asc' },
      }),
      tx.termAlias.findMany({
        where: { kind: 'industry' },
        select: { term: true, code: true },
      }),
      tx.termAlias.findMany({
        where: { kind: 'country', source: 'seed' },
        select: { term: true, code: true },
      }),
      tx.canonicalTaxonomy.findMany({
        where: { kind: 'country' },
        select: { code: true, labelEn: true, labels: true, parentCode: true, crosswalks: true },
      }),
    ]);
    this.taxonomyCache = {
      at: now,
      industryNodes,
      industryAliases,
      countryAliases: compileMarketCountryAliases(countryAliases),
      countryNodes,
    };
    return this.taxonomyCache;
  }
}
