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
- 当前仓库不保留测试，`test_paths` 留空。历史测试在 `evidence_refs` 标为 `HISTORICAL_EVIDENCE`，用 `git show <提交号>:<路径>` 阅读删除前的版本。没有提交号的迁移路径直接在本仓查阅。历史文件存在只证明可以追溯，不能据此认定测试通过。
- 逐个来源按 `key` 核对同一环境、版本和时间窗的实际启用、请求记录、返回及去重后新增买家。默认开关不代替实际配置，返回条数不代替净增。缺记录或无法归因时各项分别记未知。
- 租户端不再提供数据来源开关页，渠道与数据源的启停统一由管理员在平台侧管理；所有字段落库时必须保留来源标识、采集时间与许可信息，遵守 [产品范围](../product-scope.md#个人数据隔离红线) 中的个人数据隔离与再分发约束。

## 公开网站与数据保留

- 抓取工具首次检查未单独登记的官网时，在 `public_website_registration` 按域名登记一次，使用 `public_web:company_site` 策略。登记只记录访问意图，不代表页面抓取成功，也不授予 API 权限。公开抓取来源的用途差异留痕，调用方仍需使用工具声明的用途。
- `SOURCE_SUSPENSION_ENFORCED=true` 恢复按网站暂停名单拦截，`ROBOTS_DISALLOW_ENFORCED=true` 恢复按 robots 路径拦截。两项默认只记录。访问控制、出口安全、退避和同域排队继续生效。普通抓取默认间隔 1.5 秒，robots 间隔最多按 60 秒执行，任务剩余时间不足时放弃本次请求。
- `SOURCE_ENTITY_RETENTION_ENABLED=true` 开启来源联系人和事件定时清理。启用时新记录分别使用 `SOURCE_ENTITY_CONTACT_RETENTION_DAYS`（默认 180 天）和 `SOURCE_ENTITY_EVENT_RETENTION_DAYS`（默认 90 天），取与来源期限的较短者。关闭时新记录以 9999 年末表示长期保留。切换不重写历史期限，开启后会处理已有到期行，主动擦除仍然独立执行。
- 部署时通过 `seed-platform-catalogs` 写入法域策略 v2，再启动 API 和 Worker。数据处理默认允许，证据状态与合法依据引用保留在判定日志，明确禁联和显式拒绝继续生效。数据处理许可不授予发信许可。
- Google Places 商家资料可含地址、电话、经纬度、评分、评分数和最多五条不含作者信息的评论正文。原始数据默认保留 365 天，诊断结果最多 14 天。只有 `GOOGLE_PLACES_INCLUDE_REVIEWS=true` 才请求评论。启用前确认[提供方许可](https://developers.google.com/maps/documentation/places/web-service/policies)及[字段计费档](https://developers.google.com/maps/documentation/places/web-service/text-search)，代码开关不构成提供方授权。已写入的历史期限和旧版回放不会自动补齐。
