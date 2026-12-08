export type DnsErrorKind = 'definite_nonexistent' | 'temporary';

/**
 * 进程内 WeakMap 附着 DNS 错误分类（M6），不给 `EgressBlockedError` 新增额外 own 属性，
 * 保持其与 `isExecutionControlError` 的 `PLAIN_FAILURE_KEYS` 结构检查完全兼容。
 */
const EGRESS_BLOCKED_DNS_KIND = new WeakMap<EgressBlockedError, DnsErrorKind>();

export class EgressBlockedError extends Error {
  constructor(
    public readonly code: string,
    dnsErrorKind?: DnsErrorKind,
  ) {
    super('URL blocked');
    this.name = 'EgressBlockedError';
    if (dnsErrorKind) {
      EGRESS_BLOCKED_DNS_KIND.set(this, dnsErrorKind);
    }
  }
}

export function getEgressBlockedDnsErrorKind(error: unknown): DnsErrorKind | undefined {
  return error instanceof EgressBlockedError ? EGRESS_BLOCKED_DNS_KIND.get(error) : undefined;
}
