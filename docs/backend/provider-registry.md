# 获客来源目录

引擎支持的发现、公司富集、联系人查找与邮箱核验数据源登记在机器目录 [docs/governance/provider-registry.json](../governance/provider-registry.json)（结构约束见 [provider-registry.schema.json](../governance/provider-registry.schema.json)）。一个数据源在某次寻源里能否真正被调用，同时取决于代码实现、平台目录启用状态、来源政策、外部凭据和执行限额，不要只凭登记表判断线上可用性。

## 核对口径

| 想确认什么 | 从哪里看 |
| --- | --- |
| 来源标识、分类、用途、许可和个人数据级别 | [provider-registry.json](../governance/provider-registry.json) 中的 `source_classes`、`purpose`、`license`、`personal_data_class`、`call_gates` |
| 源分类白名单与运行时注册 | [provider-source-classes.json](../../apps/api/src/discovery/provider-source-classes.json) 与 [provider.registry.ts](../../apps/api/src/discovery/provider.registry.ts) |
| 具体适配器实现代码 | [寻源适配器](../../apps/api/src/discovery/providers/)、[联系人查找](../../apps/api/src/enrichment/finders/)、[邮箱核验](../../apps/api/src/enrichment/verification/) |
| 部署初始化默认启停与来源政策 | [seed-platform-catalogs.mts](../../apps/api/scripts/seed-platform-catalogs.mts) 与运行库中的 `data_provider`、`source_policy` 表 |
| 调用限额、日配额与控制门 | [execution-limits](../../apps/api/src/execution-limits/) 及对应环境变量（凭据开关、每日调用上限） |
| 接口对外暴露的可用来源 | `GET /api/v1/data-providers`（字段见 [OpenAPI](../../packages/contracts/openapi/openapi.json)） |

## 补充说明

- 机器目录中的 `status`（如 `IMPLEMENTED` / `PARTIAL`）只表示代码实现状态，不代表当前环境已经启用或外部接口健康。
- 本仓仅保留少量耐久回归脚本（位于 `scripts/regression/`），常规来源单测不在仓内保留，`test_paths` 留空。历史测试在 `evidence_refs` 标为 `HISTORICAL_EVIDENCE`，用 `git show <提交号>:<路径>` 阅读删除前的版本。没有提交号的迁移路径直接在本仓查阅。合同检查需要本地 Git 历史包含引用的文件对象。它只核对对象类型，不执行历史测试，也不将其计入当前覆盖。
- 逐个来源按 `key` 核对同一环境、版本和时间窗的实际启用、请求记录、返回及去重后新增买家。默认开关不代替实际配置，返回条数不代替净增。缺记录或无法归因时各项分别记未知。
- 渠道与数据源由平台管理员统一启停。核对租户可用范围时，分别检查前端入口、服务端权限及实际调用。按字段抽查 Raw、企业与线索投影，反查来源标识、采集时间和许可。缺失或无法关联的字段单列，按[产品范围](../product-scope.md#个人数据隔离红线)核对个人数据隔离与再分发约束。

## 公开网站与数据保留

- 抓取工具首次检查未单独登记的官网时，在 `public_website_registration` 按域名登记一次，使用 `public_web:company_site` 策略。登记只记录访问意图，不代表页面抓取成功，也不授予 API 权限。已单独登记的站点策略（含大小写、`www.` 及上级域覆盖）优先于默认官网策略，不会回退写入 `public_website_registration`。公开抓取来源的用途差异留痕，调用方仍需使用工具声明的用途。
- `SOURCE_SUSPENSION_ENFORCED` 恢复按公开网页暂停名单拦截，`ROBOTS_DISALLOW_ENFORCED` 恢复按 robots 路径拦截；两项默认只记录，仅放宽 `access_mode='crawl'` 的公开网页，接口类来源（`access_mode='api'`）的暂停与用途限制始终拦截。访问控制、出口安全、退避和同域排队继续生效。普通抓取默认间隔 1.5 秒，robots 间隔最多按 60 秒执行，任务剩余时间不足时放弃本次请求。
- `SOURCE_ENTITY_RETENTION_ENABLED` 开启来源联系人和事件定时清理。启用时新记录分别使用 `SOURCE_ENTITY_CONTACT_RETENTION_DAYS`（默认 180 天）和 `SOURCE_ENTITY_EVENT_RETENTION_DAYS`（默认 90 天），取与来源期限的较短者。关闭时新记录以 9999 年末表示长期保留。切换不重写历史期限，开启后会处理已有到期行，主动擦除仍然独立执行。
- 部署时通过 `seed-platform-catalogs` 写入法域策略 v2，再启动 API 和 Worker。数据处理默认允许，证据状态与合法依据引用保留在判定日志，明确禁联和显式拒绝继续生效。数据处理许可不授予发信许可。
- Google Places 商家资料可含地址、电话、经纬度、评分、评分数和最多五条不含作者信息的评论正文。原始数据默认保留 365 天，诊断结果最多 14 天。只有开启 `GOOGLE_PLACES_INCLUDE_REVIEWS` 才请求评论。启用前确认[提供方许可](https://developers.google.com/maps/documentation/places/web-service/policies)及[字段计费档](https://developers.google.com/maps/documentation/places/web-service/text-search)，代码开关不构成提供方授权。已写入的历史期限和旧版回放不会自动补齐。
- 上述四个新增布尔环境变量均兼容 `true`、`on`、`1`、`yes`（忽略首尾空白与大小写），其余值或未设置视为关闭。

### 迁移 `20261215090000_public_website_policy` 前向回退步骤

只做应急止血时，可直接将 `SOURCE_SUSPENSION_ENFORCED=true`、`ROBOTS_DISALLOW_ENFORCED=true` 并保持 `GOOGLE_PLACES_INCLUDE_REVIEWS` 关闭，无需改库。若需完整回退至迁移前口径：

1. 先将 API 与 Worker 回退到迁移前版本（旧版代码自动读取保留的 `jurisdiction_policy` v1 规则，不会读写 `public_website_registration`）。
2. 以下是针对该迁移版本的回退示例。先在隔离副本核对目标函数定义、超期记录和约束名称，演练两段事务并验证登记记录及原始记录数量不变。取得迁移授权后由数据库属主执行。脚本保留 `public.public_website_registration` 表及已落库的原始记录，不删表、不删业务数据；在恢复 24 小时诊断 `CHECK` 约束前，先将运行期间已写入的超 24 小时 `google_places` / `supplementary` 诊断记录截断到 24 小时窗口，避免 `VALIDATE CONSTRAINT` 触发 `23514`，并同步恢复 `places.googleapis.com` 的 `retention_days = 1` 及原校验函数。

```sql
-- 事务 1：恢复来源期限、处理超期诊断记录、恢复原函数并挂上 NOT VALID 约束
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL row_security = off;

-- 1) 恢复 places.googleapis.com 与 source_compliance_matrix(google_places) 至 1 天留存口径
UPDATE public.source_policy
SET retention_days = 1,
    personal_data = false,
    updated_at = now(),
    notes = '前向回退：恢复 Google Places 1 天留存策略（Place ID 最小留存）。'
WHERE domain = 'places.googleapis.com'
  AND access_mode = 'api'
  AND retention_days <> 1;

UPDATE public.source_compliance_matrix
SET retention_days = 1,
    personal_data_class = 'COMPANY_ONLY',
    license_classification = 'GOOGLE_MAPS_TERMS_3_2_3_PLACE_ID_ONLY',
    updated_at = now(),
    notes = '前向回退：恢复 Google Places 1 天留存与 Place ID 许可分类。'
WHERE source_key = 'google_places'
  AND license_classification = 'GOOGLE_MAPS_PLACES';

-- 2) 恢复 24 小时诊断约束前，先截断已写入的超 24 小时诊断记录（避免 VALIDATE 报 23514）
UPDATE public.discovery_provider_result_capture
SET expires_at = captured_at + interval '24 hours'
WHERE provider_key = 'google_places'
  AND expires_at > captured_at + interval '24 hours';

UPDATE public.discovery_provider_result_item
SET expires_at = LEAST(expires_at, statement_timestamp() + interval '24 hours')
WHERE (provider_key = 'google_places' OR request_source = 'supplementary')
  AND expires_at > statement_timestamp() + interval '24 hours';

ALTER TABLE public.discovery_provider_result_capture
  DROP CONSTRAINT discovery_provider_result_capture_check,
  ADD CONSTRAINT discovery_provider_result_capture_check
  CHECK (expires_at <= captured_at + CASE WHEN provider_key = 'google_places' THEN interval '24 hours' ELSE interval '336 hours' END) NOT VALID;

ALTER TABLE public.discovery_provider_result_item
  DROP CONSTRAINT discovery_provider_result_item_check1,
  ADD CONSTRAINT discovery_provider_result_item_check1
  CHECK (expires_at <= statement_timestamp() + CASE
    WHEN provider_key = 'google_places' OR request_source = 'supplementary' THEN interval '24 hours 1 minute'
    ELSE interval '336 hours 1 minute' END) NOT VALID;

-- 3) 恢复 directory_policy_revision_v1（仅 APPROVED 且含 discovery 用途）
CREATE OR REPLACE FUNCTION public.directory_policy_revision_v1(p_policy public.source_policy)
RETURNS text LANGUAGE sql STABLE SET search_path = pg_catalog, public, pg_temp AS $$
  SELECT CASE WHEN (p_policy).review_status = 'APPROVED' AND (p_policy).retention_days > 0
    AND CASE WHEN jsonb_typeof((p_policy).allowed_purpose) = 'array' THEN
      (p_policy).allowed_purpose ? 'discovery'
      AND NOT EXISTS (SELECT 1 FROM jsonb_array_elements((p_policy).allowed_purpose) AS value
                      WHERE jsonb_typeof(value) <> 'string')
    ELSE false END
  THEN encode(public.digest(jsonb_build_array(
    (p_policy).id, (p_policy).domain, (p_policy).source_type, (p_policy).access_mode,
    (p_policy).allowed_paths, (p_policy).disallowed_paths, (p_policy).robots_status,
    (p_policy).terms_status, (p_policy).personal_data, (p_policy).allowed_purpose,
    (p_policy).crawl_delay_ms, (p_policy).retention_days, (p_policy).review_status,
    (p_policy).updated_at
  )::text, 'sha256'), 'hex') END;
$$;

-- 4) 恢复 raw_source_policy_binding_v3（移除公开抓取暂停/用途放宽分支）
DO $rollback$
DECLARE
  body text := pg_get_functiondef('public.raw_source_policy_binding_v3(text,text,text,jsonb,uuid,integer)'::regprocedure);
  fields_new text := 'policy."updated_at",policy."allowed_purpose",policy."access_mode"';
  fields_old text := 'policy."updated_at",policy."allowed_purpose"';
  covering_new text := $new$CASE WHEN candidate.access_mode = 'crawl'
    AND candidate.review_status = 'SUSPENDED' AND p_provider_key IN ('public_web','model_web_search','directory')
    THEN 'APPROVED' ELSE candidate.review_status END AS review_status$new$;
  covering_old text := $old$candidate."review_status" AS review_status$old$;
  gate_new text := $new$IF p_ingest_status='ACCEPTED' AND (NOT purpose_allowed
    OR bound_policy.review_status IS DISTINCT FROM 'APPROVED')
    AND NOT (bound_policy.access_mode = 'crawl' AND bound_policy.review_status IN ('APPROVED','SUSPENDED')
      AND p_provider_key IN ('public_web','model_web_search','directory'))$new$;
  gate_old text := $old$IF p_ingest_status='ACCEPTED' AND (NOT purpose_allowed
    OR bound_policy.review_status IS DISTINCT FROM 'APPROVED')$old$;
BEGIN
  IF strpos(body, fields_new) = 0 OR strpos(body, covering_new) = 0 OR strpos(body, gate_new) = 0 THEN
    RAISE EXCEPTION 'unexpected raw_source_policy_binding_v3 definition for rollback';
  END IF;
  body := replace(body, fields_new, fields_old);
  body := replace(body, covering_new, covering_old);
  EXECUTE replace(body, gate_new, gate_old);
END
$rollback$;
REVOKE ALL ON FUNCTION public.raw_source_policy_binding_v3(text,text,text,jsonb,uuid,integer) FROM PUBLIC, app_user;

-- 5) 恢复 raw_source_provider_payload_valid_v2_legacy（恢复 Google Places 仅 place_id 严格校验）
DO $rollback_maps$
DECLARE
  body text := pg_get_functiondef('public.raw_source_provider_payload_valid_v2_legacy(text,jsonb)'::regprocedure);
  license_new text := $new$coalesce(p_payload->>'license','') NOT IN ('GOOGLE_MAPS_PLACE_ID_ONLY','GOOGLE_MAPS_PLACES')$new$;
  license_old text := $old$p_payload->>'license' IS DISTINCT FROM 'GOOGLE_MAPS_PLACE_ID_ONLY'$old$;
  domain_new text := $new$OR external_id IS NULL
        OR external_id !~ '^google_places:$new$;
  domain_old text := $old$OR NOT (p_payload ? 'domain')
        OR external_id IS NULL
        OR external_id !~ '^google_places:$old$;
  marker_new text := $new$nested, ARRAY['place_id','source_class','address','phone','latitude','longitude','rating','ratingCount','reviews'],
        ARRAY['place_id','source_class']
      ) OR (nested ? 'address' AND (jsonb_typeof(nested->'address') <> 'string'
          OR NOT public.raw_source_text_secret_safe_bounded_v1(nested->>'address',1024)))
        OR (nested ? 'phone' AND (jsonb_typeof(nested->'phone') <> 'string'
          OR nested->>'phone' !~ '^[+]?[0-9][0-9 ().-]{4,38}$'))
        OR (nested ? 'latitude' AND (jsonb_typeof(nested->'latitude') <> 'number'
          OR (nested->>'latitude')::numeric NOT BETWEEN -90 AND 90))
        OR (nested ? 'longitude' AND (jsonb_typeof(nested->'longitude') <> 'number'
          OR (nested->>'longitude')::numeric NOT BETWEEN -180 AND 180))
        OR (nested ? 'rating' AND (jsonb_typeof(nested->'rating') <> 'number'
          OR (nested->>'rating')::numeric NOT BETWEEN 0 AND 5))
        OR (nested ? 'ratingCount' AND (jsonb_typeof(nested->'ratingCount') <> 'number'
          OR (nested->>'ratingCount')::numeric NOT BETWEEN 0 AND 2147483647
          OR (nested->>'ratingCount')::numeric <> trunc((nested->>'ratingCount')::numeric)))
        OR (nested ? 'reviews' AND (jsonb_typeof(nested->'reviews') <> 'array'
          OR jsonb_array_length(nested->'reviews') NOT BETWEEN 1 AND 5
          OR EXISTS (SELECT 1 FROM jsonb_array_elements(nested->'reviews') AS r
                     WHERE jsonb_typeof(r) <> 'string'
                        OR NOT public.raw_source_text_contact_safe_bounded_v1(r #>> '{}',1024)))$new$;
  marker_old text := $old$nested, ARRAY['place_id','source_class'], ARRAY['place_id','source_class']$old$;
BEGIN
  IF strpos(body, license_new) = 0 OR strpos(body, domain_new) = 0 OR strpos(body, marker_new) = 0 THEN
    RAISE EXCEPTION 'unexpected Places validator definition for rollback';
  END IF;
  body := replace(body, license_new, license_old);
  body := replace(body, domain_new, domain_old);
  EXECUTE replace(body, marker_new, marker_old);
END
$rollback_maps$;
REVOKE ALL ON FUNCTION public.raw_source_provider_payload_valid_v2_legacy(text,jsonb) FROM PUBLIC, app_user;
COMMIT;

-- 事务 2：在短锁窗口外校验 24 小时诊断约束
BEGIN;
SET LOCAL lock_timeout = '5s';
ALTER TABLE public.discovery_provider_result_capture
  VALIDATE CONSTRAINT discovery_provider_result_capture_check;
ALTER TABLE public.discovery_provider_result_item
  VALIDATE CONSTRAINT discovery_provider_result_item_check1;
COMMIT;
```
