import { stampLawfulBasis } from '../discovery/compliance/email-verification-gate';
import { MAX_RUN_ENRICH_COMPANIES } from '../discovery/execution-envelope';
import type { LawfulBasis } from '../discovery/provider-contract';
import { runBypassStreamingContactEnrichment } from '../enrichment/safety/streaming-contact-enrichment-results';
import type { SafetyResultsPort } from '../enrichment/safety/contact-enrichment-safety.composition';
import { withStreamingL2CompanyScope } from '../execution-limits/task-call-scope';
import type { PrismaService } from '../prisma/prisma.service';
import { parseConfiguredLawfulBasis } from './backlog.activities';
import { executeContactEnrichmentSafetyActivity } from './contact-enrichment-safety.activity';

/** An explicit malformed setting closes the gate. An absent setting uses the shared provider policy. */
export function resolveStreamingContactDiscoveryLawfulBasis(
  value: string | undefined,
  providerConfig: unknown,
): LawfulBasis | undefined {
  const raw = value?.trim();
  if (!raw) return parseConfiguredLawfulBasis(providerConfig);
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    decoded = raw;
  }
  const nested = typeof decoded === 'string' ? { basis: decoded } : decoded;
  return parseConfiguredLawfulBasis(nested) ?? parseConfiguredLawfulBasis({ lawfulBasis: nested });
}

export { withStreamingL2CompanyScope as runWithStreamingL2BypassBudgetScope };

export async function enrichMatchedStreamingCompany(
  deps: {
    prisma: PrismaService;
    safety?: Pick<SafetyResultsPort, 'executeRun'>;
  },
  input: {
    workspaceId: string;
    runId: string;
    companyId: string;
    enrichmentSlot?: number;
    providerConfig: unknown;
  },
): Promise<void> {
  const { prisma, safety } = deps;
  const { workspaceId, runId, companyId, enrichmentSlot, providerConfig } = input;
  if (!safety || enrichmentSlot === undefined || !Number.isSafeInteger(enrichmentSlot) ||
      enrichmentSlot < 0 || enrichmentSlot >= MAX_RUN_ENRICH_COMPANIES) return;
  const configured = parseConfiguredLawfulBasis(providerConfig);
  if (!configured) return;
  const scope = { workspaceId, runId, companyId };
  const job = await prisma.withWorkspace(workspaceId, (tx) => tx.discoveryCompanyJob.findFirst({
    where: {
      workspaceId,
      runId,
      canonicalCompanyId: companyId,
      verdictDeep: 'match',
      run: { status: { in: ['RUNNING', 'DONE', 'PARTIAL'] } },
    },
    select: { contactEnrichmentStatus: true },
  }));
  if (!job) return;
  const execute = async () => {
    const lawfulBasis = stampLawfulBasis(configured, `discovery-run:${runId}`, new Date().toISOString());
    return executeContactEnrichmentSafetyActivity(safety, { ...scope, lawfulBasis });
  };
  await withStreamingL2CompanyScope(scope, () =>
    runBypassStreamingContactEnrichment(prisma, scope, execute),
  );
}
