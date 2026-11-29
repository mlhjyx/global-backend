---
date: 2026-11-30
pr: 1184
title: Harden CI aggregator, scope validation, immutable base contract, rerun history, and gate downgrade checks
---

- 起因：CI-P0 审计定位到 `db-tests-service` 与 `db-tests-isolated`（1/2、2/2）未接入必需汇聚、`run_db_tests` 漏覆盖 `infra/postgres/*` 且五个范围输出未做严格布尔校验、`contracts` 从移动分支读取基线且缺失契约文件时静默跳过 `oasdiff`、同 `head_sha` 重跑无前序必需测试失败核验、缺少可信基线门禁降级检测、两个 Canary 在 `main` 上按分支互相取消，以及 PR 构建与密钥扫描持有不必要的缓存/评论写权限（CF-02、CF-06、CF-07、CF-12、CF-13）。
- 改动：
  - 将 `db-tests-service` 与 `db-tests-isolated` 接入 `build · typecheck · test` 汇聚并同步 [`.github/required-contexts.json`](../../../.github/required-contexts.json)，汇聚改用 `if: ${{ always() }}` 显式拒绝取消、失败及未经 `run_db_tests == 'false'` 批准的跳过，重型叶子保留 `${{ !cancelled() }}`，并在 `scripts/governance-ci-contracts.mjs` 增加跨工作流同名 context 与步骤级 `continue-on-error` 校验。
  - 在 `renderer-visual-scope` 为 `run_db_tests` 补齐 `infra/postgres/*`，在分类器与所有下游作业首步强制校验五个严格布尔输出；在 `contracts` 改为从不可变事件 `base.sha`（`push` 为 `before`）读取基线契约，缺基线或文件即失败，并把 `breaking-change-approved` 批准者与基线/候选 SHA 写入 job summary。
  - 新增 `scripts/governance-ci-history.mjs` 与 `scripts/governance-ci-downgrade.mjs`：最终汇聚只读回读同 workflow 同 `head_sha` 全部 run/attempt 的分片回执与前序失败（必需步骤失败须有晚于失败时间的 `ci-test-rerun-approved` 标签事件）；`Governance` 从 `base.sha` 提取降级检测器拦截删测试、新增 `skip`/`only`/`skipIf`、缩减必需检查与新增 `continue-on-error`（首次引入因基线尚无脚本仅报告，合入 `main` 后自动阻断）。
  - 将 `codeql-canary.yml` 与 `supply-chain.yml` 的 `push` 并发组改为按 `github.sha` 隔离；将 PR 的 OCI/MinIO 作业收紧为 `packages: read` 并改由 `main-buildcache` 在非 `pull_request` 的 `main` 运行时刷新 GHCR 缓存；将 `security.yml` 收紧为 `pull-requests: read` 并设 `GITLEAKS_ENABLE_COMMENTS: "false"`；同步更新 [CI / 审查与合并流程](../../backend/ci-merge-automation.md)。
- 测试：本地通过 `governance-ci-topology.spec.mjs`、`governance-ci-history.spec.mjs`、`governance-ci-downgrade.spec.mjs`、`governance-oasdiff-action-pin.spec.mjs`、`governance-document-drift.spec.mjs`、`pnpm governance:verify`、`pnpm docs:verify`、`gitleaks` 与 `gctl check --fast`；远端在 PR 上验证各必需检查与 Canary。
- 未做：不修改 GitHub 外部 ruleset / 仓库设置、不修改发布工作流、不实现门禁降级豁免机制（待产品负责人裁决 O-C）、不涉及 PR 4b 的编译产物复用实验。
