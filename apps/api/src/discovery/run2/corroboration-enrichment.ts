import { runAllowsExternal } from '../run-icp-snapshot';
import type { Prisma } from "@prisma/client";
import type { DiscoveryExecutionContext } from "../../execution-limits/discovery-execution-context";
import type { ManufacturerNetworkExecutionSnapshot } from "../manufacturer-network-execution";
import type { PrismaService } from "../../prisma/prisma.service";
import {
  isExecutionControlError,
} from "../../execution-budget/execution-control-error";
import { ToolPolicyDenied } from "../../tools/tool-broker";
import { ViesTransientError } from "../../adapters/vies";
import type { DiscoveryProviderRegistry } from "../provider.registry";
import type {
  CompanyEnrichmentAdapter,
  EnrichmentResult,
} from "../provider-contract";
import {
  companyMayUseExternalProcessing,
  loadCompanyForSuppressionSafeWrite,
} from "../company-suppression-gate";
import { sanitizeCanonicalCompanyAttributes } from "../canonical-company-attributes";
import {
  splitViesVat,
  VIES_PUBLIC_NAME_REDACTED_COUNTRIES,
} from "../website-profile/eu-vat";
import {
  VIES_ATTEMPTED_MARKER,
  viesAttemptToken,
} from "../judgment/rejudge-candidates";
import {
  commitCompanyEnrichmentResults,
  enrichmentHitSurvivesGovernance,
} from "../company-enrichment-commit";
import { touchCanonicalCompanyLastCheckedAt } from "../company-freshness";
import { currentEvidenceBundle } from "../evidence-bundle";
import {
  enrichmentIdentityConflicts,
  scopeIndependentEnrichment,
} from "../enrichment-identity";
import { MAX_DISCOVERY_ENRICH_COMPANIES } from "../execution-envelope";
import { appendRunEvent } from "./run-events";

const SOURCES = new Set(["gleif", "vies", "wikidata"]);

export interface CorroborationDependencies {
  prisma: PrismaService;
  providers: DiscoveryProviderRegistry;
}

export interface CorroborationCompany {
  name: string;
  domain: string | null;
  country: string | null;
  region: string | null;
  attributes: unknown;
}

export interface CorroborationCoreArgs {
  workspaceId: string;
  companyId: string;
  runId?: string;
  icpId?: string;
  correlationId?: string;
  /** Optional provider keys allowed to re-run even when already present in the current evidence bundle. */
  forceRefreshProviders?: readonly string[] | ReadonlySet<string>;
  skipProvider?: (key: string) => Promise<boolean>;
  onObserved?: (
    tx: Prisma.TransactionClient,
    provider: string,
    status: string,
  ) => Promise<void>;
}

export interface CorroborationOutcome {
  readonly provider: string;
  readonly status: string;
  readonly stored: boolean;
}

interface Input {
  manufacturerNetworkExecution?: ManufacturerNetworkExecutionSnapshot;
  workspaceId: string;
  runId: string;
  icpId: string;
  companyId: string;
  enrichmentSlot?: number;
}

function withinQuota(slot: number | undefined): boolean {
  return (
    slot !== undefined &&
    Number.isInteger(slot) &&
    slot >= 0 &&
    slot < MAX_DISCOVERY_ENRICH_COMPANIES
  );
}

async function permitted(
  deps: CorroborationDependencies,
  workspaceId: string,
  companyId: string,
  runId: string | undefined,
  providerKey: string,
): Promise<boolean> {
  return deps.prisma.withWorkspace(workspaceId, async tx => {
    if (runId && !await runAllowsExternal(tx, workspaceId, runId, providerKey)) return false;
    return companyMayUseExternalProcessing(tx, workspaceId, companyId);
  });
}

function readWebsiteProfileIdentity(attributes: unknown): {
  vatId?: string;
  legalName?: string;
} {
  if (!attributes || typeof attributes !== "object" || Array.isArray(attributes)) {
    return {};
  }
  const attrs = attributes as Record<string, unknown>;
  const profile = attrs.website_profile;
  const record =
    profile && typeof profile === "object" && !Array.isArray(profile)
      ? (profile as Record<string, unknown>)
      : null;
  const vatCandidate =
    typeof record?.vat_id === "string" && record.vat_id.trim()
      ? record.vat_id.trim()
      : typeof attrs.vat_id === "string" && attrs.vat_id.trim()
        ? attrs.vat_id.trim()
        : undefined;
  return {
    ...(vatCandidate ? { vatId: vatCandidate } : {}),
    ...(typeof record?.legal_name === "string" && record.legal_name.trim()
      ? { legalName: record.legal_name.trim() }
      : {}),
  };
}

function classifyProviderErrorStatus(key: string, error: unknown): string {
  if (key === "vies" && error instanceof ViesTransientError) {
    if (error.code === "VIES_RATE_LIMITED") return "rate_limited";
    if (error.code === "VIES_RATE_LIMITED_COOLDOWN") return "not_executed_rate_limited";
    return "provider_unavailable";
  }
  if (key === "wikidata" && error instanceof Error) {
    if (error.message === "WIKIDATA_RATE_LIMITED_COOLDOWN") return "not_executed_rate_limited";
    if (error.message === "WIKIDATA_RATE_LIMITED") return "rate_limited";
  }
  return "provider_failed";
}

async function commit(
  deps: CorroborationDependencies,
  args: CorroborationCoreArgs,
  key: string,
  status: string,
  result?: EnrichmentResult,
): Promise<CorroborationOutcome> {
  return deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
    const stored = status === "matched" && result
      ? await commitCompanyEnrichmentResults(tx, {
          workspaceId: args.workspaceId,
          companyId: args.companyId,
          hits: [{ key, result }],
          signalTimestamp: new Date(),
        })
      : false;
    const finalStatus = status === "matched" && !stored ? "write_skipped" : status;
    await args.onObserved?.(tx, key, finalStatus);
    return { provider: key, status: finalStatus, stored };
  });
}

async function probe(
  deps: CorroborationDependencies,
  args: CorroborationCoreArgs,
  operationId: string,
  company: CorroborationCompany,
  provider: CompanyEnrichmentAdapter,
): Promise<CorroborationOutcome> {
  const key = provider.key;
  let result: EnrichmentResult;
  try {
    result = await provider.enrichCompany(
      {
        name: company.name,
        domain: company.domain ?? undefined,
        country: company.country ?? undefined,
        region: company.region ?? undefined,
        ...readWebsiteProfileIdentity(company.attributes),
      },
      {
        workspaceId: args.workspaceId,
        runId: operationId,
        correlationId: args.correlationId ?? operationId,
        artifactSubject: { subjectType: "company", subjectId: args.companyId },
        authorizeExternalAction: () =>
          permitted(deps, args.workspaceId, args.companyId, args.runId, provider.key),
      },
    );
  } catch (error) {
    if (
      error instanceof ToolPolicyDenied &&
      (/^(?:source_policy(?: |$)|purpose not allowed for |domain \S+ is SUSPENDED$|source compliance )/u.test(error.reason) ||
        !isExecutionControlError(error))
    ) {
      return commit(deps, args, key, "policy_blocked");
    }
    if (isExecutionControlError(error)) throw error;
    return commit(deps, args, key, classifyProviderErrorStatus(key, error));
  }
  const conflict =
    result.matched &&
    enrichmentIdentityConflicts(company, key, result.attributes);
  const status = conflict
    ? "identity_unconfirmed"
    : result.matched && enrichmentHitSurvivesGovernance({ key, result })
      ? "matched"
      : "miss";
  return commit(deps, args, key, status, result);
}

/**
 * Shared T1/T2 corroboration execution core used by Run2 discovery and future
 * audited lead rejudge flows.
 */
export async function corroborateCompanyWithProviders(
  deps: CorroborationDependencies,
  args: CorroborationCoreArgs,
  operationId: string,
  company: CorroborationCompany,
  providers: readonly CompanyEnrichmentAdapter[],
): Promise<CorroborationOutcome[]> {
  const present = new Set(
    currentEvidenceBundle({
      ...company,
      attributes: scopeIndependentEnrichment(company),
    }).entries.map((entry) => entry.source_key),
  );
  const forceRefresh =
    args.forceRefreshProviders instanceof Set
      ? args.forceRefreshProviders
      : new Set(args.forceRefreshProviders ?? []);
  const outcomes: CorroborationOutcome[] = [];
  for (const provider of providers) {
    // New manufacturer-network probes are handled by Discovery v3. The
    // historical v2 probe and writer require the retired execution ledger.
    if (!SOURCES.has(provider.key) || (present.has(provider.key) && !forceRefresh.has(provider.key))) continue;
    if (args.skipProvider && (await args.skipProvider(provider.key))) {
      continue;
    }
    if (!(await permitted(deps, args.workspaceId, args.companyId, args.runId, provider.key))) {
      continue;
    }
    outcomes.push(await probe(deps, args, operationId, company, provider));
  }
  return outcomes;
}

/** Existing, quoted T1/T2 enrichment runs before final fit, independently of website freshness. */
export async function corroborateCompanyBeforeFit(
  deps: CorroborationDependencies,
  args: Input,
  context: DiscoveryExecutionContext,
): Promise<void> {
  if (!withinQuota(args.enrichmentSlot)) return;
  const setup = await deps.prisma.withWorkspace(
    args.workspaceId,
    async (tx) => {
      const job = await tx.discoveryCompanyJob.findFirst({
        where: {
          workspaceId: args.workspaceId,
          runId: args.runId,
          canonicalCompanyId: args.companyId,
          verdictQuick: { in: ["match", "weak"] },
          stage: "profiling",
          run: {
            workspaceId: args.workspaceId,
            id: args.runId,
            icpId: args.icpId,
            planId: context.planId,
          },
        },
        select: { canonicalCompanyId: true },
      });
      if (
        !job ||
        !(await companyMayUseExternalProcessing(
          tx,
          args.workspaceId,
          args.companyId,
        ))
      ) {
        return null;
      }
      const company = await tx.canonicalCompany.findUnique({
        where: { id: args.companyId },
        select: {
          name: true,
          domain: true,
          country: true,
          region: true,
          attributes: true,
        },
      });
      if (!company) return null;
      if (!await runAllowsExternal(tx, args.workspaceId, args.runId)) return null;
      const providers = await deps.providers.routeEnrichment(tx as never);
      return { company, providers };
    },
  );
  if (!setup) return;
  await corroborateCompanyWithProviders(
    deps,
    {
      workspaceId: args.workspaceId,
      runId: args.runId,
      icpId: args.icpId,
      companyId: args.companyId,
      skipProvider: async (providerKey) => {
        const previous = await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
          tx.runEvent.findFirst({
            where: {
              workspaceId: args.workspaceId,
              runId: args.runId,
              type: "company_enrichment_observed",
              AND: [
                { payload: { path: ["companyId"], equals: args.companyId } },
                { payload: { path: ["provider"], equals: providerKey } },
              ],
            },
            orderBy: { seq: "desc" },
            select: { payload: true },
          }),
        );
        return Boolean(previous);
      },
      onObserved: async (tx, providerKey, status) => {
        await appendRunEvent(tx as never, {
          workspaceId: args.workspaceId,
          runId: args.runId,
          type: "company_enrichment_observed",
          payload: {
            companyId: args.companyId,
            provider: providerKey,
            stage: "profiling",
            status,
          },
        });
      },
    },
    context.runId,
    setup.company,
    setup.providers,
  );
}

const VIES_NON_TRANSIENT_MISS_STATUSES = new Set([
  "miss",
  "identity_unconfirmed",
  "write_skipped",
]);

function readViesAttemptedMarker(attributes: unknown): string | null {
  if (!attributes || typeof attributes !== "object" || Array.isArray(attributes)) {
    return null;
  }
  const profile = (attributes as Record<string, unknown>).website_profile;
  if (!profile || typeof profile !== "object" || Array.isArray(profile)) {
    return null;
  }
  const value = (profile as Record<string, unknown>)[VIES_ATTEMPTED_MARKER];
  return typeof value === "string" ? value : null;
}

/**
 * Suppression-safe CAS merge write onto a bookkeeping marker under
 * `canonical_company.attributes.website_profile.<markerKey>` following
 * `fit-judge.ts` `persistEvidenceBundle`: required when `commitCompanyEnrichmentResults`
 * skips writing `namespaceMarkers` because `hits` is empty (e.g. non-transient VIES miss
 * `_vies_attempted` or deterministic `null` website profile `_parser_version`).
 */
export async function persistWebsiteProfileMarkerInTransaction(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
  markerKey: string,
  markerValue: string,
): Promise<void> {
  const current = await loadCompanyForSuppressionSafeWrite(tx, workspaceId, companyId);
  if (!current) return;
  const versionRow = await tx.canonicalCompany.findUnique({
    where: { id: companyId },
    select: { version: true, status: true },
  });
  if (!versionRow || versionRow.status === "SUPPRESSED") return;
  const existingProfile =
    current.attributes.website_profile &&
    typeof current.attributes.website_profile === "object" &&
    !Array.isArray(current.attributes.website_profile)
      ? (current.attributes.website_profile as Record<string, unknown>)
      : {};
  const nextAttributes = sanitizeCanonicalCompanyAttributes({
    ...current.attributes,
    website_profile: {
      ...existingProfile,
      [markerKey]: markerValue,
    },
  });
  await tx.canonicalCompany.updateMany({
    where: {
      id: companyId,
      workspaceId,
      status: { not: "SUPPRESSED" },
      version: versionRow.version,
    },
    data: {
      attributes: nextAttributes as unknown as Prisma.InputJsonValue,
      version: { increment: 1 },
    },
  });
  await touchCanonicalCompanyLastCheckedAt(tx, {
    workspaceId,
    companyId,
    checkedAt: new Date(),
  });
}

export interface RejudgeCorroborationInput {
  readonly workspaceId: string;
  readonly icpId: string;
  readonly companyId: string;
  readonly rejudgeId: string;
  readonly correlationId: string;
}

/**
 * Audited lead rejudge T1/T2 corroboration (no discoveryCompanyJob / runEvent coupling).
 * Writes `_vies_attempted` on non-transient VIES misses while leaving transient errors retryable.
 */
export async function corroborateCompanyForRejudge(
  deps: CorroborationDependencies,
  args: RejudgeCorroborationInput,
): Promise<{ readonly outcomes: readonly CorroborationOutcome[]; readonly viesMatched: boolean }> {
  const setup = await deps.prisma.withWorkspace(args.workspaceId, async (tx) => {
    if (!(await companyMayUseExternalProcessing(tx, args.workspaceId, args.companyId))) {
      return null;
    }
    const company = await tx.canonicalCompany.findUnique({
      where: { id: args.companyId },
      select: {
        name: true,
        domain: true,
        country: true,
        region: true,
        attributes: true,
      },
    });
    if (!company) return null;
    const providers = await deps.providers.routeEnrichment(tx as never);
    return { company, providers };
  });
  if (!setup) return { outcomes: [], viesMatched: false };

  const identity = readWebsiteProfileIdentity(setup.company.attributes);
  const split = identity.vatId ? splitViesVat(identity.vatId) : null;
  const attemptToken = split ? viesAttemptToken(split.vatId) : null;
  const previousAttempt = readViesAttemptedMarker(setup.company.attributes);
  const skipVies =
    !split ||
    VIES_PUBLIC_NAME_REDACTED_COUNTRIES.has(split.countryCode) ||
    VIES_PUBLIC_NAME_REDACTED_COUNTRIES.has(split.isoCountry) ||
    previousAttempt === attemptToken;

  const outcomes = await corroborateCompanyWithProviders(
    deps,
    {
      workspaceId: args.workspaceId,
      icpId: args.icpId,
      companyId: args.companyId,
      correlationId: args.correlationId,
      skipProvider: async (providerKey) => providerKey === "vies" && skipVies,
    },
    args.rejudgeId,
    setup.company,
    setup.providers,
  );

  const viesOutcome = outcomes.find((entry) => entry.provider === "vies");
  const viesMatched = Boolean(viesOutcome?.status === "matched" && viesOutcome.stored);
  if (
    attemptToken &&
    viesOutcome &&
    VIES_NON_TRANSIENT_MISS_STATUSES.has(viesOutcome.status)
  ) {
    await deps.prisma.withWorkspace(args.workspaceId, (tx) =>
      persistWebsiteProfileMarkerInTransaction(
        tx,
        args.workspaceId,
        args.companyId,
        VIES_ATTEMPTED_MARKER,
        attemptToken,
      ),
    );
  }
  return { outcomes, viesMatched };
}
