import { Prisma } from '@prisma/client';

export async function heldContactIds(tx: Prisma.TransactionClient, workspaceId: string, ids: string[]) {
  if (!ids.length) return new Set<string>();
  const rows = await tx.deletionBindingReview.findMany({
    where: {workspaceId, candidateType:'contact', candidateId:{in:ids},status:{in:['PENDING','ERASE_APPROVED']}},
    select:{candidateId:true},
  });
  return new Set(rows.map(row => row.candidateId));
}

export async function heldMailboxValues(tx: Prisma.TransactionClient, workspaceId: string, ciphertexts: string[]) {
  if (!ciphertexts.length) return new Set<string>();
  const rows = await tx.$queryRaw<{value:string}[]>`SELECT DISTINCT cp.value FROM contact_point cp
    JOIN deletion_binding_review q ON q.workspace_id=cp.workspace_id AND q.candidate_id=cp.contact_id
    WHERE cp.workspace_id=${workspaceId}::uuid AND cp.type='email' AND cp.value IN (${Prisma.join(ciphertexts)})
    AND q.candidate_type='contact' AND q.status IN ('PENDING','ERASE_APPROVED')`;
  return new Set(rows.map(row => row.value));
}
