---
date: 2026-11-30
pr:
title: Zero-migration v2 streaming read-side fallback for Wave 4 Bandit and Query Coverage Ledger
---

- 起因：现网工作空间（如 WS `06832e39`）的历史寻源运行均为 v2 流式寻源（`execution_contract_version = 2`、`pipelineMode = 'streaming'`），每条查询回执落在 `discovery_run.stats->'perQuery'`，公司归因落在 `raw_source_record` / `identity_link` / `lead` / `contact_point`，并未写入 v3 账本表 `source_yield_ledger` 与 `discovery_query_receipt`。导致 Wave 4 支柱 5.1（Thompson Sampling Bandit）与支柱 5.2（查询覆盖账本）在流式工作空间上读到空历史而退化为 no-op。
- 改动：
  1. `apps/api/src/discovery/query-coverage-ledger.ts`：在保留原 v3 `discovery_query_receipt` 查询的基础上，补充严格参数化、遵循 RLS 的 `discovery_run` 流式回读（按 `run_id` 排除已入 v3 表的运行防双计；兼容 `stats->'perQuery'` 的对象映射与数组形态；经 `raw_source_record` + `identity_link` 单遍窗口函数归因跨 run 净新增与复用企业数），并对畸形/空 `stats` 做 fail-open 保护；
  2. `apps/api/src/discovery/source-yield-allocator.ts`：在保留原 v3 `source_yield_ledger` 查询的基础上，补充严格参数化、遵循 RLS 的流式运行与成果聚合（按 `run_id` 排除已入 `source_yield_ledger` / `discovery_query_operation_attempt` 的运行、按 `canonical_company_id` 排除已入 `discovery_company_materialization_outcome` 的公司，避免混合工作空间双计），整合 `stats->'perQuery'` 的召回/成本/尝试/空返失败率与 `lead` / `contact_point` 的匹配和 `VALID` 邮箱产出，支持多国 ICP 范围过滤并保持人民币 `¥` 成本效率折算与 fail-open 保护；
  3. `apps/api/src/icp/icp-query-plan-adaptive.ts`：多国目标市场 ICP 调用 `loadBanditSourceYieldArms` 时传递完整目标国集合 `countries`（单国市场维持原单国分层），避免跨国源（如英国 `companies_house_registry`）在仅按首个目标国过滤时被误判为零匹配。
- 测试：
  - 新增并运行 `source-yield-allocator.spec.ts`、`query-coverage-ledger.spec.ts`、`icp-query-plan-adaptive.spec.ts`、`plan-query-sources.spec.ts` 与 `icp.service.spec.ts` 单测（覆盖纯流式 0 行 v3 激活、混合 v2+v3 去重、畸形/空 `stats` fail-open 与人民币 `¥` 效率排序）；
  - 在 `global_dev` 只读复核（`app_user` + `SET LOCAL app.current_workspace_id`）真实工作空间 `06832e39`（ICP `59d03eea`）的 SQL 返回与 `EXPLAIN ANALYZE` 延迟（均 `< 50ms`）；
  - 运行 `corepack pnpm api:build`、ESLint（`--max-warnings=0`）、G9/G15/G16/G17、`governance-changelog-fragments.mjs`、`governance-document-drift.spec.mjs`、`pnpm docs:verify`、`code-intelligence:check` 与 `gitleaks`。
- 未做：零 Prisma 迁移、零 OpenAPI 变更、零历史数据回填；不触碰 `guarded-http.ts` 与 `gain-saas` 仓库；尚未发布镜像与实网执行 Run 7B（待合入后由发布流统一出包验收）。
