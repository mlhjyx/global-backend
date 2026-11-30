BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE public.source_entity_contact ADD CONSTRAINT source_entity_contact_erasure_keys_1d_v1
  CHECK (array_ndims(erasure_keys) = 1) NOT VALID;
ALTER TABLE public.source_entity_contact VALIDATE CONSTRAINT source_entity_contact_erasure_keys_1d_v1;

CREATE OR REPLACE FUNCTION public.assert_platform_contact_keys_v1(keys text[], proof text)
RETURNS void LANGUAGE plpgsql
SET search_path = pg_catalog, public, pg_temp
AS $$
DECLARE pattern constant text := '^bi:v2:platform-contact:[0-9a-f]{64}$';
BEGIN
  IF cardinality(keys) IS NULL OR cardinality(keys) NOT BETWEEN 1 AND 256
    OR array_ndims(keys) <> 1
    OR proof IS NULL OR proof !~ pattern
    OR EXISTS (SELECT FROM unnest(keys) k WHERE k IS NULL OR k !~ pattern)
  THEN RAISE EXCEPTION 'PLATFORM_CONTACT_BLIND_KEYS_INVALID' USING ERRCODE = '23514';
  END IF;
  PERFORM public.lock_platform_contact_erasure_v1();
  INSERT INTO public.platform_contact_erasure_key(commitment) VALUES (proof)
    ON CONFLICT (singleton) DO NOTHING;
  IF NOT EXISTS (SELECT FROM public.platform_contact_erasure_key WHERE commitment = proof) THEN
    RAISE EXCEPTION 'PLATFORM_CONTACT_ERASURE_KEY_MISMATCH' USING ERRCODE = '23514';
  END IF;
END;
$$;
COMMIT;
