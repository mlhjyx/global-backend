import { applyDecorators, Controller, Get, Header, HttpCode, Post, Res, StreamableFile, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiBody, ApiOperation, ApiParam, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { SchemaObject } from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';
import type { Response } from 'express';
import { AuthGuard } from '../auth/auth.guard';
import { Ctx } from '../auth/ctx.decorator';
import { EMPLOYEE_RESOURCE_SCOPE, EmployeeResourceRoute } from '../auth/employee-resource-read';
import type { RequestContext } from '../auth/request-context';
import { RequireScopes } from '../auth/require-scopes.decorator';
import { ScopesGuard } from '../auth/scopes.guard';
import { ReadOnlyControlPlane } from '../runtime/read-only-control-plane.decorator';
import { EmployeeResourceService } from './employee-resource.service';

const id: SchemaObject = { type: 'string', format: 'uuid' };
const digest: SchemaObject = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const version: SchemaObject = { type: 'integer', minimum: 1, maximum: 2147483647 };
const instant: SchemaObject = { type: 'string', format: 'date-time' };
const closed = (properties: Record<string, SchemaObject>): SchemaObject => ({
  type: 'object', additionalProperties: false, properties, required: Object.keys(properties),
});
const meta = closed({
  workspaceId: id, grantId: id, requestId: id, requestDigest: digest,
  authorityRef: digest, scopeVersion: digest, validUntil: instant,
});
const statuses: Record<number, string[]> = {
  400: ['VALIDATION_ERROR'], 401: ['TOKEN_MISSING','TOKEN_INVALID'],
  403: ['TOKEN_SCOPE_INVALID','WORKSPACE_NOT_ADMITTED','SCOPE_REQUIRED','EMPLOYEE_RESOURCE_DENIED'],
  404: ['EMPLOYEE_RESOURCE_NOT_FOUND'], 409: ['RESOURCE_CHANGED'],
  502: ['EMPLOYEE_RESOURCE_MISMATCH'], 503: ['EMPLOYEE_RESOURCE_UNAVAILABLE'],
};
const citation = { claimId: id, claimVersion: version, evidenceId: id };
const noStore = { schema: { type: 'string', enum: ['private, no-store'] } };

function responses(data?: SchemaObject) {
  return applyDecorators(
    Header('Cache-Control', 'private, no-store'),
    ApiParam({ name: 'grantId', required: true, schema: id }),
    ApiResponse(data ? {
      status: 200, description: '仅返回当前单项审批允许的资料。meta 只供系统复核。',
      headers: { 'Cache-Control': noStore }, schema: closed({ data, meta }),
    } : {
      status: 200, description: '核对授权、文件内容与版本后的完整字节。禁止缓存和范围请求。',
      headers: { 'Cache-Control': noStore, 'X-Employee-Until': { schema: instant },
        'X-Employee-Sha256': { schema: digest }, 'X-Employee-Proof': { schema: digest },
        'X-Employee-Mime': { schema: { type: 'string', maxLength: 120 } },
        'Content-Length': { schema: { type: 'integer', minimum: 1, maximum: 209715200 } } },
      content: { 'application/octet-stream': { schema: { type: 'string', format: 'binary' } } },
    }),
    ...Object.entries(statuses).map(([code, values]) => ApiResponse({
      status: Number(code), description: values.join(' / '),
      schema: closed({ error: {
        type: 'object', additionalProperties: false, required: ['code', 'message'],
        properties: {
          code: { type: 'string', enum: values }, message: { type: 'string' },
          ...(code === '403' && { details: closed({
            required: { type: 'array', items: { type: 'string', enum: [EMPLOYEE_RESOURCE_SCOPE] } },
          }) }),
        },
      } }),
    })),
  );
}

@ApiTags('Employee resources')
@ApiBearerAuth()
@Controller('employee-resources')
@UseGuards(AuthGuard, ScopesGuard)
@RequireScopes(EMPLOYEE_RESOURCE_SCOPE)
export class EmployeeResourceController {
  constructor(private readonly service: EmployeeResourceService) {}

  @Get(':grantId/run-summary')
  @EmployeeResourceRoute('run-summary')
  @ApiOperation({ operationId: 'EmployeeResourceController_runSummary_v1', summary: '核实单次运行中获准的交付数量' })
  @responses(closed({
    state: { type: 'string', enum: ['hidden','not_checked','in_progress','source_failed','partial','unverified',
      'empty_result','has_result','not_displayable'] },
    visibleCount: { type: 'integer', minimum: 0, nullable: true },
  }))
  runSummary(@Ctx() ctx: RequestContext) { return this.service.read(ctx); }

  @Get(':grantId/document')
  @EmployeeResourceRoute('document')
  @ApiOperation({ operationId: 'EmployeeResourceController_document_v1', summary: '核实单份企业资料的当前版本' })
  @responses(closed({ documentId: id, parseRevision: version, mimeType: { type: 'string', maxLength: 120 },
    kind: { type: 'string', enum: ['pdf','docx','pptx','other','txt','md'] },
    sizeBytes: { type: 'integer', minimum: 1, maximum: 209715200 } }))
  document(@Ctx() ctx: RequestContext) { return this.service.read(ctx); }

  @Post(':grantId/evidence')
  // The body keeps the search text out of the URL. This is a lookup of
  // approved facts only: no model, enqueue, work creation or mutation.
  @ReadOnlyControlPlane()
  @HttpCode(200)
  @EmployeeResourceRoute('evidence')
  @ApiOperation({ operationId: 'EmployeeResourceController_evidence_v1', summary: '限定单份资料检索或复核一条已批准的 AI 引用' })
  @ApiBody({ required: true, schema: { oneOf: [
    closed({ search: { type: 'string', minLength: 2, maxLength: 500 },
      limit: { type: 'integer', minimum: 1, maximum: 50 } }), closed(citation),
  ] } })
  @responses(closed({ items: { type: 'array', maxItems: 50, items: closed({
    ...citation, statement: { type: 'string', maxLength: 4000 }, quote: { type: 'string', maxLength: 2000 },
  }) } }))
  evidence(@Ctx() ctx: RequestContext) { return this.service.read(ctx); }

  @Get(':grantId/content')
  @EmployeeResourceRoute('content')
  @ApiOperation({ operationId: 'EmployeeResourceController_content_v1', summary: '读取本次获准的单份企业原件' })
  @responses()
  content(@Ctx() ctx: RequestContext, @Res({ passthrough: true }) res: Response) {
    return this.file(ctx, res);
  }

  @Get(':grantId/page/:pageNumber')
  @EmployeeResourceRoute('page')
  @ApiParam({ name: 'pageNumber', required: true, schema: { type: 'integer', minimum: 1, maximum: 10000 } })
  @ApiOperation({ operationId: 'EmployeeResourceController_page_v1', summary: '读取当前解析版本内一张已核实的页图' })
  @responses()
  page(@Ctx() ctx: RequestContext, @Res({ passthrough: true }) res: Response) {
    return this.file(ctx, res);
  }

  private async file(ctx: RequestContext, res: Response) {
    const result = await this.service.download(ctx);
    if (res.destroyed) result.stream.destroy();
    res.once('close', () => result.stream.destroy());
    res.setHeader('X-Employee-Until', result.validUntil);
    res.setHeader('X-Employee-Proof', result.proof);
    res.setHeader('X-Employee-Sha256', result.digest);
    res.setHeader('X-Employee-Mime', result.mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    return new StreamableFile(result.stream, {
      type: 'application/octet-stream', length: result.size, disposition: 'attachment',
    }).setErrorHandler(() => res.destroy());
  }
}
