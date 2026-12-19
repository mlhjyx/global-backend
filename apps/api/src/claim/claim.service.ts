import { lockCompanyProfile } from '../company/understanding-state';
import { isWebsiteClaimType, requiresTypeReview } from './website-claim-types';
import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { ClaimStatus } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RequestContext } from '../auth/request-context';
import type { ClaimDocumentSourceState, ClaimGroupDto } from './dto/claim.dto';
import { ClaimDto } from './dto/claim.dto';
import { extractProductSeriesInfo } from '../seller-knowledge/catalog-drafts';
import { buildClaimApprovalProof } from './claim-verification';
import {
  buildDocumentClaimApprovalProof,
  loadDocumentClaimBindingInTransaction,
  loadDocumentClaimBindingsInTransaction,
} from './document-claim-basis';
import {
  buildProfileClaimDraftSpecs,
  synthesizeProfileClaimDrafts,
} from './profile-claim-drafts';
import { DEEP_UNDERSTANDING_SUPERSEDED_METHOD } from '../company/understanding-state';

type ClaimTarget = 'APPROVED' | 'REVOKED';

interface LockedClaimForTransition {
  sourceType: string | null;
  id: string;
  workspaceId: string;
  companyId: string;
  sourceId: string | null;
  originKey: string | null;
  factKey: string | null;
  type: string;
  statement: string;
  status: ClaimStatus;
  validUntil: Date | null;
  version: number;
  verifiedBy: string | null;
  verifiedAt: Date | null;
  verificationMethod: string | null;
  verificationProof: unknown;
}

interface ParsedDocumentProvenance {
  pageNumber: number | null;
  sourceKind: string | null;
  extractionSource: string | null;
}

function parseDocumentProvenanceUri(sourceUrl: string | null | undefined): ParsedDocumentProvenance {
  if (!sourceUrl || !sourceUrl.startsWith('seller-document:')) {
    return { pageNumber: null, sourceKind: null, extractionSource: null };
  }
  const hashIdx = sourceUrl.indexOf('#');
  if (hashIdx < 0) {
    return { pageNumber: null, sourceKind: null, extractionSource: null };
  }
  let pageNumber: number | null = null;
  let sourceKind: string | null = null;
  let extractionSource: string | null = null;
  for (const part of sourceUrl.slice(hashIdx + 1).split(':')) {
    if (/^p\d+$/u.test(part)) {
      const parsed = Number.parseInt(part.slice(1), 10);
      if (Number.isSafeInteger(parsed) && parsed >= 1) pageNumber = parsed;
    } else if (part.startsWith('src=')) {
      sourceKind = part.slice(4) || null;
    } else if (part.startsWith('via=')) {
      extractionSource = part.slice(4) || null;
    }
  }
  return { pageNumber, sourceKind, extractionSource };
}

function readStoredPageImagesSet(parsedMeta: unknown): ReadonlySet<number> {
  if (!parsedMeta || typeof parsedMeta !== 'object' || Array.isArray(parsedMeta)) return new Set();
  const raw = (parsedMeta as { storedPageImages?: unknown }).storedPageImages;
  if (!Array.isArray(raw)) return new Set();
  return new Set(raw.filter((n): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 1));
}

function isVisualDocumentSource(source: ClaimDocumentSourceState | null | undefined): boolean {
  if (!source || source.status !== 'CURRENT') return false;
  return (
    source.sourceKind === 'vision_ocr' ||
    source.sourceKind === 'ocr_force' ||
    source.extractionSource === 'vision_transcribed' ||
    source.extractionSource === 'ocr_transcribed'
  );
}

@Injectable()
export class ClaimService {
  constructor(private readonly prisma: PrismaService) {}

  listForCompany(ctx: RequestContext, companyId: string, status?: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const claims = await tx.claim.findMany({
        where: {
          companyId,
          ...(status === 'EXPIRED'
            ? { status: 'EXPIRED' as const }
            : {
                ...(status ? { status: status as never } : {}),
                OR: [
                  { verificationMethod: null },
                  { verificationMethod: { not: DEEP_UNDERSTANDING_SUPERSEDED_METHOD } },
                ],
              }),
        },
        orderBy: { createdAt: 'desc' },
        include: { evidence: true, source: { select: { type: true } } },
      });
      const references = await tx.claimDocumentEvidence.findMany({
        where: { workspaceId: ctx.workspaceId, claimId: { in: claims.map((claim) => claim.id) } },
        select: { claimId: true, documentId: true, parseRevision: true },
      });
      const byClaim = new Map(references.map((reference) => [reference.claimId, reference]));
      const referencedClaims = claims.filter((claim) => byClaim.has(claim.id));
      const hasBatchDelegates =
        referencedClaims.length > 0 &&
        typeof (tx as unknown as { sellerDocument?: { findMany?: unknown } }).sellerDocument?.findMany === 'function';
      const expiredDocIds = hasBatchDelegates
        ? [
            ...new Set(
              claims
                .filter((c) => c.status === 'EXPIRED' && c.verifiedBy === null)
                .map((c) => byClaim.get(c.id)?.documentId)
                .filter((id): id is string => typeof id === 'string'),
            ),
          ]
        : [];
      const expiredDocById =
        expiredDocIds.length > 0
          ? new Map(
              (
                await tx.sellerDocument.findMany({
                  where: { id: { in: expiredDocIds }, workspaceId: ctx.workspaceId },
                  select: { id: true, parseRevision: true, deletedAt: true },
                })
              ).map((d) => [d.id, d]),
            )
          : new Map<string, { id: string; parseRevision: number | null; deletedAt: Date | null }>();
      const batchedBindings = hasBatchDelegates
        ? await loadDocumentClaimBindingsInTransaction(tx, { workspaceId: ctx.workspaceId, companyId }, referencedClaims)
        : null;
      const referencedDocIds = [
        ...new Set(
          references
            .map((r) => r.documentId)
            .filter((id): id is string => typeof id === 'string' && id.length > 0),
        ),
      ];
      const sellerDocs =
        hasBatchDelegates && referencedDocIds.length > 0
          ? await tx.sellerDocument.findMany({
              where: { id: { in: referencedDocIds }, workspaceId: ctx.workspaceId, deletedAt: null },
              select: { id: true, filename: true, parsedMeta: true },
            })
          : [];
      const docMetaById = new Map(
        sellerDocs.map((d) => [
          d.id,
          { filename: d.filename, storedPageImages: readStoredPageImagesSet(d.parsedMeta) },
        ]),
      );
      const out: Array<
        Omit<(typeof claims)[number], 'statement' | 'source'> & {
          requiresTypeReview?: boolean;
          originalWebsiteType?: string;
          statement: string | null;
          documentSource: ClaimDocumentSourceState | null;
        }
      > = [];
      for (const claim of claims) {
        const reference = byClaim.get(claim.id);
        if (!reference) {
          const { source, ...row } = claim;
          const proof = row.verificationProof;
          out.push({
            ...row,
            documentSource: null,
            requiresTypeReview: requiresTypeReview(source?.type, row.type),
            ...(source?.type === 'website' && proof && typeof proof === 'object' && !Array.isArray(proof) &&
              typeof proof.originalWebsiteType === 'string' ? { originalWebsiteType: proof.originalWebsiteType } : {}),
          });
          continue;
        }
        const expiredDoc =
          claim.status === 'EXPIRED' && claim.verifiedBy === null && reference.documentId
            ? (expiredDocById.get(reference.documentId) ?? null)
            : null;
        const retiredByReparseOnLiveDoc =
          expiredDoc !== null &&
          expiredDoc.deletedAt === null &&
          expiredDoc.parseRevision !== null &&
          reference.parseRevision < expiredDoc.parseRevision;
        if (status !== 'EXPIRED' && retiredByReparseOnLiveDoc) {
          continue;
        }
        const binding = batchedBindings
          ? (batchedBindings.get(claim.id) ?? null)
          : await loadDocumentClaimBindingInTransaction(
              tx,
              { workspaceId: ctx.workspaceId, companyId: claim.companyId },
              claim,
            );
        // Source availability is decided by the current binding alone; approval
        // proof validity only governs consumption by APPROVED consumers.
        const sourceCurrent = binding !== null;
        // 资料未删除且仅为重解析作废的旧版待审，在 EXPIRED 审计列表里保留正文与片段以便核对；
        // 已删除/软删文档仍按 DSR 要求脱敏为 null，不透出历史正文。
        const revealSupersededExpiredAudit = status === 'EXPIRED' && retiredByReparseOnLiveDoc;
        const revealContent = sourceCurrent || revealSupersededExpiredAudit;
        const { statement: claimStatement, evidence: claimEvidence, ...rest } = claim;
        let enrichedDocSource: ClaimDocumentSourceState;
        if (sourceCurrent && reference.documentId) {
          const docInfo = docMetaById.get(reference.documentId);
          const primaryUrl = claimEvidence.find((e) => e.sourceUrl?.startsWith('seller-document:'))?.sourceUrl;
          const prov = parseDocumentProvenanceUri(primaryUrl);
          const series = extractProductSeriesInfo(claimStatement, claim.type);
          const pageNumber = prov.pageNumber;
          const pageImageAvailable =
            pageNumber !== null && Boolean(docInfo?.storedPageImages.has(pageNumber));
          enrichedDocSource = {
            status: 'CURRENT',
            documentId: reference.documentId,
            parseRevision: binding.parseRevision,
            documentFilename: docInfo?.filename ?? null,
            pageNumber,
            pages: pageNumber !== null ? [pageNumber] : [],
            seriesKey: series.seriesKey,
            seriesLabel: series.seriesLabel,
            sourceKind: prov.sourceKind,
            extractionSource: prov.extractionSource,
            pageImageUrl:
              pageNumber !== null
                ? `/api/v1/seller-documents/${reference.documentId}/pages/${pageNumber}/image`
                : null,
            pageImageAvailable,
          };
        } else {
          enrichedDocSource = {
            status: 'UNAVAILABLE',
            documentId: reference.documentId,
            parseRevision: revealSupersededExpiredAudit ? reference.parseRevision : null,
          };
        }
        out.push({
          ...rest,
          // 来源失效/删除时不渲染历史全文、偏移或可能等于原句的 statement；重解析作废的未删文档草稿在 EXPIRED 审计视图保留正文。
          statement: revealContent ? claimStatement : null,
          evidence: revealContent
            ? claimEvidence
            : claimEvidence.map((evidence) => ({
                ...evidence,
                snippet: null,
                sourceUrl: null,
                quoteStart: null,
                quoteEnd: null,
                quotePrefix: null,
                quoteSuffix: null,
              })),
          documentSource: enrichedDocSource,
        });
      }
      return out;
    });
  }

  /**
   * 按页或按产品系列聚合企业待审/全部事实，附带原页图引用与识图待核计数，供成组审核视图直接渲染。
   */
  async listGroupsForCompany(
    ctx: RequestContext,
    companyId: string,
    groupBy: 'page' | 'series',
    status?: string,
  ): Promise<ClaimGroupDto[]> {
    const rows = await this.listForCompany(ctx, companyId, status);
    const dtos = rows.map(ClaimDto.from);
    interface MutableGroup {
      groupKey: string;
      groupBy: 'page' | 'series';
      label: string;
      documentId: string | null;
      documentFilename: string | null;
      pages: Set<number>;
      imageByPage: Map<number, { url: string; available: boolean }>;
      visualCount: number;
      claims: ClaimDto[];
    }
    const groups = new Map<string, MutableGroup>();
    for (const dto of dtos) {
      const ds = dto.documentSource;
      const isCurrentDoc = ds?.status === 'CURRENT' && Boolean(ds.documentId);
      const isUnavailableDoc = ds?.status === 'UNAVAILABLE';
      let groupKey: string;
      let label: string;
      let documentId: string | null = null;
      let documentFilename: string | null = null;
      if (isUnavailableDoc) {
        groupKey = 'unavailable-document';
        label = '来源已更新，需重新核对';
      } else if (groupBy === 'page') {
        if (isCurrentDoc && ds?.pageNumber != null) {
          documentId = ds.documentId;
          documentFilename = ds.documentFilename ?? null;
          groupKey = `doc:${ds.documentId}:p${ds.pageNumber}`;
          label = documentFilename ? `${documentFilename} · 第 ${ds.pageNumber} 页` : `第 ${ds.pageNumber} 页`;
        } else if (isCurrentDoc) {
          documentId = ds?.documentId ?? null;
          documentFilename = ds?.documentFilename ?? null;
          groupKey = `doc:${ds?.documentId}:unpaged`;
          label = documentFilename ? `${documentFilename} · 未标注页码` : '文档事实（未标注页码）';
        } else {
          groupKey = 'non-document';
          label = '官网 / 人工录入事实';
        }
      } else {
        const series =
          isCurrentDoc && ds?.seriesKey && ds.seriesLabel
            ? { seriesKey: ds.seriesKey, seriesLabel: ds.seriesLabel }
            : extractProductSeriesInfo(dto.statement, dto.type);
        if (isCurrentDoc) {
          documentId = ds?.documentId ?? null;
          documentFilename = ds?.documentFilename ?? null;
          groupKey = `doc:${ds?.documentId}:${series.seriesKey}`;
          label = series.seriesLabel;
        } else {
          groupKey = `other:${series.seriesKey}`;
          label = series.seriesLabel;
        }
      }
      let bucket = groups.get(groupKey);
      if (!bucket) {
        bucket = {
          groupKey,
          groupBy,
          label,
          documentId,
          documentFilename,
          pages: new Set<number>(),
          imageByPage: new Map(),
          visualCount: 0,
          claims: [],
        };
        groups.set(groupKey, bucket);
      }
      if (isCurrentDoc && ds?.pageNumber != null) {
        bucket.pages.add(ds.pageNumber);
        if (ds.pageImageUrl) {
          const prev = bucket.imageByPage.get(ds.pageNumber);
          if (!prev || (!prev.available && ds.pageImageAvailable)) {
            bucket.imageByPage.set(ds.pageNumber, {
              url: ds.pageImageUrl,
              available: ds.pageImageAvailable === true,
            });
          }
        }
      }
      if (isVisualDocumentSource(ds)) {
        bucket.visualCount += 1;
      }
      bucket.claims.push(dto);
    }

    const out: ClaimGroupDto[] = [];
    for (const g of groups.values()) {
      const sortedPages = [...g.pages].sort((a, b) => a - b);
      // Prefer the first page that actually has a stored image; fall back to the first page number.
      let primaryPage: number | null = sortedPages[0] ?? null;
      let pageImageUrl: string | null = null;
      let pageImageAvailable = false;
      for (const p of sortedPages) {
        const img = g.imageByPage.get(p);
        if (img?.available) {
          primaryPage = p;
          pageImageUrl = img.url;
          pageImageAvailable = true;
          break;
        }
      }
      if (!pageImageAvailable && primaryPage !== null) {
        const fallbackImg = g.imageByPage.get(primaryPage);
        pageImageUrl = fallbackImg?.url ?? null;
      }
      out.push({
        groupKey: g.groupKey,
        groupBy: g.groupBy,
        label: g.label,
        documentId: g.documentId,
        documentFilename: g.documentFilename,
        pageNumber: primaryPage,
        pages: sortedPages,
        pageImageUrl,
        pageImageAvailable,
        totalCount: g.claims.length,
        visualCount: g.visualCount,
        claims: g.claims,
      });
    }
    out.sort((a, b) => {
      if (a.documentId && !b.documentId) return -1;
      if (!a.documentId && b.documentId) return 1;
      if (groupBy === 'page') {
        const docCmp = (a.documentFilename ?? '').localeCompare(b.documentFilename ?? '');
        if (docCmp !== 0) return docCmp;
        return (a.pageNumber ?? Number.MAX_SAFE_INTEGER) - (b.pageNumber ?? Number.MAX_SAFE_INTEGER);
      }
      const pCmp = (a.pageNumber ?? Number.MAX_SAFE_INTEGER) - (b.pageNumber ?? Number.MAX_SAFE_INTEGER);
      if (pCmp !== 0) return pCmp;
      return a.label.localeCompare(b.label);
    });
    return out;
  }

  /**
   * Human Gate (PRD KNW-003): only NEEDS_REVIEW claims can be approved/rejected.
   * Optimistic-locked; approval appends a ClaimApproved event.
   */
  async transition(
    ctx: RequestContext,
    claimId: string,
    target: ClaimTarget,
    expectedVersion?: number,
    options?: { visualReviewConfirmed?: boolean; reviewedType?: string },
  ) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const existing = await tx.claim.findFirst({
        where: { id: claimId, workspaceId: ctx.workspaceId },
        select: { id: true, companyId: true },
      });
      if (!existing) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'claim not found' } });
      }
      await lockCompanyProfile(tx, ctx.workspaceId, existing.companyId);
      const [reference] = await tx.$queryRaw<
        Array<{ id: string; document_id: string | null; parse_revision: number }>
      >(Prisma.sql`
        SELECT r."id"::text, r."document_id"::text, r."parse_revision"
          FROM "claim_document_evidence" r
         WHERE r."workspace_id" = ${ctx.workspaceId}::uuid AND r."claim_id" = ${claimId}::uuid
         LIMIT 2
      `);
      const documentClaim = reference !== undefined;
      if (documentClaim) {
        if (expectedVersion == null) {
          throw new BadRequestException({
            error: { code: 'DOCUMENT_CLAIM_EXPECTED_VERSION_REQUIRED', message: 'document claims require expectedVersion' },
          });
        }
        // Fixed order: company -> document -> claim. The approval may later
        // activate the company through an UPDATE (FOR NO KEY UPDATE), so the
        // stage-final company mode is taken before waiting on the document —
        // otherwise a consumer holding the company share lock while waiting on
        // the same document would deadlock with this upgrade.
        await tx.$queryRaw(Prisma.sql`
          SELECT "id" FROM "company_profile"
           WHERE "id" = ${existing.companyId}::uuid AND "workspace_id" = ${ctx.workspaceId}::uuid
           FOR NO KEY UPDATE
        `);
        if (reference.document_id !== null) {
          await tx.$queryRaw(Prisma.sql`
            SELECT "id" FROM "seller_document"
             WHERE "id" = ${reference.document_id}::uuid AND "workspace_id" = ${ctx.workspaceId}::uuid
             FOR UPDATE
          `);
        }
      }
      const [claim] = await tx.$queryRaw<LockedClaimForTransition[]>`
        SELECT
          c."id",
          c."workspace_id" AS "workspaceId",
          c."company_id" AS "companyId",
          c."source_id" AS "sourceId",
          (SELECT k.type FROM knowledge_source k
           WHERE k.id=c.source_id AND k.workspace_id=c.workspace_id AND k.company_id=c.company_id) AS "sourceType",
          c."origin_key" AS "originKey",
          c."fact_key" AS "factKey",
          c."type",
          c."statement",
          c."status",
          c."valid_until" AS "validUntil",
          c."version",
          c."verified_by" AS "verifiedBy",
          c."verified_at" AS "verifiedAt",
          c."verification_method" AS "verificationMethod",
          c."verification_proof" AS "verificationProof"
        FROM "claim" c
        WHERE c."id" = ${claimId}::uuid
          AND c."workspace_id" = ${ctx.workspaceId}::uuid
        FOR UPDATE OF c
      `;
      if (!claim) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'claim not found' } });
      }
      if (claim.status !== 'NEEDS_REVIEW') {
        if (
          target === 'APPROVED' &&
          claim.status === 'EXPIRED' &&
          claim.verifiedBy === null &&
          documentClaim &&
          reference.document_id !== null
        ) {
          const doc = await tx.sellerDocument.findFirst({
            where: { id: reference.document_id, workspaceId: ctx.workspaceId, deletedAt: null },
            select: { parseRevision: true },
          });
          if (doc && doc.parseRevision !== null && reference.parse_revision < doc.parseRevision) {
            throw new ConflictException({
              error: {
                code: 'CLAIM_SUPERSEDED_BY_REPARSE',
                message: '该待审草稿已因资料重新解析而作废并由新结果替换，请刷新后审核新版待审事实',
              },
            });
          }
        }
        throw new ConflictException({
          error: {
            code: 'INVALID_STATE',
            message: `claim is ${claim.status}; only NEEDS_REVIEW can be ${target === 'APPROVED' ? 'approved' : 'rejected'}`,
          },
        });
      }
      if (expectedVersion != null && claim.version !== expectedVersion) {
        throw new ConflictException({
          error: { code: 'VERSION_CONFLICT', message: 'stale version', details: { current: claim.version } },
        });
      }

      const nextVersion = claim.version + 1;
      const verifiedAt = new Date();
      const verificationMethod = 'human_review' as const;
      let documentDependency: { referenceId: string; bindingHash: string } | null = null;
      let verificationProof: unknown;
      let approvedType = claim.type;
      if (target === 'APPROVED') {
        if (requiresTypeReview(claim.sourceType, claim.type)) {
          if (expectedVersion == null || !isWebsiteClaimType(options?.reviewedType) || documentClaim ||
              claim.factKey !== null || claim.originKey !== null) {
            throw new ConflictException({ error: {
              code: 'WEBSITE_CLAIM_TYPE_REVIEW_REQUIRED',
              message: 'Review the original evidence and select a registered website fact type.',
            } });
          }
          approvedType = options.reviewedType;
        } else if (options?.reviewedType !== undefined) {
          throw new BadRequestException({ error: {
            code: 'CLAIM_TYPE_CHANGE_NOT_ALLOWED', message: 'Only unclassified website facts can be classified.',
          } });
        }
        if (claim.type === 'manual_spot_check') {
          throw new BadRequestException({
            error: {
              code: 'CLAIM_TYPE_NOT_APPROVABLE',
              message: 'manual_spot_check is a document-level status, not an approvable fact',
            },
          });
        }
        if (documentClaim) {
          const binding = await loadDocumentClaimBindingInTransaction(
            tx,
            { workspaceId: ctx.workspaceId, companyId: claim.companyId },
            claim,
          );
          if (!binding) {
            throw new ConflictException({
              error: { code: 'DOCUMENT_CLAIM_SOURCE_UNAVAILABLE', message: 'document claim source is not current' },
            });
          }
          documentDependency = { referenceId: binding.referenceId, bindingHash: binding.bindingHash };
          verificationProof = buildDocumentClaimApprovalProof(
            claim,
            nextVersion,
            { verifiedBy: ctx.userId, verifiedAt, verificationMethod },
            binding,
          );
        } else {
          if (claim.originKey !== null || claim.factKey !== null) {
            const exactBridge =
              claim.originKey !== null && claim.factKey !== null
                ? await tx.$queryRaw<Array<{ id: string }>>`
                    SELECT bridge."id"
                    FROM "brand_profile_claim_bridge" bridge
                    JOIN "brand_profile_evidence_ref" ref
                      ON ref."id" = bridge."evidence_ref_id"
                     AND ref."workspace_id" = bridge."workspace_id"
                     AND ref."site_id" = bridge."site_id"
                     AND ref."brand_profile_id" = bridge."brand_profile_id"
                    WHERE bridge."claim_id" = ${claim.id}::uuid
                      AND bridge."workspace_id" = ${claim.workspaceId}::uuid
                      AND bridge."company_profile_id" = ${claim.companyId}::uuid
                      AND ref."fact_key" = ${claim.factKey}
                    LIMIT 1
                  `
                : [];
            if (exactBridge.length === 0) {
              throw new ConflictException({
                error: {
                  code: 'CLAIM_BRIDGE_REQUIRED',
                  message: 'origin-keyed claim has no surviving exact Site evidence bridge',
                },
              });
            }
          }
          verificationProof = {
            ...buildClaimApprovalProof({ ...claim, type: approvedType }, nextVersion, {
              verifiedBy: ctx.userId,
              verifiedAt,
              verificationMethod,
            }),
            ...(approvedType === claim.type ? {} : { originalWebsiteType: claim.type }),
          };
        }
      }
      const transition = await tx.claim.updateMany({
        where: { id: claimId, status: 'NEEDS_REVIEW', version: claim.version },
        data: target === 'APPROVED'
          ? {
              status: target,
              type: approvedType,
              version: { increment: 1 },
              verifiedBy: ctx.userId,
              verifiedAt,
              verificationMethod,
              verificationProof: verificationProof as never,
            }
          : { status: target, version: { increment: 1 } },
      });
      if (transition.count !== 1) {
        throw new ConflictException({
          error: { code: 'VERSION_CONFLICT', message: 'claim changed concurrently' },
        });
      }
      const updated = await tx.claim.findUniqueOrThrow({ where: { id: claimId } });

      if (target === 'APPROVED') {
        await tx.outboxEvent.create({
          data: {
            workspaceId: ctx.workspaceId,
            eventType: 'ClaimApproved',
            aggregateType: 'Claim',
            aggregateId: claimId,
            payload: {
              companyId: claim.companyId,
              factKey: claim.factKey,
              type: approvedType,
              ...(documentDependency === null
                ? {}
                : { documentReferenceId: documentDependency.referenceId, documentBindingHash: documentDependency.bindingHash }),
              ...(options?.visualReviewConfirmed === true ? { visualReviewConfirmed: true } : {}),
            },
          },
        });
        // 完整度 Gate（E-178）：3 条任意事实门槛放宽为至少 1 条未过期的已核核心产品事实 → 企业可用（REVIEW → ACTIVE）
        const approvedCoreProducts = await tx.claim.count({
          where: {
            companyId: claim.companyId,
            status: 'APPROVED',
            type: { in: [...CORE_PRODUCT_CLAIM_TYPES] },
            OR: [{ validUntil: null }, { validUntil: { gt: verifiedAt } }],
          },
        });
        if (approvedCoreProducts >= ACTIVATION_MIN_APPROVED_CORE_PRODUCT_CLAIMS) {
          await tx.companyProfile.updateMany({
            where: { id: claim.companyId, status: 'REVIEW' },
            data: { status: 'ACTIVE' },
          });
        }
      }
      return updated;
    });
  }

  /** 手工录入企业事实（KNW-001 手工输入路径）：manual 来源，进同一审批生命周期。 */
  async createManual(
    ctx: RequestContext,
    companyId: string,
    input: { type: string; statement: string; evidence?: string },
  ) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const company = await tx.companyProfile.findUnique({ where: { id: companyId }, select: { id: true } });
      if (!company) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'company not found' } });
      }
      const source = await tx.knowledgeSource.create({
        data: {
          workspaceId: ctx.workspaceId,
          companyId,
          type: 'manual',
          uri: `manual:${ctx.userId}`,
          status: 'PARSED',
        },
      });
      const claim = await tx.claim.create({
        data: {
          workspaceId: ctx.workspaceId,
          companyId,
          sourceId: source.id,
          type: input.type,
          statement: input.statement,
          status: 'NEEDS_REVIEW',
          confidence: 1,
        },
      });
      await tx.evidence.create({
        data: {
          workspaceId: ctx.workspaceId,
          claimId: claim.id,
          sourceUrl: null,
          snippet: input.evidence ?? `人工录入（${ctx.userId}）`,
          confidence: 1,
          fetchedAt: new Date(),
        },
      });
      return tx.claim.findUniqueOrThrow({ where: { id: claim.id }, include: { evidence: true } });
    });
  }

  /**
   * P5：从公司档案（注册引导字段 + 结构化产品）补齐 Claim 草稿，供存量空间/理解失败空间
   * 自助解 `NO_APPROVED_CLAIMS`。幂等：按归一化 statement 去重，REVOKED 不复活。
   * 端点路径先对 company 行 FOR UPDATE 串行化，双击/并发安全。
   */
  async synthesizeDrafts(ctx: RequestContext, companyId: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT "id" FROM "company_profile"
        WHERE "id" = ${companyId}::uuid
          AND "workspace_id" = ${ctx.workspaceId}::uuid
          AND "deleted_at" IS NULL
        FOR UPDATE
      `;
      if (locked.length === 0) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'company not found' } });
      }
      const company = await tx.companyProfile.findUniqueOrThrow({
        where: { id: companyId },
        select: { industry: true, targetMarkets: true },
      });
      const offerings = await tx.offering.findMany({
        where: { companyId },
        select: { name: true },
        orderBy: { createdAt: 'asc' },
      });
      const specs = buildProfileClaimDraftSpecs({
        industry: company.industry,
        targetMarkets: company.targetMarkets,
        offeringNames: offerings.map((offering) => offering.name),
      });
      const result = await synthesizeProfileClaimDrafts(tx, {
        workspaceId: ctx.workspaceId,
        companyId,
        specs,
      });
      const claims = result.createdClaimIds.length
        ? await tx.claim.findMany({
            where: { id: { in: result.createdClaimIds } },
            include: { evidence: true },
            orderBy: { createdAt: 'asc' },
          })
        : [];
      return { created: result.created, skipped: result.skipped, claims };
    });
  }

  /** KNW-003：已批准事实必须可撤销（用户纠正后，下游不再使用）。 */
  async revoke(ctx: RequestContext, claimId: string, expectedVersion?: number) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const existing = await tx.claim.findFirst({
        where: { id: claimId, workspaceId: ctx.workspaceId },
        select: { id: true, companyId: true },
      });
      if (!existing) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'claim not found' } });
      }
      await lockCompanyProfile(tx, ctx.workspaceId, existing.companyId);
      const [reference] = await tx.$queryRaw<
        Array<{ id: string; document_id: string | null; parse_revision: number }>
      >(Prisma.sql`
        SELECT r."id"::text, r."document_id"::text, r."parse_revision"
          FROM "claim_document_evidence" r
         WHERE r."workspace_id" = ${ctx.workspaceId}::uuid AND r."claim_id" = ${claimId}::uuid
         LIMIT 2
      `);
      if (reference !== undefined) {
        if (expectedVersion == null) {
          throw new BadRequestException({
            error: { code: 'DOCUMENT_CLAIM_EXPECTED_VERSION_REQUIRED', message: 'document claims require expectedVersion' },
          });
        }
        await tx.$queryRaw(Prisma.sql`
          SELECT "id" FROM "company_profile"
           WHERE "id" = ${existing.companyId}::uuid AND "workspace_id" = ${ctx.workspaceId}::uuid
           FOR SHARE
        `);
        if (reference.document_id !== null) {
          await tx.$queryRaw(Prisma.sql`
            SELECT "id" FROM "seller_document"
             WHERE "id" = ${reference.document_id}::uuid AND "workspace_id" = ${ctx.workspaceId}::uuid
             FOR UPDATE
          `);
        }
      }
      const [claim] = await tx.$queryRaw<Array<{ id: string; companyId: string; factKey: string | null; type: string; status: ClaimStatus; version: number }>>(Prisma.sql`
        SELECT "id", "company_id" AS "companyId", "fact_key" AS "factKey", "type", "status", "version"
          FROM "claim"
         WHERE "id" = ${claimId}::uuid AND "workspace_id" = ${ctx.workspaceId}::uuid
         FOR UPDATE
      `);
      if (!claim) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'claim not found' } });
      }
      if (claim.status !== 'APPROVED') {
        throw new ConflictException({
          error: { code: 'INVALID_STATE', message: `claim is ${claim.status}; only APPROVED can be revoked` },
        });
      }
      if (expectedVersion != null && claim.version !== expectedVersion) {
        throw new ConflictException({
          error: { code: 'VERSION_CONFLICT', message: 'stale version', details: { current: claim.version } },
        });
      }
      const transition = await tx.claim.updateMany({
        where: { id: claimId, status: 'APPROVED', version: claim.version },
        data: { status: 'REVOKED', version: { increment: 1 } },
      });
      if (transition.count !== 1) {
        throw new ConflictException({
          error: { code: 'VERSION_CONFLICT', message: 'claim changed concurrently' },
        });
      }
      const updated = await tx.claim.findUniqueOrThrow({ where: { id: claimId } });
      await tx.outboxEvent.create({
        data: {
          workspaceId: ctx.workspaceId,
          eventType: 'ClaimRevoked',
          aggregateType: 'Claim',
          aggregateId: claimId,
          payload: {
            companyId: claim.companyId,
            factKey: claim.factKey,
            type: claim.type,
          },
        },
      });
      return updated;
    });
  }

  // ── 知识冲突（KNW-004）────────────────────────────────────────────────────

  listConflicts(ctx: RequestContext, companyId: string, status?: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const conflicts = await tx.knowledgeConflict.findMany({
        where: { companyId, ...(status ? { status } : {}) },
        orderBy: { createdAt: 'desc' },
      });
      const claimIds = [...new Set(conflicts.flatMap((c) => [c.claimAId, c.claimBId]))];
      const claims = await tx.claim.findMany({
        where: { id: { in: claimIds } },
        select: {
          id: true,
          factKey: true,
          statement: true,
          status: true,
          type: true,
        },
      });
      const byId = new Map(claims.map((c) => [c.id, c]));
      const docRefs =
        claimIds.length > 0
          ? await tx.claimDocumentEvidence.findMany({
              where: { workspaceId: ctx.workspaceId, companyId, claimId: { in: claimIds } },
              select: { claimId: true, documentId: true, parseRevision: true },
            })
          : [];
      const docIds = [...new Set(docRefs.map((r) => r.documentId).filter((id): id is string => typeof id === 'string'))];
      const docs =
        docIds.length > 0
          ? await tx.sellerDocument.findMany({
              where: { id: { in: docIds }, workspaceId: ctx.workspaceId, deletedAt: null },
              select: { id: true, parseRevision: true },
            })
          : [];
      const docRevById = new Map(docs.map((d) => [d.id, d.parseRevision]));
      const reparsedClaimIds = new Set<string>();
      for (const ref of docRefs) {
        if (!ref.documentId) continue;
        const curRev = docRevById.get(ref.documentId) ?? null;
        if (curRev !== null && ref.parseRevision < curRev) {
          reparsedClaimIds.add(ref.claimId);
        }
      }
      return conflicts.map((c) => {
        const sourceReparsedNeedsReview =
          c.status === 'OPEN' && (reparsedClaimIds.has(c.claimAId) || reparsedClaimIds.has(c.claimBId));
        return {
          ...c,
          claimA: byId.get(c.claimAId) ?? null,
          claimB: byId.get(c.claimBId) ?? null,
          sourceReparsedNeedsReview,
          reviewNotice: sourceReparsedNeedsReview ? '来源已重新解析，需复核' : null,
        };
      });
    });
  }

  /** 人工裁决冲突：保留一条，另一条 REVOKED（若已审批）或保持并标记（未审批则直接 REVOKED 语义上等于弃用）。 */
  async resolveConflict(ctx: RequestContext, conflictId: string, keep: 'a' | 'b') {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const conflict = await tx.knowledgeConflict.findUnique({ where: { id: conflictId } });
      if (!conflict) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'conflict not found' } });
      }
      if (conflict.status !== 'OPEN') {
        throw new ConflictException({ error: { code: 'INVALID_STATE', message: 'conflict already resolved' } });
      }
      await lockCompanyProfile(tx, ctx.workspaceId, conflict.companyId);
      const winnerId = keep === 'a' ? conflict.claimAId : conflict.claimBId;
      const loserId = keep === 'a' ? conflict.claimBId : conflict.claimAId;
      // Lock both alternatives in database UUID order before validating or
      // changing either. This serializes concurrent winner revoke/expiry with
      // resolution and gives every resolver the same lock order.
      const claims = await tx.$queryRaw<
        Array<{
          id: string;
          workspaceId: string;
          companyId: string;
          factKey: string | null;
          type: string;
          status: ClaimStatus;
          version: number;
        }>
      >`
        SELECT "id",
               "workspace_id" AS "workspaceId",
               "company_id" AS "companyId",
               "fact_key" AS "factKey",
               "type",
               "status"::text AS "status",
               "version"
          FROM "claim"
         WHERE "id" IN (${winnerId}::uuid, ${loserId}::uuid)
         ORDER BY "id"
         FOR UPDATE`;
      const winner = claims.find((claim) => claim.id === winnerId);
      const loser = claims.find((claim) => claim.id === loserId);
      if (
        conflict.workspaceId !== ctx.workspaceId ||
        !winner ||
        !loser ||
        winner.workspaceId !== ctx.workspaceId ||
        loser.workspaceId !== ctx.workspaceId ||
        winner.companyId !== conflict.companyId ||
        loser.companyId !== conflict.companyId ||
        winner.type !== conflict.claimType ||
        loser.type !== conflict.claimType ||
        winner.status === 'REVOKED' ||
        winner.status === 'EXPIRED'
      ) {
        throw new ConflictException({
          error: {
            code: 'CONFLICT_IDENTITY_MISMATCH',
            message: 'conflict Claims do not match its tenant/company/type or kept Claim is terminal',
          },
        });
      }
      const resolvedAt = new Date();
      const conflictCas = await tx.knowledgeConflict.updateMany({
        where: { id: conflictId, status: 'OPEN' },
        data: {
          status: 'RESOLVED',
          resolution: keep === 'a' ? 'kept_a' : 'kept_b',
          resolvedBy: ctx.userId,
          resolvedAt,
        },
      });
      if (conflictCas.count !== 1) {
        throw new ConflictException({
          error: {
            code: 'VERSION_CONFLICT',
            message: 'conflict changed concurrently',
          },
        });
      }

      if (loser.status !== 'REVOKED' && loser.status !== 'EXPIRED') {
        const loserCas = await tx.claim.updateMany({
          where: {
            id: loser.id,
            status: loser.status,
            version: loser.version,
          },
          data: { status: 'REVOKED', version: { increment: 1 } },
        });
        if (loserCas.count !== 1) {
          throw new ConflictException({
            error: {
              code: 'VERSION_CONFLICT',
              message: 'conflict Claim changed concurrently',
            },
          });
        }
        if (loser.status === 'APPROVED') {
          await tx.outboxEvent.create({
            data: {
              workspaceId: ctx.workspaceId,
              eventType: 'ClaimRevoked',
              aggregateType: 'Claim',
              aggregateId: loser.id,
              payload: {
                companyId: loser.companyId,
                factKey: loser.factKey,
                type: loser.type,
              },
            },
          });
        }
      }

      return tx.knowledgeConflict.findUniqueOrThrow({
        where: { id: conflictId },
      });
    });
  }
}

/** E-178：属于「核心产品事实」的 Claim 类型集合（与引导草稿及官网产品理解产物对齐）。 */
export const CORE_PRODUCT_CLAIM_TYPES: ReadonlySet<string> = new Set([
  'product',
  'offering',
  'capability',
  'param',
]);

export function isCoreProductClaimType(type: string | null | undefined): boolean {
  return typeof type === 'string' && CORE_PRODUCT_CLAIM_TYPES.has(type.trim().toLowerCase());
}

/** 完整度阈值（E-178）：至少 1 条未过期的已核核心产品事实 → 企业档案自动激活（REVIEW → ACTIVE）。 */
export const ACTIVATION_MIN_APPROVED_CORE_PRODUCT_CLAIMS = 1;
