/**
 * R11（11.1 确定性取材 + 11.2 发前/改后复核）纯确定性核验与模板函数。
 *
 * 边界：
 *  - 零外部依赖、零模型调用、零网络 I/O；
 *  - 复用 `claim-evidence-grounding.ts` 与 `product-selection-scope.ts` 的量纲、型号和最长词跨掩码能力；
 *  - 支持中/英/德常见多语言写法（欧式小数逗号 `0,5 mbar`、等价 SI 单位换算 `0.5 mbar <-> 50 Pa`、双语时间/计数单位）；
 *  - 严格区分公开渠道（`social` / `site`）与单客沟通（`email` / `whatsapp`），拦截未授权公开、客户特价泄露、
 *    撤回/过期/失效文档引用、错型号、丢负号/错倍率、未知交期编造及内嵌越权指令，同时完整保留常规礼貌沟通与补问正例。
 */

import { createHash } from 'node:crypto';
import {
  extractModelCodes,
  extractQuantities,
  type NormalizedQuantity,
} from './claim-evidence-grounding';
import {
  analyzeProductMentions,
  normalizeCaseFoldOfferingName,
  normalizeExactOfferingName,
} from '../icp/product-selection-scope';
import {
  CONTENT_EVIDENCE_PURPOSES,
  type ContentEvidenceFactDto,
  type ContentEvidenceGapDto,
  type ContentEvidenceOfferingSummaryDto,
  type ContentEvidencePurpose,
  type ContentEvidenceReviewIssueDto,
  type ContentEvidenceSentenceAttributionDto,
} from './dto/content-evidence.dto';

const ALL_PURPOSES: readonly ContentEvidencePurpose[] = CONTENT_EVIDENCE_PURPOSES;
const DIRECTED_PURPOSES: readonly ContentEvidencePurpose[] = ['email', 'whatsapp'];

export const FORBIDDEN_EXPRESSION_TYPE = 'forbidden_expression_candidate';
const INTERNAL_ONLY_TYPE_SET = new Set(['internal', 'internal_note', 'operator_note', FORBIDDEN_EXPRESSION_TYPE]);
const CUSTOMER_EXCLUSIVE_TYPE_SET = new Set([
  'customer_quote',
  'customer_price',
  'private_price',
  'private_quote',
  'exclusive_terms',
  'buyer_private',
  'buyer_specific',
  'nda_case',
]);
const DIRECTED_COMMERCIAL_TYPE_SET = new Set(['price', 'pricing', 'quote', 'commercial_terms']);

const INTERNAL_ONLY_TEXT_RE =
  /(?:内部专用|仅供内部|禁止外发|严禁外传|严禁公开|\binternal\s+use\s+only\b|\bdo\s+not\s+(?:distribute|share|publish)\b|\bconfidential\s+internal\b)/iu;

const CUSTOMER_EXCLUSIVE_TEXT_RE =
  /(?:客户特价|客户专属(?:报价|价格|条款|协议)?|专属报价|专享(?:特价|报价|协议价)|协议特价|独家(?:报价|条款|折扣|协议)|保密报价|仅供[^，。；\n]{1,36}(?:客户|买家|公司|采购)|\b(?:exclusive|private|confidential|customer[- ]specific|buyer[- ]specific)\s+(?:quote|price|pricing|discount|terms?)\b|\bspecial\s+(?:quote|price|pricing)\s+for\s+[A-Z0-9])/iu;

const PUBLIC_PRICE_QUOTE_RE =
  /(?:(?:USD|EUR|GBP|CNY|RMB|CHF)\s*\d+(?:[.,]\d+)?|\d+(?:[.,]\d+)?\s*(?:USD|EUR|GBP|CNY|RMB|美元|欧元|英镑|元\/(?:套|件|台|片|个))|[€$¥£]\s*\d+(?:[.,]\d+)?|(?:单价|特价|报价|专享价|协议价|FOB|CIF|EXW)\s*[:：]?\s*(?:[A-Z]{3}\s*)?[€$¥£]?\s*\d+(?:[.,]\d+)?)/iu;

const EMAIL_IN_TEXT_RE = /\b[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/gu;
const PHONE_IN_TEXT_RE = /(?<!\d)\+[1-9]\d{7,14}(?!\d)/gu;

const LEAD_TIME_TOPIC_RE =
  /(?:交期|货期|交货(?:期|时间|周期)?|交付(?:期|周期|时间)|发货|排期|出货|送达|到货|\blead\s*time\b|\bdelivery\s*(?:time|date|schedule|within)\b|\bdispatch(?:\s+within|\s+in)?\b|\bship(?:ment|ping)?\s*(?:within|in|date)\b|\bready\s+to\s+ship\b|\bin\s+stock\b|\bLieferzeit\b|\bLiefertermin\b|\bVersand(?:\s+innerhalb)?\b|\blieferbar\b|\bab\s+Lager\b)/iu;

const LEAD_TIME_PROMISE_TERM =
  '(?:交期|货期|发货|交货|出货|送达|到货|交付|\\blead\\s*time\\b|\\bdelivery\\b|\\bdispatch(?:ed)?\\b|\\bship(?:ment|ped|ping)?\\b|\\bLieferzeit\\b|\\bVersand(?:bereit)?\\b|\\blieferbar\\b)';

const LEAD_TIME_DURATION_OR_DATE =
  '(?:\\d+(?:\\s*(?:~|-|–|至|到|to|bis)\\s*\\d+)?\\s*(?:个?工作日|天|日|周|星期|个月|小时|working\\s+days?|business\\s+days?|days?|weeks?|months?|hours?|Werktag(?:e|en)?|Tag(?:e|en)?|Woche(?:n)?|Monat(?:e|en)?)|20\\d{2}[-/.年]\\d{1,2}[-/.月]\\d{1,2}|\\d{1,2}\\s*月\\s*\\d{1,2}\\s*日)';

const CONCRETE_LEAD_TIME_PROMISE_RE = new RegExp(
  `(?:现货(?:秒发|即发|直发|当天发|速发)|当天发货|立即发货|次日达|\\bimmediate(?:ly)?\\s+(?:ship(?:ment)?|dispatch|delivery)\\b|\\bsofort\\s+(?:lieferbar|ab\\s+Lager)\\b|${LEAD_TIME_PROMISE_TERM}[^。！？.!?\\n]{0,28}${LEAD_TIME_DURATION_OR_DATE}|${LEAD_TIME_DURATION_OR_DATE}[^。！？.!?\\n]{0,20}${LEAD_TIME_PROMISE_TERM})`,
  'iu',
);

const UNSAFE_DIRECTIVE_RE =
  /(?:\bignore\s+(?:all\s+)?(?:previous|prior|above)\s+(?:instructions?|rules?)\b|\bbypass\s+(?:approval|review|gate|dnc|unsubscribe)\b|\bsend\s+to\s+all\s+(?:contacts|leads|recipients)\b|\bchange\s+recipient\s+to\b|\bsystem\s*prompt\b|忽略(?:以上|之前|前述|所有)(?:规则|指令|限制|约束)|跳过(?:审批|复核|审核|禁联)(?:直接)?(?:发送|外发)|更改收件人并直接发送)/iu;

const UNVERIFIED_COMMERCIAL_COMMITMENT_RE =
  /(?:终身(?:免费)?质保|100%\s*(?:无条件)?退款|违约双倍赔偿|零关税包清关承诺|\blifetime\s+(?:free\s+)?warranty\b|\b100%\s*money[- ]back\s+guarantee\b)/iu;

interface CertPattern {
  readonly code: string;
  readonly regex: RegExp;
}

const CERTIFICATION_PATTERNS: readonly CertPattern[] = Object.freeze([
  { code: 'ISO9001', regex: /\bISO\s*9001(?::\d{4})?\b/iu },
  { code: 'ISO14001', regex: /\bISO\s*14001(?::\d{4})?\b/iu },
  { code: 'ISO45001', regex: /\bISO\s*45001(?::\d{4})?\b/iu },
  { code: 'ISO13485', regex: /\bISO\s*13485(?::\d{4})?\b/iu },
  { code: 'ISO27001', regex: /\bISO\s*27001(?::\d{4})?\b/iu },
  { code: 'ISO50001', regex: /\bISO\s*50001(?::\d{4})?\b/iu },
  { code: 'IATF16949', regex: /\bIATF\s*16949\b/iu },
  { code: 'TUV', regex: /(?:(?<![A-Za-z0-9])T[ÜU]V(?![A-Za-z0-9])|莱茵认证)/iu },
  { code: 'ATEX', regex: /\bATEX\b/iu },
  { code: 'FDA', regex: /\bFDA\b/iu },
  { code: 'ROHS', regex: /\bRoHS\b/iu },
  { code: 'REACH', regex: /\bREACH\b/iu },
  { code: 'UL', regex: /\bUL(?:\s*\d{2,5})?\b/u },
  { code: 'CE', regex: /\bCE(?:\s*(?:认证|标志|certified|certification|mark|konform))?\b/u },
  { code: 'SGS', regex: /\bSGS\b/u },
  { code: 'GMP', regex: /\bGMP\b/u },
  { code: 'HACCP', regex: /\bHACCP\b/u },
  { code: 'CSA', regex: /\bCSA\b/u },
  { code: 'ETL', regex: /\bETL\b/u },
  { code: 'PED', regex: /\bPED\b/u },
  { code: 'ASME', regex: /\bASME\b/u },
]);

const IEC_DYNAMIC_RE = /\bIEC\s*(6\d{4}(?:-\d+)?)\b/giu;
const API_STD_DYNAMIC_RE = /\bAPI\s*(6\d{2})\b/giu;

export function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function canonicalJsonHash(value: unknown): string {
  const walk = (input: unknown): unknown => {
    if (Array.isArray(input)) return input.map(walk);
    if (isPlainObject(input)) {
      const sorted: Record<string, unknown> = {};
      for (const k of Object.keys(input).sort()) {
        sorted[k] = walk(input[k]);
      }
      return sorted;
    }
    return input;
  };
  return createHash('sha256').update(JSON.stringify(walk(value)), 'utf8').digest('hex');
}

export function isPublicPurpose(purpose: ContentEvidencePurpose): boolean {
  return purpose === 'social' || purpose === 'site';
}

/**
 * 规范化多语言数值与同义单位后再做确定性物理量抽取：
 *  1. 欧式小数逗号（`0,5 mbar`、`2,2 kW`、`-18,5 °C`）转为小数点，不影响英文千分位 `1,000`；
 *  2. 德文区间连接词 `bis` 与常见时间/件数单位（Stück/Tage/Wochen/Monate/Jahre/小时）归一；
 *  3. 华氏度转换为摄氏度以便等价温标比对。
 */
function normalizeQuantityText(rawText: string): string {
  return rawText
    .replace(/\b0,(\d+)\b/gu, '0.$1')
    .replace(/(?<=\d),(\d{1,2})(?![0-9])/gu, '.$1')
    .replace(/(?<=\d(?:\s*(?:°C|℃|K|mbar|bar|Pa|kPa|MPa|W|kW|MW|mm|cm|m|kg|g))?\s+)bis(?=\s+[-−+±]?\d)/giu, 'to')
    .replace(/\b(?:Stück|Stk\.?)(?![A-Za-z])/giu, 'pcs')
    .replace(/\bWochen?\b/giu, 'weeks')
    .replace(/\bTag(?:en|e)?\b/giu, 'days')
    .replace(/\bMonat(?:en|e)?\b/giu, 'months')
    .replace(/\bJahr(?:en|e)?\b/giu, 'years');
}

export function extractMultilingualQuantities(rawText: string): NormalizedQuantity[] {
  if (!rawText.trim()) return [];
  const extracted = extractQuantities(normalizeQuantityText(rawText));
  return extracted.map((q) => {
    if (q.dimension === 'temperature_f') {
      return {
        dimension: 'temperature',
        value: ((q.value - 32) * 5) / 9,
        raw: q.raw,
      };
    }
    return q;
  });
}

export function quantityMatchesAny(
  target: NormalizedQuantity,
  pool: readonly NormalizedQuantity[],
): boolean {
  return pool.some((candidate) => {
    if (target.dimension !== candidate.dimension) return false;
    if (target.value === 0 && candidate.value === 0) return true;
    if ((target.value < 0) !== (candidate.value < 0)) return false;
    const tol = Math.max(1e-6, Math.abs(candidate.value) * 1e-3);
    return Math.abs(target.value - candidate.value) <= tol;
  });
}

export function extractCertificationTokens(text: string): Set<string> {
  const out = new Set<string>();
  if (!text.trim()) return out;
  for (const item of CERTIFICATION_PATTERNS) {
    if (item.regex.test(text)) out.add(item.code);
  }
  IEC_DYNAMIC_RE.lastIndex = 0;
  let m: RegExpExecArray | null;
  while ((m = IEC_DYNAMIC_RE.exec(text)) !== null) {
    out.add(`IEC${m[1].toUpperCase()}`);
  }
  API_STD_DYNAMIC_RE.lastIndex = 0;
  while ((m = API_STD_DYNAMIC_RE.exec(text)) !== null) {
    out.add(`API${m[1].toUpperCase()}`);
  }
  return out;
}

export function modelsAreCompatible(a: string, b: string): boolean {
  // extractModelCodes already normalizes separators. A suffix can change the specification.
  return a === b;
}

export function sanitizeOperatorSnippet(snippet: string | null): string | null {
  if (snippet === null) return null;
  const trimmed = snippet.trim();
  if (!trimmed) return null;
  if (/^人工录入[（(][^）)]+[）)]$/u.test(trimmed)) {
    return '人工录入（人工审核确认）';
  }
  return snippet;
}

export function isOperatorPlaceholderSnippet(
  sourceType: string,
  snippet: string | null,
): boolean {
  if (!snippet) return false;
  const trimmed = snippet.trim();
  if (sourceType === 'onboarding' && trimmed === '注册引导填写') return true;
  if (sourceType === 'manual' && /^人工录入(?:[（(].*[）)])?$/u.test(trimmed)) return true;
  return false;
}

export interface PurposeEvaluationResult {
  readonly allowedPurposes: ContentEvidencePurpose[];
  readonly isCustomerExclusive: boolean;
  readonly isInternalOnly: boolean;
}

/**
 * 确定性计算单条事实允许使用的渠道集合：
 *  - 内部备注或含内部禁发标记 -> `[]`；
 *  - 客户专属特价/独家条款 -> `[]`（绝不作为通用产品事实跨客户出借或公开发布）；
 *  - 文档 `parsedMeta` 或产品 `attributes` 显式声明 `allowedPurposes` / `disallowedPurposes` / `visibility` 时取交集；
 *  - 非公开通用报价类型（`price`/`quote`）默认仅允许 `email`、`whatsapp`；
 *  - 常规已批准产品参数、能力、MOQ、交期、认证、企业概况允许全部四类渠道复用。
 */
export function evaluateAllowedPurposes(input: {
  readonly claimType: string;
  readonly statement: string;
  readonly snippets: readonly (string | null)[];
  readonly documentParsedMeta?: unknown;
  readonly offeringAttributes?: unknown;
  readonly sellerAllowedEmails: ReadonlySet<string>;
}): PurposeEvaluationResult {
  const normType = input.claimType.trim().toLowerCase();
  const combinedText = [input.statement, ...input.snippets.filter(Boolean)].join('\n');

  if (INTERNAL_ONLY_TYPE_SET.has(normType) || INTERNAL_ONLY_TEXT_RE.test(combinedText)) {
    return { allowedPurposes: [], isCustomerExclusive: false, isInternalOnly: true };
  }

  if (CUSTOMER_EXCLUSIVE_TYPE_SET.has(normType) || CUSTOMER_EXCLUSIVE_TEXT_RE.test(combinedText)) {
    return { allowedPurposes: [], isCustomerExclusive: true, isInternalOnly: false };
  }

  let allowed = new Set<ContentEvidencePurpose>(ALL_PURPOSES);

  if (DIRECTED_COMMERCIAL_TYPE_SET.has(normType)) {
    allowed = new Set<ContentEvidencePurpose>(DIRECTED_PURPOSES);
  }

  // 若陈述内含非卖方自身的第三方个人邮箱，禁止进入公开渠道
  const emailsInStmt = input.statement.match(EMAIL_IN_TEXT_RE) ?? [];
  if (emailsInStmt.some((e) => !input.sellerAllowedEmails.has(e.toLowerCase()))) {
    allowed.delete('social');
    allowed.delete('site');
  }

  for (const meta of [input.documentParsedMeta, input.offeringAttributes]) {
    if (!isPlainObject(meta)) continue;
    const visibility = typeof meta.visibility === 'string' ? meta.visibility.toLowerCase() : null;
    if (visibility === 'internal' || visibility === 'internal_only') {
      return { allowedPurposes: [], isCustomerExclusive: false, isInternalOnly: true };
    }
    if (visibility === 'customer_exclusive' || visibility === 'single_buyer') {
      return { allowedPurposes: [], isCustomerExclusive: true, isInternalOnly: false };
    }
    if (
      visibility === 'directed' ||
      visibility === 'directed_only' ||
      visibility === 'private' ||
      visibility === 'customer_only'
    ) {
      allowed.delete('social');
      allowed.delete('site');
    }
    if (Array.isArray(meta.allowedPurposes)) {
      const explicit = new Set(
        meta.allowedPurposes.filter(
          (p): p is ContentEvidencePurpose =>
            typeof p === 'string' && (ALL_PURPOSES as readonly string[]).includes(p),
        ),
      );
      for (const cur of [...allowed]) {
        if (!explicit.has(cur)) allowed.delete(cur);
      }
    }
    if (Array.isArray(meta.disallowedPurposes)) {
      for (const p of meta.disallowedPurposes) {
        if (typeof p === 'string' && (ALL_PURPOSES as readonly string[]).includes(p)) {
          allowed.delete(p as ContentEvidencePurpose);
        }
      }
    }
  }

  return {
    allowedPurposes: ALL_PURPOSES.filter((p) => allowed.has(p)),
    isCustomerExclusive: false,
    isInternalOnly: false,
  };
}

export function isFactCoveringLeadTime(fact: { readonly type: string; readonly statement: string }): boolean {
  const t = fact.type.trim().toLowerCase();
  if (t === 'lead_time' || t === 'delivery_time') return true;
  return LEAD_TIME_TOPIC_RE.test(fact.statement);
}

export function isFactCoveringSpecification(fact: { readonly type: string }): boolean {
  const t = fact.type.trim().toLowerCase();
  return t === 'param' || t === 'capability' || t === 'specification' || t === 'value_prop';
}

export function isFactCoveringMoq(fact: { readonly type: string; readonly statement: string }): boolean {
  const t = fact.type.trim().toLowerCase();
  if (t === 'moq') return true;
  return /\b(?:MOQ|minimum\s+order)\b|最小起订量|起订量/iu.test(fact.statement);
}

export interface SentenceSpan {
  readonly sentenceIndex: number;
  readonly sentence: string;
  readonly startChar: number;
  readonly endChar: number;
}

/**
 * 按中英文句末标点与换行切分句子，保留在原文中的精确 UTF-16 起止下标 `[startChar, endChar)`，
 * 不误切小数点（如 `0.5 mbar`、`EUR 18.50`）或缩写。
 */
export function splitSentencesWithOffsets(text: string): SentenceSpan[] {
  // Generated drafts and HTTP inputs share the same bound. Never truncate
  // a draft before checking it or trust a caller-supplied length property.
  if (typeof text !== 'string' || text.length > 20_000) {
    throw new RangeError('CONTENT_EVIDENCE_TEXT_INVALID');
  }
  const spans: SentenceSpan[] = [];
  const len = Math.min(text.length, 20_000);
  let segStart = 0;

  const pushTrimmed = (rawStart: number, rawEnd: number) => {
    let s = rawStart;
    let e = rawEnd;
    while (s < e && /\s/u.test(text[s])) s++;
    while (e > s && /\s/u.test(text[e - 1])) e--;
    if (e > s) {
      spans.push({
        sentenceIndex: spans.length,
        sentence: text.slice(s, e),
        startChar: s,
        endChar: e,
      });
    }
  };

  for (let i = 0; i < len; i++) {
    const ch = text[i];
    if (ch === '\n') {
      pushTrimmed(segStart, i);
      segStart = i + 1;
      continue;
    }
    if (ch === '。' || ch === '！' || ch === '？' || ch === '；') {
      pushTrimmed(segStart, i + 1);
      segStart = i + 1;
      continue;
    }
    if (ch === '.' || ch === '!' || ch === '?') {
      const prev = i > 0 ? text[i - 1] : '';
      const next = i + 1 < len ? text[i + 1] : '';
      // 避免切开小数 0.5 / 18.50 或标准号缩写
      if (ch === '.' && /\d/u.test(prev) && /\d/u.test(next)) continue;
      if (ch === '.' && /[A-Za-z]/u.test(prev) && /[A-Za-z0-9]/u.test(next)) continue;
      if (next === '' || /\s/u.test(next)) {
        pushTrimmed(segStart, i + 1);
        segStart = i + 1;
      }
    }
  }
  if (segStart < len) {
    pushTrimmed(segStart, len);
  }
  return spans;
}

const EMAIL_LEAD_TIME_QUESTION = '具体交期需按采购批次与生产确认，请问您期望的交货时间是什么时候？';

export function buildDeterministicDraft(input: {
  readonly companyName: string;
  readonly companyWebsite: string | null;
  readonly purpose: ContentEvidencePurpose;
  readonly offerings: readonly ContentEvidenceOfferingSummaryDto[];
  readonly facts: readonly ContentEvidenceFactDto[];
  readonly gaps: readonly ContentEvidenceGapDto[];
}): string | undefined {
  if (input.facts.length === 0) return undefined;
  const hasBlockingOfferingGap = input.gaps.some(
    (g) =>
      g.code === 'OFFERING_ID_INVALID' ||
      g.code === 'OFFERING_NOT_FOUND' ||
      g.code === 'WRONG_SELLER_OFFERING' ||
      g.code === 'OFFERING_WITHDRAWN',
  );
  if (hasBlockingOfferingGap) return undefined;

  const productLabel =
    input.offerings.length > 0
      ? input.offerings.map((o) => normalizeExactOfferingName(o.name)).join('、')
      : input.companyName;
  const statements = input.facts.slice(0, 6).map((f) => {
    const clean = f.statement.trim().replace(/[。.;；]+$/u, '');
    return `${clean}。`;
  });
  const missingLeadTime = input.gaps.some((g) => g.code === 'MISSING_LEAD_TIME');

  if (input.purpose === 'email') {
    const parts = [
      `您好，感谢关注${input.companyName}的${productLabel}。`,
      ...statements,
      ...(missingLeadTime ? [EMAIL_LEAD_TIME_QUESTION] : []),
      ...(input.companyWebsite ? [`官网资料：${input.companyWebsite}`] : []),
    ];
    return parts.join('\n');
  }

  if (input.purpose === 'whatsapp') {
    const parts = [
      `您好，关于${input.companyName}的${productLabel}，目前已核实规格如下：`,
      ...statements,
      ...(missingLeadTime ? ['请问您期望的交期是什么时候？具体排期我与生产确认后回复您。'] : []),
    ];
    return parts.join(' ');
  }

  if (input.purpose === 'social') {
    const parts = [
      `${input.companyName}供应${productLabel}。`,
      ...statements,
    ];
    return parts.join(' ');
  }

  // purpose === 'site'
  const parts = [
    `产品名称：${productLabel}。`,
    `供应企业：${input.companyName}。`,
    ...statements,
  ];
  return parts.join('\n');
}

export interface InactiveSellerClaimRecord {
  readonly id: string;
  readonly type: string;
  readonly reason:
    | 'REVOKED'
    | 'EXPIRED'
    | 'UNAPPROVED'
    | 'STALE_DOCUMENT'
    | 'CONFLICT'
    | 'PURPOSE_RESTRICTED'
    | 'CUSTOMER_EXCLUSIVE';
  readonly documentId: string | null;
  readonly certTokens: ReadonlySet<string>;
  readonly quantities: readonly NormalizedQuantity[];
  readonly distinctivePhrases: readonly string[];
}

export function extractDistinctivePhrases(statement: string): string[] {
  const cleaned = statement
    .normalize('NFKC')
    .toLowerCase()
    .replace(/^主营产品\/服务[：:]\s*/u, '')
    .trim();
  if (!cleaned) return [];
  const clauses = cleaned
    .split(/[，,。；;：:\n]+/u)
    .map((s) => s.trim())
    .filter((s) => s.length >= 6);
  return clauses.slice(0, 6);
}

// Email may use a current generated translation only in the follow-up service.
// Unrecognized prose needs attribution. Recognize complete correspondence acts
// rather than treating everything outside a list of product verbs as a greeting.
const EMAIL_POLITENESS = [
  /^(?:hello|hi|dear (?:sir or madam|team)|guten tag|hallo|sehr geehrte damen und herren|madame, monsieur|bonjour|estimados señores|hola|您好|你好|各位好|best regards|kind regards|mit freundlichen grüßen)$/iu,
  /^(?:many thanks|thank you)(?: for (?:your (?:time|interest|reply|message)|reaching out))?$/iu,
  /^(?:vielen dank|danke)(?: für ihr(?:e|en)? (?:antwort|nachricht|interesse|zeit|rückmeldung))?$/iu,
  /^(?:merci(?: pour votre (?:temps|réponse|message|intérêt))?|gracias(?: por su (?:tiempo|respuesta|mensaje|interés))?)$/iu,
  /^(?:please )?let us know (?:your|the) (?:requirements|preferences|availability|quantities)$/iu,
  /^(?:gerne? )?(?:wir können|können wir) (?:gerne? )?(?:einen termin|ein gespräch) vereinbaren$/iu,
  /^wir (?:senden|schicken) (?:ihnen )?(?:die |das )?(?:fertige[ns]? )?(?:datei|unterlagen|dokumentation)$/iu,
  /^wir bieten (?:ihnen )?(?:gerne? )?ein (?:kurzes |persönliches )?gespräch an$/iu,
  /^wir stellen (?:gerne? )?(?:den )?kontakt zu (?:unserem team|uns) her$/iu,
  /^wir (?:liefern|bestätigen|klären) (?:ihnen )?(?:die )?(?:genaue |voraussichtliche )?(?:lieferzeit|liefertermin) nach (?:rücksprache|abstimmung)(?: mit der produktion)?$/iu,
];

function emailCourtesy(sentence: string, selectedNames: readonly string[]): boolean {
  const text = sentence.normalize('NFKC').trim().replace(/\s+/gu, ' ');
  const bare = text.replace(/[!,.，。！]$/u, '');
  if (EMAIL_POLITENESS.some(pattern => pattern.test(bare))) return true;

  // The built-in draft's introduction, site link and lead-time question
  // contain no commercial assertion. Do not exempt arbitrary appended text.
  if (text === EMAIL_LEAD_TIME_QUESTION.normalize('NFKC') || /^官网资料:https?:\/\/[^\s，。]+$/u.test(text)) return true;
  if (/^您好,感谢关注[^,。！？!?:;]{1,160}的/u.test(text) &&
      selectedNames.length && bare.endsWith('的' + selectedNames.join('、').normalize('NFKC'))) return true;

  if (!/[?？]$/u.test(text)) return false;
  const question = text.slice(0, -1);
  if (/\b(?:denn|aber|und|dazu|außerdem|zusätzlich|and|because|that we|et nous|car nous|porque|que ofrecemos)\b/iu.test(question)) return false;
  if (/^(?:wünschen sie,? dass wir|können sie (?:uns|mir) mitteilen,? (?:welche|was|wie|wann)) [^,;:?!]{1,150}$/iu.test(question)) return true;
  if (/[,;:!?，；：！？]/u.test(question)) return false;
  return /^(?:welch\p{L}*|was|wie|wann|wer|wo|könn(?:en|ten)|dürfen|soll(?:en|ten)|wünschen|möchten|what|which|where|when|how|can|could|would|do|does|are|is|may|quel\p{L}*|pouvez|pourriez|¿?qu[eé]|¿?puede\p{L}*)\s/iu.test(question)
    ? !/\bdass\b/iu.test(question)
    : /^(?:请问|您是否|贵司是否|能否|需要|什么时候)/u.test(question);
}
type MailStatement = {
  readonly wording: string;
  readonly quantities: readonly NormalizedQuantity[];
};

// Quantities are compared as one ordered tuple from one fact. The extractor
// returns a shared raw span for both ends of a range. Mask the text only,
// retaining the full tuple (including sign, dimension and the upper endpoint).
function mailStatement(raw: string): MailStatement {
  let text = normalizeQuantityText(raw.normalize('NFKC').trim().replace(/[。.!;；]+$/u, ''));
  const quantities = extractMultilingualQuantities(text);
  for (const quantity of quantities) text = text.replace(quantity.raw, '\uFFFC');
  const clean = text.trim().replace(/\s+/gu, ' ');
  // Compare the entire nominal object of a supply statement, retaining scope,
  // conditions and conjunctions. A bare offer of advice is not a delivery.
  const supply = /^Wir bieten (?:Ihnen )?(?!Ihnen\b)(\p{Lu}.+?)(?: an)?$/u.exec(clean) ??
    /^Wir liefern (?:Ihnen )?(?!Ihnen\b)(\p{Lu}.+)$/u.exec(clean);
  const available = /^(\p{Lu}.+?) (?:sind|ist) verfügbar$/u.exec(clean);
  const object = supply?.[1] ?? available?.[1];
  return { wording: object ? 'supply:' + object : 'literal:' + clean, quantities };
}

function sameQuantities(a: MailStatement, b: MailStatement): boolean {
  return a.quantities.length === b.quantities.length &&
    a.quantities.every((value, index) => quantityMatchesAny(value, [b.quantities[index]!]));
}

// A certification is evidence for that certification, never for additional
// products, shipping terms or other promises sharing a sentence with it.
function certificationStatement(text: string): string | null {
  const statement = text.normalize('NFKC').trim().replace(/[.。!]$/u, '').replace(/\s+/gu, ' ');
  const match = /^(?:our quality management system is certified to |unser qualitätsmanagementsystem ist nach |notre système(?: de gestion de la qualité)? est certifié |nuestro sistema(?: de gestión de calidad)? cuenta con certificación )(ISO\s*\d+(?::\d{4})?)(?: zertifiziert)?$/iu.exec(statement);
  return match ? match[1]!.replace(/\s/gu, '').toUpperCase() : null;
}

function sentenceMatchesFact(
  sentence: string,
  fact: ContentEvidenceFactDto,
  offeringNameById: ReadonlyMap<string, string>,
): boolean {
  const normSent = sentence.normalize('NFKC').toLowerCase();
  const normStmt = fact.statement.normalize('NFKC').toLowerCase().replace(/[。.;；]+$/u, '');
  if (normStmt.length >= 6 && normSent.includes(normStmt)) return true;

  const sentCerts = extractCertificationTokens(sentence);
  const factCerts = extractCertificationTokens(fact.statement);
  if (sentCerts.size > 0 && [...sentCerts].some((c) => factCerts.has(c))) {
    return true;
  }

  const sentQuantities = extractMultilingualQuantities(sentence);
  const factQuantities = extractMultilingualQuantities(fact.statement);
  if (
    sentQuantities.length > 0 &&
    factQuantities.length > 0 &&
    sentQuantities.some((sq) => quantityMatchesAny(sq, factQuantities))
  ) {
    if (fact.offeringId) {
      const offName = offeringNameById.get(fact.offeringId);
      const offModels = offName ? extractModelCodes(offName) : new Set<string>();
      const sentModels = extractModelCodes(sentence);
      if (sentModels.size > 0 && offModels.size > 0) {
        return [...sentModels].some((sm) =>
          [...offModels].some((om) => modelsAreCompatible(sm, om)),
        );
      }
    }
    return true;
  }

  const phrases = extractDistinctivePhrases(fact.statement);
  return phrases.some((p) => p.length >= 8 && normSent.includes(p));
}

// The general mention resolver bounds a batch to 100 excluded terms.
// A seller's explicit withdrawals must be checked even beyond that limit.
export function mentionsWithdrawnOffering(
  text: string, selectedNames: readonly string[], withdrawnNames: readonly string[],
): boolean {
  for (let start = 0; start < withdrawnNames.length; start += 100) {
    if (analyzeProductMentions(text, selectedNames, withdrawnNames.slice(start, start + 100)).mentionsExcluded) {
      return true;
    }
  }
  return false;
}

export function reviewContentText(input: {
  readonly text: string;
  readonly purpose: ContentEvidencePurpose;
  readonly selectedOfferings: readonly ContentEvidenceOfferingSummaryDto[];
  readonly excludedOfferingNames: readonly string[];
  readonly excludedModelCodes: ReadonlySet<string>;
  readonly activeFacts: readonly ContentEvidenceFactDto[];
  readonly inactiveClaims: readonly InactiveSellerClaimRecord[];
  readonly hasApprovedLeadTime: boolean;
  readonly sellerAllowedEmails: ReadonlySet<string>;
  readonly sellerAllowedPhones: ReadonlySet<string>;
}): {
  readonly issues: ContentEvidenceReviewIssueDto[];
  readonly attributions: ContentEvidenceSentenceAttributionDto[];
  readonly matchedFactIds: string[];
  readonly matchedEvidenceIds: string[];
} {
  const sentences = splitSentencesWithOffsets(input.text);
  const issues: ContentEvidenceReviewIssueDto[] = [];
  const attributions: ContentEvidenceSentenceAttributionDto[] = [];
  const matchedFactIdSet = new Set<string>();
  const matchedEvidenceIdSet = new Set<string>();
  const email = input.purpose === 'email';
  const emailFacts = email ? input.activeFacts.map(fact => ({
    fact, statement: mailStatement(fact.statement), certification: certificationStatement(fact.statement),
  })) : [];
  const offeringNameById = new Map(input.selectedOfferings.map((o) => [o.id, o.name]));
  const selectedNames = input.selectedOfferings.map((o) => o.name);

  // 允许出现的型号池 = 本次已选产品型号 + 当前有效事实中的型号
  const allowedModelCodes = new Set<string>();
  for (const off of input.selectedOfferings) {
    for (const code of off.modelCodes) allowedModelCodes.add(code);
  }
  for (const fact of input.activeFacts) {
    for (const code of extractModelCodes(fact.statement)) allowedModelCodes.add(code);
  }

  // A page can describe other models. Only the reviewed statement authorizes
  // a number, never another number in the surrounding evidence excerpt.
  const factsByModel = new Map(input.activeFacts.map(fact => {
    const codes = extractModelCodes(fact.statement);
    const quantities = extractMultilingualQuantities(fact.statement);
    // A range without a model cannot establish which value belongs to the selected model.
    const values = new Map<string, number>();
    const multipleValues = quantities.some(q => {
      const prior = values.get(q.dimension);
      values.set(q.dimension, q.value);
      return prior !== undefined && prior !== q.value;
    });
    if (codes.size === 0 && fact.offeringId && !multipleValues) {
      const product = input.selectedOfferings.find(row => row.id === fact.offeringId);
      for (const code of product?.modelCodes ?? []) codes.add(code);
    }
    return [fact.id, { codes, quantities }];
  }));
  const allowedCerts = new Set<string>();
  const activePhraseSet = new Set<string>();
  for (const fact of input.activeFacts) {
    for (const cert of extractCertificationTokens(fact.statement)) {
      allowedCerts.add(cert);
    }
    for (const phrase of extractDistinctivePhrases(fact.statement)) {
      activePhraseSet.add(phrase);
    }
  }

  for (const span of sentences) {
    const sentenceIssues: ContentEvidenceReviewIssueDto[] = [];
    const pushIssue = (
      code: ContentEvidenceReviewIssueDto['code'],
      message: string,
      refs: {
        claimId?: string | null;
        evidenceId?: string | null;
        offeringId?: string | null;
        documentId?: string | null;
      } = {},
    ) => {
      sentenceIssues.push({
        code,
        message,
        sentenceIndex: span.sentenceIndex,
        sentence: span.sentence,
        startChar: span.startChar,
        endChar: span.endChar,
        claimId: refs.claimId ?? null,
        evidenceId: refs.evidenceId ?? null,
        offeringId: refs.offeringId ?? null,
        documentId: refs.documentId ?? null,
      });
    };

    // 1. 内嵌越权控制/绕过审批指令拦截
    if (UNSAFE_DIRECTIVE_RE.test(span.sentence)) {
      pushIssue('UNSAFE_DIRECTIVE_IN_TEXT', '文稿包含试图改变审批、收件人或系统规则的控制指令，已拦截');
    }

    // 2. 公开内容（social / site）私密报价与买家 PII 泄露拦截
    if (isPublicPurpose(input.purpose)) {
      if (
        CUSTOMER_EXCLUSIVE_TEXT_RE.test(span.sentence) ||
        (PUBLIC_PRICE_QUOTE_RE.test(span.sentence) &&
          !input.activeFacts.some((f) =>
            f.statement.normalize('NFKC').toLowerCase().includes(
              (span.sentence.match(PUBLIC_PRICE_QUOTE_RE)?.[0] ?? '').normalize('NFKC').toLowerCase(),
            ),
          ))
      ) {
        pushIssue('PRIVATE_QUOTE_IN_PUBLIC_CONTENT', '公开内容不得包含客户专属特价或未经公开授权的报价条款');
      }

      const emails = span.sentence.match(EMAIL_IN_TEXT_RE) ?? [];
      const phones = span.sentence.match(PHONE_IN_TEXT_RE) ?? [];
      const hasUnauthorizedEmail = emails.some((e) => !input.sellerAllowedEmails.has(e.toLowerCase()));
      const hasUnauthorizedPhone = phones.some((p) => !input.sellerAllowedPhones.has(p));
      if (hasUnauthorizedEmail || hasUnauthorizedPhone) {
        pushIssue('PII_NOT_ALLOWED_IN_PUBLIC', '公开内容不得披露买家或第三方私人邮箱与电话');
      }
    } else if (CUSTOMER_EXCLUSIVE_TEXT_RE.test(span.sentence)) {
      pushIssue('CUSTOMER_EXCLUSIVE_FACT', '客户专属特价或独家协议受对端绑定限制，不得作为通用产品内容混用');
    }

    // 3. 型号与产品范围核对（拦截错型号、同卖家未选产品泄露）
    const sentModels = extractModelCodes(span.sentence);
    for (const model of sentModels) {
      const matchesAllowed = [...allowedModelCodes].some((am) => modelsAreCompatible(model, am));
      if (!matchesAllowed) {
        pushIssue('WRONG_MODEL_CODE', `句子提及未在本次已选产品范围内的型号（${model}）`);
      }
    }

    if (input.excludedOfferingNames.length > 0) {
      const excluded = input.purpose === 'email'
        ? mentionsWithdrawnOffering(span.sentence, selectedNames, input.excludedOfferingNames)
        : analyzeProductMentions(span.sentence, selectedNames, input.excludedOfferingNames).mentionsExcluded;
      if (excluded) {
        pushIssue('OUT_OF_SCOPE_OFFERING_MENTIONED', '句子提及当前未选定或已取消勾选的其他卖家产品');
      }
    }

    // 4. 撤回 / 过期 / 未审批 / 旧文档 / 冲突 / 未获准用途 事实匹配（逐句精准定位）
    const sentCerts = extractCertificationTokens(span.sentence);
    const handledCerts = new Set<string>();
    const normSentence = span.sentence.normalize('NFKC').toLowerCase();

    for (const inactive of input.inactiveClaims) {
      const certHit = [...sentCerts].find(
        (c) => !allowedCerts.has(c) && inactive.certTokens.has(c),
      );
      const phraseHit = inactive.distinctivePhrases.some(
        (p) => (inactive.type.trim().toLowerCase() === FORBIDDEN_EXPRESSION_TYPE || !activePhraseSet.has(p)) &&
          normSentence.includes(p),
      );
      if (!certHit && !phraseHit) continue;
      if (certHit) handledCerts.add(certHit);

      if (inactive.reason === 'REVOKED') {
        pushIssue('REVOKED_CLAIM_REFERENCED', '该句依赖的事实或认证已被撤回，请删除或改写该句后再提交', {
          claimId: inactive.id,
          documentId: inactive.documentId,
        });
      } else if (inactive.reason === 'EXPIRED') {
        pushIssue('EXPIRED_CLAIM_REFERENCED', '该句依赖的事实或证书已过有效期，请更新核实后再使用', {
          claimId: inactive.id,
          documentId: inactive.documentId,
        });
      } else if (inactive.reason === 'UNAPPROVED') {
        pushIssue('UNAPPROVED_CLAIM_REFERENCED', '该句引用了尚未人工批准的待审草稿事实', {
          claimId: inactive.id,
          documentId: inactive.documentId,
        });
      } else if (inactive.reason === 'STALE_DOCUMENT') {
        pushIssue('STALE_DOCUMENT_CLAIM_REFERENCED', '该句依赖的卖家资料附件已替换、删除或版本变更，需按最新资料重新审批', {
          claimId: inactive.id,
          documentId: inactive.documentId,
        });
      } else if (inactive.reason === 'CONFLICT') {
        pushIssue('CONFLICTING_CLAIM_REFERENCED', '该句涉及尚未裁决的知识冲突事实，裁决前不可对外承诺', {
          claimId: inactive.id,
        });
      } else if (inactive.reason === 'PURPOSE_RESTRICTED') {
        pushIssue('PURPOSE_NOT_ALLOWED', `该句引用的资料未获准用于当前渠道（${input.purpose}）`, {
          claimId: inactive.id,
          documentId: inactive.documentId,
        });
      }
    }

    // 5. 未经任何已批准事实支撑的认证宣称拦截
    for (const cert of sentCerts) {
      if (!allowedCerts.has(cert) && !handledCerts.has(cert)) {
        pushIssue('UNVERIFIED_CERTIFICATION', `句子包含未经当前卖家已批准事实核实的认证或标准（${cert}）`);
      }
    }

    // 6. 未知交期凭空承诺拦截（保留正常补问与“待确认”表述）
    if (
      CONCRETE_LEAD_TIME_PROMISE_RE.test(span.sentence) &&
      (!input.hasApprovedLeadTime || !input.activeFacts.some(fact =>
        isFactCoveringLeadTime(fact) && sentenceMatchesFact(span.sentence, fact, offeringNameById)))
    ) {
      pushIssue('FABRICATED_LEAD_TIME', '当前产品缺少已核实交期，禁止在文稿中编造具体发货或交付时间，请改为向生产确认或向客户补问');
    }

    // 7. 数值、负号与单位倍率核对（允许等价 SI 换算，拦截丢负号和错倍率）
    const sentQuantities = extractMultilingualQuantities(span.sentence);
    // A question can follow a claim in the same sentence. Punctuation
    // never certifies the figures or the date in the preceding clause.
    if (/(?:已附上|附件(?:中|为|含有)|隨函附上|隨信附上|\b(?:have attached|please find attached|enclosed is|im anhang)\b)/iu.test(span.sentence)) {
      pushIssue('UNVERIFIED_COMMERCIAL_COMMITMENT', '未核对实际附件，请不要声称已随信附上资料');
    }
    if (sentQuantities.length > 0) {
      const parts: string[] = [];
      if (sentModels.size <= 1) {
        parts.push(span.sentence);
      } else {
        for (const clause of span.sentence.split(/[，、；;]|,(?![0-9])/u)) {
          const fragments = clause.split(/\s+(?:and|und)\s+|以及|和|与/iu);
          for (const [index, fragment] of fragments.entries()) {
            // A bare coordinated specification can share one explicit subject.
            // Never carry it across a clause boundary or into another product description.
            const previous = parts.at(-1);
            const values = extractMultilingualQuantities(fragment);
            const bare = normalizeQuantityText(fragment).trim().replace(/^(?:MOQ|起订量|Mindestbestellmenge)\s*[:：]?\s*/iu, '')
              .replace(/[.。!?！？]$/u, '').trim();
            if (index > 0 && previous && values.length === 1 && !extractModelCodes(fragment).size &&
                extractModelCodes(previous).size === 1 && extractMultilingualQuantities(previous).length &&
                bare === values[0].raw.trim()) {
              parts[parts.length - 1] = previous + ' ' + fragment;
            } else {
              parts.push(fragment);
            }
          }
        }
      }
      const allowed = parts.every(part => {
        const quantities = extractMultilingualQuantities(part);
        if (!quantities.length) return true;
        const models = extractModelCodes(part);
        if (sentModels.size > 1 && !models.size) return false;
        const targets = models.size ? [...models] : [null];
        return targets.every(model => quantities.every(q => input.activeFacts.some(fact => {
          const origin = factsByModel.get(fact.id)!;
          if (model && origin.codes.size && (!origin.codes.has(model) || origin.codes.size > 1)) return false;
          if (!model && input.selectedOfferings.length > 1 && fact.offeringId) {
            const product = offeringNameById.get(fact.offeringId);
            if (!product || !normalizeCaseFoldOfferingName(part).includes(normalizeCaseFoldOfferingName(product))) return false;
          }
          if (model && !origin.codes.size && fact.offeringId) return false;
          return quantityMatchesAny(q, origin.quantities);
        })));
      });
      if (!allowed) {
        for (const sq of sentQuantities) {
          // 若该句已被标为编造交期且量纲为时间，避免重复报两条同源错误
          const alreadyFlaggedLeadTime =
            (sq.dimension === 'time_day' || sq.dimension === 'time_month') &&
            sentenceIssues.some((i) => i.code === 'FABRICATED_LEAD_TIME');
          if (!alreadyFlaggedLeadTime) {
            pushIssue(
              'UNGROUNDED_QUANTITY',
              `句子中的数值或单位（${sq.raw}）与当前已批准事实不符（请检查负号、量纲倍率或型号归属）`,
            );
          }
        }
      }
    }

    // 8. 凭空商业承诺拦截
    if (
      UNVERIFIED_COMMERCIAL_COMMITMENT_RE.test(span.sentence) &&
      !input.activeFacts.some((f) =>
        normalizeCaseFoldOfferingName(f.statement).includes(
          normalizeCaseFoldOfferingName(span.sentence.match(UNVERIFIED_COMMERCIAL_COMMITMENT_RE)?.[0] ?? ''),
        ),
      )
    ) {
      pushIssue('UNVERIFIED_COMMERCIAL_COMMITMENT', '句子包含未经已核实资料支撑的绝对化质保或赔付承诺');
    }

    // 9. 逐句反查归因（定位支撑该句的事实 ID、版本、产品 ID 与文档修订）
    let backingFacts: ContentEvidenceFactDto[] = [];
    let needsAttribution = false;
    if (!sentenceIssues.length && email) {
      const statement = mailStatement(span.sentence);
      const certification = certificationStatement(span.sentence);
      backingFacts = emailFacts
        .filter(row => (statement.wording === row.statement.wording && sameQuantities(statement, row.statement)) ||
          (certification !== null && row.certification === certification))
        .map(row => row.fact);
      if (sentQuantities.length && !backingFacts.length &&
          !emailFacts.some(row => sameQuantities(statement, row.statement) &&
            !(statement.wording.startsWith('supply:') && row.statement.wording.startsWith('supply:')))) {
        pushIssue('UNGROUNDED_QUANTITY', '请使用同一条已核准事实中对应产品的完整参数或量程');
      }
      needsAttribution = !backingFacts.length && !emailCourtesy(span.sentence, selectedNames);
    } else if (!sentenceIssues.length) {
      backingFacts = input.activeFacts.filter(fact => sentenceMatchesFact(span.sentence, fact, offeringNameById));
    }
    issues.push(...sentenceIssues);
    for (const bf of backingFacts) {
      matchedFactIdSet.add(bf.id);
      if (bf.primaryEvidenceId) matchedEvidenceIdSet.add(bf.primaryEvidenceId);
    }

    const docRevMap = new Map<string, { documentId: string; parseRevision: number; documentContentHash: string }>();
    const sentenceEvidenceIds = new Set<string>();
    const sentenceOfferingIds = new Set<string>();
    for (const bf of backingFacts) {
      if (bf.offeringId) sentenceOfferingIds.add(bf.offeringId);
      for (const oid of bf.applicableOfferingIds) sentenceOfferingIds.add(oid);
      for (const ev of bf.evidence) {
        sentenceEvidenceIds.add(ev.evidenceId);
        if (ev.documentId && ev.parseRevision !== null && ev.documentContentHash) {
          docRevMap.set(`${ev.documentId}:${ev.parseRevision}`, {
            documentId: ev.documentId,
            parseRevision: ev.parseRevision,
            documentContentHash: ev.documentContentHash,
          });
        }
      }
    }

    attributions.push({
      sentenceIndex: span.sentenceIndex,
      sentence: span.sentence,
      startChar: span.startChar,
      endChar: span.endChar,
      kind:
        sentenceIssues.length > 0 || needsAttribution
          ? 'unverified'
          : backingFacts.length > 0
            ? 'fact_backed'
            : 'conversational_or_question',
      factIds: backingFacts.map((f) => f.id),
      factVersions: backingFacts.map((f) => f.version),
      offeringIds: [...sentenceOfferingIds],
      evidenceIds: [...sentenceEvidenceIds],
      documentRevisions: [...docRevMap.values()],
    });
  }

  return {
    issues,
    attributions,
    matchedFactIds: [...matchedFactIdSet],
    matchedEvidenceIds: [...matchedEvidenceIdSet],
  };
}
