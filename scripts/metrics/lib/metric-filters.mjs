import aliasesByCountry from "../../../apps/api/src/measurement/country-aliases.json" with { type: "json" };

// Static SQL fragments for the two standalone readers. Match the engine aliases
// in measurement/metric-queries.ts and lead/lead-query-hygiene.ts.
export const REPRESENTATIVE_LEAD_SQL = `(
  l.status IN ('QUALIFIED', 'CONTACTED', 'CONVERTED')
  OR l.fit_reasons #> '{buyerRepresentative,duplicate}' IS DISTINCT FROM 'true'::jsonb
)`;

// The separate funnel audit reports the technically verified phone upper
// bound. The T0 snapshots require quarterly calibration, which is unavailable.
export const PLUS_PHONE_SQL = `cp.type = 'phone' and cp.status = 'VALID'
    and cp.phone_type in ('mobile', 'landline')
    and cp.source_type is distinct from 'pattern_guess'
    and cp.verification_method is distinct from 'pattern_guess'
    and cp.verification_state not in ('INVALID', 'CATCH_ALL_RISKY')`;

// Keep in sync with vricPeople in measurement/metric-queries.ts.
// The caller supplies a single UTC cutoff in bounds. Only metric aggregates leave SQL.
export const VRIC_PEOPLE_SQL = `
  with delivery_holds as materialized (
    select distinct p.workspace_id, p.id as contact_point_id, p.contact_id
    from contact_point_verification_event e
    join contact_point p on p.workspace_id = e.workspace_id and p.id = e.contact_point_id
    cross join bounds b
    where p.type = 'email'
      and e.workspace_id in (select workspace_id from acc)
      and e.created_at between p.created_at and b.cutoff
      and e.provider_key = 'smtp_transport' and e.method = 'import'
      and ((e.verdict = 'invalid' and e.detail ~ '^bounce_event:hard_bounce(:|$)')
        or (e.verdict = 'blocked' and e.detail ~ '^bounce_event:complaint(:|$)'))
  ), email_identities as materialized (
    -- Scope the view's windows to affected workspaces and compute them once.
    select workspace_id, contact_point_id, email_key
    from public.measurement_email_identity_v1
    where exists (select 1 from delivery_holds)
      and workspace_id = any(array(select distinct workspace_id from delivery_holds))
      and email_key is not null
  ), held_email_keys as (
    select distinct i.workspace_id, i.email_key
    from delivery_holds h
    join email_identities i using (workspace_id, contact_point_id)
  ), held_contacts as (
    -- A direct delivery event still holds its contact when identity is unavailable.
    select workspace_id, contact_id from delivery_holds
    union
    select p.workspace_id, p.contact_id
    from held_email_keys k
    join email_identities i using (workspace_id, email_key)
    join contact_point p on p.workspace_id = i.workspace_id and p.id = i.contact_point_id
    cross join bounds b
    where p.created_at <= b.cutoff
  )
  select a.workspace_id, a.cid, ct.dedupe_key, email.basis_recorded,
    coalesce(ct.role_status = 'CONFIRMED'
      and ct.seniority in ('c_level','vp','director','manager')
      and nullif(btrim(ct.title),'') is not null and nullif(btrim(ct.department),'') is not null
      and nullif(btrim(ct.buying_role),'') is not null
      and ct.affiliation_status in ('CURRENT','CONCURRENT'), false) as role_evidence,
    h.contact_id is not null as personal_hold
  from acc a
  cross join bounds b
  join canonical_contact ct on ct.workspace_id = a.workspace_id and ct.company_id = a.cid
  -- Compare the pair together so a merge join cannot pair every row in a workspace.
  left join held_contacts h on array[h.workspace_id, h.contact_id] = array[ct.workspace_id, ct.id]
  cross join lateral (
    select bool_or(nullif(btrim(cp.legal_basis),'') is not null) as basis_recorded
    from contact_point cp
    where cp.workspace_id = ct.workspace_id and cp.contact_id = ct.id
      and cp.created_at <= b.cutoff and cp.verified_at between b.cutoff - interval '180 days' and b.cutoff
      and cp.type = 'email' and cp.status = 'VALID' and cp.catch_all = 'not_catch_all'
      and cp.verification_method in ('smtp_rcpt', 'provider_reported', 'operator', 'third_party_api')
      and coalesce(cp.email_type, 'other') not in ('role','generic_sales','procurement','finance','support')
      and cp.verification_state = 'VALID'
    having count(*) > 0
  ) email
  where ct.created_at <= b.cutoff
    and coalesce(ct.title, '') !~* '^[[:space:]]*switchboard[[:space:]]*$'
    and (
      coalesce(ct.title ~ '[^[:space:]]', false)
      or (ct.full_name ~ '[^[:space:]]'
        -- AES-GCM ciphertext has the same length as its plaintext payload. Empty names have no payload.
        and ct.full_name !~ '^enc:v2:[A-Za-z0-9_-]{1,32}:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]{22}==:$'
        and ct.full_name !~ '^enc:v1:[A-Za-z0-9+/]{38}==$'
        -- Legacy plaintext placeholder names follow contact-quality-filter.ts.
        and ct.full_name !~* (
          '^[[:space:]]*(公开联系点|公开总机|个人邮箱|公司邮箱|企业邮箱|通用邮箱|公开邮箱'
          || '|company[[:space:]]+switchboard|switchboard|public[[:space:]]+contact([[:space:]]+point)?'
          || '|general[[:space:]]+contact|(personal|company|corporate|generic)[[:space:]]+email)($|[[:space:](（:：-])'
        ))
    )`;

// Historical aliases aligned with discovery/vocab.ts and frame-registry jurisdictions.
// Keep unrecognised spellings visible for the source audit.
export const COUNTRY_ALIAS_GROUPS = Object.freeze(aliasesByCountry);
for (const [code, aliases] of Object.entries(COUNTRY_ALIAS_GROUPS)) {
  if (!/^[A-Z]{2}$/.test(code) || aliases.some((name) => !/^[\p{L} .-]+$/u.test(name))) {
    throw new Error("Invalid country alias in measurement catalog");
  }
  Object.freeze(aliases);
}

const COUNTRY_ALIAS_LOOKUP = new Map(
  Object.entries(COUNTRY_ALIAS_GROUPS).flatMap(([iso, aliases]) => [
    [iso, iso],
    ...aliases.map((alias) => [alias.toUpperCase(), iso]),
  ]),
);

/** Fold known country aliases to ISO 3166-1 alpha-2; preserve unrecognised spellings uppercase. */
export function normalizeCountryCode(value) {
  if (!value) return "";
  const key = String(value).trim().toUpperCase();
  if (!key) return "";
  return COUNTRY_ALIAS_LOOKUP.get(key) ?? key;
}

const COUNTRY_WHEN_CLAUSES = Object.entries(COUNTRY_ALIAS_GROUPS)
  .map(([iso, aliases]) => `    when upper(btrim(c.country)) in (${aliases.map((a) => `'${a}'`).join(", ")}) then '${iso}'`)
  .join("\n");

export const COUNTRY_SQL = `case
    when c.country is null or btrim(c.country) = '' then 'UNKNOWN'
${COUNTRY_WHEN_CLAUSES}
    else upper(btrim(c.country))
  end`;
