import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../prisma/prisma.service';
import { RequestContext } from '../auth/request-context';
import {
  buildProfileClaimDraftSpecs,
  synthesizeProfileClaimDrafts,
} from '../claim/profile-claim-drafts';
import { MAX_ONBOARDING_PRODUCTS } from './dto/create-company.dto';
import { OnboardingFactsDto } from './dto/onboarding-facts.dto';
import { resolveIndustrySelection } from './industry-selection';
import { readSelectionMarker, withSelectionMarker } from './offering-selection';
import { createUniqueOfferings, isUniqueOfferingStorageName, LEGACY_OFFERING_SCOPE } from './offering-identity';
import { lockCompanyProfile, readUnderstandingState } from './understanding-state';
import {
  activeOnboardingClaimOfferingNames,
  resolveProductSelection,
} from '../icp/product-selection-scope';

type CompanyRow = Prisma.CompanyProfileGetPayload<Record<string, never>>;

/**
 * 注册引导完成（注册即建档第 1 步，2026-11-10）：把理解预览里勾选的事实写回
 * **同一份档案**（预览启动时就已创建的 DRAFT/REVIEW 草稿），并把卖家事实转成
 * 可审批的 Claim 草稿。零模型调用、不出网、不消费 Grant。
 *
 * 状态门：DRAFT（尚未发起理解或理解失败后手填）与 REVIEW（预览就绪）可写。
 * ACTIVE 仅可按读取版本更新产品选择。
 * 理解排队或运行时拒绝，避免回填覆盖客户选择。
 */
@Injectable()
export class OnboardingFactsService {
  constructor(private readonly prisma: PrismaService) {}

  async apply(
    ctx: RequestContext,
    companyId: string,
    dto: OnboardingFactsDto,
  ): Promise<CompanyRow> {
    // class-validator 的 @IsOptional 放行 JSON null；null 落到 map/findUnique 会变成 500。
    for (const [key, value] of Object.entries(dto)) {
      if (value === null) {
        throw new BadRequestException({
          error: { code: 'VALIDATION_ERROR', message: `${key} 不能为 null` },
        });
      }
    }
    return this.prisma.withWorkspace(
      ctx.workspaceId,
      async (tx) => {
      // 与理解重试在同一企业行上串行，先锁住再检查档案和出箱。
      await lockCompanyProfile(tx, ctx.workspaceId, companyId);
      const company = await tx.companyProfile.findUnique({ where: { id: companyId } });
      if (!company || company.deletedAt) {
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'company not found' },
        });
      }
      const active = company.status === 'ACTIVE';
      const productsOnly = (Array.isArray(dto.products) || Array.isArray(dto.uniqueOfferings)) && Object.entries(dto).every(
        ([key, value]) => value === undefined || key === 'products' || key === 'uniqueOfferings' || key === 'expectedVersion',
      );
      if (active ? !productsOnly : company.status !== 'DRAFT' && company.status !== 'REVIEW') {
        throw new ConflictException({
          error: {
            code: 'ONBOARDING_FACTS_NOT_ALLOWED',
            message: `company is ${company.status}; 仅 DRAFT/REVIEW 可写完整档案，ACTIVE 只允许更新产品`,
          },
        });
      }
      if ((active || dto.expectedVersion !== undefined) && company.version !== dto.expectedVersion) {
        throw new ConflictException({
          error: { code: 'VERSION_CONFLICT', message: '请刷新卖家档案，核对最新产品后再保存' },
        });
      }
      if ((await readUnderstandingState(tx, company)) === 'queued') {
        throw new ConflictException({
          error: {
            code: 'ONBOARDING_FACTS_NOT_ALLOWED',
            message: 'understanding is queued or running; confirm after the preview is ready',
          },
        });
      }

      const industry = await resolveIndustrySelection(tx, {
        industry: dto.industry,
        industryCode: dto.industryCode,
      });
      const data: Prisma.CompanyProfileUpdateInput = { version: { increment: 1 } };
      if (dto.name !== undefined) data.name = dto.name.trim();
      if (industry.industry !== undefined) data.industry = industry.industry;
      if (dto.industryCode !== undefined) {
        data.industryCode = industry.industryCode;
      } else if (dto.industry !== undefined) {
        // 客户回填自由文本时清掉旧受控码，避免两列不同源。
        data.industryCode = null;
      }
      if (dto.targetMarkets !== undefined) data.targetMarkets = dto.targetMarkets;
      if (dto.businessEmail !== undefined) data.businessEmail = dto.businessEmail.trim();
      if (dto.productDescription !== undefined) data.summary = dto.productDescription.trim();

      const updated = await tx.companyProfile.update({ where: { id: companyId }, data });
      await createUniqueOfferings(tx, ctx.workspaceId, companyId, dto.uniqueOfferings);

      let offeringNames: string[];
      const existing = await tx.offering.findMany({
        where: { companyId, ...LEGACY_OFFERING_SCOPE },
        select: {
          id: true,
          companyId: true,
          name: true,
          description: true,
          source: true,
          attributes: true,
        },
      });
      if (dto.products !== undefined) {
        const selection = resolveProductSelection(
          existing.map((row) => ({ ...row, description: row.description ?? null })),
          dto.products,
          {
            sellerCompanyId: companyId,
            allowWithdrawnRebind: true,
            treatUnmatchedAsNewOnboardingOffering: true,
            maxItems: Math.max(dto.products.length, MAX_ONBOARDING_PRODUCTS),
          },
        );
        // 空白项≠「取消全部」：显式 [] 才是取消全部，空白名称是客户端输入错误。
        if (selection.mode === 'invalid_blank') {
          throw new BadRequestException({
            error: { code: 'VALIDATION_ERROR', message: 'products 不能只有空白名称' },
          });
        }
        if (selection.missingItems.length > 0) {
          throw new BadRequestException({
            error: {
              code: 'OFFERING_SELECTION_MISSING',
              message: '指定了不存在或不属于当前卖家的产品 ID',
              details: { items: selection.items },
            },
          });
        }
        if (selection.ambiguousItems.length > 0) {
          throw new BadRequestException({
            error: {
              code: 'OFFERING_SELECTION_AMBIGUOUS',
              message: '产品名称命中多条记录，请改用明确产品 ID',
              details: { items: selection.items },
            },
          });
        }
        // 选择标记写在 Offering.attributes（现有 JSON 列，无迁移）：
        // - 勾选=selectedByUser:true；未勾选=selectedByUser:false；
        // - 显式空数组=取消全部；与「本次未提交 products（缺省）」区分；
        // - 先按卖家和明确 ID 匹配，再处理唯一精确名称，不按子串误带相似产品；
        // - 不改 source、不删除抽取行：理解抽取仍可审计，但不再进入 ICP。
        const at = new Date().toISOString();
        const selected = new Map<string, string>();

        for (const item of selection.items) {
          if (item.status === 'confirmed') {
            const previous = item.offeringId
              ? existing.find((row) => row.id === item.offeringId)
              : existing.find((row) => row.name === item.name);
            if (previous) {
              selected.set(previous.id, previous.name);
              await tx.offering.update({
                where: { id: previous.id },
                data: {
                  attributes: withSelectionMarker(
                    previous.attributes,
                    true,
                    at,
                  ) as Prisma.InputJsonValue,
                },
              });
              continue;
            }
          }
          if (item.status === 'exploratory') {
            if (isUniqueOfferingStorageName(item.name)) {
              throw new BadRequestException({
                error: { code: 'OFFERING_SELECTION_MISSING', message: '孤品存储名不能作为旧产品名称提交' },
              });
            }
            const attributes = withSelectionMarker(undefined, true, at) as Prisma.InputJsonValue;
            const added = await tx.offering.upsert({
              select: { id: true, name: true },
              where: { companyId_name: { companyId, name: item.name }, ...LEGACY_OFFERING_SCOPE },
              update: { attributes },
              create: {
                workspaceId: ctx.workspaceId,
                companyId,
                name: item.name,
                source: 'onboarding',
                attributes,
              },
            });
            selected.set(added.id, added.name);
          }
        }

        const selectedNameSet = new Set(selected.values());
        for (const offering of existing) {
          if (selected.has(offering.id)) continue;
          await tx.offering.update({
            where: { id: offering.id },
            data: {
              attributes: withSelectionMarker(
                offering.attributes,
                false,
                at,
              ) as Prisma.InputJsonValue,
            },
          });
        }
        // Snapshot IDs and names before deep enrichment can remove obsolete candidate rows.
        // Unmarked website candidates were never confirmed. Legacy manual entries predate markers.
        const hasMarkers = existing.some(row => readSelectionMarker(row.attributes) !== null);
        const previous = existing.filter(row => hasMarkers
          ? readSelectionMarker(row.attributes)?.selectedByUser === true
          : row.source === 'onboarding' || row.source === 'manual');
        const previousIds = new Set(previous.map(row => row.id));
        const current = [...selected].map(([id, name]) => ({ id, name }));
        await tx.fieldEvidence.create({
          data: {
            workspaceId: ctx.workspaceId, entityType: 'company_profile', entityId: companyId,
            field: 'company.products.updated', providerKey: 'operator', license: 'byo',
            dataClass: 'red', allowedActions: ['display'],
            value: {
              actorId: ctx.userId, previousVersion: company.version, version: updated.version,
              addedProducts: current.filter(row => !previousIds.has(row.id)),
              keptProducts: current.filter(row => previousIds.has(row.id)),
              withdrawnProducts: previous.filter(row => !selected.has(row.id)).map(({ id, name }) => ({ id, name })),
            },
          },
        });
        offeringNames = [...selectedNameSet];
        if (active) {
          // 仅作废由引导生成且仍待审的旧产品声明，保留同文档案证据与已批准事实。
          const withdrawn = existing.filter(row => !selectedNameSet.has(row.name));
          const statements = buildProfileClaimDraftSpecs({
            offeringNames: withdrawn.map(row => row.name),
          }).map(spec => spec.statement);
          if (statements.length) {
            await tx.claim.updateMany({
              where: {
                workspaceId: ctx.workspaceId, companyId, status: 'NEEDS_REVIEW', type: 'capability',
                source: { companyId, ingestKey: `claim-drafts:${companyId}` },
                statement: { in: statements },
              },
              data: { status: 'EXPIRED', version: { increment: 1 } },
            });
          }
        }
      } else {
        offeringNames = activeOnboardingClaimOfferingNames(existing);
      }

      // 与 POST /companies 的 P5 逻辑同源：卖家事实 → NEEDS_REVIEW Claim 草稿，
      // 人工审批后才进入 ICP/寻源，不是自动事实。
      const draftSpecs = buildProfileClaimDraftSpecs({
        ...(!active ? { industry: updated.industry, targetMarkets: updated.targetMarkets } : {}),
        offeringNames,
        ...(dto.productDescription !== undefined ? { summary: updated.summary } : {}),
      });
      if (draftSpecs.length > 0) {
        await synthesizeProfileClaimDrafts(tx, {
          workspaceId: ctx.workspaceId,
          companyId,
          specs: draftSpecs,
        });
      }
      return updated;
      },
      { maxWait: 10_000, timeout: 15_000 },
    );
  }
}
