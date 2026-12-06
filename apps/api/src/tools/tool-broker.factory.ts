import {
  registerContactEnrichmentSafetyTools,
  createStepAwareSmtpRcptProbeTool,
  type ContactEnrichmentSafetyToolDeps,
} from "./contact-enrichment-safety-tools";
import { PrismaClient } from "@prisma/client";
import { ToolRegistry } from "./tool-registry";
import { registerBuiltinTools, urlContentCacheEnabled } from "./builtin-tools";
import {
  createPrismaUrlContentCache,
  type UrlContentCacheDb,
} from "../adapters/url-content-cache";
import { registerSourceTools } from "./source-tools";
import { ToolBroker, ToolTrace } from "./tool-broker";
import type { PrismaService } from "../prisma/prisma.service";
import type { BudgetStore } from "./budget-store";
import { createWorkspaceBudgetStore } from "../execution-budget/legacy-execution-budget-mode";
import type { RateLimitStore } from "./rate-limiter";
import type { ArtifactSubjectAdmissionPort } from "./artifact-execution-port";
import type { DiscoveryV3ArtifactExecutionPort } from "./discovery-v3-artifact-execution-port";
import { createDiscoveryV3ArtifactExecutionFromEnv, createArtifactSubjectAdmissionFromEnv } from "../durable-results/artifact/generic-operation-artifact.runtime";
import { sourcePolicyDomainSuffixes } from "../discovery/source-policy-domain";
import { directoryMemberContactPolicyWithheld } from "../discovery/directory-member-contact-policy";
import { rateLimitStoreFromEnvironment } from "../execution-limits/rate-limit-runtime";

/** source_policy 表的最小客户端面（PrismaClient 或事务客户端皆可）。 */
type SourcePolicyDb = { sourcePolicy: PrismaClient["sourcePolicy"] };

/** Broker 用的 source_policy 读取器：按域名查（SUSPENDED + 用途）。未登记 → null（无策略）。 */
export type SourcePolicyReader = (
  domain: string,
) => Promise<{ suspended: boolean; allowedPurpose?: string[] } | null>;

/** 源合规矩阵（source_compliance_matrix，平台表无 RLS）的最小读取面。 */
type SourceComplianceDb = {
  sourceComplianceMatrix: PrismaClient["sourceComplianceMatrix"];
};

/** Broker 用的源合规矩阵读取器：按 sourceKey 查。未登记 → null；approved = approved_at 非空。 */
export type SourceComplianceReader = (
  sourceKey: string,
) => Promise<{ approved: boolean } | null>;

export function sourceComplianceReaderFrom(
  db: SourceComplianceDb,
): SourceComplianceReader {
  return async (sourceKey: string) => {
    const row = await db.sourceComplianceMatrix.findUnique({
      where: { sourceKey },
      select: { approvedAt: true },
    });
    if (!row) return null;
    return { approved: row.approvedAt !== null };
  };
}

/**
 * prisma 支持的 source_policy 读取。source_policy 是**平台级、无 RLS** 的治理表
 * （app_user 有 SELECT）——直接读，不进 withWorkspace。reviewStatus=SUSPENDED → 拒；
 * allowedPurpose 交由 Broker 与工具声明的 allowedPurpose 求交集。
 */
export function sourcePolicyReaderFrom(db: SourcePolicyDb): SourcePolicyReader {
  return async (domain: string) => {
    const suffixes = sourcePolicyDomainSuffixes(domain);
    const policies = await db.sourcePolicy.findMany({
      where: {
        OR: [
          { domain },
          {
            reviewStatus: "SUSPENDED",
            domain: { in: suffixes.flatMap((host) => [host, `www.${host}`]), mode: "insensitive" },
          },
        ],
      },
      select: { domain: true, reviewStatus: true, allowedPurpose: true },
    });
    // A suspended parent covers all subdomains, even one with its own approval.
    // Positive permissions still come only from the exact host's policy.
    const p = policies.find((policy) => policy.reviewStatus === "SUSPENDED") ??
      policies.find((policy) => policy.domain === domain);
    if (!p) return null;
    const allowedPurpose = Array.isArray(p.allowedPurpose)
      ? (p.allowedPurpose as string[])
      : undefined;
    return {
      suspended: p.reviewStatus === "SUSPENDED",
      // S6 ⑧: reviewed directories stay discovery-only until the member-contact switch is on.
      allowedPurpose: allowedPurpose && directoryMemberContactPolicyWithheld(p.domain)
        ? allowedPurpose.filter((purpose) => purpose !== "enrichment")
        : allowedPurpose,
    };
  };
}

/**
 * 平台级 ToolBroker（注册全部内置工具 + source_policy 读取）。邮箱验证 SMTP 出网等
 * 原始出网统一经此闸门（allowedTools 白名单 + source_policy + 预算 + 限流 + 幂等 + Trace）。
 * 默认 traceRecorder 对非 OK（DENIED/ERROR）落一条 warn，供出网被拒的审计可见。
 */
export function buildToolBroker(deps?: {
  /** Enables database-backed caches, policy and artifact services. */
  prisma?: PrismaService;
  budgetStore?: BudgetStore;
  smtpProtocol?: import("./builtin-tools").SmtpRcptProbeToolDependencies;
  limiter?: RateLimitStore;
  sourcePolicyReader?: SourcePolicyReader;
  /** 缺省从 PrismaService 派生（source_compliance_matrix 平台表，app_user 只读）。 */
  sourceComplianceReader?: SourceComplianceReader;
  traceRecorder?: (t: ToolTrace) => void;
  /** Test/composition override; managed composition derives it from PrismaService + storage env. */
  artifactSubjectAdmission?: ArtifactSubjectAdmissionPort;
  discoveryV3ArtifactExecution?: DiscoveryV3ArtifactExecutionPort;
  /** Trusted RLS step/config ports; absence never falls back to ungoverned enrichment. */
  contactEnrichment?: ContactEnrichmentSafetyToolDeps;
}): ToolBroker {
  // PR-B：HTTP-first 页面缓存（ETag/304）。仅当组合根有 Prisma 且 env 未关断时注入；
  // 缺省不注入 = crawl4ai.fetch 保持无条件请求行为。
  const urlContentCache =
    deps?.prisma && urlContentCacheEnabled()
      ? createPrismaUrlContentCache(deps.prisma as unknown as UrlContentCacheDb)
      : undefined;
  const builtins = registerBuiltinTools(new ToolRegistry(), {
    urlContentCache,
  });
  const registry = new ToolRegistry();
  for (const tool of builtins.all())
    registry.register(
      tool.id === "smtp.rcpt_probe"
        ? createStepAwareSmtpRcptProbeTool(deps?.smtpProtocol)
        : tool,
    );
  registerSourceTools(registry);
  if (deps?.contactEnrichment)
    registerContactEnrichmentSafetyTools(registry, deps.contactEnrichment);
  const traceRecorder =
    deps?.traceRecorder ??
    ((t: ToolTrace) => {
      if (t.status !== "OK")
        console.warn(
          `[tool-broker] ${t.status} ${t.toolId} ${t.reason ?? ""}`.trim(),
        );
    });
  const budgetStore = deps?.budgetStore ?? createWorkspaceBudgetStore();
  const artifactSubjectAdmission =
    deps?.artifactSubjectAdmission ??
    (deps?.prisma
      ? createArtifactSubjectAdmissionFromEnv(deps.prisma)
      : undefined);
  const sourceComplianceReader =
    deps?.sourceComplianceReader ??
    (deps?.prisma
      ? sourceComplianceReaderFrom(deps.prisma as unknown as SourceComplianceDb)
      : undefined);
  return new ToolBroker({
    registry,
    budgetStore,
    limiter: deps?.limiter ?? rateLimitStoreFromEnvironment(),
    sourcePolicyReader: deps?.sourcePolicyReader,
    sourceComplianceReader,
    traceRecorder,
    artifactSubjectAdmission,
    discoveryV3ArtifactExecution: deps?.discoveryV3ArtifactExecution ??
      (deps?.prisma ? createDiscoveryV3ArtifactExecutionFromEnv(deps.prisma) : undefined),
  });
}
