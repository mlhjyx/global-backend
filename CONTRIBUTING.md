# 贡献指南

先读 [AGENTS.md](AGENTS.md) 和 `/global/AGENTS.md`。按 [工作树手册](docs/backend/worktree-management.md) 核对远端基线、选独立目录并保留他人的工作。改动后按影响执行 [仓内检查](AGENTS.md#开发与检查)。

PR 以 `main` 为 base。标题使用 Conventional Commits 和中文业务摘要，正文使用 [模板](.github/pull_request_template.md)。按 [CI 与发布说明](docs/backend/ci-merge-automation.md) 核对当前提交上的必过检查。合并、审查等级和每日流程类改动合并窗口见 `/global/AGENTS.md` §1。

合入后按 [清理条件](docs/backend/worktree-management.md#4-删除与清理门) 处理本任务 worktree 和分支。发现路径失联或内容疑似丢失时，先按 [取证步骤](docs/backend/worktree-management.md#5-异常恢复与取证) 保全现场。
