# Backend 文档索引

从用户现象选入口。改接口先查合同，查结果先对照证据及回执，做运维先确认目标环境。引擎里的 channels 表示获客数据源，客户沟通与内容分发由 SaaS 负责。

## 产品、架构与接入

| 问题 | 阅读顺序 |
|---|---|
| 这个功能属于哪个仓？ | [产品范围](product-scope.md) → [当前架构](architecture/current.md) |
| SaaS 怎样发起任务、获取结果？ | [SaaS 接入指南](../packages/contracts/INTEGRATION.md) → [接口契约包](../packages/contracts/README.md) → [Webhook 推送验签](../packages/contracts/events/WEBHOOK.md) |
| 为什么资料能展示却不能写进文稿？ | [产品事实与文稿核验](backend/product-evidence.md) → [官网证据块与建档首稿](backend/page-evidence-and-home-draft.md) |
| 找人结果怎样保存、重放和回填？ | [联系人结果加密与重放](backend/operation-result-pii.md) → [运行、数据恢复与换版核对](backend/recovery-checks.md) |

## 开发、CI 与运维

| 场景 | 阅读顺序 |
|---|---|
| 进入工作树或提变更 | [项目首页与本地起步](../README.md) · [Backend 开发规则](../AGENTS.md) · [Claude Code 入口](../CLAUDE.md) · [贡献指南](../CONTRIBUTING.md) · [PR 模板](../.github/pull_request_template.md) |
| 使用 AI 开发、研究或反手搓 | [Backend AI 开发工作流](governance/ai-workflow.md) · [模块验证地图](verification-map.md) · [模型任务登记](backend/model-governance.md) |
| 数据库、原始 SQL 或依赖变更 | [数据库与安全静态检查](backend/ci-gates.md) · [生产依赖安全审计与基线更新](security/README.md) |
| 源码调试与托管进程表现不同 | [开发快速通道](backend/dev-fast-lane.md) · [客户 Temporal 运维](../infra/temporal-platform/runbook.md) |
| 核实发布、回退与历史结果修复 | [CI 与镜像发布](backend/ci-merge-automation.md) · [运行、数据恢复与换版核对](backend/recovery-checks.md) · [旧外联回执的学习修复](backend/outreach-learning-repair.md) |
| 检查运行产物、保留和清理 | [通用操作产物存储](backend/generic-operation-artifact-storage.md) |
| 核查中间证书包来源 | [API 证书说明](../apps/api/src/adapters/tls/NOTICE.md) · [抓取服务证书说明](../infra/crawl4ai/NOTICE.md) |

## 获客来源与判定

| 现象 | 阅读顺序 |
|---|---|
| 调查没有命中，国家或品类不对 | [获客来源目录](backend/provider-registry.md) → [行业与国家词表](backend/vocab-taxonomy.md) → [搜索市场与判站摘要](backend/search-market-and-evidence.md) |
| 角色不对、旧结果要重判 | [资格判定开关与存量重判](backend/judgment-rejudge-batch.md) · [制裁名单刷新与新鲜度门](backend/sanctions-operator-refresh.md) |
| 提示或路由变更后效果有差异 | [模型任务登记与改动规则](backend/model-governance.md) → [模型运行观测](backend/ai-observability.md) |

## 度量与登记册 Frame

- 解释统计口径和数据时效，查 [指标字典](metrics/metric-dictionary.md)、[度量只读 API](metrics/metrics-api.md)、[度量告警](metrics/alerts.md)。
- 核对来源独有贡献，查 [来源记分卡](metrics/source-scorecard.md) 和 [度量只读脚本](../scripts/metrics/README.md)。
- 出周报或定位聚合缺口，先读 [度量报告生成](metrics/reporting.md)，涉及写入或历史回填再读 [度量聚合与回填](metrics/rollup-workflow.md)。
- 核对市场分母，依次查 [Frame 登记表](metrics/frame-registry.md)、[Frame 导入入口](../apps/api/src/measurement/frames/README.md)、[Frame 装载与召回审计脚本](../scripts/frames/README.md)。

## 维护方法

操作步骤随对应模块维护，索引只指路。接口字段由导出物维护，产品目标、真实运行情况和验收结论分开写。变更入口时检查旧链接、调用方和原文件的引用。运行时技能内容单独维护，不列入本索引。
