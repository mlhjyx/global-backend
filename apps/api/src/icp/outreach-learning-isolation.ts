import type { Prisma } from '@prisma/client';

export async function readLearningIsolation(
  tx: Prisma.TransactionClient,
  workspaceId: string,
  icpId: string,
) {
  // app_user has column-level SELECT only. Prisma findMany also reads the primary key.
  const repairs = await tx.$queryRaw<Array<{ isolated_fields: string[]; query_family: string }>>`
    SELECT isolated_fields, query_family FROM public.outreach_learning_repair
    WHERE workspace_id = ${workspaceId}::uuid AND icp_id = ${icpId}::uuid`;
  const profileFields = new Set<string>();
  const queryFamilies = new Set<string>();
  for (const repair of repairs) {
    for (const field of repair.isolated_fields) {
      if (field === 'query_family') queryFamilies.add(repair.query_family);
      else profileFields.add(field);
    }
  }
  return { profileFields, queryFamilies };
}

export async function lockLearningProfile(tx: Prisma.TransactionClient, workspaceId: string, icpId: string) {
  await tx.$queryRaw`
    SELECT id FROM public.icp_definition
    WHERE workspace_id = ${workspaceId}::uuid AND id = ${icpId}::uuid FOR UPDATE`;
  return readLearningIsolation(tx, workspaceId, icpId);
}

export function preserveIsolatedFields(
  existing: Prisma.JsonValue,
  next: Record<string, unknown>,
  fields: ReadonlySet<string>,
): Record<string, unknown> {
  for (const field of fields) {
    // A retained independent example, a JSON null and an absent key are distinct.
    if (existing && typeof existing === 'object' && !Array.isArray(existing) && Object.hasOwn(existing, field)) {
      next[field] = existing[field];
    } else {
      delete next[field];
    }
  }
  return next;
}
