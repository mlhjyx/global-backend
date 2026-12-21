import { z } from 'zod';

// Data contract only. Parsing a proposal or reading a batch never grants permission to dispatch.
const ref = z.string().min(1).refine(value => value.trim() === value && !/[\p{Cc}]/u.test(value));
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const identity = {
  workspaceId: z.uuid(), rootRunId: z.uuid(), planId: z.uuid(), sellerCompanyId: z.uuid(),
};
const evidence = z.strictObject({ evidenceId: ref, revision: ref, locator: ref, contentHash: digest });
const basis = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('evidence'), parentActionId: ref, evidenceRefs: z.array(evidence).min(1) }),
  z.strictObject({ kind: z.literal('exploration'), approvedDirectionId: ref }),
]);
const question = z.strictObject({
  directionId: ref, subjectRef: ref, productRevision: ref, factRevision: ref, market: z.string().regex(/^[A-Z]{2}$/u),
  // An open direction can have no known role. Never infer one from source coverage.
  roles: z.array(ref), language: ref, businessQuestion: ref, decisionAffected: ref, basis,
});
const query = z.strictObject({
  source: ref, source_class: ref, keywords: z.array(z.string()), filters: z.record(z.string(), z.json()),
  priority: z.int().nonnegative(), rationale: ref,
});

export const discoveryFollowupProposal = z.strictObject({
  schemaVersion: z.literal('discovery-followup-proposal/v1'), ...identity,
  question, queries: z.array(query).min(1),
});

// Only a server-side claim may mint operation keys, ordinal positions and a command.
// A retry locates its existing batch by operation key, including when the outcome is unknown.
export const discoveryFollowupBatch = z.strictObject({
  schemaVersion: z.literal('discovery-followup-batch/v1'), ...identity,
  question, questionKey: digest, cycleKey: digest,
  batchId: z.uuid(), commandId: z.uuid(), actorId: z.uuid(), scopeDigest: digest, policyVersion: ref,
  rootDeadline: z.iso.datetime({ offset: true }), batchDigest: digest,
  queries: z.array(z.strictObject({
    ordinal: z.int().nonnegative(), actionKey: digest, query,
    callReservationId: ref,
  })).min(1),
}).refine(({ queries }) =>
  queries.every((q, index) => q.ordinal === index) &&
  new Set(queries.map(q => q.actionKey)).size === queries.length &&
  new Set(queries.map(q => q.callReservationId)).size === queries.length,
  'Each position needs its own operation and reservation');

export const discoveryFollowupReceipt = z.strictObject({
  schemaVersion: z.literal('discovery-followup-receipt/v1'), ...identity,
  batchId: z.uuid(), batchDigest: digest, commandId: z.uuid(), ordinal: z.int().nonnegative(),
  actionKey: digest, receiptRef: ref, provider: ref, requestRef: ref.nullable(),
  status: z.enum(['completed', 'failed', 'skipped', 'unknown']),
  // Unknown spend is never converted to zero. An empty successful query has an explicit zero.
  costMicrousd: z.int().nonnegative().nullable(), accepted: z.int().nonnegative().nullable(),
  reason: ref.nullable(), contributions: z.array(z.strictObject({
    companyId: z.uuid(), kind: z.enum(['discovery', 'evidence', 'correction']), evidence,
  })),
}).refine(r => r.status === 'completed'
  ? r.accepted !== null && r.requestRef !== null
  : r.reason !== null && (r.status !== 'unknown' || r.requestRef !== null));

export type DiscoveryFollowupProposal = z.infer<typeof discoveryFollowupProposal>;
export type DiscoveryFollowupBatch = z.infer<typeof discoveryFollowupBatch>;
export type DiscoveryFollowupReceipt = z.infer<typeof discoveryFollowupReceipt>;
