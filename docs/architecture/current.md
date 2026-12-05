# Backend 当前架构

本页说明引擎现行的运行结构、核心模块、数据隔离、出网控制、事件交付和定时任务。产品边界与合规红线见 [产品范围](../product-scope.md)。

## 顶层运行形态

引擎采用模块化单体架构，API、客户 Temporal Worker 和 Outbox Relay 共用 PostgreSQL，但各自维护运行租约和数据库连接权限。

```text
GainOS SaaS（界面 / 登录 / 发信 / 商机）
       │ 用户 JWT（JWKS 验签）+ REST        ▲ 集成事件（拉取 + ACK / 可选 Webhook）
       ▼                                    │
NestJS API（apps/api）  ◀─────────  Outbox Relay & SweepScheduler
       │ 业务状态与 Outbox                     │ StartWorkflowExecution
       ▼                                    ▼
PostgreSQL（pgvector + FORCE RLS）   原生 Temporal（default 命名空间）
       ▲                                    │
       └────────── 客户 Temporal Worker ◀───┘
                         │
          ToolBroker / execution-limits / ModelGateway
                         │
       外部数据源 · Crawl4AI · SearXNG · Docling · new-api
```

## 核心模块与业务流

- **建档与卖方知识**：[company](../../apps/api/src/company/) 与 [seller-knowledge](../../apps/api/src/seller-knowledge/) 负责企业档案、官网理解、卖方文档解析和事实审批（Claim）。
- **目标画像与查询计划**：[icp](../../apps/api/src/icp/) 管理 ICP 版本、评估规则、回测和查询计划。
- **寻源、判定与线索**：[discovery](../../apps/api/src/discovery/)、[discovery/judgment](../../apps/api/src/discovery/judgment/) 和 [lead](../../apps/api/src/lead/) 负责多源发现、公司身份归一、字段证据留存、资格判定、六维评分（`additive-6dim-v3`）和人工采纳。
- **联系人补强与触达避让**：[enrichment](../../apps/api/src/enrichment/) 负责联系人查找与邮箱核验；[outreach](../../apps/api/src/outreach/) 为 SaaS 提供发送前的联系资格查询、禁联检查、全局抑制写入与退信回写。
- **信号、制裁与度量**：[signals](../../apps/api/src/signals/) 与 [intent](../../apps/api/src/intent/) 维护企业意向信号（支持公开源采一次、按租户投影多次）；[sanctions](../../apps/api/src/sanctions/) 负责制裁名单刷新、新鲜度门与筛查；[measurement](../../apps/api/src/measurement/) 提供只读度量查询和汇总逻辑。
- **执行技术限额**：[execution-limits](../../apps/api/src/execution-limits/) 统一管理单次任务公司数上限、查询数上限、模型输出与超时上限、每日调用配额、Redis 限流和控制类错误分类。

### 核心对象状态机

- `CompanyProfile`：`DRAFT → ENRICHING → REVIEW → ACTIVE`
- `Claim`：`INGESTED → EXTRACTED → NEEDS_REVIEW → APPROVED → EXPIRED | REVOKED`
- `ICP`：`DRAFT → HYPOTHESIS → VALIDATING → ACTIVE → SUPERSEDED | ARCHIVED`
- `QueryPlan`：`DRAFT → READY → EXECUTED | SUPERSEDED`
- `DiscoveryRun`：`RUNNING → DONE | PARTIAL | FAILED | CANCELLED`
- `Lead`：`DISCOVERED → EVALUATING → NEEDS_REVIEW | QUALIFIED | REJECTED | SUPPRESSED → EXPIRED`（`CONTACTED` / `CONVERTED` 只接受 SaaS 结果回写，不由引擎自行推进）
- `ContactPoint`：`UNVERIFIED → VALID | RISKY | INVALID → STALE | REVOKED`

## 数据平面与最小权限

- **租户数据平面**：所有租户表带 `workspace_id`，启用 `ENABLE + FORCE ROW LEVEL SECURITY`。应用层通过 `app_user` 连接并在事务内设置 `app.current_workspace_id` 访问；`canonical_company` 是工作空间内的公司投影，不是跨租户全局主档。
- **平台共享参考平面**：`canonical_taxonomy`、`data_provider`、`source_policy` 及 `platform_shared` 企业公开事实按平台目录维护，[权限迁移](../../packages/db/prisma/migrations/20261126020000_revoke_app_user_platform_table_writes/migration.sql) 已收回 `app_user` 对指定平台表的写权限，平台目录由独立属主连接或专用写入角色初始化与更新。
- **个人数据加密与存储**：具名联系人、联系点与渠道联系人字段按租户派生密钥做列级加密和盲索引，见 [PII v2 迁移](../../packages/db/prisma/migrations/20261126093000_pii_crypto_v2_blind_keys/migration.sql) 与 [渠道 PII 加密迁移](../../packages/db/prisma/migrations/20261126100000_encrypt_source_channel_record_pii/migration.sql)。抓取页面、HTTP 响应等大体积产物存入 MinIO 专用桶，规则见 [通用操作产物存储](../backend/generic-operation-artifact-storage.md)。

## 出网约束

业务对外部数据源和目标网站的访问统一经 [ToolBroker](../../apps/api/src/tools/) 和 `source_policy` 放行，强制执行 SSRF 防护、逐跳 DNS 解析与 IP 校验、请求超时、响应体积上限和幂等控制。

少数基础能力不经 ToolBroker，但各自走独立受控入口：`robots.txt` 与 DNS 查询、本地 `new-api` 模型网关、签名的 Outbox Webhook 推送，以及受官方端点白名单约束的 [制裁名单刷新](../backend/sanctions-operator-refresh.md)。

## 事件交付与 `LeadQualifiedPackage`

Outbox 事件的路由以 [event-registry.ts](../../apps/api/src/relay/event-registry.ts) 为唯一真值：

- **内部命令**（如 `CompanyProfileCreated`、`DiscoveryRunRequested`、`QualifyRequested`、`LeadRejudgeRequested`、`DeletionRequested`、`SellerDocumentCleanupRequested`、`PersonalArtifactCleanupRequested`、`WebsiteWatchRegisterRequested`）：由 Relay 幂等拉起对应的客户 Temporal 工作流，不对外交付。
- **集成事件**（如 `LeadQualified`、`LeadsScored`、`CandidateBatchCompleted`、`DiscoveryRunCompleted`、`ICPActivated`、`ClaimApproved` / `Revoked` / `Expired`、`KnowledgeConflictDetected`、`DeletionCompleted`、`SellerDocumentCleanupCompleted`、`CampaignPlanJobFailed`、`SanctionsListStale`）：写入 `outbox_delivery`，供 SaaS 通过 `GET /events` 拉取并 `POST /events/ack` 确认；配置 `SAAS_WEBHOOK_URL` 和 `SAAS_WEBHOOK_SECRET` 后还会通过 [Webhook 通道](../../packages/contracts/events/WEBHOOK.md) 签名推送。
- **未登记或未分类事件**：Fail-closed，直接停靠（park）并告警，不会静默丢失。

人工采纳线索时，引擎生成不可变的 `LeadQualifiedPackage`：当前生产者写 [v2 schema](../../packages/contracts/events/payloads/lead-qualified.v2.schema.json)，Relay 同时保留 [v1 schema](../../packages/contracts/events/payloads/lead-qualified.v1.schema.json) 校验兼容。事件里的 `contact_refs` 只含联系人引用和职务元数据，姓名与邮箱明文需经受权接口另查；`contact_refs` 非空时事件隐私分级为 `RESTRICTED`，为空时为 `CONFIDENTIAL`（见 [lead-qualified-snapshot.ts](../../apps/api/src/lead/lead-qualified-snapshot.ts)）。

Relay 默认按单写者运行；如部署多副本，需先确认数据库支持并按 [outbox-retry-guard.ts](../../apps/api/src/relay/outbox-retry-guard.ts) 启用 `OUTBOX_RELAY_ADVISORY_LOCK_ENABLED`（默认关闭）。

## 周期任务调度

引擎的平台 Worker 已退役，客户侧周期任务由 API 进程内的 [SweepSchedulerService](../../apps/api/src/temporal/sweep-scheduler.service.ts) 驱动：按周期分桶生成 `workflowId`，通过 `StartWorkflowExecution` + `REJECT_DUPLICATE` 交给客户 Temporal Worker 执行，天然防叠跑。当前托管 6 类周期任务：

- `backlog-sweep`（默认 24h）
- `external-intent-sweep`（默认 6h）
- `raw-retention-sweep`（默认 24h）
- `sanctions-refresh`（默认 24h）
- `discovery-stale-run-sweep`（默认 10m）
- `seller-document-pending-cleanup`（默认 1h）

如需临时关闭全部周期调度，可设置 `SWEEP_SCHEDULER_ENABLED=off`。

## 运行制品与就绪检查

API 与客户 Worker 共用同一份不可变 OCI 镜像，编排定义见 [infra/backend-runtime.compose.yml](../../infra/backend-runtime.compose.yml)。构建回执把源码提交、镜像、产物清单、SBOM、Prisma schema 和迁移版本绑定在一起。

API、客户 Worker 和 Relay 各自向 `runtime_process_lease` 写心跳租约；`/api/v1/health/ready`（见 [runtime-readiness.service.ts](../../apps/api/src/health/runtime-readiness.service.ts)）统一核对迁移版本、制品一致、Worker 与 Relay 租约、Temporal、PostgreSQL、Redis、MinIO、模型网关和 JWKS。依赖失效时，Worker 按 [worker-shutdown-policy.ts](../../apps/api/src/runtime/worker-shutdown-policy.ts) 停止取活并有界排空。

镜像发布与宿主切换见 [CI 与镜像发布](../backend/ci-merge-automation.md)，开发期单工作空间源码调试 Worker 见 [开发快速通道](../backend/dev-fast-lane.md)，原生 Temporal 配置见 [客户 Temporal 运维](../../infra/temporal-platform/runbook.md)。

### 联系人删除请求与姓名待核

个人 DSR 先按原联系人及同公司强绑定擦除。注册处 ID 区分大小写。人工复核的独占渠道须有有效核验，具体登记方法见 [联系人身份与独立来源观测](../product-scope.md)。待删除行自身未核验的个人邮箱和个人电话仍须禁联并清理平台副本。职能邮箱、推断渠道及仍由其他人持有的渠道不随该人扩展。侧行在硬删前清理富集快照，并进入同一工件墓碑和清理队列。完成事件的 `erased_contact_refs` 包含所有已擦除联系人 ID。

姓名相似联系人和仅凭姓名匹配的专利候选进入 `deletion_binding_review`。公司专利清理使用归一化申请人和国别，保留其他已知国家的同名公司。国别不明、归属有歧义的缓存交给值班人员核对。公司范围墓碑也覆盖未来新增发明人。单条专利裁决按原始观测写墓碑，同一个归一姓名可以有不同裁决。刷新和擦除进程须注入已有的 `PLATFORM_CONTACT_ERASURE_KEY`。刷新在访问 BigQuery 前检查配置。

有候选时，请求从 `RECEIVED → FROZEN → ERASING` 进入 `AWAITING_BINDING_REVIEW`。截止日从受理时间算起，默认 20 天，`DSR_BINDING_REVIEW_DAYS` 接受 1–27 的整数。待核时引擎拒绝相关地址外联，并扣住包含该联系人或其历史草稿的公司周报和作战 CSV 行。到期继续冻结。

值班人员用获授 `dsr_binding_reviewer` 的个人 PostgreSQL 登录运行以下命令。连接由 libpq 服务配置提供。工单使用内部引用。命令输出候选 UUID、状态、截止时间或裁决回执。

```sh
scripts/dsr-binding-review list WORKSPACE
scripts/dsr-binding-review decide WORKSPACE REQUEST contact CANDIDATE erase TICKET
scripts/dsr-binding-review decide WORKSPACE REQUEST patent_inventor_cache CANDIDATE retain TICKET
```

`retain` 记录 `RETAINED`，其他请求仍在待核的同一联系人继续冻结。`erase` 记录 `ERASE_APPROVED`，Worker 每小时复查并在同一事务内擦除、记录 `CONFIRMED_ERASED`。相同裁决和工单可以重放，冲突裁决会报错。所有候选处理完才写主请求回执、完成事件及 `COMPLETED`。宿主 `ops-check` 对未来三天到期项和逾期项分别告警。

迁移保留原有墓碑和回执。旧 `contact_key` 与旧专利姓名墓碑不再参与姓名匹配。发布或恢复历史备份前只读清点这两类旧键及 `platform_contact_tombstone`；平台旧键未记录类型，非空时须结合原始受理工单复核。没有强证据的保留为受限历史，不能从盲键反推姓名，也不能批量改写为新主体。已确认的精确禁联与独占联系人绑定继续生效。
