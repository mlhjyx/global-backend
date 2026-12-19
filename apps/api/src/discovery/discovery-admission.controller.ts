import {
  BadRequestException, ConflictException, Controller, Get, Headers,
  NotFoundException, Param, ParseUUIDPipe, ServiceUnavailableException, UseGuards,
} from '@nestjs/common';
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiParam, ApiProperty, ApiPropertyOptional, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { Prisma } from '@prisma/client';
import { isUUID } from 'class-validator';
import type { NextFunction, Request, Response } from 'express';
import { timingSafeEqual } from 'node:crypto';
import { AuthGuard } from '../auth/auth.guard';
import { Ctx } from '../auth/ctx.decorator';
import { DISCOVERY_ADMISSION_READ_SCOPE } from '../auth/discovery-reconciler-identity';
import { RequireScopes } from '../auth/require-scopes.decorator';
import type { RequestContext } from '../auth/request-context';
import { ScopesGuard } from '../auth/scopes.guard';
import { ApiEnvelope } from '../common/api-envelope.decorator';
import { envelope } from '../common/envelope';
import { PrismaService } from '../prisma/prisma.service';

const ADMISSION_CONTRACT_VERSION = 4;
const REQUEST_SHA256_HEADER = 'X-Execution-Request-SHA256';
const REQUEST_SHA256_PATTERN = /^[0-9a-f]{64}$/;
const SHA256_EXAMPLE = '35f87447037f0207d5d5a889a334aa0ea195bbc98ec85a96012defdc32236c21';
const ADMISSION_PLAN_EXAMPLE = 'b0000000-0000-4000-8000-000000000002';
const ADMISSION_ATTEMPT_EXAMPLE = 'c0000000-0000-4000-8000-000000000003';

const RESPONSE_HEADERS = {
  'Cache-Control': { required: true, schema: { type: 'string', enum: ['no-store'] } },
};

export function setDiscoveryAdmissionNoStore(req: Request, res: Response, next: NextFunction): void {
  // Middleware sets the header before guards and parameter validation can reject the request.
  res.setHeader('Cache-Control', 'no-store');
  // Express otherwise turns a successful lookup into 304 for a conditional GET.
  delete req.headers['if-none-match'];
  delete req.headers['if-modified-since'];
  next();
}

class DiscoveryAdmissionTaskRefDto {
  @ApiProperty({ type: 'string', format: 'uuid', example: 'd0000000-0000-4000-8000-000000000004' })
  taskId!: string;

  @ApiProperty({ type: 'string', format: 'uuid', example: 'e0000000-0000-4000-8000-000000000005' })
  taskRunId!: string;
}

class DiscoveryAdmissionDto {
  @ApiProperty({ type: 'integer', enum: [ADMISSION_CONTRACT_VERSION], example: ADMISSION_CONTRACT_VERSION })
  executionContractVersion!: typeof ADMISSION_CONTRACT_VERSION;

  @ApiProperty({ type: 'string', format: 'uuid', example: ADMISSION_PLAN_EXAMPLE })
  planId!: string;

  @ApiProperty({ type: 'string', format: 'uuid', example: ADMISSION_ATTEMPT_EXAMPLE })
  attemptId!: string;

  @ApiProperty({ type: DiscoveryAdmissionTaskRefDto })
  taskRef!: DiscoveryAdmissionTaskRefDto;

  @ApiProperty({ type: 'string', pattern: REQUEST_SHA256_PATTERN.source, example: SHA256_EXAMPLE })
  requestSha256!: string;

  @ApiProperty({ type: 'string', format: 'uuid', example: 'f0000000-0000-4000-8000-000000000006' })
  runId!: string;

  @ApiProperty({ type: 'string', format: 'uuid', example: 'a0000000-0000-4000-8000-000000000007' })
  icpId!: string;

  @ApiProperty({ example: 'RUNNING' })
  status!: string;

  @ApiProperty({ type: 'string', format: 'date-time', nullable: true, example: null })
  completedAt!: string | null;
}

class DiscoveryAdmissionErrorBodyDto {
  @ApiProperty()
  code!: string;

  @ApiProperty()
  message!: string;

  @ApiPropertyOptional({ type: 'object', additionalProperties: true })
  details?: Record<string, unknown>;
}

class DiscoveryAdmissionErrorDto {
  @ApiProperty({ type: DiscoveryAdmissionErrorBodyDto })
  error!: DiscoveryAdmissionErrorBodyDto;
}

type AdmissionRow = {
  id: string;
  planId: string;
  attemptId: string;
  icpId: string;
  status: string;
  completedAt: Date | null;
  taskRef: Prisma.JsonValue;
  requestSha256: string | null;
};

function admissionError(status: number, description: string, code: string, message: string): MethodDecorator {
  return ApiResponse({
    status, description, headers: RESPONSE_HEADERS, type: DiscoveryAdmissionErrorDto,
    example: { error: { code, message } },
  });
}

@ApiTags('Discovery')
@ApiBearerAuth()
@Controller({ path: 'query-plans/:planId/execution-attempts', version: '1' })
@UseGuards(AuthGuard, ScopesGuard)
export class DiscoveryAdmissionController {
  constructor(private readonly prisma: PrismaService) {}

  @Get(':attemptId/outcome')
  @RequireScopes(DISCOVERY_ADMISSION_READ_SCOPE)
  @ApiOperation({ summary: '按原请求摘要核对已提交的受管受理或拒绝结果' })
  @ApiHeader({ name: REQUEST_SHA256_HEADER, required: true, schema: { type: 'string', pattern: REQUEST_SHA256_PATTERN.source } })
  @ApiEnvelope({ type: 'object', required: ['outcomeVersion', 'outcome', 'executionContractVersion', 'confirmationId',
    'planId', 'attemptId', 'taskRef', 'requestSha256'], properties: {
    outcomeVersion: { type: 'integer', enum: [1] }, outcome: { type: 'string', enum: ['ADMITTED', 'REJECTED'] },
    executionContractVersion: { type: 'integer', enum: [4] }, confirmationId: { type: 'string', format: 'uuid' },
    planId: { type: 'string', format: 'uuid' }, attemptId: { type: 'string', format: 'uuid' },
    taskRef: { type: 'object', required: ['taskId','taskRunId'], properties: {
      taskId: { type: 'string', format: 'uuid' }, taskRunId: { type: 'string', format: 'uuid' } } },
    requestSha256: { type: 'string' }, runId: { type: 'string', format: 'uuid' }, icpId: { type: 'string', format: 'uuid' },
    status: { type: 'string' }, completedAt: { type: 'string', format: 'date-time', nullable: true },
    code: { type: 'string' }, details: { type: 'object' }, decidedAt: { type: 'string', format: 'date-time' },
  } }, { headers: RESPONSE_HEADERS })
  @admissionError(400, '计划、有效键或请求摘要不合法', 'VALIDATION_ERROR', 'X-Execution-Request-SHA256 must be 64 lowercase hexadecimal characters')
  @admissionError(401, '缺少令牌或机器身份无效', 'TOKEN_MISSING', 'missing bearer token')
  @admissionError(403, '没有受理查询权限', 'SCOPE_REQUIRED', 'required authorization scope is missing')
  @admissionError(404, '当前空间未见可绑定记录。外空间和不可见记录返回相同结果', 'NOT_FOUND', 'execution attempt not found')
  @admissionError(409, '当前空间已占用该键，原请求摘要不匹配', 'DISCOVERY_ATTEMPT_REQUEST_CONFLICT', 'attempt already binds a different request')
  @admissionError(503, '受理查询暂不可用', 'DISCOVERY_ADMISSION_UNAVAILABLE', 'admission lookup unavailable')
  async outcome(@Ctx() { workspaceId }: RequestContext,
    @Param('planId', ParseUUIDPipe) planId: string, @Param('attemptId', ParseUUIDPipe) attemptId: string,
    @Headers(REQUEST_SHA256_HEADER.toLowerCase()) sha: unknown) {
    if (typeof sha !== 'string' || !REQUEST_SHA256_PATTERN.test(sha)) throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message: 'invalid request digest' } });
    const [run, rejection] = await this.prisma.withWorkspace(workspaceId, async tx => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$executeRaw`SET LOCAL statement_timeout = '2500ms'`;
      const accepted = await tx.discoveryRun.findFirst({
        where: { workspaceId, planId, executionAttemptId: attemptId, executionContractVersion: 4 },
        select: { id: true, icpId: true, confirmationId: true, executionRequestSha256: true,
          status: true, completedAt: true, taskRef: true },
      });
      const rejected = await tx.discoveryAdmissionRejection.findFirst({ where: { workspaceId, planId, attemptId } });
      return [accepted, rejected] as const;
    }, { isolationLevel: 'RepeatableRead', maxWait: 1000, timeout: 3000 }).catch(() => {
      throw new ServiceUnavailableException({ error: { code: 'DISCOVERY_ADMISSION_UNAVAILABLE', message: 'admission lookup unavailable' } });
    });
    if (run && rejection) throw new ConflictException({ error: { code: 'BINDING_CONFLICT', message: 'incompatible attempt binding' } });
    const row = run ?? rejection;
    const ref = row?.taskRef;
    if (!row) throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'execution attempt not found' } });
    if (!row.confirmationId || !ref || typeof ref !== 'object' || Array.isArray(ref) ||
        !isUUID(ref.taskId) || !isUUID(ref.taskRunId)) throw new ConflictException({ error: { code: 'BINDING_CONFLICT', message: 'incompatible attempt binding' } });
    const digest = run?.executionRequestSha256 ?? rejection?.requestSha256;
    if (!digest || !REQUEST_SHA256_PATTERN.test(digest) || !timingSafeEqual(Buffer.from(digest), Buffer.from(sha)))
      throw new ConflictException({ error: { code: 'DISCOVERY_ATTEMPT_REQUEST_CONFLICT', message: 'attempt already binds a different request' } });
    const common = { outcomeVersion: 1, executionContractVersion: 4, planId: planId.toLowerCase(), attemptId: attemptId.toLowerCase(), confirmationId: row.confirmationId,
      taskRef: { taskId: ref.taskId, taskRunId: ref.taskRunId }, requestSha256: sha };
    return envelope(run ? { ...common, outcome: 'ADMITTED', runId: run.id, icpId: run.icpId,
      status: run.status, completedAt: run.completedAt?.toISOString() ?? null }
      : { ...common, outcome: 'REJECTED', code: rejection!.code, details: rejection!.details,
        decidedAt: rejection!.decidedAt.toISOString() });
  }

  @Get(':attemptId')
  @RequireScopes(DISCOVERY_ADMISSION_READ_SCOPE)
  @ApiOperation({ summary: '按原有效键和摘要读取 v4 寻源受理结果' })
  @ApiParam({ name: 'planId', schema: { type: 'string', format: 'uuid', example: ADMISSION_PLAN_EXAMPLE } })
  @ApiParam({ name: 'attemptId', schema: { type: 'string', format: 'uuid', example: ADMISSION_ATTEMPT_EXAMPLE }, description: '原 POST 的实际有效键' })
  @ApiHeader({
    name: REQUEST_SHA256_HEADER,
    required: true,
    description: '原发起人和实际 POST 参数生成的 v4 请求摘要',
    schema: { type: 'string', pattern: REQUEST_SHA256_PATTERN.source, example: SHA256_EXAMPLE },
  })
  @ApiEnvelope(DiscoveryAdmissionDto, { description: '找到已提交的受理记录，摘要和任务引用可核对', headers: RESPONSE_HEADERS })
  @admissionError(400, '计划、有效键或请求摘要不合法', 'VALIDATION_ERROR', 'X-Execution-Request-SHA256 must be 64 lowercase hexadecimal characters')
  @admissionError(401, '缺少令牌或机器身份无效', 'TOKEN_MISSING', 'missing bearer token')
  @admissionError(403, '没有受理查询权限', 'SCOPE_REQUIRED', 'required authorization scope is missing')
  @admissionError(404, '当前空间未见可绑定记录。外空间和不可见记录返回相同结果', 'NOT_FOUND', 'execution attempt not found')
  @admissionError(409, '当前空间已占用该键，原请求摘要不匹配', 'DISCOVERY_ATTEMPT_REQUEST_CONFLICT', 'attempt already binds a different request')
  @ApiResponse({
    status: 503,
    description: '暂时无法可靠验签或读取受理记录',
    headers: RESPONSE_HEADERS,
    type: DiscoveryAdmissionErrorDto,
    examples: {
      authUnavailable: {
        summary: '验签依赖暂不可用',
        value: { error: { code: 'AUTH_VERIFICATION_UNAVAILABLE', message: 'authentication verification is unavailable' } },
      },
      readUnavailable: {
        summary: '数据库读取暂不可用',
        value: { error: { code: 'DISCOVERY_ADMISSION_UNAVAILABLE', message: 'discovery admission lookup is unavailable' } },
      },
    },
  })
  async getExecutionAttempt(
    @Ctx() { workspaceId }: RequestContext,
    @Param('planId', ParseUUIDPipe) planId: string,
    @Param('attemptId', ParseUUIDPipe) attemptId: string,
    @Headers(REQUEST_SHA256_HEADER.toLowerCase()) requestSha256: unknown,
  ): Promise<{ data: DiscoveryAdmissionDto }> {
    if (typeof requestSha256 !== 'string' || !REQUEST_SHA256_PATTERN.test(requestSha256)) {
      throw new BadRequestException('X-Execution-Request-SHA256 must be 64 lowercase hexadecimal characters');
    }

    const [run] = await this.prisma.withWorkspace(workspaceId, async (tx) => {
      await tx.$executeRaw`SET TRANSACTION READ ONLY`;
      await tx.$executeRaw`SET LOCAL statement_timeout = '2500ms'`;
      return tx.$queryRaw<AdmissionRow[]>`
        SELECT run.id, run.plan_id AS "planId", run.execution_attempt_id AS "attemptId",
               run.icp_id AS "icpId", run.status, run.completed_at AS "completedAt",
               run.task_ref AS "taskRef", run.execution_request_sha256 AS "requestSha256"
        FROM public.discovery_query_plan AS plan
        JOIN public.discovery_run AS run
          ON run.workspace_id = plan.workspace_id AND run.plan_id = plan.id
        WHERE plan.workspace_id = ${workspaceId}::uuid AND plan.id = ${planId}::uuid
          AND run.execution_attempt_id = ${attemptId}::uuid
          AND run.execution_contract_version = ${ADMISSION_CONTRACT_VERSION}
      `;
    }, { maxWait: 1_000, timeout: 3_000 })
      .catch(() => {
        throw new ServiceUnavailableException({
          error: { code: 'DISCOVERY_ADMISSION_UNAVAILABLE', message: 'discovery admission lookup is unavailable' },
        });
      });

    const ref = run?.taskRef;
    if (!run || !ref || typeof ref !== 'object' || Array.isArray(ref) ||
        typeof ref.taskId !== 'string' || !isUUID(ref.taskId) ||
        typeof ref.taskRunId !== 'string' || !isUUID(ref.taskRunId)) {
      throw new NotFoundException({ error: { code: 'NOT_FOUND', message: 'execution attempt not found' } });
    }
    if (typeof run.requestSha256 !== 'string' || !REQUEST_SHA256_PATTERN.test(run.requestSha256) ||
        !timingSafeEqual(Buffer.from(run.requestSha256, 'hex'), Buffer.from(requestSha256, 'hex'))) {
      throw new ConflictException({
        error: { code: 'DISCOVERY_ATTEMPT_REQUEST_CONFLICT', message: 'attempt already binds a different request' },
      });
    }

    return envelope({
      executionContractVersion: ADMISSION_CONTRACT_VERSION,
      planId: run.planId,
      attemptId: run.attemptId,
      taskRef: { taskId: ref.taskId, taskRunId: ref.taskRunId },
      requestSha256: run.requestSha256,
      runId: run.id,
      icpId: run.icpId,
      status: run.status,
      completedAt: run.completedAt?.toISOString() ?? null,
    });
  }
}
