import { applyDecorators, Controller, Get, HttpCode, Param, ParseUUIDPipe, Post, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import { AuthGuard } from '../auth/auth.guard';
import { Ctx } from '../auth/ctx.decorator';
import { DISCOVERY_PROTECTION_SCOPE, DiscoveryProtectionRoute } from '../auth/discovery-protection';
import { RequireScopes } from '../auth/require-scopes.decorator';
import type { RequestContext } from '../auth/request-context';
import { ScopesGuard } from '../auth/scopes.guard';

import { envelope } from '../common/envelope';
import { PrismaService } from '../prisma/prisma.service';
import { employeeDiscoveryProtection } from './discovery-protection';
import { ManagedAdmissionAuthority } from './plan-admission';

const headers = { 'Cache-Control': { required: true, schema: { type: 'string', enum: ['no-store', 'private, no-store'] } } };
const errors: [number, string, string[]][] = [
  [400, '参数校验失败', ['VALIDATION_ERROR']],
  [401, '缺少或无法核实保护凭据', ['TOKEN_MISSING', 'TOKEN_INVALID']],
  [403, '未获准的工作空间、身份、用途或原单', ['WORKSPACE_NOT_ADMITTED', 'TOKEN_SCOPE_INVALID', 'SCOPE_REQUIRED']],
  [404, '本企业未找到与原授权完全相符的受理记录', ['NOT_FOUND']],
  [409, '同一原单已有不一致的保护记录', ['BINDING_CONFLICT']],
  [503, '暂时无法核实，保留原号', ['RUNTIME_ADMISSION_CLOSED', 'AUTH_VERIFICATION_UNAVAILABLE', 'DISCOVERY_PROTECTION_UNAVAILABLE']],
];

function protectionContract(register: boolean) {
  const data = {
    type: 'object', additionalProperties: false, required: ['state', 'inFlight'],
    properties: {
      state: { type: 'string', enum: register ? ['REGISTERED'] : ['REGISTERED', 'NOT_REGISTERED'] },
      inFlight: { type: 'string', enum: ['UNVERIFIED'] },
    },
  };
  return applyDecorators(
    ApiParam({ name: 'runId', type: String, format: 'uuid' }),
    ApiResponse({
      status: 200, headers, description: '仅报告原暂停与原单的登记事实，实际在途和费用仍须另核。',
      schema: { type: 'object', required: ['data'], additionalProperties: false, properties: { data } },
    }),
    ...errors.map(([status, description, codes]) => ApiResponse({
      status, description, headers,
      schema: { type: 'object', required: ['error'], properties: {
        error: { type: 'object', required: ['code', 'message'], properties: {
          code: { type: 'string', enum: codes }, message: { type: 'string' },
          details: { type: 'object', additionalProperties: true },
        } },
      } },
    })),
  );
}

@ApiTags('Discovery')
@ApiBearerAuth()
@Controller({ path: 'discovery-runs/:runId/employee-protection', version: '1' })
@UseGuards(AuthGuard, ScopesGuard)
export class DiscoveryProtectionController {
  constructor(private readonly db: PrismaService, private readonly authority: ManagedAdmissionAuthority) {}

  @Post()
  @HttpCode(200)
  @DiscoveryProtectionRoute('register')
  @RequireScopes(DISCOVERY_PROTECTION_SCOPE)
  @ApiOperation({ summary: '按已提交的员工暂停决定和已受理原单登记保护' })
  @protectionContract(true)
  async register(@Ctx() ctx: RequestContext, @Param('runId', ParseUUIDPipe) runId: string) {
    return envelope(await employeeDiscoveryProtection(this.db, this.authority, ctx, runId, 'register'));
  }

  @Get()
  @DiscoveryProtectionRoute('status')
  @RequireScopes(DISCOVERY_PROTECTION_SCOPE)
  @ApiOperation({ summary: '按同一决定和同一原单核实保护登记结果' })
  @protectionContract(false)
  async status(@Ctx() ctx: RequestContext, @Param('runId', ParseUUIDPipe) runId: string) {
    return envelope(await employeeDiscoveryProtection(this.db, this.authority, ctx, runId, 'status'));
  }
}
