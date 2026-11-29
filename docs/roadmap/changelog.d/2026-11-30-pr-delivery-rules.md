---
date: 2026-11-30
pr:
title: Streamline Backend PR template and add push-cadence and rehearsal PR rules
---

- 起因：原有 PR 模板检查清单未按变更类型区分，条件小节缺少「不涉及」一行写法；开发流程中缺少推送节奏与演练/诊断 PR 的操作规范。
- 改动：
  - 精简 `.github/pull_request_template.md`：保留 8 个既有中文小节标题不变，将「测试 / 验证」按通用、纯文档、常规代码、数据库迁移、合同变更分组并只列 Backend 适用命令，「指标影响」与「合规」给出「不涉及：<一句原因>」一行写法。
  - 更新 `docs/shared/development-process.md` §2B-1：补充推送节奏规则与演练/诊断 PR 规则。
  - 同步 `scripts/pr-body-from-changelog.mjs` 与 `scripts/pr-body-from-changelog.spec.mjs` 的条件小节与验证清单默认模板文字。
- 测试：`node --test scripts/pr-body-from-changelog.spec.mjs`、`node --test scripts/governance-document-drift.spec.mjs`、`node scripts/governance-changelog-fragments.mjs require --base origin/main --head HEAD`、`pnpm docs:verify` 与 `gitleaks` 通过。
- 未做：不改 `.github/workflows/`、CI 脚本与任何产品运行代码；工作区顶层规则与 Skill 由主控审核补丁后统一应用。
