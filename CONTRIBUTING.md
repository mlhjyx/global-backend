# 贡献指南（团队协作流程）

> 面向 Backend 贡献者。仓库执行规则见 [AGENTS.md](AGENTS.md)，多模型协作的职责和默认派工见 [运行模型 §11](docs/ai-development/operating-model.md#11-角色与调度权)。

## 分支

- `main` 受保护，仓内改动通过 PR 合入。开工和写入检查按 [AGENTS.md](AGENTS.md) §0、§5，分支基线与独立任务工作树按 [worktree 手册](docs/backend/worktree-management.md) 建立。
- 任务 PR 合入后，按 [清理门](docs/backend/worktree-management.md#4-删除与清理门) 核对本任务的 worktree 与本地分支再清理。保留常驻的 `local-development`。根 checkout 同步独立核对授权，操作见 [根 main 受控跟随](docs/backend/worktree-management.md#22-根-main-受控跟随)。

## 异常恢复审计（先取证，后重做）

重启、目录失联或修改似乎丢失时，冻结原工作树，按 [恢复手册](docs/backend/worktree-management.md#5-异常恢复与取证) 取证并在隔离候选上重放。若任务 UI 仍能展示 diff，按手册追查持久来源。完成三方对账与相关验证后交回恢复结果，checkpoint 提交或推送依任务授权。恢复候选同样适用清理门。

## 提交信息（Conventional Commits）

提交标题用 `type(scope): 摘要`，类型如 `feat`、`fix`、`docs`、`refactor`、`test`、`chore`、`perf`。正文说明缘由和验证结果。

## Changelog 片段

按 [AGENTS.md §9](AGENTS.md#9-文档与交付) 留存变更记录，填写与汇编方法见 [片段 README](docs/roadmap/changelog.d/README.md)。

- 过渡：片段规则合入 main 之前切出的分支，改代码时只更新 `changelog.md` 仍可放行。用 merge 并入 main 保留例外，rebase 后须补片段。细则见 [片段 README](docs/roadmap/changelog.d/README.md#什么时候必须写) 与 [文档校验例外登记](docs/governance/docs-verification.md#4-当前显式例外)。

## 本地必绿（提 PR 前）

按 [开发流程 §2B-2](docs/shared/development-process.md#2b-2-本地验证阶梯推送前) 准备任务工作树并选择检查。provider、采集和富集改动的真源验证及授权前提也见该节。

## Pull Request

1. 取得开 PR 授权后以 `main` 为 base，使用 GitHub CLI 时指定 `gh pr create --base main`。遵守 `/global/AGENTS.md` §1 的中文标题、正文及合并规范。逐节填写 [PR 模板](.github/pull_request_template.md)，其中「给产品负责人的说明」使用业务语言，要求见 [运行模型 §3.4](docs/ai-development/operating-model.md#34-合并就绪审查代理与产品负责人说明)。候选未齐时可先开草稿。
2. 按 [CI / 审查与合并流程](docs/backend/ci-merge-automation.md) 核对当前 head 的 [必需检查清单](.github/required-contexts.json) 与目标分支生效规则。组织独立审查并按风险补专项复核。问题修复后复验，在对应线程回复处置结果并 resolve。
3. 合并按 [决策登记 §11](docs/governance/conflict-register.md#11-aidev-gate-1-已批准决策) 的 `DEC-AIDEV-004` 或产品负责人对该 PR 的明确指示执行。按工作区规则复核标题与正文，使用 squash，合并操作不请求删除源分支。发布和部署分别按各自授权办理。

## PR 粒度与风险分级

按 [开发流程 §2B](docs/shared/development-process.md#2b-变更分类pr-触发与验证通道) 组织逻辑批次与验证，专项复核查 [CI 风险分级](docs/backend/ci-merge-automation.md#风险分级决定验证深度不授予自动合并)。Site Builder 热点文件与合并顺序见 [协调页](docs/site-builder/00-decisions-and-coordination.md)。

## 合规红线（涉数据源/联系人）

数据分级 🟢公司事实(可商用) / 🟡职能邮箱(ePrivacy) / 🔴人名·联系人(默认隔离 + LIA)。
抓取守 robots/ToS；「法定公开 ≠ 可自由再分发」。详见 [buyer-intelligence-v3.md](docs/research/buyer-intelligence-v3.md)。
