import { appendRunEvent } from '../../discovery/run2/run-events';
import { createFinderDispatch } from '../finders/finder-dispatch';
import { types } from "node:util";
import { ForbiddenException } from "@nestjs/common";
import { isCanonicalArtifactUuid } from "../../durable-results/artifact/artifact.types";
import { enrichContactsIdentity, operationKey } from "../../execution-limits/operation-identity";
import { isValidLawfulBasis } from "../../discovery/compliance/email-verification-gate";
import type { LawfulBasis } from "../../discovery/provider-contract";
import type { PrismaService } from "../../prisma/prisma.service";
import type { ExecutionBroker } from "../../tools/tool-contract";
import {
  resolveConfiguredFinderProviders,
  resolveConfiguredTailFinderProviders,
} from "../finders/finder-pool";
import { checkProviderGates } from "../provider-gates";
import {
  gateConfiguredCatchAllResolver,
} from "../verification/provider-pool";
import {
  enrichCompanyContacts,
  gateConfiguredVerificationProviders,
  loadCompanyContactEnrichmentTier,
  reachableContactEnrichmentFinders,
} from "../waterfall/enrich-company-contacts";
import { PrismaCircuitBreakerStore } from "../waterfall/circuit-breaker";
import {
  closedSafetyRecord,
  denseSafetyArray,
  EnrichmentSafetyError,
  safetyInteger,
} from "./enrichment-safety.contract";
import { EnrichmentExecutionQueryRepository } from "./enrichment-execution.repository";
import type {
  ContactEnrichmentResultsAdapterDeps,
  SafetyResultsPort,
} from "./contact-enrichment-safety.composition";
import {
  listContactEnrichmentQualityFacts,
  listContactEnrichmentResults,
  readContactEnrichmentQualityFacts,
  readContactEnrichmentResult,
} from "./contact-enrichment-safety.composition";
import type {
  ContactEnrichmentSafetyOptions,
  ContactEnrichmentSafetyResult,
} from "./contact-enrichment-safety.service";

function assertSafetyAddress(
  workspaceId: string,
  companyId: string,
  operationRef?: string,
): void {
  if (
    ![workspaceId, companyId].every(isCanonicalArtifactUuid) ||
    (operationRef !== undefined && !/^[a-f0-9]{64}$/.test(operationRef))
  ) {
    throw new EnrichmentSafetyError("INVALID_PLAN");
  }
}

function normalizeHttpOptions(
  value: ContactEnrichmentSafetyOptions,
): ContactEnrichmentSafetyOptions {
  if (
    !value ||
    typeof value !== "object" ||
    Array.isArray(value) ||
    types.isProxy(value)
  ) {
    throw new EnrichmentSafetyError("INVALID_PLAN");
  }
  const allowed = [
    "lawfulBasis",
    "contactIds",
    "maxProviders",
    "maxProbe",
    "attemptId",
  ];
  const keys = Reflect.ownKeys(value);
  if (keys.some((key) => typeof key !== "string" || !allowed.includes(key))) {
    throw new EnrichmentSafetyError("INVALID_PLAN");
  }
  const row = closedSafetyRecord(value, keys as string[]);
  if (!isValidLawfulBasis(row.lawfulBasis as LawfulBasis | undefined)) {
    throw new ForbiddenException({
      error: {
        code: "CONTACT_ENRICH_LAWFUL_BASIS_REQUIRED",
        message:
          "an explicit lawful basis is required for external contact enrichment",
      },
    });
  }
  const lawfulBasis = row.lawfulBasis as LawfulBasis;
  for (const text of [lawfulBasis.ref, lawfulBasis.note, row.attemptId]) {
    if (
      text !== undefined &&
      (typeof text !== "string" ||
        text.length > 4096 ||
        Array.from(text).some(
          (char) => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127,
        ))
    ) {
      throw new EnrichmentSafetyError("INVALID_PLAN");
    }
  }
  const contactIds =
    row.contactIds === undefined
      ? undefined
      : denseSafetyArray(row.contactIds, 10).map((id) => {
          if (!isCanonicalArtifactUuid(id)) {
            throw new EnrichmentSafetyError("INVALID_PLAN");
          }
          return id;
        });
  if (contactIds && new Set(contactIds).size !== contactIds.length) {
    throw new EnrichmentSafetyError("INVALID_PLAN");
  }
  return {
    lawfulBasis: {
      basis: lawfulBasis.basis,
      ...(lawfulBasis.ref === undefined ? {} : { ref: lawfulBasis.ref }),
      ...(lawfulBasis.note === undefined ? {} : { note: lawfulBasis.note }),
    },
    ...(contactIds === undefined ? {} : { contactIds: [...contactIds].sort() }),
    ...(row.maxProviders === undefined
      ? {}
      : { maxProviders: safetyInteger(row.maxProviders, 1, 3) }),
    ...(row.maxProbe === undefined
      ? {}
      : { maxProbe: safetyInteger(row.maxProbe, 1, 6) }),
    ...(row.attemptId === undefined ? {} : { attemptId: row.attemptId as string }),
  };
}

/**
 * Runs the contact waterfall with per-request technical limits, provider and
 * source policy gates, suppression and DSR checks, and lawful-basis enforcement.
 * Historical execution views read the persisted business snapshots.
 */
export function createContactEnrichmentSafetyExecutor(deps: {
  readonly prisma: PrismaService;
  readonly env?: NodeJS.ProcessEnv;
  readonly broker: ExecutionBroker;
  readonly runWaterfall?: typeof enrichCompanyContacts;
}): SafetyResultsPort {
  const env = deps.env ?? process.env;
  const runWaterfall = deps.runWaterfall ?? enrichCompanyContacts;
  const interval = Number(env.PROSPEO_MIN_INTERVAL_MS);
  const dispatchFinder = createFinderDispatch(Number.isSafeInteger(interval) && interval >= 600 ? interval : 600);
  const sharedPrimaryFinders = resolveConfiguredFinderProviders(env);
  const sharedTailFinders = resolveConfiguredTailFinderProviders(env);
  const sharedCircuits = new PrismaCircuitBreakerStore(deps.prisma);
  const query = new EnrichmentExecutionQueryRepository(deps.prisma);
  const resultsAdapters: ContactEnrichmentResultsAdapterDeps = {
    database: deps.prisma,
    loadById: (scope, id) => query.loadById(scope, id),
    loadByRef: (scope, operationRef) => query.loadByRef(scope, operationRef),
  };

  const notAdmitted = (
    companyId: string,
    tier: "A" | "B",
    reasonCode: string,
  ): ContactEnrichmentSafetyResult => ({
    companyId,
    tier,
    attempted: 0,
    costMicrousd: 0,
    deadlineHit: false,
    results: [],
    admission: "NOT_ADMITTED",
    reasonCode,
    qualityCoverage: "PREREQUISITE_ONLY",
  });

  const executeDirect = async (params: {
    authorizeExternalAction?: () => Promise<boolean>;
    workspaceId: string;
    companyId: string;
    accountKey: string;
    actorId: string;
    lawfulBasis: LawfulBasis;
    runId?: string;
    contactIds?: string[];
    maxProviders?: number;
    maxProbe?: number;
  }): Promise<ContactEnrichmentSafetyResult> => {
    const primary = sharedPrimaryFinders;
    const tail = sharedTailFinders;
    const tier = await loadCompanyContactEnrichmentTier(
      deps.prisma,
      { workspaceId: params.workspaceId, companyId: params.companyId },
      tail.length > 0,
    );
    const reachable = reachableContactEnrichmentFinders(primary, tail, tier);
    const observeEnabled = async (enabledFinders: string[]) => {
      const runId = params.runId;
      if (!runId) return;
      await deps.prisma.withWorkspace(params.workspaceId, tx => appendRunEvent(tx as never, {
        workspaceId: params.workspaceId, runId, type: 'company_enrichment_observed', level: 'info',
        payload: { companyId: params.companyId, status: 'finder_availability', enabledFinders },
      }));
    };
    if (reachable.length === 0) {
      await observeEnabled([]);
      return notAdmitted(params.companyId, tier, "NO_CONFIGURED_FINDER");
    }
    const enabled: typeof reachable = [];
    for (const finder of reachable) {
      if ((await checkProviderGates(deps.prisma, finder)).ok) enabled.push(finder);
    }
    if (enabled.length === 0) {
      await observeEnabled([]);
      return notAdmitted(params.companyId, tier, "NO_ENABLED_FINDER");
    }
    const verifiers = await gateConfiguredVerificationProviders(
      deps.prisma,
      env,
    );
    const catchAllResolver = await gateConfiguredCatchAllResolver(
      deps.prisma,
      env,
    );
    const { finderStops = [], skippedFinderContacts = 0, ...result } = await runWaterfall(
      {
        prisma: deps.prisma,
        ownerPrisma: deps.prisma,
        finders: enabled,
        dispatchFinder,
        authorizeExternalAction: params.authorizeExternalAction,
        verifiers,
        catchAllResolver,
        circuits: sharedCircuits,
        actorId: params.actorId,
      },
      {
        workspaceId: params.workspaceId,
        companyId: params.companyId,
        ...(params.contactIds === undefined
          ? {}
          : { contactIds: params.contactIds }),
        lawfulBasis: params.lawfulBasis,
        ...(params.runId === undefined ? {} : { runId: params.runId }),
        accountKey: params.accountKey,
        ...(params.maxProviders === undefined
          ? {}
          : { maxProvidersPerContact: params.maxProviders }),
        ...(params.maxProbe === undefined
          ? {}
          : { maxVerificationCalls: params.maxProbe }),
      },
    );
    const runId = params.runId;
    if (runId && !finderStops.length) await observeEnabled(enabled.map(finder => finder.key));
    if (runId && finderStops.length) {
      await deps.prisma.withWorkspace(params.workspaceId, async (tx) => {
        for (const stop of finderStops) {
          await appendRunEvent(tx as never, {
            workspaceId: params.workspaceId,
            runId,
            type: 'company_enrichment_observed',
            level: 'warn',
            payload: {
              companyId: params.companyId, ...stop, status: 'provider_unavailable',
              enabledFinders: enabled.map(finder => finder.key), skippedFinderContacts,
            },
          });
        }
      });
    }
    if (result.skipped === "no_domain") {
      return {
        ...result,
        tier,
        admission: "NOT_ADMITTED",
        reasonCode: "NO_DOMAIN",
        qualityCoverage: "PREREQUISITE_ONLY",
      };
    }
    if (result.skipped === "no_contacts") {
      return {
        ...result,
        tier,
        admission: "NOT_ADMITTED",
        reasonCode: "NO_CONTACTS",
        qualityCoverage: "PREREQUISITE_ONLY",
      };
    }
    return {
      ...result,
      tier,
      admission: "ADMITTED",
      ...(result.authorizationDenied ? { reasonCode: "AUTHORIZATION_DENIED" } : {}),
      qualityCoverage: "PREREQUISITE_ONLY",
    };
  };

  return {
    executeHttp: async (context, companyId, options) => {
      assertSafetyAddress(context.workspaceId, companyId);
      const normalized = normalizeHttpOptions(options);
      const scope = enrichContactsIdentity(companyId, {
        attemptId: normalized.attemptId,
      });
      const accountKey = operationKey(scope);
      const { rateLimited: _rateLimited, ...result } = await executeDirect({
        workspaceId: context.workspaceId,
        companyId,
        accountKey,
        actorId: context.userId,
        lawfulBasis: normalized.lawfulBasis!,
        ...(normalized.contactIds === undefined
          ? {}
          : { contactIds: normalized.contactIds }),
        ...(normalized.maxProviders === undefined
          ? {}
          : { maxProviders: normalized.maxProviders }),
        ...(normalized.maxProbe === undefined
          ? {}
          : { maxProbe: normalized.maxProbe }),
      });
      return result;
    },
    executeRun: async (input) => {
      assertSafetyAddress(input.workspaceId, input.companyId);
      if (!isCanonicalArtifactUuid(input.businessRunId)) {
        throw new EnrichmentSafetyError("INVALID_PLAN");
      }
      const normalized = normalizeHttpOptions({
        lawfulBasis: input.lawfulBasis,
      });
      return executeDirect({
        workspaceId: input.workspaceId,
        companyId: input.companyId,
        accountKey: input.businessRunId,
        actorId: input.actorId,
        lawfulBasis: normalized.lawfulBasis!,
        runId: input.businessRunId,
        authorizeExternalAction: input.authorizeExternalAction,
      });
    },
    listEnrichmentExecutions: async (context, companyId, parsed) => {
      assertSafetyAddress(context.workspaceId, companyId);
      return listContactEnrichmentResults(
        resultsAdapters,
        context,
        companyId,
        parsed,
      );
    },
    readEnrichmentExecution: async (context, companyId, operationRef) => {
      assertSafetyAddress(context.workspaceId, companyId, operationRef);
      return readContactEnrichmentResult(
        resultsAdapters,
        context,
        companyId,
        operationRef,
      );
    },
    listEnrichmentQualityFacts: async (context, companyId, parsed) => {
      assertSafetyAddress(context.workspaceId, companyId);
      return listContactEnrichmentQualityFacts(
        resultsAdapters,
        context,
        companyId,
        parsed,
      );
    },
    readEnrichmentQualityFacts: async (context, companyId, operationRef) => {
      assertSafetyAddress(context.workspaceId, companyId, operationRef);
      return readContactEnrichmentQualityFacts(
        resultsAdapters,
        context,
        companyId,
        operationRef,
      );
    },
    recoverEnrichmentExecution: async (context, companyId, operationRef) => {
      assertSafetyAddress(context.workspaceId, companyId, operationRef);
      const scopes = new Set(context.scopes ?? []);
      if (
        !["acquisition:write", "contact-discovery:read", "compliance:manage"].every(
          (scope) => scopes.has(scope as never),
        )
      ) {
        throw new ForbiddenException(
          "contact enrichment recovery scope required",
        );
      }
      return readContactEnrichmentResult(
        resultsAdapters,
        context,
        companyId,
        operationRef,
      );
    },
  };
}
