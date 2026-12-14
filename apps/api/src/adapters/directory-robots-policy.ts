import { EgressBlockedError, isPublicHttpTransportFailure, type requestPublicHttp } from './guarded-http';

export const DIRECTORY_ROBOTS_DEFERRED_REASONS = ['timeout', 'upstream_5xx', 'rate_limited', 'network', 'invalid_rules'] as const;
type DeferredReason = typeof DIRECTORY_ROBOTS_DEFERRED_REASONS[number];
type CooldownOutcome =
  | { decision: 'denied'; reason: 'retry_after_limit' }
  | { decision: 'deferred'; reason: DeferredReason };
type RuleDecision =
  | { decision: 'allowed'; reason: 'rules' | 'no_rules' | 'allowlist_exception' }
  | { decision: 'denied'; reason: 'disallow' | 'access_denied' }
  | (CooldownOutcome & { retryAt: number });

export type DirectoryRobotsDecision = RuleDecision & { cache: 'hit' | 'miss'; httpStatus?: number };
export type DirectoryRobotsFailure = CooldownOutcome & { failureCount: number; httpStatus?: number };
export type DirectoryRobotsBackoff = DirectoryRobotsFailure & { retryAt: number };
export interface DirectoryRobotsCooldown {
  get(origin: string): Promise<{ active?: DirectoryRobotsBackoff; failureCount: number; serverTime: number }>;
  set(origin: string, durationMs: number, failure: DirectoryRobotsFailure): Promise<DirectoryRobotsBackoff>;
  clearExpired(origin: string): Promise<DirectoryRobotsBackoff | undefined>;
}

type PathRule = { pattern: string; allow: boolean; octets: number };
type Rules = { paths: PathRule[]; crawlDelayMs: number };
type Policy = {
  rules?: Rules;
  outcome?: RuleDecision;
  fetchedAt: number;
  expiresAt: number;
  httpStatus?: number;
  failureCount: number;
  knownCrawlDelayMs: number;
};
type Request = () => ReturnType<typeof requestPublicHttp>;

const cacheLimit = 2_000;
export const DIRECTORY_ROBOTS_MAX_BACKOFF_MS = 3_600_000;
const rulesTtl = 3_600_000;
const cache = new Map<string, Policy>();

function ttl(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value >= 1_000 && value <= rulesTtl ? value : fallback;
}

function parseRules(raw: string): Rules | undefined {
  const text = raw.replace(/^\uFEFF/u, '');
  if (text.includes('\uFFFD') || text.includes('\0') || /^\s*</u.test(text)) return undefined;

  type Group = { agents: string[]; paths: Array<{ pattern: string; allow: boolean }>; crawlDelayMs: number };
  const groups: Group[] = [];
  let group: Group | undefined;
  let sawRule = false;
  let hasContent = false;
  let hasSitemap = false;
  for (const line of text.split(/\r\n|[\r\n]/u)) {
    const statement = line.split('#', 1)[0]!.trim();
    if (!statement) continue;
    hasContent = true;
    const entry = /^([a-z-]+)\s*:\s*(.*)$/iu.exec(statement);
    if (!entry) continue;
    const field = entry[1]!.toLowerCase();
    const value = entry[2]!;
    if (field === 'user-agent') {
      const token = /^(?:([a-z_-][a-z0-9_-]*)(?:\/[a-z0-9_.-]+)?|(\*))$/iu.exec(value);
      const agent = (token?.[1] ?? token?.[2])?.toLowerCase();
      if (!agent) continue;
      if (!group || sawRule) {
        group = { agents: [], paths: [], crawlDelayMs: 0 };
        groups.push(group);
        sawRule = false;
      }
      group.agents.push(agent);
    } else if (field === 'sitemap' && URL.canParse(value)) {
      hasSitemap = true;
    } else if (group && (field === 'allow' || field === 'disallow' || field === 'crawl-delay')) {
      if (field === 'crawl-delay' && /^(?:\d+(?:\.\d*)?|\.\d+)$/u.test(value)) {
        const milliseconds = Math.min(60_000, Math.ceil(Number(value) * 1_000));
        group.crawlDelayMs = Math.max(group.crawlDelayMs, milliseconds);
        sawRule = true;
      } else if (field !== 'crawl-delay' && (!value || /^[/*]/u.test(value))) {
        if (value) group.paths.push({ pattern: value, allow: field === 'allow' });
        sawRule = true;
      }
    }
  }
  if (hasContent && !groups.length && !hasSitemap) return undefined;
  const agent = groups.some(row => row.agents.includes('globalbot')) ? 'globalbot' : '*';
  const selected = groups.filter(row => row.agents.includes(agent));
  return {
    paths: selected.flatMap(row => row.paths.map(({ pattern, allow }) => {
      const normalized = normalizePath(pattern).replace(/\*+/gu, '*');
      return { pattern: normalized, allow, octets: normalized.replace(/%[a-f\d]{2}/giu, 'x').length };
    })),
    crawlDelayMs: Math.max(0, ...selected.map(row => row.crawlDelayMs)),
  };
}

function normalizePath(path: string): string {
  return encodeURI(path).replace(/%25([a-f\d]{2})/giu, (_, hex: string) => {
    const ascii = String.fromCharCode(parseInt(hex, 16));
    return /^[\w.~-]$/u.test(ascii) ? ascii : `%${hex.toUpperCase()}`;
  });
}

function retryAfter(value: string | undefined, now: number): number {
  if (!value) return 0;
  const normalized = value.trim();
  // A digit string too large for Number still represents a stop beyond our cap.
  if (/^\d+$/u.test(normalized)) return Number(normalized) * 1_000;
  return Math.max(0, (Date.parse(normalized) || 0) - now);
}

function blockedPolicy(backoff: DirectoryRobotsBackoff) {
  const { failureCount: _failureCount, httpStatus, ...outcome } = backoff;
  return { rules: undefined, outcome, httpStatus, fetchedAt: 0 };
}

export async function directoryRobotsPolicy(
  origin: string, request: Request, requestFailed: () => boolean, cooldown?: DirectoryRobotsCooldown,
) {
  const shared = await cooldown?.get(origin);
  if (shared?.active) return { policy: blockedPolicy(shared.active), cache: 'hit' as const };
  const cached = cache.get(origin);
  if (cached && cached.expiresAt > Date.now() && (!cooldown || !cached.failureCount)) {
    return { policy: cached, cache: 'hit' as const };
  }
  let rules: Rules | undefined;
  let absent = false;
  let failure: DeferredReason | undefined;
  let accessDenied = false;
  let retryHeader: string | undefined;
  let httpStatus: number | undefined;
  try {
    const response = await request();
    retryHeader = response.headers['retry-after'];
    httpStatus = response.status;
    if (response.status === 200) {
      rules = parseRules(response.text);
      if (!rules) failure = 'invalid_rules';
    } else if ([401, 403, 407, 451].includes(response.status)) {
      accessDenied = true;
    } else if (response.status === 408) {
      failure = 'timeout';
    } else if (response.status === 429) {
      failure = 'rate_limited';
    } else if (response.status >= 500) {
      failure = 'upstream_5xx';
    } else if (response.status >= 400 && response.status < 500) {
      absent = true;
    } else {
      failure = 'invalid_rules';
    }
  } catch (error) {
    if (requestFailed()) throw error;
    if (error instanceof Error && error.message === 'public_http_timeout') failure = 'timeout';
    else if (error instanceof EgressBlockedError &&
      ['response_too_large', 'invalid_content_encoding', 'too_many_redirects', 'invalid_redirect', 'robots_cross_origin'].includes(error.code)) failure = 'invalid_rules';
    else if (isPublicHttpTransportFailure(error) ||
        error instanceof EgressBlockedError && ['no_address', 'dns_lookup_failed'].includes(error.code)) failure = 'network';
    else throw error;
  }
  const fetchedAt = Date.now();
  const rememberedFailures = shared?.failureCount ?? cached?.failureCount ?? 0;
  const failureCount = failure ? Math.min(rememberedFailures + 1, 3) : 0;
  const knownCrawlDelayMs = failure ? cached?.knownCrawlDelayMs ?? 0 : rules?.crawlDelayMs ?? 0;
  let expiresAt = fetchedAt + (absent ? ttl('DIRECTORY_ROBOTS_NO_RULES_TTL_MS', 600_000)
    : accessDenied ? ttl('DIRECTORY_ROBOTS_ACCESS_DENIED_TTL_MS', rulesTtl)
    : rulesTtl);
  let outcome: RuleDecision | undefined = accessDenied ? { decision: 'denied', reason: 'access_denied' }
    : absent ? { decision: 'allowed', reason: 'no_rules' }
    : undefined;
  if (failure) {
    const wait = retryAfter(retryHeader, shared?.serverTime ?? fetchedAt);
    const decision: CooldownOutcome = wait > DIRECTORY_ROBOTS_MAX_BACKOFF_MS
      ? { decision: 'denied', reason: 'retry_after_limit' }
      : { decision: 'deferred', reason: failure };
    const waitMs = Math.min(DIRECTORY_ROBOTS_MAX_BACKOFF_MS, Math.max(wait, knownCrawlDelayMs,
      failure === 'rate_limited' ? ttl('DIRECTORY_ROBOTS_RATE_LIMIT_TTL_MS', 300_000) :
        ttl('DIRECTORY_ROBOTS_TEMPORARY_TTL_MS', 60_000) * [1, 5, 15][failureCount - 1]!));
    if (cooldown) {
      const active = await cooldown.set(origin, waitMs, { ...decision, httpStatus, failureCount });
      // A previously allowed local policy must be fetched again after a failed probe.
      expiresAt = fetchedAt;
      outcome = blockedPolicy(active).outcome;
      httpStatus = active.httpStatus;
    } else {
      expiresAt = fetchedAt + waitMs;
      outcome = { ...decision, retryAt: expiresAt };
    }
  } else if (shared) {
    const active = await cooldown?.clearExpired(origin);
    if (active) return { policy: blockedPolicy(active), cache: 'hit' as const };
  }
  const policy = { rules, outcome, fetchedAt, expiresAt, httpStatus, failureCount, knownCrawlDelayMs };
  cache.delete(origin);
  if (cache.size >= cacheLimit) {
    const oldest = cache.keys().next().value;
    if (oldest) cache.delete(oldest);
  }
  cache.set(origin, policy);
  return { policy, cache: 'miss' as const };
}

export function directoryRobotsPathDecision(
  policy: Pick<Policy, 'outcome' | 'rules'>, path: string, matches: (pattern: string, path: string) => boolean,
): RuleDecision {
  if (policy.outcome) return policy.outcome;
  const target = normalizePath(path);
  let longest = -1;
  let allow = true;
  for (const rule of policy.rules?.paths ?? []) {
    if (!matches(rule.pattern, target)) continue;
    if (rule.octets < longest || (rule.octets === longest && !rule.allow)) continue;
    longest = rule.octets;
    allow = rule.allow;
  }
  return allow ? { decision: 'allowed', reason: 'rules' } : { decision: 'denied', reason: 'disallow' };
}
