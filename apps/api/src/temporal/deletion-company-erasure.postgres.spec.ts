import { randomBytes, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Prisma, PrismaClient } from '@prisma/client';
import Ajv2020 from 'ajv/dist/2020';
import addFormats from 'ajv-formats';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PrismaService } from '../prisma/prisma.service';
import { validateIntegrationEvent } from '../relay/event-registry';
import { platformContactKeyCommitment, platformContactKeys } from '../compliance/platform-contact-erasure';
import { protectSourceContact } from '../acquisition/source-entity-contact';
import { createDeletionActivities } from './deletion.activities';

const ownerUrl = process.env.DELETION_COMPANY_ERASURE_TEST_DATABASE_URL;
const appUrl = process.env.DELETION_COMPANY_ERASURE_TEST_APP_DATABASE_URL;
if (Boolean(ownerUrl) !== Boolean(appUrl)) {
  throw new Error(
    'deletion company erasure tests need both DELETION_COMPANY_ERASURE_TEST_DATABASE_URL and DELETION_COMPANY_ERASURE_TEST_APP_DATABASE_URL',
  );
}
for (const value of [ownerUrl, appUrl]) {
  if (!value) continue;
  const url = new URL(value);
  if (
    url.protocol !== 'postgresql:' ||
    !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname) ||
    !url.pathname.endsWith('_test') ||
    url.search !== '' ||
    url.hash !== ''
  ) {
    throw new Error(
      'deletion company erasure tests require a loopback *_test database',
    );
  }
}

function sqlState(error: unknown): string | null {
  if (
    !(error instanceof Prisma.PrismaClientKnownRequestError) ||
    error.code !== 'P2010'
  ) {
    return null;
  }
  const code = (error.meta as { code?: unknown } | undefined)?.code;
  return typeof code === 'string' ? code : null;
}

function loadDeletionCompletedValidator() {
  const schemaPath = path.resolve(
    __dirname,
    '../../../../packages/contracts/events/payloads/deletion-completed.v1.schema.json',
  );
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  addFormats(ajv);
  return ajv.compile(JSON.parse(fs.readFileSync(schemaPath, 'utf8')));
}

describe.runIf(Boolean(ownerUrl && appUrl))(
  'company-subject DSR erasure gaps on PostgreSQL as app_user',
  { timeout: 120_000 },
  () => {
    let owner: PrismaClient;
    let app: PrismaClient;
    let tenantPrisma: PrismaService;
    let wsA: string;
    let wsB: string;
    const fixtureKeys = new Set<string>();
    const sourceKey = `trade_fair:dsr-fixture-${randomUUID()}`;

    function appPrismaService(): PrismaService {
      return {
        withWorkspace: <T>(
          workspaceId: string,
          fn: (tx: Prisma.TransactionClient) => Promise<T>,
        ) =>
          app.$transaction(
            async (tx) => {
              await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${workspaceId}, true)`;
              return fn(tx);
            },
            { timeout: 30_000 },
          ),
      } as unknown as PrismaService;
    }

    beforeEach(async () => {
      wsA = randomUUID();
      wsB = randomUUID();
      fixtureKeys.clear();
      vi.stubEnv('APP_DATABASE_URL', appUrl);
      tenantPrisma = new PrismaService();
      vi.stubEnv('PLATFORM_CONTACT_ERASURE_KEY', randomBytes(32).toString('base64'));
      vi.stubEnv('PII_KEYRING_JSON', JSON.stringify({ activeKeyId: 'fixture', keys: {
        fixture: randomBytes(32).toString('base64'),
      } }));
      owner = new PrismaClient({ datasources: { db: { url: ownerUrl } } });
      app = new PrismaClient({ datasources: { db: { url: appUrl } } });
      await owner.$executeRaw`
        INSERT INTO workspace (id, name, created_at, updated_at) VALUES
          (${wsA}::uuid, 'DSR Erasure WS A', now(), now()),
          (${wsB}::uuid, 'DSR Erasure WS B', now(), now())
      `;
    });

    afterEach(async () => {
      if (owner) {
        await owner.monitoredSource.deleteMany({ where: { sourceKey } });
        await owner.platformContactTombstone.deleteMany({ where: { blindKey: { in: [...fixtureKeys] } } });
        await owner.platformContactErasureKey.deleteMany({ where: { commitment: platformContactKeyCommitment() } });
        const wsIds = [wsA, wsB];
        await owner.$executeRaw`DELETE FROM personal_artifact_cleanup_command WHERE workspace_id = ANY(${wsIds}::uuid[])`;
        await owner.$executeRaw`DELETE FROM generic_operation_artifact_subject_tombstone_audit WHERE workspace_id = ANY(${wsIds}::uuid[])`;
        await owner.$executeRaw`DELETE FROM generic_operation_artifact_subject_tombstone WHERE workspace_id = ANY(${wsIds}::uuid[])`;
        await owner.$executeRaw`DELETE FROM outbox_event WHERE workspace_id = ANY(${wsIds}::uuid[])`;
        await owner.$executeRaw`DELETE FROM deletion_receipt WHERE workspace_id = ANY(${wsIds}::uuid[])`;
        await owner.$executeRaw`DELETE FROM deletion_request WHERE workspace_id = ANY(${wsIds}::uuid[])`;
        await owner.$executeRaw`DELETE FROM suppression_record WHERE workspace_id = ANY(${wsIds}::uuid[])`;
        await owner.$executeRaw`DELETE FROM lead_outreach_draft WHERE workspace_id = ANY(${wsIds}::uuid[])`;
        await owner.$executeRaw`DELETE FROM lead WHERE workspace_id = ANY(${wsIds}::uuid[])`;
        await owner.$executeRaw`DELETE FROM field_evidence WHERE workspace_id = ANY(${wsIds}::uuid[])`;
        await owner.$executeRaw`DELETE FROM contact_point WHERE workspace_id = ANY(${wsIds}::uuid[])`;
        await owner.$executeRaw`DELETE FROM canonical_contact WHERE workspace_id = ANY(${wsIds}::uuid[])`;
        await owner.$executeRaw`DELETE FROM canonical_company WHERE workspace_id = ANY(${wsIds}::uuid[])`;
        await owner.$executeRaw`DELETE FROM icp_definition WHERE workspace_id = ANY(${wsIds}::uuid[])`;
        await owner.$executeRaw`DELETE FROM company_profile WHERE workspace_id = ANY(${wsIds}::uuid[])`;
        await owner.$executeRaw`DELETE FROM workspace WHERE id = ANY(${wsIds}::uuid[])`;
      }
      await Promise.all([owner?.$disconnect(), app?.$disconnect(), tenantPrisma?.$disconnect()]);
      vi.unstubAllEnvs();
    });

    it('keeps direct DELETE on lead_outreach_draft denied to app_user and guards purge_workspace_company_outreach_drafts_v1', async () => {
      const privs = await owner.$queryRaw<
        Array<{ draft_del: boolean; fn_exec: boolean }>
      >`
        SELECT
          has_table_privilege('app_user', 'public.lead_outreach_draft', 'DELETE') AS draft_del,
          has_function_privilege(
            'app_user',
            'public.purge_workspace_company_outreach_drafts_v1(uuid, uuid[], uuid)',
            'EXECUTE'
          ) AS fn_exec
      `;
      expect(privs[0]).toEqual({ draft_del: false, fn_exec: true });

      let directDeleteState: string | null = null;
      try {
        await app.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsA}, true)`;
          await tx.$executeRaw`DELETE FROM public.lead_outreach_draft WHERE false`;
        });
      } catch (err) {
        directDeleteState = sqlState(err);
      }
      expect(directDeleteState).toBe('42501');

      const dummyCo = randomUUID();
      const dummyReq = randomUUID();
      let crossWsState: string | null = null;
      try {
        await app.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsB}, true)`;
          await tx.$queryRaw`
            SELECT public.purge_workspace_company_outreach_drafts_v1(
              ${wsA}::uuid, ARRAY[${dummyCo}::uuid]::uuid[], ${dummyReq}::uuid
            )
          `;
        });
      } catch (err) {
        crossWsState = sqlState(err);
      }
      expect(crossWsState).toBe('42501');

      // Contact-type or COMPLETED deletion request must be rejected by state guard.
      const contactReqId = randomUUID();
      await owner.$executeRaw`
        INSERT INTO deletion_request (
          id, workspace_id, subject_type, subject_id, status, requested_by, reason, created_at, updated_at
        ) VALUES (
          ${contactReqId}::uuid, ${wsA}::uuid, 'contact', ${dummyCo}::uuid, 'FROZEN', 'dsr-test', 'erasure', now(), now()
        )
      `;
      let wrongTypeState: string | null = null;
      try {
        await app.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.current_workspace_id', ${wsA}, true)`;
          await tx.$queryRaw`
            SELECT public.purge_workspace_company_outreach_drafts_v1(
              ${wsA}::uuid, ARRAY[${dummyCo}::uuid]::uuid[], ${contactReqId}::uuid
            )
          `;
        });
      } catch (err) {
        wrongTypeState = sqlState(err);
      }
      expect(wrongTypeState).toBe('42501');
    });

    it.each(['PrismaService', 'raw Prisma fallback'])('erases the company and encrypted platform contacts, including post-freeze stragglers (%s)', async (client) => {
      const sellerA = randomUUID();
      const sellerB = randomUUID();
      const icpA = randomUUID();
      const icpB = randomUUID();
      const companyA = randomUUID();
      const companyB = randomUUID();
      const leadA = randomUUID();
      const leadB = randomUUID();
      const contactPre = randomUUID();
      const contactStraggler = randomUUID();
      const delReqId = randomUUID();

      await owner.$executeRaw`
        INSERT INTO company_profile (id, workspace_id, name, created_at, updated_at) VALUES
          (${sellerA}::uuid, ${wsA}::uuid, 'Seller A', now(), now()),
          (${sellerB}::uuid, ${wsB}::uuid, 'Seller B', now(), now())
      `;
      await owner.$executeRaw`
        INSERT INTO icp_definition (id, workspace_id, company_id, name, status, created_at, updated_at) VALUES
          (${icpA}::uuid, ${wsA}::uuid, ${sellerA}::uuid, 'ICP A', 'ACTIVE', now(), now()),
          (${icpB}::uuid, ${wsB}::uuid, ${sellerB}::uuid, 'ICP B', 'ACTIVE', now(), now())
      `;
      const dirtyAttrs = {
        contact_email: 'leak@buyer-a.invalid',
        phone: '+49123456',
        gleif: { lei: '529900T8BM49AURSDO55', contact: 'John Doe', person: 'Jane Doe' },
        products: ['hydraulic valve'],
        legacy_pii: { email: 'legacy@buyer-a.invalid' },
      };
      await owner.$executeRaw`
        INSERT INTO canonical_company (id, workspace_id, name, domain, status, dedupe_key, attributes, created_at, updated_at) VALUES
          (${companyA}::uuid, ${wsA}::uuid, 'Buyer A GmbH', 'buyer-a.invalid', 'ENRICHED', 'domain:buyer-a.invalid', ${JSON.stringify(dirtyAttrs)}::jsonb, now(), now()),
          (${companyB}::uuid, ${wsB}::uuid, 'Buyer B GmbH', 'buyer-b.invalid', 'ENRICHED', 'domain:buyer-b.invalid', '{"contact_email":"keep-b@buyer-b.invalid"}'::jsonb, now(), now())
      `;
      await tenantPrisma.withWorkspace(wsA, (tx) => tx.canonicalContact.create({ data: {
        id: contactPre, workspaceId: wsA, companyId: companyA, fullName: 'Pre Freeze Contact', dedupeKey: 'pre-freeze-k',
      } }));

      await owner.$executeRaw`
        INSERT INTO lead (id, workspace_id, icp_id, canonical_company_id, created_at, updated_at) VALUES
          (${leadA}::uuid, ${wsA}::uuid, ${icpA}::uuid, ${companyA}::uuid, now(), now()),
          (${leadB}::uuid, ${wsB}::uuid, ${icpB}::uuid, ${companyB}::uuid, now(), now())
      `;
      await owner.$executeRaw`
        INSERT INTO lead_outreach_draft (id, workspace_id, lead_id, version, language, subject, body, body_zh, used_facts, model, created_at) VALUES
          (${randomUUID()}::uuid, ${wsA}::uuid, ${leadA}::uuid, 1, 'de', 'Hello A', 'Body A', '正文 A', '["fact1"]'::jsonb, 'deepseek-v4-pro', now()),
          (${randomUUID()}::uuid, ${wsB}::uuid, ${leadB}::uuid, 1, 'de', 'Hello B', 'Body B', '正文 B', '["fact1"]'::jsonb, 'deepseek-v4-pro', now())
      `;
      await owner.$executeRaw`
        INSERT INTO field_evidence (id, workspace_id, entity_type, entity_id, field, value, provider_key, data_class, confidence, fetched_at) VALUES
          (${randomUUID()}::uuid, ${wsA}::uuid, 'company', ${companyA}::uuid, 'legacy_email', '"leak@buyer-a.invalid"'::jsonb, 'web', 'red', 0.9, now()),
          (${randomUUID()}::uuid, ${wsA}::uuid, 'company', ${companyA}::uuid, 'industry', '"Hydraulics"'::jsonb, 'web', 'green', 0.9, now())
      `;
      await owner.$executeRaw`
        INSERT INTO deletion_request (id, workspace_id, subject_type, subject_id, status, requested_by, reason, created_at, updated_at)
        VALUES (${delReqId}::uuid, ${wsA}::uuid, 'company', ${companyA}::uuid, 'RECEIVED', 'dsr-pg-test', 'erasure', now(), now())
      `;

      const activities = createDeletionActivities({ prisma: client === 'PrismaService' ? tenantPrisma : appPrismaService() });
      const input = {
        workspaceId: wsA,
        deletionRequestId: delReqId,
        subjectType: 'company' as const,
        subjectId: companyA,
      };

      const located = await activities.freezeSubject(input);

      const lateName = 'Straggler Contact';
      const lateEmail = 'straggler@example.test';
      const latePhone = '+12025550198';
      const lateWhatsApp = '+12025550199';
      const points = [
        { type: 'email', value: lateEmail },
        { type: 'phone', value: latePhone },
        { type: 'whatsapp', value: lateWhatsApp },
      ];
      // Simulate a post-freeze straggler written through the production PII extension.
      await tenantPrisma.withWorkspace(wsA, async (tx) => {
        await tx.canonicalContact.create({ data: {
          id: contactStraggler, workspaceId: wsA, companyId: companyA, fullName: lateName, dedupeKey: 'straggler-k',
        } });
        for (const { type, value } of points) {
          await tx.contactPoint.create({ data: {
            workspaceId: wsA, contactId: contactStraggler, type, value, sourceType: 'directory',
          } });
        }
      });
      const storedName = await owner.canonicalContact.findUniqueOrThrow({ where: { id: contactStraggler } });
      expect(storedName.fullName).toMatch(/^enc:v2:/u);
      const storedPoints = await owner.contactPoint.findMany({ where: { contactId: contactStraggler } });
      expect(storedPoints).toHaveLength(3);
      for (const point of storedPoints.filter(({ type }) => type !== 'whatsapp')) {
        expect(point.value).toMatch(/^enc:v2:/u);
      }
      for (const key of platformContactKeys({
        names: ['Pre Freeze Contact', lateName], companyDomain: 'buyer-a.invalid',
        emails: [lateEmail], phones: [latePhone, lateWhatsApp],
      })) fixtureKeys.add(key);

      const platformSource = await owner.monitoredSource.create({
        data: { sourceKey, providerKey: 'trade_fair', config: {}, label: 'Synthetic public exhibitor' },
      });
      async function seedPlatformContact(externalId: string, domain: string, contact: Parameters<typeof protectSourceContact>[1]) {
        const entity = await owner.sourceEntity.create({
          data: {
            sourceId: platformSource.id, externalId, domain,
            name: 'Synthetic company', cleaned: {}, contentHash: 'e'.repeat(64),
          },
        });
        const encrypted = protectSourceContact(entity.id, contact, entity.domain)!;
        return owner.sourceEntityContact.create({ data: {
          sourceEntityId: entity.id,
          ciphertext: encrypted.ciphertext, fingerprint: encrypted.fingerprint, erasureKeys: encrypted.erasureKeys,
          observedAt: new Date(), expiresAt: new Date(Date.now() + 86_400_000),
        } });
      }
      const matching = [
        await seedPlatformContact('name', 'buyer-a.invalid', { name: lateName }),
        await seedPlatformContact('email', 'buyer-b.invalid', { email: lateEmail }),
        await seedPlatformContact('phone', 'buyer-b.invalid', { phone: latePhone }),
        await seedPlatformContact('whatsapp', 'buyer-b.invalid', { phone: lateWhatsApp }),
      ];
      const other = await seedPlatformContact('other', 'buyer-b.invalid', { name: lateName });

      const counts = await activities.eraseSubject({ input, located });
      for (const row of matching) {
        expect(await owner.sourceEntityContact.findUnique({ where: { sourceEntityId: row.sourceEntityId } })).toBeNull();
        expect(await owner.platformContactTombstone.count({ where: { blindKey: { in: row.erasureKeys } } }))
          .toBe(row.erasureKeys.length);
      }
      expect(await owner.sourceEntityContact.findUnique({ where: { sourceEntityId: other.sourceEntityId } })).toEqual(other);
      expect(counts).toMatchObject({ contactsErased: 2, companiesSuppressed: 1 });

      await activities.completeDeletion({ input, located });

      // 1. lead_outreach_draft purged for wsA, untouched for wsB.
      const draftsA = await owner.$queryRaw<Array<{ id: string }>>`
        SELECT id::text FROM lead_outreach_draft WHERE workspace_id = ${wsA}::uuid
      `;
      const draftsB = await owner.$queryRaw<Array<{ id: string }>>`
        SELECT id::text FROM lead_outreach_draft WHERE workspace_id = ${wsB}::uuid
      `;
      expect(draftsA).toHaveLength(0);
      expect(draftsB).toHaveLength(1);

      // 2. canonical_company.attributes scrubbed + status SUPPRESSED.
      const [coA] = await owner.$queryRaw<
        Array<{ status: string; attributes: Record<string, unknown> }>
      >`
        SELECT status, attributes FROM canonical_company WHERE id = ${companyA}::uuid
      `;
      expect(coA?.status).toBe('SUPPRESSED');
      expect(coA?.attributes).toEqual({
        gleif: { lei: '529900T8BM49AURSDO55' },
        products: ['hydraulic valve'],
      });

      // 3. legacy red company field_evidence deleted, green retained.
      const feA = await owner.$queryRaw<Array<{ data_class: string }>>`
        SELECT data_class FROM field_evidence WHERE workspace_id = ${wsA}::uuid AND entity_type = 'company' AND entity_id = ${companyA}::uuid
      `;
      expect(feA.map((r) => r.data_class)).toEqual(['green']);

      // 4. DeletionCompleted outbox event contains exact sorted erased_contact_refs (including straggler).
      const [ev] = await owner.$queryRaw<
        Array<{
          event_type: string;
          schema_version: number;
          aggregate_type: string;
          aggregate_id: string;
          payload: Record<string, unknown>;
        }>
      >`
        SELECT event_type, schema_version, aggregate_type, aggregate_id::text, payload
        FROM outbox_event
        WHERE workspace_id = ${wsA}::uuid
          AND event_type = 'DeletionCompleted'
          AND aggregate_id = ${delReqId}
      `;
      expect(ev).toBeDefined();
      const expectedRefs = [contactPre, contactStraggler].sort();
      expect(ev?.payload.erased_contact_refs).toEqual(expectedRefs);
      expect(
        validateIntegrationEvent({
          eventId: randomUUID(),
          eventType: ev!.event_type,
          schemaVersion: ev!.schema_version,
          workspaceId: wsA,
          aggregateType: ev!.aggregate_type,
          aggregateId: ev!.aggregate_id,
          payload: ev!.payload,
        }),
      ).toBe(true);
      const validateSchema = loadDeletionCompletedValidator();
      expect(validateSchema(ev!.payload), JSON.stringify(validateSchema.errors)).toBe(
        true,
      );
    });
  },
);
