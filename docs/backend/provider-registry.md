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
