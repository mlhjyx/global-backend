import type { RequestContext } from "../../auth/request-context";
import type { PrismaService } from "../../prisma/prisma.service";
import type { BudgetStore } from "../../tools/budget-store";
import type { ExecutionBroker } from "../../tools/tool-contract";
import { buildToolBroker, sourcePolicyReaderFrom } from "../../tools/tool-broker.factory";
import { createBypassContactEnrichmentSafetyExecutor } from "./contact-enrichment-bypass-executor";
import type { ContactEnrichmentResultsPort } from "./contact-enrichment-results.controller";
import { listCompanyEnrichmentHeads } from "./enrichment-execution.repository";
import type { ContactEnrichmentSafetyOptions, ContactEnrichmentSafetyResult } from "./contact-enrichment-safety.service";
import { buildContactEnrichmentQualityResult, encodeContactEnrichmentResultCursor } from "./contact-enrichment-results.dto";
import { isPlaceholderContact } from '../../discovery/providers/contact-quality-filter';
import { buildContactEnrichmentQualityFacts, buildStreamingContactEnrichmentQualityFacts } from "./contact-enrichment-quality-facts.dto";
import { readStreamingContactEnrichmentResult } from "./streaming-contact-enrichment-results";

/** Scoped adapter dependencies; exported so the real list/read page behaviour is directly testable. */
export interface ContactEnrichmentResultsAdapterDeps {
  readonly database: import('./enrichment-execution.repository').WorkspaceEnrichmentTransactions;
  readonly loadById: (
    context: { workspaceId: string; companyId: string },
    id: string,
  ) => Promise<import('./enrichment-safety.contract').EnrichmentRuntimeExecutionRecord | null>;
  readonly loadByRef: (
    context: { workspaceId: string; companyId: string },
    operationRef: string,
  ) => Promise<import('./enrichment-safety.contract').EnrichmentRuntimeExecutionRecord | null>;
}
async function enrichmentResultsPage(
  deps: ContactEnrichmentResultsAdapterDeps,
  context: { workspaceId: string },
  companyId: string,
  parsed: import('./contact-enrichment-results.dto').ContactEnrichmentResultsQuery,
  build: (
    record: import('./enrichment-safety.contract').EnrichmentRuntimeExecutionRecord,
  ) => unknown,
  buildStreaming: (result: import('./contact-enrichment-results.dto').ContactEnrichmentQualityResultV1) => unknown,
) {
  const scope = { workspaceId: context.workspaceId, companyId };
  const heads = await listCompanyEnrichmentHeads(deps.database, scope, {
    limit: parsed.limit,
    cursor: parsed.cursor,
    businessRunId: parsed.businessRunId,
    includeStreaming: true,
  });
  // Unknown/foreign/soft-deleted company: no legitimate empty page exists.
  if (heads === null) return null;
  const page = heads.slice(0, parsed.limit);
  const items: unknown[] = [];
  for (const head of page) {
    if (head.streaming) {
      const result = await readStreamingContactEnrichmentResult(deps.database, scope, { id: head.id });
      if (result) items.push(buildStreaming(result));
    } else {
      const record = await deps.loadById(scope, head.id);
      if (record) items.push(await build(record));
    }
  }
  const hasMore = heads.length > parsed.limit;
  const last = page[page.length - 1];
  // The cursor follows the last head of the page even when its record cannot hydrate,
  // so a skipped record never shifts the next page boundary.
  return {
    items,
    nextCursor:
      hasMore && last
        ? encodeContactEnrichmentResultCursor({ createdAt: last.createdAt, id: last.id })
        : null,
    hasMore,
  };
}
async function enrichmentResultByRef(
  deps: ContactEnrichmentResultsAdapterDeps,
  context: { workspaceId: string },
  companyId: string,
  operationRef: string,
  build: (
    record: import('./enrichment-safety.contract').EnrichmentRuntimeExecutionRecord,
  ) => unknown,
) {
  const record = await deps.loadByRef({ workspaceId: context.workspaceId, companyId }, operationRef);
  return record ? build(record) : null;
}
export function listContactEnrichmentResults(
  deps: ContactEnrichmentResultsAdapterDeps,
  context: { workspaceId: string },
  companyId: string,
  parsed: import('./contact-enrichment-results.dto').ContactEnrichmentResultsQuery,
) {
  return enrichmentResultsPage(deps, context, companyId, parsed, buildContactEnrichmentQualityResult, (result) => result);
}
export async function readContactEnrichmentResult(
  deps: ContactEnrichmentResultsAdapterDeps,
  context: { workspaceId: string },
  companyId: string,
  operationRef: string,
) {
  const existing = await enrichmentResultByRef(deps, context, companyId, operationRef, buildContactEnrichmentQualityResult);
  return existing ?? readStreamingContactEnrichmentResult(
    deps.database, { workspaceId: context.workspaceId, companyId }, { operationRef },
  );
}
function companyQualityFacts(deps: ContactEnrichmentResultsAdapterDeps, workspaceId: string, companyId: string) {
  return async (record: import('./enrichment-safety.contract').EnrichmentRuntimeExecutionRecord) => {
    const ids = record.plan?.targets.map(target => target.contactId) ?? [];
    if (!ids.length || record.view.status === 'REDACTED') return buildContactEnrichmentQualityFacts(record);
    const people = await deps.database.withWorkspace(workspaceId, tx => tx.canonicalContact.findMany({
      where: { workspaceId, companyId, id: { in: ids } }, select: { id: true, fullName: true, title: true },
    }));
    const placeholders = new Set(people.filter(isPlaceholderContact).map(p => p.id));
    return buildContactEnrichmentQualityFacts(record, placeholders);
  };
}

export function listContactEnrichmentQualityFacts(
  deps: ContactEnrichmentResultsAdapterDeps,
  context: { workspaceId: string },
  companyId: string,
  parsed: import('./contact-enrichment-results.dto').ContactEnrichmentResultsQuery,
) {
  return enrichmentResultsPage(deps, context, companyId, parsed, companyQualityFacts(deps, context.workspaceId, companyId), buildStreamingContactEnrichmentQualityFacts);
}
export async function readContactEnrichmentQualityFacts(
  deps: ContactEnrichmentResultsAdapterDeps,
  context: { workspaceId: string },
  companyId: string,
  operationRef: string,
) {
  const existing = await enrichmentResultByRef(deps, context, companyId, operationRef, companyQualityFacts(deps, context.workspaceId, companyId));
  if (existing) return existing;
  const streaming = await readStreamingContactEnrichmentResult(
    deps.database, { workspaceId: context.workspaceId, companyId }, { operationRef },
  );
  return streaming ? buildStreamingContactEnrichmentQualityFacts(streaming) : null;
}
export interface ManagedContactEnrichmentSafety {
  readonly broker: ExecutionBroker;
  readonly service?: SafetyResultsPort;
  readonly unavailableReason?: string;
}
export type SafetyResultsPort = ContactEnrichmentResultsPort & {
  executeHttp(context: RequestContext, companyId: string, options: ContactEnrichmentSafetyOptions, compactJws?: string): Promise<ContactEnrichmentSafetyResult>;
  executeRun(input: {
    workspaceId: string;
    companyId: string;
    businessRunId: string;
    lawfulBasis: import('../../discovery/provider-contract').LawfulBasis;
    actorId: string;
  }): Promise<import('./contact-enrichment-safety.service').ContactEnrichmentSafetyResult>;
};
export { createBypassContactEnrichmentSafetyExecutor };

/** Explicit fail-closed executor: no Grant verify/consume, no broker, no legacy lane. */
export function createFailClosedSafetyExecutor(reasonCode: string): SafetyResultsPort {
  const notAdmitted = (companyId: string) => ({ companyId, tier: 'B' as const, attempted: 0, costMicrousd: 0, deadlineHit: false, results: [], admission: 'NOT_ADMITTED' as const, reasonCode, qualityCoverage: 'PREREQUISITE_ONLY' as const });
  return {
    executeHttp: async (_context, companyId) => notAdmitted(companyId),
    executeRun: async (input) => notAdmitted(input.companyId),
    listEnrichmentExecutions: async () => ({ items: [], nextCursor: null, hasMore: false }),
    readEnrichmentExecution: async () => null,
    recoverEnrichmentExecution: async () => null,
    listEnrichmentQualityFacts: async () => ({ items: [], nextCursor: null, hasMore: false }),
    readEnrichmentQualityFacts: async () => null,
  };
}
/** Shared API and worker composition for the stateless contact waterfall. */
export function createManagedContactEnrichmentSafety(input: {
  gateway?: import("../../model-gateway/model-gateway").ModelGateway;
  prisma: PrismaService;
  env?: NodeJS.ProcessEnv;
  budgetStore: BudgetStore;
  sourcePolicyReader?: ReturnType<typeof sourcePolicyReaderFrom>;
}): ManagedContactEnrichmentSafety {
  const broker = buildToolBroker({
    gateway: input.gateway,
    prisma: input.prisma,
    budgetStore: input.budgetStore,
    sourcePolicyReader: input.sourcePolicyReader ?? sourcePolicyReaderFrom(input.prisma),
  });
  return {
    broker,
    service: createBypassContactEnrichmentSafetyExecutor({ prisma: input.prisma, env: input.env, broker }),
  };
}
