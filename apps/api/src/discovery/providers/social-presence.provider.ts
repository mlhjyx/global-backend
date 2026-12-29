import { photoGrant } from '../../contact-avatar/policy';
import { liveExaAvatar } from '../../adapters/exa-people-avatar';
import { searchMarketForCountry, type SearchMarket } from '../search-localization';
import { isContactSourceTimeout } from '../../execution-limits/contact-source-clock';
import { ModelGateway } from '../../model-gateway/model-gateway';
import { getTask } from '../../ai-tasks/task-registry';
import type { ExecutionBroker, ToolContext } from '../../tools/tool-contract';
import { isTerminalExternalActionPolicyDenied } from '../../tools/tool-contract';
import {
  ContactDiscoveryAdapter,
  ContactDiscoveryContext,
  ContactDiscoveryResult,
  ExecutionContext,
  ProviderContactRecord,
} from '../provider-contract';
import {
  MAX_CONTACTS_PER_DISCOVERY_ADAPTER,
  MAX_SOCIAL_DORKS,
  MAX_SOCIAL_EXA_PEOPLE_QUERIES,
  MAX_SOCIAL_PROFILE_FETCHES,
  MAX_SOCIAL_SERPER_QUERIES,
} from '../execution-envelope';
import type { RuntimeTelemetry } from '../../model-runtime/types';
import { SearxngLookupUnavailable } from '../../adapters/searxng';
import { isExecutionControlError } from '../../execution-limits/execution-control-error';
import { normalizePersonName } from '../person-name';
import { cleanEmail, cleanPhone } from '../../acquisition/clean';
import {
  buildBuyingCommitteeQueries,
  classifyContactBuyingRole,
  localizedCommitteeXrayQuery,
  prioritizeBuyingCommitteeContacts,
} from '../../enrichment/buying-committee';
import { resolveBuyingCommitteePackClauses } from '../pack-runtime-bridge';
import { ExtractedPerson, extractPeopleFromPage } from './contact-extraction';
import { isBusinessRoleMailbox, isRecruitmentMailbox } from '../contact-classifier';
import { companyEmailDomain } from './website-mailbox';
import { extractSocialSnippetContacts } from './website-personal-email';
import { headlineMentionsDifferentEmployer, scoreSocialAttribution } from './social-attribution';
import { matchesCompany } from './social-role-lexicon';
import { normalizeSocialProfileUrl, redactSocialSearchHighlights, redactSocialSearchText } from '../../tools/social-search-retention';

/**
 * 社媒/渠道联系人适配器（M2a 索引层 + M2b 档案/直抓层）。
 *
 * 三层降级（设计稿 §5.3b；D1 由产品负责人 2026-10-31 拍板，见
 * `docs/superpowers/plans/2026-10-31-contact-discovery.md`）：
 *  L1 档案副本 —— Wayback availability API 找快照，`http.get` 读 web.archive.org 副本
 *     （不触目标站；只认 3 年内、200 状态的快照，过旧档案只当不存在）；
 *  L2 公开页直抓 —— `social.fetch` 读无需登录的公开个人页。LinkedIn 是产品负责人显式
 *     接受的 robots 例外域：遇 401/403/429/999/验证码/登录墙当场停手，不重试、不绕过、
 *     不伪装、不换 IP；首次被拒即触发进程级熔断冷却 30 分钟，且不因单次成功清零。Xing 公开页实测是 SPA 壳（可见文本仅 "XING"），直抓无收益，只走 L1。
 *     抓取不走 http.get/crawl4ai：它们的 subject-bound 工件契约要求 URL 无 query/纯小写/
 *     数字 <9 位，而 Wayback availability 与快照 URL 天生违反（2026-11-01 验收 run
 *     1c233bb6 因此 FAILED）；`social.fetch` 用 typed projection 持久化，且 broker 按域
 *     ≤1 req/3s（Redis limiter，跨进程）。
 *  L3 搜索索引 —— `social.search` 只读已索引标题（M2a；个人主页 URL/标题即具名人，
 *     searxng.search 会按 personalData:false 把它们全部过滤，故用独立工具）。
 *
 * 铁律：永不登录、不绕验证码、不逆向平台 API；抽到的人必须同时命中「候选姓名」与
 * 「公司名」——泛词公司名（Technical/Industries/Solutions…）还须完整域名或多词全名短语级
 * 佐证，否则丢弃（防张冠李戴）。证据许可按层标注 public-index / public-archive / public-page。
 * 节流由 broker 的 perDomainCrawlDelayMs=3000 跨进程执行；熔断是进程级
 * 状态（API 与 worker 各一份），最坏为 3×进程数 次拒绝后全开——有意的保守边界。
 */

export type SearxResultLike = {
  url: string;
  title?: string;
  snippet?: string;
  highlights?: readonly string[];
};

const SOCIAL_PERSON_PAGE_LABEL = '社媒公开个人页文本';

export const SOCIAL_PERSON_HOSTS: readonly { host: string; pathPrefix: string }[] = Object.freeze([
  { host: 'linkedin.com', pathPrefix: '/in/' },
  // LinkedIn 旧版 /pub/ 个人页：social.search 保留它们，解析层必须一致接纳。
  { host: 'linkedin.com', pathPrefix: '/pub/' },
  { host: 'xing.com', pathPrefix: '/profile/' },
]);

/** 快照新鲜度上限：Wayback 常返回多年前的档案，过旧的职务/联系方式不能当现值落库。 */
const SNAPSHOT_MAX_AGE_YEARS = 3;
/** 直抓页面的原始 HTML 先截断再清洗（http.get 工件上限 3MB，全文清洗浪费内存）。 */
const RAW_HTML_SLICE_CHARS = 300_000;

function rethrowIfTerminal(error: unknown): void {
  // 抑制门拒绝是终态（对外动作政策否决）；工件存储不可用是平台故障——两者上抛。
  // 其余 ToolPolicyDenied（域名 SUSPENDED、主体绑定、allowedTools）只跳过本候选，
  // 绝不让一个域的策略拒绝拖垮整家公司的联系人发现。⚠ isTerminalExternalActionPolicyDenied
  // 对**任何** ToolPolicyDenied 都返回 true（见 tool-contract.ts），必须按 reason 精确先行判定。
  if (error && typeof error === 'object' && (error as { name?: unknown }).name === 'ToolPolicyDenied') {
    const reason = (error as { reason?: unknown }).reason;
    if (reason === 'suppression_action_gate' || reason === 'GENERIC_OPERATION_ARTIFACT_STORAGE_UNAVAILABLE') {
      throw error;
    }
    return;
  }
  if (isTerminalExternalActionPolicyDenied(error)) throw error;
  if (isExecutionControlError(error)) throw error;
}

/** Exa People tool (`social.search_exa_people`) enforces a hard 1..300 character limit. */
export const EXA_PEOPLE_QUERY_MAX_CHARS = 300;

function extractClausePhrases(clause: string | null | undefined): string[] {
  if (!clause) return [];
  const out: string[] = [];
  const seen = new Set<string>();
  const re = /"([^"]+)"|(\S+)/gu;
  let match: RegExpExecArray | null;
  while ((match = re.exec(clause)) !== null) {
    const raw = (match[1] ?? match[2] ?? '').replace(/^[()]+|[()]+$/gu, '').trim();
    if (!raw || /^(?:or|and)$/iu.test(raw)) continue;
    const key = raw.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(/\s/u.test(raw) ? `"${raw}"` : raw);
  }
  return out;
}

function truncateOnTokenBoundary(text: string, maxChars: number): string {
  const cleaned = text.replace(/\s+/gu, ' ').trim();
  if (cleaned.length <= maxChars) return cleaned;
  if (maxChars <= 0) return '';
  const slice = cleaned.slice(0, maxChars);
  const lastSpace = slice.lastIndexOf(' ');
  const candidate = lastSpace >= Math.floor(maxChars * 0.5) ? slice.slice(0, lastSpace).trim() : slice.trim();
  return candidate.length > 0 ? candidate : cleaned.slice(0, maxChars).trim();
}

/**
 * Compacts an Exa People buying-committee query so it is strictly within `1..maxChars`
 * (default 300) without ever slicing mid-token or leaving unbalanced quotes / dangling ORs.
 * Always preserves company name + domain first, then packs high-priority buying-committee
 * role keywords across sourcing > technical > executive tracks.
 */
export function compactExaPeopleQuery(
  input: {
    readonly rawQuery: string;
    readonly companyName: string;
    readonly domain?: string | null;
    readonly country?: string | null;
    readonly industry?: string | null;
  },
  maxChars = EXA_PEOPLE_QUERY_MAX_CHARS,
): string {
  const cap = Math.max(1, Math.trunc(maxChars));
  const normalizedRaw = input.rawQuery.replace(/\s+/gu, ' ').trim();
  if (normalizedRaw.length >= 1 && normalizedRaw.length <= cap) {
    return normalizedRaw;
  }

  const cleanCompany = input.companyName.replace(/["\r\n]+/gu, ' ').replace(/\s+/gu, ' ').trim();
  const cleanDomain = (input.domain ?? '').trim().toLowerCase().replace(/^https?:\/\//u, '').replace(/\/.*$/u, '');

  let anchor = [cleanCompany, cleanDomain].filter(Boolean).join(' ').trim();
  if (!anchor) {
    return truncateOnTokenBoundary(normalizedRaw, cap);
  }
  if (anchor.length > cap) {
    if (cleanDomain && cleanDomain.length + 2 < cap) {
      const nameBudget = cap - cleanDomain.length - 1;
      const compactName = truncateOnTokenBoundary(cleanCompany, nameBudget);
      anchor = compactName ? `${compactName} ${cleanDomain}` : cleanDomain.slice(0, cap);
    } else {
      anchor = truncateOnTokenBoundary(anchor, cap);
    }
    return anchor.slice(0, cap).trim();
  }

  const clauses = resolveBuyingCommitteePackClauses(input.country, input.industry);
  const sourcing = extractClausePhrases(clauses.sourcing);
  const technical = extractClausePhrases(clauses.technical);
  const executive = extractClausePhrases(clauses.executive);

  // Priority-ordered role list: first ensure coverage of all 3 committee tracks
  // (sourcing > technical > executive), then fill remaining budget by priority.
  const orderedRoles: string[] = [];
  const seenRole = new Set<string>();
  const pushUnique = (terms: readonly string[]) => {
    for (const term of terms) {
      const key = term.replace(/^"|"$/gu, '').toLowerCase();
      if (!key || seenRole.has(key)) continue;
      seenRole.add(key);
      orderedRoles.push(term);
    }
  };
  pushUnique(sourcing.slice(0, 2));
  pushUnique(technical.slice(0, 2));
  pushUnique(executive.slice(0, 2));
  pushUnique(sourcing.slice(2));
  pushUnique(technical.slice(2));
  pushUnique(executive.slice(2));

  // Fallback for callers passing custom role terms directly in `rawQuery` beyond pack defaults.
  if (orderedRoles.length === 0) {
    const anchorLower = anchor.toLowerCase();
    for (const phrase of extractClausePhrases(normalizedRaw)) {
      const bare = phrase.replace(/^"|"$/gu, '').toLowerCase();
      if (anchorLower.includes(bare)) continue;
      pushUnique([phrase]);
    }
  }

  let current = anchor;
  for (const role of orderedRoles) {
    const next = `${current} ${role}`;
    if (next.length <= cap) {
      current = next;
    }
  }
  return current;
}

/** 社媒 dork：公司名 + 目标角色（LinkedIn / Xing），有域名时补一条域名锚定。 */
export function buildSocialDorks(company: { name: string; domain?: string; country?: string }, roles: readonly string[]): string[] {
  const name = company.name.trim().replace(/"/g, '');
  if (!name) return [];
  const roleHint = roles
    .map((role) => role.trim().replace(/"/g, ''))
    .filter((role) => role.length > 0)
    .slice(0, 3)
    .map((role) => `"${role}"`)
    .join(' OR ');
  const localizedCommittee = roleHint ? null : localizedCommitteeXrayQuery(company);
  const queries = [
    `site:linkedin.com/in "${name}"`,
    `site:xing.com/profile "${name}"`,
    localizedCommittee ?? `site:linkedin.com/in "${name}" ${roleHint}`.trim(),
  ];
  if (company.domain) {
    queries.push(`site:linkedin.com/in "${company.name.trim()}" "${company.domain}"`);
  }
  return [...new Set(queries)].slice(0, MAX_SOCIAL_DORKS);
}

const HEADLINE_SEGMENT = /\s*[|·]\s*|\s+[–—-]\s+/;

/**
 * S3 审查裁定：社媒片段/个人页正文是否明确出现现任在职信号（Present / Current / 现任 / heute / seit YYYY 等）。
 * 仅在明确出现时才把社媒联系人标为 `affiliation_status='CURRENT'`，否则留空避免把前员工误标为在职。
 */
const EXPLICIT_CURRENT_AFFILIATION_RE =
  /(?:(?:\d{4}|jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z.]*\s*[-–—]\s*(?:present|heute|aktuell|aujourd['’]hui|oggi|actualidad|heden|至今|现在))|\b(?:currently\s+(?:at|with|serving|working|leading|head|director|manager|vp|chief|employed)|current\s+(?:role|position|title|company|employer)|seit\s+\d{4}|depuis\s+\d{4}|dal\s+\d{4}|desde\s+\d{4})\b|(?:^|[\s|·•–—(])(?:present|current|aktuell|heute)(?:$|[\s|·•–—),:])|(?:现任|在职)/iu;

export function hasExplicitCurrentAffiliationCue(
  texts: readonly (string | undefined)[],
): boolean {
  return texts.some((text) => typeof text === 'string' && EXPLICIT_CURRENT_AFFILIATION_RE.test(text));
}

/** 解析社媒标题：「姓名 – 职务 – 公司 | 平台」；返回姓名与职务片段。 */
export function parseSocialHeadline(title: string): { fullName: string; title?: string } | null {
  const segments = title
    .split(HEADLINE_SEGMENT)
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0 && !/^(linkedin|xing)$/i.test(segment));
  if (!segments.length) return null;
  const fullName = segments[0]!;
  const words = fullName.split(/\s+/).filter(Boolean);
  if (words.length < 2 || words.length > 6) return null;
  const role = segments.length > 1 ? segments[1] : undefined;
  return { fullName, ...(role ? { title: role } : {}) };
}

/**
 * 只保留个人主页 URL，并由 Fellegi-Sunter v1 模型综合 slug / title / snippet / highlights 归因；
 * 公司或职位佐证不足的一律丢弃（防张冠李戴）。
 */
export function parseSocialResults(
  results: readonly SearxResultLike[],
  company: { name: string; domain?: string; country?: string },
  onDropped?: (reason: 'namesake' | 'organisation' | 'uninformative' | 'generic_name') => void,
  observedAt = new Date().toISOString(),
  options?: { readonly companyPhones?: readonly string[]; readonly exaWorkspaceId?: string },
): ProviderContactRecord[] {
  const found = new Map<string, ProviderContactRecord>();
  for (const result of results) {
    const safeUrl = normalizeSocialProfileUrl(result?.url);
    if (!safeUrl) continue;
    const url = new URL(safeUrl);
    const spec = SOCIAL_PERSON_HOSTS.find(
      (candidate) =>
        (url.hostname === candidate.host || url.hostname.endsWith(`.${candidate.host}`)) &&
        url.pathname.startsWith(candidate.pathPrefix),
    );
    if (!spec) continue;
    // PR-3 + B2：搜索标题/摘要/高亮做标准化但不抹除公开邮箱与电话；
    // `scoreSocialAttribution` 内部会在脱敏副本上打分归因，归因 ACCEPTED 后再从明文摘要抽取联系方式。
    const cleanedTitle = redactSocialSearchText(result.title, 2000);
    const cleanedSnippet = redactSocialSearchText(result.snippet);
    const cleanedHighlights = redactSocialSearchHighlights(result.highlights);
    const attribution = scoreSocialAttribution({
      url: safeUrl,
      title: cleanedTitle,
      snippet: cleanedSnippet,
      highlights: cleanedHighlights,
    }, company);
    if (attribution.decision !== 'ACCEPTED' || !attribution.fullName) {
      if (attribution.dropReason) {
        onDropped?.(attribution.dropReason);
      } else if (attribution.decision === 'REVIEW') {
        onDropped?.('namesake');
      }
      continue;
    }
    const key = `${url.hostname}${url.pathname}`.replace(/\/+$/, '').toLowerCase();
    if (found.has(key)) continue;
    const roleCls = classifyContactBuyingRole(attribution.parsedTitle);
    const profileUrl = `https://${url.hostname}${url.pathname}`;
    const snippetContacts = extractSocialSnippetContacts(
      [cleanedTitle, cleanedSnippet, ...(cleanedHighlights ?? [])],
      attribution.fullName,
      company,
      profileUrl,
      options,
    );
    const hasCurrentCue = hasExplicitCurrentAffiliationCue([
      cleanedTitle,
      cleanedSnippet,
      ...(cleanedHighlights ?? []),
    ]);
    const avatarCandidate = options?.exaWorkspaceId && cleanedTitle && !headlineMentionsDifferentEmployer(cleanedTitle, company)
      ? liveExaAvatar(result, options.exaWorkspaceId, profileUrl, attribution.fullName, company)
      : undefined;
    found.set(key, {
      ...(avatarCandidate ? { avatarCandidate } : {}),
      observationRef: url.origin + url.pathname,
      externalId: key,
      fullName: attribution.fullName,
      ...(attribution.parsedTitle ? { title: attribution.parsedTitle } : {}),
      ...(roleCls.department ? { department: roleCls.department } : {}),
      ...(roleCls.seniority ? { seniority: roleCls.seniority } : {}),
      ...(roleCls.buyingRole ? { buyingRole: roleCls.buyingRole } : {}),
      isTargetRole: roleCls.isTargetRole,
      ...(snippetContacts.email ? { email: snippetContacts.email, emailSourcePage: profileUrl } : {}),
      ...(snippetContacts.phone ? { phone: snippetContacts.phone } : {}),
      ...(snippetContacts.phone && snippetContacts.phoneType
        ? { phoneType: snippetContacts.phoneType }
        : {}),
      ...(snippetContacts.phone && snippetContacts.phoneExt
        ? { phoneExt: snippetContacts.phoneExt }
        : {}),
      ...(snippetContacts.whatsapp ? { whatsapp: snippetContacts.whatsapp } : {}),
      ...(spec.host === 'linkedin.com'
        ? { linkedin: profileUrl }
        : spec.host === 'xing.com'
          ? { xing: profileUrl }
          : {}),
      personalData: true,
      sourcePage: profileUrl,
      observedAt,
      acquisitionMethod: 'social_xray',
      ...(attribution.parsedTitle ? { titleSourceMethod: 'social_xray' as const } : {}),
      identityConfidence: 72,
      ...(hasCurrentCue ? { affiliationStatus: 'CURRENT' as const } : {}),
      roleStatus: attribution.parsedTitle ? 'CONTEXT_INFERRED' : 'UNKNOWN_NEEDS_ENRICH',
      license: 'public-index',
    });
  }
  return [...found.values()];
}

/**
 * Wayback availability 响应 → 快照 URL：只认 web.archive.org 的 200 快照，
 * http 归一为 https（availability API 实测返回 http://），且快照必须在
 * {@link SNAPSHOT_MAX_AGE_YEARS} 年内（过旧的档案当作没有，落回直抓层）。
 */
export function pickWaybackSnapshot(availability: unknown, nowMs = Date.now()): string | null {
  if (!availability || typeof availability !== 'object') return null;
  const snapshots = (availability as { archived_snapshots?: unknown }).archived_snapshots;
  if (!snapshots || typeof snapshots !== 'object') return null;
  const closest = (snapshots as { closest?: unknown }).closest;
  if (!closest || typeof closest !== 'object') return null;
  const { url, status } = closest as { url?: unknown; status?: unknown };
  if (typeof url !== 'string') return null;
  if (status !== undefined && String(status) !== '200') return null;
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
  if (parsed.hostname !== 'web.archive.org') return null;
  const stamp = /^\/web\/(\d{4})(\d{2})(\d{2})/.exec(parsed.pathname);
  if (!stamp) return null;
  const year = Number(stamp[1]);
  const month = Number(stamp[2]);
  const day = Number(stamp[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  const capturedAt = Date.UTC(year, month - 1, day);
  const captured = new Date(capturedAt);
  // Date.UTC 会把 02-30 之类滚到下月：回读必须逐字段相等才是真实日期。
  if (captured.getUTCMonth() !== month - 1 || captured.getUTCDate() !== day) return null;
  if (capturedAt > nowMs + 24 * 3600_000) return null; // 未来时间戳不可信
  if (nowMs - capturedAt > SNAPSHOT_MAX_AGE_YEARS * 365 * 24 * 3600_000) return null;
  parsed.protocol = 'https:';
  return parsed.toString();
}

/**
 * 登录墙 / 验证码 / 反爬挑战页识别（D1 + PR-3 + S6：只认强信号，避免误判带登录弹窗脚本的正常公开页）：
 *  1) 强 URL 信号：最终跳转 URL 路径命中 `/authwall`、`/checkpoint`、`/login`、`/uas/login`；
 *  2) 强可见文本信号：剥离 `<script>`/`<style>` 后的可见正文出现明确拦截提示（如 "Sign in to view"、"Security verification"）；
 *  3) 原始 HTML 表单/验证码信号：仅当页面**没有任何正常个人资料内容**（缺少简历/职务段落或候选人姓名）时，
 *     若存在登录表单、验证码挑战容器或 `/authwall` / `/checkpoint/challenge` 入口才判为拦截页。
 */
export interface SocialLoginWallOptions {
  readonly finalUrl?: string;
  readonly visibleText?: string;
  readonly candidateName?: string;
}

const LOGIN_WALL_URL_PATH_RE = /\/(?:authwall|checkpoint(?:\/challenge)?|login|uas\/login)\b/iu;

const VISIBLE_LOGIN_WALL_PHRASE_RE =
  /sign in to (?:view|continue|see) |log in to (?:view|continue|see) |security verification|quick security check|verify (?:that )?you(?:'re| are) (?:a )?human|confirm you(?:'re| are) not a robot|complete (?:the )?(?:security check|captcha)|unusual traffic from your|bitte melden sie sich an, um|melden sie sich an, um zu (?:sehen|ansehen)/iu;

const RAW_HTML_LOGIN_FORM_OR_CHALLENGE_RE =
  /<form\b[^>]{0,300}(?:login|sign[-_]?in|authwall|session_password)|<input\b[^>]{0,200}type=["']?password["']?|<(?:\s*div|iframe|form|section)\b[^>]{0,200}(?:g-recaptcha|h-captcha|cf-turnstile|arkoselabs|funcaptcha|captcha[-_]challenge)|(?:href|action|content)=["'][^"']{0,200}\/(?:authwall|checkpoint\/challenge|uas\/login)/iu;

const PROFILE_CONTENT_CUE_RE =
  /\b(?:experience|education|about|skills|activity|certifications|languages|berufserfahrung|ausbildung|kenntnisse|tätigkeit|head\s+of|managing\s+director|director|manager|engineer|geschäftsführer|leiter|purchasing|procurement|sales|vertrieb|einkauf)\b/iu;

const PROFILE_HTML_STRUCTURE_RE =
  /<h1\b|"@type"\s*:\s*"Person"|property=["']og:type["'][^>]{0,80}content=["']profile["']/iu;

function isLoginWallUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl) return false;
  try {
    return LOGIN_WALL_URL_PATH_RE.test(new URL(rawUrl).pathname);
  } catch {
    return LOGIN_WALL_URL_PATH_RE.test(rawUrl);
  }
}

function hasPublicSocialProfileContent(
  rawInput: string,
  visibleText: string,
  candidateName?: string,
): boolean {
  if (visibleText.length < 120) return false;
  if (!PROFILE_CONTENT_CUE_RE.test(visibleText)) return false;
  if (candidateName) {
    return pageTextMentionsName(visibleText, candidateName);
  }
  return PROFILE_HTML_STRUCTURE_RE.test(rawInput);
}

export function isSocialLoginWall(textOrHtml: string, options?: SocialLoginWallOptions): boolean {
  if (isLoginWallUrl(options?.finalUrl)) return true;
  const looksLikeHtml = textOrHtml.includes('<');
  const visible =
    options?.visibleText !== undefined
      ? options.visibleText
      : looksLikeHtml
        ? htmlToVisibleText(textOrHtml)
        : textOrHtml;
  if (VISIBLE_LOGIN_WALL_PHRASE_RE.test(visible)) return true;
  if (!looksLikeHtml) return false;
  if (hasPublicSocialProfileContent(textOrHtml, visible, options?.candidateName)) {
    return false;
  }
  return RAW_HTML_LOGIN_FORM_OR_CHALLENGE_RE.test(textOrHtml);
}

/**
 * HTML 实体单遍解码（一次扫描、每个实体只解一次）：'&amp;lt;' → '&lt;' 而不是 '<'，
 * 杜绝链式 replace 的双重反转义（CodeQL js/double-escaping）。
 */
const HTML_ENTITY = /&(?:lt|gt|quot|apos|nbsp|amp|#0*39|#x0*27);/gi;
const HTML_ENTITY_VALUE: Readonly<Record<string, string>> = Object.freeze({
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&apos;': "'",
  '&nbsp;': ' ',
  '&amp;': '&',
  '&#39;': "'",
  '&#x27;': "'",
});

function decodeHtmlEntitiesOnce(value: string): string {
  return value.replace(HTML_ENTITY, (entity) => {
    const lower = entity.toLowerCase();
    if (lower === '&#39;' || lower === '&#x27;') return "'";
    // 归一数字实体的前导零形（&#039; / &#x027;）。
    if (/^&#0*39;$/u.test(lower)) return "'";
    if (/^&#x0*27;$/u.test(lower)) return "'";
    return HTML_ENTITY_VALUE[lower] ?? entity;
  });
}

/** 轻量 HTML→可见文本（Trafilatura 接入前的占位清洗；纯函数可测）。 */
export function htmlToVisibleText(html: string): string {
  return decodeHtmlEntitiesOnce(
    html
      // 结束标签允许空白与属性垃圾（'</script >'、'</script\t\n bar>'——HTML 分词器同样把它们
      // 当结束标签），否则脚本正文会漏进可见文本（CodeQL js/bad-tag-filter）。
      .replace(/<script\b[\s\S]*?<\/script[^>]*>/gi, ' ')
      .replace(/<style\b[\s\S]*?<\/style[^>]*>/gi, ' ')
      .replace(/<[^>]+>/g, ' '),
  )
    .replace(/\s+/g, ' ')
    .trim();
}

/** 熔断/节拍的归属键：国家子域（de./uk.）与 www 归并到注册域，避免按子域稀释熔断与限速。 */
export function socialHostKey(hostname: string): string {
  const host = hostname.toLowerCase().replace(/\.$/u, '').replace(/^www\./u, '');
  if (host === 'linkedin.com' || host.endsWith('.linkedin.com')) return 'linkedin.com';
  if (host === 'xing.com' || host.endsWith('.xing.com')) return 'xing.com';
  return host;
}

/** 姓名逐词折叠（小写、ß→ss、去变音、保 Unicode 字母），用于页面文本的姓名预检。 */
function foldForMatch(value: string): string {
  return value
    .toLowerCase()
    .replace(/ß/g, 'ss')
    .normalize('NFD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim();
}

/** 页面文本是否出现候选姓名的每个词（预检；不命中就不必发 LLM 调用）。
 *  token 同时接受德语转写与其去音标形（mueller ↔ muller），与文本折叠对齐。 */
export function pageTextMentionsName(text: string, fullName: string): boolean {
  const tokens = normalizePersonName(fullName)
    .split(' ')
    .filter(Boolean)
    .map(foldForMatch);
  if (!tokens.length || tokens.some((token) => token.length === 0)) return false;
  const haystack = ` ${foldForMatch(text)} `;
  const variantsOf = (token: string): string[] => [
    ...new Set([
      token,
      token.replace(/ae/g, 'a').replace(/oe/g, 'o').replace(/ue/g, 'u'),
    ]),
  ];
  return tokens.every((token) =>
    variantsOf(token).some((variant) => haystack.includes(` ${variant} `)),
  );
}

/** 从页面抽取结果里挑出「就是候选这个人」的记录；候选名的每个词都必须在抽取名里出现。 */
const foldTransliteration = (value: string): string =>
  value.replace(/ae/g, 'a').replace(/oe/g, 'o').replace(/ue/g, 'u');

export function pickCandidatePerson(
  people: readonly ExtractedPerson[],
  candidateName: string,
): ExtractedPerson | null {
  const target = normalizePersonName(candidateName);
  if (!target) return null;
  const targetFolded = foldTransliteration(target);
  const targetFoldedTokens = targetFolded.split(' ').filter(Boolean);
  for (const person of people) {
    const name = normalizePersonName(person.full_name ?? '');
    if (!name) continue;
    const folded = foldTransliteration(name);
    if (name === target || folded === targetFolded) return person;
    const tokens = name.split(' ').filter(Boolean);
    if (targetFoldedTokens.every((token) => tokens.includes(token))) return person;
    const foldedTokens = folded.split(' ').filter(Boolean);
    if (targetFoldedTokens.every((token) => foldedTokens.includes(token))) return person;
  }
  return null;
}

/**
 * 职位取值：页面抽取（更现职）优先，但只接受像「职位」的短串（≤80 字符、≤8 个词、
 * 不含 |）；否则保留索引标题里的职务（避免被噪声页头/句子覆盖掉更好的信息）。
 */
export function choosePersonTitle(
  indexTitle: string | undefined,
  extractedTitle: string | undefined,
): string | undefined {
  const extracted = extractedTitle?.trim();
  if (
    extracted &&
    extracted.length <= 80 &&
    extracted.split(/\s+/).filter(Boolean).length <= 8 &&
    !extracted.includes('|')
  ) {
    return extracted;
  }
  return indexTitle?.trim() || undefined;
}

interface SocialCircuitOptions {
  threshold?: number;
  cooldownMs?: number;
  now?: () => number;
}

/**
 * 进程级每域名熔断器（D1 + M3）：
 *  - 默认阈值 1：首次遇到反爬拒绝（401/403/429/999/验证码/登录墙）立即打开熔断并冷却 30 分钟，
 *    当场停掉整个进程内该域后续 L2 直抓；
 *  - 采用滑动窗口累计拒绝且 `recordSuccess` 不清零冷却期或窗口内拒绝计数，
 *    避免拒绝与成功交替出现时熔断永远打不开；
 *  - 只门控 L2 直抓；L1 档案层不触目标站，不受熔断影响。
 */
export class SocialHostCircuit {
  private readonly refusals = new Map<string, number[]>();
  private readonly openUntil = new Map<string, number>();
  private readonly now: () => number;

  constructor(private readonly opts: SocialCircuitOptions = {}) {
    this.now = opts.now ?? Date.now;
  }

  private cooldownMs(): number {
    return this.opts.cooldownMs ?? 30 * 60_000;
  }

  private threshold(): number {
    return this.opts.threshold ?? 1;
  }

  isOpen(host: string): boolean {
    const until = this.openUntil.get(host);
    if (!until) return false;
    const now = this.now();
    if (now >= until) {
      this.openUntil.delete(host);
      const windowStart = now - this.cooldownMs();
      const recent = (this.refusals.get(host) ?? []).filter((ts) => ts >= windowStart);
      if (recent.length > 0) this.refusals.set(host, recent);
      else this.refusals.delete(host);
      return false;
    }
    return true;
  }

  recordRefusal(host: string): void {
    const now = this.now();
    const windowStart = now - this.cooldownMs();
    const recent = (this.refusals.get(host) ?? []).filter((ts) => ts >= windowStart);
    recent.push(now);
    this.refusals.set(host, recent);
    if (recent.length >= this.threshold()) {
      this.openUntil.set(host, now + this.cooldownMs());
    }
  }

  recordSuccess(_host: string): void {
    // M3：滑动窗口模式，单次成功不清零既有拒绝计数或冷却期，防止交替成败绕过熔断。
  }
}

/** 进程级默认共享熔断器（同进程内所有未单独注入 circuit 的适配器实例共享领英熔断态）。 */
export const processSocialHostCircuit = new SocialHostCircuit();

type ProfilePage = {
  text: string;
  sourcePage: string;
  kind: 'archive' | 'live';
};

export class SocialPresenceContactAdapter implements ContactDiscoveryAdapter {
  readonly key = 'social_presence';
  private readonly circuit: SocialHostCircuit;

  constructor(
    private readonly deps: {
      broker?: ExecutionBroker;
      gateway?: ModelGateway;
      runtimeTelemetry?: RuntimeTelemetry;
      /** 测试注入：替换 LLM 抽取（默认走网关）；缺省且无 gateway 时只保留索引层结果、不发抓取。 */
      extract?: (
        url: string,
        text: string,
        ctx: ExecutionContext,
        sellerCtx?: ContactDiscoveryContext,
      ) => Promise<ExtractedPerson[]>;
      circuit?: SocialHostCircuit;
    },
  ) {
    this.circuit = deps.circuit ?? processSocialHostCircuit;
  }

  private toolCtx(ctx: ExecutionContext): ToolContext {
    return {
      ...ctx,
      taskContractId: 'contact.find_decision_makers',
      purpose: ['discovery', 'enrichment'],
    } as unknown as ToolContext;
  }

  private extractor():
    | ((
        url: string,
        text: string,
        ctx: ExecutionContext,
        sellerCtx?: ContactDiscoveryContext,
      ) => Promise<ExtractedPerson[]>)
    | null {
    if (this.deps.extract) return this.deps.extract;
    const gateway = this.deps.gateway;
    if (!gateway) return null;
    return (url, text, ctx, sellerCtx) =>
      extractPeopleFromPage(
        gateway,
        getTask('contact.find_decision_makers'),
        { url, text, label: SOCIAL_PERSON_PAGE_LABEL },
        ctx,
        {
          seller: sellerCtx?.seller,
          target_roles: sellerCtx?.targetRoles,
          offering: sellerCtx?.offering,
        },
        this.deps.runtimeTelemetry,
      );
  }

  private ingestSocialHits(
    hits: readonly SearxResultLike[],
    company: { name: string; domain?: string; country?: string },
    seen: Map<string, ProviderContactRecord>,
    bump: (name: string) => void,
    companyPhones?: readonly string[],
    exaWorkspaceId?: string,
  ): void {
    for (const contact of parseSocialResults(
      hits,
      company,
      (reason) => bump(`social_${reason}_dropped`),
      undefined,
      { companyPhones, exaWorkspaceId },
    )) {
      if (!seen.has(contact.externalId)) seen.set(contact.externalId, contact);
    }
  }

  /**
   * 4 轨社媒商业搜人编排（Batch 1.8A）：
   *  1) Exa People（1 次，`social.search_exa_people`）；
   *  2) Serper LinkedIn X-Ray（≤2 次，`social.search_serper`，累计命中 ≥8 提前收敛）；
   *  3) 仅当两者均降级/失败或累计去重命中 <3 时，再走 SearXNG `social.search` 兜底（DE/AT/CH 保留 Xing）。
   */
  private async runMultiTrackSocialSearch(
    broker: ExecutionBroker,
    company: { name: string; domain?: string; country?: string },
    ctx: ExecutionContext,
    sellerCtx: ContactDiscoveryContext | undefined,
    seen: Map<string, ProviderContactRecord>,
    bump: (name: string) => void,
  ): Promise<number> {
    let costCents = 0;
    const plan = buildBuyingCommitteeQueries({
      companyName: company.name,
      domain: company.domain,
      country: company.country,
    });
    const gl = company.country && /^[a-z]{2}$/iu.test(company.country.trim())
      ? company.country.trim().toLowerCase()
      : undefined;

    const market = searchMarketForCountry(company.country);
    let exaSucceeded = false;
    const exaPeopleQuery = plan.exaPeopleQuery
      ? compactExaPeopleQuery({
          rawQuery: plan.exaPeopleQuery,
          companyName: company.name,
          domain: company.domain,
          country: company.country,
        })
      : '';
    if (!ctx.signal?.aborted && MAX_SOCIAL_EXA_PEOPLE_QUERIES > 0 && exaPeopleQuery) {
      try {
        const output = await broker.invoke<
          { query: string; numResults?: number; market?: SearchMarket },
          { results: SearxResultLike[] }
        >('social.search_exa_people', { query: exaPeopleQuery, numResults: 10, ...(market && { market }) }, this.toolCtx(ctx));
        costCents += typeof output.costCents === 'number' ? output.costCents : 0;
        exaSucceeded = output.degraded !== true;
        const permitted = photoGrant(ctx.workspaceId, 'exa', 'https://media.licdn.com');
        this.ingestSocialHits(
          output.data?.results ?? [], company, seen, bump, sellerCtx?.companyPhones,
          permitted ? ctx.workspaceId : undefined,
        );
      } catch (err) {
        rethrowIfTerminal(err);
      }
    }

    let serperSucceeded = false;
    for (const query of plan.serperXrayQueries.slice(0, MAX_SOCIAL_SERPER_QUERIES)) {
      if (ctx.signal?.aborted || seen.size >= 8 || seen.size >= MAX_CONTACTS_PER_DISCOVERY_ADAPTER) break;
      try {
        const output = await broker.invoke<
          { query: string; num?: number; gl?: string; hl?: string },
          { results: SearxResultLike[] }
        >('social.search_serper', { query, num: 10, ...(gl ? { gl } : {}), ...(market && { hl: market.language }) }, this.toolCtx(ctx));
        costCents += typeof output.costCents === 'number' ? output.costCents : 0;
        if (output.degraded !== true) serperSucceeded = true;
        this.ingestSocialHits(output.data?.results ?? [], company, seen, bump, sellerCtx?.companyPhones);
      } catch (err) {
        rethrowIfTerminal(err);
      }
    }

    if ((!exaSucceeded && !serperSucceeded) || seen.size < 3) {
      const queries = buildSocialDorks(company, sellerCtx?.targetRoles ?? []);
      for (const q of queries) {
        if (ctx.signal?.aborted || seen.size >= MAX_CONTACTS_PER_DISCOVERY_ADAPTER) break;
        try {
          const output = await broker.invoke<
            { q: string; pages?: number; market?: SearchMarket },
            { results: SearxResultLike[] }
          >('social.search', { q, pages: 1, ...(market && { market }) }, this.toolCtx(ctx));
          costCents += typeof output.costCents === 'number' ? output.costCents : 0;
          this.ingestSocialHits(output.data?.results ?? [], company, seen, bump, sellerCtx?.companyPhones);
        } catch (err) {
          if (err instanceof SearxngLookupUnavailable) {
            bump('social_searxng_unavailable');
            console.warn(
              `[social_presence] social.search upstream unavailable (kind=${err.kind}, reason=${(err.upstreamReason ?? err.message).slice(0, 120)})`,
            );
            if (err.kind === 'suspended') break;
            continue;
          }
          rethrowIfTerminal(err);
        }
      }
    }

    return costCents;
  }

  private async enrichCandidateProfile(
    candidate: ProviderContactRecord,
    company: { name: string; domain?: string; country?: string },
    ctx: ExecutionContext,
    sellerCtx: ContactDiscoveryContext | undefined,
    extractor: NonNullable<ReturnType<SocialPresenceContactAdapter['extractor']>>,
    bump: (name: string) => void,
    stoppedLiveHosts?: Set<string>,
  ): Promise<ProviderContactRecord | null> {
    if (!candidate.sourcePage) return null;
    let hostname: string;
    try {
      hostname = new URL(candidate.sourcePage).hostname;
    } catch {
      return null;
    }
    bump('social_fetches');
    const page = await this.fetchProfilePage(
      candidate.sourcePage,
      hostname,
      socialHostKey(hostname),
      company,
      ctx,
      bump,
      stoppedLiveHosts,
      candidate.fullName,
    );
    if (!page || !matchesCompany(page.text, company) || !pageTextMentionsName(page.text, candidate.fullName)) {
      return null;
    }
    let people: ExtractedPerson[];
    try {
      people = await extractor(page.sourcePage, page.text, ctx, sellerCtx);
    } catch (err) {
      rethrowIfTerminal(err);
      return null;
    }
    const person = pickCandidatePerson(people, candidate.fullName);
    if (!person) return null;
    const clean = (value?: string): string | undefined => value?.trim() || undefined;
    const channelEmail = person.channels?.find(
      (ch) => ch.kind === 'email' && (ch.owner_scope ?? 'personal') === 'personal' && ch.value?.trim(),
    )?.value;
    const rawPageEmail = cleanEmail(person.email ?? channelEmail)?.value;
    const pageEmail =
      rawPageEmail &&
      company.domain &&
      companyEmailDomain(rawPageEmail, company.domain) &&
      !isBusinessRoleMailbox(rawPageEmail) &&
      !isRecruitmentMailbox(rawPageEmail)
        ? rawPageEmail
        : undefined;
    const email = pageEmail ?? candidate.email;
    const emailSourcePage = pageEmail ? page.sourcePage : candidate.emailSourcePage;
    const companyPhoneKeys = new Set(
      (sellerCtx?.companyPhones ?? [])
        .map((p) => p.replace(/\D+/gu, ''))
        .filter((digits) => digits.length >= 7),
    );
    const channelPhone = person.channels?.find(
      (ch) => ch.kind === 'phone' && (ch.owner_scope ?? 'personal') === 'personal' && ch.value?.trim(),
    )?.value;
    const rawPagePhone = cleanPhone(person.phone ?? channelPhone);
    const pagePhone =
      rawPagePhone && !companyPhoneKeys.has(rawPagePhone.replace(/\D+/gu, ''))
        ? rawPagePhone
        : undefined;
    const phone = pagePhone ?? candidate.phone;
    const mergedTitle = choosePersonTitle(candidate.title, person.title);
    const roleCls = classifyContactBuyingRole(mergedTitle);
    bump(page.kind === 'archive' ? 'social_archive_hits' : 'social_live_hits');
    return {
      ...candidate,
      title: mergedTitle,
      department: clean(person.department) ?? candidate.department ?? roleCls.department,
      seniority: clean(person.seniority) ?? candidate.seniority ?? roleCls.seniority,
      buyingRole: clean(person.buying_role) ?? candidate.buyingRole ?? roleCls.buyingRole,
      isTargetRole:
        typeof person.is_target_role === 'boolean'
          ? person.is_target_role || roleCls.isTargetRole
          : (candidate.isTargetRole ?? roleCls.isTargetRole),
      ...(email ? { email, ...(emailSourcePage ? { emailSourcePage } : {}) } : {}),
      ...(phone ? { phone } : {}),
      personalData: true,
      sourcePage: page.sourcePage,
      observedAt: new Date().toISOString(),
      acquisitionMethod: 'social_xray',
      ...(mergedTitle ? { titleSourceMethod: 'social_xray' as const } : {}),
      identityConfidence: 72,
      ...(candidate.affiliationStatus === 'CURRENT' ||
      hasExplicitCurrentAffiliationCue([page.text])
        ? { affiliationStatus: 'CURRENT' as const }
        : {}),
      roleStatus: mergedTitle ? 'CONTEXT_INFERRED' : 'UNKNOWN_NEEDS_ENRICH',
      license: page.kind === 'archive' ? 'public-archive' : 'public-page',
    };
  }

  async discoverContacts(
    company: { name: string; domain?: string; country?: string },
    ctx: ExecutionContext,
    sellerCtx?: ContactDiscoveryContext,
  ): Promise<ContactDiscoveryResult> {
    if (!this.deps.broker || !company.name.trim()) return { contacts: [], costCents: 0 };
    const diagnostics: Record<string, number> = {};
    const bump = (name: string): void => {
      diagnostics[name] = (diagnostics[name] ?? 0) + 1;
    };

    const seen = new Map<string, ProviderContactRecord>();
    const costCents = await this.runMultiTrackSocialSearch(
      this.deps.broker,
      company,
      ctx,
      sellerCtx,
      seen,
      bump,
    );

    // L1/L2 层（M2b）：对候选个人页补档案副本→直抓，抽到的职务/部门/邮箱并入同一人记录。
    // 本轮单公司内若触发反爬（401/403/429/999/验证码/登录墙），立即把宿主加入 stoppedLiveHosts 当场停手。
    const extractor = this.extractor();
    if (extractor) {
      const stoppedLiveHosts = new Set<string>();
      for (const candidate of [...seen.values()].slice(0, MAX_SOCIAL_PROFILE_FETCHES)) {
        if (ctx.signal?.aborted) break;
        try {
          const enriched = await this.enrichCandidateProfile(
            candidate,
            company,
            ctx,
            sellerCtx,
            extractor,
            bump,
            stoppedLiveHosts,
          );
          if (enriched) seen.set(candidate.externalId, enriched);
        } catch (error) {
          if (!isContactSourceTimeout(error, ctx.signal)) throw error;
          break;
        }
      }
    }

    return {
      contacts: prioritizeBuyingCommitteeContacts([...seen.values()], MAX_CONTACTS_PER_DISCOVERY_ADAPTER),
      costCents,
      ...(Object.keys(diagnostics).length ? { diagnostics } : {}),
    };
  }

  /** L1 档案副本（不触目标站）→ L2 LinkedIn 直抓（已解除 EU/UK 硬限制）；遇 401/403/429/999/验证码/登录墙当场停手。 */
  private async fetchProfilePage(
    url: string,
    hostname: string,
    hostKey: string,
    _company: { name: string; domain?: string; country?: string },
    ctx: ExecutionContext,
    bump: (name: string) => void,
    stoppedLiveHosts?: Set<string>,
    candidateName?: string,
  ): Promise<ProfilePage | null> {
    const broker = this.deps.broker!;
    const snapshot = await this.lookupWaybackSnapshot(url, ctx);
    if (snapshot) {
      try {
        const archived = await broker.invoke<
          { url: string },
          { url: string; status: number; text: string }
        >('social.fetch', { url: snapshot }, this.toolCtx(ctx));
        if (archived.data?.status === 200) {
          const rawArchived = (archived.data.text ?? '').slice(0, RAW_HTML_SLICE_CHARS);
          const text = htmlToVisibleText(rawArchived).slice(0, 30_000);
          if (
            text.length >= 120 &&
            !isSocialLoginWall(rawArchived, {
              finalUrl: archived.data.url,
              visibleText: text,
              candidateName,
            })
          ) {
            return { text, sourcePage: snapshot, kind: 'archive' };
          }
        }
      } catch (err) {
        rethrowIfTerminal(err);
        /* 快照读取失败 → 落 L2 */
      }
    }

    // Xing 公开页实测是 SPA 壳（可见文本仅 "XING"），直抓无收益；只对 LinkedIn 走 L2。
    if (socialHostKey(hostname) !== 'linkedin.com') return null;
    if (stoppedLiveHosts?.has(hostKey)) {
      bump('social_blocked');
      return null;
    }
    if (this.circuit.isOpen(hostKey)) {
      bump('social_circuit_open');
      return null;
    }
    // 每域 ≤1 req/3s 由 social.fetch 工具的 perDomainCrawlDelayMs（broker/Redis）执行。
    try {
      const response = await broker.invoke<
        { url: string },
        { url: string; status: number; text: string }
      >('social.fetch', { url }, this.toolCtx(ctx));
      const status = response.data?.status ?? 0;
      // 遇目标站反爬/鉴权拦截（401/403/429/999）当场停手并立即触发进程级熔断，不重试、不绕过、不伪装、不换 IP。
      if (status === 401 || status === 403 || status === 429 || status === 999) {
        stoppedLiveHosts?.add(hostKey);
        this.circuit.recordRefusal(hostKey);
        bump('social_blocked');
        return null;
      }
      if (status === 0 || status < 200 || status >= 300) return null;
      const rawHtml = (response.data.text ?? '').slice(0, RAW_HTML_SLICE_CHARS);
      const text = htmlToVisibleText(rawHtml).slice(0, 30_000);
      if (
        isSocialLoginWall(rawHtml, {
          finalUrl: response.data?.url,
          visibleText: text,
          candidateName,
        })
      ) {
        stoppedLiveHosts?.add(hostKey);
        this.circuit.recordRefusal(hostKey);
        bump('social_blocked');
        return null;
      }
      this.circuit.recordSuccess(hostKey);
      if (text.length < 120) return null;
      return { text, sourcePage: url, kind: 'live' };
    } catch (err) {
      rethrowIfTerminal(err);
      return null;
    }
  }

  private async lookupWaybackSnapshot(
    url: string,
    ctx: ExecutionContext,
  ): Promise<string | null> {
    try {
      const availability = await this.deps.broker!.invoke<
        { url: string; maxChars?: number },
        { url: string; status: number; text: string }
      >(
        'social.fetch',
        { url: `https://archive.org/wayback/available?url=${encodeURIComponent(url)}`, maxChars: 8_000 },
        this.toolCtx(ctx),
      );
      if (availability.data?.status !== 200) return null;
      let parsed: unknown;
      try {
        parsed = JSON.parse(availability.data.text || 'null');
      } catch {
        return null;
      }
      return pickWaybackSnapshot(parsed);
    } catch (err) {
      rethrowIfTerminal(err);
      return null;
    }
  }
}
