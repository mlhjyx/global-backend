/**
 * 四门（材质/角色/工艺/商业模式）与总评 verdict 的结构化记录与冲突核验（纯函数，零 I/O）。
 *
 * 规则：
 * 1. 不新增业务门槛，严格沿用既有四门与 match/weak/mismatch 语义；
 * 2. 仅识别显式结构化字段或符合契约格式的规范状态标记（pass / weak / fail / unclear / not_applicable），
 *    绝不靠自由文本首字母、英文词缀或中文自由叙述强行裁决；
 * 3. 分项结论与最终 verdict 冲突（含多标签歧义、空门缺证）时，统一落入待核（weak），
 *    既不直接推荐（match）也不自动淘汰（mismatch），并完整保留原文证据与历史兼容形状。
 */

export const FOUR_GATE_VERIFY_VERSION = 'four-gate-verify/v1' as const;

export const FIT_VERDICTS = ['match', 'weak', 'mismatch'] as const;
export type FitVerdict = (typeof FIT_VERDICTS)[number];

export const FOUR_GATE_NAMES = [
  'material',
  'role',
  'process',
  'business_model',
] as const;
export type FourGateName = (typeof FOUR_GATE_NAMES)[number];

export const STRUCTURED_GATE_STATUSES = [
  'pass',
  'weak',
  'fail',
  'unclear',
  'not_applicable',
] as const;
export type StructuredGateStatus = (typeof STRUCTURED_GATE_STATUSES)[number];
export type GateParseStatus = StructuredGateStatus | 'unstructured';

export type GateParseReason =
  | 'explicit_field'
  | 'structured_token'
  | 'empty'
  | 'ambiguous_label'
  | 'free_text';

export interface StructuredGateObjectInput {
  readonly status?: unknown;
  readonly raw?: unknown;
  readonly text?: unknown;
}

export type GateFieldInput = string | StructuredGateObjectInput | null | undefined;

export type FourGateInput = Readonly<Record<FourGateName, GateFieldInput>>;

export interface StructuredGateEntry {
  readonly status: GateParseStatus;
  readonly parseReason: GateParseReason;
  readonly raw: string;
}

export type GateConflictCode =
  | 'INVALID_VERDICT'
  | 'MATCH_WITH_FAILED_GATE'
  | 'MATCH_WITH_UNCLEAR_GATE'
  | 'MATCH_WITH_WEAK_GATE'
  | 'MATCH_WITH_AMBIGUOUS_GATE'
  | 'MATCH_WITH_MISSING_GATE'
  | 'MATCH_WITHOUT_PASSING_GATE'
  | 'MISMATCH_WITH_ALL_PASSING_GATES'
  | 'MISMATCH_WITHOUT_FAILED_GATE'
  | 'MISMATCH_WITH_AMBIGUOUS_GATE'
  | 'MISMATCH_WITHOUT_GATE_EVIDENCE'
  | 'WEAK_WITH_FAILED_GATE'
  | 'WEAK_WITH_ALL_PASSING_GATES'
  | 'WEAK_WITH_AMBIGUOUS_GATE';

export interface GateVerificationSummary {
  readonly version: typeof FOUR_GATE_VERIFY_VERSION;
  readonly proposedVerdict: FitVerdict | null;
  readonly rawVerdict: string;
  readonly effectiveVerdict: FitVerdict;
  readonly hasConflict: boolean;
  readonly downgradedToReview: boolean;
  readonly conflictCodes: readonly GateConflictCode[];
  readonly conflictingGates: readonly FourGateName[];
  readonly gates: Readonly<Record<FourGateName, StructuredGateEntry>>;
  readonly reasonLine: string | null;
}

/** 写入 lead.fitReasons.gate_verification 的紧凑结构化审计记录（原文仍留在四门原字段）。 */
export interface GateVerificationRecord {
  readonly version: typeof FOUR_GATE_VERIFY_VERSION;
  readonly proposed_verdict: FitVerdict | null;
  readonly raw_verdict: string;
  readonly effective_verdict: FitVerdict;
  readonly has_conflict: boolean;
  readonly downgraded_to_review: boolean;
  readonly conflict_codes: readonly GateConflictCode[];
  readonly conflicting_gates: readonly FourGateName[];
  readonly gates: Readonly<
    Record<
      FourGateName,
      {
        readonly status: GateParseStatus;
        readonly parse_reason: GateParseReason;
      }
    >
  >;
}

const GATE_DISPLAY_LABELS: Readonly<Record<FourGateName, string>> = Object.freeze({
  material: '材质门',
  role: '角色门',
  process: '工艺门',
  business_model: '商业模式门',
});

const LEADING_STATUS_RE =
  /^(pass|weak|fail|unclear|not_applicable|not\s+applicable)(?=$|[^a-z0-9_-])/iu;
const STANDALONE_STATUS_RE =
  /(?:^|[^a-z0-9_-])(pass|weak|fail|unclear|not_applicable|not\s+applicable)(?=$|[^a-z0-9_-])/giu;
const ALTERNATION_START_RE = /^\s*(?:\/|\||\?|\bor\b|\bvs\.?\b|或|还是)/iu;
const PAREN_QUALIFIER_RE = /^\s*[（(]([^()（）]{1,120})[)）](.*)$/su;
const EXPLICIT_DELIMITER_RE = /^(?:\s*[:：，,；;—–]|\s+-\s+)(.*)$/su;
const SPACE_CJK_RE = /^\s+([\p{Script=Han}].*)$/su;
const NEWLINE_STATUS_RE = /^\s*\r?\n\s*(pass|weak|fail|unclear|not_applicable|not\s+applicable)(?=$|[^a-z0-9_-])/iu;

function normalizeCanonicalGateStatus(value: string): StructuredGateStatus | null {
  const compact = value.trim().toLowerCase().replace(/\s+/gu, '_');
  return (STRUCTURED_GATE_STATUSES as readonly string[]).includes(compact)
    ? (compact as StructuredGateStatus)
    : null;
}

function hasDifferentCanonicalToken(text: string, leadingStatus: StructuredGateStatus): boolean {
  for (const match of text.matchAll(STANDALONE_STATUS_RE)) {
    const token = normalizeCanonicalGateStatus(match[1]!);
    if (token !== null && token !== leadingStatus) return true;
  }
  return false;
}

function hasConflictingTrailingStatus(
  text: string,
  leadingStatus: StructuredGateStatus,
): boolean {
  const trimmed = text.trim();
  if (!trimmed) return false;
  const lead = LEADING_STATUS_RE.exec(trimmed);
  if (!lead) return false;
  const nextStatus = normalizeCanonicalGateStatus(lead[1]!);
  if (!nextStatus) return false;
  const rest = trimmed.slice(lead[0].length);
  if (ALTERNATION_START_RE.test(rest)) return true;
  if (nextStatus === leadingStatus) return false;
  return matchStructuredTokenOnly(trimmed) !== null;
}

function matchStructuredTokenOnly(text: string): StructuredGateStatus | null {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const bare = normalizeCanonicalGateStatus(trimmed);
  if (bare) return bare;
  const lead = LEADING_STATUS_RE.exec(trimmed);
  if (!lead) return null;
  const status = normalizeCanonicalGateStatus(lead[1]!);
  if (!status) return null;
  const rest = trimmed.slice(lead[0].length);
  if (ALTERNATION_START_RE.test(rest)) return null;
  if (PAREN_QUALIFIER_RE.test(rest) || EXPLICIT_DELIMITER_RE.test(rest) || SPACE_CJK_RE.test(rest)) {
    return status;
  }
  return null;
}

function parseGateString(raw: string): StructuredGateEntry {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { status: 'unstructured', parseReason: 'empty', raw };
  }
  const bare = normalizeCanonicalGateStatus(trimmed);
  if (bare) {
    return { status: bare, parseReason: 'structured_token', raw };
  }
  const lead = LEADING_STATUS_RE.exec(trimmed);
  if (!lead) {
    return { status: 'unstructured', parseReason: 'free_text', raw };
  }
  const status = normalizeCanonicalGateStatus(lead[1]!);
  if (!status) {
    return { status: 'unstructured', parseReason: 'free_text', raw };
  }
  const rest = trimmed.slice(lead[0].length);
  if (ALTERNATION_START_RE.test(rest)) {
    return { status: 'unstructured', parseReason: 'ambiguous_label', raw };
  }

  const paren = PAREN_QUALIFIER_RE.exec(rest);
  if (paren) {
    const inside = paren[1]!;
    const afterParen = paren[2]!;
    if (hasDifferentCanonicalToken(inside, status) || ALTERNATION_START_RE.test(afterParen)) {
      return { status: 'unstructured', parseReason: 'ambiguous_label', raw };
    }
    const stripped = afterParen.replace(/^\s*(?:[:：，,；;。.—–]|-\s+)?\s*/u, '');
    if (hasConflictingTrailingStatus(stripped, status)) {
      return { status: 'unstructured', parseReason: 'ambiguous_label', raw };
    }
    if (
      afterParen.trim() === '' ||
      /^(?:\s*[:：，,；;。.—–]|\s+[-—–]\s+|\s+|[\p{Script=Han}])/u.test(afterParen)
    ) {
      return { status, parseReason: 'structured_token', raw };
    }
    return { status: 'unstructured', parseReason: 'free_text', raw };
  }

  const delim = EXPLICIT_DELIMITER_RE.exec(rest);
  if (delim) {
    const afterDelim = delim[1]!.trim();
    if (hasConflictingTrailingStatus(afterDelim, status)) {
      return { status: 'unstructured', parseReason: 'ambiguous_label', raw };
    }
    return { status, parseReason: 'structured_token', raw };
  }

  const newlineStatus = NEWLINE_STATUS_RE.exec(rest);
  if (newlineStatus) {
    const nextStatus = normalizeCanonicalGateStatus(newlineStatus[1]!);
    if (nextStatus !== null && nextStatus !== status) {
      return { status: 'unstructured', parseReason: 'ambiguous_label', raw };
    }
  }

  if (SPACE_CJK_RE.test(rest)) {
    return { status, parseReason: 'structured_token', raw };
  }

  return { status: 'unstructured', parseReason: 'free_text', raw };
}

/**
 * 解析单门结构化结论。仅接受显式结构化字段或规范状态标记，绝不靠自由文本首字母/词缀猜测。
 */
export function parseStructuredGateStatus(input: GateFieldInput): StructuredGateEntry {
  if (input === null || input === undefined) {
    return { status: 'unstructured', parseReason: 'empty', raw: '' };
  }
  if (typeof input === 'string') {
    return parseGateString(input);
  }
  if (typeof input === 'object' && !Array.isArray(input)) {
    const raw =
      typeof input.raw === 'string'
        ? input.raw
        : typeof input.text === 'string'
          ? input.text
          : '';
    if (input.status !== undefined && input.status !== null) {
      if (typeof input.status !== 'string') {
        return { status: 'unstructured', parseReason: 'ambiguous_label', raw };
      }
      const trimmed = input.status.trim();
      if (!trimmed) {
        return { status: 'unstructured', parseReason: 'empty', raw };
      }
      const normalized = normalizeCanonicalGateStatus(trimmed);
      if (normalized) {
        return { status: normalized, parseReason: 'explicit_field', raw };
      }
      return { status: 'unstructured', parseReason: 'ambiguous_label', raw };
    }
    return parseGateString(raw);
  }
  return { status: 'unstructured', parseReason: 'free_text', raw: '' };
}

function normalizeFitVerdict(rawVerdict: unknown): {
  proposedVerdict: FitVerdict | null;
  rawText: string;
} {
  const rawText = typeof rawVerdict === 'string' ? rawVerdict : '';
  const trimmed = rawText.trim();
  return {
    proposedVerdict: (FIT_VERDICTS as readonly string[]).includes(trimmed)
      ? (trimmed as FitVerdict)
      : null,
    rawText,
  };
}

function addGate(target: FourGateName[], gate: FourGateName): void {
  if (!target.includes(gate)) target.push(gate);
}

function addCode(target: GateConflictCode[], code: GateConflictCode): void {
  if (!target.includes(code)) target.push(code);
}

function formatGateDetail(
  gates: Readonly<Record<FourGateName, StructuredGateEntry>>,
  names: readonly FourGateName[],
): string {
  return names
    .map((name) => {
      const entry = gates[name];
      const tag =
        entry.status === 'unstructured'
          ? `${entry.status}:${entry.parseReason}`
          : entry.status;
      return `${GATE_DISPLAY_LABELS[name]}(${name}=${tag})`;
    })
    .join('、');
}

function buildConflictReasonLine(args: {
  proposedVerdict: FitVerdict | null;
  rawVerdict: string;
  conflictCodes: readonly GateConflictCode[];
  conflictingGates: readonly FourGateName[];
  gates: Readonly<Record<FourGateName, StructuredGateEntry>>;
  downgradedToReview: boolean;
}): string | null {
  if (args.conflictCodes.length === 0) return null;
  if (args.proposedVerdict === null) {
    const shown = args.rawVerdict.trim() || '空值';
    return `分项核验（${FOUR_GATE_VERIFY_VERSION}）：总评 verdict 非法（${shown}），按待核规则转 weak 人工复核，保留原文证据。`;
  }
  const detail = formatGateDetail(args.gates, args.conflictingGates);
  const action = args.downgradedToReview
    ? `由 ${args.proposedVerdict} 转 weak 待人工复核`
    : '保留 weak 待人工复核';
  return (
    `分项门结论与总评冲突（${FOUR_GATE_VERIFY_VERSION}；${args.conflictCodes.join(',')}）：` +
    `原判 ${args.proposedVerdict} 与 ${detail || '四门分项'} 不一致，${action}（不直接推荐也不自动淘汰），保留原文证据。`
  );
}

/**
 * 核验四门分项结论与总评 verdict 的一致性。
 *  - 冲突一律统一归入待核（effectiveVerdict = 'weak'），不自动推荐也不自动淘汰；
 *  - 纯自由文本（无规范状态标记、无歧义、非空）记为 unstructured:free_text，不靠首字母强判，兼容历史输出；
 *  - 完整保留四门原文证据。
 */
export function verifyFourGateConsistency(
  input: FourGateInput,
  rawVerdict: unknown,
): GateVerificationSummary {
  const gates = {
    material: parseStructuredGateStatus(input.material),
    role: parseStructuredGateStatus(input.role),
    process: parseStructuredGateStatus(input.process),
    business_model: parseStructuredGateStatus(input.business_model),
  } as const;

  const { proposedVerdict, rawText } = normalizeFitVerdict(rawVerdict);
  const conflictCodes: GateConflictCode[] = [];
  const conflictingGates: FourGateName[] = [];

  const byStatus = (status: GateParseStatus): FourGateName[] =>
    FOUR_GATE_NAMES.filter((name) => gates[name].status === status);
  const byReason = (reason: GateParseReason): FourGateName[] =>
    FOUR_GATE_NAMES.filter((name) => gates[name].parseReason === reason);

  const failedGates = byStatus('fail');
  const weakGates = byStatus('weak');
  const unclearGates = byStatus('unclear');
  const passingGates = byStatus('pass');
  const notApplicableGates = byStatus('not_applicable');
  const ambiguousGates = byReason('ambiguous_label');
  const emptyGates = byReason('empty');
  const freeTextGates = byReason('free_text');

  const allStructuredPassOrNa =
    passingGates.length > 0 &&
    passingGates.length + notApplicableGates.length === FOUR_GATE_NAMES.length;

  let effectiveVerdict: FitVerdict = proposedVerdict ?? 'weak';

  if (proposedVerdict === null) {
    addCode(conflictCodes, 'INVALID_VERDICT');
    effectiveVerdict = 'weak';
  } else if (proposedVerdict === 'match') {
    for (const gate of failedGates) {
      addCode(conflictCodes, 'MATCH_WITH_FAILED_GATE');
      addGate(conflictingGates, gate);
    }
    for (const gate of unclearGates) {
      addCode(conflictCodes, 'MATCH_WITH_UNCLEAR_GATE');
      addGate(conflictingGates, gate);
    }
    for (const gate of weakGates) {
      addCode(conflictCodes, 'MATCH_WITH_WEAK_GATE');
      addGate(conflictingGates, gate);
    }
    for (const gate of ambiguousGates) {
      addCode(conflictCodes, 'MATCH_WITH_AMBIGUOUS_GATE');
      addGate(conflictingGates, gate);
    }
    for (const gate of emptyGates) {
      addCode(conflictCodes, 'MATCH_WITH_MISSING_GATE');
      addGate(conflictingGates, gate);
    }
    if (notApplicableGates.length === FOUR_GATE_NAMES.length) {
      addCode(conflictCodes, 'MATCH_WITHOUT_PASSING_GATE');
      for (const gate of FOUR_GATE_NAMES) addGate(conflictingGates, gate);
    }
    if (conflictCodes.length > 0) effectiveVerdict = 'weak';
  } else if (proposedVerdict === 'mismatch') {
    if (failedGates.length === 0) {
      if (ambiguousGates.length > 0) {
        addCode(conflictCodes, 'MISMATCH_WITH_AMBIGUOUS_GATE');
        for (const gate of ambiguousGates) addGate(conflictingGates, gate);
      } else if (freeTextGates.length === 0) {
        if (emptyGates.length === FOUR_GATE_NAMES.length) {
          addCode(conflictCodes, 'MISMATCH_WITHOUT_GATE_EVIDENCE');
          for (const gate of FOUR_GATE_NAMES) addGate(conflictingGates, gate);
        } else if (allStructuredPassOrNa) {
          addCode(conflictCodes, 'MISMATCH_WITH_ALL_PASSING_GATES');
          for (const gate of passingGates) addGate(conflictingGates, gate);
        } else {
          addCode(conflictCodes, 'MISMATCH_WITHOUT_FAILED_GATE');
          for (const gate of [...weakGates, ...unclearGates, ...emptyGates, ...passingGates]) {
            addGate(conflictingGates, gate);
          }
          if (conflictingGates.length === 0) {
            for (const gate of FOUR_GATE_NAMES) addGate(conflictingGates, gate);
          }
        }
      }
    }
    if (conflictCodes.length > 0) effectiveVerdict = 'weak';
  } else {
    // proposedVerdict === 'weak'：始终留在待核，绝不自动晋升 match 或自动淘汰 mismatch，同时结构化记录冲突。
    for (const gate of failedGates) {
      addCode(conflictCodes, 'WEAK_WITH_FAILED_GATE');
      addGate(conflictingGates, gate);
    }
    for (const gate of ambiguousGates) {
      addCode(conflictCodes, 'WEAK_WITH_AMBIGUOUS_GATE');
      addGate(conflictingGates, gate);
    }
    if (allStructuredPassOrNa) {
      addCode(conflictCodes, 'WEAK_WITH_ALL_PASSING_GATES');
      for (const gate of passingGates) addGate(conflictingGates, gate);
    }
    effectiveVerdict = 'weak';
  }

  const hasConflict = conflictCodes.length > 0;
  const downgradedToReview = proposedVerdict !== 'weak' && effectiveVerdict === 'weak';
  const reasonLine = buildConflictReasonLine({
    proposedVerdict,
    rawVerdict: rawText,
    conflictCodes,
    conflictingGates,
    gates,
    downgradedToReview,
  });

  return {
    version: FOUR_GATE_VERIFY_VERSION,
    proposedVerdict,
    rawVerdict: rawText,
    effectiveVerdict,
    hasConflict,
    downgradedToReview,
    conflictCodes,
    conflictingGates,
    gates,
    reasonLine,
  };
}

export function toGateVerificationRecord(
  summary: GateVerificationSummary,
): GateVerificationRecord {
  return {
    version: summary.version,
    proposed_verdict: summary.proposedVerdict,
    raw_verdict: summary.rawVerdict,
    effective_verdict: summary.effectiveVerdict,
    has_conflict: summary.hasConflict,
    downgraded_to_review: summary.downgradedToReview,
    conflict_codes: [...summary.conflictCodes],
    conflicting_gates: [...summary.conflictingGates],
    gates: {
      material: {
        status: summary.gates.material.status,
        parse_reason: summary.gates.material.parseReason,
      },
      role: {
        status: summary.gates.role.status,
        parse_reason: summary.gates.role.parseReason,
      },
      process: {
        status: summary.gates.process.status,
        parse_reason: summary.gates.process.parseReason,
      },
      business_model: {
        status: summary.gates.business_model.status,
        parse_reason: summary.gates.business_model.parseReason,
      },
    },
  };
}
