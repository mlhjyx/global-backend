# 项目文档门户

> 文档 ID：`PORTAL-FE-001`
> 层级：`L1 / Navigation`
> 状态：`CURRENT`
> 维护 Owner：`OWN-DOC-GOV`
> 最后核验：2026-11-30（Backend `dff3f759`、gain-saas `26ee9529` 本地快照，核对门户所指正文与跨仓入口）。

查当前事实用下表，找开发、设计、验收或运维入口可直接[按任务下钻](#3-按任务下钻)。

## 1. 当前事实从哪里看

| 要查什么 | 正文 |
|---|---|
| Backend 与 SaaS 的职责和产品边界是什么？ | [产品边界](product-scope.md) |
| 主线已实现什么，还有哪些阻塞和待验证项？ | [当前状态](status/current.md) |
| 代码如何组织，运行时如何接线？ | [as-built 架构](architecture/current.md) |
| 哪些架构决策仍有效，当时为何这样选？ | [ADR 注册表](adr/registry.md) |
| 接下来按什么顺序推进，各阶段的发布条件是什么？ | [发布路线](status/release-plan.md) |

任何“已完成、已接入、已发布、生产可用”声明都必须回到上述事实源、机器合同和相应证据核验。旧 Word、研究稿、原型、历史分支或外部项目不能升级当前状态。

### 1.1 历史与冻结文档的定位

- 查旧版顶层设计，见[已被取代的 v1](archive/research/platform-top-level-design-v1.md)。QGO 等对象的现行归属见[产品边界](product-scope.md)与 [ADR 注册表](adr/registry.md)。
- [Backend 前端规范](frontend/README.md)是目标设计输入（`ACTIVE_INPUT`）。现役 SaaS、GrowthOS 退役与框架待决项由该页链接到各自正文。
- 查建站专题前，先从[运行模式与开关](architecture/current.md#运行模式与开关)确认现役边界，再查[建站决策入口](site-builder/00-decisions-and-coordination.md)或[发布路线](status/release-plan.md)的冻结说明。
- 查历史设计和退役计划，见[归档索引](archive/README.md)。追溯已退出工作树的 Phase 1–8 工作包，查 Git 历史和 PR #158（`a57211e6`）。

## 2. 模块设计文档（docs/modules/）

以下模块文档承接 [Global 产品总设计](product.md)。各模块的实际进展见 [实现状态](status/implementation-matrix.md)。

| 模块 | 产品说明 | 技术方案 |
| --- | --- | --- |
| 账户与工作空间 | [product](modules/account-workspace/product.md) | [technical](modules/account-workspace/technical.md) |
| 卖家知识中心 | [product](modules/seller-knowledge/product.md) | [technical](modules/seller-knowledge/technical.md) |
| 买家知识网络 | [product](modules/buyer-knowledge/product.md) | [technical](modules/buyer-knowledge/technical.md) |
| 买家发现与资格判断 | [product](modules/discovery-qualification/product.md) | [technical](modules/discovery-qualification/technical.md) |
| AI 基础能力 | [product](modules/ai-foundation/product.md) | [technical](modules/ai-foundation/technical.md) |
| 独立站建设 | [product](modules/site-builder/product.md) | [technical](modules/site-builder/technical.md) |

## 3. 按任务下钻

| 任务 | 入口 |
|---|---|
| 理解全产品的九模块目标、核心对象归属和待决项 | [Global 产品总设计](product.md) |
| 查现役 SaaS 的页面、路由、钱包和运行进展 | [gain-saas 文档入口](https://github.com/mlhjyx/gain-saas/blob/main/docs/README.md) · [现役产品说明](https://github.com/mlhjyx/gain-saas/blob/main/apps/web/PRODUCT.md) · [当前状态](https://github.com/mlhjyx/gain-saas/blob/main/docs/status/current.md) |
| 查 SaaS 前端目标规范 | [统一 SaaS 前端规范](frontend/README.md) |
| 设计或开发独立站管理 | [独立站管理 Capability Pack](frontend/modules/independent-site-management/README.md) |
| 实现或核对 Site Builder 后端 | [建站决策与协同](site-builder/00-decisions-and-coordination.md) |
| 查能力、对象、场景的稳定 ID 或负责人 | [治理入口](governance/README.md) |
| 从能力定位 API、源码和测试 | [代码地图](governance/code-map.md) |
| 查 Provider、来源类别和调用门 | [Provider Registry](backend/provider-registry.md) |
| 查 OSS 和外部能力的采用决定、许可和退出条件 | [OSS / 外部能力注册表](backend/oss-registry.md) |
| 开始开发或安排 AI 辅助开发 | [开发流程](shared/development-process.md) · [AI 辅助开发协作入口](ai-development/README.md) · [仓库执行规则](../AGENTS.md) |
| 核验文档一致性或跨仓链接 | [文档自动校验](governance/docs-verification.md) |
| 改获客主链（发现、评分、联系人） | [产品红线](../AGENTS.md#2-产品边界与-no-go) · [当前架构](architecture/current.md) · [当前状态](status/current.md) · [待验证台账](status/pending-verification.md) |
| 做验收、交付或补证据 | [当前状态](status/current.md) · [待验证台账](status/pending-verification.md) · [证据索引](evidence/README.md) |
| 查决策理由或仍待裁决的问题 | [ADR 注册表](adr/registry.md) · [冲突与开放决策登记](governance/conflict-register.md) |
| 查平台调度与客户 Temporal 迁移 | [平台授权模式](runbooks/platform-authority-internal-db-and-slimming.md) · [客户 Temporal](backend/postgres-temporal-customer-migration.md) |
| 运行开发环境或日常排障 | 工作区 `local-config/RUNBOOK.md` · [Compose 项目说明](backend/compose-project-migration.md) · [后端专题](backend/) |

### 产品、设计与前端交接

按角色从[前端阅读路径](frontend/README.md#2-按任务阅读)选正文，统一术语与状态查[术语与状态](governance/terminology-and-status.md)。

### Site Builder 后端与契约

- [PRD](site-builder/01-prd.md)
- [架构](site-builder/02-architecture.md)
- [SiteSpec 契约](site-builder/04-sitespec-contract.md)
- [API 合同说明](site-builder/07-api-contract-draft.md)
- [评测与测试](site-builder/08-eval-testing.md)
- [M1 实施设计](site-builder/09-m1-implementation-design.md)

### QA、运营与恢复

- 查覆盖与测试锚点，见[场景目录](governance/scenario-catalog.md)和[追踪关系](governance/traceability-matrix.md)。
- 查本地诊断，见 [AI 可观测性开发 profile](backend/ai-observability.md)。
- 查前端 QA 和状态恢复，见[前端阅读路径](frontend/README.md#2-按任务阅读)。查独立站的运营交接，见[独立站管理运营与验收](frontend/modules/independent-site-management/operations-and-acceptance.md)。

## 4. 当前产品深度

查分模块实现和验证进展，见[实现状态](status/implementation-matrix.md)。查单项能力承诺，见[能力登记](governance/capability-register.md)。

## 5. 文档分层与生命周期

文档角色、归属和校验覆盖见[文档目录与维护规则 §8](documentation-rules.md#8-文档角色表)。

## 6. 当前承诺与阻塞

独立站的首批承诺与范围见[能力包](frontend/modules/independent-site-management/README.md)，阻塞及前置条件见[冲突登记](governance/conflict-register.md)和[发布证据规范](frontend/12-analytics-testing-and-release-evidence.md)。

## 7. 维护规则

文档拆分、引用和归档按[文档目录与维护规则](documentation-rules.md)，受控文档的检查与发布证据要求见[文档自动校验](governance/docs-verification.md)。
