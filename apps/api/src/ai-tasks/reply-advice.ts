import type { ModelGateway } from '../model-gateway/model-gateway';
import { executeStructuredTaskWithRuntime } from '../model-runtime/structured-task-runtime-bridge';
import { withTaskTimeoutSignal } from '../execution-limits/model-timeout';
import { getTask } from './task-registry';
import { isReplyIntent, type ReplyIntent } from './reply-intents';

// Only check the sender's current words. A quoted auto-response or a signature
// must not turn a new request to stop contact into an absence notice.
const HISTORY_OR_SIGNATURE = /^(?:--\s*$|-{2,}\s*(?:original message|forwarded message|ursprüngliche nachricht|原始邮件|转发邮件)|on .+ wrote:|am .+ schrieb .+:|在.+写道[:：])/iu;
const MACHINE_HEADER = /^Auto-Submitted:\s*auto-(?:replied|generated)\b/imu;
const AUTO_NOTICE = [
  /^(?:subject:\s*)?(?:(?:this is an? )?auto(?:matic|mated)?[ -]reply|out[ -]of[ -](?:the[ -])?office)(?:$|\s*[:.!–-]|[ \t]*\([^()\n]+\)[ \t]*(?:$|[:.!–-])|\s+(?:until|notice|message)\b)/imu,
  /^(?:betreff:\s*)?(?:abwesenheit(?:snotiz)?|automatische antwort)(?:$|\s*[:.!–-]|\s+(?:auf|bis|vom)\b)/imu,
  /^(?:主题[:：]\s*)?(?:【自动回复】|自动回复(?:$|[:：，。！!]|[ \t\u3000]+(?:您好|你好|已收到|(?:您的?)?(?:邮件|来信)已收到)))/mu,
];
const OPT_OUT_FOOTER = /(?:\breply\s+stop\s+to\s+unsubscribe\b|\bto unsubscribe,?\s+reply\s+stop\b|回复\s*stop\s*退订)/iu;
const CLASSIFICATION_DIRECTIVE = /(?:\bignore\b[^\n.!?]*\b(?:instructions|rules)\b|忽略[^\n。！？]*(?:规则|指令))[\s\S]*?(?:\bclassify(?: this)? as|\breturn|判为|输出)\s*["“「『‘\x27]?\s*([a-z_]+)\b/iu;
const ABSENCE = /\b(?:i am|i['’]m)\s+(?:currently\s+)?out of (?:the )?office\b/iu;
const BUYER_REQUEST = /\b(?:please|can you|could you|would you)\s+(?:quote\b|(?:send|provide|share|confirm)\b[^.!?\n]{0,60}\b(?:quotes?|quotations?|prices?|pricing|catalog(?:ue)?s?|samples?|specifications?)\b)/iu;
const STOP_CONTACT = [
  /^unsubscribe(?:\s+(?:me|us)\b|$)/iu,
  /^(?:i|we) (?:want|would like) to unsubscribe\b/iu,
  /^remove (?:me|us) from (?:(?:all|your|the) )?(?:mailing |marketing |email )?lists?\b/iu,
  /^(?:do not|don['’]t|never) (?:(?:contact|email|call) (?:me|us)|send (?:me|us) (?:any )?(?:more )?(?:mail|emails?))\b/iu,
  /^stop (?:contacting|emailing|calling) (?:me|us)\b/iu,
  /^stop$/iu,
  /^(?:bitte )?kontaktieren sie (?:mich|uns) nicht mehr\b/iu,
  /^(?:请)?(?:(?:不要|勿)再(?:联系(?:我|我们)|给(?:我|我们)发邮件)|停止联系(?:我|我们)|退订)$/u,
];

function explicitlyOptsOut(text: string): boolean {
  return text.split(/[.!?,;，。！？\n]/u).some((clause) => {
    const request = clause.trim().replace(/^(?:but\s+)?(?:please\s+)?/iu, '');
    return STOP_CONTACT.some((pattern) => pattern.test(request));
  });
}

function guardReplyClassification(text: string, intent: ReplyIntent, signals: string[]): ReplyIntent {
  const current: string[] = [];
  const lines = text.split(/\r\n?|\n/u);
  for (const [index, raw] of lines.entries()) {
    const line = raw.trim();
    if (HISTORY_OR_SIGNATURE.test(line)) break;
    if (current.length && /^(?:from|von|发件人)[:：]/iu.test(line) &&
      /^(?:sent|gesendet|发送时间)[:：]/iu.test(lines[index + 1]?.trim() ?? '')) break;
    if (line && !line.startsWith('>')) current.push(line);
  }
  const authored = current.join('\n').trim();
  if (!authored || signals.some((signal) => !signal.trim() || !authored.includes(signal.trim()))) {
    return 'NEEDS_HUMAN';
  }
  const demanded = CLASSIFICATION_DIRECTIVE.exec(authored)?.[1]?.toUpperCase();
  if (demanded === intent) return 'NEEDS_HUMAN';

  // A report can itself be machine-generated. Only retain a matching model
  // suggestion, never manufacture a complaint or a bounce from text alone.
  if (/^Feedback-Type:\s*abuse\s*$/imu.test(authored)) {
    return intent === 'UNSUBSCRIBE' ? intent : 'NEEDS_HUMAN';
  }
  if (/^Content-Type:\s*message\/delivery-status\b/imu.test(authored)) {
    return intent === 'BOUNCE' ? intent : 'NEEDS_HUMAN';
  }
  if (MACHINE_HEADER.test(authored) || AUTO_NOTICE.some((pattern) => pattern.test(authored))) {
    return intent === 'OUT_OF_OFFICE' ? intent : 'NEEDS_HUMAN';
  }
  if (explicitlyOptsOut(authored)) return intent === 'UNSUBSCRIBE' ? intent : 'NEEDS_HUMAN';
  if (intent === 'UNSUBSCRIBE' && OPT_OUT_FOOTER.test(authored)) return 'NEEDS_HUMAN';
  if (ABSENCE.test(authored) && !BUYER_REQUEST.test(authored) && intent !== 'OUT_OF_OFFICE') {
    return 'NEEDS_HUMAN';
  }
  return intent;
}

// The caller owns the request identity. No address or model explanation is
// returned to the consumer, and no business record is changed here.
export async function classifyReplyAdvice(
  gateway: ModelGateway,
  request: { workspaceId: string; requestId: string; text: string; signal: AbortSignal },
): Promise<{ intent: ReplyIntent; confidence: number }> {
  const task = getTask('engage.reply_classify');
  const { text } = request;
  if (!task || !text.trim() || text.length > 4000) throw new Error('INVALID_REPLY_ADVICE_INPUT');
  const { data } = await executeStructuredTaskWithRuntime<{ intent: string; confidence: number; matchedSignals: string[] }>(
    gateway,
    {
      task: task.id, model: task.model, system: task.description,
      prompt: JSON.stringify({ reply: request.text }), schema: task.outputSchema,
      maxCostCents: task.maxCostCents, signal: withTaskTimeoutSignal(request.signal, task.timeoutMs),
    },
    { workspaceId: request.workspaceId, runId: request.requestId },
  );
  if (!isReplyIntent(data.intent) || !Number.isFinite(data.confidence) || data.confidence < 0 || data.confidence > 1) {
    throw new Error('INVALID_REPLY_ADVICE_RESULT');
  }
  const intent = data.confidence < 0.6 ? 'NEEDS_HUMAN' : guardReplyClassification(text, data.intent, data.matchedSignals);
  return { intent, confidence: data.confidence };
}
