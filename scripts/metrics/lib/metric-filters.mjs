import aliasesByCountry from "../../../apps/api/src/measurement/country-aliases.json" with { type: "json" };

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
