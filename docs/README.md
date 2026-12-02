# Backend 文档索引

## 产品与接入

- [产品范围](product-scope.md)说明获客主链、SaaS 分工和个人数据隔离要求。
- [当前架构](architecture/current.md)说明请求、工作流、数据和事件如何流转。
- [契约包](../packages/contracts/README.md)说明 OpenAPI 导出、响应信封与 SaaS 消费固定。
- [接口接入](../packages/contracts/INTEGRATION.md)给出客户获客的 API 调用顺序和事件确认方式。
- [Webhook 验签](../packages/contracts/events/WEBHOOK.md)定义可选推送的签名和重试。

## 开发与运行

- [本地起步](../README.md)说明如何安装、构建和调试引擎。
- [开发规则](../AGENTS.md)说明日常开发检查和必须保持的约束。
- [Claude Code 入口](../CLAUDE.md)指向适用的规则和文档。
- [贡献指南](../CONTRIBUTING.md)说明变更、审查和交付流程。
- [PR 模板](../.github/pull_request_template.md)提供中文 PR 正文格式。
- [工作树](backend/worktree-management.md)说明基线确认、隔离、取证和清理。
- [CI 与镜像发布](backend/ci-merge-automation.md)说明必过检查、镜像发布和宿主切换。
- [数据库检查](backend/ci-gates.md)说明迁移和 RLS 检查如何复现。
- [Prisma 漂移](backend/prisma-schema-drift.md)说明迁移与 datamodel 的差异如何登记和修复。
- [依赖刷新](backend/dependency-refresh.md)说明依赖升级和审计基线的维护。
- [生产依赖审计](security/README.md)给出供应链检查的本地入口。
- [开发快速通道](backend/dev-fast-lane.md)说明如何隔离一个开发工作空间的客户工作流。
- [客户 Temporal 运维](../infra/temporal-platform/runbook.md)说明服务、命名空间、机器身份和镜像。
- [模型运行观测](backend/ai-observability.md)说明 Langfuse 元数据观测和数据边界。
- [制裁名单刷新](backend/sanctions-operator-refresh.md)说明运营者刷新名单和核验新鲜度。
- [操作产物存储](backend/generic-operation-artifact-storage.md)说明 S3 寻址、保留和擦除语义。

## 获客来源与判定

- [来源目录](backend/provider-registry.md)说明如何辨别来源实现、配置、政策和运行可用性。
- [行业词表](backend/vocab-taxonomy.md)说明词表种子与查询归一。
- [判定灰度](backend/judgment-grayscale-runbook.md)说明判定模式、观测和回退。
- [存量重判](backend/judgment-rejudge-batch.md)说明只读规划、批次入口和人工决策保护。

## 度量与登记来源

- [指标字典](metrics/metric-dictionary.md)说明指标口径和统计限制。
- [度量 API](metrics/metrics-api.md)说明只读接口与字典同步。
- [日汇总](metrics/rollup-workflow.md)说明指标聚合与回填。
- [告警](metrics/alerts.md)说明阈值、规则校验和评估。
- [报表](metrics/reporting.md)说明如何从快照生成周报和月报。
- [来源记分卡](metrics/source-scorecard.md)说明各来源产出和拒收原因的计算。
- [Frame 登记](metrics/frame-registry.md)说明市场分母来源和登记规则。
- [Frame 导入入口](../apps/api/src/measurement/frames/README.md)指向机器登记与装载手册。
- [Frame 脚本](../scripts/frames/README.md)说明官方登记册准备、装载、查询预览和召回审计。
- [度量脚本](../scripts/metrics/README.md)说明离线检查和只读数据库分析。
