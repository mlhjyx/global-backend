import { Injectable } from '@nestjs/common';
export type RuntimeComponentStatus =
  | Readonly<{ status: 'ok' }>
  /**
   * A failed capability that must stop the worker at once, not after the
   * heartbeat's consecutive-failure tolerance when its admission is withdrawn.
   * Infrastructure probes stay tolerant of isolated timeouts.
   */
  | Readonly<{ status: 'failed'; code: string; drainImmediately?: true }>
  | Readonly<{ status: 'not_proven'; code: string; drainImmediately?: true }>;

export type RuntimeReadinessContributor = () =>
  RuntimeComponentStatus | Promise<RuntimeComponentStatus>;

function boundedComponent(value: unknown): RuntimeComponentStatus | null {
  try {
    if (value === null || typeof value !== 'object' || Array.isArray(value)) {
      return null;
    }
    const descriptors = Object.getOwnPropertyDescriptors(value);
    const status = descriptors.status;
    const code = descriptors.code;
    if (
      !status?.enumerable ||
      !Object.hasOwn(status, 'value') ||
      status.get !== undefined ||
      status.set !== undefined
    ) {
      return null;
    }
    if (status.value === 'ok') return Object.freeze({ status: 'ok' });
    if (
      (status.value === 'failed' || status.value === 'not_proven') &&
      code?.enumerable &&
      Object.hasOwn(code, 'value') &&
      code.get === undefined &&
      code.set === undefined &&
      typeof code.value === 'string' &&
      /^[A-Z][A-Z0-9_]{1,127}$/.test(code.value)
    ) {
      return Object.freeze({ status: status.value, code: code.value });
    }
  } catch {
    // Hostile values collapse to the bounded failed status below.
  }
  return null;
}

@Injectable()
export class RuntimeReadinessContributorRegistry {
  private readonly contributors = new Map<string, RuntimeReadinessContributor>();

  register(name: string, contributor: RuntimeReadinessContributor): () => void {
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(name)) {
      throw new Error('readiness contributor name is invalid');
    }
    if (this.contributors.has(name)) {
      throw new Error(`readiness contributor ${name} is already registered`);
    }
    this.contributors.set(name, contributor);
    let registered = true;
    return () => {
      if (!registered) return;
      registered = false;
      if (this.contributors.get(name) === contributor) {
        this.contributors.delete(name);
      }
    };
  }

  async check(name: string): Promise<RuntimeComponentStatus> {
    const contributor = this.contributors.get(name);
    if (!contributor) {
      return { status: 'failed', code: 'READINESS_CONTRIBUTOR_MISSING' };
    }
    try {
      const result = await contributor();
      const component = boundedComponent(result);
      if (component) return component;
    } catch {
      // The public readiness report carries bounded codes only.
    }
    return { status: 'failed', code: 'READINESS_CONTRIBUTOR_FAILED' };
  }
}
