import { scrubPii } from '../common/pii-scrub';
import { isDirectoryFallbackBlockedHost } from '../discovery/source-policy-scope';
import { snippetBusinessTerms } from '../discovery/streaming/search-summary';
import { isPersonProfileUrl } from './durable-text';

const SOURCES = ['searxng/bing', 'searxng/yandex', 'serper/search', 'brave/web/search', 'exa/search'] as const;
export type SearchJudgeSource = typeof SOURCES[number];
export type SearchJudgeSnippet = Readonly<{ source: SearchJudgeSource; url: string; text: string }>;

type Grant = Readonly<{ source: SearchJudgeSource; url: string; expiresAt: number }>;
let cachedPolicy: string | undefined;
let grants: readonly Grant[] = [];

// A grant records a review of both the upstream endpoint and the exact publisher URL.
// The same policy cannot authorize retention or display because it has no such execution path.
function activeGrants(): readonly Grant[] {
  if (!/^(?:on|true|1)$/iu.test(process.env.SEARCH_JUDGE_SNIPPETS?.trim() ?? '')) return [];
  const policy = process.env.SEARCH_JUDGE_SNIPPET_GRANTS;
  if (policy !== cachedPolicy) {
    cachedPolicy = policy;
    grants = [];
    try {
      const raw: unknown = JSON.parse(policy ?? '[]');
      if (!Array.isArray(raw) || raw.length > 1_000) return [];
      grants = raw.flatMap((row: unknown): Grant[] => {
        if (!row || typeof row !== 'object') return [];
        const { source, url, expiresAt, reviewRef, purpose } = row as Record<string, unknown>;
        const expires = typeof expiresAt === 'string' ? Date.parse(expiresAt) : NaN;
        if (typeof source !== 'string' || !SOURCES.some(known => known === source) ||
            typeof url !== 'string' || approvedUrl(url) !== url || !Number.isFinite(expires) ||
            typeof reviewRef !== 'string' || !/^[\w./-]{1,120}$/u.test(reviewRef) ||
            purpose !== 'ephemeral_model_site_judgment') return [];
        return [{ source: source as SearchJudgeSource, url, expiresAt: expires }];
      });
    } catch {
      return [];
    }
  }
  const now = Date.now();
  return grants.filter(grant => grant.expiresAt > now);
}

function approvedUrl(raw: string): string | undefined {
  try {
    const url = new URL(raw);
    if (url.protocol !== 'https:' || url.username || url.password || url.port || url.search || url.hash ||
        !/^[a-z0-9.-]+\.[a-z]{2,}$/u.test(url.hostname) || isDirectoryFallbackBlockedHost(url.hostname) ||
        isPersonProfileUrl(raw)) return undefined;
    const path = decodeURIComponent(url.pathname);
    if (/(?:^|\/)(?:[~@]|author|authors|team|staff|people|profiles?|contact|contacts|personal|cv)(?:[-_./]|$)/iu.test(path)) return undefined;
    return url.href;
  } catch {
    return undefined;
  }
}

export function searchJudgeSourceEnabled(source: SearchJudgeSource): boolean {
  return activeGrants().some(grant => grant.source === source);
}

const EXTRA_TOPICS: Readonly<Record<string, RegExp>> = {
  'air compressors': /Druckluftkompressor|compresseurs? d.air|compressores? de ar|compresores? de aire|コンプレッサー/iu,
  'centrifugal pumps': /centrifugal pumps?|Kreiselpump|pompes? centrifuges?|bombas? centr[ií]fugas?|遠心ポンプ/iu,
  'conveyor belts': /conveyor belts?|fördergurt|bandes? transporteuses?|correias? transportadoras?|bandas? transportadoras?|コンベヤベルト/iu,
  'industrial packaging': /industrial packaging|Industrieverpackung|emballages? industriels?|embalagens? industriais?|embalajes? industriales?|工業用包装資材/iu,
  'industrial sensors': /industrial sensors?|Industriesensor|capteurs? industriels?|sensores? industria(?:is|les)|産業用センサー/iu,
  'hydraulic fittings': /hydraulic fittings?|Hydraulikverschraubung|raccords? hydrauliques?|conex(?:ões|iones) hidr[aá]ulicas?|油圧継手/iu,
  distribution: /Großhandel|Fachhändler|Vertrieb|distributeurs?|grossistes?|distribui(?:dor|ção|ción)|atacadista|mayorista|販売代理店|卸売/iu,
};
const PERSONAL_CUE = /[@\p{Nd}]|https?:|www\.|\b(?:byline|author|auteur|autor|contact|kontakt|tel|phone|fax|ceo|founder|fondateur|geschäftsführer)\b|投稿日|著者|代表取締役/iu;
const MAX_SNIPPET_CHARS = 240;
const sentenceSegments = new Intl.Segmenter(undefined, { granularity: 'sentence' });

function summarizeBusinessSentence(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 4_096) return undefined;
  const text = raw.normalize('NFKC').replace(/<[^<>]*>/gu, ' ').replace(/[\p{Cc}\p{Cf}]/gu, ' ');
  const scrubbed = scrubPii(text);
  if (scrubbed !== text || PERSONAL_CUE.test(scrubbed)) return undefined;
  for (const { segment } of sentenceSegments.segment(scrubbed)) {
    const sentence = segment.trim();
    if (!/\p{Sentence_Terminal}$/u.test(sentence)) continue;
    const terms = [...new Set([
      ...snippetBusinessTerms(sentence),
      ...Object.entries(EXTRA_TOPICS).flatMap(([term, pattern]) => pattern.test(sentence) ? [term] : []),
    ])].slice(0, 6);
    if (!terms.length) continue;
    // Build the short statement from controlled terms. Name detection alone cannot
    // prove that arbitrary multilingual text contains no personal names.
    const summary = `The search excerpt mentions ${terms.join(', ')}.`;
    if ([...summary].length <= MAX_SNIPPET_CHARS) return summary;
  }
  return undefined;
}

// The live row is the key. Neither ordinary ToolBroker settlement nor native v3
// receives a new result field. A restored v1 JSON row therefore cannot carry the
// side data, and unexpected enumerable fields still fail the existing projection.
const snippets = new WeakMap<object, SearchJudgeSnippet>();

export function rememberSearchJudgeEvidence(hit: { url: string }, source: SearchJudgeSource, raw: unknown): void {
  const url = approvedUrl(hit.url);
  if (!url || !activeGrants().some(grant => grant.source === source && grant.url === url)) return;
  const text = summarizeBusinessSentence(raw);
  if (text) snippets.set(hit, Object.freeze({ url, source, text }));
}

export function rememberSearxJudgeEvidence(
  hit: { url: string },
  result: { engine?: string; engines?: unknown; content?: string },
): void {
  if (Array.isArray(result.engines) && result.engines.some(engine => engine !== result.engine)) return;
  if (result.engine === 'bing' || result.engine === 'yandex') {
    rememberSearchJudgeEvidence(hit, `searxng/${result.engine}`, result.content);
  }
}

export function liveSearchJudgeEvidence(hit: object): SearchJudgeSnippet | undefined {
  const snippet = snippets.get(hit);
  return snippet && activeGrants().some(grant => grant.source === snippet.source && grant.url === snippet.url)
    ? snippet : undefined;
}

export function searchJudgeEvidenceEnabled(): boolean {
  return activeGrants().length > 0;
}
