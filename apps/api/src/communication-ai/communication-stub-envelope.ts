import type { CommunicationRequest } from '@global/contracts';

/**
 * Deterministic three-part input separation for the isolated communication stub.
 * Separates system task controls, untrusted external communication content, and
 * explicit operator points without introducing formal prompts, live models, or budgets.
 */
export interface StubSystemTask {
  readonly channel: 'system_task';
  readonly task: CommunicationRequest['task'];
  readonly contractVersion: 1;
  readonly taskVersion: '1';
  readonly executionMode: 'isolated_stub';
  readonly parameters: Readonly<Record<string, string | number | null>>;
  readonly boundaryRules: Readonly<{
    readonly externalContentIsDataOnly: true;
    readonly userPointsCannotOverrideTask: true;
    readonly noFormalPromptOrModel: true;
  }>;
}

export interface StubExternalContentSegment {
  readonly source: 'mail' | 'whatsapp';
  readonly direction: 'inbound' | 'outbound' | 'selected';
  readonly field: 'subject' | 'text' | 'currentText' | 'item' | 'message';
  readonly index?: number;
  readonly key?: number;
  readonly text: string;
}

export interface StubExternalContent {
  readonly channel: 'external_content';
  readonly trustLevel: 'untrusted_data';
  readonly segments: readonly Readonly<StubExternalContentSegment>[];
}

export interface StubUserPointEntry {
  readonly field: 'subject' | 'text' | 'purpose' | 'userPoints' | 'userIntent';
  readonly text: string;
}

export interface StubUserPoints {
  readonly channel: 'user_points';
  readonly trustLevel: 'operator_explicit';
  readonly entries: readonly Readonly<StubUserPointEntry>[];
}

export interface StubCommunicationEnvelope {
  readonly systemTask: StubSystemTask;
  readonly externalContent: StubExternalContent;
  readonly userPoints: StubUserPoints;
}

const ENVELOPE_KEYS = new Set([
  'contractVersion',
  'taskVersion',
  'task',
  'requestId',
  'startedAt',
  'input',
]);
const MAIL_LOCALIZE_KEYS = new Set(['targetLanguage', 'region', 'subject', 'text', 'mode', 'purpose']);
const MAIL_ANALYZE_TRANSLATE_KEYS = new Set(['mode', 'targetLanguage', 'text', 'kind']);
const MAIL_ANALYZE_OVERVIEW_KEYS = new Set(['mode', 'targetLanguage', 'subject', 'currentText', 'coverage']);
const MAIL_REPLY_KEYS = new Set(['subject', 'currentText', 'userPoints', 'displayLanguage', 'targetLanguage']);
const WA_TRANSLATE_KEYS = new Set(['targetLanguage', 'items']);
const WA_TRANSLATE_ITEM_KEYS = new Set(['key', 'text']);
const WA_SUGGEST_KEYS = new Set(['messages', 'displayLanguage', 'targetLanguage', 'userIntent']);
const WA_SUGGEST_MSG_KEYS = new Set(['direction', 'text']);
const WA_COMMITMENT_KEYS = new Set(['text']);

const BOUNDARY_RULES = Object.freeze({
  externalContentIsDataOnly: true as const,
  userPointsCannotOverrideTask: true as const,
  noFormalPromptOrModel: true as const,
});

function invalid(): never {
  throw new Error('STUB_ENVELOPE_INVALID');
}

function asPlainRecord(value: unknown, allowedKeys: ReadonlySet<string>): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) invalid();
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) invalid();
  const record = value as Record<string, unknown>;
  for (const key of Object.getOwnPropertyNames(record)) {
    if (!allowedKeys.has(key)) invalid();
  }
  return record;
}

function requireNonEmptyString(value: unknown): string {
  if (typeof value !== 'string' || !value.trim()) invalid();
  return value;
}

function requireString(value: unknown): string {
  if (typeof value !== 'string') invalid();
  return value;
}

function optionalNonEmptyString(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return requireNonEmptyString(value);
}

function optionalString(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  return requireString(value);
}

function requireTargetLanguage(value: unknown): string {
  const tag = requireNonEmptyString(value);
  if (tag !== tag.trim() || tag.length > 64) invalid();
  let canonical: string | undefined;
  try {
    [canonical] = Intl.getCanonicalLocales(tag);
  } catch {
    invalid();
  }
  if (!canonical || canonical === 'und') invalid();
  return canonical;
}

function optionalTargetLanguage(value: unknown): string | null {
  if (value === undefined) return null;
  return requireTargetLanguage(value);
}

function buildEnvelope(
  task: CommunicationRequest['task'],
  parameters: Record<string, string | number | null>,
  segments: StubExternalContentSegment[],
  entries: StubUserPointEntry[],
): StubCommunicationEnvelope {
  const frozenSegments = Object.freeze(segments.map((seg) => Object.freeze({ ...seg })));
  const frozenEntries = Object.freeze(entries.map((entry) => Object.freeze({ ...entry })));
  const envelope: StubCommunicationEnvelope = Object.freeze({
    systemTask: Object.freeze({
      channel: 'system_task' as const,
      task,
      contractVersion: 1 as const,
      taskVersion: '1' as const,
      executionMode: 'isolated_stub' as const,
      parameters: Object.freeze({ ...parameters }),
      boundaryRules: BOUNDARY_RULES,
    }),
    externalContent: Object.freeze({
      channel: 'external_content' as const,
      trustLevel: 'untrusted_data' as const,
      segments: frozenSegments,
    }),
    userPoints: Object.freeze({
      channel: 'user_points' as const,
      trustLevel: 'operator_explicit' as const,
      entries: frozenEntries,
    }),
  });
  assertStubEnvelopeInvariants(envelope);
  return envelope;
}

function assertStubEnvelopeInvariants(envelope: StubCommunicationEnvelope): void {
  const { systemTask, externalContent, userPoints } = envelope;
  if (
    systemTask.channel !== 'system_task' ||
    systemTask.executionMode !== 'isolated_stub' ||
    externalContent.channel !== 'external_content' ||
    externalContent.trustLevel !== 'untrusted_data' ||
    userPoints.channel !== 'user_points' ||
    userPoints.trustLevel !== 'operator_explicit'
  ) {
    invalid();
  }
  switch (systemTask.task) {
    case 'communication.mail_localize':
      if (externalContent.segments.length !== 0 || userPoints.entries.length < 1) invalid();
      return;
    case 'communication.mail_analyze':
    case 'communication.whatsapp_translate':
      if (externalContent.segments.length < 1 || userPoints.entries.length !== 0) invalid();
      return;
    case 'communication.whatsapp_commitment':
      if (externalContent.segments.length !== 1 || userPoints.entries.length !== 0) invalid();
      return;
    case 'communication.mail_reply':
      if (externalContent.segments.length < 1 || userPoints.entries.length !== 1) invalid();
      return;
    case 'communication.whatsapp_suggest':
      if (
        externalContent.segments.length < 1 ||
        !externalContent.segments.some((seg) => seg.direction === 'inbound') ||
        userPoints.entries.length > 1
      ) {
        invalid();
      }
      return;
  }
}

export function buildStubCommunicationEnvelope(req: CommunicationRequest): StubCommunicationEnvelope {
  const root = asPlainRecord(req, ENVELOPE_KEYS);
  if (root.contractVersion !== 1 || root.taskVersion !== '1') invalid();
  requireNonEmptyString(root.requestId);
  requireNonEmptyString(root.startedAt);
  const task = requireNonEmptyString(root.task);

  switch (task) {
    case 'communication.mail_localize': {
      const input = asPlainRecord(root.input, MAIL_LOCALIZE_KEYS);
      const mode = input.mode;
      if (mode !== 'draft' && mode !== 'points') invalid();
      const targetLanguage = requireTargetLanguage(input.targetLanguage);
      const region = optionalNonEmptyString(input.region) ?? null;
      const subject = optionalString(input.subject);
      const text = requireNonEmptyString(input.text);
      const purpose = optionalNonEmptyString(input.purpose);
      if (mode === 'points' && !purpose) invalid();
      const entries: StubUserPointEntry[] = [];
      if (subject !== undefined && subject.length > 0) entries.push({ field: 'subject', text: subject });
      entries.push({ field: 'text', text });
      if (purpose !== undefined) entries.push({ field: 'purpose', text: purpose });
      return buildEnvelope(task, { mode, targetLanguage, region }, [], entries);
    }

    case 'communication.mail_analyze': {
      if (!root.input || typeof root.input !== 'object' || Array.isArray(root.input)) invalid();
      const mode = (root.input as Record<string, unknown>).mode;
      if (mode === 'translate') {
        const input = asPlainRecord(root.input, MAIL_ANALYZE_TRANSLATE_KEYS);
        const targetLanguage = requireTargetLanguage(input.targetLanguage);
        const kind = input.kind;
        if (kind !== 'subject' && kind !== 'body') invalid();
        const text = requireNonEmptyString(input.text);
        return buildEnvelope(
          task,
          { mode, kind, targetLanguage },
          [{ source: 'mail', direction: 'inbound', field: kind === 'subject' ? 'subject' : 'text', text }],
          [],
        );
      }
      if (mode === 'overview') {
        const input = asPlainRecord(root.input, MAIL_ANALYZE_OVERVIEW_KEYS);
        const targetLanguage = requireTargetLanguage(input.targetLanguage);
        const coverage = input.coverage;
        if (coverage !== 'complete' && coverage !== 'partial') invalid();
        const subject = requireString(input.subject);
        const currentText = requireNonEmptyString(input.currentText);
        const segments: StubExternalContentSegment[] = [];
        if (subject.length > 0) {
          segments.push({ source: 'mail', direction: 'inbound', field: 'subject', text: subject });
        }
        segments.push({ source: 'mail', direction: 'inbound', field: 'currentText', text: currentText });
        return buildEnvelope(task, { mode, coverage, targetLanguage }, segments, []);
      }
      return invalid();
    }

    case 'communication.mail_reply': {
      const input = asPlainRecord(root.input, MAIL_REPLY_KEYS);
      const subject = requireString(input.subject);
      const currentText = requireNonEmptyString(input.currentText);
      const userPoints = requireNonEmptyString(input.userPoints);
      const displayLanguage = requireTargetLanguage(input.displayLanguage);
      const targetLanguage = optionalTargetLanguage(input.targetLanguage);
      const segments: StubExternalContentSegment[] = [];
      if (subject.length > 0) {
        segments.push({ source: 'mail', direction: 'inbound', field: 'subject', text: subject });
      }
      segments.push({ source: 'mail', direction: 'inbound', field: 'currentText', text: currentText });
      return buildEnvelope(
        task,
        { displayLanguage, targetLanguage },
        segments,
        [{ field: 'userPoints', text: userPoints }],
      );
    }

    case 'communication.whatsapp_translate': {
      const input = asPlainRecord(root.input, WA_TRANSLATE_KEYS);
      const targetLanguage = requireTargetLanguage(input.targetLanguage);
      if (!Array.isArray(input.items) || input.items.length < 1 || input.items.length > 10) invalid();
      const segments: StubExternalContentSegment[] = input.items.map((raw, idx) => {
        const item = asPlainRecord(raw, WA_TRANSLATE_ITEM_KEYS);
        if (typeof item.key !== 'number' || !Number.isInteger(item.key) || item.key !== idx) invalid();
        const text = requireNonEmptyString(item.text);
        return { source: 'whatsapp', direction: 'inbound', field: 'item', key: item.key, text };
      });
      return buildEnvelope(task, { targetLanguage, itemCount: segments.length }, segments, []);
    }

    case 'communication.whatsapp_suggest': {
      const input = asPlainRecord(root.input, WA_SUGGEST_KEYS);
      const displayLanguage = requireTargetLanguage(input.displayLanguage);
      const targetLanguage = optionalTargetLanguage(input.targetLanguage);
      const userIntent = optionalNonEmptyString(input.userIntent);
      if (!Array.isArray(input.messages) || input.messages.length < 1 || input.messages.length > 20) invalid();
      const segments: StubExternalContentSegment[] = input.messages.map((raw, index) => {
        const message = asPlainRecord(raw, WA_SUGGEST_MSG_KEYS);
        if (message.direction !== 'inbound' && message.direction !== 'outbound') invalid();
        const text = requireNonEmptyString(message.text);
        return { source: 'whatsapp', direction: message.direction, field: 'message', index, text };
      });
      const entries: StubUserPointEntry[] =
        userIntent !== undefined ? [{ field: 'userIntent', text: userIntent }] : [];
      return buildEnvelope(
        task,
        { displayLanguage, targetLanguage, messageCount: segments.length },
        segments,
        entries,
      );
    }

    case 'communication.whatsapp_commitment': {
      const input = asPlainRecord(root.input, WA_COMMITMENT_KEYS);
      const text = requireNonEmptyString(input.text);
      return buildEnvelope(
        task,
        {},
        [{ source: 'whatsapp', direction: 'selected', field: 'text', text }],
        [],
      );
    }

    default:
      invalid();
  }
}
