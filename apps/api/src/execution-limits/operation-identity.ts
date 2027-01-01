import { createHash } from 'node:crypto';
import { ExecutionControlError } from './execution-control-error';
import { assertBoundedPrintable } from './task-call-scope';
import {
  canonicalIcpRejudgeRequestMaterialBody,
  normalizeIcpRejudgeBody,
  type IcpRejudgeHttpRequestBody,
} from '../icp/icp-rejudge-request';

export type { IcpRejudgeHttpRequestBody } from '../icp/icp-rejudge-request';

type JsonPrimitive = string | number | boolean | null;
type JsonValue = JsonPrimitive | readonly JsonValue[] | { readonly [key: string]: JsonValue };

export interface OperationIdentity {
  readonly purpose: 'understanding.run' | 'icp.rejudge' | 'discovery.run' | 'contact.enrich' |
    'contact.verify' | 'outreach.draft' | 'campaign.plan';
  readonly subjectType: 'company' | 'icp' | 'contact_point' | 'lead' | 'campaign';
  readonly subjectId: string;
  readonly requestSha256: string;
}

/** Retain the exact keys used by receipts, traces and per-task counters. No monetary authorization. */
export function operationKey(identity: OperationIdentity): string {
  const key = [identity.purpose, identity.subjectType, identity.subjectId, identity.requestSha256].join(':');
  assertBoundedPrintable('operationKey', key);
  return key;
}

export type WorkspaceOperationRequest =
  | Readonly<{
      operation: 'POST /companies';
      body: Readonly<{
        website?: string;
        name?: string;
        industry?: string;
        targetMarkets?: string[];
        products?: string[];
        uniqueOfferings?: ReadonlyArray<{
          name: string;
          identityNamespace: string;
          identityKey: string;
        }>;
        businessEmail?: string;
      }>;
    }>
  | Readonly<{
      operation: 'POST /icps/:icpId/rejudge';
      icpId: string;
      body: Readonly<IcpRejudgeHttpRequestBody>;
    }>
  | Readonly<{
      operation: 'POST /canonical-companies/:id/discover-contacts';
      companyId: string;
      /** 每次点击联系人发现生成的幂等键；缺省时请求哈希与旧版一致。 */
      body?: Readonly<{ attemptId?: string; leadId?: string }>;
    }>
  | Readonly<{
      operation: 'POST /canonical-companies/:id/guess-emails';
      companyId: string;
      body?: unknown;
    }>
  | Readonly<{
      operation: 'POST /canonical-companies/:id/enrich-contacts';
      companyId: string;
      /** 每次富集请求的幂等键（同 discover-contacts 口径：只有 attemptId 进请求哈希）。 */
      body?: Readonly<{ attemptId?: string }>;
    }>
  | Readonly<{
      operation: 'POST /contact-points/:pointId/verify';
      pointId: string;
      body?: unknown;
    }>
  | Readonly<{
      operation: 'POST /leads/:leadId/outreach-drafts';
      leadId: string;
      /** 缺省时请求哈希与旧版一致；重拟（E-184）或预览（E-183）传参时纳入哈希。 */
      body?: Readonly<{ attemptId?: string; preview?: boolean }>;
    }>
  | Readonly<{
      operation: 'POST /leads/:leadId/outreach-drafts/preview';
      leadId: string;
      body?: Readonly<{ attemptId?: string }>;
    }>
  | Readonly<{
      operation: 'POST /campaigns/:campaignId/plan-drafts';
      campaignId: string;
      /** 规划 job 的幂等键。发起新规划时使用新 jobId。 */
      body: Readonly<{ jobId: string }>;
    }>;

export interface GuessEmailsHttpRequestBody {
  readonly lawfulBasis?: string;
  readonly lawfulBasisRef?: string;
  readonly lawfulBasisNote?: string;
  readonly allowPersonalWithoutBasis?: boolean;
  readonly maxContacts?: number;
  readonly maxProbe?: number;
}

export interface VerifyContactPointHttpRequestBody {
  readonly lawfulBasis?: string;
  readonly lawfulBasisRef?: string;
  readonly lawfulBasisNote?: string;
  readonly allowPersonalWithoutBasis?: boolean;
}

function invalidRequest(): never {
  throw new ExecutionControlError('EXECUTION_BUDGET_REQUEST_INVALID');
}

function canonicalJson(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string' || typeof value === 'boolean') {
    return JSON.stringify(value);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) invalidRequest();
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`;
  }
  if (typeof value !== 'object') invalidRequest();
  const prototype = Object.getPrototypeOf(value);
  if (prototype !== Object.prototype && prototype !== null) invalidRequest();
  const record = value as Record<string, unknown>;
  return `{${Object.keys(record)
    .filter((key) => record[key] !== undefined)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
    .join(',')}}`;
}

function requestMaterial(request: WorkspaceOperationRequest): JsonValue {
  switch (request.operation) {
    case 'POST /companies':
      return { operation: request.operation, body: request.body } as JsonValue;
    case 'POST /icps/:icpId/rejudge': {
      const normalized = normalizeIcpRejudgeBody(request.body, invalidRequest);
      return {
        operation: request.operation,
        icpId: request.icpId,
        body: canonicalIcpRejudgeRequestMaterialBody(normalized) as unknown as JsonValue,
      };
    }
    case 'POST /canonical-companies/:id/discover-contacts':
      return {
        operation: request.operation,
        companyId: request.companyId,
        // 只对本次提供的线索和尝试标识计算哈希，兼容旧请求。
        ...(request.body === undefined
          ? {}
          : { body: request.body as JsonValue }),
      };
    case 'POST /canonical-companies/:id/guess-emails':
      return {
        operation: request.operation,
        companyId: request.companyId,
        body: (request.body ?? null) as JsonValue,
      };
    case 'POST /canonical-companies/:id/enrich-contacts':
      return {
        operation: request.operation,
        companyId: request.companyId,
        // 仅当客户端带 attemptId 时才进入哈希（与 discover-contacts 同口径）。
        ...(request.body?.attemptId === undefined
          ? {}
          : { body: { attemptId: request.body.attemptId } }),
      };
    case 'POST /contact-points/:pointId/verify':
      return {
        operation: request.operation,
        pointId: request.pointId,
        body: (request.body ?? null) as JsonValue,
      };
    case 'POST /leads/:leadId/outreach-drafts':
      return {
        operation: request.operation,
        leadId: request.leadId,
        ...(request.body === undefined ? {} : { body: request.body as JsonValue }),
      };
    case 'POST /leads/:leadId/outreach-drafts/preview':
      return {
        operation: request.operation,
        leadId: request.leadId,
        ...(request.body === undefined ? {} : { body: request.body as JsonValue }),
      };
    case 'POST /campaigns/:campaignId/plan-drafts':
      return {
        operation: request.operation,
        campaignId: request.campaignId,
        body: request.body as JsonValue,
      };
  }
}

export function operationIdentity(
  request: WorkspaceOperationRequest,
): Readonly<OperationIdentity> {
  const requestSha256 = createHash('sha256')
    .update(canonicalJson(requestMaterial(request)), 'utf8')
    .digest('hex');

  switch (request.operation) {
    case 'POST /companies':
      return Object.freeze({
        purpose: 'understanding.run',
        subjectType: 'company',
        subjectId: `request:${requestSha256}`,
        requestSha256,
      });
    case 'POST /icps/:icpId/rejudge':
      return Object.freeze({
        purpose: 'icp.rejudge',
        subjectType: 'icp',
        subjectId: request.icpId,
        requestSha256,
      });
    case 'POST /canonical-companies/:id/discover-contacts':
    case 'POST /canonical-companies/:id/guess-emails':
      return Object.freeze({
        purpose: 'discovery.run',
        subjectType: 'company',
        subjectId: request.companyId,
        requestSha256,
      });
    case 'POST /canonical-companies/:id/enrich-contacts':
      return Object.freeze({
        purpose: 'contact.enrich',
        subjectType: 'company',
        subjectId: request.companyId,
        requestSha256,
      });
    case 'POST /contact-points/:pointId/verify':
      return Object.freeze({
        purpose: 'contact.verify',
        subjectType: 'contact_point',
        subjectId: request.pointId,
        requestSha256,
      });
    case 'POST /leads/:leadId/outreach-drafts':
    case 'POST /leads/:leadId/outreach-drafts/preview':
      return Object.freeze({
        purpose: 'outreach.draft',
        subjectType: 'lead',
        subjectId: request.leadId,
        requestSha256,
      });
    case 'POST /campaigns/:campaignId/plan-drafts':
      return Object.freeze({
        purpose: 'campaign.plan',
        subjectType: 'campaign',
        subjectId: request.campaignId,
        requestSha256,
      });
  }
}

/** Canonical public DTO boundary for stable operation keys. */
export function guessEmailsIdentity(
  companyId: string,
  body?: GuessEmailsHttpRequestBody,
): Readonly<OperationIdentity> {
  return operationIdentity({
    operation: 'POST /canonical-companies/:id/guess-emails',
    companyId,
    body: body
      ? {
          lawfulBasis: body.lawfulBasis,
          lawfulBasisRef: body.lawfulBasisRef,
          lawfulBasisNote: body.lawfulBasisNote,
          allowPersonalWithoutBasis: body.allowPersonalWithoutBasis,
          maxContacts: body.maxContacts,
          maxProbe: body.maxProbe,
        }
      : undefined,
  });
}

/** Canonical public DTO boundary for stable operation keys. */
export function discoverContactsIdentity(
  companyId: string,
  body?: { readonly attemptId?: string; readonly leadId?: string },
): Readonly<OperationIdentity> {
  const attemptId = body?.attemptId;
  const leadId = body?.leadId;
  return operationIdentity({
    operation: 'POST /canonical-companies/:id/discover-contacts',
    companyId,
    ...(attemptId === undefined && leadId === undefined ? {} : {
      body: {
        ...(attemptId === undefined ? {} : { attemptId }),
        ...(leadId === undefined ? {} : { leadId }),
      },
    }),
  });
}

/** Canonical public DTO boundary for stable operation keys. */
export function enrichContactsIdentity(
  companyId: string,
  body?: { readonly attemptId?: string },
): Readonly<OperationIdentity> {
  const attemptId = body?.attemptId;
  return operationIdentity({
    operation: 'POST /canonical-companies/:id/enrich-contacts',
    companyId,
    ...(attemptId === undefined ? {} : { body: { attemptId } }),
  });
}

/** Canonical public DTO boundary for stable operation keys. */
export function verifyContactPointIdentity(
  pointId: string,
  body?: VerifyContactPointHttpRequestBody,
): Readonly<OperationIdentity> {
  return operationIdentity({
    operation: 'POST /contact-points/:pointId/verify',
    pointId,
    body: body
      ? {
          lawfulBasis: body.lawfulBasis,
          lawfulBasisRef: body.lawfulBasisRef,
          lawfulBasisNote: body.lawfulBasisNote,
          allowPersonalWithoutBasis: body.allowPersonalWithoutBasis,
        }
      : undefined,
  });
}

/** Canonical public DTO boundary for stable operation keys. */
export function icpRejudgeIdentity(
  icpId: string,
  body: IcpRejudgeHttpRequestBody,
): Readonly<OperationIdentity> {
  return operationIdentity({
    operation: 'POST /icps/:icpId/rejudge',
    icpId,
    body,
  });
}
