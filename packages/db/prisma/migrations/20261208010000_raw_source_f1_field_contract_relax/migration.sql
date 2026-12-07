-- F1: Relax legacy "data minimization" field drops in PostgreSQL Raw Source mirror validators
-- to stay 1:1 in parity with TypeScript (`raw-source-field-contract.ts`,
-- `raw-source-provider-normalizer.ts`, `raw-source-provider-schema.ts`).
--
-- Product owner decision (2026-12-07):
--  1) Remove the 36-word English product whitelist; replace with multi-language safe business
--     text validation (no emails, phones, secrets, HTML/script injection, control/bidi format
--     chars, edge whitespace, non-NFKC forms, or overlength text).
--  2) Preserve top-level `industry` across governed discovery providers.
--  3) Admit structured business fields for `directory`, `trade_fair`, `ted`, `openfda`,
--     `public_web`, `registry`, `companies_house_registry`, and `channel_catalog`.
--  4) Raise container node budget from 256 -> 512 (keeping depth <= 6) across payload validators
--     and `write_raw_source_record_v2_legacy` so rich multi-lot TED / trade fair / B2B directory
--     records commit without tripping `RAW_SOURCE_WRITER_PAYLOAD_BOUNDS`.
--  5) Keep `model_web_search` and `google_places` (Maps Terms §3.2.3) strictly unchanged, and
--     keep all `SECURITY DEFINER`, `search_path`, and private helper ACL invariants intact.
BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '60s';
SET LOCAL row_security = off;

-- 1) C-speed fullwidth digit folding (U+FF10..U+FF19 -> ASCII 0-9), matching TS `foldFullwidthDigits`.
--    Replaces the legacy 77-block PL/pgSQL per-char loop (~100x faster on multi-byte TED/CJK text).
CREATE OR REPLACE FUNCTION public.raw_source_decimal_fold_v2(p_value text)
RETURNS text
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT translate(p_value, U&'\FF10\FF11\FF12\FF13\FF14\FF15\FF16\FF17\FF18\FF19', '0123456789')
$function$;

REVOKE ALL ON FUNCTION public.raw_source_decimal_fold_v2(text) FROM PUBLIC, app_user;

-- 1b) Align `raw_source_sk_secret_free_v1` preceding boundary to explicit ASCII `[A-Za-z0-9]`
--     (eliminates Node ICU vs PG16 glibc `[[:alnum:]]` divergence on sk- token boundaries).
DO $patch_sk_boundary$
DECLARE
  definition text := pg_catalog.pg_get_functiondef('public.raw_source_sk_secret_free_v1(text)'::regprocedure);
  old_cond text := $old$public.raw_source_decimal_fold_v2(substr(p_value, m_start - 1, 1)) ~ '[[:alnum:]]'$old$;
  new_cond text := $new$substr(p_value, m_start - 1, 1) ~ '[A-Za-z0-9]'$new$;
BEGIN
  IF strpos(definition, new_cond) = 0 THEN
    IF length(definition) - length(replace(definition, old_cond, '')) <> length(old_cond) THEN
      RAISE EXCEPTION 'RAW_SOURCE_SK_BOUNDARY_PATCH_TARGET_MISMATCH';
    END IF;
    EXECUTE replace(definition, old_cond, new_cond);
  END IF;
END
$patch_sk_boundary$;

REVOKE ALL ON FUNCTION public.raw_source_sk_secret_free_v1(text) FROM PUBLIC, app_user;

-- 2) Bounded secret/email/control check (supports >2048-byte fields up to 4096 bytes).
--    Zero locale/Unicode character tables ([[:alnum:]]/[[:alpha:]]/[[:cntrl:]]) so TS and PG16
--    agree on 100% of Unicode codepoints, including Devanagari/Thai/Tamil combining marks.
CREATE OR REPLACE FUNCTION public.raw_source_text_secret_safe_bounded_v1(
  p_value text,
  p_max_bytes integer
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  folded text;
BEGIN
  IF p_max_bytes IS NULL OR p_max_bytes < 1
    OR octet_length(p_value) NOT BETWEEN 1 AND p_max_bytes
    OR p_value ~ U&'[\0001-\001F\007F-\009F]'
  THEN
    RETURN false;
  END IF;
  folded := public.raw_source_decimal_fold_v2(p_value);
  IF strpos(folded, '@') > 0
    AND folded ~ U&'[^] \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF@<>()[,;:"''\005C\005C]+@(?:[^] \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF@.<>()[,;:"''\005C\005C/!?]+\\.)+[^] \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF@.<>()[,;:"''\005C\005C/!?0-9_-][^] \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF@.<>()[,;:"''\005C\005C/!?]'
  THEN
    RETURN false;
  END IF;
  IF translate(folded, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
    ~ '(^|[^A-Za-z0-9])(bearer|basic auth|api[_ -]?key|access[_ -]?token|refresh[_ -]?token|secret|password|passwd|private[_ -]?key|first[_ -]?name|last[_ -]?name|full[_ -]?name|contact[_ -]?name|personal data|jane doe|john doe|john smith|alice van smith)($|[^A-Za-z0-9])'
  THEN
    RETURN false;
  END IF;
  RETURN public.raw_source_sk_secret_free_v1(folded);
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_text_secret_safe_bounded_v1(text, integer) FROM PUBLIC, app_user;

CREATE OR REPLACE FUNCTION public.raw_source_text_secret_safe_v2(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT public.raw_source_text_secret_safe_bounded_v1(p_value, 2048)
$function$;

REVOKE ALL ON FUNCTION public.raw_source_text_secret_safe_v2(text) FROM PUBLIC, app_user;

-- 2b) Deterministic masking of benign non-phone numeric patterns (standard codes, dates/date ranges,
--     year ranges, decimal measurement ranges) mirrored 1:1 with TS `maskNonPhoneTokens`.
CREATE OR REPLACE FUNCTION public.raw_source_mask_non_phone_tokens_v1(p_folded text)
RETURNS text
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_masked text := p_folded;
BEGIN
  v_masked := regexp_replace(
    v_masked,
    '(^|[^A-Za-z0-9])(?:DIN[ /-]EN[ /-]ISO|DIN[ /-]EN|DIN[ /-]ISO|EN[ /-]ISO|BS[ /-]EN|NF[ /-]EN|ISO/IEC|ANSI/ASME|GB/T|ISO|DIN|EN|ASTM|IEC|ANSI|ASME|IEEE|VDI|VDE|SAE|JIS|UNI|NEN|BS|NF)[ .-]+[A-Z]?[1-9][0-9]{0,5}(?:[.:/-][0-9]{1,4}| [0-9]{1,2}\.[0-9]{1,2}){0,2}(?![A-Za-z0-9])',
    '\1 ',
    'g'
  );
  v_masked := regexp_replace(
    v_masked,
    U&'(^|[^A-Za-z0-9])(?:0?[1-9]|[12][0-9]|3[01])[./-](?:0?[1-9]|1[0-2])[./-](?:19|20)[0-9]{2}(?:[ ]*[-\2013\2014~][ ]*(?:0?[1-9]|[12][0-9]|3[01])[./-](?:0?[1-9]|1[0-2])[./-](?:19|20)[0-9]{2})?(?![A-Za-z0-9])',
    '\1 ',
    'g'
  );
  v_masked := regexp_replace(
    v_masked,
    U&'(^|[^A-Za-z0-9])(?:19|20)[0-9]{2}[./-](?:0?[1-9]|1[0-2])[./-](?:0?[1-9]|[12][0-9]|3[01])(?:[ ]*[-\2013\2014~][ ]*(?:19|20)[0-9]{2}[./-](?:0?[1-9]|1[0-2])[./-](?:0?[1-9]|[12][0-9]|3[01]))?(?![A-Za-z0-9])',
    '\1 ',
    'g'
  );
  v_masked := regexp_replace(
    v_masked,
    U&'(^|[^A-Za-z0-9])(?:19|20)[0-9]{2}[ ]*[-\2013\2014~][ ]*(?:19|20)[0-9]{2}(?![A-Za-z0-9])',
    '\1 ',
    'g'
  );
  v_masked := regexp_replace(
    v_masked,
    U&'(^|[^A-Za-z0-9])[0-9]{1,4}\\.[0-9]{1,4}[ ]*[-\2013\2014~][ ]*[0-9]{1,6}(?:\\.[0-9]{1,4})?(?![A-Za-z0-9])',
    '\1 ',
    'g'
  );
  RETURN v_masked;
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_mask_non_phone_tokens_v1(text) FROM PUBLIC, app_user;

-- 3) Bounded contact+secret check with <7 ASCII-digit fast-path and ASCII [A-Za-z0-9] boundaries.
CREATE OR REPLACE FUNCTION public.raw_source_text_contact_safe_bounded_v1(
  p_value text,
  p_max_bytes integer
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_folded text;
  v_masked text;
BEGIN
  IF NOT public.raw_source_text_secret_safe_bounded_v1(p_value, p_max_bytes) THEN
    RETURN false;
  END IF;
  v_folded := public.raw_source_decimal_fold_v2(p_value);
  IF octet_length(v_folded) - octet_length(translate(v_folded, '0123456789', '')) < 7 THEN
    RETURN true;
  END IF;
  v_masked := public.raw_source_mask_non_phone_tokens_v1(v_folded);
  RETURN v_masked !~ U&'(^|[^A-Za-z0-9])([+]?[0-9][ \0009\000A\000D\000C\000B().\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF-]*){7,}($|[^A-Za-z0-9])';
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_text_contact_safe_bounded_v1(text, integer) FROM PUBLIC, app_user;

CREATE OR REPLACE FUNCTION public.raw_source_text_contact_safe_v2(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT public.raw_source_text_contact_safe_bounded_v1(p_value, 2048)
$function$;

REVOKE ALL ON FUNCTION public.raw_source_text_contact_safe_v2(text) FROM PUBLIC, app_user;

-- 3b) Obfuscated email detector for business text/prose (mirrors TS `hasObfuscatedEmail`).
CREATE OR REPLACE FUNCTION public.raw_source_obfuscated_email_present_v1(p_value text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  v_lower text := translate(p_value, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz');
BEGIN
  IF strpos(v_lower, 'at') = 0 THEN
    RETURN false;
  END IF;
  IF v_lower ~ U&'[^] \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF@<>()[,;:"''\005C\005C]+[ \0009]*[[({][ \0009]*at[ \0009]*[]})][ \0009]*[a-z0-9-]{1,63}(?:\\.[a-z0-9-]{1,63}){0,4}\\.[a-z]{2,24}(?![a-z0-9])' THEN
    RETURN true;
  END IF;
  IF v_lower ~ U&'[^] \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF@<>()[,;:"''\005C\005C]+[ \0009]*[[({][ \0009]*at[ \0009]*[]})][ \0009]*[a-z0-9-]{1,63}[ \0009]*[[({][ \0009]*dot[ \0009]*[]})][ \0009]*[a-z]{2,24}(?![a-z0-9])' THEN
    RETURN true;
  END IF;
  RETURN v_lower ~ E'(?:^|[^a-z0-9])[a-z0-9._%+-]{1,64}[ \\t]+at[ \\t]+[a-z0-9-]{1,63}(?:\\.[a-z0-9-]{1,63}){0,4}\\.(?:com|net|org|de|uk|fr|it|es|nl|ch|at|be|pl|eu|io|co|biz|info|gov|edu|jp|cn|in|us|ca|au|se|dk|no|fi|cz|ro|hr|br|mx)(?![a-z0-9])';
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_obfuscated_email_present_v1(text) FROM PUBLIC, app_user;

-- 3c) Shared explicit company-name validator (generated from TS COMPANY_NAME_START_RANGES manifest;
--     explicitly includes Japanese middle dots ・ U+30FB and ･ U+FF65; zero [[:alnum:]]/btrim/\s).
CREATE OR REPLACE FUNCTION public.raw_source_provider_company_name_valid_v2(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT octet_length(p_value) BETWEEN 1 AND 160
    AND normalize(p_value, NFKC) = p_value
    AND p_value !~ U&'(^[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]|[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]$)'
    AND p_value ~ U&'^[\0030-\0039\0041-\005A\0061-\007A\00C0-\00D6\00D8-\00F6\00F8-\024F\0370-\0377\037A-\037F\0386\0388-\038A\038C\038E-\03A1\03A3-\03FF\0400-\052F\0531-\0556\0561-\0587\05D0-\05EA\0620-\064A\0660-\0669\066E-\06D3\06D5\06EE-\06FC\0900-\0D7F\0E01-\0E3A\0E40-\0E4E\0E50-\0E59\10A0-\10FF\1100-\11FF\1E00-\1EFF\3041-\3096\309D-\309F\30A1-\30FA\30FC-\30FF\3105-\312F\3131-\318E\3400-\4DBF\4E00-\9FFF\AC00-\D7A3\F900-\FAFF][\0030-\0039\0041-\005A\0061-\007A\00C0-\00D6\00D8-\00F6\00F8-\024F\0370-\0377\037A-\037F\0386\0388-\038A\038C\038E-\03A1\03A3-\03FF\0400-\052F\0531-\0556\0561-\0587\05D0-\05EA\0620-\064A\0660-\0669\066E-\06D3\06D5\06EE-\06FC\0900-\0D7F\0E01-\0E3A\0E40-\0E4E\0E50-\0E59\10A0-\10FF\1100-\11FF\1E00-\1EFF\3041-\3096\309D-\309F\30A1-\30FA\30FC-\30FF\3105-\312F\3131-\318E\3400-\4DBF\4E00-\9FFF\AC00-\D7A3\F900-\FAFF ._+&''(),/#:\30FB\FF65-]*$'
    AND cardinality(regexp_split_to_array(p_value, ' +')) <= 16
    AND public.raw_source_text_contact_safe_v2(p_value)
    AND p_value !~* '([a-z][a-z0-9+.-]*://|(^|[^A-Za-z0-9])www\.)'
$function$;

REVOKE ALL ON FUNCTION public.raw_source_provider_company_name_valid_v2(text) FROM PUBLIC, app_user;

-- 4) F1 multi-language safe business text & specialized field validators (1:1 parity with TS).
CREATE OR REPLACE FUNCTION public.raw_source_business_text_valid_v1(
  p_value text,
  p_max_chars integer,
  p_max_bytes integer
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT p_max_chars >= 1
    AND p_max_bytes >= 1
    AND octet_length(p_value) BETWEEN 1 AND p_max_bytes
    AND char_length(p_value) BETWEEN 1 AND p_max_chars
    AND normalize(p_value, NFKC) = p_value
    AND p_value !~ U&'(^[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]|[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]$)'
    AND p_value !~ U&'[\0001-\001F\007F-\009F\00AD\061C\200B-\200F\202A-\202E\2060-\2069\FEFF]'
    AND translate(p_value, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
      !~ E'(<([a-z/!?]|!--)|(javascript|vbscript)[ \\t\\n\\r\\f\\v]*:|data[ \\t\\n\\r\\f\\v]*:[ \\t\\n\\r\\f\\v]*text/html)'
    AND NOT public.raw_source_obfuscated_email_present_v1(p_value)
    AND public.raw_source_text_contact_safe_bounded_v1(p_value, p_max_bytes)
$function$;

REVOKE ALL ON FUNCTION public.raw_source_business_text_valid_v1(text, integer, integer) FROM PUBLIC, app_user;

CREATE OR REPLACE FUNCTION public.raw_source_business_text_array_valid_v1(
  p_value jsonb,
  p_max_items integer,
  p_max_chars integer,
  p_max_bytes integer
)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT jsonb_typeof(p_value) = 'array'
    AND jsonb_array_length(p_value) <= p_max_items
    AND NOT EXISTS (
      SELECT 1 FROM jsonb_array_elements(p_value) AS item
      WHERE jsonb_typeof(item) <> 'string'
        OR NOT public.raw_source_business_text_valid_v1(item #>> '{}', p_max_chars, p_max_bytes)
    )
$function$;

REVOKE ALL ON FUNCTION public.raw_source_business_text_array_valid_v1(jsonb, integer, integer, integer) FROM PUBLIC, app_user;

-- Replace the legacy 36-word English whitelist with multi-language safe business term check (<=100 chars / <=400 bytes).
CREATE OR REPLACE FUNCTION public.raw_source_controlled_business_term_v2(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT public.raw_source_business_text_valid_v1(p_value, 100, 400)
$function$;

REVOKE ALL ON FUNCTION public.raw_source_controlled_business_term_v2(text) FROM PUBLIC, app_user;

CREATE OR REPLACE FUNCTION public.raw_source_postal_code_valid_v1(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT char_length(p_value) BETWEEN 1 AND 24
    AND normalize(p_value, NFKC) = p_value
    AND p_value !~ U&'(^[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]|[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]$)'
    AND p_value !~ U&'[\0001-\001F\007F-\009F\00AD\061C\200B-\200F\202A-\202E\2060-\2069\FEFF]'
    AND p_value ~ '^[A-Za-z0-9][A-Za-z0-9 ./-]{0,23}$'
    AND public.raw_source_text_secret_safe_v2(p_value)
$function$;

REVOKE ALL ON FUNCTION public.raw_source_postal_code_valid_v1(text) FROM PUBLIC, app_user;

CREATE OR REPLACE FUNCTION public.raw_source_vat_id_valid_v1(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT char_length(p_value) BETWEEN 2 AND 48
    AND octet_length(p_value) BETWEEN 2 AND 64
    AND normalize(p_value, NFKC) = p_value
    AND p_value !~ U&'(^[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]|[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]$)'
    AND p_value !~ U&'[\0001-\001F\007F-\009F\00AD\061C\200B-\200F\202A-\202E\2060-\2069\FEFF]'
    AND p_value ~ '^[A-Za-z0-9][A-Za-z0-9 .:/-]{1,47}$'
    AND public.raw_source_text_secret_safe_v2(p_value)
$function$;

REVOKE ALL ON FUNCTION public.raw_source_vat_id_valid_v1(text) FROM PUBLIC, app_user;

CREATE OR REPLACE FUNCTION public.raw_source_registration_number_valid_v1(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT char_length(p_value) BETWEEN 2 AND 64
    AND octet_length(p_value) BETWEEN 2 AND 80
    AND normalize(p_value, NFKC) = p_value
    AND p_value !~ U&'(^[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]|[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]$)'
    AND p_value !~ U&'[\0001-\001F\007F-\009F\00AD\061C\200B-\200F\202A-\202E\2060-\2069\FEFF]'
    AND p_value ~ '^[A-Za-z0-9][A-Za-z0-9 .:/-]{1,63}$'
    AND public.raw_source_text_secret_safe_v2(p_value)
$function$;

REVOKE ALL ON FUNCTION public.raw_source_registration_number_valid_v1(text) FROM PUBLIC, app_user;

-- Suggestion 5: forbid leading zeros in range/plus bands (blocks 030-1234567) and require low <= high.
CREATE OR REPLACE FUNCTION public.raw_source_employee_band_valid_v1(p_value text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  m text[];
BEGIN
  IF octet_length(p_value) NOT BETWEEN 1 AND 120
    OR char_length(p_value) NOT BETWEEN 1 AND 40
    OR normalize(p_value, NFKC) IS DISTINCT FROM p_value
    OR p_value ~ U&'(^[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]|[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]$)'
    OR p_value ~ U&'[\0001-\001F\007F-\009F\00AD\061C\200B-\200F\202A-\202E\2060-\2069\FEFF]'
    OR translate(p_value, 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
      ~ E'(<([a-z/!?]|!--)|(javascript|vbscript)[ \\t\\n\\r\\f\\v]*:|data[ \\t\\n\\r\\f\\v]*:[ \\t\\n\\r\\f\\v]*text/html)'
    OR public.raw_source_obfuscated_email_present_v1(p_value)
    OR NOT public.raw_source_text_secret_safe_bounded_v1(p_value, 120)
  THEN
    RETURN false;
  END IF;
  m := regexp_match(
    p_value,
    U&'^([1-9][0-9]{0,6})[ \0009\00A0]*[-\2013\2014~][ \0009\00A0]*([1-9][0-9]{0,6})$'
  );
  IF m IS NOT NULL THEN
    RETURN (m[1])::bigint <= (m[2])::bigint;
  END IF;
  IF p_value ~ '^[1-9][0-9]{0,6}[+]$' THEN
    RETURN true;
  END IF;
  RETURN public.raw_source_text_contact_safe_bounded_v1(p_value, 120);
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_employee_band_valid_v1(text) FROM PUBLIC, app_user;

-- Must-fix 1: ambiguous personal-vs-company social host predicate (mirrors TS `isAmbiguousSubjectSocialUrl`).
CREATE OR REPLACE FUNCTION public.raw_source_ambiguous_social_url_v1(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT COALESCE(
    lower(substring(p_value FROM '^https?://([A-Za-z0-9.-]+)(?:[:/?#]|$)'))
      ~ '^(?:[a-z0-9-]+\.)*(?:instagram\.com|tiktok\.com|x\.com|twitter\.com|threads\.net)$',
    false
  )
$function$;

REVOKE ALL ON FUNCTION public.raw_source_ambiguous_social_url_v1(text) FROM PUBLIC, app_user;

-- Social/messaging/shortener platform host predicate (mirrors TS `isSocialPlatformUrl`).
CREATE OR REPLACE FUNCTION public.raw_source_social_platform_url_v1(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT COALESCE(
    lower(substring(p_value FROM '^https?://([A-Za-z0-9.-]+)(?:[:/?#]|$)'))
      ~ '^(?:[a-z0-9-]+\.)*(?:linkedin\.com|xing\.com|facebook\.com|fb\.com|twitter\.com|x\.com|youtube\.com|youtu\.be|instagram\.com|vimeo\.com|github\.com|tiktok\.com|pinterest\.com|threads\.net|lnkd\.in|t\.co|fb\.me|t\.me|telegram\.me|wa\.me|whatsapp\.com|vk\.com|weibo\.com|reddit\.com|snapchat\.com)$',
    false
  )
$function$;

REVOKE ALL ON FUNCTION public.raw_source_social_platform_url_v1(text) FROM PUBLIC, app_user;

-- Personal social profile / social action endpoint / shortener / messenger block (mirrors TS `isDisallowedSocialUrl`).
CREATE OR REPLACE FUNCTION public.raw_source_disallowed_social_url_v1(p_value text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  parts text[];
  host_part text;
  path_lower text;
BEGIN
  parts := regexp_match(p_value, '^https?://([A-Za-z0-9.-]+)(?::[0-9]+)?(/[^?#]*)?');
  IF parts IS NULL THEN
    RETURN false;
  END IF;
  host_part := translate(parts[1], 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz');
  IF host_part !~ '^(?:[a-z0-9-]+\.)*(?:linkedin\.com|xing\.com|facebook\.com|fb\.com|twitter\.com|x\.com|youtube\.com|youtu\.be|instagram\.com|vimeo\.com|github\.com|tiktok\.com|pinterest\.com|threads\.net|lnkd\.in|t\.co|fb\.me|t\.me|telegram\.me|wa\.me|whatsapp\.com|vk\.com|weibo\.com|reddit\.com|snapchat\.com)$' THEN
    RETURN false;
  END IF;
  IF host_part ~ '^(?:[a-z0-9-]+\.)*(?:lnkd\.in|t\.co|fb\.me|t\.me|telegram\.me|wa\.me|whatsapp\.com|snapchat\.com)$' THEN
    RETURN true;
  END IF;
  path_lower := translate(coalesce(parts[2], '/'), 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz');
  IF char_length(path_lower) <= 1 THEN
    RETURN true;
  END IF;
  IF host_part = 'linkedin.com' OR right(host_part, 13) = '.linkedin.com' THEN
    RETURN path_lower !~ '^/(?:company|showcase|school)/[^/?#]+';
  END IF;
  IF host_part = 'xing.com' OR right(host_part, 9) = '.xing.com' THEN
    RETURN path_lower !~ '^/(?:pages|companies)/[^/?#]+';
  END IF;
  IF host_part = 'facebook.com' OR right(host_part, 13) = '.facebook.com'
    OR host_part = 'fb.com' OR right(host_part, 7) = '.fb.com'
  THEN
    RETURN path_lower ~ '^/(?:profile\.php(?:/|$)|people(?:/|$)|sharer(?:\.php)?(?:/|$)|share(?:\.php)?(?:/|$)|dialog(?:/|$)|login(?:\.php)?(?:/|$)|home(?:\.php)?(?:/|$)|search(?:/|$)|hashtag(?:/|$)|groups(?:/|$)|events(?:/|$)|watch(?:/|$)|reel(?:/|$))';
  END IF;
  IF host_part = 'x.com' OR right(host_part, 6) = '.x.com'
    OR host_part = 'twitter.com' OR right(host_part, 12) = '.twitter.com'
  THEN
    RETURN path_lower ~ '^/(?:intent|share|home|search|explore|i|hashtag|compose|login|signup|settings|notifications|messages)(?:/|$)';
  END IF;
  RETURN path_lower ~ '^/(?:explore|accounts|login|signup|search|share|intent|p|reel|stories|watch|hashtag|settings|notifications|messages)(?:/|$)';
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_disallowed_social_url_v1(text) FROM PUBLIC, app_user;

-- Official company website_url validator: canonical public URL and never a social platform host.
CREATE OR REPLACE FUNCTION public.raw_source_company_website_url_valid_v1(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT public.raw_source_canonical_provenance_url_v1(p_value)
    AND NOT public.raw_source_social_platform_url_v1(p_value)
$function$;

REVOKE ALL ON FUNCTION public.raw_source_company_website_url_valid_v1(text) FROM PUBLIC, app_user;

-- General non-personal URL validator (detail_url, buyer_internet_address): blocks personal/action/ambiguous social URLs.
CREATE OR REPLACE FUNCTION public.raw_source_non_personal_url_valid_v1(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT public.raw_source_canonical_provenance_url_v1(p_value)
    AND NOT public.raw_source_disallowed_social_url_v1(p_value)
    AND NOT public.raw_source_ambiguous_social_url_v1(p_value)
$function$;

REVOKE ALL ON FUNCTION public.raw_source_non_personal_url_valid_v1(text) FROM PUBLIC, app_user;

-- Must-fix 1: company-level social URL check (blocks FB profile.php/people/sharer/login/groups,
-- X/Twitter intent/share/home/search/explore, LinkedIn personal /in/, Xing /profile/, and gates
-- ambiguous-subject platforms unless p_allow_ambiguous is true).
CREATE OR REPLACE FUNCTION public.raw_source_company_social_url_valid_v1(
  p_value text,
  p_allow_ambiguous boolean DEFAULT true
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  parts text[];
  host_part text;
  path_lower text;
BEGIN
  IF octet_length(p_value) NOT BETWEEN 1 AND 2048
    OR left(p_value, 8) <> 'https://'
    OR NOT public.raw_source_canonical_provenance_url_v1(p_value)
  THEN
    RETURN false;
  END IF;
  parts := regexp_match(p_value, '^https://([a-z0-9.-]+)(/[^?#]*)');
  IF parts IS NULL THEN
    RETURN false;
  END IF;
  host_part := parts[1];
  path_lower := translate(parts[2], 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz');
  IF char_length(path_lower) <= 1 THEN
    RETURN false;
  END IF;
  IF host_part !~ '^(?:[a-z0-9-]+\.)*(?:linkedin\.com|xing\.com|facebook\.com|fb\.com|twitter\.com|x\.com|youtube\.com|youtu\.be|instagram\.com|vimeo\.com|github\.com|tiktok\.com|pinterest\.com|threads\.net)$' THEN
    RETURN false;
  END IF;
  IF NOT p_allow_ambiguous
    AND host_part ~ '^(?:[a-z0-9-]+\.)*(?:instagram\.com|tiktok\.com|x\.com|twitter\.com|threads\.net)$'
  THEN
    RETURN false;
  END IF;
  IF host_part = 'linkedin.com' OR right(host_part, 13) = '.linkedin.com' THEN
    RETURN path_lower ~ '^/(?:company|showcase|school)/[^/?#]+';
  END IF;
  IF host_part = 'xing.com' OR right(host_part, 9) = '.xing.com' THEN
    RETURN path_lower ~ '^/(?:pages|companies)/[^/?#]+';
  END IF;
  IF host_part = 'facebook.com' OR right(host_part, 13) = '.facebook.com'
    OR host_part = 'fb.com' OR right(host_part, 7) = '.fb.com'
  THEN
    RETURN path_lower !~ '^/(?:profile\.php(?:/|$)|people(?:/|$)|sharer(?:\.php)?(?:/|$)|share(?:\.php)?(?:/|$)|dialog(?:/|$)|login(?:\.php)?(?:/|$)|home(?:\.php)?(?:/|$)|search(?:/|$)|hashtag(?:/|$)|groups(?:/|$)|events(?:/|$)|watch(?:/|$)|reel(?:/|$))';
  END IF;
  IF host_part = 'x.com' OR right(host_part, 6) = '.x.com'
    OR host_part = 'twitter.com' OR right(host_part, 12) = '.twitter.com'
  THEN
    RETURN path_lower !~ '^/(?:intent|share|home|search|explore|i|hashtag|compose|login|signup|settings|notifications|messages)(?:/|$)';
  END IF;
  RETURN path_lower !~ '^/(?:explore|accounts|login|signup|search|share|intent|p|reel|stories|watch|hashtag|settings|notifications|messages)(?:/|$)';
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_company_social_url_valid_v1(text, boolean) FROM PUBLIC, app_user;

CREATE OR REPLACE FUNCTION public.raw_source_iso_date_valid_v1(p_value text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
  IF p_value !~ '^\d{4}-\d{2}-\d{2}$' THEN
    RETURN false;
  END IF;
  RETURN to_char(p_value::date, 'YYYY-MM-DD') = p_value;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_iso_date_valid_v1(text) FROM PUBLIC, app_user;

CREATE OR REPLACE FUNCTION public.raw_source_iso_instant_valid_v1(p_value text)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
  IF p_value !~ '^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$' THEN
    RETURN false;
  END IF;
  RETURN to_char((p_value::timestamptz) AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"') = p_value;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_iso_instant_valid_v1(text) FROM PUBLIC, app_user;

-- 5) Update registry number & TED national identifier checks using the shared Unicode manifest.
CREATE OR REPLACE FUNCTION public.raw_source_registry_number_identifier_valid_v1(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT normalize(p_value, NFKC) = p_value
    AND octet_length(p_value) BETWEEN 1 AND 80
    AND p_value !~ U&'(^[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]|[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]$)'
    AND p_value ~ U&'^[\0030-\0039\0041-\005A\0061-\007A\00C0-\00D6\00D8-\00F6\00F8-\024F\0370-\0377\037A-\037F\0386\0388-\038A\038C\038E-\03A1\03A3-\03FF\0400-\052F\0531-\0556\0561-\0587\05D0-\05EA\0620-\064A\0660-\0669\066E-\06D3\06D5\06EE-\06FC\0900-\0D7F\0E01-\0E3A\0E40-\0E4E\0E50-\0E59\10A0-\10FF\1100-\11FF\1E00-\1EFF\3041-\3096\309D-\309F\30A1-\30FA\30FC-\30FF\3105-\312F\3131-\318E\3400-\4DBF\4E00-\9FFF\AC00-\D7A3\F900-\FAFF][\0030-\0039\0041-\005A\0061-\007A\00C0-\00D6\00D8-\00F6\00F8-\024F\0370-\0377\037A-\037F\0386\0388-\038A\038C\038E-\03A1\03A3-\03FF\0400-\052F\0531-\0556\0561-\0587\05D0-\05EA\0620-\064A\0660-\0669\066E-\06D3\06D5\06EE-\06FC\0900-\0D7F\0E01-\0E3A\0E40-\0E4E\0E50-\0E59\10A0-\10FF\1100-\11FF\1E00-\1EFF\3041-\3096\309D-\309F\30A1-\30FA\30FC-\30FF\3105-\312F\3131-\318E\3400-\4DBF\4E00-\9FFF\AC00-\D7A3\F900-\FAFF ._:/-]*$'
    AND public.raw_source_text_secret_safe_v2(p_value)
$function$;

REVOKE ALL ON FUNCTION public.raw_source_registry_number_identifier_valid_v1(text) FROM PUBLIC, app_user;

CREATE OR REPLACE FUNCTION public.raw_source_ted_national_identifier_contact_valid_v1(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT normalize(p_value, NFKC) = p_value
    AND char_length(p_value) BETWEEN 1 AND 80
    AND octet_length(p_value) BETWEEN 1 AND 160
    AND p_value !~ U&'(^[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]|[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]$)'
    AND p_value !~ U&'[\0001-\001F\007F-\009F\00AD\061C\200B-\200F\202A-\202E\2060-\2069\FEFF]'
    AND p_value ~ U&'^[\0030-\0039\0041-\005A\0061-\007A\00C0-\00D6\00D8-\00F6\00F8-\024F\0370-\0377\037A-\037F\0386\0388-\038A\038C\038E-\03A1\03A3-\03FF\0400-\052F\0531-\0556\0561-\0587\05D0-\05EA\0620-\064A\0660-\0669\066E-\06D3\06D5\06EE-\06FC\0900-\0D7F\0E01-\0E3A\0E40-\0E4E\0E50-\0E59\10A0-\10FF\1100-\11FF\1E00-\1EFF\3041-\3096\309D-\309F\30A1-\30FA\30FC-\30FF\3105-\312F\3131-\318E\3400-\4DBF\4E00-\9FFF\AC00-\D7A3\F900-\FAFF][\0030-\0039\0041-\005A\0061-\007A\00C0-\00D6\00D8-\00F6\00F8-\024F\0370-\0377\037A-\037F\0386\0388-\038A\038C\038E-\03A1\03A3-\03FF\0400-\052F\0531-\0556\0561-\0587\05D0-\05EA\0620-\064A\0660-\0669\066E-\06D3\06D5\06EE-\06FC\0900-\0D7F\0E01-\0E3A\0E40-\0E4E\0E50-\0E59\10A0-\10FF\1100-\11FF\1E00-\1EFF\3041-\3096\309D-\309F\30A1-\30FA\30FC-\30FF\3105-\312F\3131-\318E\3400-\4DBF\4E00-\9FFF\AC00-\D7A3\F900-\FAFF ._:/-]{0,79}$'
    AND public.raw_source_text_secret_safe_v2(p_value)
    AND (
      p_value ~ '^(?:[A-Z]{2,3}[ .:/-]?)?[0-9]{5,20}$'
      OR public.raw_source_text_contact_safe_v2(p_value)
    )
$function$;

REVOKE ALL ON FUNCTION public.raw_source_ted_national_identifier_contact_valid_v1(text) FROM PUBLIC, app_user;

-- 6) Update identifier validator: add directory vat-id/registry-id and registry vat-id/country-scoped registry-id.
CREATE OR REPLACE FUNCTION public.raw_source_identifier_valid_v2(
  p_provider_key text,
  p_identifier jsonb
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  identifier_scheme text;
  identifier_value text;
BEGIN
  IF p_identifier IS NULL THEN RETURN true; END IF;
  IF NOT public.raw_source_json_keys_within_v2(
    p_identifier, ARRAY['scheme','value'], ARRAY['scheme','value']
  ) THEN RETURN false; END IF;
  IF jsonb_typeof(p_identifier->'scheme') IS DISTINCT FROM 'string'
    OR jsonb_typeof(p_identifier->'value') IS DISTINCT FROM 'string'
  THEN RETURN false; END IF;
  identifier_scheme := p_identifier->>'scheme';
  identifier_value := p_identifier->>'value';
  IF normalize(identifier_value, NFKC) IS DISTINCT FROM identifier_value
    OR NOT public.raw_source_text_secret_safe_v2(identifier_value)
    OR octet_length(identifier_value) > 128
  THEN RETURN false; END IF;
  CASE p_provider_key
    WHEN 'registry' THEN
      RETURN (identifier_scheme = 'registry-id'
          AND identifier_value ~ '^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,79}$'
          AND public.raw_source_text_contact_safe_v2(identifier_value))
        OR (identifier_scheme ~ '^registry-id:[a-z]{2}$'
          AND public.raw_source_registration_number_valid_v1(identifier_value))
        OR (identifier_scheme ~ '^vat-id(?::[a-z]{2})?$'
          AND public.raw_source_vat_id_valid_v1(identifier_value))
        OR (identifier_scheme = 'lei'
          AND identifier_value ~ '^[A-Z0-9]{20}$');
    WHEN 'directory' THEN
      RETURN (identifier_scheme ~ '^vat-id(?::[a-z]{2})?$'
          AND public.raw_source_vat_id_valid_v1(identifier_value))
        OR (identifier_scheme ~ '^registry-id(?::[a-z]{2})?$'
          AND public.raw_source_registration_number_valid_v1(identifier_value));
    WHEN 'ted' THEN
      RETURN identifier_scheme ~ '^ted-natid(?::[a-z]{2})?$'
        AND public.raw_source_ted_national_identifier_contact_valid_v1(identifier_value);
    WHEN 'openfda' THEN
      RETURN identifier_scheme = 'fda-reg'
        AND identifier_value ~ '^[0-9]{1,32}$';
    WHEN 'opencorporates' THEN
      RETURN identifier_scheme ~ '^oc-company-number:[a-z]{2}(?:_[a-z0-9]{1,3})?$'
        AND public.raw_source_registry_number_identifier_valid_v1(identifier_value);
    WHEN 'companies_house_registry' THEN
      RETURN identifier_scheme = 'ch-company-number'
        AND public.raw_source_registry_number_identifier_valid_v1(identifier_value);
    WHEN 'google_places' THEN
      RETURN identifier_scheme = 'google-place-id'
        AND identifier_value ~ '^[A-Za-z0-9_-]{1,128}$';
    ELSE RETURN false;
  END CASE;
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_identifier_valid_v2(text, jsonb) FROM PUBLIC, app_user;

-- 7) Update payload scalar/container type validator (`raw_source_provider_payload_types_valid_v2`).
CREATE OR REPLACE FUNCTION public.raw_source_provider_payload_types_valid_v2(
  p_provider_key text,
  p_payload jsonb
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  attributes jsonb;
  provenance jsonb;
  identifier jsonb;
  nested jsonb;
BEGIN
  IF jsonb_typeof(p_payload) IS DISTINCT FROM 'object'
    OR jsonb_typeof(p_payload->'attributes') IS DISTINCT FROM 'object'
    OR jsonb_typeof(p_payload->'name') IS DISTINCT FROM 'string'
    OR jsonb_typeof(p_payload->'provenance') IS DISTINCT FROM 'object'
  THEN RETURN false; END IF;

  FOREACH nested IN ARRAY ARRAY[
    p_payload->'externalId', p_payload->'domain', p_payload->'country',
    p_payload->'industry', p_payload->'license'
  ] LOOP
    IF nested IS NOT NULL AND jsonb_typeof(nested) IS DISTINCT FROM 'string'
    THEN RETURN false; END IF;
  END LOOP;
  IF NOT public.raw_source_optional_json_type_v2(p_payload, 'employeeCount', 'number')
    OR NOT public.raw_source_optional_json_type_v2(p_payload, 'revenueUsd', 'number')
    OR NOT public.raw_source_optional_json_type_v2(p_payload, 'identifier', 'object')
    OR NOT public.raw_source_optional_json_type_v2(p_payload, 'monitoredSource', 'object')
  THEN RETURN false; END IF;

  provenance := p_payload->'provenance';
  IF jsonb_typeof(provenance->'sourceUrl') IS DISTINCT FROM 'string'
    OR jsonb_typeof(provenance->'fetchedAt') IS DISTINCT FROM 'string'
    OR jsonb_typeof(provenance->'contentHash') IS DISTINCT FROM 'string'
    OR jsonb_typeof(provenance->'parserVersion') IS DISTINCT FROM 'string'
  THEN RETURN false; END IF;

  identifier := p_payload->'identifier';
  IF identifier IS NOT NULL AND (
    jsonb_typeof(identifier->'scheme') IS DISTINCT FROM 'string'
    OR jsonb_typeof(identifier->'value') IS DISTINCT FROM 'string'
  ) THEN RETURN false; END IF;

  attributes := p_payload->'attributes';
  CASE p_provider_key
    WHEN 'registry' THEN
      IF NOT public.raw_source_optional_json_type_v2(attributes, 'employee_band', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'employees', 'number')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'description', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'size_tier', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'founded_year', 'number')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'vat_id', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'registration_number', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'city', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'address_line_1', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'address_line_2', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'postal_code', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'registry', 'object')
        OR (attributes ? 'products' AND NOT public.raw_source_string_array_type_v2(attributes->'products'))
        OR (attributes ? 'keywords' AND NOT public.raw_source_string_array_type_v2(attributes->'keywords'))
        OR (attributes ? 'certifications' AND NOT public.raw_source_string_array_type_v2(attributes->'certifications'))
        OR (attributes ? 'trade_roles' AND NOT public.raw_source_string_array_type_v2(attributes->'trade_roles'))
        OR (attributes ? 'served_industries' AND NOT public.raw_source_string_array_type_v2(attributes->'served_industries'))
      THEN RETURN false; END IF;
    WHEN 'directory' THEN
      IF jsonb_typeof(attributes->'source_class') IS DISTINCT FROM 'string'
        OR jsonb_typeof(attributes->'source_directory') IS DISTINCT FROM 'string'
        OR jsonb_typeof(attributes->'source_kind') IS DISTINCT FROM 'string'
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'detail_url', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'website_url', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'business_text', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'description', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'employee_band', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'employees', 'number')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'size_tier', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'founded_year', 'number')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'vat_id', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'registration_number', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'listing_location', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'city', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'address_line_1', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'address_line_2', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'postal_code', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'directory_address', 'object')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'parse_source', 'string')
        OR (attributes ? 'products' AND NOT public.raw_source_string_array_type_v2(attributes->'products'))
        OR (attributes ? 'keywords' AND NOT public.raw_source_string_array_type_v2(attributes->'keywords'))
        OR (attributes ? 'trade_roles' AND NOT public.raw_source_string_array_type_v2(attributes->'trade_roles'))
        OR (attributes ? 'raw_trade_roles' AND NOT public.raw_source_string_array_type_v2(attributes->'raw_trade_roles'))
        OR (attributes ? 'certifications' AND NOT public.raw_source_string_array_type_v2(attributes->'certifications'))
        OR (attributes ? 'memberships' AND NOT public.raw_source_string_array_type_v2(attributes->'memberships'))
        OR (attributes ? 'served_industries' AND NOT public.raw_source_string_array_type_v2(attributes->'served_industries'))
        OR (attributes ? 'represented_brands' AND NOT public.raw_source_string_array_type_v2(attributes->'represented_brands'))
        OR (attributes ? 'locations' AND NOT public.raw_source_string_array_type_v2(attributes->'locations'))
        OR (attributes ? 'social_links' AND NOT public.raw_source_string_array_type_v2(attributes->'social_links'))
        OR (attributes ? 'unverified_social_links' AND NOT public.raw_source_string_array_type_v2(attributes->'unverified_social_links'))
      THEN RETURN false; END IF;
    WHEN 'wikidata' THEN
      IF NOT public.raw_source_optional_json_type_v2(attributes, 'latitude', 'number')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'longitude', 'number')
        OR jsonb_typeof(attributes->'source_class') IS DISTINCT FROM 'string'
        OR jsonb_typeof(attributes->'wikidata_qid') IS DISTINCT FROM 'string'
      THEN RETURN false; END IF;
    WHEN 'openstreetmap' THEN
      IF NOT public.raw_source_optional_json_type_v2(attributes, 'latitude', 'number')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'longitude', 'number')
        OR jsonb_typeof(attributes->'source_class') IS DISTINCT FROM 'string'
        OR jsonb_typeof(attributes->'osm_id') IS DISTINCT FROM 'string'
      THEN RETURN false; END IF;
    WHEN 'trade_fair' THEN
      IF NOT public.raw_source_optional_json_type_v2(attributes, 'hall', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'stand', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'source_class', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'source_fair', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'source_kind', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'hiring_signal', 'boolean')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'description', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'show_objective', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'distributor_candidate', 'boolean')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'fair_signals', 'object')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'fair_categories', 'array')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'product_details', 'array')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'city', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'website_url', 'string')
        OR (attributes ? 'products' AND NOT public.raw_source_string_array_type_v2(attributes->'products'))
        OR (attributes ? 'keywords' AND NOT public.raw_source_string_array_type_v2(attributes->'keywords'))
        OR (attributes ? 'pps_answers' AND NOT public.raw_source_string_array_type_v2(attributes->'pps_answers'))
        OR (attributes ? 'represented_brands' AND NOT public.raw_source_string_array_type_v2(attributes->'represented_brands'))
        OR (attributes ? 'trade_roles' AND NOT public.raw_source_string_array_type_v2(attributes->'trade_roles'))
        OR (attributes ? 'certifications' AND NOT public.raw_source_string_array_type_v2(attributes->'certifications'))
        OR (attributes ? 'served_industries' AND NOT public.raw_source_string_array_type_v2(attributes->'served_industries'))
        OR (attributes ? 'social_links' AND NOT public.raw_source_string_array_type_v2(attributes->'social_links'))
      THEN RETURN false; END IF;
      nested := p_payload->'monitoredSource';
      IF nested IS NOT NULL AND (
        jsonb_typeof(nested->'originProviderKey') IS DISTINCT FROM 'string'
        OR jsonb_typeof(nested->'sourceEntityId') IS DISTINCT FROM 'string'
        OR jsonb_typeof(nested->'sourceExternalId') IS DISTINCT FROM 'string'
        OR jsonb_typeof(nested->'sourceFetchId') IS DISTINCT FROM 'string'
        OR jsonb_typeof(nested->'sourceId') IS DISTINCT FROM 'string'
        OR jsonb_typeof(nested->'sourceKey') IS DISTINCT FROM 'string'
      ) THEN RETURN false; END IF;
    WHEN 'ted' THEN
      IF jsonb_typeof(attributes->'ted') IS DISTINCT FROM 'object'
      THEN RETURN false; END IF;
      nested := attributes->'ted';
      IF jsonb_typeof(nested->'publication_number') IS DISTINCT FROM 'string'
        OR jsonb_typeof(nested->'publication_date') IS DISTINCT FROM 'string'
        OR jsonb_typeof(nested->'notice_type') IS DISTINCT FROM 'string'
        OR NOT public.raw_source_optional_json_type_v2(nested, 'winner_identifier', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'winner_city', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'winner_size', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'self_role', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'relationships', 'array')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'relationships_truncated', 'boolean')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'total_value', 'number')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'total_value_cur', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'notice_title', 'string')
        OR (nested ? 'cpv' AND NOT public.raw_source_string_array_type_v2(nested->'cpv'))
        OR (nested ? 'buyer_countries' AND NOT public.raw_source_string_array_type_v2(nested->'buyer_countries'))
        OR (nested ? 'buyer_names' AND NOT public.raw_source_string_array_type_v2(nested->'buyer_names'))
        OR (nested ? 'buyer_city' AND NOT public.raw_source_string_array_type_v2(nested->'buyer_city'))
        OR (nested ? 'buyer_internet_address' AND NOT public.raw_source_string_array_type_v2(nested->'buyer_internet_address'))
        OR (nested ? 'title_lot' AND NOT public.raw_source_string_array_type_v2(nested->'title_lot'))
        OR (nested ? 'description_lot' AND NOT public.raw_source_string_array_type_v2(nested->'description_lot'))
      THEN RETURN false; END IF;
    WHEN 'openfda' THEN
      IF jsonb_typeof(attributes->'fda') IS DISTINCT FROM 'object'
      THEN RETURN false; END IF;
      nested := attributes->'fda';
      IF NOT public.raw_source_optional_json_type_v2(nested, 'created_date', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'fei_number', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'registration_number', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'state_code', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'status_code', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'initial_importer', 'boolean')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'specification_developer', 'boolean')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'city', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'address_line_1', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'address_line_2', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'postal_code', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'reg_expiry_date_year', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'k_number', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'device_facts', 'object')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'disclaimer', 'string')
        OR (nested ? 'owner_operator_numbers' AND NOT public.raw_source_string_array_type_v2(nested->'owner_operator_numbers'))
        OR (nested ? 'product_codes' AND NOT public.raw_source_string_array_type_v2(nested->'product_codes'))
        OR (nested ? 'proprietary_name' AND NOT public.raw_source_string_array_type_v2(nested->'proprietary_name'))
        OR (nested ? 'establishment_types' AND NOT public.raw_source_string_array_type_v2(nested->'establishment_types'))
        OR (nested ? 'company_roles' AND NOT public.raw_source_string_array_type_v2(nested->'company_roles'))
        OR (attributes ? 'products' AND NOT public.raw_source_string_array_type_v2(attributes->'products'))
      THEN RETURN false; END IF;
    WHEN 'public_web' THEN
      IF NOT public.raw_source_optional_json_type_v2(attributes, 'extraction_confidence', 'number')
        OR jsonb_typeof(attributes->'extraction_evidence_digest') IS DISTINCT FROM 'string'
        OR jsonb_typeof(attributes->'source_class') IS DISTINCT FROM 'string'
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'description', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'size_tier', 'string')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'founded_year', 'number')
        OR NOT public.raw_source_optional_json_type_v2(attributes, 'city', 'string')
        OR (attributes ? 'products' AND NOT public.raw_source_string_array_type_v2(attributes->'products'))
        OR (attributes ? 'keywords' AND NOT public.raw_source_string_array_type_v2(attributes->'keywords'))
        OR (attributes ? 'certifications' AND NOT public.raw_source_string_array_type_v2(attributes->'certifications'))
        OR (attributes ? 'trade_roles' AND NOT public.raw_source_string_array_type_v2(attributes->'trade_roles'))
        OR (attributes ? 'represented_brands' AND NOT public.raw_source_string_array_type_v2(attributes->'represented_brands'))
        OR (attributes ? 'served_industries' AND NOT public.raw_source_string_array_type_v2(attributes->'served_industries'))
        OR (attributes ? 'social_links' AND NOT public.raw_source_string_array_type_v2(attributes->'social_links'))
      THEN RETURN false; END IF;
    WHEN 'opencorporates' THEN
      IF jsonb_typeof(attributes->'opencorporates') IS DISTINCT FROM 'object'
      THEN RETURN false; END IF;
      nested := attributes->'opencorporates';
      IF jsonb_typeof(nested->'company_number') IS DISTINCT FROM 'string'
        OR jsonb_typeof(nested->'jurisdiction_code') IS DISTINCT FROM 'string'
        OR NOT public.raw_source_optional_json_type_v2(nested, 'status', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'company_type', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'incorporation_date', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'dissolution_date', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'registered_address', 'string')
      THEN RETURN false; END IF;
    WHEN 'companies_house_registry' THEN
      IF jsonb_typeof(attributes->'ch_registry') IS DISTINCT FROM 'object'
      THEN RETURN false; END IF;
      nested := attributes->'ch_registry';
      IF jsonb_typeof(nested->'company_number') IS DISTINCT FROM 'string'
        OR NOT public.raw_source_optional_json_type_v2(nested, 'company_status', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'incorporation_date', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'last_accounts_type', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'accounts_next_due', 'string')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'long_overdue_accounts', 'boolean')
        OR NOT public.raw_source_optional_json_type_v2(nested, 'registered_address', 'string')
        OR (nested ? 'sic_codes' AND NOT public.raw_source_string_array_type_v2(nested->'sic_codes'))
        OR (nested ? 'previous_names' AND NOT public.raw_source_string_array_type_v2(nested->'previous_names'))
      THEN RETURN false; END IF;
    WHEN 'model_web_search' THEN
      IF jsonb_typeof(attributes->'evidenceUrls') IS DISTINCT FROM 'array'
        OR jsonb_typeof(attributes->'discoveredBy') IS DISTINCT FROM 'string'
        OR jsonb_typeof(attributes->'searchExecutor') IS DISTINCT FROM 'string'
      THEN RETURN false; END IF;
    WHEN 'google_places' THEN
      IF jsonb_typeof(attributes->'google_places') IS DISTINCT FROM 'object'
      THEN RETURN false; END IF;
      nested := attributes->'google_places';
      IF jsonb_typeof(nested->'place_id') IS DISTINCT FROM 'string'
        OR jsonb_typeof(nested->'source_class') IS DISTINCT FROM 'string'
      THEN RETURN false; END IF;
    ELSE RETURN false;
  END CASE;
  RETURN true;
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_provider_payload_types_valid_v2(text, jsonb) FROM PUBLIC, app_user;

-- 8) Update full provider payload validator (`raw_source_provider_payload_valid_v2_legacy`).
--    Matches TypeScript `isGovernedRawSourcePayloadValid` across all 12 non-channel providers.
CREATE OR REPLACE FUNCTION public.raw_source_provider_payload_valid_v2_legacy(
  p_provider_key text,
  p_payload jsonb
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  allowed_keys text[];
  attributes jsonb;
  provenance jsonb;
  identifier jsonb;
  nested jsonb;
  sub jsonb;
  item jsonb;
  external_id text;
  company_name text;
  src_url text;
  src_parts text[];
  src_host text;
  src_path text;
BEGIN
  IF jsonb_typeof(p_payload) <> 'object'
    OR NOT public.raw_source_json_shape_valid_v2(p_payload, 6, 768)
  THEN RETURN false; END IF;

  CASE p_provider_key
    WHEN 'registry' THEN allowed_keys := ARRAY[
      'attributes','country','domain','employeeCount','externalId','identifier',
      'industry','license','name','provenance','revenueUsd'
    ];
    WHEN 'directory' THEN allowed_keys := ARRAY[
      'attributes','country','domain','employeeCount','externalId','identifier',
      'industry','license','name','provenance','revenueUsd'
    ];
    WHEN 'wikidata' THEN allowed_keys := ARRAY[
      'attributes','country','domain','employeeCount','externalId','industry',
      'license','name','provenance'
    ];
    WHEN 'openstreetmap' THEN allowed_keys := ARRAY[
      'attributes','country','domain','externalId','industry','license',
      'name','provenance'
    ];
    WHEN 'trade_fair' THEN allowed_keys := ARRAY[
      'attributes','country','domain','externalId','industry','license',
      'monitoredSource','name','provenance'
    ];
    WHEN 'ted' THEN allowed_keys := ARRAY[
      'attributes','country','domain','externalId','identifier','industry',
      'license','name','provenance'
    ];
    WHEN 'openfda' THEN allowed_keys := ARRAY[
      'attributes','country','domain','externalId','identifier','industry',
      'license','name','provenance'
    ];
    WHEN 'public_web' THEN allowed_keys := ARRAY[
      'attributes','country','domain','employeeCount','externalId','industry',
      'license','name','provenance'
    ];
    WHEN 'opencorporates' THEN allowed_keys := ARRAY[
      'attributes','country','externalId','identifier','industry','license',
      'name','provenance'
    ];
    WHEN 'companies_house_registry' THEN allowed_keys := ARRAY[
      'attributes','country','externalId','identifier','industry','license',
      'name','provenance'
    ];
    WHEN 'model_web_search' THEN allowed_keys := ARRAY[
      'attributes','country','domain','externalId','name','provenance'
    ];
    WHEN 'google_places' THEN allowed_keys := ARRAY[
      'attributes','country','domain','externalId','identifier','license',
      'name','provenance'
    ];
    ELSE RETURN false;
  END CASE;

  IF NOT public.raw_source_json_keys_within_v2(
    p_payload, allowed_keys, ARRAY['attributes','name','provenance']
  ) THEN RETURN false; END IF;

  attributes := p_payload->'attributes';
  provenance := p_payload->'provenance';
  identifier := p_payload->'identifier';
  external_id := p_payload->>'externalId';
  company_name := p_payload->>'name';

  IF jsonb_typeof(attributes) <> 'object'
    OR company_name IS NULL
    OR NOT public.raw_source_provider_company_name_valid_v2(company_name)
    OR (external_id IS NOT NULL AND (
      octet_length(external_id) NOT BETWEEN 1 AND 256
      OR external_id !~ '^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$'
      OR NOT public.raw_source_text_secret_safe_v2(external_id)
      OR (p_provider_key NOT IN ('wikidata','openstreetmap','ted','openfda','opencorporates','companies_house_registry','google_places')
        AND NOT (p_provider_key = 'trade_fair' AND p_payload ? 'monitoredSource'
          AND external_id ~ '^monitored:[0-9a-f]{64}$')
        AND NOT public.raw_source_text_contact_safe_v2(external_id))
    ))
    OR (p_payload ? 'domain' AND (
      p_payload->>'domain' <> lower(p_payload->>'domain')
      OR char_length(p_payload->>'domain') > 253
      OR p_payload->>'domain' !~ '^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'
      OR NOT public.raw_source_text_secret_safe_v2(p_payload->>'domain')
    ))
    OR (p_payload ? 'country' AND p_payload->>'country' !~ '^[A-Z]{2}$')
    OR (p_payload ? 'industry' AND NOT public.raw_source_business_text_valid_v1(p_payload->>'industry', 120, 480))
    OR (p_payload ? 'employeeCount' AND (
      jsonb_typeof(p_payload->'employeeCount') <> 'number'
      OR (p_payload->>'employeeCount')::numeric NOT BETWEEN 0 AND 10000000000
      OR trunc((p_payload->>'employeeCount')::numeric) <> (p_payload->>'employeeCount')::numeric
    ))
    OR (p_payload ? 'revenueUsd' AND (
      jsonb_typeof(p_payload->'revenueUsd') <> 'number'
      OR (p_payload->>'revenueUsd')::numeric NOT BETWEEN 0 AND 1000000000000000
    ))
    OR NOT public.raw_source_identifier_valid_v2(p_provider_key, identifier)
  THEN RETURN false; END IF;

  IF NOT public.raw_source_json_keys_within_v2(
    provenance,
    ARRAY['contentHash','fetchedAt','parserVersion','sourceUrl'],
    ARRAY['contentHash','fetchedAt','parserVersion','sourceUrl']
  ) OR provenance->>'contentHash' !~ '^[0-9a-f]{64}$'
    OR NOT public.raw_source_iso_instant_valid_v1(provenance->>'fetchedAt')
    OR octet_length(provenance->>'parserVersion') NOT BETWEEN 1 AND 64
    OR provenance->>'parserVersion' !~ '^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,63}$'
    OR NOT public.raw_source_text_contact_safe_v2(provenance->>'parserVersion')
    OR NOT public.raw_source_provider_source_url_valid_v1(p_provider_key, provenance->>'sourceUrl')
  THEN RETURN false; END IF;

  src_url := provenance->>'sourceUrl';
  src_parts := regexp_match(src_url, '^https?://([a-z0-9.-]+)(?::(?:80|443))?(/[^?#]*)?');
  IF src_parts IS NULL THEN RETURN false; END IF;
  src_host := src_parts[1];
  src_path := coalesce(src_parts[2], '/');

  CASE p_provider_key
    WHEN 'registry' THEN
      IF NOT public.raw_source_json_keys_within_v2(
        attributes, ARRAY[
          'address_line_1','address_line_2','certifications','city','description',
          'employee_band','employees','founded_year','keywords','postal_code',
          'products','registration_number','registry','served_industries',
          'size_tier','trade_roles','vat_id'
        ]
      ) OR (attributes ? 'products' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'products', 50, 100, 400))
        OR (attributes ? 'keywords' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'keywords', 50, 100, 400))
        OR (attributes ? 'description' AND NOT public.raw_source_business_text_valid_v1(attributes->>'description', 1500, 4096))
        OR (attributes ? 'certifications' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'certifications', 30, 100, 400))
        OR (attributes ? 'trade_roles' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'trade_roles', 20, 64, 256))
        OR (attributes ? 'served_industries' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'served_industries', 30, 100, 400))
        OR (attributes ? 'employee_band' AND NOT public.raw_source_employee_band_valid_v1(attributes->>'employee_band'))
        OR (attributes ? 'employees' AND (
          jsonb_typeof(attributes->'employees') <> 'number'
          OR (attributes->>'employees')::numeric NOT BETWEEN 0 AND 10000000000
          OR trunc((attributes->>'employees')::numeric) <> (attributes->>'employees')::numeric
        ))
        OR (attributes ? 'size_tier' AND NOT public.raw_source_business_text_valid_v1(attributes->>'size_tier', 40, 120))
        OR (attributes ? 'founded_year' AND (
          jsonb_typeof(attributes->'founded_year') <> 'number'
          OR (attributes->>'founded_year')::numeric NOT BETWEEN 1600 AND 2100
          OR trunc((attributes->>'founded_year')::numeric) <> (attributes->>'founded_year')::numeric
        ))
        OR (attributes ? 'vat_id' AND NOT public.raw_source_vat_id_valid_v1(attributes->>'vat_id'))
        OR (attributes ? 'registration_number' AND NOT public.raw_source_registration_number_valid_v1(attributes->>'registration_number'))
        OR (attributes ? 'city' AND NOT public.raw_source_business_text_valid_v1(attributes->>'city', 120, 360))
        OR (attributes ? 'address_line_1' AND NOT public.raw_source_business_text_valid_v1(attributes->>'address_line_1', 200, 600))
        OR (attributes ? 'address_line_2' AND NOT public.raw_source_business_text_valid_v1(attributes->>'address_line_2', 200, 600))
        OR (attributes ? 'postal_code' AND NOT public.raw_source_postal_code_valid_v1(attributes->>'postal_code'))
        OR (p_payload ? 'license' AND p_payload->>'license' NOT IN ('public','licensed','byo'))
      THEN RETURN false; END IF;
      IF attributes ? 'registry' THEN
        nested := attributes->'registry';
        IF jsonb_typeof(nested) <> 'object'
          OR nested = '{}'::jsonb
          OR NOT public.raw_source_json_keys_within_v2(nested, ARRAY[
            'headquarters_address','incorporation_date','jurisdiction','legal_form',
            'previous_names','reg_number','registered_address','sic_codes','status','vat_id'
          ])
          OR (nested ? 'legal_form' AND (jsonb_typeof(nested->'legal_form') <> 'string' OR NOT public.raw_source_business_text_valid_v1(nested->>'legal_form', 120, 360)))
          OR (nested ? 'status' AND (jsonb_typeof(nested->'status') <> 'string' OR NOT public.raw_source_business_text_valid_v1(nested->>'status', 80, 240)))
          OR (nested ? 'incorporation_date' AND (jsonb_typeof(nested->'incorporation_date') <> 'string' OR NOT public.raw_source_iso_date_valid_v1(nested->>'incorporation_date')))
          OR (nested ? 'jurisdiction' AND (jsonb_typeof(nested->'jurisdiction') <> 'string' OR NOT public.raw_source_business_text_valid_v1(nested->>'jurisdiction', 64, 160)))
          OR (nested ? 'registered_address' AND (jsonb_typeof(nested->'registered_address') <> 'string' OR NOT public.raw_source_business_text_valid_v1(nested->>'registered_address', 300, 900)))
          OR (nested ? 'headquarters_address' AND (jsonb_typeof(nested->'headquarters_address') <> 'string' OR NOT public.raw_source_business_text_valid_v1(nested->>'headquarters_address', 300, 900)))
          OR (nested ? 'reg_number' AND (jsonb_typeof(nested->'reg_number') <> 'string' OR NOT public.raw_source_registration_number_valid_v1(nested->>'reg_number')))
          OR (nested ? 'vat_id' AND (jsonb_typeof(nested->'vat_id') <> 'string' OR NOT public.raw_source_vat_id_valid_v1(nested->>'vat_id')))
          OR (nested ? 'previous_names' AND (
            jsonb_typeof(nested->'previous_names') <> 'array'
            OR jsonb_array_length(nested->'previous_names') NOT BETWEEN 1 AND 20
            OR NOT public.raw_source_business_text_array_valid_v1(nested->'previous_names', 20, 160, 480)
          ))
          OR (nested ? 'sic_codes' AND (
            jsonb_typeof(nested->'sic_codes') <> 'array'
            OR jsonb_array_length(nested->'sic_codes') NOT BETWEEN 1 AND 10
            OR EXISTS (SELECT 1 FROM jsonb_array_elements(nested->'sic_codes') AS sc
              WHERE jsonb_typeof(sc) <> 'string' OR sc #>> '{}' !~ '^[A-Za-z0-9.-]{2,16}$')
          ))
        THEN RETURN false; END IF;
      END IF;

    WHEN 'directory' THEN
      IF NOT public.raw_source_json_keys_within_v2(
        attributes, ARRAY[
          'address_line_1','address_line_2','business_text','certifications','city',
          'description','detail_url','directory_address','employee_band','employees',
          'founded_year','keywords','listing_location','locations','memberships',
          'parse_source','postal_code','products','raw_trade_roles',
          'registration_number','represented_brands','served_industries','size_tier',
          'social_links','source_class','source_directory','source_kind',
          'trade_roles','unverified_social_links','vat_id','website_url'
        ],
        ARRAY['source_class','source_directory','source_kind']
      ) OR attributes->>'source_class' <> 'industry_data'
        OR attributes->>'source_kind' <> 'directory'
        OR attributes->>'source_directory' <> lower(attributes->>'source_directory')
        OR char_length(attributes->>'source_directory') > 253
        OR attributes->>'source_directory' !~ '^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'
        OR NOT public.raw_source_text_secret_safe_v2(attributes->>'source_directory')
        OR regexp_replace(src_host, '^www\.', '') IS DISTINCT FROM (attributes->>'source_directory')
        OR (attributes ? 'detail_url' AND NOT public.raw_source_non_personal_url_valid_v1(attributes->>'detail_url'))
        OR (attributes ? 'website_url' AND NOT public.raw_source_company_website_url_valid_v1(attributes->>'website_url'))
        OR (attributes ? 'products' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'products', 50, 100, 400))
        OR (attributes ? 'keywords' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'keywords', 50, 100, 400))
        OR (attributes ? 'business_text' AND NOT public.raw_source_business_text_valid_v1(attributes->>'business_text', 1000, 3000))
        OR (attributes ? 'description' AND NOT public.raw_source_business_text_valid_v1(attributes->>'description', 1500, 4096))
        OR (attributes ? 'trade_roles' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'trade_roles', 20, 64, 256))
        OR (attributes ? 'raw_trade_roles' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'raw_trade_roles', 20, 80, 320))
        OR (attributes ? 'employee_band' AND NOT public.raw_source_employee_band_valid_v1(attributes->>'employee_band'))
        OR (attributes ? 'employees' AND (
          jsonb_typeof(attributes->'employees') <> 'number'
          OR (attributes->>'employees')::numeric NOT BETWEEN 0 AND 10000000000
          OR trunc((attributes->>'employees')::numeric) <> (attributes->>'employees')::numeric
        ))
        OR (attributes ? 'size_tier' AND NOT public.raw_source_business_text_valid_v1(attributes->>'size_tier', 40, 120))
        OR (attributes ? 'founded_year' AND (
          jsonb_typeof(attributes->'founded_year') <> 'number'
          OR (attributes->>'founded_year')::numeric NOT BETWEEN 1600 AND 2100
          OR trunc((attributes->>'founded_year')::numeric) <> (attributes->>'founded_year')::numeric
        ))
        OR (attributes ? 'vat_id' AND NOT public.raw_source_vat_id_valid_v1(attributes->>'vat_id'))
        OR (attributes ? 'registration_number' AND NOT public.raw_source_registration_number_valid_v1(attributes->>'registration_number'))
        OR (attributes ? 'certifications' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'certifications', 30, 100, 400))
        OR (attributes ? 'memberships' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'memberships', 20, 100, 400))
        OR (attributes ? 'served_industries' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'served_industries', 30, 100, 400))
        OR (attributes ? 'represented_brands' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'represented_brands', 30, 120, 480))
        OR (attributes ? 'listing_location' AND NOT public.raw_source_business_text_valid_v1(attributes->>'listing_location', 160, 480))
        OR (attributes ? 'city' AND NOT public.raw_source_business_text_valid_v1(attributes->>'city', 120, 360))
        OR (attributes ? 'address_line_1' AND NOT public.raw_source_business_text_valid_v1(attributes->>'address_line_1', 200, 600))
        OR (attributes ? 'address_line_2' AND NOT public.raw_source_business_text_valid_v1(attributes->>'address_line_2', 200, 600))
        OR (attributes ? 'postal_code' AND NOT public.raw_source_postal_code_valid_v1(attributes->>'postal_code'))
        OR (attributes ? 'directory_address' AND public.directory_address_sanitized_v1(attributes->'directory_address') IS NULL)
        OR (attributes ? 'locations' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'locations', 20, 160, 480))
        OR (attributes ? 'social_links' AND (
          jsonb_typeof(attributes->'social_links') <> 'array'
          OR jsonb_array_length(attributes->'social_links') > 10
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(attributes->'social_links') AS su
            WHERE jsonb_typeof(su) <> 'string'
              OR NOT public.raw_source_company_social_url_valid_v1(
                su #>> '{}',
                coalesce(attributes->>'parse_source' IN ('nuxt_data','json_ld','cphi_json'), false)
              ))
        ))
        OR (attributes ? 'unverified_social_links' AND (
          jsonb_typeof(attributes->'unverified_social_links') <> 'array'
          OR jsonb_array_length(attributes->'unverified_social_links') > 10
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(attributes->'unverified_social_links') AS usu
            WHERE jsonb_typeof(usu) <> 'string'
              OR NOT public.raw_source_company_social_url_valid_v1(usu #>> '{}', true)
              OR NOT public.raw_source_ambiguous_social_url_v1(usu #>> '{}'))
        ))
        OR (attributes ? 'parse_source' AND attributes->>'parse_source' NOT IN ('nuxt_data','json_ld','cphi_json','dom','card','model'))
        OR (p_payload ? 'license' AND p_payload->>'license' NOT IN ('public','licensed','byo','SOURCE_SPECIFIC_RESTRICTED'))
        OR (
          p_payload ? 'domain'
          AND external_id IS DISTINCT FROM ('directory:' || (p_payload->>'domain'))
        )
        OR (
          NOT (p_payload ? 'domain')
          AND (external_id IS NULL OR left(
            external_id,
            char_length('directory:' || (attributes->>'source_directory') || ':')
          ) IS DISTINCT FROM ('directory:' || (attributes->>'source_directory') || ':'))
        )
      THEN RETURN false; END IF;

    WHEN 'wikidata' THEN
      IF NOT public.raw_source_json_keys_within_v2(
        attributes, ARRAY['latitude','longitude','source_class','wikidata_qid'],
        ARRAY['source_class','wikidata_qid']
      ) OR attributes->>'wikidata_qid' !~ '^Q[1-9]\d{0,15}$'
        OR external_id IS DISTINCT FROM ('wikidata:' || (attributes->>'wikidata_qid'))
        OR src_host IS DISTINCT FROM 'www.wikidata.org'
        OR src_path IS DISTINCT FROM ('/wiki/' || (attributes->>'wikidata_qid'))
        OR attributes->>'source_class' NOT IN ('company_registry','industry_data')
        OR (attributes ? 'latitude' AND (
          jsonb_typeof(attributes->'latitude') <> 'number'
          OR (attributes->>'latitude')::numeric NOT BETWEEN -90 AND 90))
        OR (attributes ? 'longitude' AND (
          jsonb_typeof(attributes->'longitude') <> 'number'
          OR (attributes->>'longitude')::numeric NOT BETWEEN -180 AND 180))
        OR p_payload->>'license' IS DISTINCT FROM 'CC0-1.0'
      THEN RETURN false; END IF;

    WHEN 'openstreetmap' THEN
      IF NOT public.raw_source_json_keys_within_v2(
        attributes, ARRAY['latitude','longitude','osm_id','source_class'],
        ARRAY['osm_id','source_class']
      ) OR attributes->>'osm_id' !~ '^(node|way|relation)/\d{1,20}$'
        OR external_id IS DISTINCT FROM ('osm:' || (attributes->>'osm_id'))
        OR src_host IS DISTINCT FROM 'overpass-api.de'
        OR src_path IS DISTINCT FROM '/api/interpreter'
        OR attributes->>'source_class' <> 'industry_data'
        OR (attributes ? 'latitude' AND (
          jsonb_typeof(attributes->'latitude') <> 'number'
          OR (attributes->>'latitude')::numeric NOT BETWEEN -90 AND 90))
        OR (attributes ? 'longitude' AND (
          jsonb_typeof(attributes->'longitude') <> 'number'
          OR (attributes->>'longitude')::numeric NOT BETWEEN -180 AND 180))
        OR p_payload->>'license' IS DISTINCT FROM 'ODbL-1.0'
      THEN RETURN false; END IF;

    WHEN 'trade_fair' THEN
      IF NOT public.raw_source_json_keys_within_v2(
        attributes, ARRAY[
          'certifications','city','description','distributor_candidate',
          'fair_categories','fair_signals','hall','hiring_signal','keywords',
          'pps_answers','product_details','products','represented_brands',
          'served_industries','show_objective','social_links','source_class',
          'source_fair','source_kind','stand','trade_roles','website_url'
        ]
      ) OR (attributes ? 'source_class' AND attributes->>'source_class' <> 'industry_data')
        OR (attributes ? 'hall' AND (
          jsonb_typeof(attributes->'hall') <> 'string'
          OR octet_length(attributes->>'hall') NOT BETWEEN 1 AND 40
          OR normalize(attributes->>'hall', NFKC) IS DISTINCT FROM (attributes->>'hall')
          OR (attributes->>'hall') ~ U&'(^[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]|[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]$)'
          OR (attributes->>'hall') !~ U&'^[\0030-\0039\0041-\005A\0061-\007A\00C0-\00D6\00D8-\00F6\00F8-\024F\0370-\0377\037A-\037F\0386\0388-\038A\038C\038E-\03A1\03A3-\03FF\0400-\052F\0531-\0556\0561-\0587\05D0-\05EA\0620-\064A\0660-\0669\066E-\06D3\06D5\06EE-\06FC\0900-\0D7F\0E01-\0E3A\0E40-\0E4E\0E50-\0E59\10A0-\10FF\1100-\11FF\1E00-\1EFF\3041-\3096\309D-\309F\30A1-\30FA\30FC-\30FF\3105-\312F\3131-\318E\3400-\4DBF\4E00-\9FFF\AC00-\D7A3\F900-\FAFF][\0030-\0039\0041-\005A\0061-\007A\00C0-\00D6\00D8-\00F6\00F8-\024F\0370-\0377\037A-\037F\0386\0388-\038A\038C\038E-\03A1\03A3-\03FF\0400-\052F\0531-\0556\0561-\0587\05D0-\05EA\0620-\064A\0660-\0669\066E-\06D3\06D5\06EE-\06FC\0900-\0D7F\0E01-\0E3A\0E40-\0E4E\0E50-\0E59\10A0-\10FF\1100-\11FF\1E00-\1EFF\3041-\3096\309D-\309F\30A1-\30FA\30FC-\30FF\3105-\312F\3131-\318E\3400-\4DBF\4E00-\9FFF\AC00-\D7A3\F900-\FAFF ._+&''(),/#:\30FB\FF65-]*$'
          OR translate(attributes->>'hall', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
            ~ E'(<([a-z/!?]|!--)|(javascript|vbscript)[ \\t\\n\\r\\f\\v]*:|data[ \\t\\n\\r\\f\\v]*:[ \\t\\n\\r\\f\\v]*text/html)'
          OR cardinality(regexp_split_to_array(attributes->>'hall', ' +')) > 8
          OR NOT public.raw_source_text_contact_safe_v2(attributes->>'hall')))
        OR (attributes ? 'stand' AND (
          jsonb_typeof(attributes->'stand') <> 'string'
          OR octet_length(attributes->>'stand') NOT BETWEEN 1 AND 40
          OR normalize(attributes->>'stand', NFKC) IS DISTINCT FROM (attributes->>'stand')
          OR (attributes->>'stand') ~ U&'(^[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]|[ \0009\000A\000D\000C\000B\00A0\1680\2000-\200A\2028\2029\202F\205F\3000\FEFF]$)'
          OR (attributes->>'stand') !~ U&'^[\0030-\0039\0041-\005A\0061-\007A\00C0-\00D6\00D8-\00F6\00F8-\024F\0370-\0377\037A-\037F\0386\0388-\038A\038C\038E-\03A1\03A3-\03FF\0400-\052F\0531-\0556\0561-\0587\05D0-\05EA\0620-\064A\0660-\0669\066E-\06D3\06D5\06EE-\06FC\0900-\0D7F\0E01-\0E3A\0E40-\0E4E\0E50-\0E59\10A0-\10FF\1100-\11FF\1E00-\1EFF\3041-\3096\309D-\309F\30A1-\30FA\30FC-\30FF\3105-\312F\3131-\318E\3400-\4DBF\4E00-\9FFF\AC00-\D7A3\F900-\FAFF][\0030-\0039\0041-\005A\0061-\007A\00C0-\00D6\00D8-\00F6\00F8-\024F\0370-\0377\037A-\037F\0386\0388-\038A\038C\038E-\03A1\03A3-\03FF\0400-\052F\0531-\0556\0561-\0587\05D0-\05EA\0620-\064A\0660-\0669\066E-\06D3\06D5\06EE-\06FC\0900-\0D7F\0E01-\0E3A\0E40-\0E4E\0E50-\0E59\10A0-\10FF\1100-\11FF\1E00-\1EFF\3041-\3096\309D-\309F\30A1-\30FA\30FC-\30FF\3105-\312F\3131-\318E\3400-\4DBF\4E00-\9FFF\AC00-\D7A3\F900-\FAFF ._+&''(),/#:\30FB\FF65-]*$'
          OR translate(attributes->>'stand', 'ABCDEFGHIJKLMNOPQRSTUVWXYZ', 'abcdefghijklmnopqrstuvwxyz')
            ~ E'(<([a-z/!?]|!--)|(javascript|vbscript)[ \\t\\n\\r\\f\\v]*:|data[ \\t\\n\\r\\f\\v]*:[ \\t\\n\\r\\f\\v]*text/html)'
          OR cardinality(regexp_split_to_array(attributes->>'stand', ' +')) > 8
          OR NOT public.raw_source_text_contact_safe_v2(attributes->>'stand')))
        OR (attributes ? 'hiring_signal' AND jsonb_typeof(attributes->'hiring_signal') <> 'boolean')
        OR (attributes ? 'distributor_candidate' AND jsonb_typeof(attributes->'distributor_candidate') <> 'boolean')
        OR (attributes ? 'source_fair' AND (
          jsonb_typeof(attributes->'source_fair') <> 'string'
          OR octet_length(attributes->>'source_fair') > 80
          OR attributes->>'source_fair' !~ '^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,79}$'
          OR NOT public.raw_source_text_contact_safe_v2(attributes->>'source_fair')))
        OR (attributes ? 'source_kind' AND (
          jsonb_typeof(attributes->'source_kind') <> 'string'
          OR octet_length(attributes->>'source_kind') > 80
          OR attributes->>'source_kind' !~ '^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,79}$'
          OR NOT public.raw_source_text_contact_safe_v2(attributes->>'source_kind')))
        OR (attributes ? 'products' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'products', 50, 100, 400))
        OR (attributes ? 'keywords' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'keywords', 50, 100, 400))
        OR (attributes ? 'description' AND NOT public.raw_source_business_text_valid_v1(attributes->>'description', 1500, 4096))
        OR (attributes ? 'show_objective' AND NOT public.raw_source_business_text_valid_v1(attributes->>'show_objective', 500, 2000))
        OR (attributes ? 'pps_answers' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'pps_answers', 30, 160, 640))
        OR (attributes ? 'represented_brands' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'represented_brands', 30, 120, 480))
        OR (attributes ? 'trade_roles' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'trade_roles', 20, 64, 256))
        OR (attributes ? 'certifications' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'certifications', 30, 100, 400))
        OR (attributes ? 'served_industries' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'served_industries', 30, 100, 400))
        OR (attributes ? 'city' AND NOT public.raw_source_business_text_valid_v1(attributes->>'city', 120, 360))
        OR (attributes ? 'website_url' AND NOT public.raw_source_company_website_url_valid_v1(attributes->>'website_url'))
        OR (attributes ? 'social_links' AND (
          jsonb_typeof(attributes->'social_links') <> 'array'
          OR jsonb_array_length(attributes->'social_links') > 10
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(attributes->'social_links') AS su
            WHERE jsonb_typeof(su) <> 'string'
              OR NOT public.raw_source_company_social_url_valid_v1(su #>> '{}', true))
        ))
        OR (p_payload ? 'license' AND p_payload->>'license' NOT IN ('SOURCE_SPECIFIC_RESTRICTED','public'))
      THEN RETURN false; END IF;

      IF attributes ? 'fair_categories' THEN
        IF jsonb_typeof(attributes->'fair_categories') <> 'array'
          OR jsonb_array_length(attributes->'fair_categories') > 30
        THEN RETURN false; END IF;
        FOR item IN SELECT value FROM jsonb_array_elements(attributes->'fair_categories') LOOP
          IF NOT public.raw_source_json_keys_within_v2(item, ARRAY['code','label'], ARRAY['label'])
            OR jsonb_typeof(item->'label') <> 'string'
            OR NOT public.raw_source_business_text_valid_v1(item->>'label', 160, 640)
            OR (item ? 'code' AND (
              jsonb_typeof(item->'code') <> 'string'
              OR item->>'code' !~ '^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,39}$'
              OR NOT public.raw_source_text_secret_safe_v2(item->>'code')
            ))
          THEN RETURN false; END IF;
        END LOOP;
      END IF;

      IF attributes ? 'product_details' THEN
        IF jsonb_typeof(attributes->'product_details') <> 'array'
          OR jsonb_array_length(attributes->'product_details') > 30
        THEN RETURN false; END IF;
        FOR item IN SELECT value FROM jsonb_array_elements(attributes->'product_details') LOOP
          IF NOT public.raw_source_json_keys_within_v2(
            item, ARRAY['description','isInnovative','isNew','name'], ARRAY['name']
          ) OR jsonb_typeof(item->'name') <> 'string'
            OR NOT public.raw_source_business_text_valid_v1(item->>'name', 200, 800)
            OR (item ? 'description' AND (
              jsonb_typeof(item->'description') <> 'string'
              OR NOT public.raw_source_business_text_valid_v1(item->>'description', 500, 2000)
            ))
            OR (item ? 'isNew' AND jsonb_typeof(item->'isNew') <> 'boolean')
            OR (item ? 'isInnovative' AND jsonb_typeof(item->'isInnovative') <> 'boolean')
          THEN RETURN false; END IF;
        END LOOP;
      END IF;

      IF attributes ? 'fair_signals' THEN
        nested := attributes->'fair_signals';
        IF jsonb_typeof(nested) <> 'object'
          OR nested = '{}'::jsonb
          OR NOT public.raw_source_json_keys_within_v2(nested, ARRAY[
            'exhtags','is_new_exhibitor','pavilions','product_launch','product_launch_labels'
          ])
          OR (nested ? 'is_new_exhibitor' AND jsonb_typeof(nested->'is_new_exhibitor') <> 'boolean')
          OR (nested ? 'product_launch' AND jsonb_typeof(nested->'product_launch') <> 'boolean')
          OR (nested ? 'product_launch_labels' AND NOT public.raw_source_business_text_array_valid_v1(nested->'product_launch_labels', 16, 80, 320))
          OR (nested ? 'pavilions' AND NOT public.raw_source_business_text_array_valid_v1(nested->'pavilions', 16, 80, 320))
          OR (nested ? 'exhtags' AND NOT public.raw_source_business_text_array_valid_v1(nested->'exhtags', 20, 80, 320))
        THEN RETURN false; END IF;
      END IF;

      IF p_payload ? 'monitoredSource' THEN
        nested := p_payload->'monitoredSource';
        IF NOT public.raw_source_json_keys_within_v2(
          nested,
          ARRAY['originProviderKey','sourceEntityId','sourceExternalId','sourceFetchId','sourceId','sourceKey'],
          ARRAY['originProviderKey','sourceEntityId','sourceExternalId','sourceFetchId','sourceId','sourceKey']
        ) OR nested->>'sourceId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          OR nested->>'sourceEntityId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          OR nested->>'sourceFetchId' !~ '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
          OR nested->>'originProviderKey' NOT IN ('mapyourshow','trade_fair')
          OR octet_length(nested->>'sourceExternalId') NOT BETWEEN 1 AND 256
          OR nested->>'sourceExternalId' !~ '^[A-Za-z0-9][A-Za-z0-9:._/-]{0,255}$'
          OR NOT public.raw_source_text_contact_safe_v2(nested->>'sourceExternalId')
          OR octet_length(nested->>'sourceKey') > 128
          OR nested->>'sourceKey' !~ '^[A-Za-z0-9][A-Za-z0-9._:/+-]{0,79}$'
          OR NOT public.raw_source_text_contact_safe_v2(nested->>'sourceKey')
          OR external_id IS NULL
          OR external_id !~ '^monitored:[0-9a-f]{64}$'
          OR provenance->>'parserVersion' IS DISTINCT FROM 'acquisition/company-v2'
        THEN RETURN false; END IF;
      ELSIF NOT (
        attributes ? 'source_fair'
        AND attributes->>'source_class' = 'industry_data'
        AND external_id IS NOT NULL
        AND left(external_id, char_length((attributes->>'source_fair') || ':')) = (attributes->>'source_fair') || ':'
      ) THEN RETURN false;
      END IF;

    WHEN 'ted' THEN
      IF NOT public.raw_source_json_keys_within_v2(attributes, ARRAY['ted'], ARRAY['ted'])
      THEN RETURN false; END IF;
      nested := attributes->'ted';
      IF NOT public.raw_source_json_keys_within_v2(
        nested, ARRAY[
          'buyer_city','buyer_countries','buyer_internet_address','buyer_names',
          'cpv','description_lot','notice_title','notice_type','publication_date',
          'publication_number','relationships','relationships_truncated','self_role','title_lot',
          'total_value','total_value_cur','winner_city','winner_identifier','winner_size'
        ],
        ARRAY['notice_type','publication_date','publication_number']
      ) OR nested->>'publication_number' !~ '^\d{1,9}(?:-\d{4})?$'
        OR NOT public.raw_source_iso_date_valid_v1(nested->>'publication_date')
        OR nested->>'notice_type' !~ '^(award|can|cn|pin|veat)(?:-[a-z0-9]+)*$'
        OR p_payload->>'license' IS DISTINCT FROM 'CC BY 4.0'
        OR src_host IS DISTINCT FROM 'api.ted.europa.eu'
        OR src_path IS DISTINCT FROM '/v3/notices/search'
        OR external_id IS NULL
        OR external_id !~ ('^ted:' || (nested->>'publication_number') || ':\d{1,6}$')
        OR (nested ? 'cpv' AND (
          jsonb_typeof(nested->'cpv') <> 'array'
          OR jsonb_array_length(nested->'cpv') > 50
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(nested->'cpv') AS c
            WHERE jsonb_typeof(c) <> 'string' OR c #>> '{}' !~ '^\d{8}$')))
        OR (nested ? 'buyer_countries' AND (
          jsonb_typeof(nested->'buyer_countries') <> 'array'
          OR jsonb_array_length(nested->'buyer_countries') > 50
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(nested->'buyer_countries') AS bc
            WHERE jsonb_typeof(bc) <> 'string' OR bc #>> '{}' !~ '^[A-Z]{2,3}$')))
        OR (nested ? 'buyer_names' AND NOT public.raw_source_business_text_array_valid_v1(nested->'buyer_names', 30, 200, 600))
        OR (nested ? 'buyer_city' AND NOT public.raw_source_business_text_array_valid_v1(nested->'buyer_city', 30, 120, 360))
        OR (nested ? 'buyer_internet_address' AND (
          jsonb_typeof(nested->'buyer_internet_address') <> 'array'
          OR jsonb_array_length(nested->'buyer_internet_address') > 20
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(nested->'buyer_internet_address') AS bu
            WHERE jsonb_typeof(bu) <> 'string' OR NOT public.raw_source_non_personal_url_valid_v1(bu #>> '{}'))))
        OR (nested ? 'total_value' AND (
          jsonb_typeof(nested->'total_value') <> 'number'
          OR (nested->>'total_value')::numeric NOT BETWEEN 0 AND 1000000000000000))
        OR (nested ? 'total_value_cur' AND nested->>'total_value_cur' !~ '^[A-Z]{3}$')
        OR (nested ? 'notice_title' AND NOT public.raw_source_business_text_valid_v1(nested->>'notice_title', 500, 2000))
        OR (nested ? 'title_lot' AND NOT public.raw_source_business_text_array_valid_v1(nested->'title_lot', 50, 300, 1200))
        OR (nested ? 'description_lot' AND NOT public.raw_source_business_text_array_valid_v1(nested->'description_lot', 50, 2000, 4096))
        OR (nested ? 'self_role' AND nested->>'self_role' NOT IN ('buyer','winner'))
        OR (nested ? 'relationships_truncated' AND jsonb_typeof(nested->'relationships_truncated') <> 'boolean')
        OR (nested ? 'winner_identifier' AND NOT public.raw_source_ted_national_identifier_contact_valid_v1(nested->>'winner_identifier'))
        OR (nested ? 'winner_city' AND NOT public.raw_source_business_text_valid_v1(nested->>'winner_city', 120, 360))
        OR (nested ? 'winner_size' AND NOT public.raw_source_business_text_valid_v1(nested->>'winner_size', 40, 120))
        OR (identifier IS NOT NULL AND identifier->>'value' IS DISTINCT FROM nested->>'winner_identifier')
      THEN RETURN false; END IF;

      IF nested ? 'relationships' THEN
        IF jsonb_typeof(nested->'relationships') <> 'array'
          OR jsonb_array_length(nested->'relationships') NOT BETWEEN 1 AND 50
        THEN RETURN false; END IF;
        FOR item IN SELECT value FROM jsonb_array_elements(nested->'relationships') LOOP
          IF NOT public.raw_source_json_keys_within_v2(
            item, ARRAY['country','identifier','name','role'], ARRAY['role']
          ) OR jsonb_typeof(item->'role') <> 'string'
            OR item->>'role' NOT IN ('buyer','winner')
            OR (item ? 'name' AND (
              jsonb_typeof(item->'name') <> 'string'
              OR NOT public.raw_source_business_text_valid_v1(item->>'name', 200, 600)))
            OR (item ? 'country' AND (
              jsonb_typeof(item->'country') <> 'string'
              OR item->>'country' !~ '^[A-Z]{2}$'))
            OR (item ? 'identifier' AND (
              jsonb_typeof(item->'identifier') <> 'string'
              OR NOT public.raw_source_ted_national_identifier_contact_valid_v1(item->>'identifier')))
          THEN RETURN false; END IF;
        END LOOP;
      END IF;

    WHEN 'openfda' THEN
      IF NOT public.raw_source_json_keys_within_v2(attributes, ARRAY['fda','products'], ARRAY['fda'])
      THEN RETURN false; END IF;
      nested := attributes->'fda';
      IF NOT public.raw_source_json_keys_within_v2(
        nested, ARRAY[
          'address_line_1','address_line_2','city','company_roles','created_date',
          'device_facts','disclaimer','establishment_types','fei_number',
          'initial_importer','k_number','owner_operator_numbers','postal_code',
          'product_codes','proprietary_name','reg_expiry_date_year',
          'registration_number','specification_developer','state_code','status_code'
        ]
      ) OR p_payload->>'license' IS DISTINCT FROM 'CC0-1.0'
        OR src_host IS DISTINCT FROM 'api.fda.gov'
        OR src_path IS DISTINCT FROM '/device/registrationlisting.json'
        OR NOT (nested ? 'registration_number' OR nested ? 'fei_number'
          OR jsonb_array_length(coalesce(nested->'product_codes', '[]'::jsonb)) > 0)
        OR (nested ? 'registration_number' AND nested->>'registration_number' !~ '^\d{1,32}$')
        OR (identifier IS NOT NULL AND (
          identifier->>'value' IS DISTINCT FROM nested->>'registration_number'
          OR external_id IS DISTINCT FROM ('openfda:' || (identifier->>'value'))
        ))
        OR (identifier IS NULL AND (
          nested ? 'registration_number'
          OR external_id IS NULL
          OR external_id !~ '^openfda:[0-9a-f]{64}$'
        ))
        OR (nested ? 'fei_number' AND nested->>'fei_number' !~ '^\d{1,32}$')
        OR (nested ? 'status_code' AND nested->>'status_code' !~ '^\d{1,3}$')
        OR (nested ? 'state_code' AND nested->>'state_code' !~ '^[A-Z0-9]{2,3}$')
        OR (nested ? 'initial_importer' AND jsonb_typeof(nested->'initial_importer') <> 'boolean')
        OR (nested ? 'specification_developer' AND jsonb_typeof(nested->'specification_developer') <> 'boolean')
        OR (nested ? 'created_date' AND NOT public.raw_source_iso_date_valid_v1(nested->>'created_date'))
        OR (nested ? 'city' AND NOT public.raw_source_business_text_valid_v1(nested->>'city', 120, 360))
        OR (nested ? 'address_line_1' AND NOT public.raw_source_business_text_valid_v1(nested->>'address_line_1', 200, 600))
        OR (nested ? 'address_line_2' AND NOT public.raw_source_business_text_valid_v1(nested->>'address_line_2', 200, 600))
        OR (nested ? 'postal_code' AND NOT public.raw_source_postal_code_valid_v1(nested->>'postal_code'))
        OR (nested ? 'reg_expiry_date_year' AND nested->>'reg_expiry_date_year' !~ '^\d{4}$')
        OR (nested ? 'k_number' AND (
          nested->>'k_number' !~ '^[A-Za-z0-9][A-Za-z0-9._:/-]{1,31}$'
          OR NOT public.raw_source_text_secret_safe_v2(nested->>'k_number')))
        OR (nested ? 'proprietary_name' AND NOT public.raw_source_business_text_array_valid_v1(nested->'proprietary_name', 30, 120, 480))
        OR (nested ? 'establishment_types' AND NOT public.raw_source_business_text_array_valid_v1(nested->'establishment_types', 20, 160, 640))
        OR (nested ? 'company_roles' AND (
          jsonb_typeof(nested->'company_roles') <> 'array'
          OR jsonb_array_length(nested->'company_roles') > 20
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(nested->'company_roles') AS cr
            WHERE jsonb_typeof(cr) <> 'string'
              OR cr #>> '{}' !~ '^[a-z][a-z0-9_]{1,47}$'
              OR NOT public.raw_source_text_secret_safe_v2(cr #>> '{}'))))
        OR (nested ? 'disclaimer' AND NOT public.raw_source_business_text_valid_v1(nested->>'disclaimer', 240, 720))
        OR (nested ? 'product_codes' AND (
          jsonb_typeof(nested->'product_codes') <> 'array'
          OR jsonb_array_length(nested->'product_codes') > 50
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(nested->'product_codes') AS pc
            WHERE jsonb_typeof(pc) <> 'string'
              OR pc #>> '{}' !~ '^[A-Z0-9]{2,10}$'
              OR NOT public.raw_source_text_secret_safe_v2(pc #>> '{}'))))
        OR (nested ? 'owner_operator_numbers' AND (
          jsonb_typeof(nested->'owner_operator_numbers') <> 'array'
          OR jsonb_array_length(nested->'owner_operator_numbers') > 50
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(nested->'owner_operator_numbers') AS oo
            WHERE jsonb_typeof(oo) <> 'string' OR oo #>> '{}' !~ '^\d{1,32}$')))
        OR (attributes ? 'products' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'products', 50, 100, 400))
      THEN RETURN false; END IF;

      IF nested ? 'device_facts' THEN
        sub := nested->'device_facts';
        IF jsonb_typeof(sub) <> 'object'
          OR sub = '{}'::jsonb
          OR NOT public.raw_source_json_keys_within_v2(sub, ARRAY[
            'deviceClass','deviceName','medicalSpecialtyDescription','regulationNumber'
          ])
          OR (sub ? 'deviceName' AND (jsonb_typeof(sub->'deviceName') <> 'string' OR NOT public.raw_source_business_text_valid_v1(sub->>'deviceName', 200, 800)))
          OR (sub ? 'deviceClass' AND (
            jsonb_typeof(sub->'deviceClass') <> 'string'
            OR sub->>'deviceClass' !~ '^[A-Za-z0-9._-]{1,16}$'
            OR NOT public.raw_source_text_secret_safe_v2(sub->>'deviceClass')))
          OR (sub ? 'medicalSpecialtyDescription' AND (
            jsonb_typeof(sub->'medicalSpecialtyDescription') <> 'string'
            OR NOT public.raw_source_business_text_valid_v1(sub->>'medicalSpecialtyDescription', 120, 480)))
          OR (sub ? 'regulationNumber' AND (
            jsonb_typeof(sub->'regulationNumber') <> 'string'
            OR sub->>'regulationNumber' !~ '^[A-Za-z0-9][A-Za-z0-9._-]{0,31}$'
            OR NOT public.raw_source_text_secret_safe_v2(sub->>'regulationNumber')))
        THEN RETURN false; END IF;
      END IF;

    WHEN 'public_web' THEN
      IF NOT public.raw_source_json_keys_within_v2(
        attributes, ARRAY[
          'certifications','city','description','extraction_confidence',
          'extraction_evidence_digest','founded_year','keywords','products',
          'represented_brands','served_industries','size_tier','social_links',
          'source_class','trade_roles'
        ],
        ARRAY['extraction_confidence','extraction_evidence_digest','keywords','products','source_class']
      ) OR jsonb_typeof(attributes->'extraction_confidence') <> 'number'
        OR (attributes->>'extraction_confidence')::numeric NOT BETWEEN 0 AND 1
        OR attributes->>'extraction_evidence_digest' !~ '^[0-9a-f]{64}$'
        OR attributes->>'source_class' NOT IN ('public_intelligence','industry_data')
        OR NOT (p_payload ? 'domain')
        OR external_id IS DISTINCT FROM (p_payload->>'domain')
        OR NOT (src_host = (p_payload->>'domain') OR regexp_replace(src_host, '^www\.', '') = (p_payload->>'domain'))
        OR (p_payload ? 'license' AND p_payload->>'license' NOT IN ('public','licensed','byo'))
        OR NOT public.raw_source_business_text_array_valid_v1(attributes->'products', 50, 100, 400)
        OR NOT public.raw_source_business_text_array_valid_v1(attributes->'keywords', 50, 100, 400)
        OR (attributes ? 'description' AND NOT public.raw_source_business_text_valid_v1(attributes->>'description', 1500, 4096))
        OR (attributes ? 'certifications' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'certifications', 30, 100, 400))
        OR (attributes ? 'trade_roles' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'trade_roles', 20, 64, 256))
        OR (attributes ? 'represented_brands' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'represented_brands', 30, 120, 480))
        OR (attributes ? 'served_industries' AND NOT public.raw_source_business_text_array_valid_v1(attributes->'served_industries', 30, 100, 400))
        OR (attributes ? 'size_tier' AND NOT public.raw_source_business_text_valid_v1(attributes->>'size_tier', 40, 120))
        OR (attributes ? 'founded_year' AND (
          jsonb_typeof(attributes->'founded_year') <> 'number'
          OR (attributes->>'founded_year')::numeric NOT BETWEEN 1600 AND 2100
          OR trunc((attributes->>'founded_year')::numeric) <> (attributes->>'founded_year')::numeric
        ))
        OR (attributes ? 'city' AND NOT public.raw_source_business_text_valid_v1(attributes->>'city', 120, 360))
        OR (attributes ? 'social_links' AND (
          jsonb_typeof(attributes->'social_links') <> 'array'
          OR jsonb_array_length(attributes->'social_links') > 10
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(attributes->'social_links') AS su
            WHERE jsonb_typeof(su) <> 'string'
              OR NOT public.raw_source_company_social_url_valid_v1(su #>> '{}', true))
        ))
      THEN RETURN false; END IF;

    WHEN 'opencorporates' THEN
      IF NOT public.raw_source_json_keys_within_v2(attributes, ARRAY['opencorporates'], ARRAY['opencorporates'])
        OR jsonb_typeof(attributes->'opencorporates') IS DISTINCT FROM 'object'
      THEN RETURN false; END IF;
      nested := attributes->'opencorporates';
      IF NOT public.raw_source_json_keys_within_v2(
        nested,
        ARRAY['company_number','company_type','dissolution_date','incorporation_date','jurisdiction_code','registered_address','status'],
        ARRAY['company_number','jurisdiction_code']
      ) OR NOT public.raw_source_registry_number_identifier_valid_v1(nested->>'company_number')
        OR nested->>'jurisdiction_code' !~ '^[a-z]{2}(?:_[a-z0-9]{1,3})?$'
        OR (nested ? 'status' AND (char_length(nested->>'status') > 200 OR NOT public.raw_source_text_secret_safe_v2(nested->>'status')))
        OR (nested ? 'company_type' AND (char_length(nested->>'company_type') > 200 OR NOT public.raw_source_text_secret_safe_v2(nested->>'company_type')))
        OR (nested ? 'incorporation_date' AND NOT public.raw_source_iso_date_valid_v1(nested->>'incorporation_date'))
        OR (nested ? 'dissolution_date' AND NOT public.raw_source_iso_date_valid_v1(nested->>'dissolution_date'))
        OR (nested ? 'registered_address' AND (
          octet_length(nested->>'registered_address') > 2000
          OR NOT public.raw_source_text_contact_safe_v2(nested->>'registered_address')))
        OR src_host IS DISTINCT FROM 'api.opencorporates.com'
        OR src_path IS DISTINCT FROM '/v0.4/companies/search'
        OR external_id IS NULL
        OR external_id !~ '^opencorporates:[0-9a-f]{64}$'
        OR (identifier IS NOT NULL AND (
          identifier->>'value' IS DISTINCT FROM nested->>'company_number'
          OR identifier->>'scheme' !~ '^oc-company-number:[a-z]{2}(?:_[a-z0-9]{1,3})?$'
        ))
        OR (p_payload ? 'license' AND p_payload->>'license' NOT IN ('ODbL-1.0'))
      THEN RETURN false; END IF;

    WHEN 'companies_house_registry' THEN
      IF NOT public.raw_source_json_keys_within_v2(attributes, ARRAY['ch_registry'], ARRAY['ch_registry'])
        OR jsonb_typeof(attributes->'ch_registry') IS DISTINCT FROM 'object'
      THEN RETURN false; END IF;
      nested := attributes->'ch_registry';
      IF NOT public.raw_source_json_keys_within_v2(
        nested,
        ARRAY[
          'accounts_next_due','company_number','company_status','incorporation_date',
          'last_accounts_type','long_overdue_accounts','previous_names',
          'registered_address','sic_codes'
        ],
        ARRAY['company_number']
      ) OR nested->>'company_number' !~ '^[A-Z0-9]{1,12}$'
        OR (nested ? 'company_status' AND NOT public.raw_source_business_text_valid_v1(nested->>'company_status', 64, 160))
        OR (nested ? 'sic_codes' AND (
          jsonb_typeof(nested->'sic_codes') <> 'array'
          OR jsonb_array_length(nested->'sic_codes') NOT BETWEEN 1 AND 5
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(nested->'sic_codes') AS sc
            WHERE jsonb_typeof(sc) <> 'string' OR sc #>> '{}' !~ '^\d{5}$')))
        OR (nested ? 'previous_names' AND (
          jsonb_typeof(nested->'previous_names') <> 'array'
          OR jsonb_array_length(nested->'previous_names') NOT BETWEEN 1 AND 20
          OR NOT public.raw_source_business_text_array_valid_v1(nested->'previous_names', 20, 160, 480)))
        OR (nested ? 'incorporation_date' AND NOT public.raw_source_iso_date_valid_v1(nested->>'incorporation_date'))
        OR (nested ? 'last_accounts_type' AND nested->>'last_accounts_type' !~ '^[a-z][a-z-]{0,48}$')
        OR (nested ? 'accounts_next_due' AND NOT public.raw_source_iso_date_valid_v1(nested->>'accounts_next_due'))
        OR (nested ? 'long_overdue_accounts' AND jsonb_typeof(nested->'long_overdue_accounts') <> 'boolean')
        OR (nested ? 'registered_address' AND NOT public.raw_source_business_text_valid_v1(nested->>'registered_address', 300, 900))
        OR src_host IS DISTINCT FROM 'api.company-information.service.gov.uk'
        OR src_path IS DISTINCT FROM '/search/companies'
        OR external_id IS DISTINCT FROM ('companies_house_registry:' || (nested->>'company_number'))
        OR (identifier IS NOT NULL AND (
          identifier->>'value' IS DISTINCT FROM nested->>'company_number'
          OR identifier->>'scheme' IS DISTINCT FROM 'ch-company-number'
        ))
        OR (p_payload ? 'license' AND p_payload->>'license' NOT IN ('OGL-UK-3.0'))
      THEN RETURN false; END IF;

    WHEN 'model_web_search' THEN
      IF NOT public.raw_source_json_keys_within_v2(
        attributes,
        ARRAY['discoveredBy','evidenceUrls','searchExecutor','searchQuery'],
        ARRAY['discoveredBy','evidenceUrls','searchExecutor']
      ) THEN RETURN false; END IF;
      IF attributes->>'discoveredBy' IS DISTINCT FROM 'model_web_search'
        OR attributes->>'searchExecutor' NOT IN ('deepseek','searxng','serper','brave','exa')
        OR jsonb_typeof(attributes->'evidenceUrls') <> 'array'
        OR jsonb_array_length(attributes->'evidenceUrls') NOT BETWEEN 1 AND 3
        OR EXISTS (SELECT 1 FROM jsonb_array_elements(attributes->'evidenceUrls') AS eu
          WHERE jsonb_typeof(eu) <> 'string'
            OR NOT public.raw_source_safe_https_url_v2(eu #>> '{}')
            OR public.raw_source_disallowed_social_url_v1(eu #>> '{}')
            OR public.raw_source_ambiguous_social_url_v1(eu #>> '{}'))
        OR (attributes ? 'searchQuery' AND attributes->'searchQuery' <> 'null'::jsonb AND (
          jsonb_typeof(attributes->'searchQuery') IS DISTINCT FROM 'string'
          OR char_length(attributes->>'searchQuery') > 300
          OR NOT public.raw_source_text_contact_safe_v2(attributes->>'searchQuery')
        ))
        OR p_payload ? 'identifier'
      THEN RETURN false; END IF;

    WHEN 'google_places' THEN
      IF NOT public.raw_source_json_keys_within_v2(attributes, ARRAY['google_places'], ARRAY['google_places'])
      THEN RETURN false; END IF;
      nested := attributes->'google_places';
      IF NOT public.raw_source_json_keys_within_v2(
        nested, ARRAY['place_id','source_class'], ARRAY['place_id','source_class']
      ) OR nested->>'place_id' !~ '^[A-Za-z0-9_-]{1,128}$'
        OR NOT public.raw_source_text_secret_safe_v2(nested->>'place_id')
        OR nested->>'source_class' IS DISTINCT FROM 'industry_data'
        OR NOT (p_payload ? 'domain')
        OR external_id IS NULL
        OR external_id !~ '^google_places:[0-9a-f]{64}$'
        OR identifier IS NULL
        OR identifier->>'scheme' IS DISTINCT FROM 'google-place-id'
        OR identifier->>'value' IS DISTINCT FROM nested->>'place_id'
        OR p_payload->>'license' IS DISTINCT FROM 'GOOGLE_MAPS_PLACE_ID_ONLY'
        OR src_host IS DISTINCT FROM 'places.googleapis.com'
        OR src_path IS DISTINCT FROM '/v1/places:searchText'
      THEN RETURN false; END IF;

    ELSE RETURN false;
  END CASE;

  RETURN true;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_provider_payload_valid_v2_legacy(text, jsonb) FROM PUBLIC, app_user;

-- 9) Simplify outer wrapper `raw_source_provider_payload_valid_v2` now that `_legacy` natively
--    validates all TED fields (including `self_role` & `relationships` up to 50 with `name`).
CREATE OR REPLACE FUNCTION public.raw_source_provider_payload_valid_v2(
  p_provider_key text,
  p_payload jsonb
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  company_name text;
  validation_payload jsonb;
BEGIN
  IF jsonb_typeof(p_payload) IS DISTINCT FROM 'object'
    OR jsonb_typeof(p_payload->'name') IS DISTINCT FROM 'string'
  THEN RETURN false; END IF;
  company_name := p_payload->>'name';
  IF NOT public.raw_source_provider_company_name_valid_v2(company_name)
  THEN RETURN false; END IF;

  validation_payload := jsonb_set(
    p_payload, '{name}', to_jsonb('Provider Company'::text), false
  );
  RETURN public.raw_source_provider_payload_valid_v2_status_hardening(
    p_provider_key, validation_payload
  );
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_provider_payload_valid_v2(text, jsonb) FROM PUBLIC, app_user;

-- 10) Extend `discovery_v3_channel_catalog_payload_valid` with optional industry & business attrs.
CREATE OR REPLACE FUNCTION public.discovery_v3_channel_catalog_payload_valid(p_payload jsonb)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT COALESCE(
    public.raw_source_json_shape_valid_v2(p_payload, 6, 768)
    AND public.raw_source_json_keys_within_v2(
      p_payload,
      ARRAY['attributes','country','domain','externalId','industry','license','name','provenance'],
      ARRAY['attributes','externalId','name','provenance']
    )
    AND jsonb_typeof(p_payload->'name') = 'string'
    AND public.raw_source_provider_company_name_valid_v2(p_payload->>'name')
    AND (NOT p_payload ? 'country'
      OR (jsonb_typeof(p_payload->'country') = 'string' AND p_payload->>'country' ~ '^[A-Z]{2}$'))
    AND (NOT p_payload ? 'industry'
      OR (jsonb_typeof(p_payload->'industry') = 'string'
        AND public.raw_source_business_text_valid_v1(p_payload->>'industry', 120, 480)))
    AND (NOT p_payload ? 'domain'
      OR (jsonb_typeof(p_payload->'domain') = 'string'
        AND p_payload->>'domain' = lower(p_payload->>'domain')
        AND char_length(p_payload->>'domain') <= 253
        AND p_payload->>'domain' ~ '^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$'
        AND public.raw_source_text_secret_safe_v2(p_payload->>'domain')))
    AND (NOT p_payload ? 'license'
      OR (jsonb_typeof(p_payload->'license') = 'string' AND p_payload->>'license' IN ('public','licensed','byo')))
    AND public.raw_source_json_keys_within_v2(
      p_payload->'attributes',
      ARRAY[
        'certifications','channel_id','description','keywords','products',
        'record_id','represented_brands','served_industries','social_links',
        'source_class','trade_roles','unverified_social_links'
      ],
      ARRAY['channel_id','record_id','source_class']
    )
    AND p_payload #>> '{attributes,source_class}' = 'industry_data'
    AND p_payload #>> '{attributes,channel_id}' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND p_payload #>> '{attributes,record_id}' ~ '^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$'
    AND (NOT (p_payload->'attributes') ? 'products'
      OR public.raw_source_business_text_array_valid_v1(p_payload #> '{attributes,products}', 50, 100, 400))
    AND (NOT (p_payload->'attributes') ? 'keywords'
      OR public.raw_source_business_text_array_valid_v1(p_payload #> '{attributes,keywords}', 50, 100, 400))
    AND (NOT (p_payload->'attributes') ? 'trade_roles'
      OR public.raw_source_business_text_array_valid_v1(p_payload #> '{attributes,trade_roles}', 20, 64, 256))
    AND (NOT (p_payload->'attributes') ? 'certifications'
      OR public.raw_source_business_text_array_valid_v1(p_payload #> '{attributes,certifications}', 30, 100, 400))
    AND (NOT (p_payload->'attributes') ? 'served_industries'
      OR public.raw_source_business_text_array_valid_v1(p_payload #> '{attributes,served_industries}', 30, 100, 400))
    AND (NOT (p_payload->'attributes') ? 'represented_brands'
      OR public.raw_source_business_text_array_valid_v1(p_payload #> '{attributes,represented_brands}', 30, 120, 480))
    AND (NOT (p_payload->'attributes') ? 'description'
      OR (jsonb_typeof(p_payload #> '{attributes,description}') = 'string'
        AND public.raw_source_business_text_valid_v1(p_payload #>> '{attributes,description}', 1500, 4096)))
    AND (NOT (p_payload->'attributes') ? 'social_links'
      OR (jsonb_typeof(p_payload #> '{attributes,social_links}') = 'array'
        AND jsonb_array_length(p_payload #> '{attributes,social_links}') <= 10
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(p_payload #> '{attributes,social_links}') AS su
          WHERE jsonb_typeof(su) <> 'string'
            OR NOT public.raw_source_company_social_url_valid_v1(su #>> '{}', false)
        )))
    AND (NOT (p_payload->'attributes') ? 'unverified_social_links'
      OR (jsonb_typeof(p_payload #> '{attributes,unverified_social_links}') = 'array'
        AND jsonb_array_length(p_payload #> '{attributes,unverified_social_links}') <= 10
        AND NOT EXISTS (
          SELECT 1 FROM jsonb_array_elements(p_payload #> '{attributes,unverified_social_links}') AS usu
          WHERE jsonb_typeof(usu) <> 'string'
            OR NOT public.raw_source_company_social_url_valid_v1(usu #>> '{}', true)
            OR NOT public.raw_source_ambiguous_social_url_v1(usu #>> '{}')
        )))
    AND jsonb_typeof(p_payload->'externalId') = 'string'
    AND p_payload->>'externalId' = 'channel_catalog:' || (p_payload #>> '{attributes,channel_id}') || ':' || (p_payload #>> '{attributes,record_id}')
    AND public.raw_source_json_keys_within_v2(
      p_payload->'provenance',
      ARRAY['contentHash','fetchedAt','parserVersion','sourceUrl'],
      ARRAY['contentHash','fetchedAt','parserVersion','sourceUrl']
    )
    AND p_payload #>> '{provenance,contentHash}' ~ '^[0-9a-f]{64}$'
    AND public.raw_source_iso_instant_valid_v1(p_payload #>> '{provenance,fetchedAt}')
    AND p_payload #>> '{provenance,parserVersion}' = 'channel_catalog/v1'
    AND public.raw_source_canonical_provenance_url_v1(p_payload #>> '{provenance,sourceUrl}'),
    false
  )
$function$;

REVOKE ALL ON FUNCTION public.discovery_v3_channel_catalog_payload_valid(jsonb) FROM PUBLIC, app_user;

-- 11) Patch `write_raw_source_record_v2_legacy` in place to raise ACCEPTED payload node bound
--     from 256 -> 768 (matching TS `RAW_PAYLOAD_MAX_NODES` and `raw_source_provider_payload_valid_v2_legacy`),
--     while preserving SECURITY DEFINER, search_path, and private ACL.
DO $patch_writer_bounds$
DECLARE
  definition text := pg_catalog.pg_get_functiondef('public.write_raw_source_record_v2_legacy(jsonb)'::regprocedure);
  bounds_old text := $old$CASE WHEN command_ingest_status='ACCEPTED' THEN 256 ELSE 1000 END$old$;
  bounds_new text := $new$CASE WHEN command_ingest_status='ACCEPTED' THEN 768 ELSE 1000 END$new$;
BEGIN
  IF length(definition) - length(replace(definition, bounds_old, '')) <> length(bounds_old) THEN
    RAISE EXCEPTION 'RAW_SOURCE_WRITER_LEGACY_BOUNDS_PATCH_TARGET_MISMATCH';
  END IF;
  EXECUTE replace(definition, bounds_old, bounds_new);
END
$patch_writer_bounds$;

REVOKE ALL ON FUNCTION public.write_raw_source_record_v2_legacy(jsonb) FROM PUBLIC, app_user;

-- 11a) Allow deterministic `RAW_SQL_VALIDATION_REJECTED` REJECTED receipts written after
--      per-record SAVEPOINT rollback when TS/SQL payload validation diverges (Blocker 2a).
CREATE OR REPLACE FUNCTION public.raw_source_nonaccepted_receipt_valid_v2(
  p_status text,
  p_disposition text,
  p_payload jsonb
)
RETURNS boolean
LANGUAGE plpgsql
IMMUTABLE
SET search_path = pg_catalog, public, pg_temp
AS $function$
DECLARE
  has_conflict BOOLEAN := p_payload ? 'conflictWithRawId';
BEGIN
  IF NOT public.raw_source_json_keys_within_v2(
    p_payload,
    ARRAY['_rawReceipt','reason','originalPayloadHash','originalPayloadBytes',
      'conflictWithRawId'],
    ARRAY['_rawReceipt','reason','originalPayloadHash','originalPayloadBytes']
  ) OR jsonb_typeof(p_payload->'_rawReceipt') IS DISTINCT FROM 'string'
    OR jsonb_typeof(p_payload->'reason') IS DISTINCT FROM 'string'
    OR jsonb_typeof(p_payload->'originalPayloadHash') IS DISTINCT FROM 'string'
    OR jsonb_typeof(p_payload->'originalPayloadBytes') IS DISTINCT FROM 'number'
    OR p_payload->>'originalPayloadHash' !~ '^[0-9a-f]{64}$'
    OR p_payload->>'originalPayloadBytes' !~ '^[0-9]+$'
    OR (p_payload->>'originalPayloadBytes')::NUMERIC NOT BETWEEN 1 AND 2147483647
    OR p_payload->>'reason' IS DISTINCT FROM p_disposition
  THEN RETURN false; END IF;

  IF has_conflict AND (
    p_disposition <> 'PROCESSING_KEY_DRIFT'
    OR jsonb_typeof(p_payload->'conflictWithRawId') IS DISTINCT FROM 'string'
    OR p_payload->>'conflictWithRawId' !~
      '^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$'
  ) THEN RETURN false; END IF;

  IF p_status='REJECTED' THEN
    RETURN p_payload->>'_rawReceipt'='raw-source/rejected/v1'
      AND NOT has_conflict
      AND p_disposition IN (
        'INVALID_JSON','MALFORMED_PAYLOAD','UNKNOWN_PAYLOAD_FIELD',
        'UNGOVERNED_PROVIDER_PAYLOAD','PROVIDER_PAYLOAD_SCHEMA_INVALID',
        'RAW_SQL_VALIDATION_REJECTED'
      );
  ELSIF p_status='QUARANTINED' THEN
    RETURN p_payload->>'_rawReceipt'='raw-source/quarantine/v1'
      AND p_disposition IN (
        'INVALID_PROVENANCE','SOURCE_POLICY_MISSING',
        'SOURCE_POLICY_PURPOSE_NOT_ALLOWED','SOURCE_POLICY_SUSPENDED',
        'PAYLOAD_TOO_LARGE','BATCH_LIMIT_EXCEEDED','PROCESSING_KEY_DRIFT'
      );
  END IF;
  RETURN false;
EXCEPTION WHEN OTHERS THEN
  RETURN false;
END
$function$;

REVOKE ALL ON FUNCTION public.raw_source_nonaccepted_receipt_valid_v2(text, text, jsonb) FROM PUBLIC, app_user;

-- 11b) Suggestion 7: Mark legacy DB-side canonical sanitizer deprecated (runtime uses TS canonical-company-attributes.ts).
DO $comment_legacy_sanitizer$
BEGIN
  IF to_regprocedure('public.sanitize_canonical_company_attributes_v3(jsonb)') IS NOT NULL THEN
    COMMENT ON FUNCTION public.sanitize_canonical_company_attributes_v3(jsonb) IS
      'DEPRECATED (F1 2026-12-07): historical backfill helper only; runtime canonical attribute sanitization and source-authority merging live in apps/api/src/discovery/canonical-company-attributes.ts.';
  END IF;
END
$comment_legacy_sanitizer$;

-- 12) Migration self-checks: verify security attributes, ACLs, and F1 positive/negative invariants.
DO $self_check$
DECLARE
  writer_def text;
  writer_legacy_def text;
  long_polish text := repeat('Dostawa wyrobów medycznych (Łódź, Gdańsk) ISO 13485. ', 36);
BEGIN
  -- Security attributes on SECURITY DEFINER writers
  SELECT pg_catalog.pg_get_functiondef('public.write_raw_source_record_v2(jsonb)'::regprocedure) INTO writer_def;
  SELECT pg_catalog.pg_get_functiondef('public.write_raw_source_record_v2_legacy(jsonb)'::regprocedure) INTO writer_legacy_def;
  IF strpos(writer_def, 'SECURITY DEFINER') = 0
    OR strpos(writer_legacy_def, 'SECURITY DEFINER') = 0
    OR NOT has_function_privilege('app_user', 'public.write_raw_source_record_v2(jsonb)', 'EXECUTE')
  THEN
    RAISE EXCEPTION 'F1_WRITER_SECURITY_CHECK_FAILED';
  END IF;

  -- Helper functions must never be executable by app_user or PUBLIC
  IF has_function_privilege('app_user', 'public.write_raw_source_record_v2_legacy(jsonb)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_decimal_fold_v2(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_sk_secret_free_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_mask_non_phone_tokens_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_obfuscated_email_present_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_text_secret_safe_bounded_v1(text,integer)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_text_contact_safe_bounded_v1(text,integer)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_business_text_valid_v1(text,integer,integer)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_business_text_array_valid_v1(jsonb,integer,integer,integer)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_controlled_business_term_v2(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_postal_code_valid_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_vat_id_valid_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_registration_number_valid_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_registry_number_identifier_valid_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_employee_band_valid_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_ambiguous_social_url_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_social_platform_url_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_disallowed_social_url_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_company_website_url_valid_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_non_personal_url_valid_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_company_social_url_valid_v1(text,boolean)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_iso_date_valid_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_iso_instant_valid_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_ted_national_identifier_contact_valid_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_identifier_valid_v2(text,jsonb)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_provider_payload_types_valid_v2(text,jsonb)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_provider_payload_valid_v2_legacy(text,jsonb)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_provider_payload_valid_v2(text,jsonb)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.discovery_v3_channel_catalog_payload_valid(jsonb)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_nonaccepted_receipt_valid_v2(text,text,jsonb)', 'EXECUTE')
  THEN
    RAISE EXCEPTION 'F1_HELPER_ACL_CHECK_FAILED';
  END IF;

  -- Positive invariants (including dates, standards, decimal ranges, Japanese ・, social allowlist, SQL-rejected receipt)
  IF NOT public.raw_source_controlled_business_term_v2('Kugellager und Wälzlager')
    OR NOT public.raw_source_nonaccepted_receipt_valid_v2(
      'REJECTED',
      'RAW_SQL_VALIDATION_REJECTED',
      jsonb_build_object(
        '_rawReceipt', 'raw-source/rejected/v1',
        'reason', 'RAW_SQL_VALIDATION_REJECTED',
        'originalPayloadHash', repeat('a', 64),
        'originalPayloadBytes', 128
      )
    )
    OR NOT public.raw_source_controlled_business_term_v2('液压柱塞泵')
    OR NOT public.raw_source_controlled_business_term_v2('Needle, Hypodermic, Single Lumen')
    OR NOT public.raw_source_business_text_valid_v1('Contract period 01.01.2026-31.12.2027 per EN 10204-3.1, tolerance 0.01-1000 mm, active 1990-2020', 500, 1000)
    OR NOT public.raw_source_provider_company_name_valid_v2('アイオー・エム株式会社')
    OR NOT public.raw_source_employee_band_valid_v1('1000 - 4999')
    OR NOT public.raw_source_employee_band_valid_v1('5000+')
    OR NOT public.raw_source_postal_code_valid_v1('73401-1234')
    OR NOT public.raw_source_ted_national_identifier_contact_valid_v1('RO 15788340')
    OR NOT public.raw_source_ted_national_identifier_contact_valid_v1('34604587904')
    OR NOT public.raw_source_business_text_valid_v1(rtrim(long_polish), 2000, 4096)
    OR NOT public.raw_source_company_social_url_valid_v1('https://www.linkedin.com/company/acme-gmbh', false)
    OR NOT public.raw_source_company_social_url_valid_v1('https://www.xing.com/pages/acme-gmbh', false)
    OR NOT public.raw_source_company_social_url_valid_v1('https://www.facebook.com/acme', false)
    OR NOT public.raw_source_company_social_url_valid_v1('https://www.instagram.com/acme/', true)
    OR NOT public.raw_source_company_website_url_valid_v1('https://www.acme-precision.de/')
    OR NOT public.raw_source_non_personal_url_valid_v1('https://www.acme-precision.de/company/123')
  THEN
    RAISE EXCEPTION 'F1_POSITIVE_INVARIANT_FAILED';
  END IF;

  -- Negative invariants: ASCII/IDN/Indic/Thai/Tamil emails, obfuscated emails, phones, secrets,
  -- HTML/XSS, bidi/control, leading-zero employee band, personal/action/unverified social URLs,
  -- and social URLs in website_url / non-personal URL fields
  IF public.raw_source_controlled_business_term_v2('Contact alice@example.com')
    OR public.raw_source_company_website_url_valid_v1('https://www.linkedin.com/company/acme')
    OR public.raw_source_company_website_url_valid_v1('https://www.linkedin.com/in/john-smith')
    OR public.raw_source_company_website_url_valid_v1('https://www.facebook.com/acme')
    OR public.raw_source_company_website_url_valid_v1('https://www.instagram.com/jane.doe/')
    OR public.raw_source_company_website_url_valid_v1('https://www.tiktok.com/@acme')
    OR public.raw_source_company_website_url_valid_v1('https://x.com/acme')
    OR public.raw_source_non_personal_url_valid_v1('https://www.linkedin.com/in/john-smith')
    OR public.raw_source_non_personal_url_valid_v1('https://www.facebook.com/profile.php?id=10001')
    OR public.raw_source_non_personal_url_valid_v1('https://www.facebook.com/people/John/1')
    OR public.raw_source_non_personal_url_valid_v1('https://twitter.com/intent/tweet?text=hi')
    OR public.raw_source_non_personal_url_valid_v1('https://x.com/home')
    OR public.raw_source_non_personal_url_valid_v1('https://www.instagram.com/jane.doe/')
    OR public.raw_source_non_personal_url_valid_v1('https://lnkd.in/abc')
    OR public.raw_source_controlled_business_term_v2('संपर्क@डाटामेल.भारत')
    OR public.raw_source_controlled_business_term_v2('ติดต่อ@ตัวอย่าง.ไทย')
    OR public.raw_source_controlled_business_term_v2('வணிகம்@உதாரணம்.இந்தியா')
    OR public.raw_source_controlled_business_term_v2('sales [at] acme.de')
    OR public.raw_source_controlled_business_term_v2('Call +49 30 12345678')
    OR public.raw_source_controlled_business_term_v2('０３０１２３４５６７')
    OR public.raw_source_controlled_business_term_v2('sk-proj-1234567890abcdef')
    OR public.raw_source_controlled_business_term_v2('<script>alert(1)</script>')
    OR public.raw_source_controlled_business_term_v2('javascript:alert(1)')
    OR public.raw_source_controlled_business_term_v2(U&'pump\202Etest')
    OR public.raw_source_controlled_business_term_v2(repeat('a', 101))
    OR public.raw_source_employee_band_valid_v1('030-1234567')
    OR public.raw_source_employee_band_valid_v1('500-200')
    OR public.raw_source_company_social_url_valid_v1('https://www.linkedin.com/in/john-smith', true)
    OR public.raw_source_company_social_url_valid_v1('https://www.xing.com/profile/Hans_Mueller', true)
    OR public.raw_source_company_social_url_valid_v1('https://www.facebook.com/profile.php?id=10001', true)
    OR public.raw_source_company_social_url_valid_v1('https://www.facebook.com/people/John/1', true)
    OR public.raw_source_company_social_url_valid_v1('https://twitter.com/intent/tweet?text=hi', true)
    OR public.raw_source_company_social_url_valid_v1('https://x.com/home', true)
    OR public.raw_source_company_social_url_valid_v1('https://www.instagram.com/jane.doe/', false)
    OR public.raw_source_company_social_url_valid_v1('https://x.com/acme', false)
    OR public.raw_source_iso_date_valid_v1('2026-02-30')
  THEN
    RAISE EXCEPTION 'F1_NEGATIVE_INVARIANT_FAILED';
  END IF;
END
$self_check$;

COMMIT;
