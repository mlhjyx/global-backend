/**
 * 轻量 robots.txt 检查（DAT-011 / 10.7.3）：抓取任意公开来源前，确认目标路径
 * 未被该域名的 robots.txt 对通配 UA 禁止。这是我方侧的第一道合规闸门——
 * 红线是「不绕过访问控制」，被 Disallow 的路径直接放弃，不换 UA 硬闯。
 *
 * 安全边界：目标 URL 与 robots redirect 每跳均过公网解析；连接固定到已校验 IP，
 * 响应体有 100 KiB 硬上限。安全拒绝 fail-closed，普通网络不可达保持历史降级语义。
 *
 * 只解析 `User-agent: *` 段的 Disallow 前缀（够用于「首页是否可抓」判断）；
 * 复杂 robots（Allow 覆盖、按 UA 细分）从严处理为不可抓。结果带 TTL 缓存。
 */

import {
  EgressBlockedError,
  ExternalHttpActionDeniedError,
  isExternalHttpPhysicalWireDeniedError,
  requestPublicHttp,
  type DispatchPhysicalWire,
} from './guarded-http';
import { resolvePublicHttpUrl, type PublicUrlResolver } from './url-guard';
import {
  PLATFORM_ROBOTS_REDIRECT_MAX,
  PLATFORM_ROBOTS_RESPONSE_MAX_BYTES,
} from '../platform-authority/platform-execution-contract';

interface RobotsRule {
  disallow: string[];
  homepageOnly: boolean;
  fetchedAt: number;
}

const cache = new Map<string, RobotsRule>();
const TTL_MS = 60 * 60 * 1000; // 1h（生产可对齐 SourcePolicy）
export const MAX_ROBOTS_CACHE_ENTRIES = 2_000;

function writeRobotsCache(origin: string, rule: RobotsRule): void {
  if (cache.has(origin)) cache.delete(origin);
  while (cache.size >= MAX_ROBOTS_CACHE_ENTRIES) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
  cache.set(origin, rule);
}

export interface RobotsDependencies {
  signal?: AbortSignal;
  request?: typeof requestPublicHttp;
  resolve?: PublicUrlResolver;
  authorizeExternalAction?: () => Promise<boolean>;
  beforePhysicalWire?: () => Promise<void>;
  dispatchPhysicalWire?: DispatchPhysicalWire;
}

async function loadRobots(
  origin: string,
  request: typeof requestPublicHttp,
  physicalWireFailed: () => boolean = () => false): Promise<RobotsRule> {
  const cached = cache.get(origin);
  if (cached && Date.now() - cached.fetchedAt < TTL_MS) return cached;
  let disallow: string[] = [];
  let homepageOnly = false;
  try {
    const res = await request(`${origin}/robots.txt`, {
      timeoutMs: 10_000,
      maxBytes: PLATFORM_ROBOTS_RESPONSE_MAX_BYTES,
      maxRedirects: PLATFORM_ROBOTS_REDIRECT_MAX,
      headers: { 'User-Agent': 'GlobalBot/1.0' },
    });
    if (res.ok) {
      disallow = parseWildcardDisallow(res.text);
    } else if (res.status >= 500) {
      homepageOnly = true;
    }
    // 4xx/无 robots → 视为无限制（RFC 惯例）
  } catch (error) {
    // A wrapped transport or durable ACK failure is request-local UNKNOWN, not
    // a robots fact. Never swallow it as network-unreachable allow or cache it.
    if (physicalWireFailed()) throw error;
    if (isExternalHttpPhysicalWireDeniedError(error)) throw error;
    const workspaceActionDenied =
      error instanceof ExternalHttpActionDeniedError ||
      (error instanceof Error && error.name === 'ExternalHttpActionDeniedError');
    if (workspaceActionDenied) {
      // A suppression decision belongs to the current workspace/request. It is
      // fail-closed for this call, but must never become a one-hour global
      // origin fact that blocks unrelated workspaces.
      return { disallow: ['/'], homepageOnly: false, fetchedAt: Date.now() };
    }
    if (error instanceof EgressBlockedError || (error instanceof Error && error.name === 'EgressBlockedError')) {
      // redirect 到私网、超限或其他安全拒绝不得降级成 allow。
      disallow = ['/'];
    } else {
      // 未取得规则只放行首页；缓存必须保留这一状态，不能视为空规则。
      homepageOnly = true;
    }
  }
  const rule = { disallow, homepageOnly, fetchedAt: Date.now() };
  writeRobotsCache(origin, rule);
  return rule;
}

/** 解析 `User-agent: *` 段落下的 Disallow 前缀（遵循 RFC 9309 多 User-agent 合并组规则）。 */
export function parseWildcardDisallow(robotsText: string): string[] {
  const lines = robotsText.split(/\r?\n/).map((l) => l.replace(/#.*$/, '').trim());
  const disallow: string[] = [];
  let inStar = false;
  let seenRuleInGroup = false;
  for (const line of lines) {
    const m = line.match(/^(user-agent|disallow|allow)\s*:\s*(.*)$/i);
    if (!m) continue;
    const field = m[1].toLowerCase();
    const value = m[2].trim();
    if (field === 'user-agent') {
      if (seenRuleInGroup) {
        inStar = false;
        seenRuleInGroup = false;
      }
      if (value === '*') inStar = true;
    } else {
      seenRuleInGroup = true;
      if (field === 'disallow' && inStar && value) {
        disallow.push(value);
      }
    }
  }
  return disallow;
}

/** 目标 URL 是否允许抓取（通配 UA 视角）。 */
export async function isAllowedByRobots(url: string, dependencies: RobotsDependencies = {}): Promise<boolean> {
  let u: URL;
  try {
    if (dependencies.authorizeExternalAction && (await dependencies.authorizeExternalAction()) !== true) {
      return false;
    }
    // 即便 robots 命中缓存，也先验证实际抓取目标，避免缓存绕过入口 SSRF 闸。
    u = (await (dependencies.resolve ?? resolvePublicHttpUrl)(url)).url;
  } catch {
    return false;
  }
  let physicalWireFailed = false;
  const dispatchPhysicalWire: DispatchPhysicalWire | undefined = dependencies.dispatchPhysicalWire
    ? async <T>(execute: () => Promise<T>): Promise<T> => {
        try { return await dependencies.dispatchPhysicalWire!(execute); }
        catch (error) { physicalWireFailed = true; throw error; }
      }
    : undefined;
  const request = (raw: string, options: Parameters<typeof requestPublicHttp>[1]) =>
    (dependencies.request ?? requestPublicHttp)(raw, options, {
      signal: dependencies.signal,
      authorizeExternalAction: dependencies.authorizeExternalAction,
      beforePhysicalWire: dependencies.beforePhysicalWire,
      dispatchPhysicalWire,
      ...(dependencies.resolve ? { resolver: dependencies.resolve } : {}),
    });
  const rule = await loadRobots(u.origin, request, () => physicalWireFailed || dependencies.signal?.aborted === true);
  const path = u.pathname || '/';
  if (rule.homepageOnly && path !== '/') return false;
  // 任一 Disallow 前缀命中路径 → 禁止。Disallow: / 表示全站禁抓。
  return !rule.disallow.some((d) => path.startsWith(d));
}
