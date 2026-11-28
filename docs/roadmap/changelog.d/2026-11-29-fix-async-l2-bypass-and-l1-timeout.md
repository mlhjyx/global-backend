---
date: 2026-11-29
title: Fix async L2 bypass enrichment claim status filter and eliminate L1 timeout waste
---

- 起因：Run 4 真数据验真暴露两处流式获客缺陷：(1) `LEGACY_EXECUTION_BUDGET_MODE=bypass` 下，异步 L2 在 `discovery_run` 进入 `DONE`/`PARTIAL` 后执行，但 `runBypassStreamingContactEnrichment` 认领 SQL 仍写死 `r.status = 'RUNNING'`，导致全部异步 L2 公司静默跳过 Prospeo/Hunter/MillionVerifier；(2) L1 微批次 4×10=40 并发同时冲击 `http.get`（单租户上限 10 并发 / 8 RPS）引发 `RateLimitAcquireTimeoutError`，叠加 `emitObjectiveProfileToSharedFacts` 同步阻塞在每公司 `raceWithTimeout` 内，致使 67/283 家买家被误标 `L1_TIMEOUT`。
- 改动：
  - 将 `apps/api/src/enrichment/safety/streaming-contact-enrichment-results.ts` 的旁路认领 SQL 条件由 `r.status = 'RUNNING'` 对齐为 `r.status IN ('RUNNING', 'DONE', 'PARTIAL')`，并核查确认 `enrichment/` 与 `temporal/streaming*` 无其余异步 L2 `RUNNING` 过滤陷阱。
  - 在 `apps/api/src/temporal/streaming-l1-micro-batch.activity.ts` 中将 `emitObjectiveProfileToSharedFacts` 移出每公司 `raceWithTimeout` 路径，改为受控并发与有界排空的非阻塞后台回写（带 `.catch` 错误兜底防止未处理拒绝），并在 `resolveL1ExtractionWithSharedFacts` 支持 `deferSharedFactsWriteback` 消除重复同步写库与重复 embedding。
  - 为 L1 官网抓取引入跨微批次共享的 FIFO 并发闸门 `AsyncConcurrencyGate`（默认并发 8，支持 `STREAMING_L1_FETCH_CONCURRENCY` 上限 16），且在进入每公司超时计时前获取抓取许可、抓取完立即释放，避免排队消耗单公司超时预算与 40 路并发踩踏。
  - 新增 `streaming-contact-enrichment-results.spec.ts` SQL 模板回归校验及 `streaming-l1-micro-batch.activity.spec.ts` 非阻塞回写与并发闸门单测。
- 测试：已运行 `tsc -p apps/api/tsconfig.build.json --noEmit`、相关及新增 Vitest 单测、G9 文件体量/复杂度门禁、G16/G17、执行权威策略检查、changelog 片段检查、文档漂移检查、`pnpm docs:verify` 与 `gitleaks`（均通过）。
- 未做：待镜像发布与 Run 5 现网真数据复验异步 L2 MillionVerifier 实际验真命中及 L1 超时率下降。
