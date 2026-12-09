-- 联系方式全覆盖 PR-2：F1 原始源社媒与商务通讯 URL 契约扩充（1:1 镜像 TS `raw-source-field-contract.ts`）
--
-- 变更：
--  1. 从 `DISALLOWED_SOCIAL_SHORTENER_OR_MESSENGER_HOST_RE` 移出正规商务通讯域名
--     `wa.me`、`whatsapp.com`、`t.me`、`telegram.me`，保留并补齐盲短链拦截（`bit.ly`、`tinyurl.com` 等）；
--  2. 将 `t.me`、`telegram.me`、`vk.com` 并入模糊主体平台集合（`raw_source_ambiguous_social_url_v1`），
--     与 `instagram.com / tiktok.com / x.com` 同口径：第三方来源只能进 `unverified_social_links`，
--     非个人 URL 校验（`raw_source_non_personal_url_valid_v1`）拒收；
--  3. 严格收紧路径与子域：
--     - `wa.me` 仅放行 `wa.me` / `www.wa.me` 的 `/message/<code>`；
--     - `whatsapp.com` 仅放行 `whatsapp.com` / `www.whatsapp.com` 的 `/channel/<code>`（拦截 `faq.` / `business.` 等子域）；
--     - `line.me` 仅放行 `@` / `%40` 官方号（拒收 `~` 个人号），并放行 `lin.ee`；
--     - Kakao 仅放行 `pf.kakao.com`（非 share/login）与 `open.kakao.com/o/`（拒收 `open.kakao.com/me/` 个人页）；
--     - `vk.com` 拦截 `/id<数字>`、`/wall*` 贴文与分享/登录路径；`t.me` 拦截 `/c/` 私有群消息；
--  4. 所有函数显式 `REVOKE ALL ... FROM PUBLIC, app_user`（最小权限），并附自检 DO 块验证正反不变量。

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

-- Ambiguous personal-vs-company social host predicate (mirrors TS `isAmbiguousSubjectSocialUrl`).
CREATE OR REPLACE FUNCTION public.raw_source_ambiguous_social_url_v1(p_value text)
RETURNS boolean
LANGUAGE sql
IMMUTABLE
STRICT
SET search_path = pg_catalog, public, pg_temp
AS $function$
  SELECT COALESCE(
    lower(substring(p_value FROM '^https?://([A-Za-z0-9.-]+)(?:[:/?#]|$)'))
      ~ '^(?:[a-z0-9-]+\.)*(?:instagram\.com|tiktok\.com|x\.com|twitter\.com|threads\.net|t\.me|telegram\.me|vk\.com)$',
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
      ~ '^(?:[a-z0-9-]+\.)*(?:linkedin\.com|xing\.com|facebook\.com|fb\.com|twitter\.com|x\.com|youtube\.com|youtu\.be|instagram\.com|vimeo\.com|github\.com|tiktok\.com|pinterest\.com|threads\.net|lnkd\.in|t\.co|fb\.me|t\.me|telegram\.me|wa\.me|whatsapp\.com|vk\.com|line\.me|lin\.ee|zalo\.me|pf\.kakao\.com|open\.kakao\.com|weibo\.com|reddit\.com|snapchat\.com|bit\.ly|tinyurl\.com|ow\.ly|is\.gd|rebrand\.ly|rb\.gy|cutt\.ly|shorturl\.at|goo\.gl|t\.ly)$',
    false
  )
$function$;

REVOKE ALL ON FUNCTION public.raw_source_social_platform_url_v1(text) FROM PUBLIC, app_user;

-- Personal social profile / social action endpoint / blind shortener block (mirrors TS `isDisallowedSocialUrl`).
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
  IF host_part !~ '^(?:[a-z0-9-]+\.)*(?:linkedin\.com|xing\.com|facebook\.com|fb\.com|twitter\.com|x\.com|youtube\.com|youtu\.be|instagram\.com|vimeo\.com|github\.com|tiktok\.com|pinterest\.com|threads\.net|lnkd\.in|t\.co|fb\.me|t\.me|telegram\.me|wa\.me|whatsapp\.com|vk\.com|line\.me|lin\.ee|zalo\.me|pf\.kakao\.com|open\.kakao\.com|weibo\.com|reddit\.com|snapchat\.com|bit\.ly|tinyurl\.com|ow\.ly|is\.gd|rebrand\.ly|rb\.gy|cutt\.ly|shorturl\.at|goo\.gl|t\.ly)$' THEN
    RETURN false;
  END IF;
  IF host_part ~ '^(?:[a-z0-9-]+\.)*(?:lnkd\.in|t\.co|fb\.me|snapchat\.com|bit\.ly|tinyurl\.com|ow\.ly|is\.gd|rebrand\.ly|rb\.gy|cutt\.ly|shorturl\.at|goo\.gl|t\.ly)$' THEN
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
  IF host_part = 'wa.me' OR right(host_part, 6) = '.wa.me' THEN
    RETURN NOT (
      (host_part = 'wa.me' OR host_part = 'www.wa.me')
      AND path_lower ~ '^/message/[a-z0-9_-]{4,128}/?$'
    );
  END IF;
  IF host_part = 'whatsapp.com' OR right(host_part, 13) = '.whatsapp.com' THEN
    RETURN NOT (
      (host_part = 'whatsapp.com' OR host_part = 'www.whatsapp.com')
      AND path_lower ~ '^/channel/[a-z0-9_-]{4,128}/?$'
    );
  END IF;
  IF host_part = 't.me' OR right(host_part, 5) = '.t.me'
    OR host_part = 'telegram.me' OR right(host_part, 12) = '.telegram.me'
  THEN
    RETURN path_lower ~ '^/(?:\+|(?:c|share|addstickers|joinchat|proxy|socks|login|iv)(?:/|$))';
  END IF;
  IF host_part = 'vk.com' OR right(host_part, 7) = '.vk.com' THEN
    RETURN path_lower ~ '^/(?:id[0-9]+(?:/|$)|share(?:\.php)?(?:/|$)|login(?:/|$)|join(?:/|$)|feed(?:/|$)|im(?:/|$)|search(?:/|$)|wall(?:[-0-9_/]|$)|video(?:/|$))';
  END IF;
  IF host_part = 'line.me' OR right(host_part, 8) = '.line.me' THEN
    RETURN path_lower !~ '^/(?:r/)?ti/p/(?:@|%40)[^/?#]+';
  END IF;
  IF host_part = 'lin.ee' OR right(host_part, 7) = '.lin.ee'
    OR host_part = 'zalo.me' OR right(host_part, 8) = '.zalo.me'
  THEN
    RETURN path_lower ~ '^/(?:share|login|download)(?:/|$)';
  END IF;
  IF host_part = 'pf.kakao.com' OR right(host_part, 13) = '.pf.kakao.com' THEN
    RETURN path_lower ~ '^/(?:share|login)(?:/|$)';
  END IF;
  IF host_part = 'open.kakao.com' OR right(host_part, 15) = '.open.kakao.com' THEN
    RETURN path_lower !~ '^/o/[^/?#]+';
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

-- Company-level social & controlled business-IM URL check (mirrors TS `isCompanySocialUrlShape`).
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
  IF host_part !~ '^(?:[a-z0-9-]+\.)*(?:linkedin\.com|xing\.com|facebook\.com|fb\.com|twitter\.com|x\.com|youtube\.com|youtu\.be|instagram\.com|vimeo\.com|github\.com|tiktok\.com|pinterest\.com|threads\.net|wa\.me|whatsapp\.com|t\.me|telegram\.me|vk\.com|line\.me|lin\.ee|zalo\.me|pf\.kakao\.com|open\.kakao\.com)$' THEN
    RETURN false;
  END IF;
  IF NOT p_allow_ambiguous
    AND host_part ~ '^(?:[a-z0-9-]+\.)*(?:instagram\.com|tiktok\.com|x\.com|twitter\.com|threads\.net|t\.me|telegram\.me|vk\.com)$'
  THEN
    RETURN false;
  END IF;
  IF host_part = 'linkedin.com' OR right(host_part, 13) = '.linkedin.com' THEN
    RETURN path_lower ~ '^/(?:company|showcase|school)/[^/?#]+';
  END IF;
  IF host_part = 'xing.com' OR right(host_part, 9) = '.xing.com' THEN
    RETURN path_lower ~ '^/(?:pages|companies)/[^/?#]+';
  END IF;
  IF host_part = 'wa.me' OR right(host_part, 6) = '.wa.me' THEN
    RETURN (host_part = 'wa.me' OR host_part = 'www.wa.me')
      AND path_lower ~ '^/message/[a-z0-9_-]{4,128}/?$';
  END IF;
  IF host_part = 'whatsapp.com' OR right(host_part, 13) = '.whatsapp.com' THEN
    RETURN (host_part = 'whatsapp.com' OR host_part = 'www.whatsapp.com')
      AND path_lower ~ '^/channel/[a-z0-9_-]{4,128}/?$';
  END IF;
  IF host_part = 't.me' OR right(host_part, 5) = '.t.me'
    OR host_part = 'telegram.me' OR right(host_part, 12) = '.telegram.me'
  THEN
    RETURN path_lower !~ '^/(?:\+|(?:c|share|addstickers|joinchat|proxy|socks|login|iv)(?:/|$))';
  END IF;
  IF host_part = 'vk.com' OR right(host_part, 7) = '.vk.com' THEN
    RETURN path_lower !~ '^/(?:id[0-9]+(?:/|$)|share(?:\.php)?(?:/|$)|login(?:/|$)|join(?:/|$)|feed(?:/|$)|im(?:/|$)|search(?:/|$)|wall(?:[-0-9_/]|$)|video(?:/|$))';
  END IF;
  IF host_part = 'line.me' OR right(host_part, 8) = '.line.me' THEN
    RETURN path_lower ~ '^/(?:r/)?ti/p/(?:@|%40)[^/?#]+';
  END IF;
  IF host_part = 'lin.ee' OR right(host_part, 7) = '.lin.ee'
    OR host_part = 'zalo.me' OR right(host_part, 8) = '.zalo.me'
  THEN
    RETURN path_lower !~ '^/(?:share|login|download)(?:/|$)';
  END IF;
  IF host_part = 'pf.kakao.com' OR right(host_part, 13) = '.pf.kakao.com' THEN
    RETURN path_lower !~ '^/(?:share|login)(?:/|$)';
  END IF;
  IF host_part = 'open.kakao.com' OR right(host_part, 15) = '.open.kakao.com' THEN
    RETURN path_lower ~ '^/o/[^/?#]+';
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

DO $self_check$
BEGIN
  -- ACL check: app_user must not have EXECUTE on raw_source helper functions.
  IF has_function_privilege('app_user', 'public.raw_source_ambiguous_social_url_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_social_platform_url_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_disallowed_social_url_v1(text)', 'EXECUTE')
    OR has_function_privilege('app_user', 'public.raw_source_company_social_url_valid_v1(text,boolean)', 'EXECUTE')
  THEN
    RAISE EXCEPTION 'F1_IM_SOCIAL_ACL_CHECK_FAILED';
  END IF;

  -- Positive invariants: controlled business IM & unambiguous company social URLs accepted
  IF NOT public.raw_source_company_social_url_valid_v1('https://wa.me/message/ABC123XYZ', false)
    OR NOT public.raw_source_company_social_url_valid_v1('https://www.whatsapp.com/channel/0029VaABCdef', false)
    OR NOT public.raw_source_company_social_url_valid_v1('https://t.me/acme_official', true)
    OR NOT public.raw_source_company_social_url_valid_v1('https://vk.com/acme_gmbh', true)
    OR NOT public.raw_source_company_social_url_valid_v1('https://line.me/R/ti/p/@acme', false)
    OR NOT public.raw_source_company_social_url_valid_v1('https://line.me/R/ti/p/%40acme', false)
    OR NOT public.raw_source_company_social_url_valid_v1('https://lin.ee/AbCd123', false)
    OR NOT public.raw_source_company_social_url_valid_v1('https://zalo.me/acme_official', false)
    OR NOT public.raw_source_company_social_url_valid_v1('https://pf.kakao.com/_xabc12', false)
    OR NOT public.raw_source_company_social_url_valid_v1('https://open.kakao.com/o/sAbCdEf', false)
    OR NOT public.raw_source_company_social_url_valid_v1('https://www.linkedin.com/company/acme-gmbh', false)
    OR NOT public.raw_source_company_social_url_valid_v1('https://www.xing.com/pages/acme-gmbh', false)
  THEN
    RAISE EXCEPTION 'F1_IM_SOCIAL_POSITIVE_INVARIANT_FAILED';
  END IF;

  -- Negative invariants (incl. M2 counterexamples): blind shorteners, personal profiles, share links,
  -- numeric phone URLs, ambiguous Telegram/VK under allow_ambiguous=false & non_personal_url_valid,
  -- personal LINE ~id, personal Kakao /me/, vk.com/wall-*, non-www WhatsApp subdomains rejected;
  -- business IM URLs never admitted as official company website_url.
  IF public.raw_source_company_social_url_valid_v1('https://bit.ly/abc123', true)
    OR public.raw_source_company_social_url_valid_v1('https://tinyurl.com/abc123', true)
    OR public.raw_source_company_social_url_valid_v1('https://lnkd.in/abc123', true)
    OR public.raw_source_company_social_url_valid_v1('https://wa.me/5215512345678', true)
    OR public.raw_source_company_social_url_valid_v1('https://api.whatsapp.com/send?phone=5215512345678', true)
    OR public.raw_source_company_social_url_valid_v1('https://faq.whatsapp.com/channel/abcd', true)
    OR public.raw_source_company_social_url_valid_v1('https://business.whatsapp.com/channel/abcd', true)
    OR public.raw_source_company_social_url_valid_v1('https://t.me/share/url', true)
    OR public.raw_source_company_social_url_valid_v1('https://t.me/c/123456/78', true)
    OR public.raw_source_company_social_url_valid_v1('https://t.me/ivan_petrov', false)
    OR public.raw_source_company_social_url_valid_v1('https://telegram.me/ivan_petrov', false)
    OR public.raw_source_company_social_url_valid_v1('https://vk.com/id12345', true)
    OR public.raw_source_company_social_url_valid_v1('https://vk.com/wall-12345_67', true)
    OR public.raw_source_company_social_url_valid_v1('https://vk.com/durov', false)
    OR public.raw_source_company_social_url_valid_v1('https://line.me/ti/p/~ivan.line', true)
    OR public.raw_source_company_social_url_valid_v1('https://open.kakao.com/me/ivan', true)
    OR public.raw_source_company_social_url_valid_v1('https://www.linkedin.com/in/john-smith', true)
    OR public.raw_source_company_social_url_valid_v1('https://www.xing.com/profile/Hans_Mueller', true)
    OR public.raw_source_company_website_url_valid_v1('https://t.me/acme_official')
    OR public.raw_source_company_website_url_valid_v1('https://line.me/R/ti/p/@acme')
    OR public.raw_source_company_website_url_valid_v1('https://zalo.me/acme_official')
    OR public.raw_source_company_website_url_valid_v1('https://pf.kakao.com/_xabc12')
    OR public.raw_source_company_website_url_valid_v1('https://bit.ly/abc123')
    OR public.raw_source_non_personal_url_valid_v1('https://bit.ly/abc123')
    OR public.raw_source_non_personal_url_valid_v1('https://tinyurl.com/abc123')
    OR public.raw_source_non_personal_url_valid_v1('https://vk.com/id12345')
    OR public.raw_source_non_personal_url_valid_v1('https://vk.com/durov')
    OR public.raw_source_non_personal_url_valid_v1('https://vk.com/wall-12345_67')
    OR public.raw_source_non_personal_url_valid_v1('https://t.me/ivan_petrov')
    OR public.raw_source_non_personal_url_valid_v1('https://telegram.me/acme')
    OR public.raw_source_non_personal_url_valid_v1('https://line.me/ti/p/~ivan.line')
    OR public.raw_source_non_personal_url_valid_v1('https://open.kakao.com/me/ivan')
    OR public.raw_source_non_personal_url_valid_v1('https://faq.whatsapp.com/channel/abcd')
  THEN
    RAISE EXCEPTION 'F1_IM_SOCIAL_NEGATIVE_INVARIANT_FAILED';
  END IF;
END
$self_check$;

COMMIT;
