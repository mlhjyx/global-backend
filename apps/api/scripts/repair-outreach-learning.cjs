#!/usr/bin/env node
// Operator-only. Run from a built checkout. See docs/backend/outreach-learning-repair.md.
'use strict';
const { spawnSync } = require('node:child_process');
const { closeSync, constants, fstatSync, openSync, readFileSync, realpathSync } = require('node:fs');
const { resolve, sep } = require('node:path');
// Compare the repair entry points with an in-memory emit before loading any
// built application code. This is a local consistency check, not provenance.
function verifyRepairBuild(entries) {
  const ts = require('typescript');
  const api = resolve(__dirname, '..');
  const config = ts.readConfigFile(resolve(api, 'tsconfig.build.json'), ts.sys.readFile);
  const parsed = ts.parseJsonConfigFileContent(config.config ?? {}, ts.sys, api);
  if (config.error || parsed.errors.length) throw new Error('Invalid repair build configuration');
  const inputs = entries.map(name => resolve(api, 'src', name + '.ts'));
  const program = ts.createProgram(inputs, parsed.options);
  for (const [index, input] of inputs.entries()) {
    const source = program.getSourceFile(input);
    const output = resolve(api, 'dist', entries[index] + '.js');
    let matches = false;
    if (source) program.emit(source, (file, content) => {
      if (resolve(file) === output) matches = ts.sys.readFile(output) === content;
    });
    if (!matches) throw new Error('Missing or stale repair build: ' + entries[index]);
  }
}

const entries = [
  'market-candidates/market-candidate-set.document',
  'icp/icp-three-layer',
  'icp/outreach-learning-isolation',
  'icp/icp-feedback.service',
  'memory/memory.contracts',
];
verifyRepairBuild(entries);
require('reflect-metadata');
const { PrismaClient, Prisma } = require('@prisma/client');
const [
  { documentHash },
  { applyFeedbackEvolutionToAttributes, applyOutreachOutcomeCalibrationToAttributes },
  { readLearningIsolation },
  { FEEDBACK_EMA_ALPHA },
  { parseOutreachOutcomePayload },
] = entries.map(name => require('../dist/' + name + '.js'));

const fields = ['outreach_outcome_calibration', 'feedback_learning_stats', 'fit_positive_examples'];
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const sha = /^[0-9a-f]{64}$/;
class RepairError extends Error {}
function requireMatch(condition, message) {
  if (!condition) throw new RepairError(message);
}
function readPrivateManifest(file) {
  const path = realpathSync(file);
  const checkout = resolve(__dirname, '../../..');
  const listed = spawnSync('git', ['-C', checkout, 'worktree', 'list', '--porcelain', '-z'], { encoding: 'utf8' });
  const roots = [checkout];
  if (listed.status === 0) {
    for (const entry of listed.stdout.split('\0')) {
      if (entry.startsWith('worktree ')) roots.push(entry.slice('worktree '.length));
    }
  }
  requireMatch(!roots.some(root => path === root || path.startsWith(root + sep)),
    'manifest must live outside repository checkout');
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const file = fstatSync(fd);
    requireMatch(file.isFile() && (file.mode & 0o077) === 0 && file.uid === process.getuid?.(),
      'manifest must be a private file owned by the operator');
    return JSON.parse(readFileSync(fd, 'utf8'));
  } finally {
    closeSync(fd);
  }
}
function utc(value) {
  requireMatch(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,6})?Z$/.test(value)
    && Number.isFinite(Date.parse(value))
    && new Date(value).toISOString().slice(0, 19) === value.slice(0, 19), 'invalid UTC timestamp');
  return value;
}
// Preserve the attested microsecond order instead of rounding both events to milliseconds.
function utcOrder(value) {
  const date = utc(value);
  return date.slice(0, 19) + date.slice(20, -1).padEnd(6, '0');
}
function validFamily(row) {
  return row === null || (row && Number.isSafeInteger(row.samples) && row.samples > 0 &&
    Number.isSafeInteger(row.accepted) && row.accepted >= 0 && row.accepted <= row.samples &&
    Number.isFinite(row.qualityEma) && row.qualityEma >= 0 && row.qualityEma <= 1);
}
function projection(attrs) {
  return Object.fromEntries(fields.filter(key => Object.hasOwn(attrs, key)).map(key => [key, attrs[key]]));
}
function withoutDates(value) {
  return JSON.parse(JSON.stringify(value));
}
function checkManifest(m) {
  for (const id of [m.workspaceId, m.icpId, m.leadId, m.repairId, m.qgo.id, m.reply.id])
    requireMatch(uuid.test(id), 'invalid manifest identifier');
  requireMatch(m.qgo.id !== m.reply.id && /^source:[a-zA-Z0-9_-]{1,150}$/.test(m.queryFamily), 'invalid family or target pair');
  for (const fact of [m.qgo, m.reply]) {
    for (const key of ['occurredAt', 'recordedAt']) if (fact[key] !== null) utc(fact[key]);
  }
  requireMatch(sha.test(m.saasEvidenceSha256) && sha.test(m.snapshotSha256), 'frozen source evidence digests required');
  requireMatch(m.baseline?.attributes && Object.keys(m.baseline.attributes).every(k => fields.includes(k)) &&
    validFamily(m.baseline.family) && Array.isArray(m.timeline) && m.timeline.length >= 2, 'invalid baseline or timeline');
  requireMatch((m.baseline.unprovenFields ?? []).every(f => [...fields, 'query_family'].includes(f)), 'unknown isolated field');
  requireMatch(m.timeline.filter(x => x.kind === 'qgo').length === 1 &&
    m.timeline.filter(x => x.kind === 'reply').length === 1, 'timeline requires each target once');
}
async function loadTargets(tx, m) {
  const events = [];
  for (const [kind, prefix, type] of [
    ['qgo', 'qgo:promote:', 'opportunity_created'], ['reply', 'outcome:replied:', 'outreach_reply_positive'],
  ]) {
    const key = prefix + m[kind].id;
    const rows = await tx.$queryRaw`
      SELECT e.event_id AS "eventId", e.occurred_at AS "occurredAt", e.payload,
             (SELECT array_agg(m.id) FROM public.mem_run_episode m WHERE m.workspace_id=e.workspace_id
               AND m.source_event_id=e.event_id AND m.workflow_type='outreach_feedback') AS episodes,
             (SELECT array_agg(l.id) FROM public.lead_outcome l WHERE l.workspace_id=e.workspace_id
               AND l.lead_id=d.id AND right(l.note,length(${key}::text)+8)='eventId=' || ${key}) AS outcomes,
             c.name AS "companyName", c.id AS "companyId",
             (SELECT 'source:' || r.source_class FROM public.identity_link il
               JOIN public.raw_source_record r ON (r.workspace_id,r.id)=(il.workspace_id,il.raw_record_id)
               WHERE il.workspace_id=e.workspace_id AND il.canonical_type='company' AND il.canonical_id=c.id
               ORDER BY il.raw_record_id LIMIT 1) AS family
      FROM public.outbox_event e
      JOIN public.lead d ON d.workspace_id=e.workspace_id AND d.id=${m.leadId}::uuid AND d.icp_id=${m.icpId}::uuid
      JOIN public.canonical_company c ON c.workspace_id=d.workspace_id AND c.id=d.canonical_company_id
      WHERE e.workspace_id=${m.workspaceId}::uuid AND e.event_type='OutreachOutcomeRecorded'
        AND e.aggregate_type='ICP' AND e.aggregate_id=${m.icpId} AND e.schema_version=1
        AND e.privacy_classification='INTERNAL' AND e.payload->>'eventId'=${key} AND e.payload->>'eventType'=${type}
        AND e.payload->>'icpId'=${m.icpId} AND e.payload->>'leadId'=${m.leadId}
        AND e.payload->>'canonicalCompanyId'=c.id::text`;
    const [row] = rows;
    requireMatch(rows.length === 1 && row.episodes?.length === 1 && row.outcomes?.length === 1,
      'expected exactly one envelope, episode and lead outcome per fixed fact');
    requireMatch(row.family === m.queryFamily, 'historical family differs from current identity path');
    parseOutreachOutcomePayload(row.payload);
    events.push({ ...row, kind, businessKey: key, eventType: type });
  }
  return events;
}

// Replay twice in the attested original order: once to reproduce the observed
// value, once without the excluded inputs. No inverse operation exists for the
// capped examples or the previous-EMA recurrence.
function replay(m, events, excludeTargets) {
  let attrs = structuredClone(m.baseline.attributes);
  let family = structuredClone(m.baseline.family);
  const baseline = utcOrder(m.baseline.asOf);
  let last = baseline;
  for (const step of m.timeline) {
    const target = events.find(e => e.kind === step.kind);
    const at = target ? target.occurredAt.toISOString() : utc(step.at);
    const order = utcOrder(at);
    requireMatch(order >= last, 'timeline is not in original order');
    requireMatch(!target || order > baseline, 'baseline must precede both target events');
    last = order;
    if (target) {
      if (excludeTargets) continue;
      const p = target.payload;
      const feedback = {
        outcome: target.kind === 'qgo' ? 'booked_meeting' : 'replied_positive',
        domain: p.companyDomain ?? null, companyName: target.companyName, industry: p.industry ?? null,
        rejectionReason: null, note: null, exclusions: [], recordedAt: at,
      };
      attrs = applyFeedbackEvolutionToAttributes({ ...feedback, existingAttributes: attrs }).nextAttributes;
      attrs = applyOutreachOutcomeCalibrationToAttributes({ existingAttributes: attrs, eventId: target.businessKey,
        eventType: target.eventType, industry: p.industry, country: p.country, recordedAt: at }).nextAttributes;
      family = { samples: (family?.samples ?? 0) + 1, accepted: (family?.accepted ?? 0) + 1,
        qualityEma: FEEDBACK_EMA_ALPHA + (1 - FEEDBACK_EMA_ALPHA) * (family?.qualityEma ?? 1) };
    } else {
      requireMatch(sha.test(step.evidenceSha256), 'a replay step lacks frozen evidence');
      if (step.kind === 'verdict_recompute') {
        requireMatch(validFamily({ samples: step.samples, accepted: step.accepted, qualityEma: 0 }), 'invalid verdict counts');
        const rate = step.accepted / step.samples;
        family = { samples: step.samples, accepted: step.accepted,
          qualityEma: FEEDBACK_EMA_ALPHA * rate + (1 - FEEDBACK_EMA_ALPHA) * (family?.qualityEma ?? rate) };
      } else {
        requireMatch(step.kind === 'feedback' && ['rejected','replied_positive','booked_meeting','opt_out',
          'wrong_contact','bounced'].includes(step.input?.outcome), 'unknown historical observation');
        const fields = ['outcome', 'rejectionReason', 'domain', 'companyName', 'industry'];
        requireMatch(Object.keys(step.input).length === fields.length &&
          fields.every(key => Object.hasOwn(step.input, key) &&
            (step.input[key] === null || typeof step.input[key] === 'string')), 'invalid historical feedback fields');
        attrs = applyFeedbackEvolutionToAttributes({ ...step.input, existingAttributes: attrs,
          exclusions: [], note: null, recordedAt: at }).nextAttributes;
      }
    }
  }
  return { attributes: projection(attrs), family };
}
function effectivePlan(actual, reproduced, clean, unproven, events) {
  const attributes = {};
  const isolated = [];
  for (const key of fields) {
    // Absence and JSON null are distinct.
    const at = obj => Object.hasOwn(obj, key) ? [obj[key]] : [];
    if (unproven.includes(key) || documentHash(at(actual.attributes)) !== documentHash(at(reproduced.attributes))) {
      isolated.push(key);
      // Two merged examples can evict an older item. Keep identifiable rows
      // from a different company and time; the missing part remains unresolved.
      if (key === 'fit_positive_examples' && Array.isArray(actual.attributes[key]) &&
          events.every(event => event.payload.companyDomain)) {
        const kept = actual.attributes[key].filter(example => typeof example?.domain === 'string' &&
          Number.isFinite(Date.parse(example.recordedAt)) && events.every(event =>
            example.domain !== event.payload.companyDomain && Date.parse(example.recordedAt) !== event.occurredAt.getTime()));
        if (kept.length) attributes[key] = kept;
      }
    }
    else if (Object.hasOwn(clean.attributes, key)) attributes[key] = clean.attributes[key];
  }
  const matching = !unproven.includes('query_family') && documentHash(actual.family) === documentHash(reproduced.family);
  if (!matching) isolated.push('query_family');
  return { attributes, family: matching ? clean.family : null, isolated };
}
// Only active versions descended from an exact provenance reference are in
// scope. A manifest must supply a complete, independently frozen observation
// list before replacing a semantic stat; aggregate counts alone are ambiguous.
async function knowledgePlan(tx, workspaceId, references, evidence) {
  const affected = await tx.$queryRaw`
    WITH RECURSIVE linked(id) AS (
      SELECT s.id FROM public.mem_knowledge_stat s WHERE s.workspace_id=${workspaceId}::uuid
        AND EXISTS (SELECT 1 FROM jsonb_path_query(s.provenance,'strict $.** ? (@.type() == "string")') ref
          WHERE ref #>> '{}' IN (${Prisma.join(references)}))
      UNION
      SELECT s.id FROM public.mem_knowledge_stat s JOIN linked ON linked.id=s.supersedes_id
        WHERE s.workspace_id=${workspaceId}::uuid
    )
    SELECT s.id, s.scope_type AS "scopeType", s.scope_key AS "scopeKey", s.stat_key AS "statKey",
      s.successes, s.failures, s.valid_from AS "validFrom", s.valid_to AS "validTo",
      s.privacy_classification AS "privacyClassification", s.provenance
    FROM public.mem_knowledge_stat s JOIN linked USING(id)
    WHERE s.workspace_id=${workspaceId}::uuid AND (s.valid_to IS NULL OR s.valid_to > transaction_timestamp())
    ORDER BY s.id`;
  requireMatch(Array.isArray(evidence) && evidence.length === affected.length, 'dependent knowledge versions require clean evidence');
  return affected.map(row => {
    const proof = evidence.find(k => k.id === row.id);
    requireMatch(proof && sha.test(proof.evidenceSha256) && Array.isArray(proof.observations), 'missing knowledge evidence');
    const seen = new Set();
    let successes = 0, failures = 0, cleanSuccesses = 0, cleanFailures = 0, excluded = 0;
    for (const item of proof.observations) {
      requireMatch((uuid.test(item.sourceRef) || references.includes(item.sourceRef)) && !seen.has(item.sourceRef) &&
        Number.isSafeInteger(item.successes) && item.successes >= 0 &&
        Number.isSafeInteger(item.failures) && item.failures >= 0, 'invalid knowledge observation');
      seen.add(item.sourceRef);
      successes += item.successes;
      failures += item.failures;
      if (references.includes(item.sourceRef)) excluded++;
      else { cleanSuccesses += item.successes; cleanFailures += item.failures; }
    }
    requireMatch(successes === row.successes && failures === row.failures && excluded > 0, 'knowledge history mismatch');
    return { row, cleanSuccesses, cleanFailures, evidenceSha256: proof.evidenceSha256 };
  });
}
async function replaceKnowledgeVersions(tx, m, versions) {
  const [clock] = await tx.$queryRaw`SELECT transaction_timestamp()::timestamp(3) AS at`;
  for (const { row, cleanSuccesses, cleanFailures, evidenceSha256 } of versions) {
    requireMatch(row.validFrom < clock.at, 'future knowledge version needs separate review');
    const closed = await tx.memKnowledgeStat.updateMany({
      where: { workspaceId: m.workspaceId, id: row.id, validFrom: row.validFrom, validTo: row.validTo },
      data: { validTo: clock.at },
    });
    requireMatch(closed.count === 1, 'knowledge version changed');
    if (cleanSuccesses + cleanFailures > 0) {
      await tx.memKnowledgeStat.create({ data: { workspaceId: m.workspaceId, scopeType: row.scopeType,
        scopeKey: row.scopeKey, statKey: row.statKey, successes: cleanSuccesses, failures: cleanFailures,
        validFrom: clock.at, validTo: row.validTo, supersedesId: row.id, privacyClassification: row.privacyClassification,
        provenance: { repairId: m.repairId, evidenceSha256 } } });
    }
  }
}
async function repair(tx, m, suppliedDigest, apply) {
  if (!apply) await tx.$executeRaw`SET TRANSACTION READ ONLY`;
  await tx.$executeRaw`SET LOCAL lock_timeout='5s'`;
  await tx.$executeRaw`SET LOCAL statement_timeout='30s'`;
  const ws = m.workspaceId;
  await tx.$queryRaw`SELECT set_config('app.current_workspace_id', ${ws}, true)`;
  if (apply) {
    await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtextextended(${'acquisition-suppression-policy:'+ws},0))::text`;
    await tx.$queryRaw`SELECT id FROM public.icp_definition WHERE workspace_id=${ws}::uuid AND id=${m.icpId}::uuid FOR UPDATE`;
  }
  const scope = { workspaceId: ws, icpId: m.icpId };
  const previous = await tx.outreachLearningRepair.findUnique({
    where: { workspaceId_repairId: { workspaceId: ws, repairId: m.repairId } },
  });
  const digestFor = before => documentHash({ algorithm: 1, manifest: m, before });
  if (previous) {
    requireMatch(previous.inputDigest === digestFor(previous.beforeDigest) &&
      (!apply || previous.inputDigest === suppliedDigest), 'repair ID or digest conflict');
    return { status: 'already_applied', repairId: m.repairId, digest: previous.inputDigest,
      before: previous.beforeDigest, after: previous.afterDigest, version: previous.projectionVersion, isolated: previous.isolatedFields };
  }
  // A different batch must not replace a projection still frozen by an earlier repair.
  const isolation = await readLearningIsolation(tx, ws, m.icpId);
  requireMatch(!fields.some(field => isolation.profileFields.has(field)) && !isolation.queryFamilies.has(m.queryFamily),
    'overlapping learning projection is isolated; verified recovery required');
  const profile = await tx.icpDefinition.findFirst({ where: { workspaceId: ws, id: m.icpId },
    select: { version: true, companyAttributes: true } });
  requireMatch(profile && profile.companyAttributes && !Array.isArray(profile.companyAttributes), 'target profile missing or invalid');
  const events = await loadTargets(tx, m);
  const [eligibleTarget] = await tx.$queryRaw`
    SELECT NOT EXISTS (SELECT 1 FROM public.workspace_purge_receipt WHERE workspace_id=${ws}::uuid)
      AND NOT EXISTS (SELECT 1 FROM public.outreach_legacy_outcome_link
        WHERE workspace_id=${ws}::uuid AND business_key IN (${Prisma.join(events.map(e => e.businessKey))}))
      AND NOT EXISTS (SELECT 1 FROM public.outreach_outcome_receipt
        WHERE workspace_id=${ws}::uuid AND event_id IN (${Prisma.join(events.map(e => Prisma.sql`${e.eventId}::uuid`))}))
      AND NOT EXISTS (SELECT 1 FROM public.generic_operation_artifact_subject_tombstone
        WHERE workspace_id=${ws}::uuid AND subject_type='company' AND subject_id=${events[0].companyId}::uuid) AS allowed`;
  const active = await tx.discoveryRun.count({ where: { ...scope, completedAt: null,
    status: { notIn: ['FAILED','CANCELLED','COMPLETED','DONE','PARTIAL'] } } });
  requireMatch(active === 0, 'drain in-flight scoring for this profile before repair');
  requireMatch(eligibleTarget.allowed, 'target already registered, erased or purging');
  const references = events.flatMap(e => [e.eventId, e.businessKey, e.episodes[0], e.outcomes[0]]);
  const knowledge = await knowledgePlan(tx, ws, references, m.knowledge ?? []);
  const key = { ...scope, queryFamily: m.queryFamily };
  const family = await tx.icpQueryPerformance.findUnique({ where: { workspaceId_icpId_queryFamily: key },
    select: { samples: true, accepted: true, qualityEma: true } });
  const actual = { attributes: projection(profile.companyAttributes), family };
  const next = effectivePlan(actual, replay(m, events, false), replay(m, events, true), m.baseline.unprovenFields ?? [], events);
  const before = documentHash({ profile, events: withoutDates(events), knowledge: withoutDates(knowledge), family });
  const digest = digestFor(before);
  const result = { status: apply ? 'applied' : 'dry_run', repairId: m.repairId, digest, before,
    after: documentHash({ attributes: next.attributes, family: next.family, knowledge: knowledge.map(k => [k.row.id,k.cleanSuccesses,k.cleanFailures]) }), version: profile.version + 1, isolated: next.isolated };
  if (!apply) return { ...result, matched: { profiles: 1, envelopes: events.length,
    episodes: events.length, outcomes: events.length, knowledgeVersions: knowledge.length },
    previousVersion: profile.version, previousFamily: family, effectiveFamily: next.family };
  requireMatch(digest === suppliedDigest, 'dry-run digest mismatch; observed ' + digest + ', profile version ' + profile.version);
  await tx.outreachLearningRepair.create({ data: { ...scope, repairId: m.repairId, inputDigest: digest,
    projectionVersion: result.version, beforeDigest: before, afterDigest: result.after, beforeProjection: actual,
    isolatedFields: next.isolated, queryFamily: m.queryFamily } });
  for (const event of events) {
    const times = m[event.kind];
    // Preserve SaaS microseconds and unknown historical times.
    await tx.$executeRaw`INSERT INTO public.outreach_outcome_receipt
      (workspace_id,event_id,event_type,source_category,learning_state,lead_id,icp_id,buyer_company_id,
       source_contract_version,ingestion_kind,legacy_time_status,occurred_at,recorded_at,source_digest)
      VALUES (${ws}::uuid,${event.eventId}::uuid,${event.eventType},'test_or_demo','excluded_test',
        ${m.leadId}::uuid,${m.icpId}::uuid,${event.companyId}::uuid,1,'legacy_import',
        ${times.occurredAt && times.recordedAt ? 'known':'legacy_unknown'},${times.occurredAt}::timestamptz,
        ${times.recordedAt}::timestamptz,${Buffer.from(documentHash(event.payload),'hex')})`;
    await tx.outreachLegacyOutcomeLink.create({ data: { workspaceId: ws, outboxEventId: event.eventId,
      eventId: event.eventId, businessKey: event.businessKey, episodeId: event.episodes[0], leadOutcomeId: event.outcomes[0],
      repairId: m.repairId, sourceCategory: 'test_or_demo', decisionCode: 'excluded_test', eligible: false } });
  }
  const attrs = { ...profile.companyAttributes };
  for (const key of fields) delete attrs[key];
  Object.assign(attrs, next.attributes);
  const updated = await tx.icpDefinition.updateMany({ where: { workspaceId: ws, id: m.icpId, version: profile.version },
    data: { companyAttributes: attrs, version: { increment: 1 } } });
  requireMatch(updated.count === 1, 'profile version changed');
  if (next.family) {
    await tx.icpQueryPerformance.upsert({ where: { workspaceId_icpId_queryFamily: key },
      create: { ...key, ...next.family }, update: next.family });
  } else {
    await tx.icpQueryPerformance.deleteMany({ where: key });
  }
  await replaceKnowledgeVersions(tx, m, knowledge);
  const [counts] = await tx.$queryRaw`
    SELECT count(*)::int AS linked, count(r.id)::int AS receipts, count(m.id)::int AS episodes, count(o.id)::int AS outcomes,
      count(em.id)::int AS "effectiveEpisodes", count(eo.id)::int AS "effectiveOutcomes"
    FROM public.outreach_legacy_outcome_link l
    LEFT JOIN public.outreach_outcome_receipt r ON (r.workspace_id,r.event_id)=(l.workspace_id,l.event_id) AND r.learning_state='excluded_test'
    LEFT JOIN public.mem_run_episode m ON (m.workspace_id,m.id,m.source_event_id)=(l.workspace_id,l.episode_id,l.outbox_event_id)
    LEFT JOIN public.lead_outcome o ON (o.workspace_id,o.id)=(l.workspace_id,l.lead_outcome_id) AND o.lead_id=${m.leadId}::uuid
    LEFT JOIN public.v_effective_outreach_episode em ON (em.workspace_id,em.id)=(l.workspace_id,l.episode_id)
    LEFT JOIN public.v_effective_lead_outcome eo ON (eo.workspace_id,eo.id)=(l.workspace_id,l.lead_outcome_id)
    WHERE l.workspace_id=${ws}::uuid AND l.repair_id=${m.repairId}::uuid`;
  requireMatch(counts.linked === 2 && counts.receipts === 2 && counts.episodes === 2 && counts.outcomes === 2 &&
    counts.effectiveEpisodes === 0 && counts.effectiveOutcomes === 0, 'pre-commit conservation mismatch');
  const finalProfile = await tx.icpDefinition.findFirstOrThrow({ where: { workspaceId: ws, id: m.icpId },
    select: { version: true, companyAttributes: true } });
  const finalFamily = await tx.icpQueryPerformance.findUnique({ where: { workspaceId_icpId_queryFamily: key },
    select: { samples: true, accepted: true, qualityEma: true } });
  requireMatch(finalProfile.version === result.version && documentHash(finalProfile.companyAttributes) === documentHash(attrs)
    && documentHash(finalFamily) === documentHash(next.family), 'pre-commit projection mismatch');
  return { ...result, counts };
}
async function main() {
  const [mode, file, expected, ...extra] = process.argv.slice(2);
  const apply = mode === '--apply';
  requireMatch((apply ? sha.test(expected) : mode === '--dry-run' && expected === undefined) && file && !extra.length,
    'usage: repair-outreach-learning.cjs --dry-run MANIFEST | --apply MANIFEST DRY_RUN_DIGEST');
  requireMatch(process.env.OUTREACH_REPAIR_DATABASE_URL, 'OUTREACH_REPAIR_DATABASE_URL required');
  const m = readPrivateManifest(file);
  checkManifest(m);
  const db = new PrismaClient({ datasourceUrl: process.env.OUTREACH_REPAIR_DATABASE_URL });
  try {
    const result = await db.$transaction(tx => repair(tx, m, expected, apply), { isolationLevel: 'Serializable', timeout: 45000 });
    console.log(JSON.stringify(result));
  } finally { await db.$disconnect(); }
}
main().catch(e => {
  console.error(e instanceof RepairError ? e.message : 'repair failed (' + (e.code ?? e.name) + ')');
  process.exitCode = 1;
});
