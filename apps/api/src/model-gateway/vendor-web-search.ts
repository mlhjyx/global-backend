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
import { boundedWebSearchCount } from './model-usage-boundary';
import type {
  ModelWebCitation,
  ModelWebSearchProvenance,
  ModelWebSource,
  VendorWebSearchConfig,
  VendorWebSearchToolChoice,
} from './types';

export const DEFAULT_VENDOR_WEB_SEARCH_MAX_CALLS = 3;
export const MAX_VENDOR_WEB_SEARCH_CALLS = 10;
export const MAX_VENDOR_WEB_SEARCH_DOMAIN_FILTERS = 100;
export const MAX_VENDOR_WEB_SEARCH_CITATIONS = 64;
export const MAX_VENDOR_WEB_SEARCH_SOURCES = 128;
export const MAX_VENDOR_WEB_SEARCH_CITED_TEXT_CHARS = 600;
export const MAX_VENDOR_WEB_SEARCH_URL_CHARS = 2048;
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

export interface ResolvedVendorWebSearchDomainFilters {
  readonly allowedDomains?: readonly string[];
  readonly blockedDomains?: readonly string[];
  /** All canonical blocked domains (caller + suspended) enforced on readback citations/sources. */
  readonly effectiveBlockedDomains: readonly string[];
}

const ALLOWED_CALLER_CONFIG_KEYS = new Set([
  'maxSearches',
  'toolChoice',
  'allowedDomains',
  'blockedDomains',
]);

const EMAIL_RE = /\b[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,24}\b/iu;
const HTTP_URL_RE = /https?:\/\/[^\s"'<>)\]]+/giu;
const BARE_PERSON_PROFILE_RE =
  /(?:^|[\s(/"'])(?:[a-z0-9-]+\.)*(?:linkedin\.com\/(?:in|pub)\/|xing\.com\/profile\/)/iu;
const TEL_OR_WHATSAPP_LINK_RE = /\b(?:tel:\+?[0-9]|wa\.me\/[0-9])/iu;
const E164_PHONE_RE =
  /(?:^|[\s:(,"'])\+[1-9][0-9]{1,3}(?:[\s().-]*[0-9]){6,12}\b/u;
const LABELED_PHONE_RE =
  /\b(?:phone|mobile|whatsapp|telefon|tel)\s*[:=]\s*\+?[0-9][0-9\s().-]{6,}/iu;
const SELLER_PRIVATE_MATERIAL_RE =
  /\b(?:workspace_seller_document|workspace_seller_document_page|seller_document\.[a-z0-9_]+)\b/iu;
const INTERNAL_STORAGE_URI_RE = /\b(?:s3|minio|gs):\/\/[^\s]+/iu;
const CREDENTIAL_IN_PROMPT_RE =
  /\b(?:Authorization\s*:\s*Bearer\s+|sk-[A-Za-z0-9_-]{16,})/iu;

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
  const toolChoice = assertToolChoice(
    callerConfig.toolChoice ?? taskPolicy.defaultToolChoice ?? 'auto',
    'vendorWebSearch.toolChoice',
  );
  if (
    callerConfig.allowedDomains !== undefined &&
    !Array.isArray(callerConfig.allowedDomains)
  ) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_DOMAIN_FILTER_INVALID',
      'allowedDomains must be an array',
    );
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
    (callerConfig.allowedDomains?.length ?? 0) > 0 &&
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
    ...(callerConfig.allowedDomains
      ? { allowedDomains: [...callerConfig.allowedDomains] }
      : {}),
    ...(callerConfig.blockedDomains
      ? { blockedDomains: [...callerConfig.blockedDomains] }
      : {}),
  });
}

function stripTrailingUrlPunctuation(rawUrl: string): string {
  return rawUrl.replace(/[.,;:!?)]+$/u, '');
}

export function assertVendorWebSearchPromptSafe(
  system: string | undefined,
  prompt: string | undefined,
): void {
  const combined = `${system ?? ''}\n${prompt ?? ''}`;
  if (EMAIL_RE.test(combined)) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_PROMPT_PRIVACY_INVALID',
      'email address detected in prompt',
    );
  }
  if (BARE_PERSON_PROFILE_RE.test(combined)) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_PROMPT_PRIVACY_INVALID',
      'personal social profile URL detected in prompt',
    );
  }
  for (const match of combined.matchAll(HTTP_URL_RE)) {
    const candidate = stripTrailingUrlPunctuation(match[0]);
    if (isPersonProfileUrl(candidate)) {
      throw new VendorWebSearchError(
        'VENDOR_WEB_SEARCH_PROMPT_PRIVACY_INVALID',
        'personal profile URL detected in prompt',
      );
    }
  }
  if (
    TEL_OR_WHATSAPP_LINK_RE.test(combined) ||
    E164_PHONE_RE.test(combined) ||
    LABELED_PHONE_RE.test(combined)
  ) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_PROMPT_PRIVACY_INVALID',
      'phone number detected in prompt',
    );
  }
  if (
    SELLER_PRIVATE_MATERIAL_RE.test(combined) ||
    INTERNAL_STORAGE_URI_RE.test(combined) ||
    CREDENTIAL_IN_PROMPT_RE.test(combined)
  ) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_PROMPT_PRIVACY_INVALID',
      'private document or credential marker detected in prompt',
    );
  }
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
    return Object.freeze({
      allowedDomains: Object.freeze(allowed),
      ...(transport === 'openai-responses' &&
      effectiveBlockedDomains.length > 0
        ? { blockedDomains: Object.freeze(effectiveBlockedDomains) }
        : {}),
      effectiveBlockedDomains: Object.freeze(effectiveBlockedDomains),
    });
  }

  if (effectiveBlockedDomains.length > MAX_VENDOR_WEB_SEARCH_DOMAIN_FILTERS) {
    throw new VendorWebSearchError(
      'VENDOR_WEB_SEARCH_DOMAIN_FILTER_INVALID',
      `blockedDomains exceeds ${MAX_VENDOR_WEB_SEARCH_DOMAIN_FILTERS}`,
    );
  }
  return Object.freeze({
    ...(effectiveBlockedDomains.length > 0
      ? { blockedDomains: Object.freeze(effectiveBlockedDomains) }
      : {}),
    effectiveBlockedDomains: Object.freeze(effectiveBlockedDomains),
  });
}

export function buildOpenAIResponsesWebSearchFields(
  resolved: Pick<ResolvedVendorWebSearchConfig, 'maxSearches' | 'toolChoice'>,
  filters: ResolvedVendorWebSearchDomainFilters,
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
    tool_choice: resolved.toolChoice,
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

function sanitizePublicSearchUrl(
  rawUrl: unknown,
  blockedDomains: readonly string[],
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
  if (
    blockedDomains.some((blocked) => domainMatchesOrIsSubdomain(host, blocked))
  ) {
    return null;
  }
  const normalized = parsed.href.normalize('NFC');
  return normalized.length <= MAX_VENDOR_WEB_SEARCH_URL_CHARS
    ? normalized
    : null;
}

export function redactCitedSnippet(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const redacted = trimmed
    .replace(
      /\b[A-Z0-9._%+-]{1,64}@[A-Z0-9.-]{1,253}\.[A-Z]{2,24}\b/giu,
      '[redacted-email]',
    )
    .replace(
      /\b(?:tel:\+?[0-9][0-9\s().-]{5,}|wa\.me\/[0-9]{6,})\b/giu,
      '[redacted-phone]',
    )
    .replace(
      /(^|[\s:(,"'])\+[1-9][0-9]{1,3}(?:[\s().-]*[0-9]){6,12}\b/gu,
      '$1[redacted-phone]',
    )
    .replace(/\s+/gu, ' ')
    .trim();
  if (!redacted) return undefined;
  const bounded = durablePageText(
    redacted,
    MAX_VENDOR_WEB_SEARCH_CITED_TEXT_CHARS,
  );
  return bounded || undefined;
}

function sanitizeTitle(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  const clean = durableTitle(trimmed, 500);
  return clean && clean.length > 0 ? clean : undefined;
}

export function parseOpenAIResponsesWebSearch(
  output: unknown,
  blockedDomains: readonly string[] = [],
): ModelWebSearchProvenance {
  const items = Array.isArray(output) ? output : [];
  let searchCount = 0;
  const sources: ModelWebSource[] = [];
  const seenSourceUrls = new Set<string>();
  const citations: ModelWebCitation[] = [];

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
      const actionType = item.action?.type;
      if (
        item.status !== 'failed' &&
        (actionType === undefined || actionType === 'search')
      ) {
        searchCount += 1;
      }
      const rawSources = Array.isArray(item.action?.sources)
        ? item.action.sources
        : [];
      for (const rawSource of rawSources) {
        if (sources.length >= MAX_VENDOR_WEB_SEARCH_SOURCES) break;
        if (!rawSource || typeof rawSource !== 'object') continue;
        const src = rawSource as { url?: unknown; title?: unknown };
        const url = sanitizePublicSearchUrl(src.url, blockedDomains);
        if (!url || seenSourceUrls.has(url)) continue;
        seenSourceUrls.add(url);
        const title = sanitizeTitle(src.title);
        sources.push({
          url,
          ...(title !== undefined ? { title } : {}),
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
        if (citations.length >= MAX_VENDOR_WEB_SEARCH_CITATIONS) break;
        if (!rawAnnotation || typeof rawAnnotation !== 'object') continue;
        const ann = rawAnnotation as {
          type?: unknown;
          url?: unknown;
          title?: unknown;
          start_index?: unknown;
          end_index?: unknown;
        };
        if (ann.type !== 'url_citation') continue;
        const url = sanitizePublicSearchUrl(ann.url, blockedDomains);
        if (!url) continue;
        const title = sanitizeTitle(ann.title);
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
          spanText = redactCitedSnippet(
            fullText.slice(ann.start_index, ann.end_index),
          );
        }
        citations.push({
          url,
          ...(title !== undefined ? { title } : {}),
          ...(spanText !== undefined ? { citedText: spanText } : {}),
        });
      }
    }
  }

  return {
    webSearchRequests: boundedWebSearchCount(searchCount) ?? 0,
    citations,
    sources,
  };
}

export function parseAnthropicMessagesWebSearch(
  blocks: unknown,
  usageServerToolUse: { web_search_requests?: unknown } | undefined,
  blockedDomains: readonly string[] = [],
): ModelWebSearchProvenance {
  const list = Array.isArray(blocks) ? blocks : [];
  let serverToolBlockCount = 0;
  const sources: ModelWebSource[] = [];
  const seenSourceUrls = new Set<string>();
  const citations: ModelWebCitation[] = [];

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
      // Deliberately extract only `{ url, title }` and drop `encrypted_content` / webpage bodies.
      const resultItems = Array.isArray(block.content) ? block.content : [];
      for (const rawResult of resultItems) {
        if (sources.length >= MAX_VENDOR_WEB_SEARCH_SOURCES) break;
        if (!rawResult || typeof rawResult !== 'object') continue;
        const item = rawResult as {
          type?: unknown;
          url?: unknown;
          title?: unknown;
        };
        if (item.type !== undefined && item.type !== 'web_search_result') {
          continue;
        }
        const url = sanitizePublicSearchUrl(item.url, blockedDomains);
        if (!url || seenSourceUrls.has(url)) continue;
        seenSourceUrls.add(url);
        const title = sanitizeTitle(item.title);
        sources.push({
          url,
          ...(title !== undefined ? { title } : {}),
        });
      }
      continue;
    }
    if (block.type === 'text' && Array.isArray(block.citations)) {
      for (const rawCitation of block.citations) {
        if (citations.length >= MAX_VENDOR_WEB_SEARCH_CITATIONS) break;
        if (!rawCitation || typeof rawCitation !== 'object') continue;
        // Deliberately drop `encrypted_index` and retain only `{ url, title, citedText }`.
        const cit = rawCitation as {
          type?: unknown;
          url?: unknown;
          title?: unknown;
          cited_text?: unknown;
        };
        const url = sanitizePublicSearchUrl(cit.url, blockedDomains);
        if (!url) continue;
        const title = sanitizeTitle(cit.title);
        const citedText = redactCitedSnippet(cit.cited_text);
        citations.push({
          url,
          ...(title !== undefined ? { title } : {}),
          ...(citedText !== undefined ? { citedText } : {}),
        });
      }
    }
  }

  const reportedCount = boundedWebSearchCount(
    usageServerToolUse?.web_search_requests,
  );
  const webSearchRequests =
    reportedCount ?? boundedWebSearchCount(serverToolBlockCount) ?? 0;

  return {
    webSearchRequests,
    citations,
    sources,
  };
}

export function mergeWebSearchProvenance(
  first?: ModelWebSearchProvenance,
  second?: ModelWebSearchProvenance,
): ModelWebSearchProvenance | undefined {
  if (!first && !second) return undefined;
  const totalRequests =
    boundedWebSearchCount(
      (first?.webSearchRequests ?? 0) + (second?.webSearchRequests ?? 0),
    ) ?? 0;
  const citations = [
    ...(first?.citations ?? []),
    ...(second?.citations ?? []),
  ].slice(0, MAX_VENDOR_WEB_SEARCH_CITATIONS);
  const seenSources = new Set<string>();
  const sources: ModelWebSource[] = [];
  for (const src of [...(first?.sources ?? []), ...(second?.sources ?? [])]) {
    if (sources.length >= MAX_VENDOR_WEB_SEARCH_SOURCES) break;
    if (seenSources.has(src.url)) continue;
    seenSources.add(src.url);
    sources.push(src);
  }
  return {
    webSearchRequests: totalRequests,
    citations,
    sources,
  };
}

export function createSuspendedSourceDomainsReader(
  db: { sourcePolicy: Pick<PrismaClient['sourcePolicy'], 'findMany'> },
  ttlMs = 60_000,
): SuspendedSourceDomainsReader {
  let cached: { readonly domains: readonly string[]; readonly expiresAt: number } | null =
    null;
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
