import { LEGACY_OFFERING_SCOPE } from './offering-identity';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { TemporalClient } from '../temporal/temporal.client';
import { lockCompanyProfile, readUnderstandingState } from './understanding-state';
import { captureUnderstandingCommand, understandingConflict } from './understanding-recovery';
import type { RequestContext } from '../auth/request-context';
import {
  buildProfileClaimDraftSpecs,
  synthesizeProfileClaimDrafts,
} from '../claim/profile-claim-drafts';
import { PrismaService } from '../prisma/prisma.service';
import { SellerDocumentClaimsService } from '../seller-knowledge/seller-document-claims.service';
import type {
  RecomputeUnderstandingDto,
  RecomputeUnderstandingResponseDto,
} from './dto/recompute-understanding.dto';
import { readSelectionMarker } from './offering-selection';

/**
 * 零成本企业理解重算：把档案字段（industry / targetMarkets / active offerings）与
 * 尚未抽取（或 force=true）的 ready 卖家资料确定性转为 NEEDS_REVIEW Claim 草稿，
 * 并标记 seller_document.facts_extracted_at。不触发网页抓取、不调模型，
 * 且绝不将已激活（ACTIVE）档案降级。
 */
@Injectable()
export class CompanyUnderstandingRecomputeService {
  private readonly inFlight = new Set<string>();

  constructor(
    private readonly prisma: PrismaService,
    private readonly documentClaims: SellerDocumentClaimsService,
    private readonly temporal: TemporalClient,
  ) {}

  async recompute(
    ctx: RequestContext,
    companyId: string,
    dto: RecomputeUnderstandingDto = {},
  ): Promise<RecomputeUnderstandingResponseDto> {
    if (dto.documentIds === null || dto.force === null) {
      throw new BadRequestException({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'documentIds 与 force 不能为 null',
        },
      });
    }

    const key = `${ctx.workspaceId}:${companyId}`.toLowerCase();
    if (this.inFlight.has(key)) {
      throw new ConflictException({
        error: { code: 'UNDERSTANDING_IN_PROGRESS', message: '档案正在重算，请稍后刷新' },
      });
    }
    this.inFlight.add(key);
    try {
      return await this.recomputeOnce(ctx, companyId, dto);
    } finally {
      this.inFlight.delete(key);
    }
  }

  private async recomputeOnce(ctx: RequestContext, companyId: string, dto: RecomputeUnderstandingDto) {
    const prep = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await lockCompanyProfile(tx, ctx.workspaceId, companyId);
      const company = await tx.companyProfile.findUnique({
        where: { id: companyId },
        select: {
          id: true,
          status: true,
          workspaceId: true,
          website: true,
          understandingFailedAt: true,
          deletedAt: true,
          industry: true,
          targetMarkets: true,
        },
      });
      if (!company || company.deletedAt) {
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'company not found' },
        });
      }
      if (company.status === 'ENRICHING' ||
          (company.status === 'DRAFT' && await readUnderstandingState(tx, company) === 'queued')) {
        return {
          blocked: true as const,
          status: company.status,
          command: await captureUnderstandingCommand(tx, ctx.workspaceId, company.id, company.website),
        };
      }

      const [offerings, docs] = await Promise.all([
        tx.offering.findMany({
          where: { companyId, ...LEGACY_OFFERING_SCOPE },
          select: { name: true, attributes: true },
        }),
        tx.sellerDocument.findMany({
          where: {
            companyId,
            deletedAt: null,
            status: 'ready',
            ...(dto.documentIds !== undefined
              ? { id: { in: dto.documentIds } }
              : {}),
            ...(dto.force ? {} : { factsExtractedAt: null }),
          },
          select: { id: true, parseRevision: true, contentHash: true, factsExtractedAt: true },
          orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        }),
      ]);

      const activeOfferings = offerings
        .filter((o) => readSelectionMarker(o.attributes)?.selectedByUser !== false)
        .map((o) => o.name);
      const draftSpecs = buildProfileClaimDraftSpecs({
        industry: company.industry,
        targetMarkets: company.targetMarkets,
        offeringNames: activeOfferings,
      });
      const profileResult =
        draftSpecs.length > 0
          ? await synthesizeProfileClaimDrafts(tx, {
              workspaceId: ctx.workspaceId,
              companyId,
              specs: draftSpecs,
            })
          : { created: 0, skipped: 0, createdClaimIds: [] };

      return {
        blocked: false as const,
        status: company.status,
        docs,
        profileDraftsCreated: profileResult.created,
      };
    });

    if (prep.blocked) {
      throw await understandingConflict(this.temporal, ctx.workspaceId, prep.status, prep.command);
    }

    const changed = () => new ConflictException({
      error: { code: 'DOCUMENT_CLAIM_SOURCE_CHANGED', message: '资料已变更或已被重算，请刷新后核对' },
    });
    let draftsCreated = 0;
    for (const doc of prep.docs) {
      const suggested = await this.documentClaims.suggestClaimCandidates(ctx, companyId, doc.id);
      if (suggested.parseRevision !== doc.parseRevision ||
          suggested.candidates.some(c => c.reference.documentContentHash !== doc.contentHash)) throw changed();
      // createDraft 按版本和原文位置去重。其他实例并发时只统计首次创建的草稿。
      for (const candidate of suggested.candidates) {
        const draft = await this.documentClaims.createDraft(ctx, companyId, doc.id, candidate);
        if (!draft.replayed) draftsCreated++;
      }
      const marked = await this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
        tx.sellerDocument.updateMany({
          where: {
            id: doc.id,
            companyId,
            status: 'ready',
            deletedAt: null,
            parseRevision: doc.parseRevision,
            contentHash: doc.contentHash,
            factsExtractedAt: doc.factsExtractedAt,
          },
          data: { factsExtractedAt: new Date() },
        }),
      );
      if (!marked.count) throw changed();
    }

    return {
      companyId,
      status: prep.status,
      documentsScanned: prep.docs.length,
      draftsCreated,
      profileDraftsCreated: prep.profileDraftsCreated,
    };
  }
}
