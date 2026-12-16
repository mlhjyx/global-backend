import { createHash, randomUUID } from 'node:crypto';
import {
  BadRequestException,
  ConflictException,
  Injectable,
  NotFoundException,
} from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import type { RequestContext } from '../auth/request-context';
import { PrismaService } from '../prisma/prisma.service';
import { judgeContractMode } from '../discovery/fit-judge-v2';
import { selectRejudgeCandidates } from '../discovery/judgment/rejudge-candidates';
import { planRejudgeBatches, RejudgePlanError } from '../discovery/judgment/rejudge-plan';
import { icpRejudgeIdentity } from '../execution-limits/operation-identity';
import { CUSTOMER_COMMAND_VERSION } from '../temporal/customer-command';
import {
  normalizeIcpRejudgeBody,
  type IcpRejudgeHttpRequestBody,
} from '../icp/icp-rejudge-request';
import {
  toPlainRejudgeRequestBody,
  type RejudgeIcpLeadsDto,
  type RejudgeIcpLeadsResponseDto,
} from './icp-rejudge.dto';

function badRequest(): never {
  throw new BadRequestException({
    error: {
      code: 'EXECUTION_BUDGET_REQUEST_INVALID',
      message: 'rejudge request parameters are invalid',
    },
  });
}

@Injectable()
export class IcpRejudgeService {
  constructor(
    private readonly prisma: PrismaService,
  ) {}

  async requestRejudge(
    ctx: RequestContext,
    icpId: string,
    body: RejudgeIcpLeadsDto | IcpRejudgeHttpRequestBody,
  ): Promise<RejudgeIcpLeadsResponseDto> {
    if (judgeContractMode() !== 'enforce') {
      throw new ConflictException({
        error: {
          code: 'INVALID_STATE',
          message: 'audited historical lead rejudge requires JUDGE_CONTRACT_MODE=enforce',
        },
      });
    }

    const request = toPlainRejudgeRequestBody(body);
    const normalized = normalizeIcpRejudgeBody(request, badRequest);
    const { requestSha256 } = icpRejudgeIdentity(icpId.toLowerCase(), request);
    const identity = {
      workspaceId: ctx.workspaceId,
      endpoint: 'POST /icps/:icpId/rejudge',
      key: createHash('sha256').update(JSON.stringify([icpId.toLowerCase(), normalized.attemptId])).digest('hex'),
    };
    const readReceipt = async (tx: Prisma.TransactionClient) => {
      const prior = await tx.idempotencyKey.findUnique({
        where: { workspaceId_endpoint_key: identity },
        select: { requestHash: true, response: true },
      });
      if (!prior) return null;
      if (prior.requestHash !== requestSha256) {
        throw new ConflictException({
          error: { code: 'IDEMPOTENCY_CONFLICT', message: 'attemptId already used for a different rejudge request' },
        });
      }
      return prior.response as unknown as RejudgeIcpLeadsResponseDto;
    };
    const selection = await this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const icp = await tx.icpDefinition.findUnique({
        where: { id: icpId },
        select: { id: true, status: true },
      });
      if (!icp) {
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'icp not found' },
        });
      }
      if (icp.status !== 'ACTIVE') {
        throw new ConflictException({
          error: {
            code: 'INVALID_STATE',
            message: `icp is ${icp.status}; rejudge requires ACTIVE`,
          },
        });
      }
      // A retry may arrive after the original request has already converged.
      const receipt = await readReceipt(tx);
      if (receipt) return { receipt, candidates: [] };
      const candidates = await selectRejudgeCandidates(tx, {
        workspaceId: ctx.workspaceId,
        icpId,
        companyIds: normalized.companyIds,
        refreshWebsiteProfile: normalized.refreshWebsiteProfile,
        refreshCorroboration: normalized.refreshCorroboration,
        includeFresh: normalized.includeFresh,
      });
      // The winner may have committed and its worker finished between these reads.
      return { candidates, receipt: candidates.length ? null : await readReceipt(tx) };
    });
    if (selection.receipt) return selection.receipt;
    const { candidates } = selection;
    if (candidates.length === 0) {
      throw new ConflictException({
        error: {
          code: 'NO_REJUDGE_CANDIDATES',
          message: 'no active candidates require rejudge for this ICP',
        },
      });
    }

    let plan: ReturnType<typeof planRejudgeBatches>;
    try {
      plan = planRejudgeBatches(candidates, {
        maxCompanies: normalized.maxCompanies,
        batchSize: normalized.batchSize,
      });
    } catch (error) {
      if (error instanceof RejudgePlanError) {
        throw new ConflictException({
          error: { code: error.code, message: error.message },
        });
      }
      throw error;
    }

    const rejudgeId = randomUUID();
    const batches = plan.batches.map((batch) => ({
      index: batch.index,
      companyIds: batch.candidates.map((candidate) => candidate.canonicalCompanyId),
    }));

    const response = {
      rejudgeId,
      icpId,
      status: 'ACCEPTED' as const,
      candidateCount: plan.totalCandidates,
      batchCount: plan.batches.length,
      estimatedCostMicros: plan.estimatedCostMicros.toString(),
      refreshCorroboration: normalized.refreshCorroboration,
      refreshWebsiteProfile: normalized.refreshWebsiteProfile,
    };

    // Competing requests must win the same unique receipt before publishing an event.
    return this.prisma.withWorkspace(ctx.workspaceId, async (tx) => {
      const icp = await tx.icpDefinition.findUnique({
        where: { id: icpId },
        select: { id: true, status: true },
      });
      if (!icp) {
        throw new NotFoundException({
          error: { code: 'NOT_FOUND', message: 'icp not found' },
        });
      }
      if (icp.status !== 'ACTIVE') {
        throw new ConflictException({
          error: {
            code: 'INVALID_STATE',
            message: `icp is ${icp.status}; rejudge requires ACTIVE`,
          },
        });
      }
      const saved = await tx.idempotencyKey.createMany({
        data: [{ ...identity, requestHash: requestSha256, response }],
        skipDuplicates: true,
      });
      if (!saved.count) {
        const prior = await readReceipt(tx);
        if (!prior) throw new Error('REJUDGE_RECEIPT_UNAVAILABLE');
        return prior;
      }
      await tx.outboxEvent.create({
        data: {
          workspaceId: ctx.workspaceId,
          eventType: 'LeadRejudgeRequested',
          schemaVersion: CUSTOMER_COMMAND_VERSION,
          aggregateType: 'ICP',
          aggregateId: icpId,
          payload: {
            rejudgeId,
            workspaceId: ctx.workspaceId,
            icpId,
            batches,
            refreshCorroboration: normalized.refreshCorroboration,
            refreshWebsiteProfile: normalized.refreshWebsiteProfile,
          } as unknown as Prisma.InputJsonValue,
        },
      });
      return response;
    });
  }
}
