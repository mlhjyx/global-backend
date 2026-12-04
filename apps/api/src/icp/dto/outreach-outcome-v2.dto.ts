import { BadRequestException } from '@nestjs/common';
import Ajv from 'ajv';
import addFormats from 'ajv-formats';

const SOURCE_CATEGORIES = ['system_observed', 'seller_confirmed', 'test_or_demo'] as const;
const ACTOR_KINDS = ['user', 'service'] as const;
const PRODUCER_CODES = [
  'followup_delivery', 'contact_plan', 'followup_scheduler', 'outreach_sender',
  'imap_ingest', 'outreach_compliance', 'seller_record', 'opportunity', 'legacy_opportunity',
] as const;
const CHANNELS = ['email', 'phone', 'linkedin', 'whatsapp', 'website_form', 'in_person'] as const;
const CHANGE_KINDS = ['original', 'replace', 'retract'] as const;
const CORRECTION_REASONS = ['classification_error', 'attribution_error', 'entry_error', 'duplicate_fact', 'invalid_evidence'] as const;
const EVIDENCE_KINDS = [
  'delivery', 'contact_plan', 'send_attempt', 'inbound_message', 'reply_insight',
  'seller_record', 'stage_fact', 'quote_version', 'call_attempt', 'task_completion',
  'consent_record',
] as const;
const INTENTS = [
  'price_inquiry', 'sample_request', 'quote_request', 'meeting_request',
  'referral', 'later', 'not_interested', 'wrong_person', 'other',
] as const;
const BOUNCE_CLASSES = ['invalid_address', 'temporary', 'policy'] as const;
const LOST_REASONS = [
  'price', 'minimum_order_quantity', 'certification', 'lead_time_or_capacity',
  'technical_or_sample_failure', 'payment_terms', 'purchase_cancelled_or_delayed',
  'unresponsive_after_quote_or_sample', 'not_a_buyer', 'competitor_price_check',
] as const;
const STAGES = [
  'pending_verification', 'requirements_confirmed', 'sampling', 'quotation',
  'negotiation', 'trial_order', 'won', 'repeat_order',
] as const;
const UNKNOWN_REASONS = ['not_provided', 'ambiguous', 'erased'] as const;

type EvidenceKind = (typeof EVIDENCE_KINDS)[number];
type SourceCategory = (typeof SOURCE_CATEGORIES)[number];

interface EventRule {
  source: Exclude<SourceCategory, 'test_or_demo'> | 'both';
  primary: readonly EvidenceKind[];
  supporting?: readonly EvidenceKind[];
  details?: readonly (keyof OutcomeDetails)[];
}

const observed = 'system_observed';
const confirmed = 'seller_confirmed';

const EVENT_RULES = {
  engagement_created: { source: observed, primary: ['delivery'] },
  contact_plan_available: { source: observed, primary: ['contact_plan'], details: ['revision'] },
  touch_attempted: { source: observed, primary: ['send_attempt'], details: ['revision'] },
  smtp_accepted: { source: observed, primary: ['send_attempt'] },
  bounce_invalid_address: { source: 'both', primary: ['inbound_message', 'send_attempt'], details: ['bounceClass'] },
  bounce_temporary: { source: 'both', primary: ['inbound_message', 'send_attempt'], details: ['bounceClass'] },
  bounce_policy: { source: 'both', primary: ['inbound_message', 'send_attempt'], details: ['bounceClass'] },
  out_of_office: { source: 'both', primary: ['inbound_message'], supporting: ['reply_insight'] },
  unsubscribed: { source: 'both', primary: ['consent_record', 'inbound_message'] },
  complaint: { source: 'both', primary: ['consent_record', 'inbound_message'] },
  human_reply: { source: 'both', primary: ['inbound_message'], supporting: ['reply_insight'], details: ['replyClass'] },
  positive_reply: { source: 'both', primary: ['inbound_message'], supporting: ['reply_insight'], details: ['intents', 'revision'] },
  manual_touch_completed: { source: confirmed, primary: ['call_attempt', 'task_completion', 'seller_record'] },
  seller_reported_reply: { source: confirmed, primary: ['seller_record'] },
  inquiry_drafted: { source: 'both', primary: ['reply_insight', 'stage_fact'], supporting: ['inbound_message', 'seller_record'], details: ['stage', 'revision'] },
  inquiry_rejected: { source: confirmed, primary: ['stage_fact'], supporting: ['reply_insight'], details: ['stage', 'revision'] },
  opportunity_confirmed: { source: confirmed, primary: ['stage_fact'], supporting: ['inbound_message', 'seller_record'], details: ['stage', 'revision'] },
  meeting_booked: { source: confirmed, primary: ['stage_fact'], supporting: ['seller_record', 'inbound_message'], details: ['stage', 'revision'] },
  meeting_held: { source: confirmed, primary: ['stage_fact'], supporting: ['seller_record', 'task_completion'], details: ['stage', 'revision'] },
  sample_sent: { source: confirmed, primary: ['stage_fact'], supporting: ['seller_record', 'task_completion'], details: ['stage', 'revision'] },
  sample_received: { source: confirmed, primary: ['stage_fact'], supporting: ['seller_record', 'inbound_message'], details: ['stage', 'revision'] },
  quote_issued: { source: confirmed, primary: ['quote_version'], supporting: ['stage_fact'], details: ['stage', 'revision'] },
  negotiation_started: { source: confirmed, primary: ['stage_fact'], supporting: ['seller_record'], details: ['stage', 'revision'] },
  trial_order: { source: confirmed, primary: ['stage_fact'], supporting: ['seller_record'], details: ['stage', 'revision'] },
  won: { source: confirmed, primary: ['stage_fact'], supporting: ['seller_record'], details: ['stage', 'revision'] },
  repeat_order: { source: confirmed, primary: ['stage_fact'], supporting: ['seller_record'], details: ['stage', 'revision'] },
  deferred: { source: confirmed, primary: ['stage_fact'], supporting: ['seller_record'], details: ['stage', 'revision'] },
  lost: { source: confirmed, primary: ['stage_fact'], supporting: ['seller_record'], details: ['stage', 'revision', 'lostReason'] },
  legacy_opportunity_created: { source: confirmed, primary: ['seller_record'] },
} satisfies Record<string, EventRule>;

type EventType = keyof typeof EVENT_RULES;
export interface OutcomeEvidenceRef {
  kind: EvidenceKind;
  id: string;
  version?: number;
}

interface OutcomeDetails {
  intents?: (typeof INTENTS)[number][];
  replyClass?: 'human' | 'out_of_office';
  bounceClass?: (typeof BOUNCE_CLASSES)[number];
  lostReason?: (typeof LOST_REASONS)[number];
  stage?: (typeof STAGES)[number];
  revision?: number;
}

interface AttributionRef {
  sourceId?: string;
  touchId?: string;
  unknownReason?: (typeof UNKNOWN_REASONS)[number];
}

interface OutcomeContext {
  engagementId: string;
  deliveryId: string;
  qualificationEventId: string;
  leadId: string;
  icpId: string;
  buyerCompanyId: string;
  productLineId: string;
  icpVersion: number | null;
  contactId?: string;
  contactPointId?: string;
  companyChannelRef?: string;
  touchId?: string;
  stepId?: string;
  threadId?: string;
  opportunityId?: string;
  campaignId?: string;
  channel?: (typeof CHANNELS)[number];
  attribution?: {
    discovery?: AttributionRef;
    contactPoint?: AttributionRef;
    conversion?: AttributionRef;
  };
}

export interface OutreachOutcomeV2Dto {
  schemaVersion: 2;
  workspaceId: string;
  eventId: string;
  eventType: EventType;
  sourceCategory: SourceCategory;
  actorKind: (typeof ACTOR_KINDS)[number];
  workspaceClassVersion: number;
  producerCode: (typeof PRODUCER_CODES)[number];
  occurredAt: string;
  recordedAt: string;
  context: OutcomeContext;
  evidenceRefs: OutcomeEvidenceRef[];
  details: OutcomeDetails;
  changeKind: (typeof CHANGE_KINDS)[number];
  correctsEventId?: string;
  correctionReason?: (typeof CORRECTION_REASONS)[number];
  causalEventId?: string;
}

function closedObject<T extends Record<string, object>>(
  properties: T,
  required: Array<keyof T> = [],
) {
  return { type: 'object' as const, additionalProperties: false, required: required.map(String), properties };
}

const uuid = {
  type: 'string', format: 'uuid',
  pattern: '^[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}$',
} as const;
const positiveInt = { type: 'integer', minimum: 1, maximum: 2_147_483_647 } as const;
const timestamp = {
  type: 'string',
  format: 'date-time',
  pattern: '^\\d{4}-\\d{2}-\\d{2}[Tt]\\d{2}:\\d{2}:[0-5]\\d(\\.\\d{1,6})?([Zz]|[+-]\\d{2}:\\d{2})$',
  description: 'RFC3339，带时区，精度最多六位小数。摘要统一使用 UTC。',
} as const;

function enumeration(values: readonly string[]) {
  return { type: 'string' as const, enum: [...values] };
}

export const OUTREACH_OUTCOME_V2_REQUEST_SCHEMA = closedObject({
  schemaVersion: { type: 'integer', enum: [2] },
  workspaceId: uuid,
  eventId: uuid,
  eventType: enumeration(Object.keys(EVENT_RULES)),
  sourceCategory: {
    ...enumeration(SOURCE_CATEGORIES),
    description: '机器观察、卖家确认与测试来源分别保留。粘贴原信和卖家复核使用 seller_confirmed，复核的前件仍保留原来源。',
  },
  actorKind: enumeration(ACTOR_KINDS),
  workspaceClassVersion: positiveInt,
  producerCode: enumeration(PRODUCER_CODES),
  occurredAt: timestamp,
  recordedAt: timestamp,
  context: closedObject({
    engagementId: uuid,
    deliveryId: uuid,
    qualificationEventId: uuid,
    leadId: uuid,
    icpId: uuid,
    buyerCompanyId: uuid,
    productLineId: uuid,
    icpVersion: { ...positiveInt, nullable: true },
    contactId: uuid,
    contactPointId: uuid,
    companyChannelRef: uuid,
    touchId: uuid,
    stepId: uuid,
    threadId: uuid,
    opportunityId: uuid,
    campaignId: uuid,
    channel: enumeration(CHANNELS),
    attribution: closedObject({
      discovery: closedObject({ sourceId: uuid, unknownReason: enumeration(UNKNOWN_REASONS) }),
      contactPoint: closedObject({ sourceId: uuid, unknownReason: enumeration(UNKNOWN_REASONS) }),
      conversion: closedObject({ touchId: uuid, unknownReason: enumeration(UNKNOWN_REASONS) }),
    }),
  }, ['engagementId', 'deliveryId', 'qualificationEventId', 'leadId', 'icpId', 'buyerCompanyId', 'productLineId', 'icpVersion']),
  evidenceRefs: {
    type: 'array', minItems: 1, maxItems: 8,
    items: closedObject({ kind: enumeration(EVIDENCE_KINDS), id: uuid, version: positiveInt }, ['kind', 'id']),
  },
  details: closedObject({
    intents: { type: 'array', minItems: 1, maxItems: INTENTS.length, uniqueItems: true, items: enumeration(INTENTS) },
    replyClass: enumeration(['human', 'out_of_office']),
    bounceClass: enumeration(BOUNCE_CLASSES),
    lostReason: enumeration(LOST_REASONS),
    stage: enumeration(STAGES),
    revision: positiveInt,
  }),
  changeKind: enumeration(CHANGE_KINDS),
  correctsEventId: {
    ...uuid,
    description: '同业务事实的前件。版本化证据可在同一业务对象上换成更高版本，invalid_evidence 可更换错误引用。',
  },
  correctionReason: enumeration(CORRECTION_REASONS),
  causalEventId: uuid,
}, [
  'schemaVersion', 'workspaceId', 'eventId', 'eventType', 'sourceCategory', 'actorKind',
  'workspaceClassVersion', 'producerCode', 'occurredAt', 'recordedAt', 'context',
  'evidenceRefs', 'details', 'changeKind',
]);

export const OUTREACH_OUTCOME_V2_RESPONSE_SCHEMA = closedObject({
  schemaVersion: { type: 'integer', enum: [2] },
  workspaceId: uuid,
  eventId: uuid,
  receiptId: uuid,
  receivedAt: { type: 'string', format: 'date-time' },
  status: enumeration(['accepted', 'duplicate']),
  sourceDigest: { type: 'string', pattern: '^[0-9a-f]{64}$' },
  learningState: enumeration(['held', 'excluded_test']),
}, ['schemaVersion', 'workspaceId', 'eventId', 'receiptId', 'receivedAt', 'status', 'sourceDigest', 'learningState']);

const validate = addFormats(new Ajv({ ownProperties: true, strict: true }))
  .compile<OutreachOutcomeV2Dto>(OUTREACH_OUTCOME_V2_REQUEST_SCHEMA);

function invalid(message: string): never {
  throw new BadRequestException({ error: { code: 'VALIDATION_ERROR', message } });
}

export function primaryEvidence(input: Pick<OutreachOutcomeV2Dto, 'eventType' | 'evidenceRefs'>) {
  const rule: EventRule = EVENT_RULES[input.eventType];
  return input.evidenceRefs.filter(({ kind }) => rule.primary.includes(kind));
}

function validateFact(input: OutreachOutcomeV2Dto): void {
  const rule: EventRule = EVENT_RULES[input.eventType];
  const evidenceKeys = new Set(input.evidenceRefs.map(({ kind, id }) => kind + ':' + id));
  const allowedSource = input.sourceCategory === 'test_or_demo' || rule.source === 'both' ||
    input.sourceCategory === rule.source ||
    (input.changeKind !== 'original' && input.sourceCategory === confirmed);
  if (!allowedSource ||
      evidenceKeys.size !== input.evidenceRefs.length ||
      !primaryEvidence(input).length ||
      input.evidenceRefs.some(({ kind }) => !rule.primary.includes(kind) && !rule.supporting?.includes(kind)) ||
      Object.keys(input.details).some((key) => !rule.details?.includes(key as keyof OutcomeDetails))) {
    invalid('来源、证据或详情与事件类型不匹配');
  }

  if (input.eventType === 'inquiry_drafted' && input.sourceCategory === observed &&
      (!input.evidenceRefs.some(({ kind }) => kind === 'reply_insight') ||
        input.evidenceRefs.some(({ kind }) => kind === 'seller_record'))) {
    invalid('系统观察的询盘草稿须有来信识别证据');
  }

  if (input.changeKind === 'original'
    ? input.correctsEventId !== undefined || input.correctionReason !== undefined
    : !input.correctsEventId || !input.correctionReason) {
    invalid('纠正或撤销必须有前件和原因，原始事实不带纠正字段');
  }
  if (input.correctsEventId === input.eventId || input.causalEventId === input.eventId) {
    invalid('事件不可引用自身');
  }
  if (input.eventType === 'positive_reply' && (!input.causalEventId ||
      primaryEvidence(input).length !== 1 ||
      !input.evidenceRefs.some(({ kind }) => kind === 'reply_insight'))) {
    invalid('积极回复必须引用一封原始真人来信和意图识别证据');
  }
  if (input.eventType === 'human_reply' && primaryEvidence(input).length !== 1) {
    invalid('真人回复只对应一封入站消息');
  }
  if (input.details.replyClass === 'out_of_office' && (input.changeKind !== 'replace' ||
      !input.evidenceRefs.some(({ kind }) => kind === 'reply_insight'))) {
    invalid('更正为外出自动回复需要复核证据');
  }
  if (input.eventType === 'lost' && input.changeKind !== 'retract' && !input.details.lostReason) {
    invalid('丢单必须给出预设原因');
  }
  if (input.details.bounceClass && input.eventType !== 'bounce_' + input.details.bounceClass) {
    invalid('退信分类与事件类型不匹配');
  }

  if (input.context.companyChannelRef && (input.context.contactPointId || input.context.contactId)) {
    invalid('联系人与公司入口引用互斥');
  }
  for (const attribution of Object.values(input.context.attribution ?? {})) {
    if (Object.keys(attribution).length !== 1) invalid('归因必须选择已知引用或未知原因');
  }
}

export function parseOutreachOutcomeV2(value: unknown): OutreachOutcomeV2Dto {
  if (!validate(value)) invalid('外联结果不符合 v2 合同');

  // UUID and time values are the only strings with alternative wire encodings.
  const normalize = (item: unknown): unknown => {
    if (Array.isArray(item)) return item.map(normalize);
    if (item && typeof item === 'object') {
      return Object.fromEntries(Object.entries(item).map(([key, field]) => [key, normalize(field)]));
    }
    return typeof item === 'string' ? item.toLowerCase() : item;
  };
  const normalized = normalize(value) as OutreachOutcomeV2Dto;
  const now = Date.now();
  normalized.occurredAt = canonicalTimestamp(normalized.occurredAt, now);
  normalized.recordedAt = canonicalTimestamp(normalized.recordedAt, now);
  normalized.evidenceRefs.sort((a, b) =>
    Buffer.compare(Buffer.from(a.kind + ':' + a.id), Buffer.from(b.kind + ':' + b.id)));
  normalized.details.intents?.sort();
  validateFact(normalized);
  return normalized;
}

function canonicalTimestamp(value: string, now: number): string {
  const milliseconds = Date.parse(value);
  if (!Number.isFinite(milliseconds) || milliseconds > now + 300_000 || value.startsWith('0000')) {
    invalid('事实时间必须有效且不得超前五分钟');
  }
  const utc = new Date(milliseconds).toISOString();
  if (utc.startsWith('0000') || utc.length !== 24) invalid('事实时间超出可用范围');
  const fraction = /\.(\d+)/.exec(value)?.[1] ?? '';
  return utc.slice(0, 23) + fraction.padEnd(6, '0').slice(3) + 'Z';
}
