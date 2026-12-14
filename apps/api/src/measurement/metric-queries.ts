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
 * T2-009 按实际验证时间分通道计算。T2-002 未接入裁决分母，运行结果显式 skipped。
 */
import { REPRESENTATIVE_LEAD_SQL } from "../lead/lead-query-hygiene";
import { Prisma } from "@prisma/client";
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

const COUNTRY_NORM = Prisma.sql`case
      when c.country is null or btrim(c.country) = '' then 'UNKNOWN'
      when btrim(c.country) in ('德国', 'Deutschland', 'GERMANY', 'Germany') then 'DE'
      when btrim(c.country) ~ '^[A-Za-z]{2}$' then upper(btrim(c.country))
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

export interface MetricQueryRow {
  stratum: Record<string, unknown>;
  numerator: number;
  denominator: number | null;
}

export const METRIC_QUERIES: readonly MetricQueryDefinition[] = [
  {
    metricId: "T0-001",
    metricVersion: 2,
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
          and ct.seniority in ('c_level', 'vp', 'director', 'manager')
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
    metricVersion: 2,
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
               coalesce(cp.type = 'phone' and cp.status = 'VALID'
                 and cp.verified_at >= (${dayEnd}::timestamptz AT TIME ZONE 'UTC') - interval '90 days'
                 and cp.verified_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC'), false)
                 as has_phone
        from canonical_contact ct
        join acc a on a.cid = ct.company_id and a.workspace_id = ct.workspace_id
        join contact_point cp on cp.contact_id = ct.id and cp.workspace_id = ct.workspace_id
          and cp.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
          and ct.created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
        where ct.seniority in ('c_level', 'vp', 'director', 'manager')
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
    metricVersion: 1,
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
          and ct.seniority in ('c_level', 'vp', 'director', 'manager')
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
    metricVersion: 1,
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
        where ct.seniority in ('c_level', 'vp', 'director', 'manager')
          and (
            coalesce(${EMAIL_OK}
              and cp.verified_at >= (${dayEnd}::timestamptz AT TIME ZONE 'UTC') - interval '180 days'
              and cp.verified_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC'), false)
            or coalesce(cp.type = 'phone' and cp.status = 'VALID'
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
    metricVersion: 1,
    windowMode: "rolling",
    rollingDays: 7,
    valueKind: "proportion",
    ciMethod: "none",
    buildSql: (dayStart, dayEnd) => Prisma.sql`
      /* metric:T1-009 */
      select jsonb_build_object('disposition_code', disposition_code) stratum,
             (select count(*)::int from raw_source_record
              where disposition_code is not null
                and created_at >= (${dayStart}::timestamptz AT TIME ZONE 'UTC') - interval '6 days'
                and created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')) denominator,
             count(*)::int numerator
      from raw_source_record
      where disposition_code is not null
        and created_at >= (${dayStart}::timestamptz AT TIME ZONE 'UTC') - interval '6 days'
        and created_at <= (${dayEnd}::timestamptz AT TIME ZONE 'UTC')
      group by disposition_code`,
  },
  {
    metricId: "T2-001",
    metricVersion: 1,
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
    metricVersion: 1,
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
    metricVersion: 1,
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
    metricVersion: 1,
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
    metricVersion: 1,
    windowMode: "snapshot",
    valueKind: "proportion",
    ciMethod: "wilson",
    skipReason: "NO_ADJUDICATED_VERDICTS",
    buildSql: () => Prisma.sql`select null::jsonb stratum, 0::int numerator, 0::int denominator where false`,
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
