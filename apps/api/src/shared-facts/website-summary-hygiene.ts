import type { FreshnessTier } from './entity-graph-types';
import type { ObjectiveTradeRole } from './green-company-fact';
import { isCookieConsentOnlyText } from './cookie-consent-hygiene';

export const MIN_SKIP_CRAWL_SUMMARY_CHARS = 80;

/**
 * Explicit WAF, bot-challenge, captcha, and access-denied markers that indicate
 * an anti-bot or access-control block (separate from ordinary HTTP/DB error pages).
 */
const WAF_OR_BOT_CHALLENGE_RE =
  /\b(?:just\s+a\s+moment|attention\s+required|checking\s+your\s+browser|checking\s+if\s+the\s+site\s+connection\s+is\s+secure|verif(?:y|ying)\s+(?:that\s+)?you\s+are\s+(?:a\s+)?human|confirm(?:ing)?\s+(?:that\s+)?you\s+are\s+(?:a\s+)?human|are\s+you\s+a\s+robot|complete\s+the\s+security\s+check|security\s+check\s+to\s+access|sicherheits[üu]berpr[üu]fung|ddos\s+protection\s+by|cloudflare\s+ray\s+id|enable\s+javascript\s+and\s+cookies|please\s+enable\s+cookies|you\s+have\s+been\s+blocked|bot\s+protection|bot\s+detection|bot\s+challenge|access\s+denied|access\s+restricted|acesso\s+bloqueado|acc[eè]s\s+refus[eé]|zugriff\s+verweigert|accesso\s+negato|acceso\s+denegado|access\s+to\s+this\s+page\s+has\s+been\s+denied|403\s+forbidden|error\s+403|401\s+unauthorized|too\s+many\s+requests|error\s+1020|pardon\s+our\s+interruption|request\s+unsuccessful|incapsula\s+incident|sucuri\s+website\s+firewall|please\s+wait\s+while\s+we\s+redirect)\b/iu;

/** Exact hard WAF/challenge titles (never includes generic homepage titles like Home/Welcome/Index). */
const EXACT_HARD_WAF_CHALLENGE_RE =
  /^(?:access\s+denied|access\s+restricted|acesso\s+bloqueado|security\s+check|forbidden|captcha|cloudflare)$/iu;

/**
 * Ordinary HTTP 404/5xx and database error pages (soft 404, 503 unavailable, DB failure).
 * Must never poison company summaries, but must NOT be misclassified as WAF/bot blocks.
 */
const HTTP_OR_DB_ERROR_PAGE_RE =
  /\b(?:404\s+not\s+found|error\s+404|500\s+internal\s+server\s+error|502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+timeout|database\s+error|error\s+establishing\s+a\s+database\s+connection)\b/iu;

/** Exact ordinary error page titles (soft 404 / DB error). */
const EXACT_HTTP_OR_DB_ERROR_RE =
  /^(?:not\s+found|database\s+error)$/iu;

/**
 * Explicit site-down maintenance notices. Carefully avoids matching ordinary business
 * prose such as "operations and maintenance" (O&M), "scheduled maintenance" services,
 * or "500 MW solar parks under construction" on solar EPC / developer websites.
 */
const SITE_DOWN_MAINTENANCE_RE =
  /\b(?:(?:this\s+)?(?:site|website|web\s*site|page|store|shop|portal|server)\s+(?:is\s+)?(?:currently\s+)?(?:under\s+maintenance|down\s+for\s+maintenance|undergoing\s+(?:scheduled\s+)?maintenance|under\s+construction|coming\s+soon)|maintenance\s+mode|temporarily\s+unavailable\s+due\s+to\s+maintenance|wartungsmodus|wartungsarbeiten|site\s+en\s+maintenance|sito\s+in\s+manutenzione|sitio\s+en\s+mantenimiento)\b/iu;

/** Short leading placeholder notice only (<60 chars, e.g. "Under maintenance - check back soon"). */
const SHORT_PLACEHOLDER_PREFIX_RE =
  /^(?:under\s+maintenance|down\s+for\s+maintenance|scheduled\s+maintenance|under\s+construction|coming\s+soon)\b/iu;

/** Exact boilerplate-only stub strings (after stripping punctuation). */
const EXACT_STUB_TEXT_RE =
  /^(?:maintenance|under\s+maintenance|coming\s+soon|under\s+construction|access\s+denied|access\s+restricted|acesso\s+bloqueado|security\s+check|forbidden|error|not\s+found|database\s+error|home|welcome|index|untitled|redirecting|loading|please\s+wait|captcha|cloudflare|wartung|baustelle)$/iu;

/**
 * True WAF / bot-challenge / access-denied marker detector (excludes ordinary
 * HTTP 404/5xx and database error pages). Safe for per-domain breaker decisions.
 */
export function isHardWafChallengeText(text: string | null | undefined): boolean {
  if (typeof text !== 'string') return false;
  const normalized = text.replace(/\s+/gu, ' ').trim();
  if (!normalized) return false;
  if (WAF_OR_BOT_CHALLENGE_RE.test(normalized)) return true;
  const bare = normalized.replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  return bare.length > 0 && EXACT_HARD_WAF_CHALLENGE_RE.test(bare);
}

/**
 * Ordinary HTTP 404/5xx and database error page marker detector (e.g., soft 404
 * "Error 404", "404 Not Found", "503 Service Unavailable", DB connection error).
 */
export function isHardErrorPageText(text: string | null | undefined): boolean {
  if (typeof text !== 'string') return false;
  const normalized = text.replace(/\s+/gu, ' ').trim();
  if (!normalized) return false;
  if (HTTP_OR_DB_ERROR_PAGE_RE.test(normalized)) return true;
  const bare = normalized.replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  return bare.length > 0 && EXACT_HTTP_OR_DB_ERROR_RE.test(bare);
}

/**
 * Hard WAF / bot-challenge / HTTP-error / DB-error detector safe to run on `<title>` tags
 * without false-flagging generic homepage titles like `<title>Home</title>` or `<title>Welcome</title>`.
 */
export function isHardWafOrErrorText(text: string | null | undefined): boolean {
  return isHardWafChallengeText(text) || isHardErrorPageText(text);
}

export function isWafOrStubWebsiteSummary(summary: string | null | undefined): boolean {
  if (typeof summary !== 'string') return false;
  const normalized = summary.replace(/\s+/gu, ' ').trim();
  if (!normalized) return false;
  if (isHardWafOrErrorText(normalized)) return true;
  if (isCookieConsentOnlyText(normalized)) return true;
  if (SITE_DOWN_MAINTENANCE_RE.test(normalized)) return true;
  if (normalized.length < 60 && SHORT_PLACEHOLDER_PREFIX_RE.test(normalized)) return true;
  const bare = normalized.replace(/[^\p{L}\p{N}\s]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  return bare.length > 0 && EXACT_STUB_TEXT_RE.test(bare);
}

export interface SkipCrawlCompletenessInput {
  readonly freshnessTier?: FreshnessTier | null;
  readonly websiteSummary?: string | null;
  readonly summary?: string | null;
  readonly tradeRole?: ObjectiveTradeRole | string | null;
}

/**
 * Hot-cache gate for `skipCrawl = true`:
 * only complete, freshly verified company facts with a real non-stub summary (>= 80 chars)
 * and a classified trade role (`!== 'unknown'`) may skip live website crawling.
 */
export function isFactCompleteForSkipCrawl(fact: SkipCrawlCompletenessInput): boolean {
  if (fact.freshnessTier !== 'hot') return false;
  const summary = (fact.websiteSummary ?? fact.summary ?? '').replace(/\s+/gu, ' ').trim();
  if (summary.length < MIN_SKIP_CRAWL_SUMMARY_CHARS) return false;
  if (isWafOrStubWebsiteSummary(summary)) return false;
  if (!fact.tradeRole || fact.tradeRole === 'unknown') return false;
  return true;
}
