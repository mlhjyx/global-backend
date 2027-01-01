import { eligibleWebsiteType } from '../claim/website-claim-types';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { RequestContext } from '../auth/request-context';
import { CreateCompanyDto } from './dto/create-company.dto';
import { UpdateCompanyDto } from './dto/update-company.dto';
import { assertPublicHttpUrl } from '../adapters/url-guard';
import { CUSTOMER_COMMAND_VERSION } from '../temporal/customer-command';
import { TemporalClient } from '../temporal/temporal.client';
import { cancelTenantOrLegacyWorkflow } from '../temporal/tenant-workflow-id';
import { operationIdentity } from '../execution-limits/operation-identity';
import {
  buildProfileClaimDraftSpecs,
  synthesizeProfileClaimDrafts,
} from '../claim/profile-claim-drafts';
import { resolveIndustrySelection } from './industry-selection';
import { readStuckUnderstanding } from './understanding-recovery';
import { readSelectionMarker } from './offering-selection';
import { createUniqueOfferings, LEGACY_OFFERING_SCOPE } from './offering-identity';
import { assertSellerWebsiteAllowed, buildCompanySummaryPatch } from './seller-source-allowlist';
import {
  cancelRunningUnderstandingStageRuns,
  FAST_OFFERING_SOURCE,
  isUnderstandingTwoStageEnabled,
  lockCompanyProfile,
  normalizeWebsiteUrl,
  readLatestDeepStageRun,
  readLatestDeepStageStateByCompanies,
  readUnderstandingState,
  toCompanyDeepState,
  upsertUnderstandingStageRunStarted,
  type CompanyUnderstandingDeepState,
} from './understanding-state';

type CompanyRow = Prisma.CompanyProfileGetPayload<Record<string, never>>;
type CompanyRowWithDeepState = CompanyRow & {
  understandingDeepState?: CompanyUnderstandingDeepState;
};

function restoreCompany(value: unknown): CompanyRow | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const candidate =
    record.schemaVersion === 'company-authority-replay/v1'
      ? record.company
      : record;
  if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) {
    return null;
  }
  const stored = candidate as CompanyRow & {
    createdAt: string | Date;
    updatedAt: string | Date;
  };
  if (typeof stored.id !== 'string') return null;
  return {
    ...stored,
    createdAt: new Date(stored.createdAt),
    updatedAt: new Date(stored.updatedAt),
  } as CompanyRow;
}

function idempotencyConflict(): ConflictException {
  return new ConflictException({
    error: {
      code: 'IDEMPOTENCY_CONFLICT',
      message: 'idempotency key is already bound to another request',
    },
  });
}

@Injectable()
export class CompanyService {
  constructor(
    private readonly prisma: PrismaService,
    @Optional() private readonly temporal?: TemporalClient,
  ) {}

  /**
   * Create a DRAFT profile and append the event that will drive understanding.
   * website 先过我方侧 SSRF 守卫（PRD 10.7.3）；Idempotency-Key 重放返回首个结果
   * （PRD 11.16）。
   */
  async create(
    ctx: RequestContext,
    dto: CreateCompanyDto,
    idempotencyKey?: string,
  ): Promise<{
    company: CompanyRow;
    replayed: boolean;
    understanding: 'started' | 'not_started';
  }> {
    if (!dto.website && !dto.name) {
      throw new BadRequestException({
        error: {
          code: 'VALIDATION_ERROR',
          message: 'website 与 name 至少提供一个',
        },
      });
    }
    const scope = operationIdentity({
      operation: 'POST /companies',
      body: {
        ...(dto.website !== undefined ? { website: dto.website } : {}),
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.industry !== undefined ? { industry: dto.industry } : {}),
        ...(dto.targetMarkets !== undefined
          ? { targetMarkets: dto.targetMarkets }
          : {}),
        ...(dto.products !== undefined ? { products: dto.products } : {}),
        ...(dto.uniqueOfferings !== undefined ? {
          uniqueOfferings: dto.uniqueOfferings.map(({ name, identityNamespace, identityKey }) => ({
            name, identityNamespace, identityKey,
          })),
        } : {}),
        ...(dto.businessEmail !== undefined
          ? { businessEmail: dto.businessEmail }
          : {}),
      },
    });
    if (idempotencyKey) {
      const prior = await this.readPrior(ctx, idempotencyKey);
      if (prior) return this.replay(prior, scope.requestSha256);
    }

    if (dto.website) {
      assertSellerWebsiteAllowed(dto.website);
      await assertPublicHttpUrl(dto.website);
    }
    const companyId = randomUUID();

    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      if (idempotencyKey) {
        const prior = await tx.idempotencyKey.findUnique({
          where: {
            workspaceId_endpoint_key: {
              workspaceId: ctx.workspaceId,
              endpoint: 'POST /companies',
              key: idempotencyKey,
            },
          },
        });
        if (prior) {
          return this.replay(prior, scope.requestSha256);
        }
      }

      // JIT-provision the tenant anchor so domain FKs resolve.
      await tx.workspace.upsert({
        where: { id: ctx.workspaceId },
        update: {},
        create: { id: ctx.workspaceId },
      });

      const company = await tx.companyProfile.create({
        data: {
          id: companyId,
          workspaceId: ctx.workspaceId,
          name:
            dto.name ??
            (dto.website ? new URL(dto.website).hostname : '未命名企业'),
          website: dto.website ?? null,
          ...(dto.industry !== undefined ? { industry: dto.industry } : {}),
          ...(dto.targetMarkets !== undefined
            ? { targetMarkets: dto.targetMarkets }
            : {}),
          ...(dto.businessEmail !== undefined
            ? { businessEmail: dto.businessEmail }
            : {}),
          ...buildCompanySummaryPatch(dto.productDescription),
          status: 'DRAFT',
        },
      });

      // 注册引导填写的主营产品即卖家事实 SoR（D16）：落 Offering(source=onboarding)。
      if (dto.products && dto.products.length > 0) {
        await tx.offering.createMany({
          data: dto.products.map((name) => ({
            workspaceId: ctx.workspaceId,
            companyId: company.id,
            name,
            source: 'onboarding',
          })),
          skipDuplicates: true,
        });
      }
      await createUniqueOfferings(tx, ctx.workspaceId, company.id, dto.uniqueOfferings);

      // P5（设计 2026-11-08-p5-user-loop §4）：注册引导档案事实 → 可审批的 Claim 草稿
      // （NEEDS_REVIEW）。解决「新空间无已批准 Claim → ICP 被 NO_APPROVED_CLAIMS 卡死」；
      // 无官网/理解失败的空间同样可用。人工审批后才进入下游，不是自动事实。
      const draftSpecs = buildProfileClaimDraftSpecs({
        industry: dto.industry,
        targetMarkets: dto.targetMarkets,
        offeringNames: dto.products ?? [],
        summary: dto.productDescription,
      });
      if (draftSpecs.length > 0) {
        await synthesizeProfileClaimDrafts(tx, {
          workspaceId: ctx.workspaceId,
          companyId: company.id,
          specs: draftSpecs,
        });
      }

      // Transactional outbox (ADR-009): understanding pipeline consumes this.
      if (dto.website) {
        await tx.outboxEvent.create({
          data: {
            workspaceId: ctx.workspaceId,
            eventType: 'CompanyProfileCreated',
            schemaVersion: CUSTOMER_COMMAND_VERSION,
            aggregateType: 'CompanyProfile',
            aggregateId: company.id,
            payload: {
              website: dto.website,
            },
          },
        });
      }

      if (idempotencyKey) {
        await tx.idempotencyKey.create({
          data: {
            workspaceId: ctx.workspaceId,
            endpoint: 'POST /companies',
            key: idempotencyKey,
            requestHash: scope.requestSha256,
            response: company as unknown as Prisma.InputJsonValue,
          },
        });
      }

      return {
        company,
        replayed: false,
        understanding: dto.website
          ? ('started' as const)
          : ('not_started' as const),
      };
    });
  }

  private readPrior(ctx: RequestContext, idempotencyKey: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
      tx.idempotencyKey.findUnique({
        where: {
          workspaceId_endpoint_key: {
            workspaceId: ctx.workspaceId,
            endpoint: 'POST /companies',
            key: idempotencyKey,
          },
        },
      }),
    );
  }

  private replay(
    prior: { response: Prisma.JsonValue; requestHash: string | null },
    requestSha256: string,
  ): {
    company: CompanyRow;
    replayed: true;
    understanding: 'started' | 'not_started';
  } {
    const company = restoreCompany(prior.response);
    if (prior.requestHash !== requestSha256 || !company) {
      throw idempotencyConflict();
    }
    return {
      company,
      replayed: true,
      understanding: company.website ? 'started' : 'not_started',
    };
  }



  async list(ctx: RequestContext, limit: number, cursor?: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const rows = await tx.companyProfile.findMany({
        where: { deletedAt: null },
        take: limit + 1,
        ...(cursor ? { cursor: { id: cursor }, skip: 1 } : {}),
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
      });
      const hasMore = rows.length > limit;
      const data = hasMore ? rows.slice(0, limit) : rows;
      const deepStates = await readLatestDeepStageStateByCompanies(tx, ctx.workspaceId, data);
      return {
        data: data.map((row) => ({
          ...row,
          understandingDeepState: deepStates.get(row.id) ?? null,
        })),
        nextCursor: hasMore ? data[data.length - 1].id : null,
        hasMore,
      };
    });
  }

  async get(ctx: RequestContext, id: string): Promise<CompanyRowWithDeepState> {
    // RLS confines findUnique to this workspace → cross-tenant reads return null → 404.
    const company = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const row = await tx.companyProfile.findUnique({ where: { id } });
      if (!row || row.deletedAt) return null;
      const latestDeep = await readLatestDeepStageRun(tx, row);
      return {
        ...row,
        understandingDeepState: toCompanyDeepState(latestDeep),
      };
    });
    if (!company) {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'company not found' } });
    }
    return company;
  }

  /**
   * 编辑公司档案（2026-11-03）：只开放卖家自查事实（D16）与官网；DRAFT 内可改。
   * 补官网后由调用方另取 quote/Grant 调 retry 端点启动理解——PATCH 本身不消费 Grant。
   */
  async update(ctx: RequestContext, id: string, dto: UpdateCompanyDto, expectedVersion?: number) {
    await this.assertProfileWebsite(dto.website);
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await lockCompanyProfile(tx, ctx.workspaceId, id);
      const company = await this.findProfile(tx, ctx, id);
      this.assertEditable(company);
      if (expectedVersion !== undefined) this.assertProfileVersion(company.version, expectedVersion);
      return this.updateProfile(tx, id, dto);
    });
  }

  async submitProfileSuggestion(
    ctx: RequestContext,
    companyId: string,
    expectedVersion: number,
    dto: UpdateCompanyDto,
  ) {
    // DTO 字段均已由 ValidationPipe 白名单校验；未提交的字段不写入建议。
    const patch: Prisma.InputJsonObject = Object.fromEntries(
      Object.entries(dto).filter(([, value]) => value !== undefined),
    );
    if (Object.keys(patch).length === 0) {
      throw new BadRequestException({
        error: { code: 'VALIDATION_ERROR', message: '至少提供一项档案修改' },
      });
    }
    await this.assertProfileWebsite(dto.website);
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await lockCompanyProfile(tx, ctx.workspaceId, companyId);
      const company = await this.findProfile(tx, ctx, companyId);
      this.assertEditable(company);
      this.assertProfileVersion(company.version, expectedVersion);
      if (dto.industryCode !== undefined) {
        await resolveIndustrySelection(tx, { industry: dto.industry, industryCode: dto.industryCode });
      }

      const existing = await tx.companyProfileSuggestion.findFirst({
        where: {
          workspaceId: ctx.workspaceId,
          companyId,
          submittedBy: ctx.userId,
          baseVersion: expectedVersion,
          status: 'PENDING',
          patch: { equals: patch },
        },
      });
      return existing ?? tx.companyProfileSuggestion.create({
        data: { workspaceId: ctx.workspaceId, companyId, submittedBy: ctx.userId, baseVersion: expectedVersion, patch },
      });
    });
  }

  listProfileSuggestions(ctx: RequestContext, companyId: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await this.findProfile(tx, ctx, companyId);
      return tx.companyProfileSuggestion.findMany({
        where: { workspaceId: ctx.workspaceId, companyId, status: 'PENDING' },
        orderBy: [{ createdAt: 'asc' }, { id: 'asc' }],
        take: 50,
      });
    });
  }

  async reviewProfileSuggestion(
    ctx: RequestContext,
    companyId: string,
    suggestionId: string,
    decision: 'APPROVED' | 'REJECTED',
  ) {
    const where = { id: suggestionId, workspaceId: ctx.workspaceId, companyId };
    let validatedWebsite: string | undefined;
    if (decision === 'APPROVED') {
      // Close the tenant-scoped read transaction before resolving the website.
      validatedWebsite = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
        const company = await this.findProfile(tx, ctx, companyId);
        const suggestion = await tx.companyProfileSuggestion.findFirst({ where });
        if (suggestion?.status !== 'PENDING') return undefined;
        this.assertEditable(company);
        this.assertProfileVersion(company.version, suggestion.baseVersion);
        return (suggestion.patch as UpdateCompanyDto).website;
      });
      await this.assertProfileWebsite(validatedWebsite);
    }

    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await lockCompanyProfile(tx, ctx.workspaceId, companyId);
      const company = await this.findProfile(tx, ctx, companyId);
      const suggestion = await tx.companyProfileSuggestion.findFirst({ where });
      if (!suggestion) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'profile suggestion not found' } });
      }
      if (suggestion.status === decision) return suggestion;
      if (suggestion.status !== 'PENDING') {
        throw new ConflictException({
          error: { code: 'PROFILE_SUGGESTION_ALREADY_REVIEWED', message: 'profile suggestion has already been reviewed' },
        });
      }
      if (decision === 'APPROVED') {
        this.assertEditable(company);
        this.assertProfileVersion(company.version, suggestion.baseVersion);
        const patch = suggestion.patch as UpdateCompanyDto;
        if (patch.website !== validatedWebsite) {
          throw new ConflictException({
            error: { code: 'PROFILE_SUGGESTION_STALE', message: 'profile suggestion changed during validation' },
          });
        }
        await this.updateProfile(tx, companyId, patch);
      }
      return tx.companyProfileSuggestion.update({
        where: { id: suggestion.id },
        data: { status: decision, reviewedBy: ctx.userId, reviewedAt: new Date() },
      });
    });
  }

  private async findProfile(tx: Prisma.TransactionClient, ctx: RequestContext, id: string) {
    const company = await tx.companyProfile.findFirst({
      where: { id, workspaceId: ctx.workspaceId, deletedAt: null },
    });
    if (!company) {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'company not found' } });
    }
    return company;
  }

  private assertEditable(company: CompanyRow): void {
    if (company.status !== 'DRAFT') {
      throw new ConflictException({
        error: { code: 'COMPANY_NOT_EDITABLE', message: '只有 DRAFT 档案可以编辑' },
      });
    }
  }

  private assertProfileVersion(currentVersion: number, expectedVersion: number): void {
    if (currentVersion !== expectedVersion) {
      throw new ConflictException({
        error: { code: 'PROFILE_SUGGESTION_STALE', message: 'profile has changed since the suggested edit' },
      });
    }
  }

  private async assertProfileWebsite(website: string | undefined): Promise<void> {
    if (website === undefined) return;
    assertSellerWebsiteAllowed(website);
    await assertPublicHttpUrl(website);
  }

  private async updateProfile(tx: Prisma.TransactionClient, id: string, dto: UpdateCompanyDto) {
    const data: Prisma.CompanyProfileUpdateInput = { version: { increment: 1 } };
    if (dto.name !== undefined) data.name = dto.name.trim();
    if (dto.website !== undefined) data.website = dto.website;
    if (dto.industryCode !== undefined) {
      const industry = await resolveIndustrySelection(tx, {
        industry: dto.industry,
        industryCode: dto.industryCode,
      });
      data.industry = industry.industry;
      data.industryCode = industry.industryCode;
    } else if (dto.industry !== undefined) {
      // 改成自由文本时清空旧受控码，避免行业两列不同源。
      data.industry = dto.industry.trim();
      data.industryCode = null;
    }
    if (dto.targetMarkets !== undefined) data.targetMarkets = dto.targetMarkets;
    if (dto.businessEmail !== undefined) data.businessEmail = dto.businessEmail.trim();
    if (dto.productDescription !== undefined) data.summary = dto.productDescription.trim();
    return tx.companyProfile.update({ where: { id }, data });
  }

  /** 软删除 DRAFT 档案（2026-11-03）：行保留、列表/详情不再可见；物理删除归 owner/DSR。 */
  async remove(ctx: RequestContext, id: string): Promise<{ id: string }> {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await lockCompanyProfile(tx, ctx.workspaceId, id);
      const company = await tx.companyProfile.findUnique({ where: { id } });
      if (!company || company.deletedAt) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'company not found' } });
      }
      if (company.status !== 'DRAFT') {
        throw new ConflictException({
          error: { code: 'COMPANY_NOT_DELETABLE', message: '只有 DRAFT 档案可以删除' },
        });
      }
      await tx.companyProfile.update({
        where: { id },
        data: { deletedAt: new Date(), version: { increment: 1 } },
      });
      return { id };
    });
  }

  /** 完整度视图（5.2.7）：企业当前可用性的量化依据。 */
  async completeness(ctx: RequestContext, id: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const company = await tx.companyProfile.findUnique({
        where: { id },
        select: { id: true, status: true, deletedAt: true },
      });
      if (!company || company.deletedAt) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'company not found' } });
      }
      const [approved, pending, offerings, conflictsOpen] = await Promise.all([
        tx.claim.count({ where: { companyId: id, status: 'APPROVED', AND: eligibleWebsiteType() } }),
        tx.claim.count({ where: { companyId: id, status: 'NEEDS_REVIEW' } }),
        tx.offering.count({ where: { companyId: id } }),
        tx.knowledgeConflict.count({ where: { companyId: id, status: 'OPEN' } }),
      ]);
      return { status: company.status, approvedClaims: approved, pendingClaims: pending, offerings, conflictsOpen };
    });
  }

  /** 人工确认（5.2.4 Gate 的显式出口）：REVIEW → ACTIVE，不等审批阈值。 */
  async confirm(ctx: RequestContext, id: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await lockCompanyProfile(tx, ctx.workspaceId, id);
      const company = await tx.companyProfile.findUnique({ where: { id } });
      if (!company || company.deletedAt) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'company not found' } });
      }
      if (company.status !== 'REVIEW') {
        throw new ConflictException({
          error: { code: 'INVALID_STATE', message: `company is ${company.status}; only REVIEW can be confirmed` },
        });
      }
      return tx.companyProfile.update({ where: { id }, data: { status: 'ACTIVE', version: { increment: 1 } } });
    });
  }

  /**
   * Queue another understanding attempt:
   * - 默认 full：DRAFT 期启动/重试；若同网址深度分析正在看门狗窗口内运行，拦截返回 409 UNDERSTANDING_DEEP_IN_PROGRESS；
   * - 传入新 website（DRAFT 或 REVIEW 期）：取消上一轮在途 stage_run 与 Temporal 工作流，清理上一站未勾选快抽产品并重跑；
   * - 传入 stage='deep'（REVIEW 或 ACTIVE 期）：仅在最新同站深度分析已失败或超过看门狗超时时放行，
   *   取消超时旧任务、预插 deep=running、发带 stage='deep' 的 outbox 命令，不修改 company_profile.status。
   */
  async retryUnderstanding(
    ctx: RequestContext,
    companyId: string,
    attemptId: string,
    options?: { stage?: 'full' | 'deep'; website?: string },
  ): Promise<{ company: CompanyRowWithDeepState }> {
    const requestedStage = options?.stage ?? 'full';
    const requestedWebsite = options?.website?.trim() || undefined;
    if (requestedWebsite !== undefined) {
      await this.assertProfileWebsite(requestedWebsite);
    }

    const outcome = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await lockCompanyProfile(tx, ctx.workspaceId, companyId);
      const company = await tx.companyProfile.findUnique({ where: { id: companyId } });
      if (!company || company.deletedAt) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'company not found' } });
      }

      const recovery = await readStuckUnderstanding(tx, this.temporal, company);
      if (recovery) {
        // 与新命令同事务提交。旧活动也在本行锁下检查最新命令，不能覆盖新一轮。
        await tx.understandingStageRun.updateMany({
          where: { workspaceId: ctx.workspaceId, companyId, commandId: recovery.commandId, state: 'running' },
          data: {
            state: recovery.failure.code === 'CANCELLED' ? 'cancelled' : 'failed',
            errorCode: `workflow:${recovery.failure.code}`,
            finishedAt: new Date(),
          },
        });
      }
      const latestDeep = await readLatestDeepStageRun(tx, company);
      const currentNorm = normalizeWebsiteUrl(company.website);
      const requestedNorm = normalizeWebsiteUrl(requestedWebsite);
      const isWebsiteChanged = Boolean(requestedWebsite && requestedNorm !== currentNorm);

      // 1) 仅重试后台深度分析（stage === 'deep'）：受 UNDERSTANDING_TWO_STAGE_ENABLED 控制，
      //    不改档案状态，仅放行失败或超看门狗的同站深度轮次
      if (requestedStage === 'deep') {
        if (!isUnderstandingTwoStageEnabled()) {
          throw new ConflictException({
            error: {
              code: 'UNDERSTANDING_DEEP_RETRY_NOT_ENABLED',
              message: '两段式深度分析暂未开启，无法单独重试后台深度分析',
            },
          });
        }
        if (isWebsiteChanged) {
          throw new ConflictException({
            error: {
              code: 'UNDERSTANDING_RETRY_NOT_ALLOWED',
              message: '更换官网需执行全量理解，不能仅重试深度分析',
            },
          });
        }
        if (company.status !== 'REVIEW' && company.status !== 'ACTIVE') {
          throw new ConflictException({
            error: {
              code: 'UNDERSTANDING_RETRY_NOT_ALLOWED',
              message: '仅在 REVIEW 或 ACTIVE 档案上允许单独重试深度分析',
            },
          });
        }
        if (!company.website) {
          throw new ConflictException({
            error: {
              code: 'UNDERSTANDING_WEBSITE_REQUIRED',
              message: '先补企业官网，才能启动深度分析',
            },
          });
        }
        if (latestDeep && latestDeep.effectiveState === 'running') {
          throw new ConflictException({
            error: {
              code: 'UNDERSTANDING_DEEP_IN_PROGRESS',
              message: '官网深度分析正在进行中，无需重复发起',
            },
          });
        }
        if (!latestDeep || latestDeep.effectiveState !== 'failed') {
          throw new ConflictException({
            error: {
              code: 'UNDERSTANDING_DEEP_RETRY_NOT_ALLOWED',
              message: '当前没有失败或超时的后台深度分析可重试',
            },
          });
        }

        const cancelledCommandIds = latestDeep.staleTimedOut
          ? (
              await cancelRunningUnderstandingStageRuns(tx, {
                workspaceId: ctx.workspaceId,
                companyId: company.id,
              })
            ).cancelledCommandIds
          : [];

        const event = await tx.outboxEvent.create({
          data: {
            workspaceId: ctx.workspaceId,
            eventType: 'CompanyProfileCreated',
            schemaVersion: CUSTOMER_COMMAND_VERSION,
            aggregateType: 'CompanyProfile',
            aggregateId: company.id,
            payload: {
              website: company.website,
              attemptId,
              stage: 'deep',
            },
          },
          select: { eventId: true },
        });
        await upsertUnderstandingStageRunStarted(tx, {
          workspaceId: ctx.workspaceId,
          companyId: company.id,
          commandId: event.eventId,
          website: company.website,
          stage: 'deep',
        });

        return {
          company: { ...company, understandingDeepState: 'running' as const },
          cancelledCommandIds,
        };
      }

      // 2) 深度分析中或 DRAFT 期更换官网重跑：取消旧任务、清理上一站未勾选快抽产品草稿、重置为 DRAFT
      if (isWebsiteChanged && requestedWebsite) {
        if (!recovery && company.status !== 'REVIEW' && company.status !== 'DRAFT') {
          throw new ConflictException({
            error: {
              code: 'UNDERSTANDING_RETRY_NOT_ALLOWED',
              message: '仅草稿、待确认或已核实停止的超时档案可更换官网',
            },
          });
        }
        if (company.status === 'DRAFT' && (await readUnderstandingState(tx, company)) === 'queued') {
          throw new ConflictException({
            error: {
              code: 'UNDERSTANDING_ALREADY_PENDING',
              message: '理解已受理，请刷新预览或通过重算核验任务状态',
            },
          });
        }

        const { cancelledCommandIds } = await cancelRunningUnderstandingStageRuns(tx, {
          workspaceId: ctx.workspaceId,
          companyId: company.id,
        });

        // 清理上一站未经人工勾选的 source = 'understanding_fast' 产品草稿。
        const fastOfferings = await tx.offering.findMany({
          where: { companyId: company.id, source: FAST_OFFERING_SOURCE, ...LEGACY_OFFERING_SCOPE },
          select: { id: true, attributes: true },
        });
        const removableIds = fastOfferings
          .filter((row) => readSelectionMarker(row.attributes)?.selectedByUser !== true)
          .map((row) => row.id);
        if (removableIds.length > 0) {
          await tx.offering.deleteMany({
            where: { companyId: company.id, id: { in: removableIds } },
          });
        }

        const updated = await tx.companyProfile.update({
          where: { id: company.id },
          data: {
            website: requestedWebsite,
            status: 'DRAFT',
            understandingFailedAt: null,
            understandingLastError: null,
            understandingPartial: false,
            version: { increment: 1 },
          },
        });
        const event = await tx.outboxEvent.create({
          data: {
            workspaceId: ctx.workspaceId,
            eventType: 'CompanyProfileCreated',
            schemaVersion: CUSTOMER_COMMAND_VERSION,
            aggregateType: 'CompanyProfile',
            aggregateId: company.id,
            payload: {
              website: requestedWebsite,
              attemptId,
            },
          },
          select: { eventId: true },
        });
        await upsertUnderstandingStageRunStarted(tx, {
          workspaceId: ctx.workspaceId,
          companyId: company.id,
          commandId: event.eventId,
          website: requestedWebsite,
          stage: 'fast',
        });
        return {
          company: { ...updated, understandingDeepState: null },
          cancelledCommandIds,
        };
      }

      // 3) 同网址重复发起且后台深度分析在看门狗窗口内运行：直接 409 拦截
      if (latestDeep && latestDeep.effectiveState === 'running') {
        throw new ConflictException({
          error: {
            code: 'UNDERSTANDING_DEEP_IN_PROGRESS',
            message: '官网深度分析正在进行中，无需重复发起',
          },
        });
      }

      if (!recovery && company.status !== 'DRAFT') {
        throw new ConflictException({
          error: {
            code: 'UNDERSTANDING_RETRY_NOT_ALLOWED',
            message: '仅草稿或已核实停止的超时档案可重试',
          },
        });
      }
      if (!company.website) {
        throw new ConflictException({
          error: {
            code: 'UNDERSTANDING_WEBSITE_REQUIRED',
            message: '先补企业官网，才能启动理解',
          },
        });
      }
      // 排队时长不能证明工作流已结束。失败写回后才重新开放启动。
      if ((await readUnderstandingState(tx, company)) === 'queued') {
        throw new ConflictException({
          error: {
            code: 'UNDERSTANDING_ALREADY_PENDING',
            message: '理解已受理，请刷新预览或通过重算核验任务状态',
          },
        });
      }
      await tx.outboxEvent.create({
        data: {
          workspaceId: ctx.workspaceId,
          eventType: 'CompanyProfileCreated',
          schemaVersion: CUSTOMER_COMMAND_VERSION,
          aggregateType: 'CompanyProfile',
          aggregateId: company.id,
          payload: {
            website: company.website,
            attemptId,
          },
        },
      });
      // 重试已被接受：立刻清掉失败标记，让预览从 failed 变成 queued/then running。
      const retried = await tx.companyProfile.update({
        where: { id: company.id },
        data: {
          status: 'DRAFT',
          understandingFailedAt: null,
          understandingLastError: null,
          version: { increment: 1 },
        },
      });
      return {
        company: { ...retried, understandingDeepState: toCompanyDeepState(latestDeep) },
        cancelledCommandIds: [] as string[],
      };
    });

    if (outcome.cancelledCommandIds.length > 0 && this.temporal?.client?.workflow) {
      for (const oldCommandId of outcome.cancelledCommandIds) {
        await cancelTenantOrLegacyWorkflow(
          this.temporal.client.workflow,
          ctx.workspaceId,
          'understanding',
          oldCommandId,
        ).catch(() => undefined);
      }
    }

    return { company: outcome.company };
  }

  /** 结构化产品/服务（理解工作流抽取，带溯源）。company 不存在时 404。 */
  async listOfferings(ctx: RequestContext, companyId: string, includeUnique = false) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const company = await tx.companyProfile.findUnique({
        where: { id: companyId },
        select: { id: true, deletedAt: true },
      });
      if (!company || company.deletedAt) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'company not found' } });
      }
      return tx.offering.findMany({
        where: { companyId, ...(includeUnique ? {} : LEGACY_OFFERING_SCOPE) },
        orderBy: [{ confidence: 'desc' }, { name: 'asc' }],
      });
    });
  }
}
