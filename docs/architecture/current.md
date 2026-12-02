# Backend 当前架构

[产品范围](../product-scope.md)说明获客交付及数据边界。

## 请求与工作流

```text
GainOS SaaS → NestJS API → PostgreSQL（业务状态、Outbox）
                 │                     │
          用户 JWKS 验签         Relay 投递命令
                                       ↓
                              客户 Temporal Worker
                                       ↓
                             工具、模型、来源适配器
                                       │
                    集成事件 ← Outbox 交付账本 → SaaS 拉取和 ACK
```

- [公司](../../apps/api/src/company/)和[卖方资料](../../apps/api/src/seller-knowledge/)承载建档与企业理解。[ICP](../../apps/api/src/icp/)承载画像、规则和查询计划。
- [寻源](../../apps/api/src/discovery/)、[判定](../../apps/api/src/discovery/judgment/)和[线索](../../apps/api/src/lead/)负责公司归一、证据、评分和人工裁决。[富集](../../apps/api/src/enrichment/)负责联系人搜索与核验。
- [Relay 事件注册表](../../apps/api/src/relay/event-registry.ts)区分内部命令和集成事件。命令经客户 Temporal 工作流执行，I/O 留在活动中。重新投递启动命令时使用稳定工作流 ID。
- [工具执行](../../apps/api/src/tools/)检查来源政策及工具权限。[模型网关](../../apps/api/src/model-gateway/)负责模型路由。并发、调用次数、每日调用量和执行超时等技术约束见 [execution-limits](../../apps/api/src/execution-limits/)。
- 供应商出网保留 SSRF 防护、逐跳校验、超时和体积上限。模型网关、签名 webhook 和[制裁名单刷新](../backend/sanctions-operator-refresh.md)使用各自受控入口。

## 数据与权限

- 租户业务表通过 `workspace_id`、事务内 `app.current_workspace_id` 和 FORCE RLS 隔离。应用以 `app_user` 访问；平台目录写入和迁移使用独立授权的连接。
- `canonical_company` 是租户内的公司投影。跨租户共享层只放企业公开事实；联系人和渠道个人字段使用列级加密和盲索引。见 [个人数据隔离](../product-scope.md#个人数据隔离红线)及 [PII v2 迁移](../../packages/db/prisma/migrations/20261126093000_pii_crypto_v2_blind_keys/migration.sql)。
- 证据保留字段来源、许可和观察时间。大体积调用结果按 [产物存储合同](../backend/generic-operation-artifact-storage.md) 处理。

## 人工采纳与事件交付

[人工采纳接口](../../apps/api/src/lead/lead.controller.ts)写入资格决定和 `LeadQualifiedPackage`。事件生产者写 [LeadQualified v2](../../packages/contracts/events/payloads/lead-qualified.v2.schema.json)，Relay 校验同时识别 [v1](../../packages/contracts/events/payloads/lead-qualified.v1.schema.json)。事件中的联系人是引用和职务元数据，具名个人字段通过受权限保护的查询另取。

SaaS 从交付账本拉取事件、幂等投影后 ACK。投递、SaaS 入箱、业务投影和 ACK 需要分别核对。可选 [Webhook sink](../../packages/contracts/events/WEBHOOK.md) 独立签名、重试和记死信。Relay 默认单写者，多副本使用 [互斥实现](../../apps/api/src/relay/outbox-retry-guard.ts) 前核对数据库支持。

触达由 SaaS 管理，禁联、退订、退信继续参与发送判断。引擎通过 [OpenAPI](../../packages/contracts/openapi/openapi.json) 提供联系资格判断、禁联和退信相关接口。

## 运行与发布

[运行配置](../../infra/backend-runtime.compose.yml)用同一不可变 OCI 制品启动 API 和客户 Worker。API、Worker 与 Relay 的运行身份通过 `runtime_process_lease` 核对。readiness 检查制品、迁移、Worker、Relay 和所需依赖。Worker 依赖失效时按有界策略排空并停止取活。见 [就绪检查](../../apps/api/src/health/runtime-readiness.service.ts)与[关闭策略](../../apps/api/src/runtime/worker-shutdown-policy.ts)。

开发、试点和生产使用相同业务实现。源码 API 的热重载用于开发调试；按工作空间隔离客户工作流时使用 [开发快速通道](../backend/dev-fast-lane.md)。镜像发布和宿主切换见 [CI 与镜像发布](../backend/ci-merge-automation.md)，命名空间和机器身份见 [客户 Temporal 运维](../../infra/temporal-platform/runbook.md)。
