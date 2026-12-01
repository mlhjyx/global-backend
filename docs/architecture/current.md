# Backend 当前架构

> 文档 ID：`DOC-ARCH-001`
> 生命周期：`CURRENT`
> 当前事实来源：当前代码、共享合同与 [当前状态](../status/current.md)。
> 最后核验：2026-11-28（核对事件快照版本、评分版本与隐私分级。运行开关和制品读数见当前状态）。
> 2026-07-10 v2（合流定稿）。上游：[../product-scope.md](../product-scope.md)（边界与决策）、[../adr/registry.md](../adr/registry.md)（决策注册表）。缺口的整改排期见 [../status/release-plan.md](../status/release-plan.md)。
>
## 目录

- [1. 顶层运行架构](#1-顶层运行架构) · [运行模式与开关](#运行模式与开关)
- [1B. 运行制品与进程身份](#1b-运行制品与进程身份)
- [2. Bounded Contexts（9 个）](#2-bounded-contexts9-个)
- [3. 数据平面与最小权限](#3-数据平面与最小权限)
- [4. 数据流（两条）](#4-数据流两条)
- [5. 状态机（收敛版）](#5-状态机收敛版)
- [6. 事件目录与 LeadQualifiedPackage](#6-事件目录与-leadqualifiedpackage)
- [7. API ownership](#7-api-ownership)
- [8. as-built 缺口登记（已核验，8 项）](#8-as-built-缺口登记已核验8-项)
- [9. 架构不变量（红线）](#9-架构不变量红线)

> **as-built 与运行身份边界**：本文描述源码结构和目标收敛，不复制当前提交、工作区状态、审查数量、端口或运行证据计数；这些时间绑定事实只见[当前状态](../status/current.md)。历史观察保留在 changelog/evidence。Program C 的 Opportunity 主聚合与服务端消费边界不由既有 browser ACK 或 Conversation shell 替代；任何源码合入都不能自动证明 runtime adoption。
> **获客解冻与当前门**：用户已解除获客侧新增开发冻结。这只移除旧冻结，不改变本文记录的 as-built 能力、产品边界、provider 默认状态或历史验证新鲜度，也不自动授权某项实现；获客首项仍须按当前代码与服务、owner、合规、成本和验收证据另做当前性审计。
> **2026-08-04 ADR-023 Runtime 覆盖说明**：new-api 仍是唯一模型网络出口；业务调用先经版本化 Task Contract → Context Engine → Prompt/Execution Runtime，再由保留原生 Responses/Messages/Google 能力的 adapter 访问网关。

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

物理形态：模块化单体 + 单 PostgreSQL；进程可按资源特征拆（API/workflow worker/crawl worker/outbox delivery worker）——**资源隔离，不是微服务化**（ADR-002）。

### 运行模式与开关

| 能力 | 代码默认与可选项 | 职责与证据 |
| --- | --- | --- |
| 身份与平台调度 | SaaS 签发用户身份，Backend 校验。平台调度 `PLATFORM_AUTHORITY_MODE` 默认 `r4`，可选 `internal_db` | R4 使用 SaaS 签发、绑定与撤销合同。`internal_db` 使用 `platform_schedule_config` 受控开关；迁移步骤见[平台授权手册](../runbooks/platform-authority-internal-db-and-slimming.md) |
| 旧执行预算 | `LEGACY_EXECUTION_BUDGET_MODE` 默认 `enforce`，可切 `bypass` | 适用路径在 `enforce` 下验证与消费请求绑定 Grant。`bypass` 路径仍执行技术限额，平台作用域独立路由。SaaS 钱包负责积分，引擎 `usage_ledger` 记录成本；实际扣点取决于接入的 SaaS 业务路径 |
| 工作流编排 | 客户与平台队列分离；源码支持客户工作流向 PostgreSQL Temporal 迁移 | 迁移与回退看[客户 Temporal 运维手册](../backend/postgres-temporal-customer-migration.md)。单集群是目标，运行证据在[状态页](../status/current.md) |

客户及平台 Worker 丢失运行租约或无法续租时停止轮询，并为已领取任务保留有界排空。实现见 [Worker 关闭策略](../../apps/api/src/runtime/worker-shutdown-policy.ts)，采用证据回到[状态页](../status/current.md)。

## 1B. 运行制品与进程身份

API 与 Worker 使用同一 OCI image digest、同一 `global-runtime-build-attestation/v2` 和同一 admission 代码，只以 `api`/`worker` 入口区分进程角色。构建器必须显式接收 40 位 source SHA 与 UTC build time；artifact manifest 分别绑定 API 与共享契约的文件清单。最终镜像只包含 production dependency closure、以 UID 10001 非 root 运行，并由全镜像扫描拒绝项目测试、Stub/Sandbox/DevTokenVerifier、evaluation、gallery、逃逸/断裂 symlink 与未登记开发依赖。所有 managed development/pilot/production 都必须具有有效 build identity；只有隔离 test-process 可以 unattested。2026-10-14 起有一条登记例外：development 在 `RUNTIME_DEV_FAST_LANE_WORKSPACE_ID` 置位时，允许一个缺构建回执、其余准入全部通过的源码 customer worker，只服务该 workspace 在开发用 Temporal（loopback）上的专属队列 `understanding-dev-fast-lane-<id>`；它不登记 `runtime_process_lease`、不参与 readiness 的 worker 组件、不持 owner 连接与机器令牌，管理态 API 仍是受证镜像，并以 `capabilities.dev_fast_lane=not_proven` 如实标注；pilot/production 拒绝任何车道变量（[运维说明](../backend/dev-fast-lane.md)）。managed runtime 统一强制 `NODE_ENV=production`、JWKS/role-scope、`app_user` principal、Budget Grant verifier、Gateway、Redis、对象存储和明确 jurisdiction 合同，不允许 model stub、unsigned token 或 synthetic fallback。

运行进程用追加式 `runtime_process_lease` 登记 API、customer Worker、platform Worker 与 Outbox Relay 的 build/image/artifact digest、migration revision、task queue 与状态；四个角色使用各自固定数据库 principal 和 wrapper，不能跨角色伪造 READY。API readiness 同时核对本 API lease、matching Worker、platform Worker、Relay、数据库与 migration、Temporal、Redis、Gateway、通用对象存储、Budget Grant verifier、用户 JWKS 与 release identity；缺任一 capability 时 API 可以启动 `/health` 诊断。整体就绪不等于客户写入准入：`/health/ready` 仍要求全部硬组件 ok，platform Worker 缺席时照旧返回 503 并写明码；全局写入守卫按客户依赖集合判定（`customerWriteAdmission`），硬组件同样须全部 ok，唯一例外是 platform Worker 恰为 `PLATFORM_WORKER_NOT_READY`（没有 READY 租约：租约不在、已停止，或同一发布仍在 STARTING/DRAINING）。platform Worker 只服务 `platform-automation` 命名空间，没有客户写入依赖它；它出现混版本、Temporal 身份不符或租约查询失败时，客户写入照旧关闭（`RUNTIME_ADMISSION_CLOSED`）。Worker 在连接付费依赖或开始 Temporal polling 前运行同一 admission；缺配置、身份不匹配或 heartbeat 丢失时保持/切回不就绪并停止 polling。金额、Grant、消费、幂等与 runtime lease 均为 PostgreSQL 权威事实；全局短窗限流为 Redis 原子事实，进程 Map 只能作为显式测试替身或可丢缓存。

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

命名修正（含交付包 §6.4 语义对齐）：`canonical_company` 实为 **workspace 内** canonical（非全球主档）——短期保留表名、文档明确语义，长期拆「平台级绿色 Organization Identity」与「租户级 Account 投影」；本仓机器产出正式命名 **Qualified Buyer Candidate（Batch）**——`Lead`=Company×ICP 资格评估对象（评分读模型），**用户接受后的「正式 Lead」概念上归平台业务核心**（单库现实下由本仓代管 accept 端点，目标归属入 ADR 备案）；ClaimEvidence/FieldEvidence/SignalEvidence 分开。

## 3. 数据平面与最小权限

- Tenant plane：`workspace_id + RLS`（✅ 已建）。
- Platform reference plane：taxonomies、provider 与 source_policy 等目录仍各有明确的写入者。共享企业事实由 ADR-003 的 `platform_shared` 迁移承载，应用侧只读取，数据库拦截 PII 写入。租户 `canonical_company` 投影继续受 RLS 约束。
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

**投递与消费**。内部命令创建工作流时对 AlreadyStarted 幂等。集成事件创建交付记录，`publishedAt` 表示已路由。SaaS pull sink 按交付账本游标拉取并幂等 ACK，启用的 webhook sink 独立签名、重试与记录死信。`contact_refs` 仅保存联系人引用与职务元数据。姓名和邮箱经受权限保护的接口另查。该列表非空时事件分级为 `RESTRICTED`，为空时为 `CONFIDENTIAL`，见[快照分级实现](../../apps/api/src/lead/lead-qualified-snapshot.ts#L252)。派发、SaaS 入箱、业务投影及 ACK 分别按证据核对，部署和接收回执见[当前状态](../status/current.md)。relay 默认单写者。多副本部署时核对[互斥实现](../../apps/api/src/relay/outbox-retry-guard.ts#L66)及数据库支持，`OUTBOX_RELAY_ADVISORY_LOCK_ENABLED` 默认关闭。

## 7. API ownership

- 保留：`/companies` `/icps` `/query-plans` `/discovery-runs` `/canonical-companies` `/leads` `/suppressions`（+补 `/events` 拉取、`/evidence` 查询、`/deletion-requests`）。
- `/campaigns` `/outreach` `/qgos` `/opportunities` **不属于本仓，任何时候不在本仓新增**；改边界唯一途径=修订 ADR-001+三方书面确认。
- 服务间端点（`x-service-token`、mTLS/JWS、平台 JWKS）不进入用户 OpenAPI 的 `securitySchemes`；它们按控制面/平台接口管理，守卫与清单见 controller 注释与对应 guard。
- 统一返回信封 **✅ 收口④已定稿（PR #48）**：2xx 一律 `{data}`；分页 `{data, page:{next_cursor, has_more}}`；错误 `{error:{code,message,details?}}`；`/health*` 探针例外。协议键 snake_case、资源字段 camelCase；运行时与 swagger 声明同源（`common/envelope.ts` + `common/api-envelope.decorator.ts`）。契约唯一真值=code-first 导出的 `packages/contracts/openapi/openapi.json`；端点与 operationId 数量只从机器合同即时计算，不在权威文档手抄。CI 重导出 OpenAPI 核对一致性，并比对 SaaS 已使用操作的兼容性。Evidence/Quality/Rights/Freshness/Cost/Partial 等信封扩展字段待收口⑤⑥随一等 Signal/权利词表补充。

## 8. as-built 缺口登记（已核验，8 项）

| #   | 缺口                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | 证据                                                                                                | 处置                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                   |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | ~~Fit 挂错聚合根（canonical_company 而非 ICP×公司，多 ICP 互相覆盖）~~                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | ~~schema.prisma:504~~                                                                               | ✅ **已修（PR #43）**：fit_verdict/fit_reasons 迁到 Lead（ICP×公司），共享 upsertLeadFit，真库真 RLS 实测两 ICP 独立互不覆盖                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| 2   | ~~ToolBroker 非唯一闸门：主链直调 adapter；source_policy 未登记默认放行（fail-open）；BudgetLedger.open 零调用；allowedTools 全空；伪 workspace 'discovery' 令 AI trace 静默写入失败~~                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                | ~~tool-broker.ts:97、discovery.activities.ts:99~~                                                   | ✅ **已修（PR #51，收口②完成）**：13 个 L0 工具收编 22 处直连出网（发现/富集/intent/采集/理解五链全经 `broker.invoke`，例外四类登记：robots.txt/DNS/模型网关/outbox webhook）；`sourcePolicy=required\|advisory\|none` 分层 fail-closed（未登记/无 reader 拒；用途门按本次调用 purpose 判）+ 8 治理域 seed（algolia.net 如实 REVIEWED_RESTRICTED）；预算真开账（run 开/关账 + sweep 阶段账引用计数 + **LLM 网关 reserve-then-settle**，settle 按 token 折算、截断显性化 run 转 PARTIAL）；allowedTools 4 任务填实 + taskContractId 绑定；ExecutionContext 贯穿灭 'discovery'/'taxonomy' 伪 workspace——AI trace 真库实证写入成功。真库 verify 15 断言 + TED E2E 全绿；对抗复审 11 findings 全修         |
| 3   | ~~Outbox 假发布：LeadQualified 等无 sink 仍标 published——无真实对外交付能力~~                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         | ~~outbox-relay.service.ts:143~~                                                                     | ✅ **已修（PR #46）**：事件注册表三分支 + `outbox_delivery` 账本 + `GET /events` 拉取/ACK + 快照 v1 契约；真库 RLS 实测 24 断言 + 对抗复审 13 findings 全修                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 4   | ~~OpenAPI 双事实源：历史 JSON 与 YAML 计数及消费脚本互相漂移~~                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        | ~~packages/contracts/package.json~~                                                                 | ✅ **已修（PR #48）**：旧 YAML 删除，相关脚本统一读取 code-first `openapi.json`；统一信封定稿（2xx 一律 `{data}`/`{data,page:{next_cursor,has_more}}`，`/health` 探针例外），并覆盖 swagger 响应 schema；CI 核对 OpenAPI 导出一致性与 SaaS 消费面的兼容性。当前端点和 operationId 数量由机器合同即时计算，文档不再保存易漂移数字。                                                                                                                                                                                                                                                                                                                                                     |
| 5   | ~~Intent 是 JSON 投影非一等事实；外部源按 ICP 重复拉取~~                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              | ~~attributes.intent.events[]~~                                                                      | ✅ **已修（PR #56，收口⑤完成）**：`source_signal` 一等信号表（零个人数据白名单 payload、双时间轴 occurred/observed、状态机+TTL、ADR-006 字段全落）+ `signal_ingest` ingest-once 账本（指纹×6h 窗唯一键）；TED/openFDA 投影反转为**只读平台表**（fetch 拆层，构造去 broker）；sweep 四段化；`attributes.intent` 降为可复算投影（recompute surfaces=与增量同过滤面+不动点回归锁；mergeIntent 去重键 epoch 归一——存量旧格式事件一次重写自然收敛无需 backfill）；快照 demand_proof 真值填充（v1 槽位零破坏，rule→additive-6dim-v2）。真库实测：24 条真招标一次拉取、双租户各投 18 家且投影零出网、EXPIRED/REVOKED 剔除+撤即脱敏、复算重建后 unchanged；对抗复审 3 维 21 agent 14 缺陷全修/记档、2 误报驳回 |
| 6   | 实体解析单键选择非身份图（无 merge/split/回放）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | identity.ts:45                                                                                      | ADR-007；R2 落最小版（R3 新 provider 前置）                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| 7   | ✅ **source 层继续收口**：一等 LIA/Art.14/deletion、`DataRightsService`、PII 列级加密、DB 角色拆分和 deletionWorkflow 已存在；#375 已把九个闭合 scope、受控 role map、未知 role 零权限、双 guard 与 OpenAPI `x-required-scopes` 合入 main。当前变更集进一步以不可删除 suppression fact + 单向 LEGAL 提升 + append-only decision 取代裸 DELETE，并让 DataRights DENY 审计先提交、业务拒绝后返回。Production Parity 分支已删除产品 DevTokenVerifier，统一 managed JWKS/role-scope 语义，并增加 `app_user`/runtime lease principal admission。**仍缺**：consent(Art.21)、通用 retention、真正受审批准的 preference release 执行，以及 live SaaS JWKS/token、目标环境 principal 与跨 workspace 运行证据。 | `discovery.service.ts`、`lead.service.ts`、`suppression_decision` migration、auth/runtime contracts | release/correction request 本身不解除 suppression；当前只证明 source、隔离测试、本地非发布 OCI 与先前 disposable DB 权限验证，不能推导部署或 live compliance。                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| 8   | 下游跨-sweep 游标饿死：扫描集不收缩，预算位次后的 match 公司永久饿死                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  | roadmap 🟠（水位列修复进行中）                                                                      | R2 验收：预算位次后公司 N 轮 sweep 内可被处理                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                          |

**2026-10-30 development as-built readback（历史读数；后续读数见[当前状态](../status/current.md)）：** 运行时为 `348fa0cb`（镜像 `sha256:4a76e2c3…`，含 #697/#698/#699）。身份分层已经变化：产品登录/身份与执行预算 Grant 由 **gain-saas** 签发（`AUTH_ISSUER` / `AUTH_JWKS_URI` / `EXECUTION_BUDGET_GRANT_ISSUER` 指向 `https://127.0.0.1:18446`），事件消费（含 LeadQualified ACK）也在 gain-saas；R4 平台权威仍由 GrowthOS 提供（`PLATFORM_CAPABILITY_*`、`TEMPORAL_MACHINE_*` 指向 `18444`），PRD4-D2 已重开，唯一目的是把平台权威迁到 gain-saas 后退役 GrowthOS（P7 切路由、P8 退役）。交付侧 `outbox_delivery` 321 行全部 ACKED；获客模型按任务分层（抽取 `gemini-3.8-flash`、推理 `gpt-6.1-terra`，任务级覆盖见运行 env）。联系人能力仍是缺口：`decision_maker` 等 provider ENABLED 但不在发现 run 内调用，`email_guess` DISABLED，`canonical_contact`/`contact_point` 0 行。

**2026-11-04 development as-built readback（历史）**。 运行时镜像以 `local-config/global/runtime.compose.env` 为准（本文不复写 digest）。身份与 R4 平台权威均在 gain-saas；GrowthOS 已于 2026-10-31 退役，其 issuer 字符串仅作过渡延续。事件消费（含 LeadQualified ACK）在 gain-saas；当时 `outbox_delivery` 记录 475 ACKED / 49 PENDING（在途）。联系人线 M1–M4 已接进 run：`canonical_contact` 129、`contact_point` 134、`company_contact_point` 280；`email_guess` 2026-11-02 重开、待验证。首条 `DONE` run 出现在 2026-11-03。计数快照与阻塞以 [status/current](../status/current.md) 为唯一来源。

## 9. 架构不变量（红线）

以下约束跨 bounded context，任何改动必须新增或修订 ADR 并同步本表，不得在实现或文档中静默变更。

| # | 不变量 | 为什么 | 治理 | 机器检查 |
| --- | --- | --- | --- | --- |
| I1 | 获客边界止于不可变 `LeadQualifiedPackage` | 本仓不拥有 Campaign / 触达 / Opportunity 主状态 | ADR-001、PDR-004 | delivery traceability |
| I2 | 身份只验签，不签发、不存储 | 身份 SoR 在 gain-saas | ADR-011 | JWKS contract tests |
| I3 | MCP / 外部能力是传输，不是授权 | 一切能力必须经 ProviderAdapter、ToolBroker、预算、来源政策与审计 | AGENTS §2、ADR-005 | provider registry + tool broker specs |
| I4 | 出网只经 ToolBroker + source policy（例外须登记） | SSRF / 预算 / 审计的唯一闸门 | ADR-005；PRD4-D9 登记例外 | net-guard、tool-broker specs |
| I5 | development / pilot / production 同构 | 开发不是第二套产品 | ADR-024、`environment-parity-policy.json` | 环境差异登记与代码复核 |
| I6 | API 唯一真值是 code-first OpenAPI JSON | 防止双事实源漂移 | ADR-009 | contracts drift / breaking |
| I7 | 执行授权一次性 Grant，先消费后开工 | 防重复计费与越权执行 | ADR-024 + 2026-10-09/10 租约补充 | execution-budget specs |
| I8 | 租户数据只经 `app_user` + FORCE RLS | owner 连接会静默绕过 RLS | ADR-003 | `packages/db/test/*.rls.spec.mjs` |
| I9 | 平台权威在 gain-saas，schedule 受准入与围栏 | 撤销链与出网围栏是审计边界 | PRD4-D2、RUNBOOK §12 | platform-authority specs |
| I10 | 源码合入 ≠ 部署 ≠ 验收 | 晋级只认 RuntimeEvidence / Release Bundle | ADR-024、AGENTS §4/§7 | 发布资格核验 |
