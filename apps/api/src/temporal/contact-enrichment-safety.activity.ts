import { isCanonicalArtifactUuid } from "../durable-results/artifact/artifact.types";
import type { LawfulBasis } from "../discovery/provider-contract";
import type { SafetyResultsPort } from "../enrichment/safety/contact-enrichment-safety.composition";
import { EnrichmentSafetyError } from "../enrichment/safety/enrichment-safety.contract";
export interface ContactEnrichmentSafetyActivityInput { workspaceId: string; companyId: string; runId: string; lawfulBasis: LawfulBasis; }
export interface ContactEnrichmentSafetyActivityResult { skipped: boolean; reason?: string; tier?: "A" | "B"; attempted?: number; costMicrousd?: number; operationRef?: string; rateLimited?: boolean; }
/** Ordinary in-activity helper only: no new Temporal workflow command, grant, budget store or changing workflow-run identity. */
export async function executeContactEnrichmentSafetyActivity(service: Pick<SafetyResultsPort, "executeRun">, input: ContactEnrichmentSafetyActivityInput): Promise<ContactEnrichmentSafetyActivityResult> {
  if (![input.workspaceId, input.companyId, input.runId].every(isCanonicalArtifactUuid)) {
    throw new EnrichmentSafetyError("INVALID_PLAN");
  }
  const result = await service.executeRun({
    workspaceId: input.workspaceId,
    companyId: input.companyId,
    businessRunId: input.runId,
    lawfulBasis: input.lawfulBasis,
    actorId: "discovery-run:" + input.runId,
  });
  if (result.admission === "NOT_ADMITTED") {
    const reasons: Readonly<Record<string, string>> = { GOVERNANCE_PENDING: "governance_pending", NO_CONFIGURED_FINDER: "no_configured_finder", NO_ENABLED_FINDER: "no_enabled_finder", NO_LAWFUL_BASIS: "no_lawful_basis_configured", BUDGET_CAP: "skipped_budget", SUPPRESSED: "suppressed", NO_DOMAIN: "no_domain", NO_CONTACTS: "no_contacts" };
    return { skipped: true, reason: reasons[result.reasonCode ?? ""] ?? "source_control_pending" };
  }
  return {
    skipped: false,
    tier: result.tier,
    attempted: result.attempted,
    costMicrousd: result.costMicrousd,
    ...(result.operationRef === undefined ? {} : { operationRef: result.operationRef }),
    ...(result.skipped === undefined ? {} : { reason: result.skipped }),
    ...(result.rateLimited ? { rateLimited: true } : {}),
  };
}
