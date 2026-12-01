---
date: 2026-11-30
pr:
title: Sync ruleset declarations and add emergency procedure after 2026-11-30 switch
---

- 起因：产品负责人批准 O-A/O-B 后，2026-11-30 已将 `global-backend` `main` ruleset（`18617745` `protect-main`）切换为开启 strict、仅允许 squash、移除管理员常设绕过且 8 项必需检查全部绑定 GitHub Actions（`15368`）；仓内声明与操作流程文档仍记录旧状态，且缺少去掉常设绕过后的紧急处理流程。
- 改动：
  - 更新 `.github/required-contexts.json` 的 `external_ruleset_requirements`：补充 `ruleset_id`、`ruleset_name`、`strict_required_status_checks_policy: true`、`required_status_check_integration_id: 15368`、`allowed_merge_methods: ["squash"]`、`bypass_actors: []`、`current_user_can_bypass: "never"`、`emergency_procedure` 引用，并将 `merge_evidence` 收敛为仅记录 `SQUASH`（保留 2026-11-30 前历史回执说明），同时在 `user_authorization` 注明 Agent 不得自行修改 ruleset。
  - 更新 `docs/backend/ci-merge-automation.md`：新增「2026-11-30 ruleset 变更（产品负责人授权 O-A/O-B）」小节（含变更前后对照、读回时间与证据路径、真实 PR 证据及对 `gain-saas` 旧演练 ruleset `27039581` 的如实记录）与「紧急处理流程」小节；将 L4 合并方式、外部 ruleset 配置清单及开发代理收口步骤中的旧表述改为现行状态，并将 2026-09-21 与 2026-08-09 旧小节标注为历史记录保留原文。
- 测试：`pnpm docs:verify`、`node --test scripts/governance-document-drift.spec.mjs`、`node scripts/governance-changelog-fragments.mjs require --base origin/main --head HEAD` 与 `gitleaks` 通过；`pnpm governance:verify` 初跑有一处受本机 `TMPDIR` 影响的环境差异（`temporal-platform-infrastructure-contract.spec.mjs`），以 `TMPDIR=/tmp` 定向复跑 17/17 通过，`governance-verify.mjs verify` 与 workflow 常量检查通过。
- 未做：不改任何 `.github/workflows/`、门禁脚本或 GitHub 远端 ruleset 配置；新增声明字段的取值暂不由降级检测器核验（单独放宽这些字段不会被报出），现行保护由 GitHub ruleset 本身生效。

> 历史记录。相关检测器、O-C 回执和重跑审批规则的现状见 [2026-12-01 退役决定](../../governance/conflict-register.md#114-2026-12-01-ci-门禁简化决定)。
