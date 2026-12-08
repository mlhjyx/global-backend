import { BadRequestException } from '@nestjs/common';
import { EgressBlockedError } from './egress-blocked-error';
import {
  resolvePublicIp,
  type ResolvedAddress,
  type ResolvePublicIpOptions,
} from './net-guard';

export { EgressBlockedError };

// Block common database, messaging, proxy, remote access, and admin endpoints.
// An allowed port still requires HTTP(S) and a validated public IP.
const BLOCKED_PUBLIC_HTTP_PORTS = new Set([
  1080, 1099, 1433, 1521, 2049, 2181, 2375, 2376, 2379, 2380,
  3306, 3389, 4369, 4646, 4647, 4648, 5000, 5060, 5061, 5432,
  5672, 5900, 5984, 5985, 5986, 6000, 6379, 6432, 6443, 6665,
  6666, 6667, 6668, 6669, 6697, 8123, 8200, 8201, 8300, 8301,
  8302, 8500, 8501, 8502, 8503, 8600, 9042, 9090, 9100, 9200,
  9300, 10250, 10255, 10256, 10257, 10259, 11211, 11434, 15671,
  15672, 16379, 26379, 27017,
]);

export interface PinnedPublicUrl {
  url: URL;
  ip: string;
  family: 4 | 6;
  addresses: ResolvedAddress[];
}

export type PublicUrlResolver = (
  raw: string,
  options?: ResolvePublicIpOptions,
) => Promise<PinnedPublicUrl>;

/** 校验 URL 并返回一次解析所得的连接 IP；调用方必须使用该 IP，禁止二次 DNS。 */
export const resolvePublicHttpUrl: PublicUrlResolver = async (raw, options = {}) => {
  if (!raw || raw.length > 2_000) throw new EgressBlockedError('invalid_url');
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new EgressBlockedError('invalid_url');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new EgressBlockedError('invalid_scheme');
  }
  const port = url.port ? Number(url.port) : url.protocol === 'https:' ? 443 : 80;
  if (port < 1024 && port !== 80 && port !== 443) {
    throw new EgressBlockedError('invalid_port');
  }
  if (BLOCKED_PUBLIC_HTTP_PORTS.has(port)) {
    throw new EgressBlockedError('blocked_port');
  }
  if (url.username || url.password) throw new EgressBlockedError('url_credentials_forbidden');

  const resolution = await resolvePublicIp(url.hostname, options);
  if (
    !resolution.safe ||
    !resolution.ip ||
    !resolution.family ||
    !resolution.addresses?.length
  ) {
    throw new EgressBlockedError(resolution.reason ?? 'url_blocked', resolution.dnsErrorKind);
  }
  return {
    url,
    ip: resolution.ip,
    family: resolution.family,
    addresses: resolution.addresses,
  };
};

/** Controller/service 输入校验兼容层：不泄露解析地址，只返回稳定 INVALID_URL 信封。 */
export async function assertPublicHttpUrl(raw: string): Promise<URL> {
  try {
    return (await resolvePublicHttpUrl(raw)).url;
  } catch {
    throw new BadRequestException({
      error: { code: 'INVALID_URL', message: 'URL 必须是可解析的公网 http/https 地址' },
    });
  }
}
