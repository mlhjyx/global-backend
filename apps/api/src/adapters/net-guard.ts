import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import ipaddr from 'ipaddr.js';
import { decodeJsonBytes, readFetchResponseBodyBounded } from './bounded-fetch-response';
import type { DnsErrorKind } from './egress-blocked-error';

export type { DnsErrorKind } from './egress-blocked-error';

/**
 * SSRF 出网护栏（平台级共享）。规则不是“列几个私网段”，而是只允许 ipaddr.js
 * 判定为普通 global unicast 的地址；保留/文档/CGNAT/multicast/IPv6 过渡形态全部拒绝。
 *
 * Ubuntu mihomo 会把公网域名全部映射到 RFC 2544 的 198.18/15；开启 IPv6 时 AAAA
 * 另映射到默认 `fake-ip-range6` 的 fdfe:dcba:9876::/64。只有当系统 DNS 的**全部**答案
 * 都属于这两个 fake-IP 段时，才向 DoH 端点查询真实答案；真私网或
 * fake+private 混合答案绝不借 DoH 洗白。
 *
 * DoH 端点按 `NET_GUARD_DOH_ENDPOINTS`（逗号分隔、仅接受 https）顺序尝试，第一个给出
 * 可用答案的端点胜出；缺省是 Cloudflare 再 Google。配置项全部非法时回落缺省。全部端点
 * 失败仍是 fail-closed（dns_lookup_failed）——一个端点被掐断不应让整台机器的出网解析停摆。
 */

export interface ResolvedAddress {
  address: string;
  family: 4 | 6;
}

export type HostResolver = (host: string) => Promise<ResolvedAddress[]>;

export type DohAnswerCache = Map<string, { expiresAt: number; addresses: ResolvedAddress[] }>;

export interface ResolvePublicIpOptions {
  systemLookup?: HostResolver;
  dohLookup?: HostResolver;
  dohCache?: DohAnswerCache;
  signal?: AbortSignal;
}

export interface PublicIpResolution {
  safe: boolean;
  ip?: string;
  family?: 4 | 6;
  addresses?: ResolvedAddress[];
  reason?: string;
  /** 仅 DNS 解析失败/无记录时设置：区分确定的 NXDOMAIN/NODATA 与暂时性解析故障。 */
  dnsErrorKind?: DnsErrorKind;
}

const DEFINITE_DNS_ERROR_CODES: ReadonlySet<string> = new Set(['ENOTFOUND', 'ENODATA']);

function classifyDnsLookupError(error: unknown): DnsErrorKind {
  if (error && typeof error === 'object') {
    const err = error as { code?: unknown; cause?: { code?: unknown } };
    const code =
      typeof err.code === 'string' && err.code
        ? err.code
        : typeof err.cause?.code === 'string' && err.cause.code
          ? err.cause.code
          : undefined;
    if (code && DEFINITE_DNS_ERROR_CODES.has(code.toUpperCase())) {
      return 'definite_nonexistent';
    }
  }
  return 'temporary';
}

const FAKE_IPV4_RANGE = ipaddr.parseCIDR('198.18.0.0/15');
const FAKE_IPV6_RANGE = ipaddr.parseCIDR('fdfe:dcba:9876::/64');
export const DEFAULT_DOH_ENDPOINTS: readonly string[] = Object.freeze([
  'https://cloudflare-dns.com/dns-query',
  'https://dns.google/resolve',
]);
const DNS_TIMEOUT_MS = 5_000;
const MAX_DOH_RESPONSE_BYTES = 65_536;

/**
 * 解析 `NET_GUARD_DOH_ENDPOINTS`：逗号分隔，只保留合法的 https 绝对 URL，按序去重。
 * 缺省 / 空串 / 全非法都回落 DEFAULT_DOH_ENDPOINTS（配错不应把整机出网解析打停）。
 */
export function parseDohEndpoints(raw: string | undefined): string[] {
  const entries = (raw ?? '')
    .split(',')
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);
  const endpoints: string[] = [];
  const seen = new Set<string>();
  for (const entry of entries) {
    let parsed: URL;
    try {
      parsed = new URL(entry);
    } catch {
      continue;
    }
    if (parsed.protocol !== 'https:' || parsed.hostname.length === 0) continue;
    if (seen.has(entry)) continue;
    seen.add(entry);
    endpoints.push(entry);
  }
  return endpoints.length > 0 ? endpoints : [...DEFAULT_DOH_ENDPOINTS];
}

function parsedIp(ip: string): ipaddr.IPv4 | ipaddr.IPv6 | null {
  try {
    return ipaddr.parse(ip);
  } catch {
    return null;
  }
}

function isMihomoFakeIp(ip: string): boolean {
  const parsed = parsedIp(ip);
  if (parsed?.kind() === 'ipv4') return parsed.match(FAKE_IPV4_RANGE);
  if (parsed?.kind() === 'ipv6') return parsed.match(FAKE_IPV6_RANGE);
  return false;
}

/** 保留旧函数名兼容 SMTP 调用方；true 实际表示“不是普通 global unicast”。 */
export function isPrivateIp(ip: string): boolean {
  const parsed = parsedIp(ip);
  if (!parsed) return true;
  if (parsed.kind() === 'ipv6') {
    const ipv6 = parsed as ipaddr.IPv6;
    if (ipv6.isIPv4MappedAddress()) return ipv6.toIPv4Address().range() !== 'unicast';
  }
  return parsed.range() !== 'unicast';
}

const systemLookup: HostResolver = async (host) => {
  const answers = await lookup(host, { all: true, verbatim: true });
  return answers.map((answer) => ({
    address: answer.address,
    family: answer.family === 6 ? 6 : 4,
  }));
};

interface DnsJsonAnswer {
  type?: number;
  data?: string;
  TTL?: number;
}

interface DnsJsonResponse {
  Status?: number;
  Answer?: DnsJsonAnswer[];
  Authority?: DnsJsonAnswer[];
}

function dohCacheTtl(body: DnsJsonResponse, hasAddresses: boolean): number {
  if (hasAddresses) {
    // A CNAME can expire before the address it points to.
    return Math.min(...(body.Answer ?? []).map(record => record.TTL ?? 0));
  }
  const soa = body.Authority?.find(record => record.type === 6);
  if (!soa?.data) return 0;
  return Math.min(soa.TTL ?? 0, Number(soa.data.trim().split(/\s+/u).at(-1)));
}

async function queryDoh(
  host: string,
  type: 'A' | 'AAAA',
  endpoint: string,
  { dohCache, signal }: ResolvePublicIpOptions,
): Promise<ResolvedAddress[]> {
  const url = new URL(endpoint);
  url.searchParams.set('name', host);
  url.searchParams.set('type', type);
  signal?.throwIfAborted();
  const startedAt = Date.now();
  const cached = dohCache?.get(url.href);
  if (cached && cached.expiresAt > startedAt) return cached.addresses;
  const timeout = AbortSignal.timeout(DNS_TIMEOUT_MS);
  const response = await fetch(url, {
    headers: { Accept: 'application/dns-json' },
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  if (!response.ok) throw new Error('doh_lookup_failed');
  const bytes = await readFetchResponseBodyBounded(response, MAX_DOH_RESPONSE_BYTES, 'doh_response_too_large')
    .catch((error: unknown) => {
      void response.body?.cancel().catch(() => undefined);
      throw error;
    });
  const body = decodeJsonBytes<DnsJsonResponse>(bytes, 'doh_lookup_failed');
  if (body.Status !== 0 && body.Status !== 3) throw new Error('doh_lookup_failed');
  const wantedType = type === 'A' ? 1 : 28;
  const addresses = (body.Answer ?? [])
    .filter((answer) => answer.type === wantedType && typeof answer.data === 'string')
    .flatMap<ResolvedAddress>((answer) => {
      const family = isIP(answer.data as string);
      return family === 4 || family === 6
        ? [{ address: answer.data as string, family }]
        : [];
    });
  if (dohCache && addresses.every(answer => !isPrivateIp(answer.address))) {
    const ttl = dohCacheTtl(body, addresses.length > 0);
    if (Number.isFinite(ttl) && ttl > 0) {
      dohCache.set(url.href, { expiresAt: startedAt + ttl * 1_000, addresses });
    }
  }
  return addresses;
}

async function dohLookup(host: string, options: ResolvePublicIpOptions): Promise<ResolvedAddress[]> {
  const endpoints = parseDohEndpoints(process.env.NET_GUARD_DOH_ENDPOINTS);
  let definitiveNoAddress = false;
  for (const endpoint of endpoints) {
    options.signal?.throwIfAborted();
    try {
      const [v4, v6] = await Promise.all([
        queryDoh(host, 'A', endpoint, options),
        queryDoh(host, 'AAAA', endpoint, options),
      ]);
      const answers = [...v4, ...v6];
      if (answers.length) return answers;
      definitiveNoAddress = true;
      break;
    } catch {
      // 这个端点不可用（被掐、超时、SERVFAIL、非 JSON）；换下一个。
    }
  }
  if (definitiveNoAddress) return [];
  const err = new Error('dns_lookup_failed') as NodeJS.ErrnoException;
  err.code = 'EAI_AGAIN';
  throw err;
}

/**
 * 解析主机名并拒绝任一非全局答案；返回的 IP 必须由调用方直接用于连接，不能再解析 host。
 * 错误 reason 保持不含目标地址，避免把守卫变成内部 DNS/IP oracle。
 */
export async function resolvePublicIp(
  host: string,
  options: ResolvePublicIpOptions = {},
): Promise<PublicIpResolution> {
  if (!host || host.length > 253 || isIP(host)) {
    return { safe: false, reason: 'ip_literal_not_allowed' };
  }
  const normalizedHost = host.toLowerCase().replace(/\.$/, '');
  if (!normalizedHost || normalizedHost === 'localhost' || normalizedHost.endsWith('.localhost')) {
    return { safe: false, reason: 'blocked_hostname' };
  }

  const resolveSystem = options.systemLookup ?? systemLookup;
  const resolveDoh = options.dohLookup ?? ((name: string) => dohLookup(name, options));
  let answers: ResolvedAddress[];
  try {
    answers = await resolveSystem(normalizedHost);
  } catch (error) {
    return {
      safe: false,
      reason: 'dns_lookup_failed',
      dnsErrorKind: classifyDnsLookupError(error),
    };
  }
  options.signal?.throwIfAborted();
  if (!answers.length) {
    return { safe: false, reason: 'no_address', dnsErrorKind: 'definite_nonexistent' };
  }

  if (answers.every((answer) => isMihomoFakeIp(answer.address))) {
    try {
      answers = await resolveDoh(normalizedHost);
    } catch (error) {
      options.signal?.throwIfAborted();
      return {
        safe: false,
        reason: 'dns_lookup_failed',
        dnsErrorKind: classifyDnsLookupError(error),
      };
    }
  }

  if (!answers.length) {
    return { safe: false, reason: 'no_address', dnsErrorKind: 'definite_nonexistent' };
  }
  const validated: ResolvedAddress[] = [];
  const seen = new Set<string>();
  for (const answer of answers) {
    const family = isIP(answer.address);
    if ((family !== 4 && family !== 6) || family !== answer.family || isPrivateIp(answer.address)) {
      return { safe: false, reason: 'non_global_address' };
    }
    const key = `${family}:${answer.address}`;
    if (!seen.has(key)) {
      seen.add(key);
      validated.push({ address: answer.address, family });
    }
  }
  if (!validated.length) return { safe: false, reason: 'no_address' };
  const first = validated[0];
  return {
    safe: true,
    ip: first.address,
    family: first.family,
    addresses: validated,
  };
}
