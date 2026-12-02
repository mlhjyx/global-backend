// Both acquisition paths store company facts. Keep bookkeeping-only legacy profiles
// from masking a published streaming role.
function record(value: unknown): Record<string, unknown> {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

export function storedCompanyProfile(attributes: Record<string, unknown>) {
  const legacy = record(attributes.website_profile);
  const stream = record(attributes.streaming_extraction);
  const streamingRole = stream.tradeRole ?? stream.trade_role;
  const useLegacyRole = typeof legacy.trade_role === 'string' && legacy.trade_role.trim().length > 0 &&
    (legacy.trade_role !== 'unknown' || !streamingRole);
  const confidence = streamingRole ? stream.tradeRoleConfidence ?? stream.trade_role_confidence : null;
  const streamBrands = Array.isArray(stream.carried_brands) && stream.carried_brands.length ? stream.carried_brands :
    (Array.isArray(stream.partnerBrands) ? stream.partnerBrands.map((name) => ({ name })) : []);
  return {
    ...legacy,
    trade_role: useLegacyRole ? legacy.trade_role : streamingRole,
    trade_role_confidence: useLegacyRole ? legacy.trade_role_confidence : confidence,
    own_manufacturing: legacy.own_manufacturing ?? stream.ownManufacturing,
    carries_chinese_brand: legacy.carries_chinese_brand ?? stream.carries_chinese_brand,
    carries_foreign_brand: legacy.carries_foreign_brand ?? stream.carries_foreign_brand,
    carried_brands: Array.isArray(legacy.carried_brands) && legacy.carried_brands.length ? legacy.carried_brands : streamBrands,
  };
}

export const STREAMING_PROFILE_FIELD = 'streaming_extraction.company_profile';

const ROLE_LABELS: Record<string, string> = {
  distributor: 'distributor', wholesaler: 'wholesaler', importer: 'importer',
  installer_epc: 'installation and engineering contractor', system_integrator: 'systems integrator',
  retailer: 'retailer', manufacturer: 'manufacturer', oem: 'original equipment manufacturer',
  service_provider: 'service provider',
};

/** Generate a description from the cited classification. Never republish scraped free text. */
export function describeCompanyRole(value: unknown): string | null {
  if (typeof value !== 'string' || !Object.hasOwn(ROLE_LABELS, value)) return null;
  const label = ROLE_LABELS[value];
  const article = /^[aeiou]/u.test(label) ? 'an' : 'a';
  return `The company operates as ${article} ${label}.`;
}
