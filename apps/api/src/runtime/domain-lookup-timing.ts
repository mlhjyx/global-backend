export type DomainLookupPhase = 'local' | 'brokerQueue' | 'adapterQueue' | 'searxng' | 'scoring';
export type ObserveDomainLookupPhase = (phase: DomainLookupPhase) => void;
export type DomainLookupOutcome = 'resolved' | 'unresolved' | 'deadline' | 'unavailable' | 'failed';

export const L1_DOMAIN_LOOKUP_TIMEOUT = 'L1_DOMAIN_LOOKUP_TIMEOUT';
export const L1_DOMAIN_LOOKUP_UNAVAILABLE = 'L1_DOMAIN_LOOKUP_UNAVAILABLE';

export interface DomainLookupTiming {
  outcome: DomainLookupOutcome;
  lastPhase: DomainLookupPhase;
  ms: Record<DomainLookupPhase, number>;
  upstreamTransient?: true;
  upstreamReason?: string;
}

export interface SearchSummaryUnavailableDiagnostic {
  readonly kind: 'suspended' | 'transient' | 'timeout' | 'unavailable';
  readonly reason: string;
}

/** Keep the active phase so a deadline records even a slot or wire that never returned. */
export class DomainLookupTimer {
  private phase: DomainLookupPhase = 'local';
  private startedAt = performance.now();
  private readonly ms = { local: 0, brokerQueue: 0, adapterQueue: 0, searxng: 0, scoring: 0 };
  private finished = false;
  private upstreamTransientReason: string | undefined;

  readonly observe: ObserveDomainLookupPhase = (phase) => {
    if (this.finished || this.phase === phase) return;
    this.tick();
    this.phase = phase;
  };

  get inSearchWait(): boolean {
    return (
      this.phase === 'brokerQueue' ||
      this.phase === 'adapterQueue' ||
      this.phase === 'searxng' ||
      Boolean(this.upstreamTransientReason)
    );
  }

  get hasUpstreamTransient(): boolean {
    return Boolean(this.upstreamTransientReason);
  }

  markUpstreamTransient(reason: string | undefined): void {
    this.upstreamTransientReason = (reason?.trim() || 'searxng_upstream_transient').slice(0, 160);
  }

  clearUpstreamTransient(): void {
    this.upstreamTransientReason = undefined;
  }

  finish(outcome: DomainLookupOutcome): DomainLookupTiming {
    this.tick();
    this.finished = true;
    return {
      outcome,
      lastPhase: this.phase,
      ms: this.ms,
      ...(this.upstreamTransientReason
        ? { upstreamTransient: true, upstreamReason: this.upstreamTransientReason }
        : {}),
    };
  }

  private tick(): void {
    const now = performance.now();
    this.ms[this.phase] += Math.round(now - this.startedAt);
    this.startedAt = now;
  }
}
