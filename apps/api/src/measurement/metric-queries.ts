/**
 * ch01 PR-03 + R01（A06/A07）：核心指标只读 SQL 定义（按目标 UTC 日计算）。
 *
 * 每条 SQL 返回行：{ stratum, numerator, denominator }——
 * stratum 是维度对象（jsonb），计数为整数；置信区间在 rollup.ts 用 Wilson
 * （严格 [0, 1] 比例）或参数化 Poisson bootstrap（密度 count_per_1000 / 比率型计数）计算。
 *
 * 三类窗口：
 *  - snapshot（T0 / T2）：窗口 = 目标日当天；`verified_at <= dayEnd` 避免历史日期读入未来验证事实。
 *  - rolling（T1-008 / T1-009，7 天）：窗口 = [dayStart-6d, dayEnd]。
 *  - cumulative（T1-011）：窗口 = [epoch, dayEnd]，截至目标日的全历史累计（与 7 日滚动拆开标识）。
 * T2-009 按实际验证时间分通道计算。T2-002/003/004 按邮箱事件统计，缺证不写入。
 */
import { REPRESENTATIVE_LEAD_SQL } from "../lead/lead-query-hygiene";
import { Prisma } from "@prisma/client";
import countryAliases from "./country-aliases.json";
import type { MetricValueKind } from "./rollup";

export type MetricCiMethod = "wilson" | "bootstrap" | "none";
export type MetricWindowMode = "snapshot" | "rolling" | "cumulative";

export interface MetricQueryDefinition {
  metricId: string;
  metricVersion: number;
  windowMode: MetricWindowMode;
  rollingDays?: number;
  valueKind: MetricValueKind;
  /** Multiplier applied to numerator/denominator (1000 for count_per_1000 density metrics; 1 otherwise). */
  scale?: number;
  ciMethod: MetricCiMethod;
  /** 登记但暂不可计算的原因；有值时运行器跳过且不执行 SQL。 */
  skipReason?: string;
  buildSql: (dayStart: Date, dayEnd: Date) => Prisma.Sql;
}

const EMAIL_OK = Prisma.sql`cp.type = 'email' and cp.status = 'VALID' and cp.catch_all = 'not_catch_all'
        and (cp.verification_method in ('smtp_rcpt', 'provider_reported', 'operator')
         or (cp.verification_method = 'third_party_api' and cp.verification_state = 'VALID'))
        and coalesce(cp.email_type, 'other') not in
            ('role', 'generic_sales', 'procurement', 'finance', 'support')`;

// PLUS 的线路和猜测来源限制不适用于独立的 T2-011 点级计数。
// 存量行来源可为空，已知为推测的来源或验证方式都不计入。
const PLUS_PHONE = Prisma.sql`cp.type = 'phone' and cp.status = 'VALID'
    and cp.phone_type in ('mobile', 'landline')
    and cp.source_type is distinct from 'pattern_guess'
    and cp.verification_method is distinct from 'pattern_guess'
    and cp.verification_state not in ('INVALID', 'CATCH_ALL_RISKY')`;

const COUNTRY_NORM = Prisma.sql`case
    when c.country is null or btrim(c.country) = '' then 'UNKNOWN'
    ${Prisma.join(
      Object.entries(countryAliases).map(
        ([code, aliases]) =>
          Prisma.sql`when upper(btrim(c.country)) in (${Prisma.join(aliases)}) then ${code}::text`,
      ),
      " ",
    )}
    else upper(btrim(c.country))
  end`;

/** Accounts where the given ICP lead exists (fit=match) — shared by T2 coverage queries. */
const matchAccounts = (dayEnd: Date) => Prisma.sql`
  select c.workspace_id, c.id cid, ${COUNTRY_NORM} country
  from canonical_company c
  where c.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
    and exists (
      select 1 from lead l
      where l.canonical_company_id = c.id and l.workspace_id = c.workspace_id
        and l.fit_verdict = 'match' and ${REPRESENTATIVE_LEAD_SQL} and l.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
    )`;

/** Accounts eligible for T0 VRIC & valid-personal-point metrics (deduplicated per company). */
const vricAccounts = (dayEnd: Date) => Prisma.sql`
  select distinct c.workspace_id, c.id cid
  from canonical_company c
  join lead l on l.canonical_company_id = c.id and l.workspace_id = c.workspace_id
  where l.fit_verdict = 'match' and ${REPRESENTATIVE_LEAD_SQL} and l.status <> 'REJECTED'
    and c.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
    and l.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
    and c.status in ('NEW', 'ENRICHED')`;

// Keep this CTE in sync with emailVerdicts in metrics-snapshot.mjs.
// The identity view is scoped to one statement. Never return keys or event details.
const emailVerdicts = (start: Date, end: Date) => Prisma.sql`
with bounds as (
  select (${start}::timestamptz at time zone 'UTC') - interval '29 days' as since, (${end}::timestamptz at time zone 'UTC') as cutoff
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
  where cp.type = 'email' and cp.created_at <= b.cutoff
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
`;

export interface MetricQueryRow {
  reason?: string | null;
  unverified?: number | null;
  stratum: Record<string, unknown>;
  numerator: number;
  denominator: number | null;
}

export const METRIC_QUERIES: readonly MetricQueryDefinition[] = [
  {
    metricId: "T0-001",
    metricVersion: 3,
    windowMode: "snapshot",
    valueKind: "density",
    scale: 1000,
    ciMethod: "bootstrap",
    buildSql: (_dayStart, dayEnd) => Prisma.sql`
      /* metric:T0-001 */
      with acc as (${vricAccounts(dayEnd)}),
      people as (
        select distinct ct.workspace_id, ct.dedupe_key
        from canonical_contact ct
        join acc a on a.cid = ct.company_id and a.workspace_id = ct.workspace_id
        join contact_point cp on cp.contact_id = ct.id and cp.workspace_id = ct.workspace_id
          and cp.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
          and ct.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
        where ${EMAIL_OK}
          and cp.verified_at >= (${dayEnd}::timestamptz AT TIME ZONE 'UTC') - interval '180 days'
          and cp.verified_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
      ),
      people_counts as (
        select workspace_id, count(*)::int as total_n
        from people
        group by 1
      ),
      account_counts as (
        select workspace_id, count(distinct cid)::int as denominator
        from acc
        group by 1
      )
      select jsonb_build_object('workspace_id', a.workspace_id::text) stratum,
             a.denominator,
             coalesce(c.total_n, 0)::int numerator
      from account_counts a
      left join people_counts c using (workspace_id)
      union all
      select jsonb_build_object('workspace_id', 'ALL') stratum,
             (select count(distinct cid)::int from acc) denominator,
             (select coalesce(sum(total_n), 0)::int from people_counts) numerator`,
  },
  {
    metricId: "T0-002",
    metricVersion: 3,
    windowMode: "snapshot",
    valueKind: "density",
    scale: 1000,
    ciMethod: "bootstrap",
    buildSql: (_dayStart, dayEnd) => Prisma.sql`
      /* metric:T0-002 */
      with acc as (${vricAccounts(dayEnd)}),
      people_points as (
        select ct.workspace_id, ct.dedupe_key,
               coalesce(${EMAIL_OK}
                 and cp.verified_at >= (${dayEnd}::timestamptz AT TIME ZONE 'UTC') - interval '180 days'
                 and cp.verified_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC'), false)
                 as has_email,
               coalesce(${PLUS_PHONE}
                 and cp.verified_at >= (${dayEnd}::timestamptz AT TIME ZONE 'UTC') - interval '90 days'
                 and cp.verified_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC'), false)
                 as has_phone
        from canonical_contact ct
        join acc a on a.cid = ct.company_id and a.workspace_id = ct.workspace_id
        join contact_point cp on cp.contact_id = ct.id and cp.workspace_id = ct.workspace_id
          and cp.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
          and ct.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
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
               count(*)::int as total_n,
               count(*) filter (where has_email and has_phone)::int as both_n,
               count(*) filter (where has_email and not has_phone)::int as email_only_n,
               count(*) filter (where has_phone and not has_email)::int as phone_only_n
        from people
        group by 1
      ),
      account_counts as (
        select workspace_id, count(distinct cid)::int as denominator from acc group by 1
      ),
      platform_counts as (
        select coalesce(sum(total_n), 0)::int total_n,
               coalesce(sum(email_only_n), 0)::int email_only_n,
               coalesce(sum(phone_only_n), 0)::int phone_only_n,
               coalesce(sum(both_n), 0)::int both_n
        from people_counts
      )
      select jsonb_build_object('workspace_id', a.workspace_id::text) stratum,
             a.denominator,
             coalesce(c.total_n, 0)::int numerator
      from account_counts a
      left join people_counts c using (workspace_id)
      union all
      select jsonb_build_object('workspace_id', a.workspace_id::text, 'channel', v.channel) stratum,
             a.denominator,
             coalesce(case v.channel
                        when 'email_only' then c.email_only_n
                        when 'phone_only' then c.phone_only_n
                        else c.both_n
                      end, 0)::int numerator
      from account_counts a
      cross join (values ('email_only'), ('phone_only'), ('both')) as v(channel)
      left join people_counts c using (workspace_id)
      union all
      select jsonb_build_object('workspace_id', 'ALL') stratum,
             (select count(distinct cid)::int from acc) denominator,
             (select total_n from platform_counts) numerator
      union all
      select jsonb_build_object('workspace_id', 'ALL', 'channel', v.channel) stratum,
             (select count(distinct cid)::int from acc) denominator,
             case v.channel
               when 'email_only' then (select email_only_n from platform_counts)
               when 'phone_only' then (select phone_only_n from platform_counts)
               else (select both_n from platform_counts)
             end numerator
      from (values ('email_only'), ('phone_only'), ('both')) as v(channel)`,
  },
  {
    metricId: "T0-003",
    metricVersion: 2,
    windowMode: "snapshot",
    valueKind: "proportion",
    ciMethod: "wilson",
    buildSql: (_dayStart, dayEnd) => Prisma.sql`
      /* metric:T0-003 */
      with acc as (${vricAccounts(dayEnd)}),
      covered as (
        select distinct a.workspace_id, a.cid
        from acc a
        join canonical_contact ct on ct.company_id = a.cid and ct.workspace_id = a.workspace_id
        join contact_point cp on cp.contact_id = ct.id and cp.workspace_id = ct.workspace_id
          and cp.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
          and ct.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
        where ${EMAIL_OK}
          and cp.verified_at >= (${dayEnd}::timestamptz AT TIME ZONE 'UTC') - interval '180 days'
          and cp.verified_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
      )
      select jsonb_build_object('workspace_id', a.workspace_id::text) stratum,
             count(*)::int denominator,
             count(cov.cid)::int numerator
      from acc a
      left join covered cov on cov.workspace_id = a.workspace_id and cov.cid = a.cid
      group by 1
      union all
      select jsonb_build_object('workspace_id', 'ALL') stratum,
             count(*)::int denominator,
             count(cov.cid)::int numerator
      from acc a
      left join covered cov on cov.workspace_id = a.workspace_id and cov.cid = a.cid`,
  },
  {
    metricId: "T0-004",
    metricVersion: 2,
    windowMode: "snapshot",
    valueKind: "proportion",
    ciMethod: "wilson",
    buildSql: (_dayStart, dayEnd) => Prisma.sql`
      /* metric:T0-004 */
      with acc as (${vricAccounts(dayEnd)}),
      covered as (
        select distinct a.workspace_id, a.cid
        from acc a
        join canonical_contact ct on ct.company_id = a.cid and ct.workspace_id = a.workspace_id
        join contact_point cp on cp.contact_id = ct.id and cp.workspace_id = ct.workspace_id
          and cp.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
          and ct.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
        where (
            coalesce(${EMAIL_OK}
              and cp.verified_at >= (${dayEnd}::timestamptz AT TIME ZONE 'UTC') - interval '180 days'
              and cp.verified_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC'), false)
            or coalesce(${PLUS_PHONE}
              and cp.verified_at >= (${dayEnd}::timestamptz AT TIME ZONE 'UTC') - interval '90 days'
              and cp.verified_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC'), false)
          )
      )
      select jsonb_build_object('workspace_id', a.workspace_id::text) stratum,
             count(*)::int denominator,
             count(cov.cid)::int numerator
      from acc a
      left join covered cov on cov.workspace_id = a.workspace_id and cov.cid = a.cid
      group by 1
      union all
      select jsonb_build_object('workspace_id', 'ALL') stratum,
             count(*)::int denominator,
             count(cov.cid)::int numerator
      from acc a
      left join covered cov on cov.workspace_id = a.workspace_id and cov.cid = a.cid`,
  },
  {
    // No action-bound authorization receipt exists in the daily source tables.
    // A present role or legal basis is a review input, never permission to send.
    metricId: "T0-005",
    metricVersion: 1,
    windowMode: "snapshot",
    valueKind: "count",
    ciMethod: "none",
    buildSql: (_dayStart, dayEnd) => Prisma.sql`
      /* metric:T0-005 */
      with acc as (${vricAccounts(dayEnd)}),
      candidate as (
        select a.workspace_id, ct.dedupe_key,
          exists (
            select 1 from lead l
            where l.workspace_id = a.workspace_id and l.canonical_company_id = a.cid
              and l.fit_verdict = 'match' and l.status <> 'REJECTED' and ${REPRESENTATIVE_LEAD_SQL}
              and l.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC') and l.queue in ('suppressed','sanctions_hold')
          ) or exists (
            select 1 from suppression_record sr
            where sr.workspace_id = a.workspace_id
              and sr.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC') and (sr.revoked_at is null or sr.revoked_at > (${dayEnd}::timestamptz AT TIME ZONE 'UTC'))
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
        where cp.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC') and ct.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC') and cp.verified_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
          and ((${EMAIL_OK} and cp.verified_at >= (${dayEnd}::timestamptz AT TIME ZONE 'UTC') - interval '180 days')
            or (${PLUS_PHONE} and cp.verified_at >= (${dayEnd}::timestamptz AT TIME ZONE 'UTC') - interval '90 days'))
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
      select jsonb_build_object('workspace_id', workspace_id::text, 'review_state', state) stratum,
             null::int denominator, n numerator from counts
      union all
      select jsonb_build_object('workspace_id', 'ALL', 'review_state', state) stratum,
             null::int denominator, sum(n)::int numerator from counts group by state`,
  },
  {
    metricId: "T1-008",
    metricVersion: 1,
    windowMode: "rolling",
    rollingDays: 7,
    valueKind: "proportion",
    ciMethod: "wilson",
    buildSql: (dayStart, dayEnd) => Prisma.sql`
      /* metric:T1-008 */
      select jsonb_build_object('provider_key', provider_key) stratum,
             count(*)::int denominator,
             count(*) filter (where ingest_status = 'ACCEPTED')::int numerator
      from raw_source_record
      where created_at >= (${dayStart}::timestamptz AT TIME ZONE 'UTC') - interval '6 days'
        and created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
      group by 1
      union all
      select jsonb_build_object('provider_key', 'ALL') stratum,
             count(*)::int denominator,
             count(*) filter (where ingest_status = 'ACCEPTED')::int numerator
      from raw_source_record
      where created_at >= (${dayStart}::timestamptz AT TIME ZONE 'UTC') - interval '6 days'
        and created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')`,
  },
  {
    metricId: "T1-011",
    metricVersion: 1,
    windowMode: "cumulative",
    valueKind: "proportion",
    ciMethod: "wilson",
    buildSql: (_dayStart, dayEnd) => Prisma.sql`
      /* metric:T1-011 */
      select jsonb_build_object('provider_key', provider_key) stratum,
             count(*)::int denominator,
             count(*) filter (where ingest_status = 'ACCEPTED')::int numerator
      from raw_source_record
      where created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
      group by 1
      union all
      select jsonb_build_object('provider_key', 'ALL') stratum,
             count(*)::int denominator,
             count(*) filter (where ingest_status = 'ACCEPTED')::int numerator
      from raw_source_record
      where created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')`,
  },
  {
    metricId: "T1-009",
    metricVersion: 2,
    windowMode: "rolling",
    rollingDays: 7,
    valueKind: "proportion",
    ciMethod: "none",
    buildSql: (dayStart, dayEnd) => Prisma.sql`
      /* metric:T1-009 */
      with reasons as (
        select provider_key, disposition_code
        from raw_source_record
        where disposition_code is not null
          and created_at >= (${dayStart}::timestamptz AT TIME ZONE 'UTC') - interval '6 days'
          and created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
      )
      select jsonb_build_object('disposition_code', disposition_code) stratum,
             (sum(count(*)) over ())::int denominator, count(*)::int numerator
      from reasons group by disposition_code
      union all
      select jsonb_build_object('disposition_code', disposition_code, 'provider_key', provider_key) stratum,
             (sum(count(*)) over (partition by provider_key))::int denominator, count(*)::int numerator
      from reasons group by provider_key, disposition_code`,
  },
  {
    metricId: "T2-001",
    metricVersion: 2,
    windowMode: "snapshot",
    valueKind: "proportion",
    ciMethod: "wilson",
    buildSql: (_dayStart, dayEnd) => Prisma.sql`
      /* metric:T2-001 */
      with co as (${matchAccounts(dayEnd)}),
      em as (
        select distinct ct.workspace_id, ct.company_id cid
        from contact_point cp
        join canonical_contact ct on ct.id = cp.contact_id and ct.workspace_id = cp.workspace_id
          and cp.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
          and ct.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
        where cp.type = 'email'
      )
      select jsonb_build_object('workspace_id', co.workspace_id::text, 'country', co.country) stratum,
             count(*)::int denominator,
             count(em.cid)::int numerator
      from co
      left join em on em.workspace_id = co.workspace_id and em.cid = co.cid
      group by 1
      union all
      select jsonb_build_object('workspace_id', 'ALL', 'country', 'ALL') stratum,
             count(*)::int denominator,
             count(em.cid)::int numerator
      from co
      left join em on em.workspace_id = co.workspace_id and em.cid = co.cid`,
  },
  {
    metricId: "T2-005",
    metricVersion: 2,
    windowMode: "snapshot",
    valueKind: "proportion",
    ciMethod: "wilson",
    buildSql: (_dayStart, dayEnd) => Prisma.sql`
      /* metric:T2-005 */
      with co as (${matchAccounts(dayEnd)}),
      ph as (
        select distinct ct.workspace_id, ct.company_id cid
        from contact_point cp
        join canonical_contact ct on ct.id = cp.contact_id and ct.workspace_id = cp.workspace_id
          and cp.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
          and ct.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
        where cp.type = 'phone'
      )
      select jsonb_build_object('workspace_id', co.workspace_id::text, 'country', co.country) stratum,
             count(*)::int denominator,
             count(ph.cid)::int numerator
      from co
      left join ph on ph.workspace_id = co.workspace_id and ph.cid = co.cid
      group by 1
      union all
      select jsonb_build_object('workspace_id', 'ALL', 'country', 'ALL') stratum,
             count(*)::int denominator,
             count(ph.cid)::int numerator
      from co
      left join ph on ph.workspace_id = co.workspace_id and ph.cid = co.cid`,
  },
  {
    metricId: "T2-007",
    metricVersion: 2,
    windowMode: "snapshot",
    valueKind: "proportion",
    ciMethod: "wilson",
    buildSql: (_dayStart, dayEnd) => Prisma.sql`
      /* metric:T2-007 */
      with co as (${matchAccounts(dayEnd)}),
      dm as (
        select distinct ct.workspace_id, ct.company_id cid
        from canonical_contact ct
        where ct.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
          and ct.seniority in ('c_level', 'vp', 'director', 'manager')
      )
      select jsonb_build_object('workspace_id', co.workspace_id::text, 'country', co.country) stratum,
             count(*)::int denominator,
             count(dm.cid)::int numerator
      from co
      left join dm on dm.workspace_id = co.workspace_id and dm.cid = co.cid
      group by 1
      union all
      select jsonb_build_object('workspace_id', 'ALL', 'country', 'ALL') stratum,
             count(*)::int denominator,
             count(dm.cid)::int numerator
      from co
      left join dm on dm.workspace_id = co.workspace_id and dm.cid = co.cid`,
  },
  {
    metricId: "T2-008",
    metricVersion: 2,
    windowMode: "snapshot",
    valueKind: "ratio_of_counts",
    scale: 1,
    ciMethod: "bootstrap",
    buildSql: (_dayStart, dayEnd) => Prisma.sql`
      /* metric:T2-008 */
      with co as (${matchAccounts(dayEnd)}),
      contacts as (
        select ct.workspace_id, ct.company_id cid, count(distinct ct.dedupe_key)::int n
        from canonical_contact ct
        where ct.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
        group by 1, 2
      )
      select jsonb_build_object('workspace_id', co.workspace_id::text, 'country', co.country) stratum,
             count(*)::int denominator,
             coalesce(sum(ct.n), 0)::int numerator
      from co
      left join contacts ct on ct.workspace_id = co.workspace_id and ct.cid = co.cid
      group by 1
      union all
      select jsonb_build_object('workspace_id', 'ALL', 'country', 'ALL') stratum,
             count(*)::int denominator,
             coalesce(sum(ct.n), 0)::int numerator
      from co
      left join contacts ct on ct.workspace_id = co.workspace_id and ct.cid = co.cid`,
  },
  {
    metricId: "T2-011",
    metricVersion: 1,
    windowMode: "snapshot",
    valueKind: "count",
    ciMethod: "none",
    buildSql: (_dayStart, dayEnd) => Prisma.sql`
      /* metric:T2-011 */
      with acc as (${vricAccounts(dayEnd)}),
      valid_points as (
        select distinct cp.workspace_id, cp.id as point_id, cp.type as channel
        from canonical_contact ct
        join acc a on a.cid = ct.company_id and a.workspace_id = ct.workspace_id
        join contact_point cp on cp.contact_id = ct.id and cp.workspace_id = ct.workspace_id
          and cp.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
          and ct.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
        where ct.seniority in ('c_level', 'vp', 'director', 'manager')
          and (
            coalesce(${EMAIL_OK}
              and cp.verified_at >= (${dayEnd}::timestamptz AT TIME ZONE 'UTC') - interval '180 days'
              and cp.verified_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC'), false)
            or coalesce(cp.type = 'phone' and cp.status = 'VALID'
              and cp.verified_at >= (${dayEnd}::timestamptz AT TIME ZONE 'UTC') - interval '90 days'
              and cp.verified_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC'), false)
          )
      ),
      workspaces as (
        select distinct workspace_id from acc
      ),
      point_counts as (
        select workspace_id,
               count(*)::int as total_n,
               count(*) filter (where channel = 'email')::int as email_n,
               count(*) filter (where channel = 'phone')::int as phone_n
        from valid_points
        group by 1
      )
      select jsonb_build_object('workspace_id', w.workspace_id::text) stratum,
             null::int denominator,
             coalesce(p.total_n, 0)::int numerator
      from workspaces w
      left join point_counts p using (workspace_id)
      union all
      select jsonb_build_object('workspace_id', w.workspace_id::text, 'channel', v.channel) stratum,
             null::int denominator,
             coalesce(case v.channel when 'email' then p.email_n else p.phone_n end, 0)::int numerator
      from workspaces w
      cross join (values ('email'), ('phone')) as v(channel)
      left join point_counts p using (workspace_id)
      union all
      select jsonb_build_object('workspace_id', 'ALL') stratum,
             null::int denominator,
             (select coalesce(sum(total_n), 0)::int from point_counts) numerator
      where exists (select 1 from acc)
      union all
      select jsonb_build_object('workspace_id', 'ALL', 'channel', v.channel) stratum,
             null::int denominator,
             case v.channel
               when 'email' then (select coalesce(sum(email_n), 0)::int from point_counts)
               else (select coalesce(sum(phone_n), 0)::int from point_counts)
             end numerator
      from (values ('email'), ('phone')) as v(channel)
      where exists (select 1 from acc)`,
  },
  {
    metricId: "T2-002",
    metricVersion: 2,
    windowMode: "rolling",
    rollingDays: 30,
    valueKind: "proportion",
    ciMethod: "wilson",
    buildSql: (start, end) => Prisma.sql`
      /* metric:T2-002 */
      ${emailVerdicts(start, end)}
      select jsonb_build_object('workspace_id', dim) stratum,
             case when reason is null then valid_n end numerator,
             case when reason is null then n end denominator,
             case when not missing_key then unverified end unverified, reason
      from results`,
  },
  {
    metricId: "T2-003",
    metricVersion: 2,
    windowMode: "rolling",
    rollingDays: 30,
    valueKind: "proportion",
    ciMethod: "wilson",
    buildSql: (start, end) => Prisma.sql`
      /* metric:T2-003 */
      ${emailVerdicts(start, end)}
      select jsonb_build_object('workspace_id', dim) stratum,
             case when reason is null then catch_n end numerator,
             case when reason is null then n end denominator,
             case when not missing_key then unverified end unverified, reason
      from results`,
  },
  {
    metricId: "T2-004",
    metricVersion: 2,
    windowMode: "rolling",
    rollingDays: 30,
    valueKind: "proportion",
    ciMethod: "wilson",
    buildSql: (start, end) => Prisma.sql`
      /* metric:T2-004 */
      ${emailVerdicts(start, end)}
      select jsonb_build_object('workspace_id', dim) stratum,
             case when reason is null then unknown_n end numerator,
             case when reason is null then n end denominator,
             case when not missing_key then unverified end unverified, reason
      from results`,
  },
  {
    metricId: "T2-009",
    metricVersion: 1,
    windowMode: "snapshot",
    valueKind: "proportion",
    ciMethod: "wilson",
    buildSql: (_dayStart, dayEnd) => Prisma.sql`
      /* metric:T2-009 */
      with cutoff as (select ${dayEnd}::timestamptz at time zone 'UTC' as at_utc)
      select jsonb_build_object(
               'workspace_id', coalesce(cp.workspace_id::text, 'ALL'),
               'channel', cp.type
             ) stratum,
             count(*) filter (where cp.verified_at >= cutoff.at_utc -
               case cp.type when 'email' then interval '180 days' else interval '90 days' end)::int numerator,
             count(*)::int denominator
      from contact_point cp cross join cutoff
      where cp.status = 'VALID' and cp.type in ('email', 'phone')
        and cp.created_at <= cutoff.at_utc
        and (cp.verified_at is null or cp.verified_at <= cutoff.at_utc)
      group by grouping sets ((cp.workspace_id, cp.type), (cp.type))`,
  },
];
