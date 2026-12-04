# 贡献指南

动手前先读 `/global/AGENTS.md` 和本仓 [AGENTS.md](AGENTS.md)。

## 分支与工作树

- `main` 受保护，所有改动通过基于 `main` 的 PR 合入，不做叠加 PR（Stacked PR）。
- `/global/backend` 根 checkout 只用于 `git pull --ff-only origin main`，不要在里面改文件或跑构建。
- 每次任务在 `/global/.agy-worktrees/backend/<任务>` 下新建独立工作树和分支，确认同一文件只有一个写入者，不动别人的工作树和未提交改动。
- 自己的 PR 合入 `main` 且工作树确认干净、没有独有提交后，及时清理本任务的工作树和本地分支。

## 提交与本地检查

- 提交标题用 Conventional Commits（如 `feat`、`fix`、`docs`、`refactor`、`chore`），摘要写清楚改了什么。
- 本地按 [AGENTS.md](AGENTS.md#开发与检查) 跑构建、lint、Raw SQL 检查和 OpenAPI 导出核对；动了数据库迁移或 schema 时，再按 [数据库检查说明](docs/backend/ci-gates.md) 在一次性 pgvector 库里跑漂移、迁移完整性和 RLS 检查。
- 提交和推送时保留密钥扫描 hook，不要绕过检查，也不要提交任何密钥或真实个人联系方式。

## Pull Request 与合并

- PR 必须以 `main` 为 base，标题用 Conventional Commits 加中文业务摘要，正文按 [PR 模板](.github/pull_request_template.md) 如实填写三节内容。
- 常规 PR 作者自查 diff 且当前 head 必需检查全绿即可；涉及权限、删表/迁移、CI/发布、安全的高风险 PR 按 `/global/AGENTS.md` §1 做一轮独立审查。
- 必需检查、本机构建镜像与宿主核验见 [CI 与镜像发布](docs/backend/ci-merge-automation.md)；squash 合并（不传 `--delete-branch`）、自动合并与流程类改动集中合并窗口见 `/global/AGENTS.md` §1。
- 涉及数据源和联系人时，遵守 [产品范围](docs/product-scope.md#个人数据隔离红线) 的数据分级与合规边界。
