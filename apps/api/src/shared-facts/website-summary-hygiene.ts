import type { FreshnessTier } from './entity-graph-types';
import type { ObjectiveTradeRole } from './green-company-fact';

export const MIN_SKIP_CRAWL_SUMMARY_CHARS = 80;

/**
 * Explicit WAF, bot-challenge, captcha, access-denied, and HTTP error page markers
 * that must never poison `platform_shared.company_fact` or allow `skipCrawl: true`.
 */
const WAF_OR_BOT_STUB_RE =
  /\b(?:just\s+a\s+moment|attention\s+required|checking\s+your\s+browser|checking\s+if\s+the\s+site\s+connection\s+is\s+secure|verif(?:y|ying)\s+(?:that\s+)?you\s+are\s+human|confirm(?:ing)?\s+(?:that\s+)?you\s+are\s+human|are\s+you\s+a\s+robot|complete\s+the\s+security\s+check|security\s+check\s+to\s+access|sicherheits[üu]berpr[üu]fung|ddos\s+protection\s+by|cloudflare\s+ray\s+id|enable\s+javascript\s+and\s+cookies|please\s+enable\s+cookies|you\s+have\s+been\s+blocked|bot\s+protection|bot\s+detection|bot\s+challenge|access\s+denied|access\s+restricted|acesso\s+bloqueado|acc[eè]s\s+refus[eé]|zugriff\s+verweigert|accesso\s+negato|acceso\s+denegado|access\s+to\s+this\s+page\s+has\s+been\s+denied|403\s+forbidden|error\s+403|401\s+unauthorized|404\s+not\s+found|error\s+404|500\s+internal\s+server\s+error|502\s+bad\s+gateway|503\s+service\s+unavailable|504\s+gateway\s+timeout|database\s+error|error\s+establishing\s+a\s+database\s+connection|too\s+many\s+requests|error\s+1020|pardon\s+our\s+interruption|request\s+unsuccessful|incapsula\s+incident|sucuri\s+website\s+firewall|please\s+wait\s+while\s+we\s+redirect)\b/iu;

/**
 * Maintenance-page / placeholder notices. Carefully avoids matching ordinary business
 * prose such as "operations and maintenance" (O&M) on solar EPC / industrial sites.
 */
const MAINTENANCE_OR_PLACEHOLDER_STUB_RE =
  /\b(?:under\s+maintenance|down\s+for\s+maintenance|scheduled\s+maintenance|maintenance\s+mode|site\s+(?:is\s+)?(?:currently\s+)?(?:under|down\s+for)\s+maintenance|website\s+(?:is\s+)?(?:currently\s+)?(?:under|down\s+for)\s+maintenance|temporarily\s+unavailable\s+due\s+to\s+maintenance|wartungsmodus|wartungsarbeiten|site\s+en\s+maintenance|sito\s+in\s+manutenzione|sitio\s+en\s+mantenimiento|under\s+construction|coming\s+soon)\b/iu;

/** Exact boilerplate-only stub strings (after stripping punctuation). */
const EXACT_STUB_TEXT_RE =
  /^(?:maintenance|under\s+maintenance|coming\s+soon|under\s+construction|access\s+denied|access\s+restricted|acesso\s+bloqueado|security\s+check|forbidden|error|not\s+found|database\s+error|home|welcome|index|untitled|redirecting|loading|please\s+wait|captcha|cloudflare|wartung|baustelle)$/iu;

export function isWafOrStubWebsiteSummary(summary: string | null | undefined): boolean {
  if (typeof summary !== 'string') return false;
  const normalized = summary.replace(/\s+/gu, ' ').trim();
  if (!normalized) return false;
  if (WAF_OR_BOT_STUB_RE.test(normalized)) return true;
  if (MAINTENANCE_OR_PLACEHOLDER_STUB_RE.test(normalized)) return true;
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
