import type { Prisma } from '@prisma/client';

/**
 * P5 引导 Claim 草稿（设计 docs/superpowers/plans/2026-11-08-p5-user-loop.md §4）。
 *
 * 新用户/新空间的注册引导档案只有 CompanyProfile + Offering；ICP 生成要求至少一条
 * APPROVED Claim（icp.service.ts NO_APPROVED_CLAIMS），于是无官网/理解失败的空间被卡死。
 * 这里把档案里的卖家自填事实确定性映射为 NEEDS_REVIEW 草稿，走既有审批模型：
 * 人工批准后才进入下游（ICP/寻源），不是自动事实。
 *
 * 约束：
 * - 不调用模型、不出网、零预算；可在建档事务内同批执行；
 * - 草稿不带 originKey/factKey —— 带任一键的 Claim 审批会要求 Site bridge
 *   （claim.service.ts CLAIM_BRIDGE_REQUIRED），草稿必须保持空；
 * - 幂等：未撤销的既有 Claim 按 statement 去重；同一档案来源、同类别的已撤销事实不复活。
 */

export interface ClaimDraftSpec {
  readonly type: string;
  readonly statement: string;
}

export interface ProfileClaimDraftInput {
  readonly industry?: string | null;
  readonly targetMarkets?: readonly string[] | null;
  readonly offeringNames?: readonly string[] | null;
  readonly summary?: string | null;
}

export function normalizeClaimDraftStatement(statement: string): string {
  return statement.trim().replace(/\s+/g, ' ').toLowerCase();
}

/** 同源撤销重放只折叠排版。型号、单位、大小写及数值符号保留；数字后的点可能是小数点。 */
export function revokedClaimSourceTextKey(text: string): string {
  return text.normalize('NFC').trim().replace(/\s+/gu, ' ').replace(/(?<!\p{N})\.$|。$/u, '').trimEnd();
}

/** 档案字段 → 草稿规格（纯函数，顺序稳定：产品 → 行业 → 目标市场）。 */
export function buildProfileClaimDraftSpecs(input: ProfileClaimDraftInput): ClaimDraftSpec[] {
  const specs: ClaimDraftSpec[] = [];
  const seen = new Set<string>();
  const push = (type: string, statement: string): void => {
    const key = normalizeClaimDraftStatement(statement);
    if (!key || seen.has(key)) return;
    seen.add(key);
    specs.push({ type, statement });
  };

  for (const raw of input.offeringNames ?? []) {
    const name = raw.trim();
    if (!name) continue;
    push('capability', `主营产品/服务：${name}`);
  }
  const industry = input.industry?.trim();
  if (industry) push('company_fact', `所属行业：${industry}`);
  const markets = (input.targetMarkets ?? []).map((market) => market.trim()).filter(Boolean);
  if (markets.length > 0) push('market', `目标出口市场：${markets.join('、')}`);
  const summary = input.summary?.trim();
  if (summary) {
    const snippet = summary.length > 240 ? `${summary.slice(0, 240)}…` : summary;
    push('company_fact', `主营业务描述：${snippet}`);
  }

  return specs;
}

export interface SynthesizeDraftsResult {
  created: number;
  skipped: number;
  createdClaimIds: string[];
}

/**
 * 在调用方事务内补齐草稿。调用方负责对 company 行加锁（端点路径 FOR UPDATE；
 * 建档路径本身是单事务新行），这里只做去重与写入。
 */
export async function synthesizeProfileClaimDrafts(
  tx: Prisma.TransactionClient,
  args: {
    workspaceId: string;
    companyId: string;
    specs: readonly ClaimDraftSpec[];
  },
): Promise<SynthesizeDraftsResult> {
  if (args.specs.length === 0) {
    return { created: 0, skipped: 0, createdClaimIds: [] };
  }

  const { workspaceId, companyId } = args;
  const ingestKey = `claim-drafts:${companyId}`;
  const existing = await tx.claim.findMany({
    where: {
      workspaceId,
      companyId,
      OR: [
        { status: { in: ['NEEDS_REVIEW', 'APPROVED'] } },
        { status: 'REVOKED', source: { workspaceId, companyId, type: 'onboarding', ingestKey } },
      ],
    },
    select: { type: true, statement: true, status: true },
  });
  const seen = new Set<string>();
  const revoked = new Set<string>();
  for (const row of existing) {
    if (row.status === 'REVOKED') revoked.add(row.type + ':' + revokedClaimSourceTextKey(row.statement));
    else seen.add(normalizeClaimDraftStatement(row.statement));
  }
  const pending: ClaimDraftSpec[] = [];
  for (const spec of args.specs) {
    const key = normalizeClaimDraftStatement(spec.statement);
    if (seen.has(key) || revoked.has(spec.type + ':' + revokedClaimSourceTextKey(spec.statement))) continue;
    seen.add(key);
    pending.push(spec);
  }
  const skipped = args.specs.length - pending.length;
  if (pending.length === 0) {
    return { created: 0, skipped, createdClaimIds: [] };
  }

  let source = await tx.knowledgeSource.findFirst({
    where: { workspaceId, companyId, ingestKey },
    select: { id: true },
  });
  if (!source) {
    source = await tx.knowledgeSource.create({
      data: {
        workspaceId: args.workspaceId,
        companyId: args.companyId,
        type: 'onboarding',
        uri: `onboarding:${args.companyId}`,
        status: 'PARSED',
        ingestKey,
      },
      select: { id: true },
    });
  }

  const createdClaimIds: string[] = [];
  for (const spec of pending) {
    const claim = await tx.claim.create({
      data: {
        workspaceId: args.workspaceId,
        companyId: args.companyId,
        sourceId: source.id,
        type: spec.type,
        statement: spec.statement,
        status: 'NEEDS_REVIEW',
        confidence: 1,
      },
      select: { id: true },
    });
    await tx.evidence.create({
      data: {
        workspaceId: args.workspaceId,
        claimId: claim.id,
        snippet: '注册引导填写',
        confidence: 1,
        fetchedAt: new Date(),
      },
    });
    createdClaimIds.push(claim.id);
  }

  return { created: createdClaimIds.length, skipped, createdClaimIds };
}
