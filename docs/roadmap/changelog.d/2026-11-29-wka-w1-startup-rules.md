---
date: 2026-11-29
pr:
title: Slim the Claude entrypoint and move host constraints to the workspace AGENTS
---

- 起因：工作区目录与知识架构设计（`global-wka-20261129` W1，WKA-D1 已批准）把 `/global/AGENTS.md` 定为三家共用的唯一启动正文；`CLAUDE.md` 的全量预读清单让 Claude 开工读取约 211 KB，`AGENTS.md` §0 的 `gctl doctor` 每次约 14 分钟。
- 改动：
  - `CLAUDE.md` 删去全量预读清单，只保留 `AGENTS.md` 与 `docs/status/current.md` 两处受检链接和按任务路由的说明。
  - `AGENTS.md` §0 开工改为核对 `pwd` 与 HEAD、读 `current.md` 顶部速查；§6 补数据库迁移约束（前向 Additive、`lock_timeout`、`NOT VALID`、`SECURITY DEFINER` 的 `search_path` 末尾 `pg_temp`），承接原 `/global/CLAUDE.md` 的同类规则；§3 与 `README.md`、`docs/shared/development-process.md` 中指向 `/global/CLAUDE.md` 的宿主入口改为 `/global/AGENTS.md` 与 RUNBOOK §0。
  - `scripts/governance-document-drift.spec.mjs` 新增回归：全量预读链接与开工必跑 doctor 不得回来，含正负例。
- 测试：`node --test scripts/governance-document-drift.spec.mjs`；`pnpm docs:verify`；`node scripts/governance-changelog-fragments.mjs require --base origin/main --head HEAD`；`gitleaks`。
- 未做：`current.md` 顶部速查与历史外移属同一设计的 W3，另行提交；工作区非 Git 文件（`/global/AGENTS.md`、RUNBOOK、根 `CLAUDE.md` 链接）在仓外按变更前副本留痕。
