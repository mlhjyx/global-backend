---
date: 2026-11-30
pr:
title: Streamline Backend PR template and add push-cadence and rehearsal PR rules
---

- 起因：原有 PR 模板检查清单未按变更类型区分，条件小节缺少「不涉及」一行写法；开发流程中缺少推送节奏与演练/诊断 PR 的操作规范。
- 改动：
  - 精简 `.github/pull_request_template.md`：保留 8 个既有中文小节标题不变，将「测试 / 验证」按通用、纯文档、常规代码、数据库迁移、合同变更分组并只列 Backend 适用命令（常规代码补文档与治理快门及 `gctl check` 提示，数据库测试注明需获批的一次性 PostgreSQL 且不得连共享库），「指标影响」与「合规」给出「不涉及：<一句原因>」一行写法。
  - 更新 `docs/shared/development-process.md` §2B-1：补充推送节奏规则与演练/诊断 PR 规则（正式 PR 固定直接基于 `main`，演练/诊断 PR 默认仍基于 `main` 开草稿，非 `main` base 仅限当次获批的隔离演练，关闭与清理按各自授权执行）。
  - 修订 `scripts/pr-body-from-changelog.mjs` 与 `scripts/pr-body-from-changelog.spec.mjs`：不再把未验证检查预勾为已通过，也不替作者断言「指标影响」「合规」不涉及，默认留未勾选与「待填写」由作者补全；单测改为逐项全等比对全部 H2 标题并覆盖未验证与条件项场景。
- 测试：`node --test scripts/pr-body-from-changelog.spec.mjs`、`node --test scripts/governance-document-drift.spec.mjs`、`node scripts/governance-changelog-fragments.mjs require --base origin/main --head HEAD`、`pnpm docs:verify` 与 `gitleaks` 通过。
- 未做：不改 `.github/workflows/`、CI 脚本与任何产品运行代码；工作区顶层规则与 Skill 由主控审核补丁后统一应用。
