import { LEGACY_OFFERING_SCOPE } from './offering-identity';
import { requiresTypeReview } from '../claim/website-claim-types';
import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import type { RequestContext } from '../auth/request-context';
import { hasValidClaimApprovalAudit } from '../claim/claim-verification';
import {
  archivedSellerDocumentChunkOriginalSeq,
  archivedSellerDocumentChunkParseRevision,
  hasValidDocumentClaimApprovalAudit,
  isArchivedSellerDocumentChunk,
  loadDocumentClaimBindingsInTransaction,
  type VerifiedDocumentClaimBinding,
} from '../claim/document-claim-basis';
import { isNavigationNoiseOffering } from '../discovery/offering-noise-filter';
import {
  analyzeProductMentions,
  normalizeCaseFoldOfferingName,
  normalizeExactOfferingName,
  offeringSnapshotDigest,
  parseExplicitOfferingId,
  PROFILE_PRODUCT_CLAIM_RE,
} from '../icp/product-selection-scope';
import {
  extractModelCodes,
  hasValidQuoteBoundaries,
  isClaimGroundedInQuote,
  readChunkHeadingPath,
} from './claim-evidence-grounding';
import { readSelectionMarker } from './offering-selection';
import {
  buildDeterministicDraft,
  canonicalJsonHash,
  evaluateAllowedPurposes,
  extractCertificationTokens,
  extractDistinctivePhrases,
  extractMultilingualQuantities,
  FORBIDDEN_EXPRESSION_TYPE,
  isFactCoveringLeadTime,
  isFactCoveringMoq,
  isFactCoveringSpecification,
  isOperatorPlaceholderSnippet,
  isPlainObject,
  mentionsWithdrawnOffering,
  modelsAreCompatible,
  reviewContentText,
  sanitizeOperatorSnippet,
  type InactiveSellerClaimRecord,
} from './content-evidence-grounding';
import {
  CONTENT_EVIDENCE_PURPOSES,
  type ContentEvidenceFactDto,
  type ContentEvidenceGapDto,
  type ContentEvidenceItemDto,
  type ContentEvidenceOfferingSummaryDto,
  type ContentEvidenceRequestDto,
  type ContentEvidenceResponseDto,
  type ContentEvidenceReviewIssueDto,
  type ContentEvidenceSourceType,
} from './dto/content-evidence.dto';

const EVIDENCE_REF_TOKEN_RE =
  /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:@v?(\d{1,9}))?$/iu;

const COMPANY_WIDE_CLAIM_TYPES = new Set([
  'certification',
  'market',
  'company_fact',
  'compliance',
  'qualification',
]);

// Email scope is an explicit restriction, never a guess from the page,
// claim type, wording or the number of products in the catalog. A source
// can limit applicability to several products. Multiple limits intersect.
function emailOfferingScope(selected: ReadonlySet<string>, sources: readonly unknown[]) {
  let matches: string[] | undefined;
  for (const source of sources) {
    if (!isPlainObject(source)) continue;
    for (const key of ['offeringId', 'productId', 'offeringIds', 'productIds']) {
      const value = source[key];
      const values = Array.isArray(value) ? value : [value];
      const ids = values.flatMap(raw => typeof raw === 'string' ? parseExplicitOfferingId(raw) ?? [] : []);
      if (!ids.length) continue;
      matches = (matches ?? [...selected]).filter(id => ids.includes(id));
    }
  }
  return {
    inScope: matches === undefined || matches.length > 0,
    offeringId: matches?.length === 1 ? matches[0] : null,
    applicableIds: matches,
  };
}

function normalizeSourceType(
  hasDocRef: boolean,
  knowledgeSourceType: string | null | undefined,
): ContentEvidenceSourceType {
  if (hasDocRef) return 'seller_document';
  const raw = (knowledgeSourceType ?? '').trim().toLowerCase();
  if (raw === 'website') return 'website';
  if (raw === 'onboarding') return 'onboarding';
  if (raw === 'manual') return 'manual';
  if (raw === 'pdf' || raw === 'docx' || raw === 'pptx' || raw === 'txt' || raw === 'md') {
    return 'seller_document';
  }
  return 'unknown';
}

function collectSellerContacts(
  businessEmail: string | null,
  publicContacts: unknown,
): { emails: Set<string>; phones: Set<string> } {
  const emails = new Set<string>();
  const phones = new Set<string>();
  if (businessEmail?.trim()) {
    emails.add(businessEmail.trim().toLowerCase());
  }
  if (Array.isArray(publicContacts)) {
    for (const item of publicContacts) {
      if (!isPlainObject(item)) continue;
      const type = typeof item.type === 'string' ? item.type.trim().toLowerCase() : '';
      const val = typeof item.value === 'string' ? item.value.trim() : '';
      if (!val) continue;
      if (type === 'email') emails.add(val.toLowerCase());
      if (type === 'phone') phones.add(val);
    }
  }
  return { emails, phones };
}

@Injectable()
export class ContentEvidenceService {
  constructor(private readonly prisma: PrismaService) {}

  private validateInput(dto: ContentEvidenceRequestDto): void {
    if (!dto || typeof dto !== 'object') {
      throw new BadRequestException({
        error: { code: 'VALIDATION_ERROR', message: '请求体不能为空' },
      });
    }
    for (const [key, value] of Object.entries(dto)) {
      if (value === null) {
        throw new BadRequestException({
          error: { code: 'VALIDATION_ERROR', message: `${key} 不能为 null` },
        });
      }
    }
    if (
      !Array.isArray(dto.offeringIds) ||
      dto.offeringIds.length > 20 ||
      dto.offeringIds.some((item) => typeof item !== 'string' || !item.trim())
    ) {
      throw new BadRequestException({
        error: { code: 'VALIDATION_ERROR', message: 'offeringIds 必须是 0~20 项非空字符串数组' },
      });
    }
    if (!(CONTENT_EVIDENCE_PURPOSES as readonly string[]).includes(dto.purpose)) {
      throw new BadRequestException({
        error: { code: 'VALIDATION_ERROR', message: 'purpose 必须是 email、whatsapp、social 或 site' },
      });
    }
    if (dto.text !== undefined && (typeof dto.text !== 'string' || dto.text.length > 20000)) {
      throw new BadRequestException({
        error: { code: 'VALIDATION_ERROR', message: 'text 必须是长度不超过 20000 的字符串' },
      });
    }
    if (
      dto.evidenceIds !== undefined &&
      (!Array.isArray(dto.evidenceIds) ||
        dto.evidenceIds.length > 100 ||
        dto.evidenceIds.some((item) => typeof item !== 'string' || !item.trim()))
    ) {
      throw new BadRequestException({
        error: { code: 'VALIDATION_ERROR', message: 'evidenceIds 必须是 0~100 项非空字符串数组' },
      });
    }
  }

  async documentManifests(
    workspaceId: string, companyId: string, documentIds: readonly string[],
  ) {
    return this.prisma.withWorkspace(workspaceId, async tx => {
      const documents = await tx.sellerDocument.findMany({
        where: {
          id: { in: [...documentIds] }, workspaceId, companyId, company: { workspaceId, deletedAt: null },
          status: 'ready', deletedAt: null, cleanupEventId: null, cleanupCompletedAt: null,
        },
        select: { id: true, filename: true, mime: true, sizeBytes: true,
          contentHash: true, parseRevision: true, parsedMeta: true },
      });
      const manifests = documents.flatMap(doc => {
        if (doc.mime !== 'application/pdf' || doc.sizeBytes <= 0n || doc.sizeBytes > 10485760n ||
            !doc.contentHash || !/^[0-9a-f]{64}$/.test(doc.contentHash) ||
            !doc.parseRevision || doc.parseRevision < 1 ||
            (isPlainObject(doc.parsedMeta) && doc.parsedMeta.fullParsePending === true)) return [];
        return [{
          schemaVersion: 1 as const, documentId: doc.id, contentHash: doc.contentHash,
          parseRevision: doc.parseRevision, filename: doc.filename, mimeType: 'application/pdf' as const,
          sizeBytes: Number(doc.sizeBytes), status: 'ready' as const,
        }];
      });
      return documentIds.flatMap(id => manifests.filter(doc => doc.documentId === id));
    });
  }

  async evaluate(
    ctx: RequestContext,
    companyId: string,
    dto: ContentEvidenceRequestDto,
    onlyCheckReferences = false,
  ): Promise<ContentEvidenceResponseDto> {
    const { result } = await this.evaluateWithScope(ctx, companyId, dto, onlyCheckReferences);
    return result;
  }

  // Keep the exact withdrawal list from this read for the model output check.
  // The public response and the evidence fingerprints do not include this list.
  async evaluateWithScope(
    ctx: RequestContext,
    companyId: string,
    dto: ContentEvidenceRequestDto,
    onlyCheckReferences = false,
    transaction?: Prisma.TransactionClient,
  ) {
    this.validateInput(dto);
    const evaluatedAtDate = new Date();
    const nowMs = evaluatedAtDate.getTime();

    const evaluate = async (tx: Prisma.TransactionClient) => {
      const company = await tx.companyProfile.findUnique({
        where: { id: companyId },
      });
      if (!company || company.deletedAt) {
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'company not found' },
        });
      }

      const sellerContacts = collectSellerContacts(company.businessEmail, company.publicContacts);

      const allSellerOfferings = await tx.offering.findMany({
        where: { companyId: company.id, ...LEGACY_OFFERING_SCOPE },
        orderBy: [{ confidence: 'desc' }, { name: 'asc' }],
      });
      const sellerOfferingById = new Map(
        allSellerOfferings.map((o) => [o.id.toLowerCase(), o]),
      );

      const gaps: ContentEvidenceGapDto[] = [];
      const issues: ContentEvidenceReviewIssueDto[] = [];

      const pushGap = (
        code: ContentEvidenceGapDto['code'],
        severity: ContentEvidenceGapDto['severity'],
        message: string,
        refs: {
          offeringId?: string | null;
          claimId?: string | null;
          documentId?: string | null;
          suggestedQuestion?: string | null;
        } = {},
      ) => {
        gaps.push({
          code,
          severity,
          message,
          offeringId: refs.offeringId ?? null,
          claimId: refs.claimId ?? null,
          documentId: refs.documentId ?? null,
          suggestedQuestion: refs.suggestedQuestion ?? null,
        });
      };

      const pushTopIssue = (
        code: ContentEvidenceReviewIssueDto['code'],
        message: string,
        refs: {
          claimId?: string | null;
          evidenceId?: string | null;
          offeringId?: string | null;
          documentId?: string | null;
        } = {},
      ) => {
        issues.push({
          code,
          message,
          sentenceIndex: null,
          sentence: null,
          startChar: null,
          endChar: null,
          claimId: refs.claimId ?? null,
          evidenceId: refs.evidenceId ?? null,
          offeringId: refs.offeringId ?? null,
          documentId: refs.documentId ?? null,
        });
      };

      // ── 1. 解析并严格校验产品范围（不跨卖家、不放行已取消产品）──────────────
      const selectedOfferingRows: typeof allSellerOfferings = [];
      const seenRequestedIds = new Set<string>();
      let hasBlockingOfferingError = false;

      if (dto.offeringIds.length === 0 && dto.purpose !== 'social') {
        pushGap(
          'NO_OFFERING_SELECTED',
          'warning',
          '未指定具体产品 ID，当前仅核对企业级通用已批准事实',
        );
      }

      for (const rawId of dto.offeringIds) {
        const parsedId = parseExplicitOfferingId(rawId);
        if (!parsedId) {
          hasBlockingOfferingError = true;
          pushGap('OFFERING_ID_INVALID', 'blocking', `产品标识格式不合法：${rawId.trim()}`);
          pushTopIssue('OFFERING_SCOPE_INVALID', `产品标识格式不合法：${rawId.trim()}`);
          continue;
        }
        if (seenRequestedIds.has(parsedId)) continue;
        seenRequestedIds.add(parsedId);

        const matched = sellerOfferingById.get(parsedId);
        if (!matched) {
          hasBlockingOfferingError = true;
          const foreign = await tx.offering.findUnique({
            where: { id: parsedId },
            select: { id: true, companyId: true },
          });
          if (foreign && foreign.companyId !== company.id) {
            pushGap(
              'WRONG_SELLER_OFFERING',
              'blocking',
              '请求的产品属于其他卖家档案，严禁跨主体混用规格事实',
              { offeringId: parsedId },
            );
            pushTopIssue(
              'WRONG_SELLER_OFFERING',
              '请求的产品属于其他卖家档案，已拒绝取材与放行',
              { offeringId: parsedId },
            );
          } else {
            pushGap(
              'OFFERING_NOT_FOUND',
              'blocking',
              '指定产品在当前卖家档案中不存在',
              { offeringId: parsedId },
            );
            pushTopIssue(
              'OFFERING_SCOPE_INVALID',
              '指定产品在当前卖家档案中不存在',
              { offeringId: parsedId },
            );
          }
          continue;
        }

        const isWithdrawn = readSelectionMarker(matched.attributes)?.selectedByUser === false;
        if (isWithdrawn || isNavigationNoiseOffering(matched.name)) {
          hasBlockingOfferingError = true;
          pushGap(
            'OFFERING_WITHDRAWN',
            'blocking',
            `产品「${matched.name}」已在卖家档案中取消勾选或停用，不得继续对外使用`,
            { offeringId: matched.id },
          );
          pushTopIssue(
            'OFFERING_WITHDRAWN',
            `产品「${matched.name}」已在档案中取消勾选`,
            { offeringId: matched.id },
          );
          continue;
        }

        selectedOfferingRows.push(matched);
      }

      const selectedIdSet = new Set(selectedOfferingRows.map((o) => o.id));
      const offeringSummaries: ContentEvidenceOfferingSummaryDto[] = selectedOfferingRows.map(
        (row) => ({
          id: row.id,
          name: row.name,
          description: row.description ?? null,
          source: row.source ?? null,
          sourceUrl: row.sourceUrl ?? null,
          modelCodes: [...extractModelCodes(`${row.name} ${row.description ?? ''}`)],
          snapshotDigest: offeringSnapshotDigest(row, company.id),
        }),
      );

      const excludedOfferingRows = allSellerOfferings.filter((o) => !selectedIdSet.has(o.id));
      const selectedNameNormSet = new Set(
        selectedOfferingRows.map((o) => normalizeCaseFoldOfferingName(o.name)),
      );
      const excludedOfferingNames = excludedOfferingRows
        .map((o) => normalizeExactOfferingName(o.name))
        .filter((name) => Boolean(name) && !selectedNameNormSet.has(normalizeCaseFoldOfferingName(name)));

      const withdrawnNames = dto.purpose === 'email'
        ? allSellerOfferings.filter(row => readSelectionMarker(row.attributes)?.selectedByUser === false)
            .map(row => normalizeExactOfferingName(row.name))
        : [];
      const selectedNames = selectedOfferingRows.map(row => row.name);
      const selectedModelCodePool = new Set(offeringSummaries.flatMap((o) => o.modelCodes));
      const excludedModelCodes = new Set<string>();
      for (const ex of excludedOfferingRows) {
        for (const code of extractModelCodes(ex.name)) {
          const overlapsSelected = [...selectedModelCodePool].some((sm) =>
            modelsAreCompatible(code, sm),
          );
          if (!overlapsSelected) excludedModelCodes.add(code);
        }
      }

      // ── 2. 读取该卖家全部 Claim、文档绑定与未决冲突 ─────────────────────────
      const [allClaims, docRefs, openConflicts] = await Promise.all([
        tx.claim.findMany({
          where: { workspaceId: ctx.workspaceId, companyId: company.id },
          include: { evidence: true, source: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
        tx.claimDocumentEvidence.findMany({
          where: { workspaceId: ctx.workspaceId, companyId: company.id },
        }),
        tx.knowledgeConflict.findMany({
          where: { workspaceId: ctx.workspaceId, companyId: company.id, status: 'OPEN' },
        }),
      ]);

      const docRefByClaimId = new Map(docRefs.map((r) => [r.claimId, r]));
      const openConflictClaimIds = new Set(
        openConflicts.flatMap((c) => [c.claimAId, c.claimBId]),
      );

      const docBackedClaims = allClaims.filter((c) => docRefByClaimId.has(c.id));
      const verifiedBindings: ReadonlyMap<string, VerifiedDocumentClaimBinding> =
        docBackedClaims.length > 0
          ? await loadDocumentClaimBindingsInTransaction(
              tx,
              { workspaceId: ctx.workspaceId, companyId: company.id },
              docBackedClaims,
            )
          : new Map();

      const referencedDocIds = [
        ...new Set(
          docRefs
            .map((r) => r.documentId ?? r.sourceDocumentId)
            .filter((id): id is string => Boolean(id)),
        ),
      ];
      const [sellerDocs, docChunks] =
        referencedDocIds.length > 0
          ? await Promise.all([
              tx.sellerDocument.findMany({
                where: {
                  workspaceId: ctx.workspaceId,
                  companyId: company.id,
                  id: { in: referencedDocIds },
                },
              }),
              tx.sellerDocumentChunk.findMany({
                where: {
                  workspaceId: ctx.workspaceId,
                  documentId: { in: referencedDocIds },
                },
              }),
            ])
          : [[], []];

      const sellerDocById = new Map(sellerDocs.map((d) => [d.id, d]));
      const activeChunkByDocAndSeq = new Map<string, (typeof docChunks)[number]>();
      const archivedChunkByDocRevSeq = new Map<string, (typeof docChunks)[number]>();
      for (const ch of docChunks) {
        if (ch.seq < 0 && isArchivedSellerDocumentChunk(ch.meta)) {
          const rev = archivedSellerDocumentChunkParseRevision(ch.meta);
          const origSeq = archivedSellerDocumentChunkOriginalSeq(ch.meta);
          if (rev !== null && origSeq !== null) {
            archivedChunkByDocRevSeq.set(`${ch.documentId}:${rev}:${origSeq}`, ch);
          }
        } else if (ch.seq >= 0) {
          activeChunkByDocAndSeq.set(`${ch.documentId}:${ch.seq}`, ch);
        }
      }

      // 补充从档案产品 Claim 中声明的未选产品名
      const extraExcludedNames = [...excludedOfferingNames];
      for (const claim of allClaims) {
        const pm = PROFILE_PRODUCT_CLAIM_RE.exec(claim.statement.trim());
        if (pm?.[1]) {
          const declared = normalizeExactOfferingName(pm[1]);
          if (declared && !selectedNameNormSet.has(normalizeCaseFoldOfferingName(declared))) {
            extraExcludedNames.push(declared);
          }
        }
      }
      const allExcludedOfferingNames = [...new Set(extraExcludedNames)];

      // ── 3. 产品归属判定函数 ─────────────────────────────────────────────────
      const resolveOfferingScope = (
        claim: (typeof allClaims)[number],
      ): { inScope: boolean; offeringId: string | null } => {
        if (hasBlockingOfferingError) {
          return { inScope: false, offeringId: null };
        }
        const stmt = claim.statement.trim();
        const mention = analyzeProductMentions(stmt, selectedNames, allExcludedOfferingNames);
        if (mention.mentionsExcluded) {
          return { inScope: false, offeringId: null };
        }
        const profileMatch = PROFILE_PRODUCT_CLAIM_RE.exec(stmt);
        if (profileMatch?.[1]) {
          const declaredNorm = normalizeCaseFoldOfferingName(profileMatch[1]);
          const matchedOff = selectedOfferingRows.find(
            (o) => normalizeCaseFoldOfferingName(o.name) === declaredNorm,
          );
          return matchedOff
            ? { inScope: true, offeringId: matchedOff.id }
            : { inScope: false, offeringId: null };
        }

        const stmtModels = extractModelCodes(stmt);
        if (stmtModels.size > 0) {
          if (offeringSummaries.length === 0) {
            return { inScope: false, offeringId: null };
          }
          const matchedSummaries = offeringSummaries.filter((off) =>
            [...stmtModels].some((sm) =>
              off.modelCodes.some((om) => modelsAreCompatible(sm, om)),
            ),
          );
          const hasIncompatibleModel = [...stmtModels].some((sm) => {
            const matchesSelected = [...selectedModelCodePool].some((om) =>
              modelsAreCompatible(sm, om),
            );
            const matchesExcluded = [...excludedModelCodes].some((em) =>
              modelsAreCompatible(sm, em),
            );
            return matchesExcluded || (selectedModelCodePool.size > 0 && !matchesSelected);
          });
          if (hasIncompatibleModel) {
            return { inScope: false, offeringId: null };
          }
          if (matchedSummaries.length === 1) {
            return { inScope: true, offeringId: matchedSummaries[0]!.id };
          }
          if (matchedSummaries.length > 1) {
            return { inScope: false, offeringId: null };
          }
        }

        if (mention.mentionsSelected) {
          const hitOfferings = selectedOfferingRows.filter(
            (o) => analyzeProductMentions(stmt, [o.name], []).mentionsSelected,
          );
          return {
            inScope: true,
            offeringId: hitOfferings.length === 1 ? hitOfferings[0]!.id : null,
          };
        }

        const normType = claim.type.trim().toLowerCase();
        if (normType === 'manual_spot_check') {
          return { inScope: false, offeringId: null };
        }
        if (COMPANY_WIDE_CLAIM_TYPES.has(normType)) {
          return { inScope: true, offeringId: null };
        }
        if (selectedOfferingRows.length === 1 && excludedOfferingRows.length === 0) {
          return { inScope: true, offeringId: selectedOfferingRows[0]!.id };
        }
        return { inScope: false, offeringId: null };
      };

      // ── 4. 逐条校验有效性、文档修订、审计证明、冲突与渠道用途 ──────────────
      type ClaimEvalStatus =
        | { kind: 'active'; fact: ContentEvidenceFactDto }
        | {
            kind: 'inactive';
            reason:
              | 'OUT_OF_SCOPE'
              | 'REVOKED'
              | 'EXPIRED'
              | 'UNAPPROVED'
              | 'STALE_DOCUMENT'
              | 'CONFLICT'
              | 'UNGROUNDED'
              | 'CUSTOMER_EXCLUSIVE'
              | 'PURPOSE_RESTRICTED';
            documentId: string | null;
          };

      const claimEvalById = new Map<string, ClaimEvalStatus>();
      const claimRowById = new Map(allClaims.map((c) => [c.id.toLowerCase(), c]));
      const evidenceToClaimId = new Map<string, { claimId: string; evidenceId: string }>();
      for (const c of allClaims) {
        for (const ev of c.evidence) {
          evidenceToClaimId.set(ev.id.toLowerCase(), {
            claimId: c.id.toLowerCase(),
            evidenceId: ev.id,
          });
        }
      }

      const activeFacts: ContentEvidenceFactDto[] = [];
      const inactiveClaims: InactiveSellerClaimRecord[] = [];

      for (const claim of allClaims) {
        const docRef = docRefByClaimId.get(claim.id) ?? null;
        const docId = docRef ? (docRef.documentId ?? docRef.sourceDocumentId) : null;
        const emailScope = dto.purpose === 'email' && !hasBlockingOfferingError
          ? emailOfferingScope(selectedIdSet, [
              ...claim.evidence, docRef, docId ? sellerDocById.get(docId)?.parsedMeta : null,
            ])
          : undefined;
        const scope = emailScope ?? resolveOfferingScope(claim);

        const registerInactiveForReview = (
          reason: InactiveSellerClaimRecord['reason'],
        ) => {
          inactiveClaims.push({
            id: claim.id,
            type: claim.type,
            reason,
            documentId: docId,
            certTokens: extractCertificationTokens(claim.statement),
            quantities: extractMultilingualQuantities(claim.statement),
            distinctivePhrases: extractDistinctivePhrases(claim.statement),
          });
        };

        // 先判生命周期状态，保证即便跨范围被 evidenceIds 直接点名也能给出准确失效原因
        if (claim.status === 'REVOKED') {
          claimEvalById.set(claim.id.toLowerCase(), {
            kind: 'inactive',
            reason: 'REVOKED',
            documentId: docId,
          });
          registerInactiveForReview('REVOKED');
          if (scope.inScope) {
            pushGap('CLAIM_REVOKED', 'info', '存在已人工撤回的历史事实，已从可用集合中剔除', {
              claimId: claim.id,
              offeringId: scope.offeringId,
              documentId: docId,
            });
          }
          continue;
        }

        const currentDocForRef = docRef
          ? sellerDocById.get(docRef.documentId ?? docRef.sourceDocumentId)
          : undefined;
        // 重解析自动作废的旧版未审草稿（EXPIRED + 未经人工审批 + parseRevision 落后）不是证书过期，直接静默跳过。
        if (
          docRef &&
          claim.status === 'EXPIRED' &&
          claim.verifiedBy === null &&
          currentDocForRef &&
          currentDocForRef.parseRevision !== null &&
          docRef.parseRevision < currentDocForRef.parseRevision
        ) {
          continue;
        }

        const isExpired =
          claim.status === 'EXPIRED' ||
          (claim.validUntil !== null && claim.validUntil.getTime() <= nowMs);
        if (isExpired) {
          claimEvalById.set(claim.id.toLowerCase(), {
            kind: 'inactive',
            reason: 'EXPIRED',
            documentId: docId,
          });
          registerInactiveForReview('EXPIRED');
          if (scope.inScope) {
            pushGap('CLAIM_EXPIRED', 'warning', '部分已批准事实或证书已过有效期，需更新后再使用', {
              claimId: claim.id,
              offeringId: scope.offeringId,
              documentId: docId,
            });
          }
          continue;
        }

        if (claim.status !== 'APPROVED' || requiresTypeReview(claim.source?.type, claim.type)) {
          claimEvalById.set(claim.id.toLowerCase(), {
            kind: 'inactive',
            reason: 'UNAPPROVED',
            documentId: docId,
          });
          registerInactiveForReview('UNAPPROVED');
          if (scope.inScope) {
            pushGap('CLAIM_NOT_APPROVED', 'info', '存在待人工审批的草稿事实，未批准前不对外放行', {
              claimId: claim.id,
              offeringId: scope.offeringId,
              documentId: docId,
            });
          }
          continue;
        }

        // 文档型事实：核对当前 SellerDocument 状态、parseRevision、contentHash、UTF-8 字节原句与 v4 审批证明
        let verifiedDocBinding: VerifiedDocumentClaimBinding | null = null;
        if (docRef) {
          const binding = verifiedBindings.get(claim.id) ?? null;
          if (!binding || !hasValidDocumentClaimApprovalAudit(claim, binding)) {
            claimEvalById.set(claim.id.toLowerCase(), {
              kind: 'inactive',
              reason: 'STALE_DOCUMENT',
              documentId: docId,
            });
            registerInactiveForReview('STALE_DOCUMENT');
            if (scope.inScope) {
              pushGap(
                'STALE_OR_UNAVAILABLE_DOCUMENT',
                'warning',
                '部分事实关联的卖家资料附件已替换、删除或版本升级，旧原句不予透出且需重新确认',
                { claimId: claim.id, offeringId: scope.offeringId, documentId: docId },
              );
            }
            continue;
          }
          verifiedDocBinding = binding;
        } else {
          // 非文档事实：若带审批证明，校验 v2/v3 摘要未被篡改；且不得既无证据又无人工核验
          if (
            claim.verificationProof !== null &&
            !hasValidClaimApprovalAudit({
              id: claim.id,
              workspaceId: claim.workspaceId,
              companyId: claim.companyId,
              sourceId: claim.sourceId,
              originKey: claim.originKey,
              factKey: claim.factKey,
              type: claim.type,
              statement: claim.statement,
              validUntil: claim.validUntil,
              version: claim.version,
              verifiedBy: claim.verifiedBy,
              verifiedAt: claim.verifiedAt,
              verificationMethod: claim.verificationMethod,
              verificationProof: claim.verificationProof,
            })
          ) {
            claimEvalById.set(claim.id.toLowerCase(), {
              kind: 'inactive',
              reason: 'UNGROUNDED',
              documentId: null,
            });
            if (scope.inScope) {
              pushGap('UNGROUNDED_FACT', 'warning', '部分事实的审批校验摘要与当前版本不一致，已拦截', {
                claimId: claim.id,
                offeringId: scope.offeringId,
              });
            }
            continue;
          }
          if (claim.evidence.length === 0 && claim.verificationMethod !== 'human_review') {
            claimEvalById.set(claim.id.toLowerCase(), {
              kind: 'inactive',
              reason: 'UNGROUNDED',
              documentId: null,
            });
            if (scope.inScope) {
              pushGap('UNGROUNDED_FACT', 'warning', '部分事实缺少来源原文依据，已拦截', {
                claimId: claim.id,
                offeringId: scope.offeringId,
              });
            }
            continue;
          }
        }

        if (openConflictClaimIds.has(claim.id)) {
          claimEvalById.set(claim.id.toLowerCase(), {
            kind: 'inactive',
            reason: 'CONFLICT',
            documentId: docId,
          });
          registerInactiveForReview('CONFLICT');
          if (scope.inScope) {
            pushGap('CONFLICTING_FACT', 'warning', '存在未决知识冲突（不同来源陈述矛盾），人工裁决前暂停使用', {
              claimId: claim.id,
              offeringId: scope.offeringId,
              documentId: docId,
            });
          }
          continue;
        }

        if (!scope.inScope || mentionsWithdrawnOffering(claim.statement, selectedNames, withdrawnNames)) {
          // A prohibition still applies to pasted text outside the selected product scope.
          if (claim.type.trim().toLowerCase() === FORBIDDEN_EXPRESSION_TYPE) {
            registerInactiveForReview('PURPOSE_RESTRICTED');
          }
          claimEvalById.set(claim.id.toLowerCase(), {
            kind: 'inactive',
            reason: 'OUT_OF_SCOPE',
            documentId: docId,
          });
          continue;
        }

        // 原句数值/负号/量纲与跨型号确定性一致性校验
        const sourceType = normalizeSourceType(Boolean(docRef), claim.source?.type);
        const primaryEvidence = claim.evidence[0] ?? null;
        if (verifiedDocBinding) {
          const currentDocForBinding = sellerDocById.get(verifiedDocBinding.documentId);
          const chunk =
            currentDocForBinding &&
            currentDocForBinding.parseRevision !== null &&
            verifiedDocBinding.parseRevision < currentDocForBinding.parseRevision
              ? archivedChunkByDocRevSeq.get(
                  `${verifiedDocBinding.documentId}:${verifiedDocBinding.parseRevision}:${verifiedDocBinding.chunkSeq}`,
                )
              : activeChunkByDocAndSeq.get(
                  `${verifiedDocBinding.documentId}:${verifiedDocBinding.chunkSeq}`,
                );
          const charStart = chunk
            ? Buffer.from(chunk.text, 'utf8')
                .subarray(0, verifiedDocBinding.quoteStartByte)
                .toString('utf8').length
            : (primaryEvidence?.quoteStart ?? -1);
          const charEnd =
            charStart >= 0 ? charStart + verifiedDocBinding.quote.length : undefined;
          const headingPath = chunk ? readChunkHeadingPath(chunk.meta) : undefined;
          const boundariesOk =
            !chunk ||
            charStart < 0 ||
            charEnd === undefined ||
            hasValidQuoteBoundaries(chunk.text, charStart, charEnd);
          const grounded =
            boundariesOk &&
            isClaimGroundedInQuote({
              statement: claim.statement,
              quote: verifiedDocBinding.quote,
              ...(chunk && charStart >= 0
                ? {
                    contextText: chunk.text,
                    quoteStartChar: charStart,
                    quoteEndChar: charEnd,
                  }
                : {}),
              ...(headingPath ? { headingPath } : {}),
            });
          if (!grounded) {
            claimEvalById.set(claim.id.toLowerCase(), {
              kind: 'inactive',
              reason: 'UNGROUNDED',
              documentId: docId,
            });
            pushGap('UNGROUNDED_FACT', 'warning', '事实陈述中的型号、负号或单位倍率与原句不一致，已拦截', {
              claimId: claim.id,
              offeringId: scope.offeringId,
              documentId: docId,
            });
            continue;
          }
        } else if (
          primaryEvidence?.snippet &&
          !isOperatorPlaceholderSnippet(sourceType, primaryEvidence.snippet)
        ) {
          const grounded = isClaimGroundedInQuote({
            statement: claim.statement,
            quote: primaryEvidence.snippet,
          });
          if (!grounded) {
            claimEvalById.set(claim.id.toLowerCase(), {
              kind: 'inactive',
              reason: 'UNGROUNDED',
              documentId: null,
            });
            pushGap('UNGROUNDED_FACT', 'warning', '事实陈述中的型号、负号或单位倍率与网页原文不一致，已拦截', {
              claimId: claim.id,
              offeringId: scope.offeringId,
            });
            continue;
          }
        }

        // 用途与客户专属特价门禁
        const docRow = verifiedDocBinding
          ? sellerDocById.get(verifiedDocBinding.documentId)
          : undefined;
        const boundOfferingRow = scope.offeringId
          ? sellerOfferingById.get(scope.offeringId.toLowerCase())
          : undefined;
        // An unbound claim still cannot override a selected product's
        // channel restrictions. Keep the existing document and purpose gates.
        const restrictions = emailScope
          ? selectedOfferingRows.filter(o => !emailScope.applicableIds || emailScope.applicableIds.includes(o.id))
          : [];
        const evaluatePurpose = (offeringAttributes: unknown) => evaluateAllowedPurposes({
          claimType: claim.type,
          statement: claim.statement,
          snippets: claim.evidence.map((e) => e.snippet),
          documentParsedMeta: docRow?.parsedMeta,
          offeringAttributes,
          sellerAllowedEmails: sellerContacts.emails,
        });

        const purposeEval = evaluatePurpose(boundOfferingRow?.attributes);
        for (const row of restrictions) {
          if (row === boundOfferingRow) continue;
          const allowed = evaluatePurpose(row.attributes);
          if (!allowed.allowedPurposes.includes('email')) {
            const index = purposeEval.allowedPurposes.indexOf('email');
            if (index >= 0) purposeEval.allowedPurposes.splice(index, 1);
            break;
          }
        }

        if (purposeEval.isCustomerExclusive) {
          claimEvalById.set(claim.id.toLowerCase(), {
            kind: 'inactive',
            reason: 'CUSTOMER_EXCLUSIVE',
            documentId: docId,
          });
          registerInactiveForReview('CUSTOMER_EXCLUSIVE');
          pushGap(
            'CUSTOMER_EXCLUSIVE_FACT',
            'info',
            '已自动隔离客户专属特价或独家条款，禁止跨客户复用或公开发布',
            { claimId: claim.id, offeringId: scope.offeringId, documentId: docId },
          );
          continue;
        }

        if (!purposeEval.allowedPurposes.includes(dto.purpose)) {
          claimEvalById.set(claim.id.toLowerCase(), {
            kind: 'inactive',
            reason: 'PURPOSE_RESTRICTED',
            documentId: docId,
          });
          registerInactiveForReview('PURPOSE_RESTRICTED');
          pushGap(
            'PURPOSE_NOT_ALLOWED',
            'info',
            `部分已核实资料未授权用于当前渠道（${dto.purpose}），已按用途过滤`,
            { claimId: claim.id, offeringId: scope.offeringId, documentId: docId },
          );
          continue;
        }

        const evidenceItems: ContentEvidenceItemDto[] = claim.evidence.map((ev) => {
          const matchesDocBinding =
            verifiedDocBinding !== null && docRef?.evidenceId === ev.id;
          return {
            evidenceId: ev.id,
            sourceType,
            sourceUrl: ev.sourceUrl ?? null,
            snippet: matchesDocBinding
              ? verifiedDocBinding!.quote
              : sanitizeOperatorSnippet(ev.snippet ?? null),
            quoteStart: ev.quoteStart ?? null,
            quoteEnd: ev.quoteEnd ?? null,
            documentId: matchesDocBinding ? verifiedDocBinding!.documentId : null,
            filename: matchesDocBinding ? (docRow?.filename ?? null) : null,
            parseRevision: matchesDocBinding ? verifiedDocBinding!.parseRevision : null,
            documentContentHash: matchesDocBinding
              ? verifiedDocBinding!.documentContentHash
              : (ev.sourceContentHash ?? null),
            chunkSeq: matchesDocBinding ? verifiedDocBinding!.chunkSeq : null,
            quoteStartByte: matchesDocBinding ? verifiedDocBinding!.quoteStartByte : null,
            quoteEndByte: matchesDocBinding ? verifiedDocBinding!.quoteEndByte : null,
            bindingHash: matchesDocBinding ? verifiedDocBinding!.bindingHash : null,
            fetchedAt: ev.fetchedAt ? ev.fetchedAt.toISOString() : null,
          };
        });

        const factDto: ContentEvidenceFactDto = {
          id: claim.id,
          version: claim.version,
          type: claim.type,
          factKey: claim.factKey ?? null,
          statement: claim.statement,
          offeringId: scope.offeringId,
          applicableOfferingIds: emailScope?.applicableIds ?? (scope.offeringId
            ? [scope.offeringId]
            : offeringSummaries.map((o) => o.id)),
          primaryEvidenceId: evidenceItems[0]?.evidenceId ?? null,
          versionedRef: `${claim.id}@v${claim.version}`,
          allowedPurposes: purposeEval.allowedPurposes,
          units: extractMultilingualQuantities(claim.statement),
          validUntil: claim.validUntil ? claim.validUntil.toISOString() : null,
          verifiedAt: claim.verifiedAt ? claim.verifiedAt.toISOString() : null,
          verificationMethod: claim.verificationMethod ?? null,
          evidence: evidenceItems,
        };

        activeFacts.push(factDto);
        claimEvalById.set(claim.id.toLowerCase(), { kind: 'active', fact: factDto });
      }

      // ── 5. 关键业务维度缺项（如未知交期提示补问、绝不编造日期）────────────
      const hasApprovedLeadTime = activeFacts.some(isFactCoveringLeadTime);
      if (!hasBlockingOfferingError) {
        if (activeFacts.length === 0) {
          pushGap(
            'NO_APPROVED_FACTS',
            'blocking',
            '当前卖家与所选产品在该用途下暂无可用已批准事实，请先完成资料审批',
          );
          pushTopIssue(
            'NO_APPROVED_FACTS',
            '当前卖家与所选产品在该用途下暂无可用已批准事实',
          );
        } else if (offeringSummaries.length > 0) {
          if (!activeFacts.some(isFactCoveringSpecification)) {
            pushGap(
              'MISSING_SPECIFICATION',
              'warning',
              '当前已选产品缺少已批准的规格参数或技术能力描述',
              {
                offeringId: offeringSummaries.length === 1 ? offeringSummaries[0]!.id : null,
                suggestedQuestion: '建议补充并审批该产品的核心规格参数后再对外承诺技术指标。',
              },
            );
          }
          if (!hasApprovedLeadTime) {
            pushGap(
              'MISSING_LEAD_TIME',
              'warning',
              '当前已选产品缺少已核实的交期事实',
              {
                offeringId: offeringSummaries.length === 1 ? offeringSummaries[0]!.id : null,
                suggestedQuestion:
                  '当前资料未登记交期，请向生产/仓库核实排期并向买家确认期望交货日期，切勿自行编造交付时间。',
              },
            );
          }
          if (
            (dto.purpose === 'email' || dto.purpose === 'whatsapp') &&
            !activeFacts.some(isFactCoveringMoq)
          ) {
            pushGap(
              'MISSING_MOQ',
              'info',
              '当前已选产品未登记标准最小起订量（MOQ）',
              {
                offeringId: offeringSummaries.length === 1 ? offeringSummaries[0]!.id : null,
                suggestedQuestion: '可向买家询问预计采购数量后再确认对应起订要求。',
              },
            );
          }
        }
      }

      // ── 6. 计算确定性证据修订指纹与六维复合缓存键 ─────────────────────────
      const evidenceRevision = canonicalJsonHash({
        contract: 'r11-evidence-revision/v1',
        companyId: company.id.toLowerCase(),
        companyVersion: company.version,
        offerings: offeringSummaries.map((o) => ({
          id: o.id.toLowerCase(),
          snapshotDigest: o.snapshotDigest,
        })),
        facts: activeFacts.map((f) => ({
          id: f.id.toLowerCase(),
          version: f.version,
          type: f.type,
          statement: f.statement,
          offeringId: f.offeringId?.toLowerCase() ?? null,
          allowedPurposes: f.allowedPurposes,
          validUntil: f.validUntil,
          evidence: f.evidence.map((e) => ({
            evidenceId: e.evidenceId.toLowerCase(),
            documentId: e.documentId?.toLowerCase() ?? null,
            parseRevision: e.parseRevision,
            documentContentHash: e.documentContentHash,
            bindingHash: e.bindingHash,
            snippet: e.snippet,
          })),
        })),
      });

      const grantedScopes = [...new Set(ctx.scopes ?? [])].sort();
      const cacheKey = canonicalJsonHash({
        contract: 'r11-content-cache-key/v1',
        workspaceId: ctx.workspaceId.toLowerCase(),
        companyId: company.id.toLowerCase(),
        offeringIds: [...offeringSummaries.map((o) => o.id.toLowerCase())].sort(),
        purpose: dto.purpose,
        scopes: grantedScopes,
        evidenceRevision,
      });

      if (
        dto.expectedEvidenceRevision !== undefined &&
        dto.expectedEvidenceRevision !== evidenceRevision
      ) {
        pushTopIssue(
          'EVIDENCE_REVISION_CHANGED',
          '底层卖家事实、产品快照或附件版本已发生变化，请按当前最新有效事实重新核对',
        );
      }

      if (dto.expectedCacheKey !== undefined && dto.expectedCacheKey !== cacheKey) {
        pushTopIssue(
          'STALE_CACHE_KEY',
          '缓存键已失效（空间、卖家、产品、用途、权限或证据修订已变更），旧缓存不得直接放行',
        );
      }

      // ── 7. 校验调用方显式传入的 evidenceIds（含 @v<version> 锁定）─────────
      const explicitFactIds = new Set<string>();
      const explicitEvidenceIds = new Set<string>();

      if (dto.evidenceIds !== undefined) {
        for (const rawToken of dto.evidenceIds) {
          const trimmed = rawToken.trim();
          const m = EVIDENCE_REF_TOKEN_RE.exec(trimmed);
          if (!m) {
            pushTopIssue('EVIDENCE_NOT_FOUND', `无效的证据或事实标识：${trimmed}`);
            continue;
          }
          const targetId = m[1]!.toLowerCase();
          const pinnedVersion = m[2] !== undefined ? Number(m[2]) : null;

          const directClaim = claimRowById.get(targetId);
          const mappedEv = evidenceToClaimId.get(targetId);
          const resolvedClaimId = directClaim ? directClaim.id.toLowerCase() : mappedEv?.claimId;
          const resolvedEvidenceId = mappedEv?.evidenceId ?? null;

          if (!resolvedClaimId) {
            const [foreignClaim, foreignEv] = await Promise.all([
              tx.claim.findUnique({
                where: { id: targetId },
                select: { id: true, companyId: true },
              }),
              tx.evidence.findUnique({
                where: { id: targetId },
                select: { id: true, claimId: true },
              }),
            ]);
            let belongsToAnotherSeller = Boolean(
              foreignClaim && foreignClaim.companyId !== company.id,
            );
            if (!belongsToAnotherSeller && foreignEv) {
              const parentClaim = await tx.claim.findUnique({
                where: { id: foreignEv.claimId },
                select: { companyId: true },
              });
              belongsToAnotherSeller = Boolean(
                parentClaim && parentClaim.companyId !== company.id,
              );
            }
            if (belongsToAnotherSeller) {
              pushTopIssue(
                'WRONG_SELLER_EVIDENCE',
                '引用的证据属于其他卖家档案，严禁跨卖家借用证据',
                { evidenceId: foreignEv ? targetId : null, claimId: foreignClaim ? targetId : null },
              );
            } else {
              pushTopIssue('EVIDENCE_NOT_FOUND', `找不到指定的证据或事实：${trimmed}`, {
                evidenceId: targetId,
              });
            }
            continue;
          }

          const claimRow = claimRowById.get(resolvedClaimId)!;
          const evalState = claimEvalById.get(resolvedClaimId);

          if (!evalState || evalState.kind === 'inactive') {
            const reason = evalState?.reason ?? 'OUT_OF_SCOPE';
            const docId = evalState?.documentId ?? null;
            if (reason === 'REVOKED') {
              pushTopIssue('EVIDENCE_REVOKED', '文稿引用的事实或认证已被人工撤回，停止放行', {
                claimId: claimRow.id,
                evidenceId: resolvedEvidenceId,
                documentId: docId,
              });
            } else if (reason === 'EXPIRED') {
              pushTopIssue('EVIDENCE_EXPIRED', '文稿引用的事实或证书已过有效期，停止放行', {
                claimId: claimRow.id,
                evidenceId: resolvedEvidenceId,
                documentId: docId,
              });
            } else if (reason === 'UNAPPROVED') {
              pushTopIssue('EVIDENCE_NOT_APPROVED', '文稿引用了尚未人工审批通过的草稿事实，停止放行', {
                claimId: claimRow.id,
                evidenceId: resolvedEvidenceId,
                documentId: docId,
              });
            } else if (reason === 'STALE_DOCUMENT') {
              pushTopIssue(
                'EVIDENCE_DOCUMENT_STALE',
                '文稿依赖的卖家资料附件已替换、删除或版本变更，旧依据不再有效',
                {
                  claimId: claimRow.id,
                  evidenceId: resolvedEvidenceId,
                  documentId: docId,
                },
              );
            } else if (reason === 'CONFLICT') {
              pushTopIssue('EVIDENCE_IN_CONFLICT', '文稿引用的事实处于未决冲突状态，停止放行', {
                claimId: claimRow.id,
                evidenceId: resolvedEvidenceId,
              });
            } else if (reason === 'CUSTOMER_EXCLUSIVE') {
              pushTopIssue(
                'CUSTOMER_EXCLUSIVE_FACT',
                '客户专属特价或独家协议受对端隔离保护，不得在此场景放行',
                {
                  claimId: claimRow.id,
                  evidenceId: resolvedEvidenceId,
                },
              );
            } else if (reason === 'PURPOSE_RESTRICTED') {
              pushTopIssue(
                'PURPOSE_NOT_ALLOWED',
                `引用的事实未授权用于当前渠道（${dto.purpose}）`,
                {
                  claimId: claimRow.id,
                  evidenceId: resolvedEvidenceId,
                  documentId: docId,
                },
              );
            } else {
              pushTopIssue(
                'EVIDENCE_OUT_OF_PRODUCT_SCOPE',
                '引用的事实不属于本次选定的产品范围或原句校验未通过',
                {
                  claimId: claimRow.id,
                  evidenceId: resolvedEvidenceId,
                },
              );
            }
            continue;
          }

          if (pinnedVersion !== null && evalState.fact.version !== pinnedVersion) {
            pushTopIssue(
              'STALE_FACT_VERSION',
              `事实版本已更新（提交版本 v${pinnedVersion}，当前获批版本 v${evalState.fact.version}），重批后只能使用当前获批版本`,
              {
                claimId: evalState.fact.id,
                evidenceId: resolvedEvidenceId ?? evalState.fact.primaryEvidenceId,
              },
            );
            continue;
          }

          explicitFactIds.add(evalState.fact.id);
          const evId = resolvedEvidenceId ?? evalState.fact.primaryEvidenceId;
          if (evId) explicitEvidenceIds.add(evId);
        }
      }

      // ── 8. 可选确定性草稿拼装 + 正文逐句复核与归因 ────────────────────────
      const generatedDraft =
        dto.text === undefined && !onlyCheckReferences
          ? buildDeterministicDraft({
              companyName: company.name,
              companyWebsite: company.website,
              purpose: dto.purpose,
              offerings: offeringSummaries,
              facts: activeFacts,
              gaps,
            })
          : undefined;

      const textToReview = dto.text !== undefined ? dto.text : (generatedDraft ?? null);

      let attributions: ContentEvidenceResponseDto['review']['attributions'] = [];
      const matchedFactIds = new Set<string>(textToReview ? [] : explicitFactIds);
      const matchedEvidenceIds = new Set<string>(textToReview ? [] : explicitEvidenceIds);

      if (dto.text !== undefined && !dto.text.trim()) {
        pushTopIssue('NO_APPROVED_FACTS', '待复核正文不能为空白文本');
      } else if (textToReview !== null && textToReview.trim()) {
        const textReview = reviewContentText({
          text: textToReview,
          purpose: dto.purpose,
          selectedOfferings: offeringSummaries,
          excludedOfferingNames: dto.purpose === 'email' ? withdrawnNames : allExcludedOfferingNames,
          excludedModelCodes,
          activeFacts,
          inactiveClaims,
          hasApprovedLeadTime,
          sellerAllowedEmails: sellerContacts.emails,
          sellerAllowedPhones: sellerContacts.phones,
        });
        issues.push(...textReview.issues);
        attributions = textReview.attributions;
        for (const fid of textReview.matchedFactIds) matchedFactIds.add(fid);
        for (const eid of textReview.matchedEvidenceIds) matchedEvidenceIds.add(eid);
      } else if (dto.text === undefined && dto.evidenceIds === undefined) {
        for (const f of activeFacts) {
          matchedFactIds.add(f.id);
          if (f.primaryEvidenceId) matchedEvidenceIds.add(f.primaryEvidenceId);
        }
      }

      const result: ContentEvidenceResponseDto = {
        companyId: company.id,
        companyName: company.name,
        companyVersion: company.version,
        purpose: dto.purpose,
        offeringIds: offeringSummaries.map((o) => o.id),
        offerings: offeringSummaries,
        evidenceRevision,
        cacheKey,
        evaluatedAt: evaluatedAtDate.toISOString(),
        facts: activeFacts,
        gaps,
        ...(generatedDraft !== undefined ? { draft: generatedDraft } : {}),
        review: {
          allowed: issues.length === 0,
          reviewedText: textToReview,
          matchedFactIds: [...matchedFactIds],
          matchedEvidenceIds: [...matchedEvidenceIds],
          issues,
          attributions,
        },
      };
      return { result, withdrawnNames };
    };
    return transaction ? evaluate(transaction) : this.prisma.withWorkspace(ctx.workspaceId, evaluate);
  }
}
