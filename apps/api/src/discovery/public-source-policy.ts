/** Only the operator's website list is advisory. API credentials, opt-outs,
 * transport errors and external-action checks are independent of this switch. */
export function enforceSourceSuspensions(): boolean {
  return process.env.SOURCE_SUSPENSION_ENFORCED?.trim().toLowerCase() === 'true';
}

export function publicSourceActive(status: unknown): boolean {
  return status === 'APPROVED' || (status === 'SUSPENDED' && !enforceSourceSuspensions());
}
