-- FDA QQE has Radiology as its regulation specialty and Ear, Nose & Throat as its review panel.
-- https://www.accessdata.fda.gov/scripts/cdrh/cfdocs/cfpcd/classification.cfm?id=QQE
BEGIN;
SET LOCAL lock_timeout = '5s';

UPDATE public.canonical_taxonomy
SET parent_code = 'EN',
    crosswalks = CASE
        WHEN crosswalks IS NULL OR crosswalks = 'null'::jsonb THEN '{"fdaPanels":["EN"]}'::jsonb
        WHEN jsonb_typeof(crosswalks) = 'object' THEN jsonb_set(crosswalks, '{fdaPanels}', '["EN"]'::jsonb)
        ELSE crosswalks
    END
WHERE kind = 'fda_product_code'
  AND scheme = 'FDA_PRODUCT_CODE'
  AND code = 'QQE';

COMMIT;
