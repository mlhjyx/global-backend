const TRUTHY_ENV_FLAGS = new Set(['true', 'on', '1', 'yes']);

export function envFlagEnabled(value: string | undefined): boolean {
  return value !== undefined && TRUTHY_ENV_FLAGS.has(value.trim().toLowerCase());
}

/** Only the operator's website list is advisory. API credentials, opt-outs,
 * transport errors and external-action checks are independent of this switch. */
export function enforceSourceSuspensions(): boolean {
  return envFlagEnabled(process.env.SOURCE_SUSPENSION_ENFORCED);
}

/** Only public web crawl policies (`accessMode === 'crawl'`) relax SUSPENDED by default.
 * API and unknown access modes remain fail-closed when suspended. */
export function publicSourceActive(status: unknown, accessMode: unknown): boolean {
  return (
    status === 'APPROVED' ||
    (status === 'SUSPENDED' && accessMode === 'crawl' && !enforceSourceSuspensions())
  );
}
