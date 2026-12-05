import { BadRequestException, ConflictException, Injectable, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma/prisma.service';
import { RequestContext } from '../auth/request-context';
import { CreateCompanyDto } from './dto/create-company.dto';
import { UpdateCompanyDto } from './dto/update-company.dto';
import { assertPublicHttpUrl } from '../adapters/url-guard';
import { CUSTOMER_COMMAND_VERSION } from '../temporal/customer-command';
import { workspaceExecutionBudgetRequestScope } from '../execution-budget/execution-budget-request-scope';
import {
  buildProfileClaimDraftSpecs,
  synthesizeProfileClaimDrafts,
} from '../claim/profile-claim-drafts';
import { resolveIndustrySelection } from './industry-selection';
import { assertSellerWebsiteAllowed, buildCompanySummaryPatch } from './seller-source-allowlist';
import { lockCompanyProfile } from './understanding-state';

type CompanyRow = Prisma.CompanyProfileGetPayload<Record<string, never>>;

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
    const scope = workspaceExecutionBudgetRequestScope({
      operation: 'POST /companies',
      body: {
        ...(dto.website !== undefined ? { website: dto.website } : {}),
        ...(dto.name !== undefined ? { name: dto.name } : {}),
        ...(dto.industry !== undefined ? { industry: dto.industry } : {}),
        ...(dto.targetMarkets !== undefined
          ? { targetMarkets: dto.targetMarkets }
          : {}),
        ...(dto.products !== undefined ? { products: dto.products } : {}),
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
      return {
        data,
        nextCursor: hasMore ? data[data.length - 1].id : null,
        hasMore,
      };
    });
  }

  async get(ctx: RequestContext, id: string) {
    // RLS confines findUnique to this workspace → cross-tenant reads return null → 404.
    const company = await this.prisma.withWorkspace(ctx.workspaceId, (tx) =>
      tx.companyProfile.findUnique({ where: { id } }),
    );
    if (!company || company.deletedAt) {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'company not found' } });
    }
    return company;
  }

  /**
   * 编辑公司档案（2026-11-03）：只开放卖家自查事实（D16）与官网；DRAFT 内可改。
   * 补官网后由调用方另取 quote/Grant 调 retry 端点启动理解——PATCH 本身不消费 Grant。
   */
  async update(ctx: RequestContext, id: string, dto: UpdateCompanyDto) {
    await this.assertProfileWebsite(dto.website);
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await lockCompanyProfile(tx, ctx.workspaceId, id);
      this.assertEditable(await this.findProfile(tx, ctx, id));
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
        tx.claim.count({ where: { companyId: id, status: 'APPROVED' } }),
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
      const company = await tx.companyProfile.findUnique({ where: { id } });
      if (!company) {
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

  /** Queue another understanding attempt for a draft with a website. */
  async retryUnderstanding(
    ctx: RequestContext,
    companyId: string,
    attemptId: string,
  ): Promise<{ company: CompanyRow }> {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      await lockCompanyProfile(tx, ctx.workspaceId, companyId);
      const company = await tx.companyProfile.findUnique({ where: { id: companyId } });
      if (!company || company.deletedAt) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'company not found' } });
      }
      if (company.status !== 'DRAFT') {
        throw new ConflictException({
          error: {
            code: 'UNDERSTANDING_RETRY_NOT_ALLOWED',
            message: '只在 DRAFT 档案上允许启动/重试理解',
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
      // 失败过的档案直接允许重试；从未失败的档案要防重复启动（10 分钟内的排队事件算已排队）。
      if (company.understandingFailedAt === null) {
        const pending = await tx.outboxEvent.findFirst({
          where: {
            aggregateId: companyId,
            eventType: 'CompanyProfileCreated',
            occurredAt: { gt: new Date(Date.now() - 10 * 60_000) },
          },
          orderBy: { occurredAt: 'desc' },
        });
        if (pending) {
          throw new ConflictException({
            error: {
              code: 'UNDERSTANDING_ALREADY_PENDING',
              message: '理解已排队或正在进行，请稍后刷新状态',
            },
          });
        }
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
      // 同时恢复 10 分钟重复启动守卫——失败标记在时该守卫本来被跳过，连点会重复启动。
      const retried = await tx.companyProfile.update({
        where: { id: company.id },
        data: {
          understandingFailedAt: null,
          understandingLastError: null,
          version: { increment: 1 },
        },
      });
      return { company: retried };
    });
  }

  /** 结构化产品/服务（理解工作流抽取，带溯源）。company 不存在时 404。 */
  async listOfferings(ctx: RequestContext, companyId: string) {
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const company = await tx.companyProfile.findUnique({
        where: { id: companyId },
        select: { id: true, deletedAt: true },
      });
      if (!company || company.deletedAt) {
        throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'company not found' } });
      }
      return tx.offering.findMany({
        where: { companyId },
        orderBy: [{ confidence: 'desc' }, { name: 'asc' }],
      });
    });
  }
}
