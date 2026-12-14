export class DeferredDomainWait extends Error {
  constructor(readonly waitMs: number) {
    super('DOMAIN_RESERVATION_PENDING');
  }
}

// Keep the seller homepage workflow timer threshold independent of the queue limit.
export const HOMEPAGE_DEFER_THRESHOLD_MS = 15_000;
export const MAX_DEFERRED_HOMEPAGE_DELAY_MS = 60_000;
