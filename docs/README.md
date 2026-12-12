# Backend 文档索引

按使用场景整理本仓现存的全部文档（`apps/api/src/skills/` 下的产品运行时技能内容除外）。

## 产品、架构与接入

- [产品范围](product-scope.md)：说明获客主链、引擎与 SaaS 的职责边界，以及个人数据隔离红线。
- [当前架构](architecture/current.md)：说明请求处理、工作流编排、数据权限、技术限额、出网约束与事件交付。
- [接口契约包](../packages/contracts/README.md)：说明 OpenAPI 导出、统一响应信封、类型生成与 SaaS 消费兼容校验。
- [SaaS 接入指南](../packages/contracts/INTEGRATION.md)：按获客阶段列出核心 API 调用顺序、触达避让接口和事件消费步骤。
- [Webhook 推送验签](../packages/contracts/events/WEBHOOK.md)：说明可选事件推送的 HMAC 验签、防重放与重试退避约定。

- [产品事实与文稿核验](backend/product-evidence.md)说明取材、用途、修订及发送前的核对。引擎的 channels 表示获客数据源，内容分发与客户沟通由 SaaS 维护。

## 开发、CI 与运维

- [运行、数据恢复与换版核对](backend/recovery-checks.md)可用于排查公司归属、联系人增量和交付回执。
- [项目首页与本地起步](../README.md)：面向开发者的项目简介、本地构建命令和调试入口。
- [Backend 开发规则](../AGENTS.md)：本仓日常开发规范、常用检查命令和不可破坏的工程约束。
- [Claude Code 入口](../CLAUDE.md)：简短的规则与文档跳转入口。
- [贡献指南](../CONTRIBUTING.md)：分支与工作树习惯、提交流程和 PR 规范。
- [PR 模板](../.github/pull_request_template.md)：中文 PR 正文三节模板。
- [CI 与镜像发布](backend/ci-merge-automation.md)：说明 PR 必过检查、本机构建引擎镜像、宿主切换核验、回退边界与应急流程。
- [旧外联回执的学习修复](backend/outreach-learning-repair.md)说明私有名单、只读预演、历史重建和换版对账。
- [数据库与安全静态检查](backend/ci-gates.md)：说明 Prisma 漂移、迁移完整性（G2）、RLS 目录（G5）与 Raw SQL（G17）检查及基线维护。
- [生产依赖安全审计与基线更新](security/README.md)：说明本地审计命令，以及锁文件变更后的基线重绑与续期。
- [开发快速通道](backend/dev-fast-lane.md)：说明开发环境下如何让单个测试工作空间临时路由到源码 Worker。
- [客户 Temporal 运维](../infra/temporal-platform/runbook.md)：说明原生 Temporal 服务、命名空间合同、机器身份、镜像发布与宿主核验。
- [模型运行观测](backend/ai-observability.md)：说明可选的 Langfuse 开发观测栈启停与元数据导出边界。
- [制裁名单刷新与新鲜度门](backend/sanctions-operator-refresh.md)：说明自动每日刷新、手工运营刷新、启停筛查与新鲜度拦截规则。
- [通用操作产物存储](backend/generic-operation-artifact-storage.md)：说明 MinIO 产物对象的寻址、复用续期、全版本擦除与错误码。

## 获客来源与判定

- [模型任务登记与改动规则](backend/model-governance.md)
- [获客来源目录](backend/provider-registry.md)：说明如何从机器目录、源码和运行配置核对各数据源的能力、许可与启用条件。
- [搜索市场与判站摘要](backend/search-market-and-evidence.md)：说明上游市场参数、摘要许可和回放行为。
- [官网证据块与建档首稿](backend/page-evidence-and-home-draft.md)
- [行业与国家词表](backend/vocab-taxonomy.md)：说明标准词表种子、数据库表结构与查询归一逻辑。
- [资格判定开关与存量重判](backend/judgment-rejudge-batch.md)：说明判定模式开关、演练回滚，以及存量重判的只读规划与线上入口。

## 度量与登记册 Frame

- [指标字典](metrics/metric-dictionary.md)：GainOS 效果指标的统一口径、分层、置信区间与数据来源映射。
- [度量只读 API](metrics/metrics-api.md)：说明引擎侧度量查询接口、租户可见性与字典同步命令。
- [度量聚合与回填](metrics/rollup-workflow.md)：说明日/周度量汇总工作流、幂等口径与本地手工回填命令。
- [度量告警](metrics/alerts.md)：说明阈值与新鲜度告警规则、评估命令及退出码含义。
- [度量报告生成](metrics/reporting.md)：说明如何从只读快照渲染周报与月报。
- [来源记分卡](metrics/source-scorecard.md)：说明离线只读来源记分卡的字段口径、命令与拒收原因码字典。
- [Frame 登记表](metrics/frame-registry.md)：说明 19 个法域市场分母来源的登记状态、许可与准入规则。
- [Frame 导入入口](../apps/api/src/measurement/frames/README.md)：指向机器登记文件与 Frame 脚本手册。
- [Frame 装载与召回审计脚本](../scripts/frames/README.md)：说明官方开放数据清洗、装载、查询预览、域名校验与召回审计。
- [度量只读脚本](../scripts/metrics/README.md)：汇总漏斗基线、联系点盘点、捕获重捕获、字典校验和报表等离线脚本。
