# 贡献指南

先读本工作树的 [AGENTS.md](AGENTS.md)。在 Global 宿主按 `/global/AGENTS.md` 管理工作树、授权和交付，禁止在共享根目录修改或构建。

## 分支与工作树

从 `main` 创建独立分支，直接向 `main` 提 PR。合并后确认任务工作树无其他使用者、未提交内容或独有提交，再清理自己的工作树和分支。

## 提交与本地检查

- 提交标题用 Conventional Commits（如 `feat`、`fix`、`docs`、`refactor`、`chore`），摘要写清楚改了什么。
- 例行检查由 CI 运行。按[开发与检查](AGENTS.md#开发与检查)完成改动需要的生成、复现与业务验证。改迁移或 schema 时，按[数据库检查说明](docs/backend/ci-gates.md)在获准的一次性 pgvector 库中验证。
- 提交和推送时保留密钥扫描 hook，不要绕过检查，也不要提交任何密钥或真实个人联系方式。

## Pull Request 与合并

- PR 必须以 `main` 为 base，标题用 Conventional Commits 加中文业务摘要，正文按 [PR 模板](.github/pull_request_template.md) 如实填写三节内容。
- Global 宿主的审查与合并条件按 `/global/AGENTS.md` §1 执行。高风险改动由不同模型的非作者独立审查一轮。
- 必需检查、本机构建镜像与宿主核验见 [CI 与镜像发布](docs/backend/ci-merge-automation.md)。
- 涉及数据源和联系人时，遵守 [产品范围](docs/product-scope.md#个人数据隔离红线) 的数据分级与合规边界。
