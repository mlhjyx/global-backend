import type { LawfulBasis } from "../../discovery/provider-contract";
import type { EnrichCompanyContactsResult } from "../waterfall/enrich-company-contacts";

export interface ContactEnrichmentSafetyOptions { lawfulBasis?: LawfulBasis; contactIds?: string[]; maxProviders?: number; maxProbe?: number; attemptId?: string; }
export type ContactEnrichmentSafetyResult = EnrichCompanyContactsResult & Readonly<{ admission: "ADMITTED" | "NOT_ADMITTED"; operationRef?: string; reasonCode?: string; qualityCoverage: "PREREQUISITE_ONLY" }>;
