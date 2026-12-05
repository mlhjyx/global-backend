import { EgressBlockedError, isPublicHttpTransportFailure, type requestPublicHttp } from './guarded-http';

type RuleDecision =
  | { decision: 'allowed'; reason: 'rules' | 'no_rules' }
  | { decision: 'denied'; reason: 'disallow' | 'access_denied' }
  | { decision: 'deferred'; reason: 'timeout' | 'upstream_5xx' | 'rate_limited' | 'network' | 'invalid_rules'; retryAt: number };

export type DirectoryRobotsDecision = RuleDecision & { cache: 'hit' | 'miss'; httpStatus?: number };
export type DirectoryRobotsBackoff = Extract<RuleDecision, { decision: 'deferred' }> & { httpStatus?: number };
export interface DirectoryRobotsCooldown {
  get(origin: string): Promise<DirectoryRobotsBackoff | undefined>;
  set(origin: string, backoff: DirectoryRobotsBackoff): Promise<void>;
}

type PathRule = { pattern: string; allow: boolean };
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

export const DIRECTORY_ROBOTS_CACHE_LIMIT = 2_000;
const rulesTtl = 3_600_000;
const cache = new Map<string, Policy>();

function ttl(name: string, fallback: number): number {
  const value = Number(process.env[name]);
  return Number.isSafeInteger(value) && value >= 1_000 && value <= rulesTtl ? value : fallback;
}

function parseRules(text: string): Rules | undefined {
  if (text.includes('\uFFFD') || text.includes('\0') || /^\s*</u.test(text)) return undefined;
  const groups: Array<{ agents: string[]; paths: PathRule[]; crawlDelayMs: number }> = [];
  let group = { agents: [] as string[], paths: [] as PathRule[], crawlDelayMs: 0 };
  let sawDirective = false;
  for (const line of text.split(/\r\n|[\r\n]/u)) {
    const entry = /^\s*([a-z-]+)\s*:\s*(.*?)\s*$/iu.exec(line.split('#', 1)[0]!);
    if (!entry) {
      if (/^\s*(?:user-agent|disallow|allow|crawl-delay)(?:\s|$)/iu.test(line)) return undefined;
      continue;
    }
    const field = entry[1]!.toLowerCase();
    const value = entry[2]!;
    if (field === 'user-agent') {
      if (!value) return undefined;
      if (sawDirective || !groups.length) {
        group = { agents: [], paths: [], crawlDelayMs: 0 };
        groups.push(group);
        sawDirective = false;
      }
      group.agents.push(value.toLowerCase().replace(/^globalbot\/1\.0$/u, 'globalbot'));
    } else if (group.agents.length && (field === 'allow' || field === 'disallow' || field === 'crawl-delay')) {
      sawDirective = true;
      if (!value) continue;
      if (field === 'crawl-delay') {
        const seconds = Number(value);
        group.crawlDelayMs = Math.max(group.crawlDelayMs,
          Number.isFinite(seconds) && seconds >= 0 ? Math.ceil(seconds * 1_000) : Infinity);
      } else {
        if (!value.startsWith('/') || /%(?![a-f\d]{2})/iu.test(value)) return undefined;
        group.paths.push({ pattern: normalizePath(value), allow: field === 'allow' });
      }
    }
  }
  if (!groups.length && text.split(/\r\n|[\r\n]/u).some(line => line.split('#', 1)[0]!.trim() && !/^\s*sitemap\s*:/iu.test(line))) {
    return undefined;
  }
  const agent = groups.some(row => row.agents.includes('globalbot')) ? 'globalbot' : '*';
  const selected = groups.filter(row => row.agents.includes(agent));
  return {
    paths: selected.flatMap(row => row.paths),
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
  const wait = /^\d+$/u.test(value) ? Number(value) * 1_000 : Date.parse(value) - now;
  return Number.isFinite(wait) ? Math.min(Number.MAX_SAFE_INTEGER - now, Math.max(0, wait)) : 0;
}

export async function directoryRobotsPolicy(
  origin: string, request: Request, requestFailed: () => boolean, cooldown?: DirectoryRobotsCooldown,
) {
  const shared = await cooldown?.get(origin);
  if (shared && shared.retryAt > Date.now()) {
    const { httpStatus, ...outcome } = shared;
    return { policy: { outcome, httpStatus, rules: undefined, fetchedAt: 0 }, cache: 'hit' as const };
  }
  const cached = cache.get(origin);
  if (cached && cached.expiresAt > Date.now()) return { policy: cached, cache: 'hit' as const };
  let rules: Rules | undefined;
  let absent = false;
  let failure: Extract<RuleDecision, { decision: 'deferred' }>['reason'] | undefined;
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
    else if (error instanceof EgressBlockedError && ['response_too_large', 'invalid_content_encoding'].includes(error.code)) failure = 'invalid_rules';
    else if (isPublicHttpTransportFailure(error) ||
        error instanceof EgressBlockedError && ['no_address', 'dns_lookup_failed'].includes(error.code)) failure = 'network';
    else throw error;
  }
  const fetchedAt = Date.now();
  const failureCount = failure ? Math.min((cached?.failureCount ?? 0) + 1, 3) : 0;
  const knownCrawlDelayMs = failure ? cached?.knownCrawlDelayMs ?? 0 : rules?.crawlDelayMs ?? 0;
  const expiresAt = fetchedAt + (failure
    ? Math.max(
        failure === 'rate_limited' ? ttl('DIRECTORY_ROBOTS_RATE_LIMIT_TTL_MS', 300_000) :
          Math.min(rulesTtl, ttl('DIRECTORY_ROBOTS_TEMPORARY_TTL_MS', 60_000) * [1, 5, 15][failureCount - 1]!),
        retryAfter(retryHeader, fetchedAt),
        Number.isFinite(knownCrawlDelayMs) ? knownCrawlDelayMs : rulesTtl,
      )
    : absent ? ttl('DIRECTORY_ROBOTS_NO_RULES_TTL_MS', 600_000)
    : accessDenied ? ttl('DIRECTORY_ROBOTS_ACCESS_DENIED_TTL_MS', rulesTtl)
    : rulesTtl);
  const outcome: RuleDecision | undefined = failure
    ? { decision: 'deferred', reason: failure, retryAt: expiresAt }
    : accessDenied ? { decision: 'denied', reason: 'access_denied' }
    : absent ? { decision: 'allowed', reason: 'no_rules' }
    : undefined;
  if (outcome?.decision === 'deferred') {
    await cooldown?.set(origin, { ...outcome, ...(httpStatus ? { httpStatus } : {}) });
  }
  const policy = { rules, outcome, fetchedAt, expiresAt, httpStatus, failureCount, knownCrawlDelayMs };
  cache.delete(origin);
  if (cache.size >= DIRECTORY_ROBOTS_CACHE_LIMIT) {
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
    const length = rule.pattern.replace(/\*/gu, '').replace(/\$$/u, '').replace(/%[a-f\d]{2}/giu, 'x').length;
    if (length < longest || (length === longest && !rule.allow)) continue;
    longest = length;
    allow = rule.allow;
  }
  return allow ? { decision: 'allowed', reason: 'rules' } : { decision: 'denied', reason: 'disallow' };
}
