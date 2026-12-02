# 获客来源目录

[机器目录](../governance/provider-registry.json)记录来源标识、用途、数据类、许可和调用条件。来源能否用于某次获客，还取决于代码接线、部署配置和来源政策。

| 要确认的问题 | 从哪查 |
|---|---|
| 这个来源提供哪些资料，能否再分发？ | [机器目录](../governance/provider-registry.json)的 `source_classes`、`purpose`、`license` 与 `personal_data_class`。 |
| 调用代码在哪里？ | [寻源适配器](../../apps/api/src/discovery/providers/)、[联系人查找](../../apps/api/src/enrichment/finders/)和[核验适配器](../../apps/api/src/enrichment/verification/)。 |
| 默认部署怎么初始化？ | [平台目录初始化](../../apps/api/scripts/seed-platform-catalogs.mts)和 [Prisma schema](../../packages/db/prisma/schema.prisma)，运行时再核对 `data_provider` 及 `source_policy`。 |
| 请求能否实际执行？ | 核对部署配置、合法用途、凭据是否已由运维接入及 [执行技术限额](../../apps/api/src/execution-limits/)。实际供应商请求须按任务的授权执行。 |
| 结果来自哪里？ | 从保存的来源记录和字段证据核对标识、时间、结果和许可，读取时继续遵守租户和个人数据约束。 |

客户可用来源的只读接口为 `GET /api/v1/data-providers`，字段见 [OpenAPI](../../packages/contracts/openapi/openapi.json)。机器目录中的 `test_paths` 是旧证据索引，判断当前实现时使用现存源码和有日期的运行记录。
