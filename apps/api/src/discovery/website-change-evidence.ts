/**
 * 官网变更证据读侧（E-68 / E-98）。
 *
 * 统一从 `canonical_company.attributes` 中提取**确认来自官网变化**的最新时间戳：
 *  1) `attributes.website_change_evidence.changed_at`（显式写入的官网变更证据）；
 *  2) `attributes.website_changed_at`（轻量时间戳兼容位）；
 *  3) `attributes.intent.events` 中由官网监控（web_watch）投影出的实质页面变化事件
 *     （SOURCING_OPENED / NEW_PRODUCTS / 非新闻招聘页的 PAGE_CHANGED），采用来源白名单校验，
 *     忽略外部公告/注册表来源及纯新闻、招聘动态，避免非官网或非核心页变动触发整站重抓。
 *
 * 纯函数、零 I/O，供官网画像新鲜度判断（E-68）与联系路径 7 天冷却判断（E-98）共用。
 */

/** 触发官网画像/联系路径即时刷新一次的官网页面实质变更事件类型（排除纯新闻/招聘）。 */
export const WEBSITE_CHANGE_INTENT_TYPES: ReadonlySet<string> = new Set([
  'SOURCING_OPENED',
  'NEW_PRODUCTS',
  'PAGE_CHANGED',
]);

/** 官网监控来源白名单；携带未知 source 的外部事件一律忽略。 */
const ALLOWED_WEBSITE_INTENT_SOURCES: ReadonlySet<string> = new Set([
  'web_watch',
  'website_watch',
  'changedetection',
  'website_change',
]);

/** 仅用于新闻/招聘页的 page_kind，发生 PAGE_CHANGED 时不触发整站画像与联系路径重抓。 */
const NON_CORE_PAGE_KINDS: ReadonlySet<string> = new Set(['news', 'careers', 'jobs']);

/**
 * 写进 `attributes.website_profile` 命名空间的记账键：因官网变更证据而执行重抓的时间戳。
 * 即使该次重抓失败或页面无新事实，也记录本次已尝试，确保同一份变更证据只触发「立即重抓一次」。
 */
export const WEBSITE_PROFILE_CHANGE_REFRESH_MARKER = '_change_refresh_at' as const;

function plainObject(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function parseIsoMs(value: unknown): number | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const parsed = Date.parse(trimmed);
  return Number.isFinite(parsed) ? parsed : null;
}

/**
 * 返回公司属性里最新一份「官网变更证据」的时间戳（epoch ms）；无有效证据返回 null。
 */
export function latestWebsiteChangeEvidenceAt(attributes: unknown): number | null {
  const root = plainObject(attributes);
  if (!root) return null;

  let latest: number | null = null;
  const consider = (ms: number | null): void => {
    if (ms !== null && (latest === null || ms > latest)) {
      latest = ms;
    }
  };

  const explicit = plainObject(root.website_change_evidence);
  consider(parseIsoMs(explicit?.changed_at));
  consider(parseIsoMs(root.website_changed_at));

  const intent = plainObject(root.intent);
  const events = Array.isArray(intent?.events) ? intent.events : [];
  for (const rawEvent of events) {
    const event = plainObject(rawEvent);
    if (!event) continue;
    if (typeof event.type !== 'string' || !WEBSITE_CHANGE_INTENT_TYPES.has(event.type)) {
      continue;
    }
    const evidence = plainObject(event.evidence);
    const source = typeof evidence?.source === 'string' ? evidence.source.trim().toLowerCase() : '';
    const pageKind = typeof event.page_kind === 'string' ? event.page_kind.trim().toLowerCase() : '';
    const hasWebWatchShape = Boolean(pageKind) || typeof event.page_url === 'string';
    if (source) {
      if (!ALLOWED_WEBSITE_INTENT_SOURCES.has(source)) continue;
    } else if (!hasWebWatchShape) {
      // 既没有白名单 source，也没有 web_watch 的 page_kind/page_url 字段，不按官网变化处理。
      continue;
    }
    if (event.type === 'PAGE_CHANGED' && pageKind && NON_CORE_PAGE_KINDS.has(pageKind)) {
      continue;
    }
    consider(parseIsoMs(event.at));
  }

  return latest;
}

/** 返回最新一份官网变更证据的规范 ISO 时间字符串；无证据返回 null。 */
export function latestWebsiteChangeEvidenceIso(attributes: unknown): string | null {
  const ms = latestWebsiteChangeEvidenceAt(attributes);
  return ms !== null ? new Date(ms).toISOString() : null;
}
