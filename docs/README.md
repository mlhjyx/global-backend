# Backend 文档

## 系统与接入

- [产品范围](product-scope.md)与[产品总览](product.md)定义业务边界和核心对象。
- [当前系统](status/current.md)列出识别运行配置和身份分工的入口。
- [当前架构](architecture/current.md)说明 API、Worker、数据、执行预算、模型和平台权威的接线。
- [执行预算与结果重放](architecture/execution-budget-authority-artifact-replay-design.md)解释费用权威、耐久结果和 ACK 合同。
- [模块说明](modules/)按账户、AI、买家知识、寻源、卖家知识和独立站说明职责与实现。
- [SaaS 集成与产品规范](frontend/README.md)覆盖页面、权限、状态和跨仓接口。
- [微文案目录](design/content-and-microcopy-catalog.md)给出产品文案与可访问性约定。
- [REST、事件与类型](../packages/contracts/README.md)说明生成式 OpenAPI、Webhook 和共享类型的接入方法。
- [架构决策登记](adr/registry.md)供查阅仍约束当前接口、数据和安全边界的决定。

## 本地运行与运维

- [本地起步](../README.md#本地起步)列出冻结安装、契约包、Prisma 与 API 构建入口。
- [代码导航](CODEX-NAVIGATION-GUIDE.md)定位各 API 模块、Worker 和依赖关系。
- [独立工作树](backend/worktree-management.md)说明 checkout、恢复和清理。
- [开发快速通道](backend/dev-fast-lane.md)与[开发候选镜像准入](backend/development-candidate-admission.md)说明开发运行的两种入口和限制。
- [数据库检查](backend/ci-gates.md)与 [Prisma 漂移](backend/prisma-schema-drift.md)说明迁移、RLS 和原始 SQL 检查。
- [CI 与发布资格](backend/ci-merge-automation.md)说明必过项、制品和授权回执的核对方法。
- [依赖刷新](backend/dependency-refresh.md)、[生产依赖审计](security/README.md)与 [OSS 登记](backend/oss-registry.md)说明依赖和外部能力的维护方式。
- [可观测性](backend/ai-observability.md)和[度量](metrics/README.md)说明实际指标的定义、查询、聚合、告警和[报告生成](metrics/reporting.md)。
- [发现数据源](backend/discovery-sources.md)、[Provider 注册表](backend/provider-registry.md)与[行业词表](backend/vocab-taxonomy.md)说明来源及分类配置。
- [预算账本状态](backend/execution-budget-ledger-states.md)与[大结果对象存储](backend/generic-operation-artifact-storage.md)说明状态读法、留存和清理。
- [判定灰度](backend/judgment-grayscale-runbook.md)、[批量重判](backend/judgment-rejudge-batch.md)与[制裁名单刷新](backend/sanctions-operator-refresh.md)说明运营操作。
- [平台出网恢复](backend/platform-egress-fence-reopen.md)、[平台权威数据库](runbooks/platform-authority-internal-db-and-slimming.md)、[客户 Temporal 迁移](backend/postgres-temporal-customer-migration.md)和 [Temporal PostgreSQL 运维](runbooks/temporal-unified-postgres-migration.md)覆盖受控恢复和迁移。
- [Golden ICP](eval/golden-icp/README.md)说明现有评测入口读取的查询数据和格式。

## 独立站与发布保留材料

- [独立站架构](site-builder/02-architecture.md)、[任务](site-builder/03-agents.md)、[SiteSpec](site-builder/04-sitespec-contract.md)、[接口](site-builder/07-api-contract-draft.md)、[安全](site-builder/06-security-abuse.md)、[设计对象](site-builder/13-design-domain-model.md)与[媒体资产](site-builder/14-media-foundation-mf0.md)说明站点生成和运行合同。
- [模型候选基线](site-builder/model-candidate-baseline.md)与[费用预检](site-builder/model-settlement-preflight.md)说明模型候选和结算边界。
- [发布路线引用](status/release-plan.md)、[独立站决策入口](site-builder/00-decisions-and-coordination.md)、[评测](site-builder/08-eval-testing.md)与 [M1 设计](site-builder/09-m1-implementation-design.md)是模型候选校验的固定路径。
- [机器登记与格式](governance/README.md)、[发布 Bundle](releases/)及 [Bundle 模板](templates/release-bundle.template.json)供发布与资格校验读取。
- [运行证据](evidence/runtime/)由发布资格脚本读取。[独立站证据](evidence/site-builder/)由独立站后续清理任务处理。
- [模型路由证据](evidence/model-routing/)由 Site Builder 路由登记引用。[平台抓取预算登记](implementation-records/platform-channel-crawl-budget-authority.md)由平台权威策略引用。[OpenCorporates 来源说明](research/buyer-intelligence-v3.md)由 Provider 和迁移引用。
