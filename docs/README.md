# Backend 文档

## 系统与接入

- [产品范围](product-scope.md)说明引擎、SaaS 与个人数据的边界。
- [当前系统](status/current.md)定位运行入口、身份配置和任务路由。
- [当前架构](architecture/current.md)说明 API、Worker、数据、制品和事件接线。
- [契约接入](../packages/contracts/README.md)说明 REST、事件与共享类型。
- [代码导航](CODEX-NAVIGATION-GUIDE.md)帮助定位模块和查询改动影响。

## 本地开发与运维

- [本地起步](../README.md#本地起步)与[独立工作树](backend/worktree-management.md)提供安装、构建和工作树操作入口。
- [数据库检查](backend/ci-gates.md)与 [Prisma 漂移](backend/prisma-schema-drift.md)说明迁移、RLS 和静态 SQL 检查的运行方法。
- [开发候选镜像](backend/development-candidate-admission.md)与[开发快速通道](backend/dev-fast-lane.md)说明各自的启动条件和隔离范围。
- [依赖刷新](backend/dependency-refresh.md)与[生产依赖审计](security/README.md)说明依赖维护和[审计基线](security/production-dependency-audit-baseline.json)的用途。
- [可观测性](backend/ai-observability.md)说明本机诊断环境与数据保留。
- [Provider 注册表](backend/provider-registry.md)与[行业词表](backend/vocab-taxonomy.md)说明当前来源及分类配置。
- [预算账本](backend/execution-budget-ledger-states.md)与[大型结果对象存储](backend/generic-operation-artifact-storage.md)说明结算状态、制品保留和擦除。
- [判定开关](backend/judgment-grayscale-runbook.md)、[批量重判](backend/judgment-rejudge-batch.md)与[制裁名单刷新](backend/sanctions-operator-refresh.md)记录日常运营命令及回退。
- [平台数据库模式](runbooks/platform-authority-internal-db-and-slimming.md)与[出网恢复](backend/platform-egress-fence-reopen.md)说明平台权威配置和围栏恢复。
- [客户 Temporal 切换](backend/postgres-temporal-customer-migration.md)与 [Temporal PostgreSQL 运维](runbooks/temporal-unified-postgres-migration.md)说明路由配置、迁移和回退。

## 度量与独立站

- [指标字典](metrics/metric-dictionary.md)、[数据来源](metrics/frame-registry.md)和[指标 API](metrics/metrics-api.md)说明当前口径与查询权限。
- [聚合与回填](metrics/rollup-workflow.md)、[告警](metrics/alerts.md)、[报告生成](metrics/reporting.md)和[来源记分卡](metrics/source-scorecard.md)说明运行方式。指标工具读取[定义](metrics/dictionary/)、[规则](metrics/alerts/rules.v1.json)、[来源登记](metrics/frames/frame-registry.v1.json)和[格式定义](metrics/schemas/)。
- [Golden ICP](eval/golden-icp/README.md)说明如何用[查询集](eval/golden-icp/queries.yaml)评估召回。
- [建站架构](site-builder/02-architecture.md)、[任务](site-builder/03-agents.md)和 [SiteSpec](site-builder/04-sitespec-contract.md)说明站点生成与渲染合同。
- [建站模型候选](site-builder/model-candidate-baseline.md)列出离线评测候选。[建站决策](site-builder/00-decisions-and-coordination.md)、[评测](site-builder/08-eval-testing.md)、[M1 设计](site-builder/09-m1-implementation-design.md)和[发布路线](status/release-plan.md)是候选校验读取的路径。

## 机器登记与发布

- [治理登记](governance/README.md)、[发布资格](backend/ci-merge-automation.md)和 [Bundle 模板](templates/release-bundle.template.json)供当前发布流程查阅。
- [独立站证据](evidence/site-builder/)、[模型路由证据](evidence/model-routing/)与[运行证据](evidence/runtime/)供站点路由和发布资格引用。
- [决策登记](adr/registry.md)供候选校验和现行边界追溯。[外部能力登记](backend/oss-registry.md)供代码索引评测定位。
- [平台抓取预算规格](implementation-records/platform-channel-crawl-budget-authority.md)和 [OpenCorporates 来源说明](research/buyer-intelligence-v3.md)供现有策略工件与 Provider 登记追溯。
