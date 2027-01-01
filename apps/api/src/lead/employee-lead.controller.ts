import { applyDecorators, Controller, Get, Header, Headers, HttpException, Res, UseGuards } from '@nestjs/common';
import type { Response } from 'express';
import { ApiBearerAuth, ApiOperation, ApiParam, ApiQuery, ApiResponse, ApiTags } from '@nestjs/swagger';
import type { SchemaObject } from '@nestjs/swagger/dist/interfaces/open-api-spec.interface';
import { AuthGuard } from '../auth/auth.guard';
import { Ctx } from '../auth/ctx.decorator';
import {
  EMPLOYEE_LEAD_QUEUES, EMPLOYEE_LEAD_SCOPE, EMPLOYEE_LEAD_STATUSES, EmployeeLeadRoute,
  type EmployeeLeadAction,
} from '../auth/employee-lead-read';
import { RequireScopes } from '../auth/require-scopes.decorator';
import type { RequestContext } from '../auth/request-context';
import { ScopesGuard } from '../auth/scopes.guard';
import { EmployeeLeadService } from './employee-lead.service';

const uuid = { type: 'string', format: 'uuid' };
const hex = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const instant = { type: 'string', format: 'date-time' };
const text = { type: 'string' };
const nullableText = { ...text, nullable: true };
const flag = { type: 'boolean' };
const count = { type: 'integer', minimum: 0 };
const version = { type: 'integer', minimum: 1 };
const enumeration = (...values: string[]) => ({ ...text, enum: values });
const listOf = (items: SchemaObject) => ({ type: 'array', items });
function closed(properties: Record<string, SchemaObject>, optional: string[] = []): SchemaObject {
  return {
    type: 'object', additionalProperties: false,
    required: Object.keys(properties).filter(name => !optional.includes(name)), properties,
  };
}

const company = { companyName: text, domain: nullableText, country: nullableText };
const summary = {
  leadId: uuid, buyerCompanyId: uuid, icpId: uuid, ...company,
  status: enumeration(...EMPLOYEE_LEAD_STATUSES), queue: enumeration(...EMPLOYEE_LEAD_QUEUES),
};
const validUntil = { ...instant, nullable: true };
const portalMediaType = 'application/vnd.gainos.employee-delivery.v2+json';
const contacts = closed({ contacts: listOf(closed({
  contactId: uuid, contactPointId: uuid, name: nullableText, nameDerivedPendingReview: flag, email: { ...text, format: 'email' },
})) });
const avatarPoint = {
  contactId: uuid, contactPointId: uuid, name: text, nameDerivedPendingReview: { type: 'boolean', enum: [false] },
  email: { ...text, format: 'email' }, avatarVersion: uuid,
};
const leadTarget = { leadId: uuid, buyerCompanyId: uuid, icpId: uuid, engagementId: uuid, engagementVersion: version };
const deliveryTarget = {
  ...leadTarget, deliveryId: uuid, qualifiedLeadId: uuid, qualificationEventId: uuid,
  contactRevision: { ...version, nullable: true }, contactSetDigest: hex,
};
function response(action: EmployeeLeadAction, data: SchemaObject, target?: SchemaObject) {
  const purpose = action === 'avatars' || action === 'avatar' ? enumeration('employee.customer', 'legacy.assigned-avatar')
    : action === 'candidates' ? enumeration('employee.customer', 'legacy.assigned-draft')
    : enumeration(['legacy-handoff', 'company-check', 'verify'].includes(action) ? 'legacy.assigned-draft' : 'employee.customer');
  const meta = closed({
    requestId: uuid, requestDigest: hex, workspaceId: uuid, membershipId: uuid, authorityRef: hex,
    scopeVersion: hex, action: enumeration(action), purpose, fieldProfile: enumeration(action), validUntil: instant,
    ...(target ? { resolvedSellerId: uuid, target } : { orderVersion: hex }),
    ...(action === 'detail' ? { staleQualifiedLeadIds: listOf(uuid) } : {}),
  }, ['staleQualifiedLeadIds']);
  return closed({ data, meta });
}

const errorCodes = {
  400: ['VALIDATION_ERROR'],
  401: ['TOKEN_MISSING', 'TOKEN_INVALID', 'AUTH_REQUIRED'],
  403: ['TOKEN_SCOPE_INVALID', 'WORKSPACE_NOT_ADMITTED', 'SCOPE_REQUIRED', 'CUSTOMER_ACTION_DENIED'],
  404: ['EMPLOYEE_LEAD_NOT_FOUND'],
  409: ['CUSTOMER_VIEW_CHANGED'],
  502: ['CUSTOMER_CONTRACT_MISMATCH'],
  503: ['CUSTOMER_READ_UNAVAILABLE'],
};
function deliverySchema(...kinds: string[]): SchemaObject {
  const channels = listOf(closed({ kind: enumeration(...kinds), value: text }));
  return { oneOf: [
    response('delivery', closed({
      leadId: uuid, qualifiedLeadId: uuid, ...company, validUntil, companyChannels: channels,
      publicRoles: listOf(closed({ title: nullableText, department: nullableText })),
    }), closed(deliveryTarget)),
    response('company-check', closed({ companyChannels: channels }), closed(deliveryTarget)),
  ] };
}

function readResponses(...variants: SchemaObject[]) {
  return readContent({ 'application/json': { schema: { oneOf: variants } } });
}

function readContent(content: Record<string, { schema: SchemaObject }>) {
  return applyDecorators(
    Header('Cache-Control', 'private, no-store'),
    ApiResponse({
      status: 200, description: '仅返回本次回查与真实资源共同允许的字段。meta 供服务端终检。',
      headers: { 'Cache-Control': { schema: enumeration('private, no-store') } },
      content,
    }),
    ...Object.entries(errorCodes).map(([status, codes]) => ApiResponse({
      status: Number(status), description: codes.join(' / '),
      schema: closed({ error: closed({
        code: enumeration(...codes), message: text,
        ...(status === '403' ? { details: closed({ required: listOf(enumeration(EMPLOYEE_LEAD_SCOPE)) }) } : {}),
      }, ['details']) }),
    })),
  );
}

@ApiTags('Leads')
@ApiBearerAuth()
@Controller('employee-leads')
@UseGuards(AuthGuard, ScopesGuard)
@RequireScopes(EMPLOYEE_LEAD_SCOPE)
export class EmployeeLeadController {
  constructor(private readonly reads: EmployeeLeadService) {}

  // A preceding engine without these routes also produces a generic 404.
  // Only this registered resource handler can issue the object-level denial.
  private async read(ctx: RequestContext) {
    try {
      return await this.reads.read(ctx);
    } catch (error) {
      if (error instanceof HttpException && error.getStatus() === 404) {
        throw new HttpException({ error: { code: 'EMPLOYEE_LEAD_NOT_FOUND', message: 'Not found' } }, 404);
      }
      throw error;
    }
  }

  @Get()
  @EmployeeLeadRoute('list')
  @ApiOperation({ operationId: 'EmployeeLeadController_list_v1', summary: '按当前员工授权查询线索、单条摘要或原跟进资格' })
  @ApiQuery({ name: 'q', required: false, schema: { ...text, minLength: 1, maxLength: 100 } })
  @ApiQuery({ name: 'icpId', required: false, schema: uuid })
  @ApiQuery({ name: 'status', required: false, enum: [...EMPLOYEE_LEAD_STATUSES] })
  @ApiQuery({ name: 'queue', required: false, enum: [...EMPLOYEE_LEAD_QUEUES] })
  @ApiQuery({ name: 'limit', required: false, description: '仅 query 必传。detail 与 legacy-handoff 禁止所有查询参数。',
    schema: { type: 'integer', minimum: 1, maximum: 100 } })
  @ApiQuery({ name: 'afterLeadId', required: false, description: '仅 query，须与 orderVersion 成对提供。', schema: uuid })
  @ApiQuery({ name: 'orderVersion', required: false, schema: hex })
  @readResponses(
    response('query', closed({
      items: listOf(closed(summary)), totalLeads: count, totalBuyers: count,
      byQueue: closed(Object.fromEntries(EMPLOYEE_LEAD_QUEUES.map(queue => [queue, count]))),
      nextAfterLeadId: { ...uuid, nullable: true },
    })),
    response('detail', closed({
      ...summary, deliveries: listOf(closed({ qualifiedLeadId: uuid, deliveredAt: instant, validUntil })),
    }, ['deliveries']), closed(leadTarget)),
    response('legacy-handoff', closed({
      lead: closed(summary), hasChannel: flag, suppressed: flag, sanctionsHold: flag,
    }), closed(leadTarget)),
  )
  list(@Ctx() ctx: RequestContext) {
    return this.read(ctx);
  }

  @Get(':leadId/delivery')
  @EmployeeLeadRoute('delivery')
  @ApiOperation({ operationId: 'EmployeeLeadController_delivery_v1', summary: '核对已授权的单次交付或复查公司渠道' })
  @ApiParam({ name: 'leadId', schema: uuid })
  @readContent({
    'application/json': { schema: deliverySchema('email', 'contact_form') },
    [portalMediaType]: { schema: deliverySchema('email', 'contact_form', 'supplier_portal') },
  })
  async delivery(
    @Ctx() ctx: RequestContext,
    @Headers('accept') accept: string | undefined,
    @Res({ passthrough: true }) res: Response,
  ) {
    const result = await this.read(ctx);
    // Only an explicit opt-in can widen the closed enum. Wildcards keep the original wire shape.
    if (accept?.trim().toLowerCase() === portalMediaType) {
      res.type(portalMediaType);
      return result;
    }
    const { data } = result;
    if ('companyChannels' in data && data.companyChannels) {
      return { ...result, data: { ...data, companyChannels: data.companyChannels.filter(c => c.kind !== 'supplier_portal') } };
    }
    return result;
  }

  @Get(':leadId/contacts')
  @EmployeeLeadRoute('contacts')
  @ApiOperation({ operationId: 'EmployeeLeadController_contacts_v1', summary: '读取已交付候选或复核本人选定的单一邮箱点' })
  @ApiParam({ name: 'leadId', schema: uuid })
  @readResponses(
    response('candidates', contacts, closed(deliveryTarget)),
    response('verify', contacts, closed({ ...deliveryTarget, contactId: uuid, contactPointId: uuid })),
  )
  contacts(@Ctx() ctx: RequestContext) {
    return this.read(ctx);
  }

  @Get(':leadId/avatars')
  @EmployeeLeadRoute('avatars')
  @ApiOperation({ operationId: 'EmployeeLeadController_avatars_v1', summary: '按员工签名范围读取已审核的联系人头像' })
  @ApiParam({ name: 'leadId', schema: uuid })
  @readResponses(
    response('avatars', closed({ contacts: listOf(closed(avatarPoint)) }), closed(deliveryTarget)),
    response('avatar', closed({ contacts: { ...listOf(closed({
      ...avatarPoint, contentBase64: { type: 'string', maxLength: 86000 },
    })), minItems: 1, maxItems: 1 } }), closed({ ...deliveryTarget, contactId: uuid, contactPointId: uuid, avatarVersion: uuid })),
  )
  avatars(@Ctx() ctx: RequestContext) {
    return this.read(ctx);
  }
}
