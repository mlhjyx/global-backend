import type { PrismaService } from '../../prisma/prisma.service';
import type { ExecutionBroker, ToolContext } from '../../tools/tool-contract';
import { isExecutionControlError } from '../../execution-budget/execution-control-error';
import { companyMayUseExternalProcessing } from '../company-suppression-gate';
import { inactiveDomainLookupCompany } from './registry-binding';
import { resolveMissingCompanyDomain } from './domain-resolver';
import { withFetchDeadline, WebsiteDeadline } from './fetch-deadline';
import { normalizeCompanyDomain } from './shared-facts-hook';

export const L0_DOMAIN_ADMISSION_LIMITS = Object.freeze({
  maxCompanies: 48,
  concurrency: 6,
  perCompanyMs: 7_000,
  totalMs: 20_000,
});

const LOW_YIELD_SOURCES = new Set(['directory', 'companies_house_registry', 'opencorporates']);

export function hasOnlyLowYieldSources(sources: ReadonlySet<string> | undefined): boolean {
  return Boolean(sources?.size && [...sources].every(source => LOW_YIELD_SOURCES.has(source)));
}

interface AdmissionCompany {
  readonly id: string;
  readonly name: string;
  readonly domain: string | null;
  readonly country: string | null;
  readonly region?: string | null;
  readonly attributes: unknown;
}
export interface L0SourceAdmissionStats {
  readonly lowYieldCompanies: number;
  readonly domainless: number;
  readonly attempted: number;
  readonly proposed: number;
  readonly unresolved: number;
  readonly inactive: number;
  readonly timedOut: number;
  readonly failed: number;
  readonly notAttempted: number;
  readonly admittedAfterTimeout: number;
  readonly admittedAfterFailure: number;
  readonly admittedNotAttempted: number;
  readonly excluded: number;
  readonly excludedCompanyIds: readonly string[];
  readonly durationMs: number;
}
export interface L0AdmissionSnapshot {
  readonly companyIds: string[];
  readonly sharedPoolRecalledCount: number;
  readonly retailNamesExcluded: number;
}

export function readL0AdmissionSnapshot(stats: unknown): L0AdmissionSnapshot | null {
  const value = (stats as { l0_admission_snapshot?: Partial<L0AdmissionSnapshot> } | null)?.l0_admission_snapshot;
  if (!value || !Array.isArray(value.companyIds) || !value.companyIds.every(id => typeof id === 'string') ||
    typeof value.sharedPoolRecalledCount !== 'number' || typeof value.retailNamesExcluded !== 'number') return null;
  return {
    companyIds: value.companyIds,
    sharedPoolRecalledCount: value.sharedPoolRecalledCount,
    retailNamesExcluded: value.retailNamesExcluded,
  };
}

/** Test for an evidence path before any low-yield, domainless candidate occupies a fit slot. */
export async function admitL0SourceCompanies<T extends AdmissionCompany>(input: {
  readonly companies: readonly T[];
  readonly sources: ReadonlyMap<string, ReadonlySet<string>>;
  readonly prisma: PrismaService;
  readonly broker: ExecutionBroker;
  readonly workspaceId: string;
  readonly runId: string;
  readonly signal?: AbortSignal;
}): Promise<{ companies: T[]; stats: L0SourceAdmissionStats }> {
  const startedAt = performance.now();
  const deadline = startedAt + L0_DOMAIN_ADMISSION_LIMITS.totalMs;
  const regular: T[] = [];
  const lowYield: T[] = [];
  for (const company of input.companies) {
    (hasOnlyLowYieldSources(input.sources.get(company.id)) ? lowYield : regular).push(company);
  }
  const domainless = lowYield.filter(company => !normalizeCompanyDomain(company.domain));
  const attempts = domainless.slice(0, L0_DOMAIN_ADMISSION_LIMITS.maxCompanies);
  const excluded = new Set<string>();
  let proposed = 0;
  let attempted = 0;
  let unresolved = 0;
  let inactive = 0;
  let timedOut = 0;
  let failed = 0;
  let stopping = false;

  async function probe(): Promise<void> {
    while (!stopping && attempted < attempts.length) {
      input.signal?.throwIfAborted();
      const remainingMs = Math.floor(deadline - performance.now());
      if (remainingMs <= 0) return;
      const company = attempts[attempted++]!;
      if (inactiveDomainLookupCompany(company.attributes)) {
        inactive++;
        excluded.add(company.id);
        continue;
      }
      let searchCompleted = false;
      const broker: ExecutionBroker = {
        checkSourcePolicy: (...args) => input.broker.checkSourcePolicy(...args),
        async invoke<I, O>(toolId: string, payload: I, ctx: ToolContext) {
          const result = await input.broker.invoke<unknown, O>(toolId,
            toolId === 'searxng.search' ? { ...payload, requireComplete: true } : payload, ctx);
          searchCompleted = toolId === 'searxng.search' && result.degraded !== true &&
            Array.isArray((result.data as { results?: unknown } | null)?.results);
          return result;
        },
      };
      try {
        const result = await withFetchDeadline(input.signal,
          Math.min(remainingMs, L0_DOMAIN_ADMISSION_LIMITS.perCompanyMs),
          signal => resolveMissingCompanyDomain({
            signal,
            broker,
            prisma: input.prisma,
            workspaceId: input.workspaceId,
            runId: input.runId,
            companyId: company.id,
            company,
            deferBinding: true,
            verifyProposedDomain: true,
            authorizeExternalAction: () => input.prisma.withWorkspace(input.workspaceId, tx =>
              companyMayUseExternalProcessing(tx, input.workspaceId, company.id)),
          }));
        if (result.domain) proposed++;
        else if (searchCompleted) {
          unresolved++;
          excluded.add(company.id);
        } else failed++;
      } catch (error) {
        input.signal?.throwIfAborted();
        if (isExecutionControlError(error)) {
          stopping = true;
          throw error;
        }
        if (error instanceof WebsiteDeadline) timedOut++;
        else failed++;
      }
    }
  }

  // Let in-flight probes settle before retrying an activity which exited on execution control.
  const workers = await Promise.allSettled(Array.from(
    { length: Math.min(attempts.length, L0_DOMAIN_ADMISSION_LIMITS.concurrency) }, () => probe()));
  for (const worker of workers) if (worker.status === 'rejected') throw worker.reason;

  const notAttempted = domainless.length - attempted;
  return {
    companies: [...regular, ...lowYield.filter(company => !excluded.has(company.id))],
    stats: {
      lowYieldCompanies: lowYield.length,
      domainless: domainless.length,
      attempted,
      proposed,
      unresolved,
      inactive,
      timedOut,
      failed,
      notAttempted,
      admittedAfterTimeout: timedOut,
      admittedAfterFailure: failed,
      admittedNotAttempted: notAttempted,
      excluded: excluded.size,
      excludedCompanyIds: [...excluded].sort(),
      durationMs: Math.round(performance.now() - startedAt),
    },
  };
}
