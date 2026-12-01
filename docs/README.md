# Backend 文档

- [产品范围](product-scope.md)与[运行架构](architecture/current.md)说明引擎边界、租户隔离和获客数据流。
- [本地起步](../README.md#本地起步)、[独立工作树](backend/worktree-management.md)与[开发快速通道](backend/dev-fast-lane.md)说明开发环境。
- [CI 与发布](backend/ci-merge-automation.md)、[数据库检查](backend/ci-gates.md)、[Prisma 漂移](backend/prisma-schema-drift.md)与[依赖更新](backend/dependency-refresh.md)说明验证和交付。
- [Temporal 运维](../infra/temporal-platform/runbook.md)、[运行观测](backend/ai-observability.md)、[制裁名单刷新](backend/sanctions-operator-refresh.md)、[制品存储](backend/generic-operation-artifact-storage.md)和[预算账本状态](backend/execution-budget-ledger-states.md)说明日常运维。
- [来源目录](backend/provider-registry.md)、[行业词表](backend/vocab-taxonomy.md)、[判定灰度](backend/judgment-grayscale-runbook.md)及[历史重判](backend/judgment-rejudge-batch.md)说明来源与判定操作。
- [指标字典](metrics/metric-dictionary.md)、[数据来源](metrics/frame-registry.md)、[汇总与同步](metrics/rollup-workflow.md)、[告警](metrics/alerts.md)、[报表](metrics/reporting.md)、[来源记分](metrics/source-scorecard.md)与[指标 API](metrics/metrics-api.md)说明统计口径和操作。
- [REST 和事件合同](../packages/contracts/README.md)用于 SaaS 接入。
