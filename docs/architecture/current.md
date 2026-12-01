# Backend 当前架构

> 文档 ID：`DOC-ARCH-001`
> 生命周期：`CURRENT`
> 以当前代码、迁移和共享合同为准。产品边界见 [产品范围](../product-scope.md)。

## 1. 顶层运行架构

```
External SaaS（身份 / UI / Campaign / Outreach / Opportunity·QGO）
        │ JWKS token + REST          ▲ 领域事件（按 sink 投递+ACK）
        ▼                            │
NestJS Interface Layer（B：Auth context / Controllers / OpenAPI）
        ▼ 方法调用
Modular Acquisition Core（C：Seller / ICP / Discovery / Identity / Signals / Contacts / Qualification）
        ▼
Temporal Workflows（编排；业务状态在 Postgres）
        ▼
ToolBroker / Execution Gateway（唯一执行闸门——✅ 已收口，PR #51：13 工具 + fail-closed + 预算 + Trace）
        ▼
ProviderAdapters / Anti-Corruption Layer
        ▼
TED / openFDA / Web / Crawl4AI / SearXNG / GLEIF / Wikidata / SMTP ／ new-api 模型网关
```

物理形态为模块化单体，API、客户 Temporal Worker 与 Outbox Relay 共用 PostgreSQL，并分别管理进程身份。

### 运行模式与开关

| 能力 | 当前运行方式 |
| --- | --- |
| 用户身份 | SaaS 签发用户 JWT，引擎核验 JWKS 和服务端权限。 |
| 获客执行 | SaaS 启动客户寻源后，relay 投递版本化命令。当前客户查证以 `execution_operation` 和消费 ACK 持久化；旧预算表仍供历史来源统计、联系人证据和回读使用。SaaS 钱包独立管理客户积分。 |
| 工作流编排 | 客户 Worker 执行 Temporal 工作流。引擎平台自动化与平台 Worker 已退役。Temporal 运维见[手册](../../infra/temporal-platform/runbook.md)。 |

## 1B. 运行制品与进程身份

API 与客户 Worker 使用同一不可变 OCI 制品。构建回执、源提交、镜像和制品摘要绑定运行身份。开发、试点和生产共用构建与准入实现。隔离开发快速通道见[运维手册](../backend/dev-fast-lane.md)。

API、客户 Worker 与 Relay 在 `runtime_process_lease` 登记各自身份。readiness 核对数据库迁移、Temporal、Worker、Relay、API 制品、对象存储、Redis、模型网关和 JWKS。Worker 无法更新租约时停止轮询并按有界策略排空。详见 [运行检查](../../apps/api/src/health/runtime-readiness.service.ts)和[关闭策略](../../apps/api/src/runtime/worker-shutdown-policy.ts)。发布与换镜像说明见 [CI 与发布](../backend/ci-merge-automation.md)。

## 2. Bounded Contexts（9 个）

| Context                           | 核心对象                                                                                                                                       | 数据归属                                                                                                                                                   |
| --------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Access & Delivery                 | RequestContext、Command/Query、Handoff                                                                                                         | B；外部 token 只提供 ID                                                                                                                                    |
| Seller Knowledge                  | SellerProfile(CompanyProfile)、Offering、Claim、ClaimEvidence、KnowledgeConflict                                                               | Workspace/RLS                                                                                                                                              |
| Targeting                         | ICPVersion、QualificationRule、Persona、BuyingCommitteeRole、QueryPlan                                                                         | Workspace/RLS                                                                                                                                              |
| Source Governance & Acquisition   | DataProvider、SourcePolicy、CanonicalTaxonomy、MonitoredSource、SourceFetch/Entity/Change                                                      | 平台共享；**不得含个人数据**                                                                                                                               |
| Discovery & Identity              | DiscoveryRun、RawSourceRecord、Organization(canonical_company)、OrganizationIdentifier、IdentityLink、FieldEvidence                            | Raw/候选按 Workspace/RLS                                                                                                                                   |
| Buyer Signals                     | **Signal（一等，✅ 已建=收口⑤ PR #56：`source_signal` + `signal_ingest` 账本）**、DemandEvidence、WebsiteWatch                                 | 两层：平台级 `source_signal`（绿色公司事实、无 RLS、零个人数据）+ 租户级投影（RLS）；web_watch 类租户注册源归租户层（其一等事实账本=source_entity_change） |
| Contact & Storage Compliance      | CanonicalContact、Employment、ContactPoint、PersonalDataClass、Suppression、Retention/DSR                                                      | Workspace/RLS、列级加密、最小化                                                                                                                            |
| Candidate Qualification & Handoff | **CandidateAssessment（ICP×Organization，已由 Lead 聚合根承载，收口①/#43）**、ScoreSnapshot、Lead、QualificationDecision、LeadQualifiedPackage | Workspace/RLS；事件交付 SaaS                                                                                                                               |
| Runtime Platform                  | Temporal、ToolBroker、ModelGateway、UsageLedger、AITrace、Outbox、Audit                                                                        | 平台基础设施                                                                                                                                               |

命名修正（含交付包 §6.4 语义对齐）：`canonical_company` 实为 **workspace 内** canonical（非全球主档）——短期保留表名、文档明确语义，长期拆「平台级绿色 Organization Identity」与「租户级 Account 投影」；本仓机器产出正式命名 **Qualified Buyer Candidate（Batch）**——`Lead`=Company×ICP 资格评估对象（评分读模型），**用户接受后的「正式 Lead」概念上归平台业务核心**（单库现实下由本仓代管 accept 端点）；ClaimEvidence/FieldEvidence/SignalEvidence 分开。

## 3. 数据平面与最小权限

- Tenant plane：`workspace_id + RLS`（✅ 已建）。
- Platform reference plane：taxonomies、provider 与 source_policy 等目录仍各有明确的写入者。共享企业事实由 `platform_shared` 迁移承载，应用侧只读取，数据库拦截 PII 写入。租户 `canonical_company` 投影继续受 RLS 约束。
- PII/rights zone：具名联系人、联系方式与渠道联系人按列加密与权利处置规则处理。主线已合入租户派生密钥的 v2 加密、抑制匹配盲索引及渠道联系人列加密，见 [PII v2 迁移](../../packages/db/prisma/migrations/20261126093000_pii_crypto_v2_blind_keys/migration.sql) 与 [渠道迁移](../../packages/db/prisma/migrations/20261126100000_encrypt_source_channel_record_pii/migration.sql)。
- **DB 角色拆分**。平台写入和租户连接按作用域分开。2026-11-26 的 [权限迁移](../../packages/db/prisma/migrations/20261126020000_revoke_app_user_platform_table_writes/migration.sql) 收回 `app_user` 对指定平台表的写权限；部署期平台目录由专用种子入口初始化。
- **逻辑 Schema 写入 Owner 分区**（吸收交付包 §6.2，演进方向非立即迁移）：单库内按域分逻辑区并绑定写入 Owner（示意：core/knowledge/data/intel/execution/analytics/ops），以 Repository+应用服务+DB 权限+Code Owner 共同强制「同库也禁止跨模块直接写表」。触发时机=B 写路径进场或第二个领域模块开建。

## 4. 数据流（两条）

**前向主链**：SaaS JWT → API Command → Seller Understanding →（人审）SellerProfile → ICPVersion + QueryPlan gate → ToolBroker → Provider Adapter → Raw Observation → Identity/Evidence 归一 → CandidateAssessment(ICP×Org) → Fit → 富集 → Signal/DemandProof → Contact + Storage Policy → 渠道验证 → 版本化评分 → **QualifiedLeadHandoff** → Outbox sink+ACK → SaaS 拥有 outreach/Opportunity → outcome 标签回流 backtest。

**共享源流（ingest once, project many，✅ 收口⑤已落，PR #56）**：全局公开源（TED/FDA）**平台级采一次** → `source_signal`（无 RLS 绿色事实，payload 白名单零个人数据）→ 按 subjectKey（与租户 dedupeKey 同规范化）+ taxonomy scope（`cpv:`/`fda:` 前缀键）匹配受影响租户的 ICP → 租户级投影（RLS；CC BY 署名/FDA disclaimer 在租户侧履行）→ 评分消费。**ingest-once 键** = `(provider, queryFingerprint, windowKey)`：指纹=规范化查询参数 sha256（码/国别排序去重、大小写无关），**时间窗=6h UTC 对齐桶**（env `SIGNAL_INGEST_WINDOW_MS`）——「同一外部源同一时间窗跨 workspace 只拉取一次」的可测定义，账本表 `signal_ingest`（ERROR 条件记账绝不覆盖并发 OK 行）。投影零出网；复算入口 `IntentRecomputeService`（surfaces=与增量投影同过滤面，防跨 CPV/跨 ICP 注入）；sweep 编排四段=枚举→逐 ICP 确定性解析（零出网）→指纹全局去重拉取一次→逐 ICP 只读投影。

## 5. 状态机（收敛版）

- CompanyProfile：DRAFT→ENRICHING→REVIEW→ACTIVE
- Claim：INGESTED→EXTRACTED→NEEDS_REVIEW→APPROVED→EXPIRED|REVOKED
- ICP：DRAFT→HYPOTHESIS→VALIDATING→ACTIVE→SUPERSEDED|ARCHIVED
- QueryPlan：DRAFT→READY→EXECUTED|SUPERSEDED · DiscoveryRun：RUNNING→DONE|PARTIAL|FAILED|CANCELLED
- CandidateAssessment/Lead：DISCOVERED→EVALUATING→NEEDS_REVIEW|QUALIFIED|REJECTED|SUPPRESSED→EXPIRED
- ContactPoint：UNVERIFIED→VALID|RISKY|INVALID→STALE|REVOKED · Signal：DETECTED→ACTIVE→EXPIRED|REVOKED（✅ 收口⑤：官方 API 源摄取即 ACTIVE、DETECTED 为保留态；EXPIRED 由 sweep 按 `expiresAt=occurredAt+类型 TTL`（招标 90d/清关 365d，env 可调）翻转，投影/复算剔除；REVOKED=合规撤回终态且**撤即脱敏**（subjectName 占位+payload 清空），单条/按主体/按 provider 三入口。**两级撤停语义**：source_policy SUSPENDED=停采不停用（只拦出网），「采集本身被判违规」类事件用 `revokeByProvider` 处置存量信号）
- 🔴 `CONTACTED/CONVERTED` 不由本仓自行推进——只能由 SaaS 结果事件回写（现有 Lead 状态机中这两态标记为「回写位」）。Opportunity 状态机整体在 SaaS。

## 6. 事件目录与 LeadQualifiedPackage

**事件以[注册表](../../apps/api/src/relay/event-registry.ts)为准**。内部命令由 relay 拉起 Temporal，集成事件进入 `outbox_delivery`。不同事件按注册的 payload 校验器或明确的信封约定投递，未登记或未分类的事件停靠并报错。值域、版本和字段见[事件 payload 合同](../../packages/contracts/events/payloads/)，兼容告警与阻断门分别核对。旧设计稿中的候选事件只用于历史对照，当前接入以注册表中的事件类型为准。

**LeadQualified 不可变交付快照**。当前生产者写 [v2 schema](../../packages/contracts/events/payloads/lead-qualified.v2.schema.json)，relay 保留 [v1 schema](../../packages/contracts/events/payloads/lead-qualified.v1.schema.json) 兼容。下方字段索引保留 v1 快照的历史结构。现役字段以对应版本合同为准。

```
lead_id / workspace_id / initiative_id? / icp_id + icp_version
company_ref（canonical id + 标识符集）/ contact_refs
scores: { fit, role, intent, demand_proof?, reachability, data_quality, engagement }
evidence_refs + freshness / qualification_rule_version
storage_rights_decision / personal_data_class / suppression_state
recommended_action / valid_until
scored_at? / queue_basis?（2026-10-14 起的可选字段：评分时刻；接受时队列的依据 fit_gate_preset | score | human_accept | human_reject）
```

**历史 v1 快照**。以下约束对应当时的 v1 阶段。收口时的六维键为 fit/role/intent/dataQuality/reachability/engagement（scoring.ts）；`demand_proof` ✅ 收口⑤起由一等 Signal 填充（需求证据类事件=TENDER_PUBLISHED+SOURCING_OPENED，evidence 判据强制；FDA_CLEARANCE 属上市时机留 Intent 维）——**观测维不进总分**（乘法门待 R2 backtest ≥50 QGO 标签），`qualification_rule_version` 升 `additive-6dim-v2` 供消费端区分；**v1 契约预留 number|null 槽位使填充零破坏，snapshot_version 保持 1、不开 v2 文件**（避免 v1/v2 混流坑消费者——release-plan「升 v2」以此达成）。null=lead 评分早于 v2 规则。

**当前评分规则 `additive-6dim-v3`（自 2026-10-14）**。评分版本独立于事件快照版本。Reachability = max(公司级联系路径 `company_contact_point`（kind ∈ contact_page/impressum_page/contact_form/supplier_page，status ∈ VALID/UNVERIFIED，读时禁联过滤）, 个人旧口径)；权重 fit .45 / role 0 / intent .15 / dataQuality .15 / reachability .20 / engagement .05（RL1 无具名联系人，Role 闲置并入；门槛 0.55 不变，Role 仍上报）；关键词代理只扫属性值（跳过 `_` 前缀的记账键）、Latin token ≥3 且按词边界匹配（CJK ≥2、按子串）、排除 extraction_* 与 website_profile.evidence；权威 Fit 存在时只有 MUST_HAVE 的镜像 EXCLUSION（同 field 同 value、否定操作符）只记进 ruleEvaluations（advisory）不改队列，非镜像的否定型 EXCLUSION 与正向 EXCLUSION 一样最高优先（W5-f 收窄）；ICP 生成拒绝镜像 EXCLUSION，IcpDto.ruleLint 对存量 ICP 的每条否定型 EXCLUSION 提示（镜像：建议删除；非镜像：仍然排除，请确认取值）；score_detail.reasonCodes（MISSING_CONTACT_POINT）。评分调整沿用六维键和值域。

**评分版本随线索存储**（W5-f）。scoreCandidates 把计分用的版本写进 `score_detail.ruleVersion`，快照的 `qualification_rule_version` 读它；score_detail 无版本 → `additive-6dim-v2`，未计分 → null。

**SaaS 回传（仅作学习标签）**：QgoCreated · SalesAccepted · CommercialOutcomeVerified · LeadOutcomeRejected。

**投递与消费**。内部命令创建工作流时对 AlreadyStarted 幂等。集成事件创建交付记录，`publishedAt` 表示已路由。SaaS pull sink 按交付账本游标拉取并幂等 ACK，启用的 webhook sink 独立签名、重试与记录死信。`contact_refs` 仅保存联系人引用与职务元数据。姓名和邮箱经受权限保护的接口另查。该列表非空时事件分级为 `RESTRICTED`，为空时为 `CONFIDENTIAL`，见[快照分级实现](../../apps/api/src/lead/lead-qualified-snapshot.ts#L252)。派发、SaaS 入箱、业务投影及 ACK 分别按证据核对。relay 默认单写者。多副本部署时核对[互斥实现](../../apps/api/src/relay/outbox-retry-guard.ts#L66)及数据库支持，`OUTBOX_RELAY_ADVISORY_LOCK_ENABLED` 默认关闭。

## 7. API ownership

- 保留：`/companies` `/icps` `/query-plans` `/discovery-runs` `/canonical-companies` `/leads` `/suppressions`（+补 `/events` 拉取、`/evidence` 查询、`/deletion-requests`）。
- `/campaigns` `/outreach` `/qgos` `/opportunities` **不属于本仓，任何时候不在本仓新增**；调整边界需按 [产品范围](../product-scope.md) 取得书面确认。
- 服务间端点（`x-service-token`、mTLS/JWS、平台 JWKS）不进入用户 OpenAPI 的 `securitySchemes`；它们按控制面/平台接口管理，守卫与清单见 controller 注释与对应 guard。
- 统一返回信封 **✅ 收口④已定稿（PR #48）**：2xx 一律 `{data}`；分页 `{data, page:{next_cursor, has_more}}`；错误 `{error:{code,message,details?}}`；`/health*` 探针例外。协议键 snake_case、资源字段 camelCase；运行时与 swagger 声明同源（`common/envelope.ts` + `common/api-envelope.decorator.ts`）。契约唯一真值=code-first 导出的 `packages/contracts/openapi/openapi.json`；端点与 operationId 数量只从机器合同即时计算，不在权威文档手抄。CI 重导出 OpenAPI 核对一致性，并比对 SaaS 已使用操作的兼容性。Evidence/Quality/Rights/Freshness/Cost/Partial 等信封扩展字段待收口⑤⑥随一等 Signal/权利词表补充。

### 出网约束

供应商执行经 ToolBroker 和来源策略，保留 SSRF 防护、逐跳重新验证、超时及体积上限。robots.txt、DNS、模型网关和签名 Outbox webhook 走各自受控入口。制裁名单的运营刷新遵循 [来源和网络校验手册](../backend/sanctions-operator-refresh.md)。

## 9. 架构不变量（红线）

- 获客交付到不可变 `LeadQualifiedPackage`，SaaS 拥有客户身份及 Campaign、触达和商机主状态。
- 租户数据经 `app_user`、事务内租户范围与 FORCE RLS 访问，个人数据按 [产品范围](../product-scope.md#个人数据隔离红线)处理。
- 引擎经 ToolBroker 和来源政策控制出网。运行边界和安全规则见 [AGENTS](../../AGENTS.md#1-产品与安全)。
- API 合同从代码导出。开发与生产共用运行路径，制品、权限及租户范围按工作环境配置。
