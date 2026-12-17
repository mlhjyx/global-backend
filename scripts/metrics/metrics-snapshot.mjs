#!/usr/bin/env node
// metrics-snapshot — compute core dictionary metrics from the engine database
// and emit metric-observation/v1 rows (read-only).
//
//   node scripts/metrics/metrics-snapshot.mjs [--json] [--workspace <uuid>] [--as-of YYYY-MM-DD|ISO] [--out observations.json]
//
// Implemented metrics (aligned with apps/api/src/measurement/metric-queries.ts):
//   T0-001 v3 vric_1000_strict                (density count_per_1000, bootstrap CI, by workspace)
//   T0-002 v3 vric_1000_plus                  (density count_per_1000, bootstrap CI, by workspace + channel split)
//   T0-003 v2 vric_strict_account_coverage_rate (company coverage proportion [0, 1], Wilson CI)
//   T0-004 v2 vric_plus_account_coverage_rate   (company coverage proportion [0, 1], Wilson CI)
//   T0-005 v1 action_reach_review             (review counts only, no inferred consent)
//   T1-008 v1 source_accept_rate              (rolling 7d [dayStart-6d, dayEnd], Wilson CI, by provider)
//   T1-011 v1 source_accept_rate_cumulative   (cumulative <= dayEnd, Wilson CI, by provider — separate from 7d T1-008)
//   T1-009 v2 rejection_reason_distribution   (rolling 7d, by disposition_code)
//   T2-001 v2 email_coverage_rate             (by country, Wilson CI)
//   T2-005 v2 phone_fill_rate                 (by country, Wilson CI)
//   T2-007 v2 contact_role_coverage           (by country, Wilson CI)
//   T2-008 v2 contacts_per_matched_account    (ratio of counts, bootstrap CI, by country)
//   T2-011 v1 valid_personal_contact_points   (point-level count, by workspace + channel)
//
// T2-002/003/004 v2: rolling 30 UTC days, one decision per email episode.
// Empty denominators emit value=null, status="NO_DENOMINATOR" (never 0).
// contact_point.value is never selected.
import { utcDate } from "./lib/utc-date.mjs";
import { HIDDEN_SAMPLE, hideSample, sampleNote } from "./lib/sample-display.mjs";
import { createHash } from "node:crypto";
import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { COUNTRY_SQL, PLUS_PHONE_SQL, REPRESENTATIVE_LEAD_SQL } from "./lib/metric-filters.mjs";

import { createRng, quantile } from "./lib/prng.mjs";
import { assertUuid, parseArgs, queryRows, toInt, utcStamp, wilson } from "./lib/psql.mjs";

// Dictionary §1.7. ci.reps counts only valid draws after skipping zero denominators.
const BOOTSTRAP_DRAWS = 1_000;
const DAY_MS = 24 * 60 * 60 * 1000;
const DAY_ONLY_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

export const METRIC_SPECS = Object.freeze({
  "T0-001": { version: 3, valueKind: "density", scale: 1000, ciMethod: "bootstrap", windowType: "snapshot", dimensionKey: "workspace_id" },
  "T0-002": { version: 3, valueKind: "density", scale: 1000, ciMethod: "bootstrap", windowType: "snapshot", dimensionKey: "workspace_id" },
  "T0-003": { version: 2, valueKind: "proportion", scale: 1, ciMethod: "wilson", windowType: "snapshot", dimensionKey: "workspace_id" },
  "T0-004": { version: 2, valueKind: "proportion", scale: 1, ciMethod: "wilson", windowType: "snapshot", dimensionKey: "workspace_id" },
  "T0-005": { version: 1, valueKind: "count", scale: 1, ciMethod: "none", windowType: "snapshot", dimensionKey: "workspace_id" },
  "T1-008": { version: 1, valueKind: "proportion", scale: 1, ciMethod: "wilson", windowType: "rolling", rollingDays: 7, dimensionKey: "provider_key" },
  "T1-011": { version: 1, valueKind: "proportion", scale: 1, ciMethod: "wilson", windowType: "cumulative", dimensionKey: "provider_key" },
  "T1-009": { version: 2, valueKind: "proportion", scale: 1, ciMethod: "none", windowType: "rolling", rollingDays: 7, dimensionKey: "disposition_code" },
  "T2-002": { version: 2, valueKind: "proportion", scale: 1, ciMethod: "wilson", windowType: "rolling", rollingDays: 30, dimensionKey: "workspace_id" },
  "T2-003": { version: 2, valueKind: "proportion", scale: 1, ciMethod: "wilson", windowType: "rolling", rollingDays: 30, dimensionKey: "workspace_id" },
  "T2-004": { version: 2, valueKind: "proportion", scale: 1, ciMethod: "wilson", windowType: "rolling", rollingDays: 30, dimensionKey: "workspace_id" },
  "T2-001": { version: 2, valueKind: "proportion", scale: 1, ciMethod: "wilson", windowType: "snapshot", dimensionKey: "country" },
  "T2-005": { version: 2, valueKind: "proportion", scale: 1, ciMethod: "wilson", windowType: "snapshot", dimensionKey: "country" },
  "T2-007": { version: 2, valueKind: "proportion", scale: 1, ciMethod: "wilson", windowType: "snapshot", dimensionKey: "country" },
  "T2-008": { version: 2, valueKind: "ratio_of_counts", scale: 1, ciMethod: "bootstrap", windowType: "snapshot", dimensionKey: "country" },
  "T2-009": { version: 1, valueKind: "proportion", scale: 1, ciMethod: "wilson", windowType: "snapshot", dimensionKey: "workspace_id" },
  "T2-011": { version: 1, valueKind: "count", scale: 1, ciMethod: "none", windowType: "snapshot", dimensionKey: "workspace_id" },
});

const EMAIL_OK_SQL = `cp.type = 'email' and cp.status = 'VALID' and cp.catch_all = 'not_catch_all'
    and (cp.verification_method in ('smtp_rcpt', 'provider_reported', 'operator')
         or (cp.verification_method = 'third_party_api' and cp.verification_state = 'VALID'))
    and coalesce(cp.email_type,'other') not in ('role','generic_sales','procurement','finance','support')`;

function scopeClause(workspace, alias = "c") {
  return workspace ? `and ${alias}.workspace_id = '${assertUuid(workspace, "workspace")}'` : "";
}

/** Resolve --as-of into validated UTC ISO boundaries for snapshot/rolling/cumulative queries. */
export function resolveAsOfWindow(asOf = null) {
  let dayStart;
  let dayEnd;
  if (asOf === null || asOf === undefined || asOf === "") {
    const now = new Date();
    dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    dayEnd = now;
  } else if (typeof asOf === "string" && DAY_ONLY_PATTERN.test(asOf)) {
    dayStart = new Date(`${asOf}T00:00:00.000Z`);
    if (Number.isNaN(dayStart.getTime()) || !dayStart.toISOString().startsWith(asOf)) {
      throw new Error(`--as-of invalid date: ${asOf}`);
    }
    dayEnd = new Date(dayStart.getTime() + DAY_MS - 1);
  } else {
    const parsed = utcDate(asOf);
    if (!parsed) {
      throw new Error(`--as-of invalid ISO timestamp: ${asOf}`);
    }
    dayStart = new Date(Date.UTC(parsed.getUTCFullYear(), parsed.getUTCMonth(), parsed.getUTCDate()));
    dayEnd = parsed;
  }
  const rolling7Start = new Date(dayStart.getTime() - 6 * DAY_MS);
  return {
    dayStartIso: dayStart.toISOString(),
    dayEndIso: dayEnd.toISOString(),
    rolling30StartIso: new Date(dayStart.getTime() - 29 * DAY_MS).toISOString(),
    rolling7StartIso: rolling7Start.toISOString(),
  };
}

function matchAccountsCte(workspace, win) {
  return `select c.workspace_id, c.id cid, ${COUNTRY_SQL} country
  from canonical_company c
  where c.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
    and exists (
      select 1 from lead l
      where l.canonical_company_id = c.id and l.workspace_id = c.workspace_id
        and l.fit_verdict = 'match' and ${REPRESENTATIVE_LEAD_SQL} and l.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
    ) ${scopeClause(workspace)}`;
}

function vricAccCte(workspace, win) {
  return `select distinct c.workspace_id, c.id cid
  from canonical_company c
  join lead l on l.canonical_company_id = c.id and l.workspace_id = c.workspace_id
  where l.fit_verdict = 'match' and ${REPRESENTATIVE_LEAD_SQL} and l.status <> 'REJECTED'
    and c.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
    and l.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
    and c.status in ('NEW', 'ENRICHED') ${scopeClause(workspace)}`;
}

// Each query returns rows: {"dim","channel","numerator","denominator"}.
// Keep in sync with emailVerdicts in metric-queries.ts. Only aggregate counts leave SQL.
function emailVerdicts(workspace, win, field) {
  return `
with bounds as (
  select ('${win.rolling30StartIso}'::timestamptz at time zone 'UTC') as since, ('${win.dayEndIso}'::timestamptz at time zone 'UTC') as cutoff
), identities as (
  select workspace_id, contact_point_id,
         case when count(*) = 1 then min(nullif(btrim(email_key), '')) end email_key
  from public.measurement_email_identity_v1
  group by 1, 2
), points as (
  select cp.workspace_id, cp.id, i.email_key, cp.created_at,
         coalesce(cp.email_type in ('role','generic_sales','procurement','finance','support'), false) is_role
  from contact_point cp cross join bounds b
  left join identities i on i.workspace_id = cp.workspace_id and i.contact_point_id = cp.id
  where cp.type = 'email' and cp.created_at <= b.cutoff ${scopeClause(workspace, "cp")}
), addresses as (
  select workspace_id, email_key, bool_or(is_role) is_role
  from points group by 1, 2
), events as (
  select p.workspace_id, p.email_key, e.created_at, e.attempt_no, e.id, e.verdict, e.catch_all,
         substring(e.detail from ';resolved=(VALID|INVALID|CATCH_ALL_RISKY|UNKNOWN)/') resolved,
         (e.provider_key = 'smtp_transport' and e.method = 'import' and e.verdict = 'invalid'
           and coalesce(e.detail ~ '^bounce_event:hard_bounce(:|$)', false)) hard_bounce
  from points p join contact_point_verification_event e
    on e.workspace_id = p.workspace_id and e.contact_point_id = p.id
  cross join bounds b
  where e.created_at between greatest(p.created_at, b.since) and b.cutoff
    and ((e.method in ('smtp_rcpt','third_party_api','operator') and e.verdict <> 'blocked')
         or (e.provider_key = 'smtp_transport' and e.method = 'import' and e.verdict = 'invalid'
             and e.detail ~ '^bounce_event:hard_bounce(:|$)'))
), attempts as (
  select *, case
    when resolved is not null then resolved
    when verdict = 'valid' and catch_all = 'not_catch_all' then 'VALID'
    when verdict = 'invalid' then 'INVALID'
    when verdict = 'catch_all' then 'CATCH_ALL_RISKY'
    when verdict = 'unknown' then 'UNKNOWN'
  end state
  from events where not hard_bounce
), ordered as (
  select *, lag(created_at) over (partition by workspace_id, email_key order by created_at, id) prev
  from attempts
), sessions as (
  select *, sum(case when prev is null or created_at - prev > interval '7 days' then 1 else 0 end)
    over (partition by workspace_id, email_key order by created_at, id) episode
  from ordered
), latest as (
  select distinct on (workspace_id, email_key, episode) workspace_id, email_key, episode, state
  from sessions
  order by workspace_id, email_key, episode, (state is not null) desc, created_at desc,
           (resolved is not null) desc, attempt_no desc, id desc
), bounced as (
  select distinct workspace_id, email_key from events where hard_bounce
), samples as (
  select a.workspace_id, a.email_key, a.is_role, l.episode,
         case when b.email_key is not null then 'INVALID' else l.state end state
  from addresses a
  left join latest l using (workspace_id, email_key)
  left join bounced b using (workspace_id, email_key)
), totals as (
  select coalesce(workspace_id::text, 'ALL') dim,
         count(*) filter (where episode is not null)::int n,
         count(*) filter (where episode is null and email_key is not null)::int unverified,
         bool_or(email_key is null) missing_key,
         bool_or(episode is not null and state is null) missing_verdict,
         count(*) filter (where episode is not null and not is_role and state = 'VALID')::int valid_n,
         count(*) filter (where episode is not null and not is_role and state = 'CATCH_ALL_RISKY')::int catch_n,
         count(*) filter (where episode is not null and not is_role and state = 'UNKNOWN')::int unknown_n
  from samples group by grouping sets ((workspace_id), ())
), results as (
  select *, case when missing_key then 'INCOMPLETE_EMAIL_IDENTITY'
                 when missing_verdict then 'INCOMPLETE_EMAIL_VERDICTS'
                 when n = 0 then 'NO_ADJUDICATED_VERDICTS' end reason
  from totals
)
select dim, '' channel, case when reason is null then ${field} end numerator,
       case when reason is null then n end denominator,
       case when not missing_key then unverified end unverified, reason
from results`;
}

export const QUERIES = {
  "T0-001": (workspace, win = resolveAsOfWindow()) => `with acc as (
  ${vricAccCte(workspace, win)}
),
people as (
  select distinct ct.workspace_id, ct.dedupe_key
  from canonical_contact ct
  join acc a on a.cid = ct.company_id and a.workspace_id = ct.workspace_id
  join contact_point cp on cp.contact_id = ct.id and cp.workspace_id = ct.workspace_id
    and cp.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
    and ct.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
  where ${EMAIL_OK_SQL}
    and cp.verified_at >= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') - interval '180 days'
    and cp.verified_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
),
people_counts as (
  select workspace_id, count(*)::int total_n from people group by 1
),
account_counts as (
  select workspace_id, count(distinct cid)::int denominator from acc group by 1
)
select a.workspace_id::text dim,
       '' channel,
       coalesce(p.total_n, 0)::text numerator,
       a.denominator::text denominator
from account_counts a
left join people_counts p using (workspace_id)
union all
select 'ALL',
       '',
       (select coalesce(sum(total_n), 0) from people_counts)::text,
       (select count(distinct cid) from acc)::text`,

  "T0-002": (workspace, win = resolveAsOfWindow()) => `with acc as (
  ${vricAccCte(workspace, win)}
),
people_points as (
  select ct.workspace_id, ct.dedupe_key,
         coalesce(${EMAIL_OK_SQL}
           and cp.verified_at >= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') - interval '180 days'
           and cp.verified_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC'), false) as has_email,
         coalesce(${PLUS_PHONE_SQL}
           and cp.verified_at >= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') - interval '90 days'
           and cp.verified_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC'), false) as has_phone
  from canonical_contact ct
  join acc a on a.cid = ct.company_id and a.workspace_id = ct.workspace_id
  join contact_point cp on cp.contact_id = ct.id and cp.workspace_id = ct.workspace_id
    and cp.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
    and ct.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
),
people as (
  select workspace_id, dedupe_key,
         bool_or(has_email) as has_email,
         bool_or(has_phone) as has_phone
  from people_points
  group by 1, 2
  having bool_or(has_email) or bool_or(has_phone)
),
people_counts as (
  select workspace_id,
         count(*)::int total_n,
         count(*) filter (where has_email and not has_phone)::int email_only_n,
         count(*) filter (where has_phone and not has_email)::int phone_only_n,
         count(*) filter (where has_email and has_phone)::int both_n
  from people
  group by 1
),
account_counts as (
  select workspace_id, count(distinct cid)::int denominator from acc group by 1
),
platform_counts as (
  select coalesce(sum(total_n), 0)::int total_n,
         coalesce(sum(email_only_n), 0)::int email_only_n,
         coalesce(sum(phone_only_n), 0)::int phone_only_n,
         coalesce(sum(both_n), 0)::int both_n
  from people_counts
)
select a.workspace_id::text dim,
       '' channel,
       coalesce(p.total_n, 0)::text numerator,
       a.denominator::text denominator
from account_counts a
left join people_counts p using (workspace_id)
union all
select a.workspace_id::text,
       v.channel,
       coalesce(case v.channel
                  when 'email_only' then p.email_only_n
                  when 'phone_only' then p.phone_only_n
                  else p.both_n
                end, 0)::text,
       a.denominator::text
from account_counts a
cross join (values ('email_only'), ('phone_only'), ('both')) as v(channel)
left join people_counts p using (workspace_id)
union all
select 'ALL',
       '',
       (select total_n from platform_counts)::text,
       (select count(distinct cid) from acc)::text
union all
select 'ALL',
       v.channel,
       (case v.channel
          when 'email_only' then (select email_only_n from platform_counts)
          when 'phone_only' then (select phone_only_n from platform_counts)
          else (select both_n from platform_counts)
        end)::text,
       (select count(distinct cid) from acc)::text
from (values ('email_only'), ('phone_only'), ('both')) as v(channel)`,

  "T0-003": (workspace, win = resolveAsOfWindow()) => `with acc as (
  ${vricAccCte(workspace, win)}
),
covered as (
  select distinct a.workspace_id, a.cid
  from acc a
  join canonical_contact ct on ct.company_id = a.cid and ct.workspace_id = a.workspace_id
  join contact_point cp on cp.contact_id = ct.id and cp.workspace_id = ct.workspace_id
    and cp.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
    and ct.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
  where ${EMAIL_OK_SQL}
    and cp.verified_at >= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') - interval '180 days'
    and cp.verified_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
)
select a.workspace_id::text dim,
       '' channel,
       count(cov.cid)::text numerator,
       count(*)::text denominator
from acc a
left join covered cov on cov.workspace_id = a.workspace_id and cov.cid = a.cid
group by 1
union all
select 'ALL',
       '',
       count(cov.cid)::text,
       count(*)::text
from acc a
left join covered cov on cov.workspace_id = a.workspace_id and cov.cid = a.cid`,

  "T0-004": (workspace, win = resolveAsOfWindow()) => `with acc as (
  ${vricAccCte(workspace, win)}
),
covered as (
  select distinct a.workspace_id, a.cid
  from acc a
  join canonical_contact ct on ct.company_id = a.cid and ct.workspace_id = a.workspace_id
  join contact_point cp on cp.contact_id = ct.id and cp.workspace_id = ct.workspace_id
    and cp.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
    and ct.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
    and (
      coalesce(${EMAIL_OK_SQL}
        and cp.verified_at >= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') - interval '180 days'
        and cp.verified_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC'), false)
      or coalesce(${PLUS_PHONE_SQL}
        and cp.verified_at >= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') - interval '90 days'
        and cp.verified_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC'), false)
    )
)
select a.workspace_id::text dim,
       '' channel,
       count(cov.cid)::text numerator,
       count(*)::text denominator
from acc a
left join covered cov on cov.workspace_id = a.workspace_id and cov.cid = a.cid
group by 1
union all
select 'ALL',
       '',
       count(cov.cid)::text,
       count(*)::text
from acc a
left join covered cov on cov.workspace_id = a.workspace_id and cov.cid = a.cid`,

  "T0-005": (workspace, win = resolveAsOfWindow()) => `with acc as (${vricAccCte(workspace, win)}),
      candidate as (
        select a.workspace_id, ct.dedupe_key,
          exists (
            select 1 from lead l
            where l.workspace_id = a.workspace_id and l.canonical_company_id = a.cid
              and l.fit_verdict = 'match' and l.status <> 'REJECTED' and ${REPRESENTATIVE_LEAD_SQL}
              and l.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') and l.queue in ('suppressed','sanctions_hold')
          ) or exists (
            select 1 from suppression_record sr
            where sr.workspace_id = a.workspace_id
              and sr.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') and (sr.revoked_at is null or sr.revoked_at > ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC'))
              and ((sr.type = 'domain' and sr.value = lower(btrim(c.domain)))
                or (sr.type = 'company_name' and sr.value = lower(btrim(c.name))))
          ) as held,
          coalesce(ct.role_status = 'CONFIRMED'
            and ct.seniority in ('c_level','vp','director','manager')
            and nullif(btrim(ct.title),'') is not null and nullif(btrim(ct.department),'') is not null
            and nullif(btrim(ct.buying_role),'') is not null
            and ct.affiliation_status in ('CURRENT','CONCURRENT'), false) as role_evidence,
          nullif(btrim(cp.legal_basis),'') is not null as basis_recorded
        from acc a
        join canonical_company c on c.workspace_id = a.workspace_id and c.id = a.cid
        join canonical_contact ct on ct.workspace_id = a.workspace_id and ct.company_id = a.cid
        join contact_point cp on cp.workspace_id = a.workspace_id and cp.contact_id = ct.id
        where cp.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') and ct.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') and cp.verified_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
          and ((${EMAIL_OK_SQL} and cp.verified_at >= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') - interval '180 days')
            or (${PLUS_PHONE_SQL} and cp.verified_at >= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') - interval '90 days'))
      ),
      people as (
        select workspace_id, dedupe_key,
          case when bool_or(held) then 'held'
               when not bool_or(role_evidence) then 'missing_role'
               when not bool_or(basis_recorded) then 'missing_basis'
               else 'pending_checks' end as review_state
        from candidate group by 1,2
      ),
      counts as (
        select a.workspace_id, v.state, count(p.dedupe_key)::int as n
        from (select distinct workspace_id from acc) a
        cross join (values ('held'), ('missing_role'), ('missing_basis'), ('pending_checks')) as v(state)
        left join people p on p.workspace_id = a.workspace_id and p.review_state = v.state
        group by 1,2
      )
      select workspace_id::text dim, state channel, n::text numerator, '' denominator from counts
      union all
      select 'ALL', state, sum(n)::text, '' from counts group by state`,

  // Rolling 7d [dayStart-6d, dayEnd] — matches apps/api/src/measurement/metric-queries.ts T1-008
  "T1-008": (workspace, win = resolveAsOfWindow()) => `select provider_key dim,
       '' channel,
       count(*) filter (where ingest_status = 'ACCEPTED')::text numerator,
       count(*)::text denominator
from raw_source_record r
where created_at >= ('${win.rolling7StartIso}'::timestamptz AT TIME ZONE 'UTC')
  and created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') ${scopeClause(workspace, "r")}
group by 1
union all
select 'ALL',
       '',
       count(*) filter (where ingest_status = 'ACCEPTED')::text,
       count(*)::text
from raw_source_record r
where created_at >= ('${win.rolling7StartIso}'::timestamptz AT TIME ZONE 'UTC')
  and created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') ${scopeClause(workspace, "r")}`,

  // Cumulative up to dayEnd — independent metric ID T1-011 (never conflated with rolling 7d T1-008)
  "T1-011": (workspace, win = resolveAsOfWindow()) => `select provider_key dim,
       '' channel,
       count(*) filter (where ingest_status = 'ACCEPTED')::text numerator,
       count(*)::text denominator
from raw_source_record r
where created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') ${scopeClause(workspace, "r")}
group by 1
union all
select 'ALL',
       '',
       count(*) filter (where ingest_status = 'ACCEPTED')::text,
       count(*)::text
from raw_source_record r
where created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') ${scopeClause(workspace, "r")}`,

  // Rolling 7d [dayStart-6d, dayEnd] — matches apps/api/src/measurement/metric-queries.ts T1-009
  "T1-009": (workspace, win = resolveAsOfWindow()) => `with reasons as (
  select provider_key, disposition_code
  from raw_source_record r
  where disposition_code is not null
    and created_at >= ('${win.rolling7StartIso}'::timestamptz AT TIME ZONE 'UTC')
    and created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') ${scopeClause(workspace, "r")}
)
select disposition_code dim, '' channel, count(*)::text numerator,
       (sum(count(*)) over ())::text denominator
from reasons group by disposition_code
union all
select disposition_code, provider_key, count(*)::text,
       (sum(count(*)) over (partition by provider_key))::text
from reasons group by provider_key, disposition_code`,

  "T2-002": (workspace, win = resolveAsOfWindow()) => emailVerdicts(workspace, win, "valid_n"),
  "T2-003": (workspace, win = resolveAsOfWindow()) => emailVerdicts(workspace, win, "catch_n"),
  "T2-004": (workspace, win = resolveAsOfWindow()) => emailVerdicts(workspace, win, "unknown_n"),
  "T2-001": (workspace, win = resolveAsOfWindow()) => `with co as (
  ${matchAccountsCte(workspace, win)}
),
em as (
  select distinct ct.workspace_id, ct.company_id cid
  from contact_point cp
  join canonical_contact ct on ct.id = cp.contact_id and ct.workspace_id = cp.workspace_id
    and cp.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
    and ct.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
  where cp.type = 'email'
)
select co.country dim,
       '' channel,
       count(*) filter (where em.cid is not null)::text numerator,
       count(*)::text denominator
from co
left join em on em.workspace_id = co.workspace_id and em.cid = co.cid
group by 1
union all
select 'ALL',
       '',
       count(*) filter (where em.cid is not null)::text,
       count(*)::text
from co
left join em on em.workspace_id = co.workspace_id and em.cid = co.cid`,

  "T2-005": (workspace, win = resolveAsOfWindow()) => `with co as (
  ${matchAccountsCte(workspace, win)}
),
ph as (
  select distinct ct.workspace_id, ct.company_id cid
  from contact_point cp
  join canonical_contact ct on ct.id = cp.contact_id and ct.workspace_id = cp.workspace_id
    and cp.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
    and ct.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
  where cp.type = 'phone'
)
select co.country dim,
       '' channel,
       count(*) filter (where ph.cid is not null)::text numerator,
       count(*)::text denominator
from co
left join ph on ph.workspace_id = co.workspace_id and ph.cid = co.cid
group by 1
union all
select 'ALL',
       '',
       count(*) filter (where ph.cid is not null)::text,
       count(*)::text
from co
left join ph on ph.workspace_id = co.workspace_id and ph.cid = co.cid`,

  "T2-007": (workspace, win = resolveAsOfWindow()) => `with co as (
  ${matchAccountsCte(workspace, win)}
),
dm as (
  select distinct ct.workspace_id, ct.company_id cid
  from canonical_contact ct
  where ct.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
    and ct.seniority in ('c_level','vp','director','manager')
)
select co.country dim,
       '' channel,
       count(*) filter (where dm.cid is not null)::text numerator,
       count(*)::text denominator
from co
left join dm on dm.workspace_id = co.workspace_id and dm.cid = co.cid
group by 1
union all
select 'ALL',
       '',
       count(*) filter (where dm.cid is not null)::text,
       count(*)::text
from co
left join dm on dm.workspace_id = co.workspace_id and dm.cid = co.cid`,

  "T2-008": (workspace, win = resolveAsOfWindow()) => `with co as (
  ${matchAccountsCte(workspace, win)}
),
contacts as (
  select ct.workspace_id, ct.company_id cid, count(distinct ct.dedupe_key) n
  from canonical_contact ct
  where ct.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
  group by 1, 2
)
select co.country dim,
       '' channel,
       coalesce(sum(ct.n), 0)::text numerator,
       count(*)::text denominator
from co
left join contacts ct on ct.workspace_id = co.workspace_id and ct.cid = co.cid
group by 1
union all
select 'ALL',
       '',
       coalesce(sum(ct.n), 0)::text,
       count(*)::text
from co
left join contacts ct on ct.workspace_id = co.workspace_id and ct.cid = co.cid`,

  "T2-009": (workspace, win = resolveAsOfWindow()) => `
with cutoff as (select '${win.dayEndIso}'::timestamptz at time zone 'UTC' as at_utc)
select coalesce(cp.workspace_id::text, 'ALL') dim, cp.type channel,
       (count(*) filter (where cp.verified_at >= cutoff.at_utc -
          case cp.type when 'email' then interval '180 days' else interval '90 days' end))::text numerator,
       count(*)::text denominator
from contact_point cp cross join cutoff
where cp.status = 'VALID' and cp.type in ('email','phone')
  and cp.created_at <= cutoff.at_utc
  and (cp.verified_at is null or cp.verified_at <= cutoff.at_utc)
  ${scopeClause(workspace, "cp")}
group by grouping sets ((cp.workspace_id, cp.type), (cp.type))`,

  "T2-011": (workspace, win = resolveAsOfWindow()) => `with acc as (
  ${vricAccCte(workspace, win)}
),
valid_points as (
  select distinct cp.workspace_id, cp.id as point_id, cp.type as channel
  from canonical_contact ct
  join acc a on a.cid = ct.company_id and a.workspace_id = ct.workspace_id
  join contact_point cp on cp.contact_id = ct.id and cp.workspace_id = ct.workspace_id
    and cp.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
    and ct.created_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC')
  where ct.seniority in ('c_level','vp','director','manager')
    and (
      coalesce(${EMAIL_OK_SQL}
        and cp.verified_at >= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') - interval '180 days'
        and cp.verified_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC'), false)
      or coalesce(cp.type = 'phone' and cp.status = 'VALID'
        and cp.verified_at >= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC') - interval '90 days'
        and cp.verified_at <= ('${win.dayEndIso}'::timestamptz AT TIME ZONE 'UTC'), false)
    )
),
workspaces as (
  select distinct workspace_id from acc
),
point_counts as (
  select workspace_id,
         count(*)::int total_n,
         count(*) filter (where channel = 'email')::int email_n,
         count(*) filter (where channel = 'phone')::int phone_n
  from valid_points
  group by 1
)
select w.workspace_id::text dim,
       '' channel,
       coalesce(p.total_n, 0)::text numerator,
       '' denominator
from workspaces w
left join point_counts p using (workspace_id)
union all
select w.workspace_id::text,
       v.channel,
       coalesce(case v.channel when 'email' then p.email_n else p.phone_n end, 0)::text,
       ''
from workspaces w
cross join (values ('email'), ('phone')) as v(channel)
left join point_counts p using (workspace_id)
union all
select 'ALL',
       '',
       (select coalesce(sum(total_n), 0) from point_counts)::text,
       ''
where exists (select 1 from acc)
union all
select 'ALL',
       v.channel,
       (case v.channel
          when 'email' then (select coalesce(sum(email_n), 0) from point_counts)
          else (select coalesce(sum(phone_n), 0) from point_counts)
        end)::text,
       ''
from (values ('email'), ('phone')) as v(channel)
where exists (select 1 from acc)`,
};

export const QUERY_METRICS = Object.freeze(Object.keys(QUERIES));

export const SKIPPED = Object.freeze([]);

function emailRows(metricId, rows, skipped, emailDiagnostics) {
  if (!/^T2-00[234]$/.test(metricId)) return rows;
  if (metricId === "T2-002") {
    for (const row of rows) {
      emailDiagnostics.push({ workspace: row.dim, reason: row.reason || null,
        unverified: row.unverified == null || row.unverified === "" ? null : toInt(row.unverified) });
    }
  }
  const measured = [];
  for (const row of rows) {
    if (row.reason) continue;
    if (row.denominator == null || row.denominator === "") continue;
    const denom = toInt(row.denominator);
    if (denom < 0) {
      throw new Error(`METRIC_INVALID_DENOMINATOR: ${metricId} (${row.dim}) negative denominator ${denom}`);
    }
    if (denom > 0 && row.numerator != null && row.numerator !== "") {
      measured.push(row);
    }
  }
  if (!measured.some((row) => row.dim === "ALL")) {
    skipped.push({ metricId, reason: rows.find((row) => row.dim === "ALL")?.reason || "NO_ADJUDICATED_VERDICTS",
      detail: "总体缺少完整邮箱身份或裁决，未验证另列" });
  }
  return measured;
}

/** Stable hash over the observation identity + counts (idempotency key). */
export function computationHash(metricId, version, stratumKey, numerator, denominator) {
  return createHash("sha256")
    .update(`${metricId}|${version}|${stratumKey}|${numerator}|${denominator === null ? "null" : denominator}`)
    .digest("hex");
}

function windowMetadata(spec, win) {
  if (spec.windowType === "rolling") {
    return { type: "rolling", days: spec.rollingDays ?? 7, start: spec.rollingDays === 30 ? win.rolling30StartIso : win.rolling7StartIso, end: win.dayEndIso };
  }
  if (spec.windowType === "cumulative") {
    return { type: "cumulative", start: "1970-01-01T00:00:00.000Z", end: win.dayEndIso, asOf: win.dayEndIso };
  }
  return { type: "snapshot", cadence: "daily", asOf: win.dayEndIso };
}

export function makeObservation({ metricId, dim, channel = "", numerator, denominator, window, seed }) {
  const spec = METRIC_SPECS[metricId];
  const version = spec.version;
  const secondaryKey = metricId === "T0-005" ? "review_state" : metricId === "T1-009" ? "provider_key" : "channel";
  const stratum = channel ? { [spec.dimensionKey]: dim, [secondaryKey]: channel } : { [spec.dimensionKey]: dim };
  const stratumKey = channel ? `${dim}:${channel}` : dim;
  const normalizedDenominator = spec.valueKind === "count" ? null : denominator;
  const base = {
    schemaVersion: "metric-observation/v1",
    metricId,
    metricVersion: version,
    valueKind: spec.valueKind,
    scale: spec.scale,
    stratum,
    window,
    numerator,
    denominator: normalizedDenominator,
    computedAt: utcStamp(),
    computationHash: computationHash(metricId, version, stratumKey, numerator, normalizedDenominator),
  };
  if (!Number.isSafeInteger(numerator) || numerator < 0) {
    throw new Error(
      `METRIC_INVALID_NUMERATOR: ${metricId} (${stratumKey}) numerator must be a non-negative safe integer, got ${numerator}`,
    );
  }
  if (spec.valueKind === "count") {
    return { ...base, value: numerator, ci: null, status: "OK" };
  }
  if (normalizedDenominator !== null && (!Number.isSafeInteger(normalizedDenominator) || normalizedDenominator < 0)) {
    throw new Error(
      `METRIC_INVALID_DENOMINATOR: ${metricId} (${stratumKey}) denominator must be a non-negative safe integer, got ${normalizedDenominator}`,
    );
  }
  if (!Number.isFinite(normalizedDenominator) || normalizedDenominator <= 0) {
    return { ...base, value: null, ci: null, status: "NO_DENOMINATOR" };
  }
  if (spec.valueKind === "proportion" && (numerator < 0 || numerator > normalizedDenominator)) {
    throw new Error(
      `METRIC_PROPORTION_OUT_OF_BOUNDS: ${metricId} (${stratumKey}) numerator ${numerator} exceeds denominator ${normalizedDenominator}`,
    );
  }
  const value = (numerator / normalizedDenominator) * spec.scale;
  if (spec.ciMethod === "bootstrap") {
    // Density (per 1,000 companies) or ratio of counts: Poisson-resample both counts,
    // allow values > 1 or > 1,000, and skip degenerate zero-denominator draws.
    const rng = createRng(seed, `${metricId}:${stratumKey}`);
    const values = [];
    for (let rep = 0; rep < BOOTSTRAP_DRAWS; rep += 1) {
      const numer = poissonCount(numerator, rng);
      const denom = poissonCount(normalizedDenominator, rng);
      if (denom === 0) continue;
      values.push((numer / denom) * spec.scale);
    }
    values.sort((left, right) => left - right);
    return {
      ...base,
      value,
      ci:
        values.length > 0
          ? {
              low: quantile(values, 0.025),
              high: quantile(values, 0.975),
              median: quantile(values, 0.5),
              iqr: quantile(values, 0.75) - quantile(values, 0.25),
              method: "bootstrap",
              reps: values.length,
            }
          : null,
      status: "OK",
    };
  }
  if (spec.ciMethod === "wilson") {
    const interval = wilson(numerator, normalizedDenominator);
    return {
      ...base,
      value,
      ci: interval ? { ...interval, method: "wilson" } : null,
      status: "OK",
    };
  }
  return {
    ...base,
    value,
    ci: null,
    status: "OK",
  };
}

// Small local Poisson draw (kept here so the snapshot stays dependency-free).
function poissonCount(lambda, rng) {
  if (lambda <= 0) return 0;
  if (lambda >= 30) {
    const u1 = Math.max(rng(), 1e-12);
    const u2 = rng();
    const normal = Math.sqrt(-2 * Math.log(u1)) * Math.cos(2 * Math.PI * u2);
    return Math.max(0, Math.round(lambda + Math.sqrt(lambda) * normal));
  }
  const limit = Math.exp(-lambda);
  let product = 1;
  let count = 0;
  do {
    count += 1;
    product *= rng();
  } while (product > limit);
  return count - 1;
}

function parseDenominator(spec, raw) {
  if (spec.valueKind === "count") return null;
  if (raw === null || raw === undefined || raw === "") return null;
  return toInt(raw);
}

// A late invalid stratum must not leave a publishable partial metric.
function appendMetricRows({ metricId, rows, window, seed, observations, skipped, emailDiagnostics }) {
  const pendingSkips = [];
  const diagnostics = [];
  const pending = emailRows(metricId, rows, pendingSkips, diagnostics).map((row) =>
    makeObservation({
      metricId,
      dim: row.dim,
      channel: row.channel ?? "",
      numerator: toInt(row.numerator),
      denominator: parseDenominator(METRIC_SPECS[metricId], row.denominator),
      window,
      seed,
    }),
  );
  for (const observation of pending) observations.push(observation);
  for (const diagnostic of diagnostics) emailDiagnostics.push(diagnostic);
  skipped.push(...pendingSkips);
}

export function collectSnapshot({ workspace = null, asOf = null, seed = "20261108" } = {}) {
  const win = resolveAsOfWindow(asOf);
  const observations = [];
  const failed = [];
  const skipped = [];
  const emailDiagnostics = [];
  for (const [metricId, sqlFactory] of Object.entries(QUERIES)) {
    const spec = METRIC_SPECS[metricId];
    const window = windowMetadata(spec, win);
    try {
      const rows = queryRows(sqlFactory(workspace, win), ["dim", "channel", "numerator", "denominator", "unverified", "reason"]);
      appendMetricRows({ metricId, rows, window, seed, observations, skipped, emailDiagnostics });
    } catch (error) {
      failed.push({
        metricId,
        metricVersion: spec.version,
        errorMessage: error instanceof Error ? error.message : String(error),
        failedAt: utcStamp(),
      });
    }
  }
  return {
    generatedAt: utcStamp(),
    asOf: win.dayEndIso,
    workspace,
    observations,
    skipped,
    emailDiagnostics,
    failed,
  };
}

/** Async variant allowing an injected read-only query runner (e.g. isolated PGlite verification). */
export async function collectSnapshotAsync({
  workspace = null,
  asOf = null,
  seed = "20261108",
  queryRowsAsync,
}) {
  const win = resolveAsOfWindow(asOf);
  const observations = [];
  const failed = [];
  const skipped = [];
  const emailDiagnostics = [];
  for (const [metricId, sqlFactory] of Object.entries(QUERIES)) {
    const spec = METRIC_SPECS[metricId];
    const window = windowMetadata(spec, win);
    try {
      const rows = await queryRowsAsync(sqlFactory(workspace, win));
      appendMetricRows({ metricId, rows, window, seed, observations, skipped, emailDiagnostics });
    } catch (error) {
      failed.push({
        metricId,
        metricVersion: spec.version,
        errorMessage: error instanceof Error ? error.message : String(error),
        failedAt: utcStamp(),
      });
    }
  }
  return {
    generatedAt: utcStamp(),
    asOf: win.dayEndIso,
    workspace,
    observations,
    skipped,
    emailDiagnostics,
    failed,
  };
}

function formatMetricValue(row, number) {
  if (row.valueKind === "density") return `${number.toFixed(1)}/1k`;
  if (row.valueKind === "ratio_of_counts") return number.toFixed(2);
  if (row.valueKind === "count") return String(Math.round(number));
  return `${(number * 100).toFixed(1)}%`;
}

export function renderMarkdown(snapshot) {
  const out = [];
  out.push("# 指标快照（只读）");
  out.push("");
  out.push(`> 生成时间：${snapshot.generatedAt}（UTC）；asOf：${snapshot.asOf ?? snapshot.generatedAt}；workspace 过滤：${snapshot.workspace ?? "全库"}`);
  out.push("> 观测形状 = `metric-observation/v1`（区分密度 count_per_1000、比例 [0,1]、计数与空分母 NO_DENOMINATOR；T1-008 为 7 日滚动，T1-011 为全历史累计）。");
  out.push("");
  out.push("| 指标 | 窗口 | 维度 | 分子/分母 | 值 | 95% CI | 状态 |");
  out.push("| --- | --- | --- | --- | --- | --- | --- |");
  for (const row of snapshot.observations) {
    const value = row.value === null ? "—" : formatMetricValue(row, row.value);
    const ci =
      !sampleNote(row) && row.ci && row.ci.low !== undefined && row.ci.high !== undefined
        ? `[${formatMetricValue(row, row.ci.low)}, ${formatMetricValue(row, row.ci.high)}]`
        : "—";
    const winLabel = row.window?.type === "rolling" ? `rolling ${row.window.days}d` : row.window?.type ?? "snapshot";
    const dim = Object.entries(row.stratum)
      .map(([k, v]) => (k === "channel" ? `channel=${v}` : String(v)))
      .join(" · ");
    if (hideSample(row)) {
      out.push(`| ${row.metricId} v${row.metricVersion} | ${winLabel} | ${dim} | — | — | — | ${HIDDEN_SAMPLE} |`);
      continue;
    }
    const counts = row.denominator === null ? `${row.numerator}` : `${row.numerator}/${row.denominator}`;
    out.push(
      `| ${row.metricId} v${row.metricVersion} | ${winLabel} | ${dim} | ${counts} | ${value} | ${ci} | ${row.status}${sampleNote(row)} |`,
    );
  }
  out.push("");
  for (const row of snapshot.emailDiagnostics) {
    out.push(`- ${row.workspace} 近 30 日未尝试邮箱：${row.unverified ?? "不可测"}（单列，不计 UNKNOWN）${row.reason ?? ""}`);
  }
  if (snapshot.failed && snapshot.failed.length > 0) {
    out.push("## 失败的指标（单项定位，不沿用旧值）");
    out.push("");
    out.push("| 指标 | 时间 | 错误 |");
    out.push("| --- | --- | --- |");
    for (const row of snapshot.failed) {
      out.push(`| ${row.metricId} v${row.metricVersion} | ${row.failedAt} | ${row.errorMessage} |`);
    }
    out.push("");
  }
  out.push("## 跳过的指标（不下结论）");
  out.push("");
  out.push("| 指标 | 原因 | 说明 |");
  out.push("| --- | --- | --- |");
  for (const row of snapshot.skipped) out.push(`| ${row.metricId} | ${row.reason} | ${row.detail} |`);
  return out.join("\n");
}

function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help) {
    console.log("usage: node scripts/metrics/metrics-snapshot.mjs [--json] [--workspace <uuid>] [--as-of <YYYY-MM-DD|ISO>] [--out <file>]");
    return;
  }
  const workspace = flags.workspace ? assertUuid(flags.workspace, "--workspace") : null;
  const snapshot = collectSnapshot({ workspace, asOf: flags["as-of"] ?? null });
  if (flags.out) writeFileSync(flags.out, `${JSON.stringify(snapshot, null, 2)}\n`);
  console.log(flags.json ? JSON.stringify(snapshot, null, 2) : renderMarkdown(snapshot));
  if (snapshot.failed.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
