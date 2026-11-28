---
date: 2026-11-28
pr:
title: "feat(discovery): 合并客观提取、微批量流式精判、L1/L2 异步解耦、单飞去重与单租户硬成本熔断"
---

- 起因：Wave 2 获客流式引擎存在三项主瓶颈与三项上线护栏缺口：单公司客观提取与精判串行调用偏慢、L1 精判受 L2 联系人富化长尾阻塞、并发多租户重复抓取同域网站；同时 Truelist catch-all 解析未接线、单租户缺少脱离钱包/预算开关的技术成本硬上限，以及 `/leads` 与 run 结果默认视图仍混入历史 `fit_verdict IS NULL` 行。
- 改动：
  - 新增 `shared-pool-recall.port.ts` 与 `streaming-l0-shared-recall.ts`，完成与 Track A（PR #1159）七层 `platform_shared` 实体图谱的真实 DI 接线（`worker.ts` 注入 `pgReader: prisma` + `pgWriter: workerOpsDb`，`discovery.module.ts` 暴露 `SharedFactsStreamingHook` / `SHARED_POOL_RECALL_PORT`，L0 召回热/温池公司自动物化入列、L1 命中热池直接零抓取零提取 LLM 复用七层客观档案、新鲜抓取无条件七层扁平回写）；
  - 新增 `objective-company-extractor.ts`，将公司摘要、贸易角色、产品/认证/代理品牌标签、角色邮箱分桶与供应商门户整合为单次结构化快模型调用（含去 PII 与确定性规则回退）；
  - 新增 `fit-icp-cache.ts` 与 `micro-batch-fit.ts`，实现 `(workspaceId, icpVersionHash, entityKey, factVersionHash)` 确定性缓存、前缀 byte-identical 稳定的微批量（默认 10 家、并发 2-6）快模型精判，以及仅对边界/uncertain 样本升级强模型；
  - 新增 `crawl-singleflight.ts` 实现进程内 + Redis `SET NX PX` 域名抓取单飞合并与断网回退；在 `discovery.streaming.workflow.ts` 与新增 `discovery.streaming-l2.workflow.ts` 中通过 `patched(...)` 兼容重放并把 L2 富化异步解耦为 `ParentClosePolicy.ABANDON` 子工作流，使 L1 独立收敛至 `DONE`；
  - 在 `verification-policy.ts` / `verification-waterfall.ts` / `provider-pool.ts` / `reverify-sweep.ts` / `enrich-contact-email.ts` / `step0-pattern-inference.ts` 中仅对 `accept_all`/`catch_all` 分支接线 Truelist 地址级解析（受 `TRUELIST_API_KEY` + `data_provider.truelist=ENABLED` + `source_policy` 三重 fail-closed 门控）；
  - 新增 `execution-budget/tenant-hard-cost-breaker.ts` 单租户小时/日技术成本硬熔断器（Redis + 本地影子账本，在 `WALLET_BILLING_ENABLED=false` / `DISCOVERY_UNCAPPED=on` / bypass 模式下依然强制生效，超限抛出 `TENANT_TECHNICAL_COST_CAP_EXCEEDED`），接入模型网关、工具执行面与邮箱验证链路；
  - 新增 `lead/lead-query-hygiene.ts`，在 `/leads`、`/lead-candidates` 与 `/discovery-runs/:runId/result-view` 默认过滤 `fit_verdict IS NULL` 行，并保留显式 `includeUnjudged=true` 诊断/回填选项。
- 测试：仅本地单测与静态校验覆盖（Vitest 覆盖合并客观提取、ICP 版本缓存、微批量精判与边界升级、Redis 单飞与断网回退、Temporal 重放兼容与 L1/L2 解耦、Truelist catch-all 门控与投票、单租户硬熔断、null-fit 过滤；加上 `@global/api` 构建与类型检查、G9/G16/execution-authority/workflow-constants/changelog/document-drift/`pnpm docs:verify`/`gitleaks`）。
- 未做：尚未部署到现网容器与 Temporal worker、尚未在现网 `global_dev` 执行 Track A 迁移/回灌及现网 Redis/Postgres 端到端验收。
