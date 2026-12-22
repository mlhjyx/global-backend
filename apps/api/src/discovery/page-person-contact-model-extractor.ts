import { createHash } from 'node:crypto';
import { isCompanyWebsiteEvidenceUrl } from '../adapters/same-site-redirect';
import {
  buildPagePersonContactsChunkPrompt,
  PAGE_PERSON_CONTACTS_EXTRACT_OUTPUT_SCHEMA,
  PAGE_PERSON_CONTACTS_EXTRACT_PROJECTION_SCHEMA,
  PAGE_PERSON_CONTACTS_EXTRACT_SYSTEM_PROMPT,
  PAGE_PERSON_CONTACTS_EXTRACT_TASK_ID,
  type RawModelChunkResponse,
} from '../ai-tasks/page-person-contacts-extract-schema';
import {
  hasWhitelistPersonNameEvidence,
  isBroadEastAsianPersonName,
  isBroadThaiPersonName,
  isBroadVietnamesePersonName,
  isRejectedNonPersonEntity,
} from '../common/person-name-evidence';
import { getTask } from '../ai-tasks/task-registry';
import { isExecutionControlError } from '../execution-budget/execution-control-error';
import { isContactSourceTimeout } from '../execution-limits/contact-source-clock';
import { ambientProcessEnv } from '../execution-limits/execution-envelope';
import { definiteModelFailureCode } from '../model-gateway/definite-model-failure';
import type { ModelGateway } from '../model-gateway/model-gateway';
import { microusdFromTokens, type TokenUsageLike } from '../model-gateway/model-token-cost';
import {
  ProviderHttpError,
  ProviderOutputError,
  ProviderOutputUnresolvedError,
  ProviderTransportError,
} from '../model-gateway/providers/provider-output-error';
import type { ModelResult } from '../model-gateway/types';
import { withUntrustedWebContentGuard } from '../model-gateway/untrusted-content';
import { unwrapModelExecutionError } from '../model-runtime/model-execution-runtime';
import {
  executeStructuredTaskWithRuntime,
  type RuntimeStructuredModelResult,
} from '../model-runtime/structured-task-runtime-bridge';
import type { RuntimeTelemetry } from '../model-runtime/types';
import {
  currentActivityContext,
  isActivityCancelledError,
  throwIfActivityCancelled,
} from '../temporal/activity-heartbeat';
import { hasFaxPhoneLabel } from './company-channel-phone-guard';
import {
  chunkPageHtml,
  DEFAULT_PERSON_CONTACT_MAX_BLOCKS_PER_CHUNK,
  DEFAULT_PERSON_CONTACT_MAX_CHUNK_CHARS,
  selectTopChunksWithinCap,
  type ModelCallChunk,
  type PageChunkingResult,
} from './page-person-contact-chunker';
import {
  buildVerifiedChunkProjection,
  composeModeAPageContacts,
  enforceWhitelistFallbackContacts,
  isCompanyImChannelKind,
  isVerifiedPageContactsChunkProjectionData,
  isWhitelistedCompanyPhoneContext,
  normDigits,
  verifyPageModelOutputs,
  type VerifiedPageContactsChunkProjectionData,
} from './page-person-contact-verifier';
import { PLATFORM_WORKSPACE, type ExecutionContext } from './provider-contract';
import { withL2ContactModelSlot } from './providers/contact-extraction';
import { enrichStructuredPeopleTitlesFromHtml } from './providers/website-person-card-evidence';
import { settledModelFailureReason } from './settled-model-failure';
import {
  extractStructuredChannelsAndPeopleFromHtml,
  isVerifiedCorporateMessagingContext,
  type ExtractorSourceOrigin,
  type StructuredCompanyChannel,
  type StructuredHtmlExtractionResult,
  type StructuredPersonCard,
  type StructuredPublishedNumberCandidate,
} from './shared-contact-channel-extractor';

/**
 * 官网人员联系方式「规则切块 + 模型识别 + 规则核对」协调入口与按需触发门控。
 *
 * 严格遵循归属核对、调用块数和来源时限：
 *  - 功能开关 `PERSON_CONTACT_MODEL_EXTRACT_ENABLED` 默认关闭（关闭时零模型调用）；
 *  - 开关关闭、门控跳过、调用达到上限或网关失败时，严格退回 5 类白名单安全态（人级电话与 IM 恒为 0）；
 *  - 同公司跨适配器（`public_web` / `decision_maker`）内存级 `(canonicalUrl, htmlSha256)` 单飞去重；
 *  - 仅在 Temporal Activity 内调用模型网关，波次之间显式心跳与取消检查；
 *  - 全部调用强制 `cacheable: false` 与 `transformOutput` 逐字核对投影，日志/遥测零 PII。
 */

export const PERSON_CONTACT_MODEL_MAX_CHUNK_CHARS = DEFAULT_PERSON_CONTACT_MAX_CHUNK_CHARS;
export const PERSON_CONTACT_MODEL_MAX_BLOCKS_PER_CHUNK = DEFAULT_PERSON_CONTACT_MAX_BLOCKS_PER_CHUNK;
export const PERSON_CONTACT_MODEL_MAX_CHUNKS_PER_PAGE = 6;
export const PERSON_CONTACT_MODEL_PAGE_CONCURRENCY = 2;
export const PERSON_CONTACT_MODEL_MAX_COST_CENTS_PER_CHUNK = 15;
export const PERSON_CONTACT_MODEL_MAX_CHUNKS_PER_COMPANY = 10;
export const PERSON_CONTACT_MODEL_MAX_PAGES_PER_COMPANY = 4;
export const PERSON_CONTACT_MODEL_MAX_CHUNKS_PER_RUN = 120;
export const PERSON_CONTACT_MODEL_MIN_REMAINING_SOURCE_MS = 25_000;
const PERSON_CONTACT_MODEL_MIN_REMAINING_WAVE_MS = 5_000;
const PERSON_CONTACT_MODEL_WAVE_DEADLINE_MARGIN_MS = 2_000;
const PROCESS_RUN_BUDGET_MAX_ENTRIES = 256;
const PROCESS_RUN_BUDGET_TTL_MS = 2 * 60 * 60 * 1_000;

/** 费用观测使用保守厂商标价（USD / 1M tokens）。 */
const PERSON_CONTACT_VENDOR_USD_PER_MTOK: Readonly<
  Record<string, { readonly input: number; readonly output: number; readonly cachedInput: number }>
> = Object.freeze({
  'gpt-6.2-sol': Object.freeze({ input: 2.0, output: 10.0, cachedInput: 0.1 }),
});
const DEFAULT_PERSON_CONTACT_VENDOR_RATE = Object.freeze({
  input: 2.0,
  output: 10.0,
  cachedInput: 0.1,
});

const UUID_LIKE_RE =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const NON_LATIN_PERSON_SCRIPT_RE =
  /[\p{Script=Cyrillic}\p{Script=Thai}\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Arabic}\p{Script=Devanagari}\p{Script=Hebrew}\p{Script=Greek}]/u;

const TEAM_OR_CONTACT_URL_RE =
  /\/(?:team|the-team|our-team|staff|people|equipe|mitarbeiter|ansprechpartner|leadership|management|contact(?:-us)?|kontakt|contacto|contato|contatti|nous-contacter|iletisim|impressum|about(?:-us)?|company|directory|koordinator|direktorium|kontakty|o-nas)(?:\/|$|[.?#-])/iu;

const MULTILINGUAL_PERSON_CUE_RE =
  /(?:คุณ|นาย|นางสาว|นาง|担当者|営業|代表|取締役|社長|담당자|팀장|부장|대표|менеджер|директор|руководитель|отдел|контакт|mr\.|mrs\.|ms\.|dr\.|herr|frau)/iu;

const PHONE_CANDIDATE_SCAN_RE =
  /(?:(?:\+|00|\(\+\s*)[1-9][0-9]{0,2}\)?[\s().\-–—/]{0,3}(?:\(0\)[\s.\-–—/]?)?(?:[0-9][\s().\-–—/]{0,3}){5,14}[0-9]|(?:\(?0[0-9]{1,5}\)?[\s.\-–—/]{0,2}|\([1-9][0-9]{1,3}\)[\s.\-–—/]?)(?:[0-9][\s().\-–—/]{0,2}){5,11}[0-9]|[2-9][0-9]{2}[-.\s][0-9]{3}[-.\s][0-9]{4})/gu;

const PERSONAL_IM_OR_NON_CAREER_TYPES: ReadonlySet<string> = new Set([
  'wechat',
  'telegram',
  'line',
  'zalo',
  'viber',
  'kakao',
  'instagram',
  'facebook',
  'x',
  'tiktok',
  'vk',
]);

const PROSE_BIO_SOCIAL_HANDLE_RE =
  /\b(?:twitter|instagram|insta|ig|tiktok)\b[^.!?\n]{0,80}(?<![A-Za-z0-9._%+-])@[A-Za-z0-9][A-Za-z0-9._]{1,30}\b/iu;

const CONSUMER_SOCIAL_URL_HANDLE_RE =
  /https?:\/\/(?:www\.|mobile\.)?(?:x\.com|twitter\.com|instagram\.com|facebook\.com|tiktok\.com|vk\.com)\/(@?[A-Za-z0-9._-]{2,48})/giu;

const PERSONAL_CAREER_PROFILE_URL_RE =
  /(?:linkedin\.com\/(?:in|pub)\/|xing\.com\/profile\/)/iu;

export type PersonContactModelTriggerReason =
  | 'flag_off'
  | 'unverified_website'
  | 'missing_tenant_context'
  | 'no_phone_or_im_signal'
  | 'all_signals_whitelisted_company'
  | 'budget_exhausted'
  | 'unassigned_or_unconfirmed_phone_im'
  | 'rule_person_missing_phone'
  | 'multi_row_contact_table'
  | 'non_latin_team_or_contact_page'
  | 'personal_social_candidate';

export interface PersonContactModelTriggerDecision {
  readonly trigger: boolean;
  readonly reason: PersonContactModelTriggerReason;
}

export interface RunPersonContactModelBudget {
  readonly maxChunks: number;
  canDispatchChunk(): boolean;
  tryReserveChunk(): boolean;
  recordCostCents(cents: number): void;
  /** 与库内已持久化同 runId 用量对齐下界（供流式 L2 / run2 跨活动及重启后持续生效）。 */
  syncMinimumUsage(chunks: number, costCents: number): void;
  snapshot(): { readonly reservedChunks: number; readonly costCents: number };
}

export interface CompanyPersonContactModelBudget {
  readonly maxChunks: number;
  readonly maxPages: number;
  canStartPage(): boolean;
  tryReservePage(): boolean;
  canContinueWaves(): boolean;
  tryReserveChunk(): boolean;
  recordCostCents(cents: number): void;
  snapshot(): {
    readonly reservedPages: number;
    readonly reservedChunks: number;
    readonly costCents: number;
  };
}

export interface PageContactExtractionOutcome {
  readonly mode: 'model_verified' | 'whitelist_fallback';
  readonly triggerReason: PersonContactModelTriggerReason;
  readonly fallbackReason?: string;
  /** 人级结果：电话与 IM 仅在 mode='model_verified' 时来自模型+核对；fallback 态下电话与 IM 恒为空。 */
  readonly people: readonly StructuredPersonCard[];
  /** 公司渠道：#1360 公司渠道减去个人/人员上下文项（fallback 态下电话与 IM 仅留 5 类白名单位置）。 */
  readonly companyChannels: readonly StructuredCompanyChannel[];
  /** N5 PR-A：加密「官网公布号码」栏输出（公司热线手机、按手机号开的 WhatsApp/IM 及未核实号码）。 */
  readonly publishedNumbers: readonly StructuredPublishedNumberCandidate[];
  /** 供同公司跨页（如 /team vs /contact）二次扣减公司渠道使用的个人独占号码与句柄集合。 */
  readonly claimedPersonalPhoneE164s: ReadonlySet<string>;
  readonly claimedPersonalChannelKeys: ReadonlySet<string>;
  readonly telemetry: {
    readonly atomicBlocks: number;
    readonly totalChunks: number;
    readonly dispatchedChunks: number;
    readonly succeededChunks: number;
    readonly truncatedByCap: boolean;
    readonly truncatedByFailure: boolean;
    readonly costCents: number;
    readonly latencyMs: number;
    readonly dropReasons: Readonly<Record<string, number>>;
    readonly programmingErrorCount: number;
  };
}

export interface ExtractPageContactsWithModelGateInput {
  readonly html: string;
  readonly pageUrl: string;
  readonly pageId?: string;
  readonly companyName?: string | null;
  readonly companyDomain?: string | null;
  readonly verifiedOrigins?: readonly string[];
  readonly countryHint?: string | null;
  readonly sourceOrigin: ExtractorSourceOrigin;
  readonly pageKind?: 'impressum' | 'contact_page' | 'homepage' | 'team_page' | 'directory' | 'other';
  /** 外部已识别的同页人员数（如法定代表人或邮件联系人），辅助子条件 B 判断。 */
  readonly existingKnownPeopleCount?: number;
  readonly gateway?: ModelGateway;
  readonly ctx?: ExecutionContext;
  readonly runtimeTelemetry?: RuntimeTelemetry;
  readonly companyBudget?: CompanyPersonContactModelBudget;
  readonly runBudget?: RunPersonContactModelBudget;
  readonly pageMemo?: Map<string, Promise<PageContactExtractionOutcome>>;
  readonly remainingSourceMs?: () => number;
  readonly env?: NodeJS.ProcessEnv;
}

/**
 * 人员联系方式模型识别功能总开关（默认关闭；仅 `'1' | 'true' | 'on'` 开启）。
 * 兼容 Temporal workflow 沙箱环境（通过 `ambientProcessEnv()` 读取）。
 */
export function personContactModelExtractEnabled(
  env: NodeJS.ProcessEnv = ambientProcessEnv(),
): boolean {
  const raw = env.PERSON_CONTACT_MODEL_EXTRACT_ENABLED?.trim().toLowerCase();
  return raw === '1' || raw === 'true' || raw === 'on';
}

/**
 * 估算单个已结算分块的模型费用（美分，取厂商标价、网关折算价与显式 `costUsd` 的保守最大值；
 * 缺 token 用量时按 `15¢/call` 估算）。
 */
export function estimatePersonContactChunkCostCents(args: {
  readonly usage?: TokenUsageLike & { readonly costUsd?: number };
  readonly model?: string;
  readonly callCount?: number;
  readonly env?: NodeJS.ProcessEnv;
}): number {
  const explicitCents =
    typeof args.usage?.costUsd === 'number' &&
    Number.isFinite(args.usage.costUsd) &&
    args.usage.costUsd > 0
      ? args.usage.costUsd * 100
      : 0;
  const inputTokens = Math.max(0, args.usage?.inputTokens ?? 0);
  const outputTokens = Math.max(0, args.usage?.outputTokens ?? 0);
  if (inputTokens + outputTokens > 0) {
    const cached = Math.max(0, Math.min(inputTokens, args.usage?.cachedInputTokens ?? 0));
    const uncachedInput = inputTokens - cached;
    const modelKey =
      (args.model ?? args.usage?.model ?? '').trim().toLowerCase().split('/').pop() ?? '';
    const vendorRate =
      PERSON_CONTACT_VENDOR_USD_PER_MTOK[modelKey] ?? DEFAULT_PERSON_CONTACT_VENDOR_RATE;
    const vendorCents =
      (uncachedInput * vendorRate.input +
        cached * vendorRate.cachedInput +
        outputTokens * vendorRate.output) /
      10_000;
    const gatewayMicrousd = microusdFromTokens(args.usage, { model: args.model, env: args.env });
    const gatewayCents =
      gatewayMicrousd !== null && gatewayMicrousd > 0 ? gatewayMicrousd / 10_000 : 0;
    return Math.max(explicitCents, vendorCents, gatewayCents);
  }
  if (explicitCents > 0) return explicitCents;
  const calls =
    typeof args.callCount === 'number' && Number.isFinite(args.callCount) && args.callCount > 0
      ? Math.trunc(args.callCount)
      : 1;
  return calls * PERSON_CONTACT_MODEL_MAX_COST_CENTS_PER_CHUNK;
}

export function createRunPersonContactModelBudget(opts?: {
  readonly maxChunks?: number;
}): RunPersonContactModelBudget {
  const maxChunks = opts?.maxChunks ?? PERSON_CONTACT_MODEL_MAX_CHUNKS_PER_RUN;
  let reservedChunks = 0;
  let costCents = 0;
  return {
    maxChunks,
    canDispatchChunk: () => reservedChunks < maxChunks,
    tryReserveChunk: () => {
      if (reservedChunks >= maxChunks) return false;
      reservedChunks += 1;
      return true;
    },
    recordCostCents: (cents) => {
      if (Number.isFinite(cents) && cents > 0) costCents += cents;
    },
    syncMinimumUsage: (chunks, cents) => {
      if (Number.isFinite(chunks) && chunks > reservedChunks) {
        reservedChunks = Math.trunc(chunks);
      }
      if (Number.isFinite(cents) && cents > costCents) {
        costCents = cents;
      }
    },
    snapshot: () => ({ reservedChunks, costCents }),
  };
}

interface ProcessRunBudgetEntry {
  readonly budget: RunPersonContactModelBudget;
  lastTouchedAt: number;
}

const processRunBudgets = new Map<string, ProcessRunBudgetEntry>();

/**
 * 进程内按 `(workspaceId, runId)` 共享调用计数（有界 LRU+TTL），
 * 流式 L2 与 run2 在同一 Worker 内共用 120 块上限。
 */
export function getOrCreateProcessRunPersonModelBudget(
  runKey: string,
  opts?: { readonly maxChunks?: number },
): RunPersonContactModelBudget {
  const now = Date.now();
  const existing = processRunBudgets.get(runKey);
  if (existing && now - existing.lastTouchedAt <= PROCESS_RUN_BUDGET_TTL_MS) {
    existing.lastTouchedAt = now;
    return existing.budget;
  }
  if (processRunBudgets.size >= PROCESS_RUN_BUDGET_MAX_ENTRIES) {
    let oldestKey: string | undefined;
    let oldestTs = Number.POSITIVE_INFINITY;
    for (const [k, entry] of processRunBudgets.entries()) {
      if (now - entry.lastTouchedAt > PROCESS_RUN_BUDGET_TTL_MS) {
        processRunBudgets.delete(k);
        continue;
      }
      if (entry.lastTouchedAt < oldestTs) {
        oldestTs = entry.lastTouchedAt;
        oldestKey = k;
      }
    }
    if (processRunBudgets.size >= PROCESS_RUN_BUDGET_MAX_ENTRIES && oldestKey) {
      processRunBudgets.delete(oldestKey);
    }
  }
  const budget = createRunPersonContactModelBudget(opts);
  processRunBudgets.set(runKey, { budget, lastTouchedAt: now });
  return budget;
}

export interface PersistedRunPersonModelUsagePrisma {
  withWorkspace<T>(
    workspaceId: string,
    fn: (tx: {
      discoveryV3Operation: {
        findMany(args: {
          where: { workspaceId: string; runId: string; action: string };
          select: { step: true; usage: true; cost: true; model: true };
        }): Promise<
          Array<{
            step: string;
            usage: unknown;
            cost: unknown;
            model: string | null;
          }>
        >;
      };
    }) => Promise<T>,
  ): Promise<T>;
}

function estimatePersistedOperationCostCents(
  row: { readonly usage: unknown; readonly cost: unknown; readonly model: string | null },
  env?: NodeJS.ProcessEnv,
): number {
  const usageRec =
    row.usage && typeof row.usage === 'object' && !Array.isArray(row.usage)
      ? (row.usage as Record<string, unknown>)
      : undefined;
  const costRec =
    row.cost && typeof row.cost === 'object' && !Array.isArray(row.cost)
      ? (row.cost as Record<string, unknown>)
      : undefined;
  const amountMicros =
    typeof costRec?.amountMicros === 'number' && Number.isFinite(costRec.amountMicros)
      ? costRec.amountMicros
      : undefined;
  const explicitCostUsd =
    amountMicros !== undefined && amountMicros > 0 ? amountMicros / 1_000_000 : undefined;
  const inputTokens =
    typeof usageRec?.inputTokens === 'number' && Number.isFinite(usageRec.inputTokens)
      ? usageRec.inputTokens
      : undefined;
  const outputTokens =
    typeof usageRec?.outputTokens === 'number' && Number.isFinite(usageRec.outputTokens)
      ? usageRec.outputTokens
      : undefined;
  const cachedInputTokens =
    typeof usageRec?.cachedInputTokens === 'number' && Number.isFinite(usageRec.cachedInputTokens)
      ? usageRec.cachedInputTokens
      : undefined;
  return estimatePersonContactChunkCostCents({
    usage: {
      ...(inputTokens !== undefined ? { inputTokens } : {}),
      ...(outputTokens !== undefined ? { outputTokens } : {}),
      ...(cachedInputTokens !== undefined ? { cachedInputTokens } : {}),
      ...(explicitCostUsd !== undefined ? { costUsd: explicitCostUsd } : {}),
    },
    model: row.model ?? undefined,
    callCount: 1,
    env,
  });
}

/**
 * M6：为流式 L2 / run2 / 批处理发现解析与持久化账本（`discovery_v3_operation`）同步的单次运行预算。
 * - 同进程并发活动共用同一内存实例（原子预留，防并发超发）；
 * - 跨活动与 Worker 重启时从 `discovery_v3_operation` 同步同 `(workspaceId, runId)` 已消费块数与保守费用下界，
 *   确保所有运行入口严格受同一 120 块 / 1,500¢ 上限约束。
 */
export async function resolveRunPersonContactModelBudget(args: {
  readonly prisma: PersistedRunPersonModelUsagePrisma;
  readonly workspaceId: string;
  readonly runId: string;
  readonly maxChunks?: number;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<RunPersonContactModelBudget> {
  const runKey = `${args.workspaceId}:${args.runId}`;
  const budget = getOrCreateProcessRunPersonModelBudget(runKey, {
    maxChunks: args.maxChunks,
  });
  if (!personContactModelExtractEnabled(args.env)) {
    return budget;
  }
  try {
    const rows = await args.prisma.withWorkspace(args.workspaceId, (tx) =>
      tx.discoveryV3Operation.findMany({
        where: {
          workspaceId: args.workspaceId,
          runId: args.runId,
          action: PAGE_PERSON_CONTACTS_EXTRACT_TASK_ID,
        },
        select: { step: true, usage: true, cost: true, model: true },
      }),
    );
    if (rows.length > 0) {
      const uniqueSteps = new Set<string>();
      let totalCostCents = 0;
      for (const row of rows) {
        uniqueSteps.add(row.step);
        totalCostCents += estimatePersistedOperationCostCents(row, args.env);
      }
      budget.syncMinimumUsage(uniqueSteps.size, totalCostCents);
    }
  } catch (err) {
    if (isExecutionControlError(err)) throw err;
    console.error(
      JSON.stringify({
        event: 'person_contact_model_run_budget_sync_error',
        errorName: err instanceof Error ? err.name : 'UnknownError',
      }),
    );
  }
  return budget;
}

export function createCompanyPersonContactModelBudget(opts?: {
  readonly runBudget?: RunPersonContactModelBudget;
  readonly maxChunks?: number;
  readonly maxPages?: number;
}): CompanyPersonContactModelBudget {
  const maxChunks = opts?.maxChunks ?? PERSON_CONTACT_MODEL_MAX_CHUNKS_PER_COMPANY;
  const maxPages = opts?.maxPages ?? PERSON_CONTACT_MODEL_MAX_PAGES_PER_COMPANY;
  const runBudget = opts?.runBudget;
  let reservedPages = 0;
  let reservedChunks = 0;
  let costCents = 0;

  const hasChunkRoom = () =>
    reservedChunks < maxChunks &&
    (!runBudget || runBudget.canDispatchChunk());

  return {
    maxChunks,
    maxPages,
    canStartPage: () => reservedPages < maxPages && hasChunkRoom(),
    tryReservePage: () => {
      if (reservedPages >= maxPages || !hasChunkRoom()) return false;
      reservedPages += 1;
      return true;
    },
    canContinueWaves: () => hasChunkRoom(),
    tryReserveChunk: () => {
      if (reservedChunks >= maxChunks) return false;
      if (runBudget && !runBudget.tryReserveChunk()) return false;
      reservedChunks += 1;
      return true;
    },
    recordCostCents: (cents) => {
      if (Number.isFinite(cents) && cents > 0) {
        costCents += cents;
        runBudget?.recordCostCents(cents);
      }
    },
    snapshot: () => ({ reservedPages, reservedChunks, costCents }),
  };
}

export function isRealTenantCompanyContext(ctx: ExecutionContext | undefined): boolean {
  if (!ctx) return false;
  if (!ctx.workspaceId || ctx.workspaceId === PLATFORM_WORKSPACE) return false;
  if (!UUID_LIKE_RE.test(ctx.workspaceId)) return false;
  return Boolean(ctx.artifactSubject?.subjectType === 'company' && ctx.artifactSubject.subjectId);
}

function hasUnassignedNonFooterPhoneOrIm(
  chunked: PageChunkingResult,
  ruleResult: StructuredHtmlExtractionResult,
): boolean {
  const whitelistedPhoneTail7 = new Set<string>();
  const whitelistedImValues = new Set<string>();
  const whitelistedImTail7 = new Set<string>();

  for (const ch of ruleResult.companyChannels) {
    if (ch.channel === 'phone' && isWhitelistedCompanyPhoneContext(ch.phoneSourceContext)) {
      const d = normDigits(ch.value);
      if (d.length >= 7) whitelistedPhoneTail7.add(d.slice(-7));
    } else if (isCompanyImChannelKind(ch.channel)) {
      if (isVerifiedCorporateMessagingContext(ch.messagingSourceContext)) {
        whitelistedImValues.add(ch.value.toLowerCase());
        const d = normDigits(ch.value);
        if (d.length >= 7) whitelistedImTail7.add(d.slice(-7));
      } else {
        // 规则抽取器在非白名单位置（generic_page_text / unknown）发现了 IM 信号 -> 必须交模型判断归属
        return true;
      }
    }
  }
  for (const pn of ruleResult.publishedNumbers ?? []) {
    if (pn.channel === 'phone') continue;
    if (
      pn.attributionScope === 'COMPANY_HOTLINE' &&
      isVerifiedCorporateMessagingContext(pn.messagingSourceContext)
    ) {
      whitelistedImValues.add(pn.value.toLowerCase());
      const d = normDigits(pn.value);
      if (d.length >= 7) whitelistedImTail7.add(d.slice(-7));
    } else {
      return true;
    }
  }

  for (const block of chunked.atomicBlocks) {
    if (block.isDocumentFooter || block.blockKind === 'footer_block') continue;
    if (block.signalSummary.hasExtOnly) return true;

    if (block.signalSummary.hasPhoneOrExt) {
      for (const line of block.verbatimText.split('\n')) {
        if (!line) continue;
        PHONE_CANDIDATE_SCAN_RE.lastIndex = 0;
        let m: RegExpExecArray | null;
        while ((m = PHONE_CANDIDATE_SCAN_RE.exec(line)) !== null) {
          const prefix = line.slice(Math.max(0, m.index - 40), m.index);
          if (hasFaxPhoneLabel(prefix) && !/(?:tel|phone|whats\s*app)\s*[/&+]\s*fax/iu.test(prefix)) {
            continue;
          }
          const digits = normDigits(m[0]);
          if (digits.length < 7 || digits.length > 15) continue;
          if (!whitelistedPhoneTail7.has(digits.slice(-7))) {
            return true;
          }
        }
      }
    }

    if (block.signalSummary.hasWhatsappOrIm) {
      const lower = block.verbatimText.toLowerCase();
      const digits = normDigits(block.verbatimText);
      const alreadyWhitelisted =
        [...whitelistedImValues].some((v) => v.length >= 4 && lower.includes(v.replace(/^(?:line|wechat|kakao):/u, ''))) ||
        [...whitelistedImTail7].some((t7) => digits.includes(t7));
      if (!alreadyWhitelisted) {
        return true;
      }
    }
  }

  return false;
}

const FOOTER_PERSON_CONTACT_CUE_RE =
  /(?:(?<![\p{L}\p{N}_])(?:ihr(?:e)?\s+ansprechpartner(?:in)?|ansprechpartner(?:in)?|kontaktperson|contact\s+person|your\s+contact|personne\s+de\s+contact|persona\s+de\s+contacto)(?![\p{L}\p{N}_])|(?<![\p{L}\p{N}_])(?:herrn?|frau|mr\.?|ms\.?|mrs\.?|dr\.?|prof\.?|dipl\.-?ing\.?|monsieur|madame|anh|ch[ịi]|ông|bà)\s+\p{Lu}[\p{L}'’-]{1,24}|(?:คุณ|นาย|นางสาว|นาง)\s*[\u0E00-\u0E7F]{2,20})/iu;

const FOOTER_PURE_CORPORATE_ONLY_RE =
  /(?:siret|siren|handelsregister|hrb|hra|ust-?id|vat\s*(?:id|no)|all\s+rights\s+reserved)/iu;

function hasFooterPersonContactPhoneOrIm(chunked: PageChunkingResult): boolean {
  for (const block of chunked.atomicBlocks) {
    if (!block.isDocumentFooter && block.blockKind !== 'footer_block') continue;
    if (!block.signalSummary.hasPhoneOrExt && !block.signalSummary.hasWhatsappOrIm) continue;
    const text = block.verbatimText;
    if (FOOTER_PERSON_CONTACT_CUE_RE.test(text)) {
      // 若页脚块包含显式联系人标题/敬称+姓名且有电话或 IM，必须交给模型判归属（即使纯规则漏抓）
      if (
        !FOOTER_PURE_CORPORATE_ONLY_RE.test(text) ||
        /(?:ansprechpartner|contact\s+person|\b(?:herrn?|frau|mr\.?|ms\.?|mrs\.?)\s+\p{Lu})/iu.test(text)
      ) {
        return true;
      }
    }
  }
  return false;
}

const MULTI_PERSON_CORP_SITE_RE =
  /\b(?:gmbh|mbh|ag|kg|ohg|inc\.?|ltd\.?|limited|llc|llp|plc|corp\.?|corporation|s\.r\.l\.?|s\.p\.a\.?|s\.a\.r\.l\.?|sarl|s\.a\.s\.?(?!u)|ltda\.?|sp\.?\s*z\s*o\.?o\.?|s\.r\.o\.?)\b/iu;

const SITE_LEGAL_TEMPLATE_PLACEHOLDER_RE =
  /(?<![\p{L}\p{N}_])(?:pr[ée]sident(?:e)?|g[ée]rant(?:e)?|entrepreneur\s+individuel|auto[- ]?entrepreneur|directeur(?:\s+g[ée]n[ée]ral)?|repr[ée]sentant\s+l[ée]gal|sasu?|sarl|eurl|e\.?\s?i\.?|s\.?a\.?)(?:\s*\/\s*(?:pr[ée]sident(?:e)?|g[ée]rant(?:e)?|entrepreneur\s+individuel|auto[- ]?entrepreneur|directeur(?:\s+g[ée]n[ée]ral)?|repr[ée]sentant\s+l[ée]gal|sasu?|sarl|eurl|e\.?\s?i\.?|s\.?a\.?))+(?![\p{L}\p{N}_])/giu;

const NON_PERSONAL_BRAND_STEM_RE =
  /(?:gmbh|sarl|sas|corp|inc|ltd|llc|group|groupe|holding|invest|agency|agence|studio|atelier|hotel|clinic|hospital|school|university|solutions|services|systems|industries|trading|logistics|consulting|tech|maschinen|bau|werk|handel|immobilier|realty)/iu;

function extractCandidateNaturalPersonName(raw: string, domainStem: string): string | null {
  const name = raw.normalize('NFKC').replace(/\s+/gu, ' ').trim();
  if (!name || name.length < 3 || name.length > 60) return null;
  if (MULTI_PERSON_CORP_SITE_RE.test(name)) return null;
  if (isRejectedNonPersonEntity(name, { hasGivenName: true })) return null;
  const looksLikeNaturalPerson =
    hasWhitelistPersonNameEvidence(name) ||
    isBroadThaiPersonName(name) ||
    isBroadVietnamesePersonName(name) ||
    isBroadEastAsianPersonName(name);
  if (looksLikeNaturalPerson) return name;

  if (domainStem.length >= 6 && !isRejectedNonPersonEntity(name, { hasGivenName: false })) {
    const toks = name.split(/\s+/u).filter(Boolean);
    if (
      toks.length >= 2 &&
      toks.length <= 3 &&
      toks.every(
        (t) =>
          /^\p{Lu}[\p{Ll}'’-]{1,24}$/u.test(t) &&
          !/^(?:visit|discover|explore|welcome|about|contact|home|shop|store|official|news|media|blog|team|staff|group|studio|agency|office|city|town|county|state|world|global|national|digital|online)$/iu.test(
            t,
          ),
      )
    ) {
      const compact = name
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/gu, '')
        .toLowerCase()
        .replace(/[^a-z0-9]/gu, '');
      if (compact.length >= 6 && (domainStem === compact || domainStem.includes(compact))) {
        return name;
      }
    }
  }
  return null;
}

function personNameMatchesStemOrHandle(personName: string, targetCompact: string): boolean {
  if (!targetCompact || targetCompact.length < 4) return false;
  const folded = personName
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase();
  const compact = folded.replace(/[^a-z0-9]/gu, '');
  if (compact.length >= 4 && (targetCompact === compact || targetCompact.includes(compact))) {
    return true;
  }
  const toks = folded.split(/[^a-z0-9]+/u).filter((t) => t.length >= 2);
  if (toks.length >= 2) {
    for (let i = 0; i < toks.length; i += 1) {
      for (let j = 0; j < toks.length; j += 1) {
        if (i === j) continue;
        const a = toks[i]!;
        const b = toks[j]!;
        if (b.length >= 4) {
          const initCombo = `${a[0]!}${b}`;
          if (targetCompact === initCombo || targetCompact.startsWith(initCombo)) return true;
        }
        if (a.length >= 3 && b.length >= 4) {
          const fullCombo = `${a}${b}`;
          if (targetCompact === fullCombo || targetCompact.startsWith(fullCombo)) return true;
        }
      }
    }
  }
  return false;
}

function isEponymousPersonalBrandSite(
  companyName?: string | null,
  companyDomain?: string | null,
  pageUrl?: string,
  chunked?: PageChunkingResult,
): boolean {
  const domainStem = (companyDomain ?? '')
    .toLowerCase()
    .replace(/^www\./u, '')
    .split('.')[0]
    ?.replace(/[^a-z0-9]/gu, '') ?? '';
  const urlStem = (() => {
    if (!pageUrl) return '';
    try {
      return new URL(pageUrl).hostname
        .toLowerCase()
        .replace(/^www\./u, '')
        .split('.')[0]
        ?.replace(/[^a-z0-9]/gu, '') ?? '';
    } catch {
      return '';
    }
  })();
  const stem = domainStem || urlStem;

  // 1) 显式 companyName 为自然人姓名（含 `Name - Tagline` 形式）
  if (companyName) {
    const leadName = companyName.split(/\s*(?:\||—|–|\s-\s)\s*/u, 1)[0] ?? companyName;
    const validName =
      extractCandidateNaturalPersonName(companyName, stem) ??
      extractCandidateNaturalPersonName(leadName, stem);
    if (validName) {
      if (!stem) return true;
      if (personNameMatchesStemOrHandle(validName, stem)) return true;
      const nameTokens = validName
        .normalize('NFKD')
        .replace(/[\u0300-\u036f]/gu, '')
        .toLowerCase()
        .split(/[^a-z0-9]+/u)
        .filter((t) => t.length >= 3);
      if (nameTokens.some((t) => stem.includes(t))) return true;
    }
  }

  // 2) 未传 companyName（或站名未直出）时，检查页脚版权声明 `© <年份?> <自然人姓名>` 是否与域名词干或页脚社媒句柄一致
  //    （忽略法国法定信息页模板中未删去的 `Président / Gérant / Entrepreneur individuel` 等斜杠占位词）
  if (chunked) {
    for (const b of chunked.atomicBlocks) {
      if (!b.isDocumentFooter && b.blockKind !== 'footer_block') continue;
      for (const rawLine of b.verbatimText.split(/\r?\n/u)) {
        const ln = rawLine.trim();
        if (!ln || !/(?:©|copyright)/iu.test(ln)) continue;
        const cleanedLn = ln.replace(SITE_LEGAL_TEMPLATE_PLACEHOLDER_RE, ' ');
        if (MULTI_PERSON_CORP_SITE_RE.test(cleanedLn)) continue;
        const m = /(?:©|copyright)\s*(?:\d{4}(?:\s*[-–—]\s*\d{4})?\s*)?([^|\n·•–—]+)/iu.exec(cleanedLn);
        if (!m?.[1]) continue;
        const ownerHead = m[1]
          .replace(/\b(?:all\s+rights\s+reserved|tous\s+droits\s+r[ée]serv[ée]s|urheberrecht|entrepreneur\s+individuel|auto[- ]?entrepreneur|e\.?\s?i\.?|siret\b.*|siren\b.*|rcs\b.*|mentions\s+l[ée]gales\b.*)\b/giu, ' ')
          .replace(/[-–—.,:;()]+/gu, ' ')
          .replace(/\s+/gu, ' ')
          .trim();
        const validOwner = extractCandidateNaturalPersonName(ownerHead, stem);
        if (!validOwner) continue;
        if (
          stem.length >= 4 &&
          !NON_PERSONAL_BRAND_STEM_RE.test(stem) &&
          personNameMatchesStemOrHandle(validOwner, stem)
        ) {
          return true;
        }
        // 页脚同时含 X/Instagram 等社媒链接且句柄就是该版权所有人的全名拼写
        if (b.signalSummary.hasSocial) {
          CONSUMER_SOCIAL_URL_HANDLE_RE.lastIndex = 0;
          let sm: RegExpExecArray | null;
          while ((sm = CONSUMER_SOCIAL_URL_HANDLE_RE.exec(b.verbatimText)) !== null) {
            const compactSlug = (sm[1] ?? '').toLowerCase().replace(/^@+/u, '').replace(/[^a-z0-9]/gu, '');
            if (compactSlug.length >= 7 && personNameMatchesStemOrHandle(validOwner, compactSlug)) {
              return true;
            }
          }
        }
      }
    }
  }
  return false;
}

function hasPersonalSocialCandidateWithoutPhoneOrIm(args: {
  readonly pageUrl: string;
  readonly pageKind?: 'impressum' | 'contact_page' | 'homepage' | 'team_page' | 'directory' | 'other';
  readonly companyName?: string | null;
  readonly companyDomain?: string | null;
  readonly chunked: PageChunkingResult;
  readonly ruleResult: StructuredHtmlExtractionResult;
  readonly personalBrandOnly?: boolean;
}): boolean {
  const domainStem = (args.companyDomain ?? '')
    .toLowerCase()
    .replace(/^www\./u, '')
    .split('.')[0]
    ?.replace(/[^a-z0-9]/gu, '') ?? '';
  const urlStem = (() => {
    try {
      return new URL(args.pageUrl).hostname
        .toLowerCase()
        .replace(/^www\./u, '')
        .split('.')[0]
        ?.replace(/[^a-z0-9]/gu, '') ?? '';
    } catch {
      return '';
    }
  })();
  const brandStem = domainStem || urlStem;
  const companyCompact = (args.companyName ?? '')
    .normalize('NFKD')
    .replace(/[\u0300-\u036f]/gu, '')
    .toLowerCase()
    .replace(/[^a-z0-9]/gu, '');
  const isBrandSlug = (slug: string): boolean => {
    const compact = slug.toLowerCase().replace(/^@+/u, '').replace(/[^a-z0-9]/gu, '');
    if (compact.length < 3) return false;
    if (
      brandStem.length >= 4 &&
      (compact === brandStem ||
        compact.includes(brandStem) ||
        (compact.length >= 5 && brandStem.includes(compact)))
    ) {
      return true;
    }
    if (
      companyCompact.length >= 4 &&
      (compact === companyCompact ||
        compact.includes(companyCompact) ||
        (compact.length >= 5 && companyCompact.includes(compact)))
    ) {
      return true;
    }
    return false;
  };

  let pageHasPersonalCareerProfile = false;
  for (const b of args.chunked.atomicBlocks) {
    if (PERSONAL_CAREER_PROFILE_URL_RE.test(b.verbatimText)) {
      pageHasPersonalCareerProfile = true;
      break;
    }
  }

  const isPersonalBrand = isEponymousPersonalBrandSite(
    args.companyName,
    args.companyDomain,
    args.pageUrl,
    args.chunked,
  );
  if (args.personalBrandOnly && !isPersonalBrand) {
    return false;
  }

  for (const b of args.chunked.atomicBlocks) {
    const isFooterBlock = b.isDocumentFooter || b.blockKind === 'footer_block';
    if (isFooterBlock && !isPersonalBrand) continue;
    // 1) 作者简介 / 员工介绍里的纯文本社媒 `@handle`（如 "find him on Twitter and Instagram @handle"）
    if (!isFooterBlock && PROSE_BIO_SOCIAL_HANDLE_RE.test(b.verbatimText)) {
      return true;
    }
    // 2) 非页脚块中出现非品牌消费类社媒链接（或个人品牌站页脚中出现与个人品牌同名的 X/Instagram 等），且具人名/团队上下文
    if (b.signalSummary.hasSocial) {
      CONSUMER_SOCIAL_URL_HANDLE_RE.lastIndex = 0;
      let m: RegExpExecArray | null;
      let hasCandidateConsumerSocial = false;
      while ((m = CONSUMER_SOCIAL_URL_HANDLE_RE.exec(b.verbatimText)) !== null) {
        const slug = m[1] ?? '';
        if (!slug || /^(?:intent|sharer|share|home|search|watch|reel|groups|pages|profile\.php)$/iu.test(slug)) {
          continue;
        }
        if (isPersonalBrand || !isBrandSlug(slug)) {
          hasCandidateConsumerSocial = true;
          break;
        }
      }
      if (hasCandidateConsumerSocial) {
        if (isPersonalBrand) return true;
        const plainLetters = b.verbatimText
          .replace(/<[^>]+>/gu, ' ')
          .replace(/\[[^\]]+\]/gu, ' ')
          .replace(/[^\p{L}]+/gu, '').length;
        if (
          plainLetters >= 40 ||
          pageHasPersonalCareerProfile ||
          args.pageKind === 'team_page' ||
          args.ruleResult.people.length >= 1
        ) {
          return true;
        }
      }
    }
  }
  return false;
}

/**
 * 纯确定性按需触发门控（设计 §1.3：4 项前置硬门槛 + 必选信号 + 触发子条件，2026-12-10 补齐作者/个人社媒无电话页触发）。
 */
export function shouldTriggerPersonContactModel(args: {
  readonly pageUrl: string;
  readonly pageKind?: 'impressum' | 'contact_page' | 'homepage' | 'team_page' | 'directory' | 'other';
  readonly companyName?: string | null;
  readonly companyDomain?: string | null;
  readonly chunked: PageChunkingResult;
  readonly ruleResult: StructuredHtmlExtractionResult;
  readonly existingKnownPeopleCount?: number;
  readonly hasGateway: boolean;
  readonly ctx?: ExecutionContext;
  readonly companyBudget?: CompanyPersonContactModelBudget;
  readonly runBudget?: RunPersonContactModelBudget;
  readonly remainingSourceMs?: () => number;
  readonly env?: NodeJS.ProcessEnv;
  /** 离线评测/测试专用：跳过租户 UUID 与网关实例检查（生产调用绝不传 true）。 */
  readonly skipTenantContextCheckForOfflineEval?: boolean;
}): PersonContactModelTriggerDecision {
  // 前置硬门槛 1：功能开关
  if (!personContactModelExtractEnabled(args.env)) {
    return { trigger: false, reason: 'flag_off' };
  }

  // 前置硬门槛 2：真实租户 UUID + company artifactSubject + 网关实例
  if (!args.skipTenantContextCheckForOfflineEval) {
    if (!args.hasGateway || !isRealTenantCompanyContext(args.ctx)) {
      return { trigger: false, reason: 'missing_tenant_context' };
    }
  }

  // 前置硬门槛 3：预算、来源时钟到点信号与剩余来源时钟检查（>= 25,000ms）
  if (
    isSourceClockDeadlineAbort(args.ctx?.signal) ||
    (args.companyBudget && !args.companyBudget.canStartPage()) ||
    (args.runBudget && !args.runBudget.canDispatchChunk()) ||
    (args.remainingSourceMs !== undefined &&
      args.remainingSourceMs() < PERSON_CONTACT_MODEL_MIN_REMAINING_SOURCE_MS)
  ) {
    return { trigger: false, reason: 'budget_exhausted' };
  }

  // 前置硬门槛 4：非空原子候选块
  if (args.chunked.atomicBlocks.length === 0) {
    return { trigger: false, reason: 'no_phone_or_im_signal' };
  }

  // 基础信号：页面存在电话/分机或 WhatsApp/IM 信号；若无，则检查是否存在待归属的个人/作者简介社媒候选（如 052 / dev4_052）
  const hasPhoneOrImSignal = args.chunked.atomicBlocks.some(
    (b) => b.signalSummary.hasPhoneOrExt || b.signalSummary.hasWhatsappOrIm,
  );
  if (!hasPhoneOrImSignal) {
    if (
      hasPersonalSocialCandidateWithoutPhoneOrIm({
        pageUrl: args.pageUrl,
        pageKind: args.pageKind,
        companyName: args.companyName,
        companyDomain: args.companyDomain,
        chunked: args.chunked,
        ruleResult: args.ruleResult,
      })
    ) {
      return { trigger: true, reason: 'personal_social_candidate' };
    }
    return { trigger: false, reason: 'no_phone_or_im_signal' };
  }

  // 子条件 A：存在未归属白名单的号码/IM，或规则抽取器在人名上发现了待方式 A 确认的电话/IM 线索
  const ruleHasCandidatePersonPhoneOrIm = args.ruleResult.people.some((p) =>
    Boolean(
      p.phone ||
        p.additionalPhones?.length ||
        p.whatsapp ||
        p.additionalPoints?.some((pt) => PERSONAL_IM_OR_NON_CAREER_TYPES.has(pt.type)),
    ),
  );
  const ruleHasPersonalOrAmbiguousSignals =
    (args.ruleResult.personalOrDroppedPhoneE164s?.length ?? 0) > 0 ||
    (args.ruleResult.personalOrAmbiguousWhatsapps?.length ?? 0) > 0 ||
    (args.ruleResult.personalOrAmbiguousImValues?.length ?? 0) > 0;

  if (
    ruleHasCandidatePersonPhoneOrIm ||
    ruleHasPersonalOrAmbiguousSignals ||
    hasUnassignedNonFooterPhoneOrIm(args.chunked, args.ruleResult) ||
    hasFooterPersonContactPhoneOrIm(args.chunked)
  ) {
    return { trigger: true, reason: 'unassigned_or_unconfirmed_phone_im' };
  }

  // 子条件 B：规则/法定代表人找到至少 1 名具名人员，且有人缺少电话
  const rulePeopleMissingPhone =
    args.ruleResult.people.length >= 1 && args.ruleResult.people.some((p) => !p.phone);
  if (rulePeopleMissingPhone || (args.existingKnownPeopleCount ?? 0) >= 1) {
    return { trigger: true, reason: 'rule_person_missing_phone' };
  }

  // 子条件 C：多行联系表格（>= 2 行含联系信号的 table_row）
  const contactTableRows = args.chunked.atomicBlocks.filter(
    (b) =>
      b.blockKind === 'table_row' &&
      (b.signalSummary.hasPhoneOrExt || b.signalSummary.hasEmail || b.signalSummary.hasWhatsappOrIm),
  ).length;
  if (contactTableRows >= 2) {
    return { trigger: true, reason: 'multi_row_contact_table' };
  }

  // 子条件 D：非拉丁语种团队/联系页
  const nonFooterText = args.chunked.atomicBlocks
    .filter((b) => !b.isDocumentFooter && b.blockKind !== 'footer_block')
    .map((b) => b.verbatimText)
    .join('\n');
  if (
    NON_LATIN_PERSON_SCRIPT_RE.test(nonFooterText) &&
    (args.pageKind === 'team_page' ||
      args.pageKind === 'contact_page' ||
      TEAM_OR_CONTACT_URL_RE.test(args.pageUrl) ||
      MULTILINGUAL_PERSON_CUE_RE.test(nonFooterText))
  ) {
    return { trigger: true, reason: 'non_latin_team_or_contact_page' };
  }

  // 个人品牌站（即使页面因 SIRET/托管商电话等触发了白名单号码信号），页脚仍含本人消费类社媒时交给模型归属
  if (
    hasPersonalSocialCandidateWithoutPhoneOrIm({
      pageUrl: args.pageUrl,
      pageKind: args.pageKind,
      companyName: args.companyName,
      companyDomain: args.companyDomain,
      chunked: args.chunked,
      ruleResult: args.ruleResult,
      personalBrandOnly: true,
    })
  ) {
    return { trigger: true, reason: 'personal_social_candidate' };
  }

  return { trigger: false, reason: 'all_signals_whitelisted_company' };
}

/**
 * 判断 AbortSignal 是否因单源执行时钟（ContactSourceClock）到点而中止（TimeoutError），
 * 与 Temporal 活动取消或控制错误中止严格区分。
 */
export function isSourceClockDeadlineAbort(signal: AbortSignal | undefined): boolean {
  if (!signal?.aborted) return false;
  const reason = signal.reason;
  return (
    typeof reason === 'object' &&
    reason !== null &&
    'name' in reason &&
    (reason as { name?: unknown }).name === 'TimeoutError'
  );
}

function canonicalizeMemoUrl(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    u.hash = '';
    return u.href;
  } catch {
    return rawUrl.trim();
  }
}

/**
 * S5：单飞去重键改用规范化切块文本哈希（免疫网页内随机 CSRF token / 时间戳 / 非正文脚本波动）。
 */
export function buildPageContactMemoKey(
  pageUrl: string,
  chunkedOrHtml: PageChunkingResult | string,
): string {
  const normalizedMaterial =
    typeof chunkedOrHtml === 'string'
      ? chunkedOrHtml
          .replace(/<script\b[^>]*>[\s\S]*?<\/script[^>]*>/giu, ' ')
          .replace(/<style\b[^>]*>[\s\S]*?<\/style[^>]*>/giu, ' ')
          .replace(/<!--[\s\S]*?--!?>/gu, ' ')
          .replace(/\s+/gu, ' ')
          .trim()
      : chunkedOrHtml.modelChunks.length > 0
        ? chunkedOrHtml.modelChunks.map((c) => c.promptChunkText).join('\n\0')
        : chunkedOrHtml.atomicBlocks.map((b) => b.verbatimText).join('\n\0');
  const hash = createHash('sha256').update(normalizedMaterial, 'utf8').digest('hex').slice(0, 24);
  return `${canonicalizeMemoUrl(pageUrl)}|${hash}`;
}

type ChunkFailureClassification =
  | {
      readonly absorbable: false;
      readonly category: 'control_error';
      readonly reason: string;
    }
  | {
      readonly absorbable: true;
      readonly category: 'model_failure';
      readonly reason: string;
      readonly definitelyUnbilled: boolean;
    }
  | {
      readonly absorbable: true;
      readonly category: 'programming_error';
      readonly reason: string;
      readonly errorName: string;
    };

function classifyChunkFailure(error: unknown): ChunkFailureClassification {
  const unwrapped = unwrapModelExecutionError(error);

  // 先识别已知模型/网关/超时/传输/结构化输出故障（注意 ProviderHttpError 等带自定义字段的子类
  // 在未注册 recoverable 原型时会被 isExecutionControlError fail-closed 判真，必须先于控制错误判断）。
  const settledReason = settledModelFailureReason(error) ?? settledModelFailureReason(unwrapped);
  if (settledReason) {
    return {
      absorbable: true,
      category: 'model_failure',
      reason: settledReason,
      definitelyUnbilled: false,
    };
  }

  const definiteFailure =
    definiteModelFailureCode(error) ?? definiteModelFailureCode(unwrapped);
  if (definiteFailure) {
    return {
      absorbable: true,
      category: 'model_failure',
      reason: definiteFailure,
      definitelyUnbilled: true,
    };
  }

  const isTimeout = (e: unknown): boolean =>
    typeof e === 'object' &&
    e !== null &&
    'name' in e &&
    typeof (e as { name?: unknown }).name === 'string' &&
    ((e as { name: string }).name === 'TimeoutError' || /timeout/iu.test((e as { name: string }).name));
  if (isTimeout(error) || isTimeout(unwrapped)) {
    return {
      absorbable: true,
      category: 'model_failure',
      reason: 'MODEL_ATTEMPT_TIMEOUT',
      definitelyUnbilled: false,
    };
  }

  const httpErr =
    error instanceof ProviderHttpError
      ? error
      : unwrapped instanceof ProviderHttpError
        ? unwrapped
        : null;
  if (
    httpErr &&
    (httpErr.status === 408 ||
      httpErr.status === 429 ||
      (httpErr.status >= 500 && httpErr.status <= 504) ||
      httpErr.status === 524)
  ) {
    return {
      absorbable: true,
      category: 'model_failure',
      reason: `GATEWAY_HTTP_${httpErr.status}`,
      definitelyUnbilled: httpErr.status !== 408 && httpErr.status !== 504 && httpErr.status !== 524,
    };
  }

  const unresolved =
    error instanceof ProviderOutputUnresolvedError
      ? error
      : unwrapped instanceof ProviderOutputUnresolvedError
        ? unwrapped
        : null;
  if (unresolved && (unresolved.cause === undefined || !isExecutionControlError(unresolved.cause))) {
    return {
      absorbable: true,
      category: 'model_failure',
      reason: unresolved.reasonCode,
      definitelyUnbilled: false,
    };
  }

  const transport =
    error instanceof ProviderTransportError
      ? error
      : unwrapped instanceof ProviderTransportError
        ? unwrapped
        : null;
  if (transport && (transport.cause === undefined || !isExecutionControlError(transport.cause))) {
    return {
      absorbable: true,
      category: 'model_failure',
      reason: transport.reasonCode,
      definitelyUnbilled: false,
    };
  }

  const outputErr =
    error instanceof ProviderOutputError
      ? error
      : unwrapped instanceof ProviderOutputError
        ? unwrapped
        : null;
  if (outputErr && (outputErr.cause === undefined || !isExecutionControlError(outputErr.cause))) {
    return {
      absorbable: true,
      category: 'model_failure',
      reason: outputErr.reasonCode || 'PROVIDER_OUTPUT_ERROR',
      definitelyUnbilled: false,
    };
  }

  const isJsRuntimeBug = (e: unknown): boolean =>
    e instanceof TypeError ||
    e instanceof ReferenceError ||
    e instanceof RangeError ||
    e instanceof SyntaxError ||
    e instanceof URIError;

  if (
    !isJsRuntimeBug(error) &&
    !isJsRuntimeBug(unwrapped) &&
    (isExecutionControlError(error) || isExecutionControlError(unwrapped))
  ) {
    return { absorbable: false, category: 'control_error', reason: 'EXECUTION_CONTROL_ERROR' };
  }

  // S2：非网关/传输/超时/结构化输出类的程序错误（如 TypeError / ReferenceError / 核对器 bug），
  // 绝不能伪装成 MODEL_CALL_FAILED 静默降级：归类为 programming_error，单独打无 PII 错误日志并计数。
  const rawName =
    unwrapped instanceof Error
      ? unwrapped.name
      : error instanceof Error
        ? error.name
        : 'UnknownError';
  const safeErrorName = rawName.replace(/[^A-Za-z0-9_.-]/gu, '').slice(0, 48) || 'UnknownError';
  return {
    absorbable: true,
    category: 'programming_error',
    reason: `PROGRAMMING_ERROR:${safeErrorName}`,
    errorName: safeErrorName,
  };
}

function noChunkFallback(
  triggerReason: 'flag_off' | 'unverified_website',
  startedAt: number,
  ruleResult?: StructuredHtmlExtractionResult,
): PageContactExtractionOutcome {
  const fb = ruleResult ? enforceWhitelistFallbackContacts({ ruleResult }) : undefined;
  return {
    mode: 'whitelist_fallback',
    triggerReason,
    people: fb?.people ?? [],
    companyChannels: fb?.companyChannels ?? [],
    publishedNumbers: fb?.publishedNumbers ?? [],
    claimedPersonalPhoneE164s: fb?.claimedPersonalPhoneE164s ?? new Set<string>(),
    claimedPersonalChannelKeys: fb?.claimedPersonalChannelKeys ?? new Set<string>(),
    telemetry: {
      atomicBlocks: 0,
      totalChunks: 0,
      dispatchedChunks: 0,
      succeededChunks: 0,
      truncatedByCap: false,
      truncatedByFailure: false,
      costCents: 0,
      latencyMs: Date.now() - startedAt,
      dropReasons: {},
      programmingErrorCount: 0,
    },
  };
}

async function runPageContactsWithModelGateUncached(
  input: ExtractPageContactsWithModelGateInput,
  precomputedChunked?: PageChunkingResult,
): Promise<PageContactExtractionOutcome> {
  const startedAt = Date.now();
  const flagEnabled = personContactModelExtractEnabled(input.env);
  const ruleResult = extractStructuredChannelsAndPeopleFromHtml({
    html: input.html,
    pageUrl: input.pageUrl,
    companyName: input.companyName,
    companyDomain: input.companyDomain,
    verifiedOrigins: input.verifiedOrigins,
    countryHint: input.countryHint,
    sourceOrigin: input.sourceOrigin,
    pageKind: input.pageKind,
    enforceMessagingWhitelist: !flagEnabled,
  });

  // S6：开关关闭时直接走 5 类 + 悬浮客服组件白名单安全回退，不再白跑切块器。
  if (!flagEnabled) return noChunkFallback('flag_off', startedAt, ruleResult);

  const pageId =
    input.pageId ??
    `p_${createHash('sha256').update(input.pageUrl, 'utf8').digest('hex').slice(0, 10)}`;

  const chunked =
    precomputedChunked ??
    chunkPageHtml({
      pageId,
      pageUrl: input.pageUrl,
      html: input.html,
      ...(input.companyName ? { companyName: input.companyName } : {}),
      ...(input.companyDomain ? { companyDomain: input.companyDomain } : {}),
      ...(input.countryHint ? { countryHint: input.countryHint } : {}),
      sourceOrigin: input.sourceOrigin,
      ...(input.pageKind ? { pageKind: input.pageKind } : {}),
      maxChunkChars: PERSON_CONTACT_MODEL_MAX_CHUNK_CHARS,
      maxBlocksPerChunk: PERSON_CONTACT_MODEL_MAX_BLOCKS_PER_CHUNK,
    });

  const decision = shouldTriggerPersonContactModel({
    pageUrl: input.pageUrl,
    pageKind: input.pageKind,
    companyName: input.companyName,
    companyDomain: input.companyDomain,
    chunked,
    ruleResult,
    existingKnownPeopleCount: input.existingKnownPeopleCount,
    hasGateway: Boolean(input.gateway),
    ctx: input.ctx,
    companyBudget: input.companyBudget,
    runBudget: input.runBudget,
    remainingSourceMs: input.remainingSourceMs,
    env: input.env,
  });

  const buildFallback = (
    triggerReason: PersonContactModelTriggerReason,
    fallbackReason: string | undefined,
    extra?: {
      dispatchedChunks?: number;
      truncatedByCap?: boolean;
      truncatedByFailure?: boolean;
      costCents?: number;
      programmingErrorCount?: number;
    },
  ): PageContactExtractionOutcome => {
    const fb = enforceWhitelistFallbackContacts({ ruleResult });
    const enrichedFallbackPeople = enrichStructuredPeopleTitlesFromHtml(fb.people, input.html, {
      name: input.companyName,
      domain: input.companyDomain,
    });
    return {
      mode: 'whitelist_fallback',
      triggerReason,
      ...(fallbackReason ? { fallbackReason } : {}),
      people: enrichedFallbackPeople,
      companyChannels: fb.companyChannels,
      publishedNumbers: fb.publishedNumbers,
      claimedPersonalPhoneE164s: fb.claimedPersonalPhoneE164s,
      claimedPersonalChannelKeys: fb.claimedPersonalChannelKeys,
      telemetry: {
        atomicBlocks: chunked.atomicBlocks.length,
        totalChunks: chunked.modelChunks.length,
        dispatchedChunks: extra?.dispatchedChunks ?? 0,
        succeededChunks: 0,
        truncatedByCap: extra?.truncatedByCap ?? false,
        truncatedByFailure: extra?.truncatedByFailure ?? false,
        costCents: extra?.costCents ?? 0,
        latencyMs: Date.now() - startedAt,
        dropReasons: {},
        programmingErrorCount: extra?.programmingErrorCount ?? 0,
      },
    };
  };

  if (!decision.trigger || !input.gateway || !input.ctx) {
    const fallbackReason =
      decision.reason === 'budget_exhausted' && isSourceClockDeadlineAbort(input.ctx?.signal)
        ? 'SOURCE_CLOCK_DEADLINE'
        : decision.trigger
          ? 'missing_runtime_deps'
          : undefined;
    return buildFallback(decision.reason, fallbackReason);
  }

  if (input.companyBudget && !input.companyBudget.tryReservePage()) {
    return buildFallback('budget_exhausted', 'company_page_cap_reached');
  }

  const { selected, skipped, truncated: truncatedByPageCap } = selectTopChunksWithinCap(
    chunked.modelChunks,
    PERSON_CONTACT_MODEL_MAX_CHUNKS_PER_PAGE,
  );
  let truncatedByCap = truncatedByPageCap;
  if (selected.length === 0) {
    return buildFallback('no_phone_or_im_signal', undefined);
  }

  const contract = getTask(PAGE_PERSON_CONTACTS_EXTRACT_TASK_ID);
  const systemPrompt = withUntrustedWebContentGuard(
    contract?.description ?? PAGE_PERSON_CONTACTS_EXTRACT_SYSTEM_PROMPT,
  );
  const schema = contract?.outputSchema ?? PAGE_PERSON_CONTACTS_EXTRACT_OUTPUT_SCHEMA;

  const projectionsByChunkIndex = new Map<number, VerifiedPageContactsChunkProjectionData>();
  const failedOrSkippedChunks: ModelCallChunk[] = [...skipped];
  let dispatchedChunks = 0;
  let succeededChunks = 0;
  let pageCostCents = 0;
  let truncatedByFailure = false;
  let lastFailureReason: string | undefined;
  let sourceDeadlineReached = false;
  let programmingErrorCount = 0;

  const recordCharge = (cents: number): void => {
    if (!Number.isFinite(cents) || cents <= 0) return;
    pageCostCents += cents;
    input.companyBudget?.recordCostCents(cents);
    if (!input.companyBudget && input.runBudget) {
      input.runBudget.recordCostCents(cents);
    }
  };

  const dispatchChunk = async (
    chunk: ModelCallChunk,
    waveSignal: AbortSignal | undefined,
  ): Promise<void> => {
    const prompt = buildPagePersonContactsChunkPrompt({
      pageId,
      pageUrl: input.pageUrl,
      ...(input.companyName ? { companyName: input.companyName } : {}),
      ...(input.companyDomain ? { companyDomain: input.companyDomain } : {}),
      ...(input.countryHint ? { countryHint: input.countryHint } : {}),
      sourceOrigin: input.sourceOrigin,
      ...(input.pageKind ? { pageKind: input.pageKind } : {}),
      chunkIndex: chunk.chunkIndex,
      chunkCount: chunked.modelChunks.length,
      promptChunkText: chunk.promptChunkText,
    });

    const invoke = (): Promise<RuntimeStructuredModelResult<VerifiedPageContactsChunkProjectionData>> =>
      executeStructuredTaskWithRuntime<VerifiedPageContactsChunkProjectionData>(
        input.gateway!,
        {
          task: contract?.id ?? PAGE_PERSON_CONTACTS_EXTRACT_TASK_ID,
          prompt,
          system: systemPrompt,
          model: contract?.model,
          reasoningEffort: contract?.reasoningEffort ?? 'low',
          signal: waveSignal,
          schema,
          transformOutput: (rawResult) => {
            const rawTyped = rawResult as ModelResult<RawModelChunkResponse>;
            const projection = buildVerifiedChunkProjection({
              pageUrl: input.pageUrl,
              ...(input.companyName ? { companyName: input.companyName } : {}),
              ...(input.companyDomain ? { companyDomain: input.companyDomain } : {}),
              ...(input.countryHint ? { countryHint: input.countryHint } : {}),
              sourceOrigin: input.sourceOrigin,
              pageKind: input.pageKind,
              pageSwitchboardPhones: chunked.pageSwitchboardPhones,
              chunk,
              response: rawTyped.data,
            });
            return { ...rawTyped, data: projection };
          },
          isTransformedOutput: isVerifiedPageContactsChunkProjectionData,
        },
        {
          ...input.ctx!,
          ...(waveSignal ? { signal: waveSignal } : {}),
          durableResultSchema: PAGE_PERSON_CONTACTS_EXTRACT_PROJECTION_SCHEMA,
        },
        { telemetry: input.runtimeTelemetry },
      );

    try {
      const result = await withL2ContactModelSlot(input.ctx!.workspaceId, invoke, waveSignal);
      const cents = estimatePersonContactChunkCostCents({
        usage: result.usage,
        model: result.model ?? contract?.model,
        callCount: result.callCount,
        env: input.env,
      });
      recordCharge(cents);
      // B1：若此操作来自无明文摘要投影重放（replay_redacted=true），安全退回白名单态，不产出空人员假成功。
      if (result.data.replay_redacted) {
        truncatedByFailure = true;
        lastFailureReason = lastFailureReason ?? 'REPLAY_REDACTED_WHITELIST_FALLBACK';
        failedOrSkippedChunks.push(chunk);
        return;
      }
      projectionsByChunkIndex.set(chunk.chunkIndex, result.data);
      succeededChunks += 1;
    } catch (err) {
      const activityCtx = currentActivityContext();
      // Temporal 活动取消必须立即向上抛出，绝不吸收。
      if (isActivityCancelledError(err) || activityCtx?.cancellationSignal?.aborted) {
        throw err;
      }
      const unwrapped = unwrapModelExecutionError(err);
      // M1：单源时钟（ContactSourceClock）或波次限时到点 -> 视为可吸收超时，
      // 保留已拿到结果，未完成部分按白名单回退，严禁抛异常丢掉整个来源！
      if (
        isSourceClockDeadlineAbort(input.ctx!.signal) ||
        isSourceClockDeadlineAbort(waveSignal) ||
        isContactSourceTimeout(err, input.ctx!.signal) ||
        isContactSourceTimeout(unwrapped, input.ctx!.signal)
      ) {
        recordCharge(PERSON_CONTACT_MODEL_MAX_COST_CENTS_PER_CHUNK);
        sourceDeadlineReached = true;
        truncatedByFailure = true;
        lastFailureReason = 'SOURCE_CLOCK_DEADLINE';
        failedOrSkippedChunks.push(chunk);
        return;
      }
      // 非单源超时的外部中止（如 group.abort 控制错误 / 活动取消信号）继续向上传播。
      if (input.ctx!.signal?.aborted) {
        throw err;
      }
      const failure = classifyChunkFailure(err);
      if (!failure.absorbable) {
        throw err;
      }
      if (failure.category === 'model_failure') {
        if (unwrapped instanceof ProviderOutputError) {
          const failedCents = estimatePersonContactChunkCostCents({
            usage: unwrapped.usage,
            model: unwrapped.model ?? contract?.model,
            callCount: unwrapped.callCount,
            env: input.env,
          });
          recordCharge(failedCents);
        } else if (!failure.definitelyUnbilled) {
          // S8：超时/传输失败等无法确认未计费的失败调用，按 15¢ 保守计入页/公司/运行费用上限。
          recordCharge(PERSON_CONTACT_MODEL_MAX_COST_CENTS_PER_CHUNK);
        }
      } else if (failure.category === 'programming_error') {
        // S2：程序错误单独记录无 PII 错误日志并计数，绝不伪装成 MODEL_CALL_FAILED 静默降级。
        programmingErrorCount += 1;
        console.error(
          JSON.stringify({
            event: 'person_contact_model_programming_error',
            errorName: failure.errorName,
            chunkIndex: chunk.chunkIndex,
            pageKind: input.pageKind ?? 'unknown',
            companySubjectId: input.ctx?.artifactSubject?.subjectId ?? null,
          }),
        );
      }
      truncatedByFailure = true;
      lastFailureReason = failure.reason;
      failedOrSkippedChunks.push(chunk);
    }
  };

  // 按并发=2 的串行波次分发，每波次限时 + 心跳 + 取消检查 + 费用熔断检查
  let wave = 0;
  for (let i = 0; i < selected.length; i += PERSON_CONTACT_MODEL_PAGE_CONCURRENCY) {
    const activityCtx = currentActivityContext();
    throwIfActivityCancelled(activityCtx, 'PERSON_CONTACT_MODEL_CANCELLED');
    if (isSourceClockDeadlineAbort(input.ctx.signal)) {
      for (const rest of selected.slice(i)) {
        failedOrSkippedChunks.push(rest);
      }
      truncatedByFailure = true;
      lastFailureReason = lastFailureReason ?? 'SOURCE_CLOCK_DEADLINE';
      break;
    }
    input.ctx.signal?.throwIfAborted();

    const remBeforeWave = input.remainingSourceMs?.();
    if (
      remBeforeWave !== undefined &&
      remBeforeWave < PERSON_CONTACT_MODEL_MIN_REMAINING_WAVE_MS
    ) {
      for (const rest of selected.slice(i)) {
        failedOrSkippedChunks.push(rest);
      }
      truncatedByFailure = true;
      lastFailureReason = lastFailureReason ?? 'SOURCE_CLOCK_DEADLINE';
      break;
    }

    const waveSlice = selected.slice(i, i + PERSON_CONTACT_MODEL_PAGE_CONCURRENCY);
    const waveToRun: ModelCallChunk[] = [];
    for (const chunk of waveSlice) {
      const reserved = input.companyBudget
        ? input.companyBudget.tryReserveChunk()
        : input.runBudget
          ? input.runBudget.tryReserveChunk()
          : true;
      if (!reserved) {
        failedOrSkippedChunks.push(chunk);
        truncatedByCap = true;
        truncatedByFailure = true;
        continue;
      }
      waveToRun.push(chunk);
    }

    if (waveToRun.length === 0) {
      for (const rest of selected.slice(i + PERSON_CONTACT_MODEL_PAGE_CONCURRENCY)) {
        failedOrSkippedChunks.push(rest);
      }
      truncatedByFailure = true;
      break;
    }

    // M1：每个波次按剩余来源时钟减余量限时，保证留出组装与落库窗口，不拖爆单源时钟。
    let waveSignal: AbortSignal | undefined = input.ctx.signal;
    if (remBeforeWave !== undefined && Number.isFinite(remBeforeWave)) {
      const waveTimeoutMs = Math.max(
        1_000,
        Math.floor(remBeforeWave - PERSON_CONTACT_MODEL_WAVE_DEADLINE_MARGIN_MS),
      );
      const waveTimer = AbortSignal.timeout(waveTimeoutMs);
      waveSignal = input.ctx.signal ? AbortSignal.any([input.ctx.signal, waveTimer]) : waveTimer;
    }

    wave += 1;
    dispatchedChunks += waveToRun.length;
    await Promise.all(waveToRun.map((chunk) => dispatchChunk(chunk, waveSignal)));

    activityCtx?.heartbeat({
      stage: 'person_contact_model',
      wave,
      dispatchedChunks,
      succeededChunks,
    });
    throwIfActivityCancelled(activityCtx, 'PERSON_CONTACT_MODEL_CANCELLED');
    if (sourceDeadlineReached || isSourceClockDeadlineAbort(input.ctx.signal)) {
      for (const rest of selected.slice(i + PERSON_CONTACT_MODEL_PAGE_CONCURRENCY)) {
        failedOrSkippedChunks.push(rest);
      }
      truncatedByFailure = true;
      lastFailureReason = lastFailureReason ?? 'SOURCE_CLOCK_DEADLINE';
      break;
    }
    input.ctx.signal?.throwIfAborted();

    if (
      (input.companyBudget && !input.companyBudget.canContinueWaves()) ||
      (!input.companyBudget && input.runBudget && !input.runBudget.canDispatchChunk())
    ) {
      for (const rest of selected.slice(i + PERSON_CONTACT_MODEL_PAGE_CONCURRENCY)) {
        failedOrSkippedChunks.push(rest);
      }
      if (i + PERSON_CONTACT_MODEL_PAGE_CONCURRENCY < selected.length) {
        truncatedByCap = true;
        truncatedByFailure = true;
        lastFailureReason = lastFailureReason ?? 'wave_chunk_cap_reached';
      }
      break;
    }
  }

  // 全部块失败或无一成功 -> 严格退回 5 类 + 悬浮客服组件白名单安全态（取舍 #3）
  if (succeededChunks === 0) {
    return buildFallback(decision.reason, lastFailureReason ?? 'all_chunks_failed', {
      dispatchedChunks,
      truncatedByCap,
      truncatedByFailure: true,
      costCents: pageCostCents,
      programmingErrorCount,
    });
  }

  const orderedProjections = chunked.modelChunks.map(
    (ch) => projectionsByChunkIndex.get(ch.chunkIndex) ?? null,
  );
  // M2：将规则抽取出的页脚/JSON-LD/Impressum/明确公司标签/悬浮组件公司总机与官方 WhatsApp 透传给核对器，
  // 供 R1 做确定性总机剥离，不依赖模型是否把总机列进 company_items。
  const ruleCompanySwitchboardPhones: string[] = [];
  const ruleCompanyWhitelistedWhatsappsSet = new Set<string>(
    ruleResult.companyWhitelistedWhatsapps ?? [],
  );
  for (const ch of ruleResult.companyChannels) {
    if (ch.channel === 'phone' && !ch.phoneExt && isWhitelistedCompanyPhoneContext(ch.phoneSourceContext)) {
      ruleCompanySwitchboardPhones.push(ch.value);
    } else if (
      ch.channel === 'whatsapp' &&
      isVerifiedCorporateMessagingContext(ch.messagingSourceContext)
    ) {
      ruleCompanyWhitelistedWhatsappsSet.add(ch.value);
    }
  }
  for (const pn of ruleResult.publishedNumbers ?? []) {
    if (
      pn.channel === 'whatsapp' &&
      pn.attributionScope === 'COMPANY_HOTLINE' &&
      isVerifiedCorporateMessagingContext(pn.messagingSourceContext)
    ) {
      ruleCompanyWhitelistedWhatsappsSet.add(pn.value);
    }
  }
  const ruleCompanyWhitelistedWhatsapps = [...ruleCompanyWhitelistedWhatsappsSet];
  const modelVerified = verifyPageModelOutputs({
    pageUrl: input.pageUrl,
    ...(input.companyName ? { companyName: input.companyName } : {}),
    ...(input.companyDomain ? { companyDomain: input.companyDomain } : {}),
    ...(input.countryHint ? { countryHint: input.countryHint } : {}),
    sourceOrigin: input.sourceOrigin,
    pageKind: input.pageKind,
    pageSwitchboardPhones: chunked.pageSwitchboardPhones,
    ruleCompanySwitchboardPhones,
    ruleCompanyWhitelistedWhatsapps,
    ...(ruleResult.companyHotlinePhoneE164s?.length
      ? { ruleCompanyHotlinePhoneE164s: ruleResult.companyHotlinePhoneE164s }
      : {}),
    chunks: chunked.modelChunks,
    chunkProjections: orderedProjections,
  });

  const composed = composeModeAPageContacts({
    pageUrl: input.pageUrl,
    ruleResult,
    modelVerified,
    pageSwitchboardPhones: chunked.pageSwitchboardPhones,
    skippedOrFailedChunks: failedOrSkippedChunks,
    ...(input.countryHint ? { countryHint: input.countryHint } : {}),
  });
  const enrichedPeople = enrichStructuredPeopleTitlesFromHtml(composed.people, input.html, {
    name: input.companyName,
    domain: input.companyDomain,
  });

  return {
    mode: 'model_verified',
    triggerReason: decision.reason,
    ...(truncatedByFailure && lastFailureReason ? { fallbackReason: lastFailureReason } : {}),
    people: enrichedPeople,
    companyChannels: composed.companyChannels,
    publishedNumbers: composed.publishedNumbers,
    claimedPersonalPhoneE164s: composed.claimedPersonalPhoneE164s,
    claimedPersonalChannelKeys: composed.claimedPersonalChannelKeys,
    telemetry: {
      atomicBlocks: chunked.atomicBlocks.length,
      totalChunks: chunked.modelChunks.length,
      dispatchedChunks,
      succeededChunks,
      truncatedByCap,
      truncatedByFailure,
      costCents: pageCostCents,
      latencyMs: Date.now() - startedAt,
      dropReasons: modelVerified.stats.dropReasons,
      programmingErrorCount,
    },
  };
}

/**
 * 协调入口（带同公司内存单飞去重 `pageMemo`）：
 * `public_web` 与 `decision_maker` 并发访问同一 `(canonicalUrl, normalizedChunksSha256)` 时共享同一个在途 Promise，
 * 保证同一页面绝不重复调用第二次模型；单公司执行结束后随栈释放，零跨公司/跨租户缓存。
 */
export function extractPageContactsWithModelGate(
  input: ExtractPageContactsWithModelGateInput,
): Promise<PageContactExtractionOutcome> {
  // Check the source before chunking or looking up a result from a different admission context.
  if (input.sourceOrigin === 'own_website' && input.companyDomain &&
      !isCompanyWebsiteEvidenceUrl(input.pageUrl, input.companyDomain, { verifiedOrigins: input.verifiedOrigins })) {
    return Promise.resolve(noChunkFallback('unverified_website', Date.now()));
  }
  if (!input.pageMemo || !personContactModelExtractEnabled(input.env)) {
    return runPageContactsWithModelGateUncached(input);
  }
  const pageId =
    input.pageId ??
    `p_${createHash('sha256').update(input.pageUrl, 'utf8').digest('hex').slice(0, 10)}`;
  const chunked = chunkPageHtml({
    pageId,
    pageUrl: input.pageUrl,
    html: input.html,
    ...(input.companyName ? { companyName: input.companyName } : {}),
    ...(input.companyDomain ? { companyDomain: input.companyDomain } : {}),
    ...(input.countryHint ? { countryHint: input.countryHint } : {}),
    sourceOrigin: input.sourceOrigin,
    ...(input.pageKind ? { pageKind: input.pageKind } : {}),
    maxChunkChars: PERSON_CONTACT_MODEL_MAX_CHUNK_CHARS,
    maxBlocksPerChunk: PERSON_CONTACT_MODEL_MAX_BLOCKS_PER_CHUNK,
  });
  // The same page may be evaluated before and after origin verification.
  const pageKey = buildPageContactMemoKey(input.pageUrl, chunked);
  const key = input.verifiedOrigins?.length
    ? JSON.stringify([pageKey, [...new Set(input.verifiedOrigins)].sort()])
    : pageKey;
  const existing = input.pageMemo.get(key);
  if (existing) {
    return existing;
  }
  const promise = runPageContactsWithModelGateUncached(input, chunked).catch((err) => {
    input.pageMemo?.delete(key);
    throw err;
  });
  input.pageMemo.set(key, promise);
  return promise;
}
