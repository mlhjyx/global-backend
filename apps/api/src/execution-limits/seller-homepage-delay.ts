export class DeferredDomainWait extends Error {
  constructor(readonly waitMs: number) {
    super('DOMAIN_RESERVATION_PENDING');
  }
}

// Only the two-stage seller homepage may wait this long, on a workflow timer.
export const MAX_DEFERRED_HOMEPAGE_DELAY_MS = 60_000;
