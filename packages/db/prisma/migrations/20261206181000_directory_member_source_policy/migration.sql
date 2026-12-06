-- S6 ⑧ owner decision (2026-12-06): the 36 reviewed association directories in
-- ASSOCIATION_DIRECTORY_CATALOG may supply member personal data for enrichment.
-- The generic fallback row directory:public_b2b_listing is not touched (company-level data only).
-- While DIRECTORY_MEMBER_CONTACT_ADDRESS_ENABLED is off, the application still reads these
-- rows as personalData=false / discovery-only (directory-member-contact-policy.ts).
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

UPDATE public.source_policy
SET personal_data = true,
    allowed_purpose = CASE WHEN allowed_purpose @> '["enrichment"]'::jsonb
      THEN allowed_purpose ELSE allowed_purpose || '["enrichment"]'::jsonb END,
    updated_at = now()
WHERE source_type = 'association'
  AND jsonb_typeof(allowed_purpose) = 'array'
  AND (personal_data IS DISTINCT FROM true OR NOT allowed_purpose @> '["enrichment"]'::jsonb)
  AND domain IN (
    'abeeolica.org.br', 'abiape.com.br', 'abraceel.com.br', 'absolar.org.br',
    'bcas.org.uk', 'beama.org.uk', 'bne-online.de', 'bves.de',
    'communityenergyengland.org', 'eec.org.au', 'electricity.ca', 'electrofed.com',
    'energynetworks.com.au', 'energystorageeurope.eu', 'ensia.org.tr', 'escuk.org',
    'esmc.solar', 'eud.org.tr', 'feta.co.uk', 'gambica.org.uk',
    'gensed.org', 'gunder.org.tr', 'hollandsolar.nl', 'mpsea.org.my',
    'mta.org.uk', 'nedzero.nl', 'nvde.nl', 'portal.smartenergy.org.au',
    'renewableni.com', 'services.seda.gov.my', 'solarcluster-bw.de', 'solarheateurope.eu',
    'solarns.ca', 'solarpowereurope.org', 'solarwirtschaft.de', 'teeam.org.my'
  );

COMMIT;
