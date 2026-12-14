/**
 * 官网变更证据读侧（E-68 / E-98）。
 *
 * 统一从 `canonical_company.attributes` 中提取**确认来自官网变化**的最新时间戳：
 *  1) `attributes.website_change_evidence.changed_at`（显式写入的官网变更证据）；
 *  2) `attributes.website_changed_at`（轻量时间戳兼容位）；
 *  3) `attributes.intent.events` 中由官网监控（web_watch）投影出的真实页面变化事件
 *     （SOURCING_OPENED / HIRING_UP / HIRING_DOWN / NEW_PRODUCTS / NEWS_POSTED / PAGE_CHANGED），
 *     明确排除外部采购/注册类来源（ted / samgov / fda / openfda / gleif / vies），避免外部公告误触发官网重抓。
 *
 * 纯函数、零 I/O，供官网画像新鲜度判断（E-68）与联系路径 7 天冷却判断（E-98）共用。
 */

/** 与 intent-projection.service.ts 中 web_watch 的 INTENT_CHANGE_TYPES 保持一致。 */
export const WEBSITE_CHANGE_INTENT_TYPES: ReadonlySet<string> = new Set([
  'SOURCING_OPENED',
  'HIRING_UP',
  'HIRING_DOWN',
  'NEW_PRODUCTS',
  'NEWS_POSTED',
  'PAGE_CHANGED',
]);

/** 非官网监控来源（外部公告/注册表），即使写入 intent.events 也不算官网页面变化。 */
const NON_WEBSITE_INTENT_SOURCES: ReadonlySet<string> = new Set([
  'ted',
  'samgov',
  'fda',
  'openfda',
  'gleif',
  'vies',
  'companies_house',
  'inpi_rne',
]);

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
    if (source && NON_WEBSITE_INTENT_SOURCES.has(source)) {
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
