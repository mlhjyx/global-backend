---
date: 2026-11-30
pr:
title: Decouple Async L2 stateless bypass technical call budgets from L0+L1 per company
---

- 起因：在 `LEGACY_EXECUTION_BUDGET_MODE=bypass` 下，500 家大规模流式寻源（如 Run 7B `fe79f418`）的 L0 召回、L1 判分与异步 L2 联系人补全共用同一个 `binding.accountKey` 计数桶（单任务工具调用上限 `2,000`），导致 L0+L1 消耗过半额度后，异步 L2 在第 31/44 家匹配公司处触发 `TECHNICAL_TASK_LIMIT_EXCEEDED (tool.callsPerTask: observed 2001 > max 2000)`，造成尾部 14 家公司补全失败。
- 改动：
  - 在 `apps/api/src/execution-budget/legacy-execution-budget-mode.ts` 中新增基于 `AsyncLocalStorage` 的旁路技术预算作用域（`withBypassTechnicalBudgetScope`、`buildStreamingL2CompanyBypassBudgetScope`、`resolveBypassTechnicalBudgetCounter`），并在 `STATELESS_TASK_HARD_LIMITS` 中为异步 L2 显式定义按公司隔离的防死循环技术上限（`maxStreamingL2ToolCallsPerCompany=300`、`maxStreamingL2ModelCallsPerCompany=100`、`maxStreamingL2OperationsPerCompany=500`）；同步接入 `StatelessTechnicalBudgetStore`、`apps/api/src/tools/tool-broker-bypass.ts` 与 `apps/api/src/model-gateway/router-model-gateway-bypass.ts`，仅隔离内存防爆计数器而完全保留原始 `binding.accountKey` 与 `usage_ledger`/`ai_trace` 的 `runId` 归因。
  - 作用域入口对 `platform`、非 UUID 工作区、`market.candidates.generate:*` 持久旁路账户及越界上限做 fail-closed 拒绝，且子域上限与显式上限取最小值（绝不放宽既有护栏）；`enforce` 模式、RS256 Grant、单租户硬成本熔断阀（`¥182.50/h`、`¥730.00/d`）及 Temporal 工作流历史均保持零改动。
  - 在 `apps/api/src/temporal/streaming-contact-enrichment.ts` 导出幂等包装函数 `runWithStreamingL2BypassBudgetScope`，在 `apps/api/src/temporal/discovery.streaming.activities.ts` 的 `enrichStreamingTopKCompany` 与 `enrichMatchedStreamingCompany` 仅于 `bypass` 模式下按 `streaming-l2:${runId}:${companyId}` 隔离单公司异步 L2 技术计数。
- 测试：补齐 RED→GREEN 单元测试（`legacy-execution-budget-mode.spec.ts`、`discovery.streaming.activities.spec.ts`、`streaming-contact-enrichment.spec.ts`），验证 L0+L1 耗尽 `2,000` 次工具调用后 45–50 家异步 L2 匹配公司全部顺利跑满、单公司越界（301 次工具调用 / 101 次模型调用 / 操作数越界）立即触发 `TECHNICAL_TASK_LIMIT_EXCEEDED`、`usage_ledger`/`ai_trace` 保持原 `binding.accountKey` 归因，以及 `enforce` 模式与 `platform` 作用域完全不受影响；本地通过全套 Vitest（含 `acquisition-v2-modes.replay.spec.ts` 与 `tool-broker*.spec.ts`）、`corepack pnpm api:build`、`eslint --max-warnings=0`、G9/G15/G16/G17、`execution-authority-policy`、`governance-changelog-fragments`、`governance-document-drift`、`docs:verify`、`code-intelligence:check` 与 `gitleaks`。
- 未做：未修改任何 Prisma 迁移、OpenAPI 契约、`gain-saas` 仓文件、Temporal 工作流定义或宿主机运行配置；现网 500 家大规模寻源复测待发版后另行验证。
