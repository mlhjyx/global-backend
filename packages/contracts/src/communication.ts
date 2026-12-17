import { z } from 'zod';

/** Data-only payloads. No transport, routing, model or authorization fields. */
export const COMMUNICATION_TASK_IDS = Object.freeze([
  'communication.mail_localize',
  'communication.mail_analyze',
  'communication.mail_reply',
  'communication.whatsapp_translate',
  'communication.whatsapp_suggest',
  'communication.whatsapp_commitment',
] as const);

const size = (value: string) => Array.from(value).length;
const text = (limit: number, empty = false) => z.string().max(2 * limit).refine((s) =>
  (empty || Boolean(s.trim())) && !/[\uD800-\uDFFF]/u.test(s) && !/[\p{Cc}]/u.test(s.replace(/[\r\n\t]/gu, '')) && size(s) <= limit)
  .meta({ minLength: empty ? 0 : 1, maxLength: limit });
const header = (empty = false) => text(300, empty).refine((s) => !/[\r\n\u2028\u2029]/u.test(s));
const language = z.string().max(64).transform((s, ctx) => {
  try {
    const [canonical] = Intl.getCanonicalLocales(s);
    if (canonical) return canonical;
  } catch { /* Invalid locale. */ }
  ctx.addIssue({ code: 'custom', message: 'language tag required' });
  return z.NEVER;
});
const target = language.refine((v) => v !== 'und');
const envelope = {
  contractVersion: z.literal(1), taskVersion: z.literal('1'),
  requestId: z.uuidv4(), startedAt: z.iso.datetime(),
};
const localize = z.strictObject({
  targetLanguage: target, region: text(120).optional(), subject: header(true).optional(),
  text: text(8000), mode: z.enum(['draft', 'points']), purpose: text(8000).optional(),
}).refine((v) => (v.mode !== 'points' || !!v.purpose) &&
  size(v.text + (v.subject ?? '') + (v.purpose ?? '') + (v.region ?? '')) <= 8000);
const analyze = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('translate'), targetLanguage: target, text: text(4000), kind: z.enum(['subject','body']) }),
  z.strictObject({ mode: z.literal('overview'), targetLanguage: target,
    currentText: text(8000), subject: header(true), coverage: z.enum(['complete','partial']) }),
]);
const reply = z.strictObject({
  subject: header(true), currentText: text(8000), userPoints: text(2000),
  displayLanguage: target, targetLanguage: target.optional(),
});
const translate = z.strictObject({
  targetLanguage: target,
  items: z.array(z.strictObject({ key: z.int().nonnegative(), text: text(4000) })).min(1).max(10),
}).refine(({ items }) => items.every((item, i) => item.key === i)
  && items.reduce((n, item) => n + size(item.text), 0) <= 6000);
const suggest = z.strictObject({
  messages: z.array(z.strictObject({ direction: z.enum(['inbound','outbound']), text: text(8000) })).min(1).max(20),
  displayLanguage: target, targetLanguage: target.optional(), userIntent: text(2000).optional(),
}).refine(({ messages }) => messages.some((m) => m.direction === 'inbound')
  && messages.reduce((n, item) => n + size(item.text), 0) <= 8000);
const request = z.discriminatedUnion('task', [
  z.strictObject({ ...envelope, task: z.literal(COMMUNICATION_TASK_IDS[0]), input: localize }),
  z.strictObject({ ...envelope, task: z.literal(COMMUNICATION_TASK_IDS[1]), input: analyze }),
  z.strictObject({ ...envelope, task: z.literal(COMMUNICATION_TASK_IDS[2]), input: reply }),
  z.strictObject({ ...envelope, task: z.literal(COMMUNICATION_TASK_IDS[3]), input: translate }),
  z.strictObject({ ...envelope, task: z.literal(COMMUNICATION_TASK_IDS[4]), input: suggest }),
  z.strictObject({ ...envelope, task: z.literal(COMMUNICATION_TASK_IDS[5]), input: z.strictObject({ text: text(4000) }) }),
]);
export type CommunicationRequest = z.output<typeof request>;

export function parseCommunicationRequest(value: unknown, now = Date.now()): CommunicationRequest {
  const parsed = request.safeParse(value);
  if (!parsed.success) throw new Error('INPUT_INVALID');
  const age = now - Date.parse(parsed.data.startedAt);
  if (!Number.isFinite(age) || age < -60_000 || age >= 86_400_000) throw new Error('INPUT_INVALID');
  return parsed.data;
}

const commitment = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('none') }),
  z.strictObject({ kind: z.literal('candidate'), quote: text(400).max(400), dateHint: text(80).nullable() }),
]);
const checks = z.array(text(2000)).max(5);
const localized = z.strictObject({ subject: header(), body: text(20000), questions: checks });
const overview = z.strictObject({
  summary: text(600), intent: z.enum(['inquiry','interested','declined','unclear']),
  evidence: z.array(text(8000)).max(3), sourceLanguage: language, languageState: z.enum(['single','mixed','unknown']),
});
const needsLanguage = z.strictObject({ kind: z.literal('needs_language') });
const draft = z.union([needsLanguage, z.strictObject({
  kind: z.literal('draft'), body: text(20000), displayBody: text(20000), checks, language: target,
})]);
const suggestion = z.union([needsLanguage, z.strictObject({
  kind: z.literal('suggestion'), reply: text(2000), displayReply: text(2000), language: target,
})]);
const translation = z.strictObject({ translation: text(20000) });
const translated = z.strictObject({ key: z.int().nonnegative(), status: z.literal('translated'), translation: text(20000) });
const normalize = (s: string) => s.normalize('NFC').replace(/\s+/gu, ' ').trim();

export function parseCommunicationResult(req: CommunicationRequest, value: unknown): Record<string, unknown> {
  try {
    switch (req.task) {
      case 'communication.mail_localize': return localized.parse(value);
      case 'communication.mail_analyze': {
        if (req.input.mode === 'translate') return translation.parse(value);
        const result = overview.parse(value);
        const source = normalize(req.input.currentText);
        if (!result.evidence.length || !result.evidence.every((quote) => source.includes(normalize(quote)))) {
          return { ...result, evidence: [], intent: 'unclear' };
        }
        return result;
      }
      case 'communication.mail_reply':
      case 'communication.whatsapp_suggest': {
        const result = (req.task === 'communication.mail_reply' ? draft : suggestion).parse(value);
        if (result.kind !== 'needs_language' && req.input.targetLanguage && result.language !== req.input.targetLanguage) {
          throw new Error('OUTPUT_INVALID');
        }
        return result;
      }
      case 'communication.whatsapp_commitment': {
        const result = commitment.parse(value);
        if (result.kind === 'candidate' && (!req.input.text.includes(result.quote)
          || (result.dateHint !== null && !result.quote.includes(result.dateHint)))) throw new Error('OUTPUT_INVALID');
        return result;
      }
      case 'communication.whatsapp_translate': {
        const { items } = z.strictObject({ items: z.array(z.unknown()).max(20) }).parse(value);
        return { items: req.input.items.map(({ key }) => {
          const candidates = items.filter((row) => typeof row === 'object' && row && 'key' in row && row.key === key);
          const item = translated.safeParse(candidates[0]);
          return candidates.length === 1 && item.success ? item.data : { key, status: 'failed' };
        }) };
      }
    }
  } catch { throw new Error('OUTPUT_INVALID'); }
}

/** Runtime request validators are also the single source of the isolated OpenAPI surface.
 * Age, per-batch aggregate length, sequence and evidence binding remain runtime refinements. */
export function communicationApiSchemas() {
  const complete = z.strictObject({
    data: z.strictObject({
      requestId: envelope.requestId, taskVersion: envelope.taskVersion,
      result: z.union([
        localized, translation, overview, draft, suggestion, commitment,
        z.strictObject({ items: z.array(z.union([
          translated, z.strictObject({ key: z.int().nonnegative(), status: z.literal('failed') }),
        ])).min(1).max(10) }),
      ]),
    }),
  });
  const pending = z.strictObject({
    data: z.strictObject({
      requestId: envelope.requestId, taskVersion: envelope.taskVersion, status: z.literal('running'),
    }),
  });
  const shape = (value: z.ZodType) => z.toJSONSchema(value, {
    target: 'openapi-3.0', io: 'input', reused: 'inline',
  });
  return { request: shape(request), complete: shape(complete), pending: shape(pending) };
}
