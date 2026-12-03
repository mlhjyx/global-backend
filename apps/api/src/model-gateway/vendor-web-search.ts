import type { PrismaClient } from '@prisma/client';
import type { AiTaskContract } from '../ai-tasks/task-contract';
import { canonicalDomain } from '../discovery/canonical-domain';
import { isReservedSourcePolicyDomain } from '../discovery/source-policy-scope';
import { ExecutionControlError } from '../execution-limits/execution-control-error';
import {
  durablePageText,
  durableTitle,
  isPersonProfileUrl,
} from '../tools/durable-text';
import { estimateVendorWebSearchReservationMicrousd } from './model-token-cost';
import { isVerifiedVendorWebSearchModel } from './model-transports';
import { boundedWebSearchCount } from './model-usage-boundary';
import type {
  ModelWebCitation,
  ModelWebSearchProvenance,
  ModelWebSource,
  VendorWebSearchCitationTextKind,
  VendorWebSearchConfig,
  VendorWebSearchCountAnomaly,
  VendorWebSearchToolChoice,
} from './types';

export const DEFAULT_VENDOR_WEB_SEARCH_MAX_CALLS = 3;
export const MAX_VENDOR_WEB_SEARCH_CALLS = 10;
export const MAX_VENDOR_WEB_SEARCH_DOMAIN_FILTERS = 100;
export const MAX_VENDOR_WEB_SEARCH_CITATIONS = 64;
export const MAX_VENDOR_WEB_SEARCH_SOURCES = 64;
export const MAX_VENDOR_WEB_SEARCH_CITED_TEXT_CHARS = 600;
export const MAX_VENDOR_WEB_SEARCH_URL_CHARS = 2048;
/**
 * Total UTF-8 + jsonb::text byte budget for `ModelResult.webSearch` (`citations` + `sources`),
 * reserving > 95 KiB inside the 119 KiB typed-projection envelope for business output (R5).
 */
export const MAX_VENDOR_WEB_SEARCH_PROVENANCE_UTF8_BYTES = 24_576;
export const MODEL_VENDOR_WEB_SEARCH_DEFAULT_MAX_CALLS_ENV =
  'MODEL_VENDOR_WEB_SEARCH_DEFAULT_MAX_CALLS';

export const SUSPENDED_SOURCE_DOMAINS_READER = Symbol(
  'SUSPENDED_SOURCE_DOMAINS_READER',
);

export type SuspendedSourceDomainsReader = () => Promise<readonly string[]>;

export type VendorWebSearchTransport =
  | 'openai-responses'
  | 'anthropic-messages';

export type VendorWebSearchErrorCode =
  | 'VENDOR_WEB_SEARCH_TASK_NOT_ALLOWLISTED_INVALID'
  | 'VENDOR_WEB_SEARCH_TASK_DATA_CLASS_INVALID'
  | 'VENDOR_WEB_SEARCH_CONFIG_INVALID'
  | 'VENDOR_WEB_SEARCH_MODEL_UNSUPPORTED_INVALID'
  | 'VENDOR_WEB_SEARCH_PROMPT_PRIVACY_INVALID'
  | 'VENDOR_WEB_SEARCH_DOMAIN_FILTER_INVALID'
  | 'VENDOR_WEB_SEARCH_CONTEXT_CALLER_SUPPLIED_INVALID'
  | 'VENDOR_WEB_SEARCH_SOURCE_POLICY_UNAVAILABLE';

export class VendorWebSearchError extends ExecutionControlError {
  constructor(code: VendorWebSearchErrorCode, detail?: string) {
    super(code);
    this.name = 'VendorWebSearchError';
    if (detail) {
      this.message = `${code}: ${detail}`;
    }
  }
}

export const FORBIDDEN_VENDOR_WEB_SEARCH_TASK_PREFIXES = Object.freeze([
  'seller_document.',
  'company_understanding.',
  'contact.',
  'outreach.',
  'engage.',
] as const);

export interface ResolvedVendorWebSearchConfig {
  readonly maxSearches: number;
  readonly toolChoice: VendorWebSearchToolChoice;
  readonly allowedDomains?: readonly string[];
  readonly blockedDomains?: readonly string[];
}

export interface VendorWebSearchDomainPolicy {
  /**
   * Canonical bare-domain allowlist when configured by the caller.
   * - `undefined`: no allowlist configured (all non-blocked public domains allowed).
   * - `readonly string[]`: only matching hosts/subdomains are allowed (`[]` allows nothing).
   */
  readonly allowedDomains?: readonly string[];
  /** Canonical bare-domain blocklist (caller `blockedDomains` + `source_policy` `SUSPENDED` domains). */
  readonly blockedDomains?: readonly string[];
}

export interface ResolvedVendorWebSearchDomainFilters {
  readonly allowedDomains?: readonly string[];
  readonly blockedDomains?: readonly string[];
  /** Effective domain policy passed to response parsers for both citations and sources (R4). */
  readonly responseDomainPolicy: VendorWebSearchDomainPolicy;
}

const ALLOWED_CALLER_CONFIG_KEYS = new Set([
  'maxSearches',
  'toolChoice',
  'allowedDomains',
  'blockedDomains',
]);

const TRACKING_QUERY_PARAMS = new Set([
  'utm_source',
  'utm_medium',
  'utm_campaign',
  'utm_term',
  'utm_content',
  'utm_id',
  'gclid',
  'fbclid',
  'msclkid',
  'mc_cid',
  'mc_eid',
]);

const SENSITIVE_QUERY_PARAM_KEY_RE =
  /^(?:e[-_]?mail|mail|phone|tel|telefon|mobile|whatsapp|token|access[-_]?token|api[-_]?key|secret|password|passwd|auth|session|ssn)$/iu;

const EMAIL_RE = /\b[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,24}\b/iu;
const EMAIL_GLOBAL_RE =
  /\b[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,24}\b/giu;
const HTTP_URL_RE = /https?:\/\/[^\s"'<>)\]]+/giu;
const BARE_PERSON_PROFILE_RE =
  /(?:^|[\s(/"'])(?:[a-z0-9-]+\.)*(?:linkedin\.com\/(?:in|pub)\/|xing\.com\/profile\/)/iu;
const BARE_PERSON_PROFILE_GLOBAL_RE =
  /(?:https?:\/\/)?(?:[a-z0-9-]+\.)*(?:linkedin\.com\/(?:in|pub)\/[^\s"'<>)\]]*|xing\.com\/profile\/[^\s"'<>)\]]*)/giu;
const TEL_OR_WHATSAPP_LINK_RE = /\b(?:tel:\+?[0-9]|wa\.me\/[0-9])/iu;
const TEL_OR_WHATSAPP_GLOBAL_RE =
  /\b(?:tel:\+?[0-9][0-9\s().-]{4,}|wa\.me\/[0-9]{5,})\b/giu;
const E164_PHONE_RE =
  /(?:^|[\s:(,"'=])\+[1-9][0-9]{1,3}(?:[\s().-]*[0-9]){6,12}\b/u;
const E164_PHONE_GLOBAL_RE =
  /(^|[\s:(,"'=])\+[1-9][0-9]{1,3}(?:[\s().-]*[0-9]){6,12}\b/gu;
const LABELED_PHONE_RE =
  /\b(?:phone|mobile|whatsapp|telefon|tel)\s*[:=]\s*\+?[0-9][0-9\s().-]{6,}/iu;
const LABELED_PHONE_GLOBAL_RE =
  /\b(phone|mobile|whatsapp|telefon|tel)(\s*[:=]\s*)\+?[0-9][0-9\s().-]{6,}/giu;
const SELLER_PRIVATE_MATERIAL_RE =
  /\b(?:workspace_seller_document|workspace_seller_document_page|seller_document\.[a-z0-9_]+)\b/iu;
const INTERNAL_STORAGE_URI_RE = /\b(?:s3|minio|gs):\/\/[^\s"'<>)\]]+/iu;
const INTERNAL_STORAGE_URI_GLOBAL_RE = /\b(?:s3|minio|gs):\/\/[^\s"'<>)\]]+/giu;
const CREDENTIAL_IN_PROMPT_RE =
  /\b(?:Authorization\s*:\s*Bearer\s+[^\s"']+|sk-[A-Za-z0-9_-]{16,})/iu;
const CREDENTIAL_GLOBAL_RE =
  /\b(?:Authorization\s*:\s*Bearer\s+[^\s"']+|sk-[A-Za-z0-9_-]{16,})/giu;

export function resolveDefaultVendorWebSearchMaxCalls(
  env: NodeJS.ProcessEnv = process.env,
): number {
  const raw = env[MODEL_VENDOR_WEB_SEARCH_DEFAULT_MAX_CALLS_ENV]?.trim();
  if (!raw) return DEFAULT_VENDOR_WEB_SEARCH_MAX_CALLS;
  const parsed = Number(raw);
  if (!Number.isSafeInteger(parsed) || parsed < 1) {
    return DEFAULT_VENDOR_WEB_SEARCH_MAX_CALLS;
  }
  return Math.min(MAX_VENDOR_WEB_SEARCH_CALLS, parsed);
}

export function isForbiddenVendorWebSearchTaskId(taskId: string): boolean {
  const normalized = taskId.trim();
  return FORBIDDEN_VENDOR_WEB_SEARCH_TASK_PREFIXES.some((prefix) =>
    normalized.startsWith(prefix),
  );
}

function assertBoundedMaxSearches(value: unknown, label: string): number {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > MAX_VENDOR_WEB_SEARCH_CALLS
  ) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_CONFIG_INVALID',
      `${label} must be an integer between 1 and ${MAX_VENDOR_WEB_SEARCH_CALLS}`,
    );
  }
  return value;
}

function assertToolChoice(
  value: unknown,
  label: string,
): VendorWebSearchToolChoice {
  if (value !== 'auto' && value !== 'required') {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_CONFIG_INVALID',
      `${label} must be 'auto' or 'required'`,
    );
  }
  return value;
}

export function validateVendorWebSearchTaskContract(
  task: AiTaskContract,
  env: NodeJS.ProcessEnv = process.env,
): void {
  const policy = task.vendorWebSearch;
  if (!policy) return;
  if (policy.enabled !== true) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_CONFIG_INVALID',
      `${task.id} vendorWebSearch.enabled must be true`,
    );
  }
  if (isForbiddenVendorWebSearchTaskId(task.id)) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_TASK_DATA_CLASS_INVALID',
      `${task.id} handles private or personal data and cannot enable vendorWebSearch`,
    );
  }
  if (!isVerifiedVendorWebSearchModel(task.model)) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_MODEL_UNSUPPORTED_INVALID',
      `${task.id} default model ${task.model} is not in VERIFIED_GATEWAY_WEB_SEARCH_MODELS`,
    );
  }
  const effectiveMaxSearches =
    policy.maxSearches !== undefined
      ? assertBoundedMaxSearches(
          policy.maxSearches,
          `${task.id}.vendorWebSearch.maxSearches`,
        )
      : resolveDefaultVendorWebSearchMaxCalls(env);
  if (policy.defaultToolChoice !== undefined) {
    assertToolChoice(
      policy.defaultToolChoice,
      `${task.id}.vendorWebSearch.defaultToolChoice`,
    );
  }
  const minMicrousd = estimateVendorWebSearchReservationMicrousd({
    model: task.model,
    estimatedInputTokens: 16_000,
    maxOutputTokens: task.maxOutputTokens,
    maxSearches: effectiveMaxSearches,
    wireUpperBound: 1,
    taskReserveMicrousd: 0n,
    env,
  });
  const maxCostCents = task.maxCostCents;
  if (
    typeof maxCostCents !== 'number' ||
    !Number.isFinite(maxCostCents) ||
    maxCostCents <= 0 ||
    BigInt(Math.round(maxCostCents * 10_000)) < minMicrousd
  ) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_CONFIG_INVALID',
      `${task.id} maxCostCents must cover tokens + ${effectiveMaxSearches} web searches`,
    );
  }
}

export function resolveTaskVendorWebSearchConfig(
  taskContract: AiTaskContract | undefined,
  taskId: string,
  callerConfig: VendorWebSearchConfig,
  env: NodeJS.ProcessEnv = process.env,
): ResolvedVendorWebSearchConfig {
  if (isForbiddenVendorWebSearchTaskId(taskId)) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_TASK_DATA_CLASS_INVALID',
      taskId,
    );
  }
  if (!taskContract?.vendorWebSearch?.enabled) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_TASK_NOT_ALLOWLISTED_INVALID',
      taskId,
    );
  }
  if (
    !callerConfig ||
    typeof callerConfig !== 'object' ||
    Array.isArray(callerConfig) ||
    Object.keys(callerConfig).some((key) => !ALLOWED_CALLER_CONFIG_KEYS.has(key))
  ) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_CONFIG_INVALID',
      'invalid vendorWebSearch object',
    );
  }
  const taskPolicy = taskContract.vendorWebSearch;
  const taskMax =
    taskPolicy.maxSearches !== undefined
      ? assertBoundedMaxSearches(
          taskPolicy.maxSearches,
          `${taskId}.vendorWebSearch.maxSearches`,
        )
      : undefined;
  let maxSearches: number;
  if (callerConfig.maxSearches !== undefined) {
    maxSearches = assertBoundedMaxSearches(
      callerConfig.maxSearches,
      'vendorWebSearch.maxSearches',
    );
    if (taskMax !== undefined && maxSearches > taskMax) {
      throw new VendorWebSearchError(
        'VENDOR_WEB_SEARCH_CONFIG_INVALID',
        `vendorWebSearch.maxSearches (${maxSearches}) exceeds task cap (${taskMax})`,
      );
    }
  } else {
    maxSearches = taskMax ?? resolveDefaultVendorWebSearchMaxCalls(env);
  }
  // B1: requesting vendor web search defaults to 'required' (wire-forced on capable models).
  const toolChoice = assertToolChoice(
    callerConfig.toolChoice ?? taskPolicy.defaultToolChoice ?? 'required',
    'vendorWebSearch.toolChoice',
  );
  if (callerConfig.allowedDomains !== undefined) {
    if (!Array.isArray(callerConfig.allowedDomains)) {
      throw new VendorWebSearchError(
        'VENDOR_WEB_SEARCH_DOMAIN_FILTER_INVALID',
        'allowedDomains must be an array',
      );
    }
    if (callerConfig.allowedDomains.length === 0) {
      throw new VendorWebSearchError(
        'VENDOR_WEB_SEARCH_DOMAIN_FILTER_INVALID',
        'allowedDomains cannot be empty when specified',
      );
    }
  }
  if (
    callerConfig.blockedDomains !== undefined &&
    !Array.isArray(callerConfig.blockedDomains)
  ) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_DOMAIN_FILTER_INVALID',
      'blockedDomains must be an array',
    );
  }
  if (
    callerConfig.allowedDomains !== undefined &&
    (callerConfig.blockedDomains?.length ?? 0) > 0
  ) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_DOMAIN_FILTER_INVALID',
      'allowedDomains and blockedDomains are mutually exclusive',
    );
  }
  return Object.freeze({
    maxSearches,
    toolChoice,
    ...(callerConfig.allowedDomains !== undefined
      ? { allowedDomains: [...callerConfig.allowedDomains] }
      : {}),
    ...(callerConfig.blockedDomains !== undefined
      ? { blockedDomains: [...callerConfig.blockedDomains] }
      : {}),
  });
}

function stripTrailingUrlPunctuation(rawUrl: string): string {
  return rawUrl.replace(/[.,;:!?)\]}]+$/u, '');
}

function containsPiiOrSecretMarker(text: string): string | null {
  if (EMAIL_RE.test(text)) return 'email address detected';
  if (BARE_PERSON_PROFILE_RE.test(text)) {
    return 'personal social profile URL detected';
  }
  for (const match of text.matchAll(HTTP_URL_RE)) {
    const candidate = stripTrailingUrlPunctuation(match[0]);
    if (isPersonProfileUrl(candidate)) {
      return 'personal profile URL detected';
    }
  }
  if (
    TEL_OR_WHATSAPP_LINK_RE.test(text) ||
    E164_PHONE_RE.test(text) ||
    LABELED_PHONE_RE.test(text)
  ) {
    return 'phone number detected';
  }
  if (
    SELLER_PRIVATE_MATERIAL_RE.test(text) ||
    INTERNAL_STORAGE_URI_RE.test(text) ||
    CREDENTIAL_IN_PROMPT_RE.test(text)
  ) {
    return 'private document or credential marker detected';
  }
  return null;
}

/**
 * Scans an arbitrary outbound text or serialized wire JSON body (including JSON Schema
 * and Anthropic tool definitions) for PII, personal profile URLs, private storage URIs,
 * or credentials before sending to a vendor web search endpoint (B6).
 */
export function assertVendorWebSearchTextSafe(serializedText: string): void {
  const violation = containsPiiOrSecretMarker(serializedText);
  if (violation) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_PROMPT_PRIVACY_INVALID',
      violation,
    );
  }
}

export function assertVendorWebSearchPromptSafe(
  system: string | undefined,
  prompt: string | undefined,
  schema?: Readonly<Record<string, unknown>>,
): void {
  let schemaJson = '';
  if (schema !== undefined) {
    try {
      schemaJson = JSON.stringify(schema);
    } catch {
      throw new VendorWebSearchError(
        'VENDOR_WEB_SEARCH_CONFIG_INVALID',
        'schema is not JSON-serializable',
      );
    }
  }
  assertVendorWebSearchTextSafe(`${system ?? ''}\n${prompt ?? ''}\n${schemaJson}`);
}

export function domainMatchesOrIsSubdomain(
  candidate: string,
  parent: string,
): boolean {
  return candidate === parent || candidate.endsWith(`.${parent}`);
}

function collapseSubdomains(domains: readonly string[]): string[] {
  const unique = [...new Set(domains)].sort(
    (left, right) =>
      left.split('.').length - right.split('.').length ||
      left.localeCompare(right),
  );
  const roots: string[] = [];
  for (const domain of unique) {
    if (roots.some((root) => domainMatchesOrIsSubdomain(domain, root))) {
      continue;
    }
    roots.push(domain);
  }
  return roots.sort();
}

function normalizeCallerDomainList(
  rawList: readonly string[] | undefined,
  fieldName: string,
): string[] {
  if (!rawList || rawList.length === 0) return [];
  const normalized: string[] = [];
  for (const item of rawList) {
    if (typeof item !== 'string') {
      throw new VendorWebSearchError(
        'VENDOR_WEB_SEARCH_DOMAIN_FILTER_INVALID',
        `${fieldName} contains non-string entry`,
      );
    }
    const domain = canonicalDomain(item);
    if (!domain) {
      throw new VendorWebSearchError(
        'VENDOR_WEB_SEARCH_DOMAIN_FILTER_INVALID',
        `${fieldName} contains invalid domain`,
      );
    }
    normalized.push(domain);
  }
  return collapseSubdomains(normalized);
}

function normalizeSuspendedDomains(rawList: readonly string[]): string[] {
  const normalized: string[] = [];
  for (const item of rawList) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || isReservedSourcePolicyDomain(trimmed)) continue;
    const domain = canonicalDomain(trimmed);
    if (domain) normalized.push(domain);
  }
  return collapseSubdomains(normalized);
}

export function resolveVendorWebSearchDomainFilters(
  config: Pick<VendorWebSearchConfig, 'allowedDomains' | 'blockedDomains'>,
  suspendedDomains: readonly string[],
  transport: VendorWebSearchTransport,
): ResolvedVendorWebSearchDomainFilters {
  const allowlistConfigured = config.allowedDomains !== undefined;
  if (allowlistConfigured && config.allowedDomains.length === 0) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_DOMAIN_FILTER_INVALID',
      'allowedDomains cannot be empty when specified',
    );
  }
  const hasAllowed = (config.allowedDomains?.length ?? 0) > 0;
  const hasBlocked = (config.blockedDomains?.length ?? 0) > 0;
  if (hasAllowed && hasBlocked) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_DOMAIN_FILTER_INVALID',
      'allowedDomains and blockedDomains are mutually exclusive',
    );
  }

  const suspended = normalizeSuspendedDomains(suspendedDomains);
  const callerBlocked = normalizeCallerDomainList(
    config.blockedDomains,
    'blockedDomains',
  );
  const effectiveBlockedDomains = collapseSubdomains([
    ...callerBlocked,
    ...suspended,
  ]);

  if (hasAllowed) {
    const callerAllowed = normalizeCallerDomainList(
      config.allowedDomains,
      'allowedDomains',
    );
    const allowed = callerAllowed.filter(
      (domain) =>
        !effectiveBlockedDomains.some((blocked) =>
          domainMatchesOrIsSubdomain(domain, blocked),
        ),
    );
    if (allowed.length === 0) {
      throw new VendorWebSearchError(
        'VENDOR_WEB_SEARCH_DOMAIN_FILTER_INVALID',
        'all allowedDomains are suspended in source_policy',
      );
    }
    if (allowed.length > MAX_VENDOR_WEB_SEARCH_DOMAIN_FILTERS) {
      throw new VendorWebSearchError(
        'VENDOR_WEB_SEARCH_DOMAIN_FILTER_INVALID',
        `allowedDomains exceeds ${MAX_VENDOR_WEB_SEARCH_DOMAIN_FILTERS}`,
      );
    }
    const narrowerBlockedSubdomains = effectiveBlockedDomains.filter(
      (blocked) =>
        allowed.some(
          (parent) => blocked !== parent && blocked.endsWith(`.${parent}`),
        ),
    );
    if (
      transport === 'anthropic-messages' &&
      narrowerBlockedSubdomains.length > 0
    ) {
      throw new VendorWebSearchError(
        'VENDOR_WEB_SEARCH_DOMAIN_FILTER_INVALID',
        'anthropic-messages cannot combine allowed_domains with suspended subdomains',
      );
    }
    if (
      transport === 'openai-responses' &&
      effectiveBlockedDomains.length > MAX_VENDOR_WEB_SEARCH_DOMAIN_FILTERS
    ) {
      throw new VendorWebSearchError(
        'VENDOR_WEB_SEARCH_DOMAIN_FILTER_INVALID',
        `blockedDomains exceeds ${MAX_VENDOR_WEB_SEARCH_DOMAIN_FILTERS}`,
      );
    }
    const frozenAllowed = Object.freeze(allowed);
    const frozenBlocked = Object.freeze(effectiveBlockedDomains);
    return Object.freeze({
      allowedDomains: frozenAllowed,
      ...(transport === 'openai-responses' && frozenBlocked.length > 0
        ? { blockedDomains: frozenBlocked }
        : {}),
      responseDomainPolicy: Object.freeze({
        allowedDomains: frozenAllowed,
        blockedDomains: frozenBlocked,
      }),
    });
  }

  if (effectiveBlockedDomains.length > MAX_VENDOR_WEB_SEARCH_DOMAIN_FILTERS) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_DOMAIN_FILTER_INVALID',
      `blockedDomains exceeds ${MAX_VENDOR_WEB_SEARCH_DOMAIN_FILTERS}`,
    );
  }
  const frozenBlocked = Object.freeze(effectiveBlockedDomains);
  return Object.freeze({
    ...(frozenBlocked.length > 0 ? { blockedDomains: frozenBlocked } : {}),
    responseDomainPolicy: Object.freeze({
      blockedDomains: frozenBlocked,
    }),
  });
}

export function buildOpenAIResponsesWebSearchFields(
  resolved: Pick<ResolvedVendorWebSearchConfig, 'maxSearches'>,
  filters: ResolvedVendorWebSearchDomainFilters,
  supportsForcedToolChoice = true,
): {
  readonly tools: readonly [Record<string, unknown>];
  readonly tool_choice: VendorWebSearchToolChoice;
  readonly max_tool_calls: number;
  readonly include: readonly ['web_search_call.action.sources'];
} {
  const wireFilters: Record<string, readonly string[]> = {};
  if (filters.allowedDomains && filters.allowedDomains.length > 0) {
    wireFilters.allowed_domains = filters.allowedDomains;
  }
  if (filters.blockedDomains && filters.blockedDomains.length > 0) {
    wireFilters.blocked_domains = filters.blockedDomains;
  }
  const tool: Record<string, unknown> = {
    type: 'web_search',
    ...(Object.keys(wireFilters).length > 0 ? { filters: wireFilters } : {}),
  };
  return {
    tools: [tool],
    // B1: models supporting forced tool choice always send 'required' on wire.
    tool_choice: supportsForcedToolChoice ? 'required' : 'auto',
    max_tool_calls: resolved.maxSearches,
    include: ['web_search_call.action.sources'],
  };
}

export function buildAnthropicMessagesWebSearchTool(
  resolved: Pick<ResolvedVendorWebSearchConfig, 'maxSearches'>,
  filters: ResolvedVendorWebSearchDomainFilters,
): Record<string, unknown> {
  return {
    type: 'web_search_20250305',
    name: 'web_search',
    max_uses: resolved.maxSearches,
    ...(filters.allowedDomains && filters.allowedDomains.length > 0
      ? { allowed_domains: filters.allowedDomains }
      : filters.blockedDomains && filters.blockedDomains.length > 0
        ? { blocked_domains: filters.blockedDomains }
        : {}),
  };
}

function safeDecodeUrlComponent(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

function normalizeDomainPolicyArg(
  policyOrBlocked?: VendorWebSearchDomainPolicy | readonly string[],
): VendorWebSearchDomainPolicy {
  if (!policyOrBlocked) return {};
  if (Array.isArray(policyOrBlocked)) {
    return { blockedDomains: policyOrBlocked };
  }
  return policyOrBlocked as VendorWebSearchDomainPolicy;
}

/**
 * Sanitizes and filters a returned citation or source URL (B6 + R4):
 *  - Enforces http/https, strips tracking params (`utm_*`, `gclid`, `fbclid`),
 *    forbids person profile URLs (`linkedin.com/in|pub`, `xing.com/profile`);
 *  - Enforces BOTH `allowedDomains` (empty array = allow nothing; omitted = allow non-blocked)
 *    and `blockedDomains` across host + subdomains (R4);
 *  - Discards the URL if path, query parameters, or fragment carry PII or credentials (B6).
 */
export function sanitizePublicSearchUrl(
  rawUrl: unknown,
  policyOrBlocked?: VendorWebSearchDomainPolicy | readonly string[],
): string | null {
  if (typeof rawUrl !== 'string') return null;
  const trimmed = rawUrl.trim();
  if (
    !trimmed ||
    trimmed.length > MAX_VENDOR_WEB_SEARCH_URL_CHARS ||
    /[\0\r\n\t\p{Cc}]/u.test(trimmed)
  ) {
    return null;
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (
    (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') ||
    parsed.username ||
    parsed.password
  ) {
    return null;
  }
  if (isPersonProfileUrl(parsed.href)) return null;
  const host = canonicalDomain(parsed.hostname);
  if (!host) return null;

  const policy = normalizeDomainPolicyArg(policyOrBlocked);
  const blockedDomains = policy.blockedDomains ?? [];
  if (
    blockedDomains.some((blocked) => domainMatchesOrIsSubdomain(host, blocked))
  ) {
    return null;
  }
  if (policy.allowedDomains !== undefined) {
    if (policy.allowedDomains.length === 0) return null;
    if (
      !policy.allowedDomains.some((allowed) =>
        domainMatchesOrIsSubdomain(host, allowed),
      )
    ) {
      return null;
    }
  }

  for (const key of [...parsed.searchParams.keys()]) {
    const lowerKey = key.toLowerCase();
    if (TRACKING_QUERY_PARAMS.has(lowerKey)) {
      parsed.searchParams.delete(key);
      continue;
    }
    if (SENSITIVE_QUERY_PARAM_KEY_RE.test(lowerKey)) {
      return null;
    }
  }

  const rawRemainder = `${parsed.pathname}${parsed.search}${parsed.hash}`;
  const decodedRemainder = safeDecodeUrlComponent(rawRemainder);
  if (
    containsPiiOrSecretMarker(rawRemainder) !== null ||
    containsPiiOrSecretMarker(decodedRemainder) !== null
  ) {
    return null;
  }

  const normalized = parsed.href.normalize('NFC');
  return normalized.length <= MAX_VENDOR_WEB_SEARCH_URL_CHARS
    ? normalized
    : null;
}

function redactPiiAndSecrets(raw: string): string {
  return raw
    .replace(EMAIL_GLOBAL_RE, '[redacted-email]')
    .replace(BARE_PERSON_PROFILE_GLOBAL_RE, '[redacted-profile]')
    .replace(TEL_OR_WHATSAPP_GLOBAL_RE, '[redacted-phone]')
    .replace(LABELED_PHONE_GLOBAL_RE, '$1$2[redacted-phone]')
    .replace(E164_PHONE_GLOBAL_RE, '$1[redacted-phone]')
    .replace(INTERNAL_STORAGE_URI_GLOBAL_RE, '[redacted-uri]')
    .replace(CREDENTIAL_GLOBAL_RE, '[redacted-secret]')
    .replace(/\s+/gu, ' ')
    .trim();
}

export function redactCitedSnippet(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const redacted = redactPiiAndSecrets(trimmed);
  if (!redacted || containsPiiOrSecretMarker(redacted) !== null) {
    return undefined;
  }
  const bounded = durablePageText(
    redacted,
    MAX_VENDOR_WEB_SEARCH_CITED_TEXT_CHARS,
  );
  return bounded && containsPiiOrSecretMarker(bounded) === null
    ? bounded
    : undefined;
}

export function sanitizeWebSearchTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const redacted = redactPiiAndSecrets(trimmed);
  if (!redacted || containsPiiOrSecretMarker(redacted) !== null) {
    return undefined;
  }
  const clean = durableTitle(redacted, 500);
  return clean && clean.length > 0 && containsPiiOrSecretMarker(clean) === null
    ? clean
    : undefined;
}

function estimatedJsonbItemBytes(value: unknown): number {
  // Include compact UTF-8 length + conservative PostgreSQL jsonb::text separator slack.
  return Buffer.byteLength(JSON.stringify(value), 'utf8') + 24;
}

/**
 * Deduplicates and bounds `citations` + `sources` by both item count (`<= 64` each)
 * and total UTF-8 / PostgreSQL `jsonb::text` byte budget (`<= 24 KiB`), while preserving
 * all search count and anomaly fields untouched (R5 + B6 + S1).
 */
export function boundWebSearchProvenance(
  provenance: ModelWebSearchProvenance,
  domainPolicy?: VendorWebSearchDomainPolicy,
  maxBytes = MAX_VENDOR_WEB_SEARCH_PROVENANCE_UTF8_BYTES,
): ModelWebSearchProvenance {
  const citationBudget = Math.floor(maxBytes / 2);
  let usedBytes = 128; // envelope overhead

  const citations: ModelWebCitation[] = [];
  const seenCitations = new Set<string>();
  for (const rawCit of provenance.citations) {
    if (citations.length >= MAX_VENDOR_WEB_SEARCH_CITATIONS) break;
    const url = sanitizePublicSearchUrl(rawCit.url, domainPolicy);
    if (!url) continue;
    const title = sanitizeWebSearchTitle(rawCit.title);
    const citedText = redactCitedSnippet(rawCit.citedText);
    const citedTextKind: VendorWebSearchCitationTextKind | undefined =
      citedText !== undefined
        ? (rawCit.citedTextKind ?? 'vendor_cited_excerpt')
        : undefined;
    const dedupKey = `${url}\0${title ?? ''}\0${citedText ?? ''}\0${citedTextKind ?? ''}`;
    if (seenCitations.has(dedupKey)) continue;
    const entry: ModelWebCitation = {
      url,
      ...(title !== undefined ? { title } : {}),
      ...(citedText !== undefined ? { citedText } : {}),
      ...(citedTextKind !== undefined ? { citedTextKind } : {}),
      clueOnly: true,
    };
    const itemBytes = estimatedJsonbItemBytes(entry);
    if (usedBytes + itemBytes > citationBudget && citations.length > 0) break;
    if (usedBytes + itemBytes > maxBytes) break;
    seenCitations.add(dedupKey);
    citations.push(entry);
    usedBytes += itemBytes;
  }

  const sources: ModelWebSource[] = [];
  const seenSources = new Set<string>();
  for (const rawSrc of provenance.sources) {
    if (sources.length >= MAX_VENDOR_WEB_SEARCH_SOURCES) break;
    const url = sanitizePublicSearchUrl(rawSrc.url, domainPolicy);
    if (!url || seenSources.has(url)) continue;
    const title = sanitizeWebSearchTitle(rawSrc.title);
    const entry: ModelWebSource = {
      url,
      ...(title !== undefined ? { title } : {}),
      clueOnly: true,
    };
    const itemBytes = estimatedJsonbItemBytes(entry);
    if (usedBytes + itemBytes > maxBytes) break;
    seenSources.add(url);
    sources.push(entry);
    usedBytes += itemBytes;
  }

  const webSearchRequests =
    boundedWebSearchCount(provenance.webSearchRequests) ?? 0;
  const searchActionRequests =
    boundedWebSearchCount(provenance.searchActionRequests) ?? 0;
  const inProgressRequests =
    provenance.inProgressRequests !== undefined &&
    provenance.inProgressRequests > 0
      ? boundedWebSearchCount(provenance.inProgressRequests)
      : undefined;
  const exceeded =
    provenance.configuredMaxSearches !== undefined &&
    webSearchRequests > provenance.configuredMaxSearches;

  return {
    evidenceRole: 'clue_only',
    webSearchRequests,
    searchActionRequests,
    ...(inProgressRequests !== undefined && inProgressRequests > 0
      ? { inProgressRequests }
      : {}),
    ...(exceeded || provenance.exceededMaxSearches
      ? {
          ...(provenance.configuredMaxSearches !== undefined
            ? { configuredMaxSearches: provenance.configuredMaxSearches }
            : {}),
          exceededMaxSearches: true as const,
        }
      : {}),
    ...(provenance.countAnomaly !== undefined
      ? { countAnomaly: provenance.countAnomaly }
      : {}),
    citations,
    sources,
  };
}

export function parseOpenAIResponsesWebSearch(
  output: unknown,
  policyOrBlocked: VendorWebSearchDomainPolicy | readonly string[] = {},
  configuredMaxSearches?: number,
): ModelWebSearchProvenance {
  const domainPolicy = normalizeDomainPolicyArg(policyOrBlocked);
  const items = Array.isArray(output) ? output : [];
  let completedCalls = 0;
  let searchActionCalls = 0;
  let inProgressCalls = 0;
  const rawSources: ModelWebSource[] = [];
  const rawCitations: ModelWebCitation[] = [];

  for (const entry of items) {
    if (!entry || typeof entry !== 'object') continue;
    const item = entry as {
      type?: unknown;
      status?: unknown;
      action?: {
        type?: unknown;
        sources?: unknown;
      };
      content?: unknown;
    };
    if (item.type === 'web_search_call') {
      const status = item.status;
      const actionType = item.action?.type;
      // R1 + U3: only completed `web_search_call` items count as executed/billed calls;
      // gateway bills all completed `web_search_call` actions (`search`, `open_page`, `find_in_page`),
      // while `searchActionRequests` tracks `search` specifically, and `inProgressRequests` tracks non-completed items.
      if (status === 'completed') {
        completedCalls += 1;
        if (actionType === undefined || actionType === 'search') {
          searchActionCalls += 1;
        }
      } else if (
        status === 'in_progress' ||
        status === 'searching' ||
        status === 'incomplete'
      ) {
        inProgressCalls += 1;
      }
      const actionSources = Array.isArray(item.action?.sources)
        ? item.action.sources
        : [];
      for (const rawSource of actionSources) {
        if (!rawSource || typeof rawSource !== 'object') continue;
        const src = rawSource as { url?: unknown; title?: unknown };
        if (typeof src.url !== 'string') continue;
        rawSources.push({
          url: src.url,
          ...(typeof src.title === 'string' ? { title: src.title } : {}),
          clueOnly: true,
        });
      }
      continue;
    }

    const contentList = Array.isArray(item.content) ? item.content : [];
    for (const part of contentList) {
      if (!part || typeof part !== 'object') continue;
      const contentItem = part as {
        type?: unknown;
        text?: unknown;
        annotations?: unknown;
      };
      if (contentItem.type !== 'output_text') continue;
      const fullText =
        typeof contentItem.text === 'string' ? contentItem.text : '';
      const annotations = Array.isArray(contentItem.annotations)
        ? contentItem.annotations
        : [];
      for (const rawAnnotation of annotations) {
        if (!rawAnnotation || typeof rawAnnotation !== 'object') continue;
        const ann = rawAnnotation as {
          type?: unknown;
          url?: unknown;
          title?: unknown;
          start_index?: unknown;
          end_index?: unknown;
        };
        if (ann.type !== 'url_citation' || typeof ann.url !== 'string') {
          continue;
        }
        let spanText: string | undefined;
        if (
          typeof ann.start_index === 'number' &&
          typeof ann.end_index === 'number' &&
          Number.isSafeInteger(ann.start_index) &&
          Number.isSafeInteger(ann.end_index) &&
          ann.start_index >= 0 &&
          ann.end_index > ann.start_index &&
          ann.end_index <= fullText.length
        ) {
          spanText = fullText.slice(ann.start_index, ann.end_index);
        }
        rawCitations.push({
          url: ann.url,
          ...(typeof ann.title === 'string' ? { title: ann.title } : {}),
          ...(spanText !== undefined
            ? {
                citedText: spanText,
                citedTextKind: 'model_answer_span' as const,
              }
            : {}),
          clueOnly: true,
        });
      }
    }
  }

  const webSearchRequests = boundedWebSearchCount(completedCalls) ?? 0;
  const searchActionRequests = boundedWebSearchCount(searchActionCalls) ?? 0;
  const inProgressRequests =
    inProgressCalls > 0 ? boundedWebSearchCount(inProgressCalls) : undefined;
  const exceeded =
    configuredMaxSearches !== undefined &&
    webSearchRequests > configuredMaxSearches;

  return boundWebSearchProvenance(
    {
      evidenceRole: 'clue_only',
      webSearchRequests,
      searchActionRequests,
      ...(inProgressRequests !== undefined && inProgressRequests > 0
        ? { inProgressRequests }
        : {}),
      ...(exceeded
        ? {
            configuredMaxSearches,
            exceededMaxSearches: true as const,
          }
        : {}),
      citations: rawCitations,
      sources: rawSources,
    },
    domainPolicy,
  );
}

export function parseAnthropicMessagesWebSearch(
  blocks: unknown,
  usageServerToolUse: { web_search_requests?: unknown } | undefined,
  policyOrBlocked: VendorWebSearchDomainPolicy | readonly string[] = {},
  configuredMaxSearches?: number,
): ModelWebSearchProvenance {
  const domainPolicy = normalizeDomainPolicyArg(policyOrBlocked);
  const list = Array.isArray(blocks) ? blocks : [];
  let serverToolBlockCount = 0;
  let toolResultBlockCount = 0;
  const rawSources: ModelWebSource[] = [];
  const rawCitations: ModelWebCitation[] = [];

  for (const entry of list) {
    if (!entry || typeof entry !== 'object') continue;
    const block = entry as {
      type?: unknown;
      name?: unknown;
      content?: unknown;
      citations?: unknown;
    };
    if (
      block.type === 'server_tool_use' &&
      (block.name === undefined || block.name === 'web_search')
    ) {
      serverToolBlockCount += 1;
      continue;
    }
    if (block.type === 'web_search_tool_result') {
      toolResultBlockCount += 1;
      // Deliberately extract only `{ url, title }` and drop `encrypted_content` / webpage bodies.
      const resultItems = Array.isArray(block.content) ? block.content : [];
      for (const rawResult of resultItems) {
        if (!rawResult || typeof rawResult !== 'object') continue;
        const item = rawResult as {
          type?: unknown;
          url?: unknown;
          title?: unknown;
        };
        if (item.type !== undefined && item.type !== 'web_search_result') {
          continue;
        }
        if (typeof item.url !== 'string') continue;
        rawSources.push({
          url: item.url,
          ...(typeof item.title === 'string' ? { title: item.title } : {}),
          clueOnly: true,
        });
      }
      continue;
    }
    if (block.type === 'text' && Array.isArray(block.citations)) {
      for (const rawCitation of block.citations) {
        if (!rawCitation || typeof rawCitation !== 'object') continue;
        // Deliberately drop `encrypted_index` and retain only `{ url, title, citedText }`.
        const cit = rawCitation as {
          type?: unknown;
          url?: unknown;
          title?: unknown;
          cited_text?: unknown;
        };
        if (typeof cit.url !== 'string') continue;
        rawCitations.push({
          url: cit.url,
          ...(typeof cit.title === 'string' ? { title: cit.title } : {}),
          ...(typeof cit.cited_text === 'string'
            ? {
                citedText: cit.cited_text,
                citedTextKind: 'vendor_cited_excerpt' as const,
              }
            : {}),
          clueOnly: true,
        });
      }
    }
  }

  const rawUsageField = usageServerToolUse?.web_search_requests;
  const validUsageCount = boundedWebSearchCount(rawUsageField);
  let webSearchRequests: number;
  let countAnomaly: VendorWebSearchCountAnomaly | undefined;

  if (rawUsageField !== undefined && validUsageCount === undefined) {
    // R1: invalid usage counter is never silently normalized into a clean zero; mark explicitly.
    webSearchRequests = 0;
    countAnomaly = 'usage_invalid';
  } else if (validUsageCount !== undefined) {
    // R1: Anthropic `usage` is primary; explicitly mark contradictions against content blocks.
    webSearchRequests = validUsageCount;
    if (
      (serverToolBlockCount > 0 && validUsageCount !== serverToolBlockCount) ||
      (validUsageCount > 0 &&
        serverToolBlockCount === 0 &&
        toolResultBlockCount === 0)
    ) {
      countAnomaly = 'usage_block_mismatch';
    }
  } else if (serverToolBlockCount > 0) {
    webSearchRequests = boundedWebSearchCount(serverToolBlockCount) ?? 0;
    countAnomaly = 'usage_missing';
  } else {
    webSearchRequests = 0;
  }

  const exceeded =
    configuredMaxSearches !== undefined &&
    webSearchRequests > configuredMaxSearches;

  return boundWebSearchProvenance(
    {
      evidenceRole: 'clue_only',
      webSearchRequests,
      searchActionRequests: webSearchRequests,
      ...(exceeded
        ? {
            configuredMaxSearches,
            exceededMaxSearches: true as const,
          }
        : {}),
      ...(countAnomaly !== undefined ? { countAnomaly } : {}),
      citations: rawCitations,
      sources: rawSources,
    },
    domainPolicy,
  );
}

export function mergeWebSearchProvenance(
  first?: ModelWebSearchProvenance,
  second?: ModelWebSearchProvenance,
): ModelWebSearchProvenance | undefined {
  if (!first && !second) return undefined;
  const webSearchRequests =
    boundedWebSearchCount(
      (first?.webSearchRequests ?? 0) + (second?.webSearchRequests ?? 0),
    ) ?? 0;
  const searchActionRequests =
    boundedWebSearchCount(
      (first?.searchActionRequests ?? 0) + (second?.searchActionRequests ?? 0),
    ) ?? 0;
  const inProgressSum =
    (first?.inProgressRequests ?? 0) + (second?.inProgressRequests ?? 0);
  const inProgressRequests =
    inProgressSum > 0 ? boundedWebSearchCount(inProgressSum) : undefined;
  const configuredMaxSearches =
    first?.configuredMaxSearches ?? second?.configuredMaxSearches;
  const exceededMaxSearches =
    first?.exceededMaxSearches === true || second?.exceededMaxSearches === true;
  const countAnomaly = first?.countAnomaly ?? second?.countAnomaly;

  return boundWebSearchProvenance({
    evidenceRole: 'clue_only',
    webSearchRequests,
    searchActionRequests,
    ...(inProgressRequests !== undefined && inProgressRequests > 0
      ? { inProgressRequests }
      : {}),
    ...(exceededMaxSearches
      ? {
          ...(configuredMaxSearches !== undefined
            ? { configuredMaxSearches }
            : {}),
          exceededMaxSearches: true as const,
        }
      : {}),
    ...(countAnomaly !== undefined ? { countAnomaly } : {}),
    citations: [...(first?.citations ?? []), ...(second?.citations ?? [])],
    sources: [...(first?.sources ?? []), ...(second?.sources ?? [])],
  });
}

/**
 * Formats already-sanitized search clues from the initial call so a structured-output
 * repair call can fix JSON formatting without re-executing vendor web search (R3).
 */
export function formatWebSearchCluesForRepair(
  webSearch: ModelWebSearchProvenance | undefined,
): string {
  if (!webSearch) return '';
  const lines: string[] = [];
  for (const cit of webSearch.citations.slice(0, 12)) {
    const parts = [cit.url];
    if (cit.title) parts.push(`title=${cit.title}`);
    if (cit.citedText) parts.push(`snippet=${cit.citedText}`);
    lines.push(`- [citation] ${parts.join(' | ')}`);
  }
  for (const src of webSearch.sources.slice(0, 20)) {
    const parts = [src.url];
    if (src.title) parts.push(`title=${src.title}`);
    lines.push(`- [source] ${parts.join(' | ')}`);
  }
  if (lines.length === 0) return '';
  const joined = lines.join('\n').slice(0, 4_000);
  return `\n已从首轮联网检索取得的线索列表（仅供格式修复核对，不重新发起检索）：\n<retrieved_web_search_clues>\n${joined}\n</retrieved_web_search_clues>`;
}

export function createSuspendedSourceDomainsReader(
  db: { sourcePolicy: Pick<PrismaClient['sourcePolicy'], 'findMany'> },
  ttlMs = 60_000,
): SuspendedSourceDomainsReader {
  let cached: {
    readonly domains: readonly string[];
    readonly expiresAt: number;
  } | null = null;
  let inFlight: Promise<readonly string[]> | null = null;

  return async () => {
    const now = Date.now();
    if (cached && cached.expiresAt > now) {
      return cached.domains;
    }
    if (inFlight) return inFlight;
    const loadPromise = (async () => {
      try {
        const rows = await db.sourcePolicy.findMany({
          where: { reviewStatus: 'SUSPENDED' },
          select: { domain: true },
          orderBy: { domain: 'asc' },
        });
        const domains = Object.freeze(
          normalizeSuspendedDomains(rows.map((row) => row.domain)),
        );
        cached = { domains, expiresAt: Date.now() + Math.max(0, ttlMs) };
        return domains;
      } catch {
        throw new VendorWebSearchError(
          'VENDOR_WEB_SEARCH_SOURCE_POLICY_UNAVAILABLE',
        );
      } finally {
        inFlight = null;
      }
    })();
    inFlight = loadPromise;
    return loadPromise;
  };
}
