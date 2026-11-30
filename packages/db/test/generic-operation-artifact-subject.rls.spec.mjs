import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { cpSync, mkdtempSync, mkdirSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { spawnSync } from "node:child_process";
import { after, before, describe, it } from "node:test";
import { PrismaClient } from "@prisma/client";

const repositoryRoot = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../..",
);
const OWNER_URL = process.env.DATABASE_URL;
const APP_URL = process.env.APP_DATABASE_URL;
const WS_A = "00000000-0000-4000-8000-0000000000a1";
const WS_B = "00000000-0000-4000-8000-0000000000b2";
const SUBJECT_ID = "00000000-0000-4000-8000-0000000000c3";
const SUBJECT_B = "00000000-0000-4000-8000-0000000000b3";
const COMPANY_A = "00000000-0000-4000-8000-0000000000a4";
const COMPANY_B = "00000000-0000-4000-8000-0000000000b4";
const CREATED_AT = new Date("2036-08-24T01:02:03.004Z");
const EXPIRES_AT = new Date("2036-08-25T01:02:03.004Z");

function requireDatabaseUrl(name, value) {
  assert.ok(value, `${name} is required`);
  const parsed = new URL(value);
  assert.ok(["postgres:", "postgresql:"].includes(parsed.protocol));
  return value;
}

function client(url) {
  return new PrismaClient({ datasources: { db: { url } } });
}

// Mirrors contentAddressedObjectKey (apps/api/src/durable-results/artifact/
// artifact-key.ts): v2 final keys bind both the workspace and privacy class.
const PRIVACY_PATH = Object.freeze({
  PUBLIC_ORGANIZATION: "public-organization",
  CONFIDENTIAL_TENANT: "confidential-tenant",
  PERSONAL_DATA: "personal-data",
});

function objectKey(sha256, privacyClass, workspaceId = null) {
  const privacyPath = PRIVACY_PATH[privacyClass];
  assert.ok(privacyPath, `unknown privacy class ${privacyClass}`);
  assert.ok(workspaceId, "artifact key requires workspaceId");
  return `ws/${workspaceId}/generic-operation-results/v2/final/${privacyPath}/sha256/${sha256.slice(0, 2)}/${sha256}`;
}

function digest() {
  return randomUUID().replaceAll("-", "").repeat(2);
}

async function withWorkspace(database, workspaceId, callback) {
  return database.$transaction(async (transaction) => {
    await transaction.$executeRawUnsafe(
      "SELECT set_config('app.current_workspace_id', $1, true)",
      workspaceId,
    );
    return callback(transaction);
  });
}

async function rejectsSql(callback, marker) {
  await assert.rejects(callback, (error) => {
    assert.match(String(error?.message), new RegExp(marker));
    return true;
  });
}

async function seedWorkspaceBinding(owner, workspaceId) {
  const authorityId = randomUUID();
  const accountId = randomUUID();
  const operationId = randomUUID();
  await owner.$executeRawUnsafe(
    `INSERT INTO execution_budget_authority (
      id, scope_key, authority_kind, workspace_id, issuer, audience, jti,
      token_sha256, schema_version, purpose, subject_type, subject_id,
      request_sha256, currency, unit, cap_microusd, runs_consumed,
      issued_at, not_before, expires_at, consumed_at
    ) VALUES (
      $1::uuid, $2, 'WORKSPACE_GRANT', $2::uuid, $3,
      'global-backend:execution-budget', $4::uuid, $5,
      'execution-budget-grant/v1', 'contact.verify', 'contact_point', $6, $7,
      'USD', 'microusd', 5000000, 1,
      statement_timestamp() - interval '10 seconds',
      statement_timestamp() - interval '5 seconds',
      statement_timestamp() + interval '230 seconds', statement_timestamp()
    )`,
    authorityId,
    workspaceId,
    `https://subject-${randomUUID()}.example.test`,
    randomUUID(),
    digest(),
    `contact-point-${randomUUID()}`,
    digest(),
  );
  await owner.$executeRawUnsafe(
    `INSERT INTO tool_budget_account (
      id, scope_key, account_key, generation, cap_cents, reserved_cents,
      charged_cents, reserved_microusd, charged_microusd,
      exhausted, ref_count, authority_id,
      authorized_cap_microusd, created_at, updated_at
    ) VALUES (
      $1::uuid, $2, $3, 1, 0, 0, 0, 10, 0, false, 1, $4::uuid,
      5000000, statement_timestamp(), statement_timestamp()
    )`,
    accountId,
    workspaceId,
    `subject-account-${randomUUID()}`,
    authorityId,
  );
  await owner.$executeRawUnsafe(
    `INSERT INTO tool_budget_operation (
      id, scope_key, account_id, generation, operation_key,
      amount_unit, reserved_cents, reserved_microusd, status, created_at
    ) VALUES (
      $1::uuid, $2, $3::uuid, 1, $4, 'microusd', 0, 10,
      'RESERVED', now()
    )`,
    operationId,
    workspaceId,
    accountId,
    `subject-operation-${randomUUID()}`,
  );
  // The generation-reset trigger correctly zeroes microusd counters on account
  // INSERT. This fixture hand-seeds the corresponding RESERVED operation, so
  // mirror the post-reserve account state only after that trigger has run.
  await owner.$executeRawUnsafe(
    `UPDATE tool_budget_account
     SET reserved_microusd = 10, updated_at = statement_timestamp()
     WHERE id = $1::uuid AND scope_key = $2`,
    accountId,
    workspaceId,
  );
  return { workspaceId, authorityId, operationId };
}

async function seedContactSubject(owner, input) {
  await owner.$executeRawUnsafe(
    `INSERT INTO canonical_contact (
      id, workspace_id, company_id, full_name, dedupe_key, created_at
    ) VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, now())`,
    input.subjectId,
    input.workspaceId,
    input.companyId,
    `Subject ${input.subjectId}`,
    `subject-${input.subjectId}`,
  );
}

function artifactInput(binding, privacyClass, subjectRef = null) {
  const sha256 = digest();
  return {
    ...binding,
    artifactId: randomUUID(),
    resultSchema: "http-get/v1",
    objectKey: objectKey(sha256, privacyClass, binding.workspaceId),
    sha256,
    sizeBytes: 1024n,
    mediaType: "text/html",
    privacyClass,
    sourceDigest: null,
    createdAt: CREATED_AT,
    expiresAt: EXPIRES_AT,
    objectVersionId: `version-${randomUUID()}`,
    subjectRef,
  };
}

async function appendWorkspaceV3(
  transaction,
  input,
  subjectType = input.subjectRef?.subjectType ?? null,
  subjectId = input.subjectRef?.subjectId ?? null,
) {
  return transaction.$queryRawUnsafe(
    `SELECT * FROM append_workspace_generic_operation_artifact_v3(
      $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7,
      $8::bigint, $9, $10, $11, $12::timestamptz, $13::timestamptz,
      $14::smallint, $15::boolean, $16, $17, $18, $19::boolean,
      $20, $21::uuid
    )`,
    input.workspaceId,
    input.artifactId,
    input.authorityId,
    input.operationId,
    input.resultSchema,
    input.objectKey,
    input.sha256,
    input.sizeBytes,
    input.mediaType,
    input.privacyClass,
    input.sourceDigest,
    input.createdAt,
    input.expiresAt,
    200,
    true,
    "https://example.com/final",
    null,
    null,
    null,
    subjectType,
    subjectId,
  );
}

async function appendWorkspaceV2(transaction, input) {
  return transaction.$queryRawUnsafe(
    `SELECT * FROM append_workspace_generic_operation_artifact_v2(
      $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7,
      $8::bigint, $9, $10, $11, $12::timestamptz, $13::timestamptz,
      $14::smallint, $15::boolean, $16, $17, $18, $19::boolean
    )`,
    input.workspaceId,
    input.artifactId,
    input.authorityId,
    input.operationId,
    input.resultSchema,
    input.objectKey,
    input.sha256,
    input.sizeBytes,
    input.mediaType,
    input.privacyClass,
    input.sourceDigest,
    input.createdAt,
    input.expiresAt,
    200,
    true,
    "https://example.com/final",
    null,
    null,
    null,
  );
}

// The settlement the runtime uses (apps/api/src/tools/budget-store.ts): v4 is
// v2's settlement plus the object version identity, which a PERSONAL_DATA
// artifact must have before its transaction commits
// (generic_operation_artifact_personal_version_guard).
async function settleWorkspaceCurrent(transaction, input) {
  const manifest = {
    schemaVersion: "generic-operation-artifact/v1",
    artifactId: input.artifactId,
    scopeKind: "workspace",
    workspaceId: input.workspaceId,
    authorityId: input.authorityId,
    operationId: input.operationId,
    resultSchema: input.resultSchema,
    objectKey: input.objectKey,
    sha256: input.sha256,
    sizeBytes: input.sizeBytes.toString(),
    mediaType: input.mediaType,
    privacyClass: input.privacyClass,
    sourceDigest: input.sourceDigest,
    createdAt: input.createdAt.toISOString(),
    expiresAt: input.expiresAt.toISOString(),
  };
  return transaction.$queryRawUnsafe(
    `SELECT * FROM settle_tool_budget_artifact_manifest_with_receipt_v4(
      $1, $2::uuid, $3::bigint, $4::jsonb, $5::smallint, $6::boolean,
      $7, $8, $9, $10::boolean, $11::jsonb, $12, $13, $14::uuid, $15
    )`,
    input.workspaceId,
    input.operationId,
    10n,
    JSON.stringify(manifest),
    200,
    true,
    "https://example.com/final",
    null,
    null,
    null,
    JSON.stringify({
      currency: "USD",
      unit: "microusd",
      callCount: 1,
      upperBoundMicrousd: "10",
    }),
    "estimated_upper_bound",
    input.subjectRef?.subjectType ?? null,
    input.subjectRef?.subjectId ?? null,
    input.objectVersionId,
  );
}

// A bare append of PERSONAL_DATA bytes is refused at commit by two deferred
// triggers, the subject guard and the version guard, and PostgreSQL fires them
// in name order. To make a refusal prove the subject guard alone, first settle
// a carrier artifact with the same bytes through the runtime settlement, which
// pins the object version; only the subject guard can then refuse the append.
async function pinPersonalObjectVersion(owner, app, input, companyId) {
  const carrierSubjectId = randomUUID();
  await seedContactSubject(owner, {
    subjectId: carrierSubjectId,
    workspaceId: input.workspaceId,
    companyId,
  });
  const carrier = {
    ...artifactInput(
      await seedWorkspaceBinding(owner, input.workspaceId),
      "PERSONAL_DATA",
      { subjectType: "contact", subjectId: carrierSubjectId },
    ),
    sha256: input.sha256,
    objectKey: input.objectKey,
  };
  await withWorkspace(app, input.workspaceId, (tx) =>
    settleWorkspaceCurrent(tx, carrier),
  );
}

function manifestFor(input) {
  return {
    schemaVersion: "generic-operation-artifact/v1",
    artifactId: input.artifactId,
    scopeKind: "workspace",
    workspaceId: input.workspaceId,
    authorityId: input.authorityId,
    operationId: input.operationId,
    resultSchema: input.resultSchema,
    objectKey: input.objectKey,
    sha256: input.sha256,
    sizeBytes: input.sizeBytes.toString(),
    mediaType: input.mediaType,
    privacyClass: input.privacyClass,
    sourceDigest: input.sourceDigest,
    createdAt: input.createdAt.toISOString(),
    expiresAt: input.expiresAt.toISOString(),
  };
}

async function markUnknownCurrent(transaction, input) {
  return transaction.$queryRawUnsafe(
    `SELECT * FROM mark_tool_budget_result_unknown_v5(
      $1, $2::uuid, $3::jsonb, $4::smallint, $5::boolean,
      $6, $7, $8, $9::boolean, $10, $11::uuid
    )`,
    input.workspaceId,
    input.operationId,
    JSON.stringify(manifestFor(input)),
    200,
    true,
    "https://example.com/final",
    null,
    null,
    null,
    input.subjectRef?.subjectType ?? null,
    input.subjectRef?.subjectId ?? null,
  );
}

async function loadUnknownCurrent(transaction, input, subjectRef) {
  return transaction.$queryRawUnsafe(
    `SELECT * FROM load_tool_budget_result_unknown_artifact_v5(
      $1, $2::uuid, $3::uuid, $4, $5::uuid
    )`,
    input.workspaceId,
    input.operationId,
    input.authorityId,
    subjectRef?.subjectType ?? null,
    subjectRef?.subjectId ?? null,
  );
}

async function findBySubject(transaction, workspaceId, subjectType, subjectId) {
  return transaction.$queryRawUnsafe(
    `SELECT * FROM find_workspace_generic_operation_artifacts_by_subject_v1(
      $1::uuid, $2, $3::uuid
    )`,
    workspaceId,
    subjectType,
    subjectId,
  );
}

async function resolveSubjectCandidate(
  transaction,
  workspaceId,
  subjectType,
  subjectId,
) {
  return transaction.$queryRawUnsafe(
    `SELECT candidate.workspace_id, candidate.subject_type,
      candidate.subject_id
     FROM (
       SELECT company.workspace_id, 'company'::text AS subject_type,
         company.id AS subject_id
       FROM public.canonical_company company
       WHERE company.workspace_id = $1::uuid
         AND $2 = 'company'
         AND company.id = $3::uuid
       UNION ALL
       SELECT contact.workspace_id, 'contact'::text AS subject_type,
         contact.id AS subject_id
       FROM public.canonical_contact contact
       WHERE contact.workspace_id = $1::uuid
         AND $2 = 'contact'
         AND contact.id = $3::uuid
     ) candidate
     WHERE session_user = 'app_user'
       AND current_setting('role', true) IS NOT DISTINCT FROM 'none'
       AND candidate.workspace_id IS NOT DISTINCT FROM current_workspace_id()
     LIMIT 1`,
    workspaceId,
    subjectType,
    subjectId,
  );
}

async function findExact(transaction, input) {
  return transaction.$queryRawUnsafe(
    `SELECT * FROM find_exact_workspace_generic_operation_artifact_v2(
      $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6,
      $7::bigint, $8, $9::timestamptz
    )`,
    input.workspaceId,
    input.artifactId,
    input.authorityId,
    input.operationId,
    input.resultSchema,
    input.sha256,
    input.sizeBytes,
    input.mediaType,
    input.expiresAt,
  );
}

async function seedArtifactWorkspaces(owner) {
  await owner.$executeRawUnsafe(
    `INSERT INTO workspace (id, name, created_at, updated_at) VALUES
     ($1::uuid, 'Subject WS A', now(), now()),
     ($2::uuid, 'Subject WS B', now(), now())`,
    WS_A,
    WS_B,
  );
  await owner.$executeRawUnsafe(
    `INSERT INTO canonical_company (
      id, workspace_id, name, dedupe_key, created_at, updated_at
    ) VALUES
      ($1::uuid, $2::uuid, 'Subject Company A', 'subject-company-a', now(), now()),
      ($3::uuid, $4::uuid, 'Subject Company B', 'subject-company-b', now(), now())`,
    COMPANY_A,
    WS_A,
    COMPANY_B,
    WS_B,
  );
}

describe("generic operation PERSONAL_DATA subject index and DSR tombstone RLS", () => {
  let owner;
  let app;
  let personalA;
  let personalB;
  let nonPersonalA;
  let deletionRequestId;

  before(async () => {
    owner = client(requireDatabaseUrl("DATABASE_URL", OWNER_URL));
    app = client(requireDatabaseUrl("APP_DATABASE_URL", APP_URL));
    const deployment = spawnSync(
      "pnpm",
      ["--filter", "@global/db", "exec", "prisma", "migrate", "deploy"],
      {
        cwd: repositoryRoot,
        encoding: "utf8",
        env: { ...process.env, DATABASE_URL: OWNER_URL },
      },
    );
    assert.equal(
      deployment.status,
      0,
      `fresh migrations must deploy\n${deployment.stdout}\n${deployment.stderr}`,
    );
    await seedArtifactWorkspaces(owner);
    await seedContactSubject(owner, {
      subjectId: SUBJECT_ID,
      workspaceId: WS_A,
      companyId: COMPANY_A,
    });
    await seedContactSubject(owner, {
      subjectId: SUBJECT_B,
      workspaceId: WS_B,
      companyId: COMPANY_B,
    });

    const bindingA = await seedWorkspaceBinding(owner, WS_A);
    const bindingB = await seedWorkspaceBinding(owner, WS_B);
    const nonPersonalBinding = await seedWorkspaceBinding(owner, WS_A);
    personalA = artifactInput(bindingA, "PERSONAL_DATA", {
      subjectType: "contact",
      subjectId: SUBJECT_ID,
    });
    personalB = artifactInput(bindingB, "PERSONAL_DATA", {
      subjectType: "contact",
      subjectId: SUBJECT_B,
    });
    nonPersonalA = artifactInput(nonPersonalBinding, "CONFIDENTIAL_TENANT");

    await withWorkspace(app, WS_A, (tx) =>
      settleWorkspaceCurrent(tx, personalA),
    );
    await withWorkspace(app, WS_B, (tx) =>
      settleWorkspaceCurrent(tx, personalB),
    );
    await withWorkspace(app, WS_A, (tx) => appendWorkspaceV3(tx, nonPersonalA));
    deletionRequestId = randomUUID();
    await owner.$executeRawUnsafe(
      `INSERT INTO deletion_request (
        id, workspace_id, subject_type, subject_id, status, requested_by,
        reason, created_at, updated_at
      ) VALUES ($1::uuid, $2::uuid, 'contact', $3::uuid, 'RECEIVED',
        'subject-test', 'erasure', now(), now())`,
      deletionRequestId,
      WS_A,
      SUBJECT_ID,
    );
  });

  after(async () => {
    await Promise.allSettled([app?.$disconnect(), owner?.$disconnect()]);
  });

  it("enforces the v2 write keys without validating historical rows", async () => {
    const constraints = await owner.$queryRawUnsafe(
      `SELECT convalidated FROM pg_constraint
       WHERE conname IN ('generic_operation_artifact_digest_key_v2_check',
         'generic_operation_artifact_object_digest_key_v2_check',
         'generic_operation_artifact_object_version_key_v2_check',
         'discovery_v3_artifact_promotion_key_v2_check',
         'personal_artifact_cleanup_command_key_v2_check')`,
    );
    assert.deepEqual(constraints, Array.from({ length: 5 }, () => ({ convalidated: false })));
    const sha256 = digest();
    const checked = (key, privacy) => owner.$executeRawUnsafe(
      `INSERT INTO generic_operation_artifact_object (object_key, sha256, privacy_class, size_bytes, media_type)
       VALUES ($1, $2, $3, 1, 'text/plain')`,
      key, sha256, privacy,
    );
    const tail = `sha256/${sha256.slice(0, 2)}/${sha256}`;
    for (const privacy of ["CONFIDENTIAL_TENANT", "PERSONAL_DATA"]) {
      await rejectsSql(
        () => checked(`platform/generic-operation-results/v2/final/${PRIVACY_PATH[privacy]}/${tail}`, privacy),
        "generic_operation_artifact_object_digest_key_v2_check",
      );
    }
    for (const legacyKey of [
      `generic-operation-results/v1/final/personal-data/${tail}`,
      `generic-operation-results/v1/final/personal-data/ws/${WS_A}/${tail}`,
    ]) {
      await rejectsSql(
        () => checked(legacyKey, "PERSONAL_DATA"),
        "generic_operation_artifact_object_digest_key_v2_check",
      );
    }
    const binding = await seedWorkspaceBinding(owner, WS_A);
    const wrongScope = artifactInput(binding, "CONFIDENTIAL_TENANT");
    wrongScope.objectKey = objectKey(wrongScope.sha256, wrongScope.privacyClass, WS_B);
    await rejectsSql(
      () => withWorkspace(app, WS_A, (tx) => appendWorkspaceV2(tx, wrongScope)),
      "GENERIC_OPERATION_ARTIFACT_INVALID",
    );
  });

  it("creates two FORCE RLS append-only relations with no body or identity fields", async () => {
    const relations = await owner.$queryRawUnsafe(`
      SELECT relname, relrowsecurity, relforcerowsecurity
      FROM pg_class
      WHERE relname IN (
        'generic_operation_artifact_subject',
        'generic_operation_artifact_subject_tombstone',
        'generic_operation_artifact_subject_tombstone_audit'
      ) ORDER BY relname
    `);
    assert.deepEqual(relations, [
      {
        relname: "generic_operation_artifact_subject",
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
      {
        relname: "generic_operation_artifact_subject_tombstone",
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
      {
        relname: "generic_operation_artifact_subject_tombstone_audit",
        relrowsecurity: true,
        relforcerowsecurity: true,
      },
    ]);
    const forbiddenColumns = await owner.$queryRawUnsafe(`
      SELECT table_name, column_name FROM information_schema.columns
      WHERE table_name IN (
        'generic_operation_artifact_subject',
        'generic_operation_artifact_subject_tombstone',
        'generic_operation_artifact_subject_tombstone_audit'
      ) AND column_name IN (
        'body', 'email', 'name', 'prompt', 'credential', 'credentials'
      )
    `);
    assert.deepEqual(forbiddenColumns, []);
  });

  it("indexes only PERSONAL_DATA by exact workspace and subject", async () => {
    const exactA = await withWorkspace(app, WS_A, (tx) =>
      findBySubject(tx, WS_A, "contact", SUBJECT_ID),
    );
    assert.deepEqual(
      exactA.map((row) => row.artifact_id),
      [personalA.artifactId],
    );
    const wrongType = await withWorkspace(app, WS_A, (tx) =>
      findBySubject(tx, WS_A, "company", SUBJECT_ID),
    );
    assert.deepEqual(wrongType, []);
    const crossWorkspace = await withWorkspace(app, WS_B, (tx) =>
      findBySubject(tx, WS_A, "contact", SUBJECT_ID),
    );
    assert.deepEqual(crossWorkspace, []);
    const [{ count }] = await owner.$queryRawUnsafe(
      `SELECT count(*)::int AS count FROM generic_operation_artifact_subject
       WHERE artifact_id=$1::uuid`,
      nonPersonalA.artifactId,
    );
    assert.equal(count, 0);
  });

  it("tombstones the exact DSR subject, denies raw lookup and preserves other scope/data", async () => {
    const [tombstone] = await withWorkspace(app, WS_A, (tx) =>
      tx.$queryRawUnsafe(
        `SELECT * FROM tombstone_workspace_generic_operation_artifact_subject_v1(
          $1::uuid, $2, $3::uuid, $4::uuid
        )`,
        WS_A,
        "contact",
        SUBJECT_ID,
        deletionRequestId,
      ),
    );
    assert.equal(tombstone.artifact_count, 1);
    assert.equal(tombstone.replay, false);
    assert.deepEqual(
      await withWorkspace(app, WS_A, (tx) => findExact(tx, personalA)),
      [],
    );
    await rejectsSql(
      () =>
        withWorkspace(app, WS_A, (tx) =>
          tx.$queryRawUnsafe(
            `SELECT * FROM find_exact_workspace_generic_operation_artifact_v1(
          $1::uuid, $2::uuid, $3::uuid, $4::uuid, $5, $6,
          $7::bigint, $8, $9::timestamptz
        )`,
            personalA.workspaceId,
            personalA.artifactId,
            personalA.authorityId,
            personalA.operationId,
            personalA.resultSchema,
            personalA.sha256,
            personalA.sizeBytes,
            personalA.mediaType,
            personalA.expiresAt,
          ),
        ),
      "permission denied",
    );
    assert.equal(
      (await withWorkspace(app, WS_B, (tx) => findExact(tx, personalB))).length,
      1,
    );
    assert.equal(
      (await withWorkspace(app, WS_A, (tx) => findExact(tx, nonPersonalA)))
        .length,
      1,
    );
  });

  it("prevents PERSONAL_DATA rematerialization for the tombstoned subject", async () => {
    const binding = await seedWorkspaceBinding(owner, WS_A);
    const replacement = artifactInput(binding, "PERSONAL_DATA", {
      subjectType: "contact",
      subjectId: SUBJECT_ID,
    });
    await rejectsSql(
      () =>
        withWorkspace(app, WS_A, (tx) =>
          settleWorkspaceCurrent(tx, replacement),
        ),
      "GENERIC_OPERATION_ARTIFACT_SUBJECT_TOMBSTONED",
    );
    const [{ count }] = await owner
      .$queryRawUnsafe(
        `SELECT count(*)::int AS count FROM generic_operation_artifact
       WHERE artifact_id=$1::uuid`,
        replacement.artifactId,
      )
      .catch(async () =>
        owner.$queryRawUnsafe(
          `SELECT count(*)::int AS count FROM generic_operation_artifact
       WHERE id=$1::uuid`,
          replacement.artifactId,
        ),
      );
    assert.equal(count, 0);
  });

  it("settles a v2 RESULT_UNKNOWN snapshot using its original workspace, key, and version", async () => {
    const binding = await seedWorkspaceBinding(owner, WS_A);
    const input = artifactInput(binding, "CONFIDENTIAL_TENANT");
    const [unknown] = await withWorkspace(app, WS_A, (tx) => markUnknownCurrent(tx, input));
    assert.equal(unknown.status, "RESULT_UNKNOWN");
    assert.equal((await withWorkspace(app, WS_A, (tx) => loadUnknownCurrent(tx, input, null))).length, 1);
    await rejectsSql(
      () => withWorkspace(app, WS_A, (tx) => settleWorkspaceCurrent(tx, {
        ...input,
        objectKey: `generic-operation-results/v1/final/confidential-tenant/sha256/${input.sha256.slice(0, 2)}/${input.sha256}`,
      })),
      "GENERIC_OPERATION_ARTIFACT_INVALID",
    );
    const [settled] = await withWorkspace(app, WS_A, (tx) => settleWorkspaceCurrent(tx, input));
    assert.equal(settled.status, "SETTLED");
    const [version] = await owner.$queryRawUnsafe(
      'SELECT object_version_id FROM generic_operation_artifact_object_version WHERE object_key = $1',
      input.objectKey,
    );
    assert.equal(version.object_version_id, input.objectVersionId);
  });

  it("freezes ACK_UNKNOWN recovery to its original subject across a later tombstone", async () => {
    const subjectId = "00000000-0000-4000-8000-0000000000d4";
    const binding = await seedWorkspaceBinding(owner, WS_A);
    await seedContactSubject(owner, {
      subjectId,
      workspaceId: WS_A,
      companyId: COMPANY_A,
    });
    const unknown = artifactInput(binding, "PERSONAL_DATA", {
      subjectType: "contact",
      subjectId,
    });
    await withWorkspace(app, WS_A, (tx) => markUnknownCurrent(tx, unknown));
    assert.equal(
      (
        await withWorkspace(app, WS_A, (tx) =>
          loadUnknownCurrent(tx, unknown, unknown.subjectRef),
        )
      ).length,
      1,
    );
    const requestId = randomUUID();
    await owner.$executeRawUnsafe(
      `INSERT INTO deletion_request (
        id, workspace_id, subject_type, subject_id, status, requested_by,
        reason, created_at, updated_at
      ) VALUES ($1::uuid, $2::uuid, 'contact', $3::uuid, 'RECEIVED',
        'unknown-subject-test', 'erasure', now(), now())`,
      requestId,
      WS_A,
      subjectId,
    );
    await withWorkspace(app, WS_A, (tx) =>
      tx.$queryRawUnsafe(
        `SELECT * FROM tombstone_workspace_generic_operation_artifact_subject_v1(
        $1::uuid, 'contact', $2::uuid, $3::uuid
      )`,
        WS_A,
        subjectId,
        requestId,
      ),
    );

    await rejectsSql(
      () =>
        withWorkspace(app, WS_A, (tx) =>
          loadUnknownCurrent(tx, unknown, {
            subjectType: "contact",
            subjectId: SUBJECT_ID,
          }),
        ),
      "GENERIC_OPERATION_ARTIFACT_SUBJECT_INVALID",
    );
    await rejectsSql(
      () =>
        withWorkspace(app, WS_A, (tx) =>
          tx.$queryRawUnsafe(
            `SELECT * FROM load_tool_budget_result_unknown_artifact_v2(
          $1, $2::uuid, $3::uuid
        )`,
            WS_A,
            unknown.operationId,
            unknown.authorityId,
          ),
        ),
      "permission denied",
    );
    await rejectsSql(
      () =>
        withWorkspace(app, WS_A, (tx) =>
          tx.$queryRawUnsafe(
            `SELECT * FROM load_tool_budget_result_unknown_artifact_v4(
          $1, $2::uuid, $3::uuid, 'contact', $4::uuid
        )`,
            WS_A,
            unknown.operationId,
            unknown.authorityId,
            subjectId,
          ),
        ),
      "permission denied",
    );
    await rejectsSql(
      () =>
        withWorkspace(app, WS_A, (tx) =>
          tx.$queryRawUnsafe(
            `SELECT * FROM mark_tool_budget_result_unknown_v4(
          $1, $2::uuid, $3::jsonb, 200::smallint, true,
          'https://example.com/final', NULL::text, NULL::text,
          NULL::boolean, 'contact', $4::uuid
        )`,
            WS_A,
            unknown.operationId,
            JSON.stringify(manifestFor(unknown)),
            subjectId,
          ),
        ),
      "permission denied",
    );
    await rejectsSql(
      () =>
        withWorkspace(app, WS_A, (tx) =>
          tx.$queryRawUnsafe(
            `SELECT * FROM settle_tool_budget_artifact_manifest_v4(
          $1, $2::uuid, 10::bigint, $3::jsonb, 200::smallint, true,
          'https://example.com/final', NULL::text, NULL::text,
          NULL::boolean, 'contact', $4::uuid
        )`,
            WS_A,
            unknown.operationId,
            JSON.stringify(manifestFor(unknown)),
            subjectId,
          ),
        ),
      "permission denied",
    );
    const substituteSubjectId = "00000000-0000-4000-8000-0000000000f6";
    await seedContactSubject(owner, {
      subjectId: substituteSubjectId,
      workspaceId: WS_A,
      companyId: COMPANY_A,
    });
    await pinPersonalObjectVersion(owner, app, unknown, COMPANY_A);
    await rejectsSql(
      () =>
        withWorkspace(app, WS_A, async (tx) => {
          await appendWorkspaceV2(tx, unknown);
          await tx.$queryRawUnsafe(
            `SELECT * FROM bind_workspace_generic_operation_artifact_subject_v1(
              $1::uuid, $2::uuid, 'contact', $3::uuid
            )`,
            WS_A,
            unknown.artifactId,
            substituteSubjectId,
          );
        }),
      "GENERIC_OPERATION_ARTIFACT_SUBJECT_INVALID",
    );
    const [{ count: substitutedArtifacts }] = await owner.$queryRawUnsafe(
      `SELECT count(*)::int AS count FROM generic_operation_artifact
       WHERE id=$1::uuid`,
      unknown.artifactId,
    );
    assert.equal(substitutedArtifacts, 0);
    await rejectsSql(
      () =>
        withWorkspace(app, WS_A, (tx) =>
          tx.$queryRawUnsafe(
            `SELECT * FROM settle_tool_budget_artifact_manifest_v3(
          $1, $2::uuid, 10::bigint, $3::jsonb, 200::smallint, true,
          'https://example.com/final', NULL::text, NULL::text,
          NULL::boolean
        )`,
            WS_A,
            unknown.operationId,
            JSON.stringify(manifestFor(unknown)),
          ),
        ),
      "permission denied",
    );
    await rejectsSql(
      () =>
        withWorkspace(app, WS_A, (tx) =>
          loadUnknownCurrent(tx, unknown, unknown.subjectRef),
        ),
      "GENERIC_OPERATION_ARTIFACT_SUBJECT_TOMBSTONED",
    );
    await rejectsSql(
      () =>
        withWorkspace(app, WS_A, (tx) => settleWorkspaceCurrent(tx, unknown)),
      "GENERIC_OPERATION_ARTIFACT_SUBJECT_TOMBSTONED",
    );
  });

  it("rejects missing subjects for personal data and subjects for non-personal data", async () => {
    const personal = artifactInput(
      await seedWorkspaceBinding(owner, WS_A),
      "PERSONAL_DATA",
    );
    const nonPersonal = artifactInput(
      await seedWorkspaceBinding(owner, WS_A),
      "CONFIDENTIAL_TENANT",
      { subjectType: "company", subjectId: SUBJECT_ID },
    );
    await rejectsSql(
      () => withWorkspace(app, WS_A, (tx) => appendWorkspaceV3(tx, personal)),
      "GENERIC_OPERATION_ARTIFACT_SUBJECT_INVALID",
    );
    const crossWorkspace = artifactInput(
      await seedWorkspaceBinding(owner, WS_A),
      "PERSONAL_DATA",
      { subjectType: "contact", subjectId: SUBJECT_B },
    );
    await rejectsSql(
      () =>
        withWorkspace(app, WS_A, (tx) => appendWorkspaceV3(tx, crossWorkspace)),
      "GENERIC_OPERATION_ARTIFACT_SUBJECT_INVALID",
    );
    await rejectsSql(
      () =>
        withWorkspace(app, WS_A, (tx) => appendWorkspaceV3(tx, nonPersonal)),
      "GENERIC_OPERATION_ARTIFACT_SUBJECT_INVALID",
    );
    for (const [subjectType, subjectId] of [
      ["contact", null],
      [null, SUBJECT_ID],
    ]) {
      const partial = artifactInput(
        await seedWorkspaceBinding(owner, WS_A),
        "CONFIDENTIAL_TENANT",
      );
      await rejectsSql(
        () =>
          withWorkspace(app, WS_A, (tx) =>
            appendWorkspaceV3(tx, partial, subjectType, subjectId),
          ),
        "GENERIC_OPERATION_ARTIFACT_SUBJECT_INVALID",
      );
    }
  });

  it("closes the predecessor v2 append bypass with a deferred database guard", async () => {
    const personal = artifactInput(
      await seedWorkspaceBinding(owner, WS_A),
      "PERSONAL_DATA",
    );
    await pinPersonalObjectVersion(owner, app, personal, COMPANY_A);
    await rejectsSql(
      () => withWorkspace(app, WS_A, (tx) => appendWorkspaceV2(tx, personal)),
      "GENERIC_OPERATION_ARTIFACT_SUBJECT_INVALID",
    );
    const [{ count }] = await owner.$queryRawUnsafe(
      `SELECT count(*)::int AS count FROM generic_operation_artifact
       WHERE id=$1::uuid`,
      personal.artifactId,
    );
    assert.equal(count, 0);
  });

  it("denies direct mutation and appends repeated-request tombstone audit", async () => {
    await rejectsSql(
      () =>
        withWorkspace(app, WS_A, (tx) =>
          tx.$executeRawUnsafe(
            `DELETE FROM generic_operation_artifact_subject WHERE workspace_id=$1::uuid`,
            WS_A,
          ),
        ),
      "permission denied",
    );
    const conflictingRequestId = randomUUID();
    await owner.$executeRawUnsafe(
      `UPDATE deletion_request SET status='COMPLETED', completed_at=now()
       WHERE id=$1::uuid`,
      deletionRequestId,
    );
    await owner.$executeRawUnsafe(
      `INSERT INTO deletion_request (
        id, workspace_id, subject_type, subject_id, status, requested_by,
        reason, created_at, updated_at
      ) VALUES ($1::uuid, $2::uuid, 'contact', $3::uuid, 'RECEIVED',
        'subject-test-conflict', 'erasure', now(), now())`,
      conflictingRequestId,
      WS_A,
      SUBJECT_ID,
    );
    const [repeated] = await withWorkspace(app, WS_A, (tx) =>
      tx.$queryRawUnsafe(
        `SELECT * FROM tombstone_workspace_generic_operation_artifact_subject_v1(
          $1::uuid, $2, $3::uuid, $4::uuid
        )`,
        WS_A,
        "contact",
        SUBJECT_ID,
        conflictingRequestId,
      ),
    );
    assert.equal(repeated.replay, false);
    assert.equal(repeated.deletion_request_id, conflictingRequestId);
    const [{ count }] = await owner.$queryRawUnsafe(
      `SELECT count(*)::int AS count
       FROM generic_operation_artifact_subject_tombstone_audit
       WHERE workspace_id=$1::uuid AND subject_type='contact'
         AND subject_id=$2::uuid`,
      WS_A,
      SUBJECT_ID,
    );
    assert.equal(count, 2);
  });

  it("ignores app-owned pg_temp shadows in SECURITY DEFINER DSR functions", async () => {
    const subjectId = "00000000-0000-4000-8000-0000000000e5";
    const requestId = randomUUID();
    await seedContactSubject(owner, {
      subjectId,
      workspaceId: WS_A,
      companyId: COMPANY_A,
    });
    await owner.$executeRawUnsafe(
      `INSERT INTO deletion_request (
        id, workspace_id, subject_type, subject_id, status, requested_by,
        reason, created_at, updated_at
      ) VALUES ($1::uuid, $2::uuid, 'contact', $3::uuid, 'RECEIVED',
        'temp-shadow-test', 'erasure', now(), now())`,
      requestId,
      WS_A,
      subjectId,
    );
    await withWorkspace(app, WS_A, async (tx) => {
      await tx.$executeRawUnsafe(
        "CREATE TEMP TABLE generic_operation_artifact_subject_tombstone (shadow text)",
      );
      await tx.$executeRawUnsafe(
        "CREATE TEMP TABLE generic_operation_artifact_subject (shadow text)",
      );
      await tx.$executeRawUnsafe(
        "CREATE TEMP TABLE generic_operation_artifact_subject_tombstone_audit (shadow text)",
      );
      await tx.$executeRawUnsafe(
        "CREATE TEMP TABLE deletion_request (shadow text)",
      );
      await tx.$queryRawUnsafe(
        `SELECT * FROM tombstone_workspace_generic_operation_artifact_subject_v1(
          $1::uuid, 'contact', $2::uuid, $3::uuid
        )`,
        WS_A,
        subjectId,
        requestId,
      );
    });
    const [stored] = await owner.$queryRawUnsafe(
      `SELECT deletion_request_id FROM public.generic_operation_artifact_subject_tombstone_audit
       WHERE workspace_id=$1::uuid AND subject_type='contact'
         AND subject_id=$2::uuid`,
      WS_A,
      subjectId,
    );
    assert.equal(stored.deletion_request_id, requestId);
  });

  it("resolves canonical subjects from public even when app_user creates pg_temp shadows", async () => {
    const forgedSubjectId = "00000000-0000-4000-8000-0000000000f7";
    await withWorkspace(app, WS_A, async (tx) => {
      await tx.$executeRawUnsafe(
        "CREATE TEMP TABLE canonical_company (id uuid, workspace_id uuid) ON COMMIT DROP",
      );
      await tx.$executeRawUnsafe(
        "CREATE TEMP TABLE canonical_contact (id uuid, workspace_id uuid) ON COMMIT DROP",
      );
      await tx.$executeRawUnsafe(
        "INSERT INTO canonical_company(id, workspace_id) VALUES ($1::uuid, $2::uuid)",
        forgedSubjectId,
        WS_A,
      );

      assert.deepEqual(
        await resolveSubjectCandidate(tx, WS_A, "company", forgedSubjectId),
        [],
      );
      assert.deepEqual(
        await resolveSubjectCandidate(tx, WS_A, "company", COMPANY_A),
        [
          {
            workspace_id: WS_A,
            subject_type: "company",
            subject_id: COMPANY_A,
          },
        ],
      );
    });
  });
});


const V2_MIGRATION = "20261130090000_generic_operation_artifact_tenant_keys";
const LEGACY_SETTLEMENT_TYPES = "text,uuid,bigint,jsonb,smallint,boolean,text,text,text,boolean,jsonb,text,text,uuid";

function legacyFixture(input, options = {}) {
  const { globalPersonal = false, sha256 = input.sha256 } = options;
  const privacyPath = PRIVACY_PATH[input.privacyClass];
  const scopeSuffix = input.privacyClass === "PERSONAL_DATA" && !globalPersonal ? `/ws/${input.workspaceId}` : "";
  return {
    ...input, sha256,
    objectKey: `generic-operation-results/v1/final/${privacyPath}${scopeSuffix}/sha256/${sha256.slice(0, 2)}/${sha256}`,
  };
}

// The predecessor schema still accepts retained pre-workspace PERSONAL_DATA
// keys, but its new-write API already required scoped keys.
async function seedGlobalPersonalArtifact(owner, artifact) {
  await owner.$transaction(async (tx) => {
    await tx.$executeRawUnsafe(
      `INSERT INTO generic_operation_artifact_object (sha256, object_key, size_bytes, media_type, privacy_class, object_version_id)
       VALUES ($1, $2, $3, $4, 'PERSONAL_DATA', 'legacy-global-version') ON CONFLICT (object_key) DO NOTHING`,
      artifact.sha256, artifact.objectKey, artifact.sizeBytes, artifact.mediaType,
    );
    await tx.$executeRawUnsafe(
      `INSERT INTO generic_operation_artifact_object_version (object_key, sha256, privacy_class, object_version_id)
       VALUES ($1, $2, 'PERSONAL_DATA', 'legacy-global-version') ON CONFLICT DO NOTHING`,
      artifact.objectKey, artifact.sha256,
    );
    await tx.$executeRawUnsafe(
      `INSERT INTO generic_operation_artifact
         (id, scope_key, workspace_id, authority_id, operation_id, result_schema, object_key,
          sha256, size_bytes, media_type, privacy_class, expires_at,
          expected_http_status, expected_http_ok, expected_sanitized_url)
       VALUES ($1::uuid, $2, $2::uuid, $3::uuid, $4::uuid, $5, $6, $7, $8, $9, 'PERSONAL_DATA', $10,
          200, true, 'https://example.com/final')`,
      artifact.artifactId, artifact.workspaceId, artifact.authorityId, artifact.operationId, artifact.resultSchema,
      artifact.objectKey, artifact.sha256, artifact.sizeBytes, artifact.mediaType, artifact.expiresAt,
    );
    await tx.$executeRawUnsafe(
      `INSERT INTO generic_operation_artifact_subject (artifact_id, scope_key, workspace_id, subject_type, subject_id)
       VALUES ($1::uuid, $2, $2::uuid, 'contact', $3::uuid)`,
      artifact.artifactId, artifact.workspaceId, artifact.subjectRef.subjectId,
    );
  });
}

it("upgrades an existing v1 ledger, retires replay and preserves legacy erasure and whole-workspace purge", async () => {
  const admin = client(requireDatabaseUrl("DATABASE_URL", OWNER_URL));
  const name = `artifact_upgrade_${randomUUID().replaceAll("-", "")}_test`;
  const url = new URL(OWNER_URL);
  url.pathname = `/${name}`;
  const appUrl = new URL(requireDatabaseUrl("APP_DATABASE_URL", APP_URL));
  appUrl.pathname = url.pathname;
  const owner = client(url.href);
  const app = client(appUrl.href);
  const prisma = resolve(repositoryRoot, "packages/db/prisma");
  const stage = mkdtempSync(join(tmpdir(), "artifact-upgrade-"));
  const migrations = join(stage, "migrations");
  let created = false;
  const copyMigration = (file) => cpSync(join(prisma, "migrations", file), join(migrations, file), { recursive: true });
  const deploy = () => {
    const result = spawnSync("pnpm", ["--filter", "@global/db", "exec", "prisma", "migrate", "deploy",
      "--schema", join(stage, "schema.prisma")], {
      cwd: repositoryRoot, encoding: "utf8", env: { ...process.env, DATABASE_URL: url.href },
    });
    assert.equal(result.status, 0, result.stdout + result.stderr);
  };
  try {
    await admin.$executeRawUnsafe(`CREATE DATABASE "${name}"`);
    created = true;
    mkdirSync(migrations);
    cpSync(join(prisma, "schema.prisma"), join(stage, "schema.prisma"));
    readdirSync(join(prisma, "migrations")).filter((file) =>
      file < V2_MIGRATION || file === "migration_lock.toml").forEach(copyMigration);
    deploy();

    await seedArtifactWorkspaces(owner);
    await seedContactSubject(owner, { workspaceId: WS_A, companyId: COMPANY_A, subjectId: SUBJECT_ID });
    await seedContactSubject(owner, { workspaceId: WS_B, companyId: COMPANY_B, subjectId: SUBJECT_B });
    const publicA = legacyFixture(artifactInput(await seedWorkspaceBinding(owner, WS_A), "PUBLIC_ORGANIZATION"));
    const publicB = legacyFixture(artifactInput(await seedWorkspaceBinding(owner, WS_B), "PUBLIC_ORGANIZATION"), { sha256: publicA.sha256 });
    const personal = legacyFixture(artifactInput(await seedWorkspaceBinding(owner, WS_A), "PERSONAL_DATA",
      { subjectType: "contact", subjectId: SUBJECT_ID }));
    const confidential = legacyFixture(artifactInput(await seedWorkspaceBinding(owner, WS_A), "CONFIDENTIAL_TENANT"));
    const unknown = legacyFixture(artifactInput(await seedWorkspaceBinding(owner, WS_A), "CONFIDENTIAL_TENANT"));
    for (const artifact of [publicA, publicB, personal, confidential]) {
      await withWorkspace(app, artifact.workspaceId, (tx) => settleWorkspaceCurrent(tx, artifact));
    }
    const sharedDigest = digest();
    const subjectPairs = [[WS_A, SUBJECT_ID], [WS_B, SUBJECT_B]];
    const sharedArtifacts = [];
    for (const [workspaceId, subjectId] of subjectPairs) {
      const shared = legacyFixture(artifactInput(await seedWorkspaceBinding(owner, workspaceId), "PERSONAL_DATA",
        { subjectType: "contact", subjectId }), { globalPersonal: true, sha256: sharedDigest });
      await seedGlobalPersonalArtifact(owner, shared);
      sharedArtifacts.push(shared);
    }
    const sharedPersonalKey = sharedArtifacts[0].objectKey;
    await withWorkspace(app, WS_A, (tx) => markUnknownCurrent(tx, unknown));
    assert.equal((await withWorkspace(app, WS_A, (tx) => findExact(tx, confidential))).length, 1);
    assert.equal((await withWorkspace(app, WS_A, (tx) => loadUnknownCurrent(tx, unknown))).length, 1);

    const deletionRequest = randomUUID();
    await owner.$executeRawUnsafe(
      `INSERT INTO deletion_request (id, workspace_id, subject_type, subject_id, status, requested_by, updated_at)
       VALUES ($1::uuid, $2::uuid, 'contact', $3::uuid, 'RECEIVED', 'upgrade-fixture', now())`,
      deletionRequest, WS_A, SUBJECT_ID,
    );
    await withWorkspace(app, WS_A, (tx) => tx.$queryRawUnsafe(
      "SELECT * FROM tombstone_workspace_generic_operation_artifact_subject_v1($1::uuid, 'contact', $2::uuid, $3::uuid)",
      WS_A, SUBJECT_ID, deletionRequest,
    ));
    const { readArtifactCutoverLedger } = await import("../../../apps/api/scripts/artifact-cutover-ledger.mjs");
    const inventory = await readArtifactCutoverLedger(owner);
    assert.equal(inventory.unexpiredNonV2Manifests, 6n);
    assert.equal(inventory.activeBudgetOperations, 3n);
    assert.equal(inventory.nonV2ResultUnknown, 1n);
    assert.equal(inventory.unknownLayoutKeys, 0n);
    assert.equal(inventory.legacyUnqueuedTombstones, 2n);
    await assert.rejects(() => readArtifactCutoverLedger(app), /permission denied|row-level security/u);

    copyMigration(V2_MIGRATION);
    deploy();
    for (const table of ["generic_operation_artifact", "generic_operation_artifact_object", "generic_operation_artifact_object_version"]) {
      await rejectsSql(() => owner.$executeRawUnsafe(
        `UPDATE public.${table} SET object_key = object_key WHERE object_key = $1`,
        confidential.objectKey,
      ), "GENERIC_OPERATION_ARTIFACT_INVALID");
    }
    assert.deepEqual(await withWorkspace(app, WS_A, (tx) => findExact(tx, confidential)), []);
    await rejectsSql(
      () => withWorkspace(app, WS_A, (tx) => loadUnknownCurrent(tx, unknown)),
      "GENERIC_OPERATION_ARTIFACT_INVALID",
    );

    for (const version of [2, 3]) {
      const fn = `settle_tool_budget_artifact_manifest_with_receipt_v${version}`;
      const types = LEGACY_SETTLEMENT_TYPES + (version === 3 ? ",text" : "");
      const [acl] = await owner.$queryRawUnsafe(
        `SELECT has_function_privilege('app_user', $1, 'EXECUTE') AS app,
                has_function_privilege('execution_budget_platform_writer', $1, 'EXECUTE') AS writer,
                EXISTS (SELECT 1 FROM pg_proc AS proc
                  CROSS JOIN LATERAL aclexplode(coalesce(proc.proacl, acldefault('f', proc.proowner))) acl
                  WHERE proc.oid = $1::regprocedure AND acl.grantee = 0 AND acl.privilege_type = 'EXECUTE') AS public`,
        `${fn}(${types})`,
      );
      assert.deepEqual(acl, { app: false, writer: false, public: false });
      const args = types.split(",").map((type) => `NULL::${type}`).join(", ");
      await rejectsSql(() => withWorkspace(app, WS_A, (tx) => tx.$queryRawUnsafe(
        `SELECT * FROM public.${fn}(${args})`,
      )), "permission denied");
      await rejectsSql(() => owner.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET LOCAL ROLE execution_budget_platform_writer");
        await tx.$queryRawUnsafe(`SELECT * FROM public.${fn}(${args})`);
      }), "permission denied");
    }
    await rejectsSql(() => withWorkspace(app, WS_A, (tx) => settleWorkspaceCurrent(tx, {
      ...confidential,
      objectKey: objectKey(confidential.sha256, confidential.privacyClass, WS_A),
    })), "GENERIC_OPERATION_ARTIFACT_INVALID");

    const current = artifactInput(await seedWorkspaceBinding(owner, WS_B), "PUBLIC_ORGANIZATION");
    await withWorkspace(app, WS_B, (tx) => settleWorkspaceCurrent(tx, current));
    const [readBack] = await withWorkspace(app, WS_B, (tx) => findExact(tx, current));
    assert.equal(readBack.object_key, current.objectKey);

    const [claimed] = await withWorkspace(app, WS_A, (tx) => tx.$queryRawUnsafe(
      "SELECT object_key, object_version_id FROM claim_workspace_personal_artifact_cleanup_v1($1::uuid, $2::uuid)",
      WS_A, deletionRequest,
    ));
    assert.deepEqual(claimed, { object_key: personal.objectKey, object_version_id: personal.objectVersionId });
    await withWorkspace(app, WS_A, (tx) => tx.$queryRawUnsafe(
      "SELECT * FROM begin_workspace_purge_v1($1::uuid, 'legacy-upgrade', NULL::uuid)", WS_A,
    ));
    assert.equal((await readArtifactCutoverLedger(owner)).activeWorkspacePurges, 1n);
    await withWorkspace(app, WS_A, (tx) => tx.$queryRawUnsafe(
      "SELECT * FROM mark_workspace_purge_running_v1($1::uuid)", WS_A,
    ));
    const [purge] = await withWorkspace(app, WS_A, (tx) => tx.$queryRawUnsafe(
      "SELECT personal_objects_to_erase FROM purge_workspace_tenant_data_v1($1::uuid)", WS_A,
    ));
    assert.deepEqual(new Set(purge.personal_objects_to_erase.map((entry) => entry.objectKey)),
      new Set([personal.objectKey, confidential.objectKey]));
    const remaining = await owner.$queryRawUnsafe(
      "SELECT object_key FROM generic_operation_artifact_object WHERE object_key IN ($1, $2, $3, $4) ORDER BY object_key",
      personal.objectKey, confidential.objectKey, publicB.objectKey, sharedPersonalKey,
    );
    assert.deepEqual(remaining, [{ object_key: sharedPersonalKey }, { object_key: publicB.objectKey }]);
  } finally {
    await Promise.allSettled([app.$disconnect(), owner.$disconnect()]);
    try {
      if (created) await admin.$executeRawUnsafe(`DROP DATABASE "${name}" WITH (FORCE)`);
    } finally {
      await admin.$disconnect();
      rmSync(stage, { force: true, recursive: true });
    }
  }
});
