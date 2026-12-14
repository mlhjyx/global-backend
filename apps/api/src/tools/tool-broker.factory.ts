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
import { canonicalDomain } from "../discovery/canonical-domain";
import { isLocalOrNonPublicHostName } from "../adapters/same-site-redirect";
import {
  isReservedSourcePolicyDomain,
  PUBLIC_WEB_COMPANY_SITE_POLICY_DOMAIN,
} from "../discovery/source-policy-scope";
import { sourcePolicyDomainSuffixes } from "../discovery/source-policy-domain";
import { publicSourceActive } from "../discovery/public-source-policy";
import { rateLimitStoreFromEnvironment } from "../execution-limits/rate-limit-runtime";

/** source_policy 表的最小客户端面（PrismaClient 或事务客户端皆可）。 */
type SourcePolicyDb = Pick<PrismaClient, "sourcePolicy" | "$executeRaw">;

/** Broker 用的 source_policy 读取器：按域名查（SUSPENDED + 用途）。未登记 → null（无策略）。 */
export type SourcePolicyReader = (
  domain: string,
  publicPage?: boolean,
) => Promise<{ suspended: boolean; accessMode: string; allowedPurpose?: string[] } | null>;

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

type SourcePolicyLookupRow = {
  id: string;
  domain: string;
  reviewStatus: string;
  accessMode: string;
  allowedPurpose: unknown;
};

function sitePolicyKey(domain: string): string {
  return domain
    .replace(/[A-Z]+/gu, (letters) => letters.toLowerCase())
    .replace(/^www\./u, "");
}

function compareSitePolicySpecificity(
  left: SourcePolicyLookupRow,
  right: SourcePolicyLookupRow,
): number {
  const leftKey = sitePolicyKey(left.domain);
  const rightKey = sitePolicyKey(right.domain);
  return (
    rightKey.length - leftKey.length ||
    Number(left.reviewStatus === "APPROVED") - Number(right.reviewStatus === "APPROVED") ||
    Number(left.accessMode === "crawl") - Number(right.accessMode === "crawl") ||
    right.domain.length - left.domain.length ||
    (left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
  );
}

/**
 * prisma 支持的 source_policy 读取。source_policy 是**平台级、无 RLS** 的治理表
 * （app_user 有 SELECT）——直接读，不进 withWorkspace。reviewStatus=SUSPENDED 交由 Broker 按开关判断；
 * allowedPurpose 交由 Broker 与工具声明的 allowedPurpose 求交集。
 */
export function sourcePolicyReaderFrom(db: SourcePolicyDb): SourcePolicyReader {
  return async (domain: string, publicPage = false) => {
    const suffixes = sourcePolicyDomainSuffixes(domain);
    const candidateDomains = suffixes.flatMap((host) => [host, `www.${host}`]);
    const policies = await db.sourcePolicy.findMany({
      where: {
        OR: publicPage
          ? [
              { domain },
              { domain: PUBLIC_WEB_COMPANY_SITE_POLICY_DOMAIN },
              ...(candidateDomains.length > 0
                ? [{ domain: { in: candidateDomains, mode: "insensitive" as const } }]
                : []),
            ]
          : [
              { domain },
              ...(candidateDomains.length > 0
                ? [
                    {
                      reviewStatus: "SUSPENDED",
                      domain: { in: candidateDomains, mode: "insensitive" as const },
                    },
                  ]
                : []),
            ],
      },
      select: { id: true, domain: true, reviewStatus: true, accessMode: true, allowedPurpose: true },
    });
    // The generic website policy never authorizes a credentialed tool or
    // replaces a site-specific policy. Keep Raw policy identities stable.
    let site: SourcePolicyLookupRow | undefined;
    if (publicPage) {
      const sitePolicies = policies.filter((row) => !isReservedSourcePolicyDomain(row.domain));
      const blockedSuspended = sitePolicies
        .filter(
          (row) =>
            row.reviewStatus === "SUSPENDED" &&
            !publicSourceActive(row.reviewStatus, row.accessMode),
        )
        .sort(compareSitePolicySpecificity)[0];
      site = blockedSuspended ?? [...sitePolicies].sort(compareSitePolicySpecificity)[0];
    } else {
      const suspendedPolicies = policies.filter((row) => row.reviewStatus === "SUSPENDED");
      const blockedSuspended = suspendedPolicies
        .filter((row) => !publicSourceActive(row.reviewStatus, row.accessMode))
        .sort(compareSitePolicySpecificity)[0];
      site =
        blockedSuspended ??
        suspendedPolicies.sort(compareSitePolicySpecificity)[0] ??
        policies.find((row) => row.domain === domain);
    }
    const p =
      site ??
      (publicPage
        ? policies.find((row) => row.domain === PUBLIC_WEB_COMPANY_SITE_POLICY_DOMAIN)
        : undefined);
    if (publicPage && !site && p?.reviewStatus !== "SUSPENDED") {
      const host = canonicalDomain(domain);
      if (host && !/^[0-9.]+$/u.test(host) && !isLocalOrNonPublicHostName(host)) {
        await db.$executeRaw`INSERT INTO public.public_website_registration (domain)
          VALUES (${host}) ON CONFLICT DO NOTHING`;
      }
    }
    if (!p) return null;
    return {
      accessMode: p.accessMode,
      suspended: p.reviewStatus === "SUSPENDED",
      allowedPurpose: Array.isArray(p.allowedPurpose)
        ? (p.allowedPurpose as string[])
        : undefined,
    };
  };
}

/**
 * 平台级 ToolBroker（注册全部内置工具 + source_policy 读取）。邮箱验证 SMTP 出网等
 * 原始出网统一经此闸门（allowedTools 白名单 + source_policy + 预算 + 限流 + 幂等 + Trace）。
 * 默认 traceRecorder 对非 OK（DENIED/ERROR）落一条 warn，供出网被拒的审计可见。
 */
export function buildToolBroker(deps?: {
  gateway?: import("../model-gateway/model-gateway").ModelGateway;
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
  const limiter = deps?.limiter ?? rateLimitStoreFromEnvironment();
  const builtins = registerBuiltinTools(new ToolRegistry(), {
    gateway: deps?.gateway, pdfLimiter: limiter,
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
    limiter,
    sourcePolicyReader: deps?.sourcePolicyReader ?? (deps?.prisma ? sourcePolicyReaderFrom(deps.prisma) : undefined),
    sourceComplianceReader,
    traceRecorder,
    artifactSubjectAdmission,
    discoveryV3ArtifactExecution: deps?.discoveryV3ArtifactExecution ??
      (deps?.prisma ? createDiscoveryV3ArtifactExecutionFromEnv(deps.prisma) : undefined),
  });
}
