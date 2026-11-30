// Shared by check-artifact-v2-cutover.mts and the artifact subject RLS spec.
// Keep this file free of TypeScript syntax and imports.

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}';
const PRIVACY = '(?:public-organization|confidential-tenant|personal-data)';
const DIGEST = String.raw`sha256/([0-9a-f]{2})/\1[0-9a-f]{62}`;
const V1_KEY = `^generic-operation-results/v1/(?:final/(?:${PRIVACY}|personal-data/ws/${UUID})/)?${DIGEST}$`;
const V2_KEY = `^(?:ws/${UUID}/generic-operation-results/v2/final/${PRIVACY}|platform/generic-operation-results/v2/final/public-organization)/${DIGEST}$`;

/**
 * Reads the database half of the v2 cutover inventory. Plain JavaScript so the
 * bare `node --test` database specs can import it without a TypeScript loader.
 * @param {import("@prisma/client").PrismaClient} db
 * @returns {Promise<Record<string, bigint>>}
 */
export async function readArtifactCutoverLedger(db) {
  return db.$transaction(async (tx) => {
    await tx.$executeRaw`SET TRANSACTION ISOLATION LEVEL REPEATABLE READ, READ ONLY`;
    // A principal subject to RLS must fail instead of reporting partial counts.
    await tx.$executeRaw`SET LOCAL row_security = off`;
    const [counts] = await tx.$queryRaw`
      WITH unknown_results AS (
        SELECT expected_artifact #>> '{manifest,objectKey}' AS object_key
        FROM public.tool_budget_operation WHERE status = 'RESULT_UNKNOWN'
      ), purge_targets AS (
        SELECT target->>'objectKey' AS object_key
        FROM public.workspace_purge_db_checkpoint checkpoint
        CROSS JOIN LATERAL jsonb_array_elements(checkpoint.personal_objects_to_erase) target
      ), ledger_keys AS (
        SELECT object_key FROM public.generic_operation_artifact
        UNION ALL SELECT object_key FROM public.generic_operation_artifact_object
        UNION ALL SELECT object_key FROM public.generic_operation_artifact_object_version
        UNION ALL SELECT object_key FROM public.discovery_v3_artifact_promotion
        UNION ALL SELECT object_key FROM public.personal_artifact_cleanup_command
        UNION ALL SELECT object_key FROM unknown_results
        UNION ALL SELECT object_key FROM purge_targets
      )
      SELECT
        (SELECT count(*) FROM public.generic_operation_artifact
         WHERE expires_at > now() AND object_key !~ ${V2_KEY}) AS "unexpiredNonV2Manifests",
        (SELECT count(*) FROM ledger_keys
         WHERE object_key IS NULL OR (object_key !~ ${V1_KEY} AND object_key !~ ${V2_KEY})) AS "unknownLayoutKeys",
        (SELECT count(*) FROM public.tool_budget_operation
         WHERE status IN ('RESERVED', 'RESULT_UNKNOWN')) AS "activeBudgetOperations",
        (SELECT count(*) FROM public.discovery_v3_operation
         WHERE status = 'IN_FLIGHT') AS "activeDiscoveryOperations",
        (SELECT count(*) FROM public.workspace_purge_receipt
         WHERE status IN ('PENDING', 'RUNNING')) AS "activeWorkspacePurges",
        (SELECT count(*) FROM unknown_results
         WHERE object_key IS NULL OR object_key !~ ${V2_KEY}) AS "nonV2ResultUnknown",
        (SELECT count(*) FROM public.discovery_v3_artifact_promotion intent
         WHERE intent.object_key !~ ${V2_KEY}
           AND (intent.object_version_id IS NULL OR NOT EXISTS (
             SELECT 1 FROM public.generic_operation_artifact artifact
             WHERE artifact.workspace_id = intent.workspace_id
               AND artifact.discovery_v3_operation_id = intent.operation_id
               AND artifact.object_key = intent.object_key
           ))) AS "nonV2UnfinishedPromotions",
        (SELECT count(*) FROM public.personal_artifact_cleanup_command
         WHERE status <> 'COMPLETED' AND object_key !~ ${V2_KEY}) AS "nonV2UnfinishedCleanupCommands",
        (SELECT count(*) FROM purge_targets
         WHERE object_key IS NULL OR object_key !~ ${V2_KEY}) AS "nonV2WorkspacePurgeTargets",
        (SELECT count(*) FROM (
           SELECT DISTINCT audit.deletion_request_id, artifact.object_key
           FROM public.generic_operation_artifact_subject_tombstone_audit audit
           JOIN public.generic_operation_artifact_subject subject
             ON subject.workspace_id = audit.workspace_id AND subject.subject_type = audit.subject_type
             AND subject.subject_id = audit.subject_id
           JOIN public.generic_operation_artifact artifact
             ON artifact.scope_key = subject.scope_key AND artifact.id = subject.artifact_id
           WHERE artifact.privacy_class = 'PERSONAL_DATA' AND artifact.object_key ~ ${V1_KEY}
             AND NOT EXISTS (
               SELECT 1 FROM public.personal_artifact_cleanup_command command
               WHERE command.workspace_id = audit.workspace_id
                 AND command.deletion_request_id = audit.deletion_request_id
                 AND command.object_key = artifact.object_key
             )
         ) unqueued) AS "legacyUnqueuedTombstones"
    `;
    if (!counts) throw new Error('ARTIFACT_INVENTORY_DB_COUNTS_MISSING');
    return counts;
  }, { timeout: 30_000 });
}
