import type { CompanyProfile, Prisma } from '@prisma/client';

export type UnderstandingState = 'not_started' | 'queued' | 'running' | 'ready' | 'failed';

export async function lockCompanyProfile(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  companyId: string,
): Promise<void> {
  await tx.$queryRaw`
    SELECT id FROM public.company_profile
    WHERE id = ${companyId}::uuid AND workspace_id = ${workspaceId}::uuid FOR UPDATE
  `;
}

export async function readUnderstandingState(
  tx: Prisma.TransactionClient,
  company: Pick<CompanyProfile, 'id' | 'workspaceId' | 'status' | 'website' | 'understandingFailedAt'>,
): Promise<UnderstandingState> {
  if (company.status === 'ENRICHING') return 'running';
  if (company.status === 'REVIEW' || company.status === 'ACTIVE') return 'ready';
  if (company.understandingFailedAt) return 'failed';
  if (company.status !== 'DRAFT' || !company.website) return 'not_started';

  // 已发布的命令也代表已受理，首个工作流活动可能尚未写入 ENRICHING。
  const [{ accepted }] = await tx.$queryRaw<[{ accepted: boolean }]>`
    SELECT EXISTS (
      SELECT 1 FROM public.outbox_event
      WHERE workspace_id = ${company.workspaceId}::uuid
        AND aggregate_type = 'CompanyProfile'
        AND aggregate_id = ${company.id}
        AND event_type = 'CompanyProfileCreated'
    ) AS accepted
  `;
  return accepted ? 'queued' : 'not_started';
}
