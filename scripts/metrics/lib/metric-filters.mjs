// Static SQL fragments for the two standalone readers. Match the engine aliases
// in measurement/metric-queries.ts and lead/lead-query-hygiene.ts.
export const REPRESENTATIVE_LEAD_SQL = `(
  l.status IN ('QUALIFIED', 'CONTACTED', 'CONVERTED')
  OR l.fit_reasons #> '{buyerRepresentative,duplicate}' IS DISTINCT FROM 'true'::jsonb
)`;

// A VALID legacy record can have no source or method. Either known guess
// marker or an explicit negative verdict disqualifies it from PLUS.
export const PLUS_PHONE_SQL = `cp.type = 'phone' and cp.status = 'VALID'
    and cp.phone_type in ('mobile', 'landline')
    and cp.source_type is distinct from 'pattern_guess'
    and cp.verification_method is distinct from 'pattern_guess'
    and cp.verification_state not in ('INVALID', 'CATCH_ALL_RISKY')`;

// Historical aliases confirmed in discovery/vocab.ts and company-normalization.ts.
// Keep unrecognised spellings visible for the source audit.
export const COUNTRY_SQL = `case
    when c.country is null or btrim(c.country) = '' then 'UNKNOWN'
    when upper(btrim(c.country)) in ('德国', 'DEUTSCHLAND', 'GERMANY', 'DEU') then 'DE'
    when upper(btrim(c.country)) in ('法国', 'FRANCE', 'FRA') then 'FR'
    when upper(btrim(c.country)) in ('美国', 'UNITED STATES', 'USA') then 'US'
    when upper(btrim(c.country)) in ('中国', 'CHINA', 'CHN') then 'CN'
    else upper(btrim(c.country))
  end`;
