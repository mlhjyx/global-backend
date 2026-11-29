import {
  BadRequestException,
  Body,
  Controller,
  Get,
  HttpCode,
  HttpStatus,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { AuthGuard } from '../auth/auth.guard';
import { RequireScopes } from '../auth/require-scopes.decorator';
import { ScopesGuard } from '../auth/scopes.guard';
import { ApiEnvelope } from '../common/api-envelope.decorator';
import { envelope } from '../common/envelope';
import {
  ProviderHealthInputError,
  ProviderHealthSweepService,
} from './provider-health-sweep.service';

/**
 * Wave 4 I5：外部供应商余额红灯预警与健康巡检运维端点。
 *
 * 严格限定运营身份（ops:read / ops:write），租户令牌一律 403；
 * 响应仅含脱敏后的余额数值、人民币（¥）估值、24 小时错误计数与制裁名单源健康状态，
 * 严禁输出任何 API Key、Token 或明文 PII。
 */
@ApiTags('System')
@ApiBearerAuth()
@Controller('ops/provider-health')
@UseGuards(AuthGuard, ScopesGuard)
export class ProviderHealthController {
  constructor(private readonly sweep: ProviderHealthSweepService) {}

  @Get()
  @RequireScopes('ops:read')
  @ApiOperation({
    summary: '外部供应商余额与健康红灯快照（含制裁源与近 24 小时 402/429/熔断遥测）',
    description:
      '返回外部验证器/查找器/模型网关/抓取服务的最新健康巡检快照（优先读内存或可选 Redis 缓存，未命中时执行一次 5 秒有界只读探针），同时汇报制裁名单源同步状态与人民币（¥）余额估值，严禁泄露任何密钥。可选传入 workspaceId 以附带该工作空间近 24 小时 402/429/5xx/circuit_open 遥测。仅运营身份（ops:read）可访问。',
  })
  @ApiQuery({
    name: 'workspaceId',
    required: false,
    description: '可选目标工作空间 UUID；传入后补充该工作空间近 24 小时数据库错误遥测',
    schema: { type: 'string', format: 'uuid' },
  })
  @ApiEnvelope({ type: 'object', additionalProperties: true })
  @ApiResponse({ status: 400, description: 'workspaceId 非法' })
  @ApiResponse({ status: 401, description: '未认证' })
  @ApiResponse({ status: 403, description: '非运营身份（缺少 ops:read）' })
  async getHealth(@Query('workspaceId') workspaceId?: string) {
    try {
      return envelope(await this.sweep.getSnapshot({ workspaceId }));
    } catch (error) {
      if (error instanceof ProviderHealthInputError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }

  @Post('refresh')
  @HttpCode(HttpStatus.OK)
  @RequireScopes('ops:write')
  @ApiOperation({
    summary: '立即触发一次有界外部供应商健康与余额巡检并刷新缓存',
    description:
      '对所有已启用且具备受批准只读余额/存活接口的外部供应商并发执行单路 5 秒有界超时探针（MillionVerifier / Emailable / Prospeo / New API / Crawl4AI），同步聚合制裁源与近 24 小时遥测并刷新缓存；并发刷新请求自动合并。所有返回字段零密钥、金额统一人民币（¥）。仅运营身份（ops:write）可调用。',
  })
  @ApiQuery({
    name: 'workspaceId',
    required: false,
    description: '可选目标工作空间 UUID（亦可通过请求体 workspaceId 传入）',
    schema: { type: 'string', format: 'uuid' },
  })
  @ApiEnvelope({ type: 'object', additionalProperties: true })
  @ApiResponse({ status: 400, description: 'workspaceId 非法' })
  @ApiResponse({ status: 401, description: '未认证' })
  @ApiResponse({ status: 403, description: '非运营身份（缺少 ops:write）' })
  async refreshHealth(
    @Query('workspaceId') queryWorkspaceId?: string,
    @Body() body?: Record<string, unknown>,
  ) {
    const bodyWorkspaceId =
      body && typeof body.workspaceId === 'string' ? body.workspaceId : undefined;
    const workspaceId = queryWorkspaceId ?? bodyWorkspaceId;
    try {
      return envelope(await this.sweep.refreshSnapshot({ workspaceId }));
    } catch (error) {
      if (error instanceof ProviderHealthInputError) {
        throw new BadRequestException(error.message);
      }
      throw error;
    }
  }
}
