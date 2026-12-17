import type { SchemaObject } from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';
import { Body, Controller, Header, HttpCode, Module, Post, Res, SetMetadata, UseGuards, type DynamicModule } from '@nestjs/common';
import type { Response } from 'express';
import { communicationApiSchemas, type CommunicationRequest } from '@global/contracts';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiResponse } from '@nestjs/swagger';
import { AuthGuard } from '../auth/auth.guard';
import { ScopesGuard } from '../auth/scopes.guard';
import { RequireScopes } from '../auth/require-scopes.decorator';
import { communicationIsolated, COMMUNICATION_ROUTE, COMMUNICATION_SCOPE } from '../auth/communication-identity';
import { Ctx } from '../auth/ctx.decorator';
import type { RequestContext } from '../auth/request-context';
import { CommunicationService } from './communication-service';
import { CommunicationStub } from './communication-stub';

// Zod models all dialects in one type. This export targets only OpenAPI 3.0.
const schemas = communicationApiSchemas() as Record<'request' | 'complete' | 'pending', SchemaObject>;

@ApiBearerAuth()
@Controller('communication/ai')
@UseGuards(AuthGuard, ScopesGuard)
export class CommunicationController {
  constructor(private readonly tasks: CommunicationService) {}

  @Post('tasks')
  @ApiOperation({ operationId: 'isolatedCommunicationTask', summary: '仅在隔离宿主处理合成通信请求' })
  @ApiBody({
    required: true, schema: schemas.request,
    description: '仅接受首次 UTC 时间起 24 小时内的请求，未来容差 60 秒。分片按顺序从 0 编号。正文及总长度、来源依据与语言另做运行时校验。',
  })
  @ApiResponse({ status: 200, description: '结果已校验', schema: schemas.complete })
  @ApiResponse({ status: 202, description: '使用同一请求查询进度', schema: schemas.pending })
  @ApiResponse({ status: 400, description: '请求格式错误' })
  @ApiResponse({ status: 401, description: '令牌无效' })
  @ApiResponse({ status: 403, description: '身份或用途不符' })
  @ApiResponse({ status: 404, description: '任务不可见' })
  @ApiResponse({ status: 409, description: '同键改参、结果过期或执行结果未知' })
  @ApiResponse({ status: 422, description: '输入或输出未通过校验' })
  @ApiResponse({ status: 429, description: '超过调用限制' })
  @ApiResponse({ status: 503, description: '任务不可用或已超时' })
  @HttpCode(200)
  @Header('Cache-Control', 'private, no-store')
  @SetMetadata(COMMUNICATION_ROUTE, true)
  @RequireScopes(COMMUNICATION_SCOPE)
  async run(@Ctx() identity: RequestContext, @Body() body: CommunicationRequest,
    @Res({ passthrough: true }) response: Response) {
    const data = await this.tasks.run(identity, body);
    if ('status' in data) response.status(202);
    return { data };
  }
}

/** The ordinary application does not register this module. Uses the host's auth and isolated DB. */
@Module({})
export class CommunicationModule {
  static isolated(): DynamicModule {
    if (!communicationIsolated()) throw new Error('COMMUNICATION_DISABLED');
    return { module: CommunicationModule, controllers: [CommunicationController],
      providers: [CommunicationService, CommunicationStub] };
  }
}
