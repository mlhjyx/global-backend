# 文档自动校验与例外治理

> 文档 ID：`GOV-FE-008`
> 层级：`L1 / Normative governance`
> 状态：`CURRENT`
> 评审状态：`APPROVED_AT_GATE_8`
> 事实 Owner：`OWN-DOC-GOV`
> 机器政策：[`docs-verification-policy/v1`](docs-verification-policy.json)
> 最后核验：2026-11-30（同步 Site Builder 历史稿归档路径与 v3.1 删除）
> 批准边界：产品负责人条件批准机器门与例外治理；独立人工、真实 Release 和全部 blocker 仍保留

本文定义文档如何进入持续集成、什么必须失败、什么只能告警，以及历史证据为什么不能为了“全绿”被无声重写。机器规则由 JSON 政策和 `scripts/verify-docs.mjs` 承重；本文解释其人类语义。

## 1. 运行方式

```bash
pnpm docs:verify
```

该命令离线运行，不访问数据库。contracts build 在任务 worktree 产生本地构建产物；只需 Markdown 结构诊断时可单跑 `node scripts/verify-docs.mjs`。它运行模型候选基线、contracts build、Model Candidate Registry 与 Markdown 校验（含 changelog 片段格式）。`governance:verify` 的 mutation tests 与机器 Registry/Schema/生成物检查**不再包含在内**（2026-11-12 起去重）：普通 CI 的 `build · typecheck · test` 安装后运行 `docs:verify`，独立 `governance · traceability · release` required context 运行 `pnpm governance:verify`（每个 PR 各一次，不再重复），后者只在 `pull_request` 上再运行一步 `node scripts/governance-changelog-fragments.mjs require --base <base.sha> --head <head.sha>`（push 到 main 时跳过；前一步失败也照跑，同一轮报全）。本地推送前快检 `gctl check` 依次运行 `governance:verify` 与 `docs:verify`。

### 跨仓文档漂移提示

从后端任务工作树运行：

```bash
node scripts/docs-drift-report.mjs --workspace /global
node scripts/docs-drift-report.mjs --workspace /global --backend /global/.agy-worktrees/backend/<topic> --saas /global/.agy-worktrees/gain-saas/<topic>
node scripts/docs-drift-report.mjs --workspace /global --repo backend --base <base-ref> --head <head-ref>
```

默认从工作区的两个根 checkout 读取文档与脚本清单。核对未合入的变更时，用 `--backend`、`--saas` 指向本任务工作树。范围为工作区、两仓 Agent 指令、导航、状态和部署的关键入口。检查相对链接、Markdown 标题锚点、`node scripts/…` 和根 `pnpm` 项目脚本。跨仓 GitHub main 文档链接按本地工作树解析。历史命令与动态 shell、过滤器子命令仍需人工判断。

三个比较参数一起提供。`--repo` 取 `backend` 或 `gain-saas`，引用须本地可读。按合并基点到 head 的已提交路径提示运行、业务与导航变更应复核哪些文档。未提交的文档由入口扫描读取。提示退出码为 0，参数或读取错误为 2。命令只读本地文件与 Git，供自查和审查使用。

## 2. 检查面与失败语义

| 检查面 | 硬失败条件 | 不证明 |
|---|---|---|
| 结构 | 受控文档不是一个 H1、围栏不成对、缺结尾换行、受控表格列漂移 | 内容正确或用户可理解 |
| Document ID | 受控文档缺 ID、任意文档 ID 重复 | Registry 已登记或 Owner 已接受 |
| 状态 | 受控文档缺状态/生命周期、元数据未使用受控反引号格式、状态 token 不在政策词汇 | 产品或实现状态获得批准 |
| 链接 | 仓内目标或 Markdown heading anchor 不存在，或使用会跳到 GitHub host root 的 `/docs/...` 根相对路径 | 外部网页当前可用、链接内容可信 |
| Registry 引用 | Capability/Object/Page/Scenario/Fixture/Adoption/Owner ID 不在各自 Registry 的声明列 | 引用关系本身业务正确 |
| 历史 banner | 已登记的 Site 历史稿缺少冻结、dated 或 superseded 前言 | 可以删除、移动或覆盖历史证据 |
| Provider Registry | 机器清单与代码 seed 的 key/default enablement 漂移、SourceClass 不精确等于代码 manifest、test path 不存在，或生成页被手改 | Provider 当前启用、外部源健康或运行成功 |
| Delivery traceability | Capability/Object/operationId/code/test/Scenario 任一不存在；`PILOT/GA` 无 fresh PASS RuntimeEvidence 或 Release Bundle | test 内容足以覆盖业务语义，或用户已经可用 |
| RuntimeEvidence | 必需字段、SHA、时间窗、result、digest 或声明的本地 artifact 不合法；artifact 路径逃逸、符号链接、非普通文件或超过 10 MiB；过期记录自动失去晋级资格 | artifact 内容真实、环境代表生产或外部系统未变化 |
| Release Bundle | 真实 `*.release.json` 的结构、生成页、证据精确绑定或 merge provenance 不合格，或 `PILOT/GA` 缺少当前有效证据与可验签的产品负责人回执 | 部署实际采用、独立业务验收或新的行动授权 |
| Workflow 供应链与 ownership | 任一 workflow 含 moving-tag/未登记 action，完整 40 位 SHA 与版本注释不匹配，或 CODEOWNERS 结尾治理规则块缺失 | GitHub ruleset 已生效、action 本身无漏洞或外部 review 已发生 |
| Spec 可达性 | `scripts/` 下的 spec 既不在 workflow 经 `node --test`/`tsx --test`（直接或经根 package.json 脚本）执行的入口及其 import 链上，也没有带理由与运行命令登记进 `MANUAL_SPECS`；登记项已失效（已被 runner 执行或文件已删）；runner 用 glob 或指向不存在的 spec | spec 内容正确、手动 spec 近期跑过，或 `scripts/` 以外的测试有 runner 执行 |
| 敏感模式 | Markdown 出现高置信私钥、长 API key 或 AWS access key 模式 | 已完成完整 DLP/secret scan |
| Changelog 片段格式 | `docs/roadmap/changelog.d/` 里出现 README 与 `YYYY-MM-DD-<slug>.md` 片段以外的文件；片段文件名、frontmatter（只许 `date` / `pr` / `title`，日期须为真实日期且与文件名一致）、正文四项（起因 / 改动 / 测试 / 未做）的顺序与内容、一二级标题、引用式链接或脚注定义不合格；政策的 `frontmatterFragmentDirectories` 列了别的目录。错误码 `CHANGELOG_FRAGMENT_*`，由 `docs:verify` 报 | 片段内容真实、`pr` 等于当前 PR 号，或片段已经汇编进 changelog |
| 代码 PR 的 changelog 片段 | PR 相对合并基点（`base...head`）改了 `apps/`、`packages/`、`scripts/`、`infra/` 或根目录的构建与运行时文件（`CODE_ROOT_FILES`：`Dockerfile`、`runtime-entrypoint.mjs`、`package.json`、`pnpm-lock.yaml` 等），却没有新增或修改片段；在片段规则合入前切出的分支（离开 base 的分叉点里有一个没有片段 README：merge 进 main 后仍算，rebase 后不算）直接改 `changelog.md` 也算满足，之后切出的分支不算；diff 算不出、分叉点找不到或其目录树读不出时失败而不放行。只在 governance 工作流的 `pull_request` 上运行 | 片段写得对、PR 作者没有连同检查脚本一起改（fork PR 可以），或过渡期直接改 `changelog.md` 的 PR 不会冲突；也不阻止纯文档 PR 或已有片段的 PR 改 `changelog.md` |

所有硬失败退出码为非零。输出中的计数是本次扫描范围，不是产品能力、测试通过数或发布证据。

## Source PR 说明与合并资格分离

2026-09-21 起不再对 PR 正文做机器检查：原 `nontechnical decision card freshness` context、其 `pull_request_target` 工作流与 `pr-decision-card-status/v4` 解析器已移除（历史合同见 git 历史与[真实验证记录](../ai-development/decision-card-live-validation.md)）。PR 模板保留「给产品负责人的说明」区段，它是作者自述，不被任何 CI 解析，也不产生合并授权或外部证据认证。

真正的 CI、独立审查、未解决讨论和用户授权由执行合并的开发代理在操作前对当前 exact head 分别回读，不依赖 PR 正文或旧事件快照。

该职责拆分不取消任何构建、安全、RLS、迁移或其余 required context，也不改变 RuntimeEvidence、Release Bundle、Pilot/GA 的外部证明规则。源码合并不等于部署或晋级。

## 3. 受控范围

受控范围包括：文档门户、治理 Registry、AI 辅助开发指南、全局前端规范、设计规范、OSS 总账和仍保留的模板；五份权威页与指定活跃 Site Builder 专题页也在机器清单中，必须有单 H1、稳定 Document ID、`CURRENT` 生命周期和“当前事实来源”元数据。

机器政策明确区分三类文件：

- **生命周期必填目录**（`lifecycleRequired`）：`docs/backend/`、`docs/implementation-records/`、`docs/research/`、`docs/roadmap/`、`docs/security/`、`docs/site-builder/`、`docs/status/`、`docs/superpowers/plans/` 下不属于受控、权威当前、历史出处或不可变证据的文档，前 16 行必须有 `> 生命周期：` 行，值取自同一词表（如计划落地后 `CLOSED`、调研与时点报告 `REFERENCE_ONLY`、runbook `GUIDE`、被取代 `SUPERSEDED`）。判断依据另写一行 `> 生命周期依据：`，该行不被解析。缺失为 `LIFECYCLE_MISSING`，非法值为 `STATUS_UNKNOWN`。目的只有一个：读者（包括开发代理）不会把已完成的计划或过时的时点报告当成现行合同。唯一的豁免也写在政策里：`lifecycleRequired.frontmatterFragmentDirectories` 列出的目录（目前只有 `docs/roadmap/changelog.d/`）中的片段（不含该目录 README）用 frontmatter 代替生命周期行，改由「Changelog 片段格式」检查；从政策里删掉该项，片段就重新要求生命周期行。列别的目录会报 `CHANGELOG_FRAGMENT_POLICY`，因为没有脚本检查它们的 frontmatter。
- **权威当前页**：承载当下合同与阶段事实，改动能力时须按阶段回写清单人工复核；机器校验结构、链接、ID、事实来源元数据，并要求生命周期**恰为** `CURRENT`。
- **历史 / provenance 页**：保留当时决策与实施记录。已退出工作树的 R1-min 交接页可按[归档索引](../archive/README.md)从 Git 恢复。机器要求已登记路径的前言含显著历史 banner、结构和链接，不为消除 warning 改写正文。
- **不可改写 evidence**：证据原文只作路径、结构、链接和敏感模式校验；不以当前文档格式或日期要求重写。

研究、实施记录和其他历史输入仍参与链接、围栏、结尾换行、Document ID 唯一性和敏感模式扫描，但已登记的历史表格问题只告警，不因此改写 provenance。

受控范围只能在[机器政策](docs-verification-policy.json)中扩展。不得为使单个 PR 变绿而在脚本里按内容字符串临时跳过。

## 4. 当前显式例外

| 路径 | 例外 | 理由 | 处置 |
|---|---|---|---|
| `docs/templates/前端技术方案模板.md` | 不强制新元数据 | 历史模板不是当前前端方案或 Release schema | `REFERENCE_ONLY`；需要正式前端方案时基于当前规范另行产出 |
| `docs/archive/site-builder/12-site-builder-design-intelligence-and-cc-implementation-v3.2.md` | 历史表格列错误只告警 | `DATED_PROPOSAL` 必须保持原始证据；错误不影响 current truth | 2026-11-30 从 `docs/site-builder/` 迁入归档目录，继续受 `historicalProvenance` 与 `historicalBannerChecks` 校验，不改写历史正文；原 v3.1 同日从工作树删除（Git 历史 `a1d1e22b` 保留） |
| `docs/roadmap/changelog.d/<YYYY-MM-DD>-<slug>.md`（不含 README） | 不要求 `> 生命周期：` 行（政策项 `lifecycleRequired.frontmatterFragmentDirectories`） | 片段用 frontmatter 的 `date` / `pr` / `title` 承担元数据并由 `CHANGELOG_FRAGMENT_*` 校验，下一班发版列车汇编后即删除。风险：片段在目录里停留期间不声明生命周期，读者可能把未汇编的片段当成已归档条目 | Owner：`OWN-DOC-GOV`。关闭条件：恢复「每个 PR 直接改 `changelog.md`」时删除该政策项与本行。successor：汇编后的 `docs/roadmap/changelog.md` 条目 |
| `scripts/governance-changelog-fragments.mjs` 的 `fragmentRequirement`（`changelogEditAccepted`） | 片段规则合入 main 之前切出的分支（`branchPredatesFragmentRule`：离开 base 的分叉点里有一个没有片段 README），改了代码却只改 `changelog.md`、不加片段，也通过（附 `::warning::`）；merge 进 main 后仍放行，rebase 后与之后切出的分支不放行 | 过渡：规则合入时已有在途分支照旧改了 `changelog.md`，不必返工。风险：这些旧分支合入前，`changelog.md` 仍可能出现文本冲突；叠在旧分支上切出的新分支同样有早于规则的分叉点，也被放行 | Owner：`OWN-DOC-GOV`。关闭条件：对 `gh pr list --state open` 列出的每个 PR（含草稿）运行 `require`，都不再打印「cut before the fragment rule」warning 时（命令见 [CI / 审查与合并流程](../backend/ci-merge-automation.md#changelog-片段的汇编)，每班汇编时顺带跑），删除 `changelogEditAccepted`、`branchPredatesFragmentRule`、本行与对应测试。长期不动的旧草稿由 owner 决定关掉或改写片段，不让它无限期拖住；删除后才开 PR 的旧分支按新规则写片段。successor：只认片段的必需检查 |

新增例外必须记录路径、规则、风险、Owner、到期/关闭条件和 successor。永久 wildcard、整目录关闭链接检查或“历史所以都不检查”不允许。

## 5. Registry 引用规则

机器校验只把唯一 Registry 表格的声明列视为定义，再验证所有受控文档中的稳定 ID 引用。Registry 其他列中的 Parent、Pages、Owner 或正文引用不会反向创造定义：

| ID 族 | 唯一机器查找源 |
|---|---|
| `CAP-*` | [Capability Registry](capability-register.md) |
| `OBJ-FE-*` | [Object Registry](core-object-register.md) |
| `PAGE-FE-*` | [页面与能力目录](../frontend/04-page-and-capability-catalog.md) |
| `SCN-FE-*`、`FX-FE-*` | [Scenario Catalog](scenario-catalog.md) |
| `ADP-FE-*` | [OSS Registry](../backend/oss-registry.md) |
| `OWN-*` | [责任词典](terminology-and-status.md#9-责任角色) |

存在性检查不能判断“这个 Capability 是否真的应该引用这个 Page”。语义关系继续由 [Traceability Matrix](traceability-matrix.md)和对应 Owner 审核。

## 6. 状态与证据护栏

- `CURRENT` 说明该文档承担当前规范，不说明内容已实现。
- `APPROVED_AT_GATE_*` 只来自真实批准记录；脚本不根据推荐语句自动升级。
- `AS_BUILT` 声明必须在 Capability/Traceability/Release Bundle 中链接到代码或机器合同，并把 `TEST_ANCHOR` 与当前运行结果分开。
- 只有真实用户可见的 candidate/pilot/GA 才在 `docs/releases/` 创建 Release Bundle。`docs/templates/release-bundle.template.json` 是带显式占位符的输入模板，不是 release；验证器拒绝把占位符、空目录、文档提交或开发机探针冒充发布。
- `PILOT/GA` 的 `OWNER_SIGNED` 须由 [release 授权验证器](../../scripts/release-authorization.mjs) 以已登记公钥离线验证，绑定 bundle 摘要、提交、证据、必需检查和审查记录。`EXTERNAL_UNVERIFIED` 及自报的验证状态无法晋级。
- 大体积日志、截图、扫描报告和含敏感字段的证据放受控 artifact store；Markdown 只保存脱敏索引、hash、环境、提交、时间、结果和 Owner。
- 普通文档的“最后核验”日期仅是人工追溯信息，不作为机械过期门。RuntimeEvidence 是例外：它必须显式绑定 `verified_at`/`valid_until`，到期后自动降为 `HISTORICAL`；模型、运行环境、阶段完成或发布事实不能靠延长文档日期续命。

## 7. 阶段完成回写清单

任何 PR 若改变当前能力、阶段完成度、运行时合同、模型晋级或发布边界，审查必须逐项确认并在 PR 中列出更新或不适用原因：

1. [当前状态](../status/current.md)、[路线图](../status/release-plan.md) 与 [as-built 架构](../architecture/current.md)；
2. [产品边界](../product-scope.md) 与相关 ADR 的 dated as-built 注记；
3. 对应 Site Builder 专题合同页、API/评测/媒体页；
4. 历史入口、handoff、实施记录是否仍须显著标记为历史，而非改写 provenance；
5. 变更是否涉及模型、运行环境、发布或来源政策；若涉及，已否以代码/运行证据核验，而非从文档措辞推定。

不改变当前能力的纯文案、链接或格式 PR 也必须在 PR 模板中明确说明为何不触发本清单。

## 8. 变更与例外流程

1. 在本地运行校验并阅读全部 error/warning；
2. 修正 current 文档；若问题来自冻结证据，先登记例外或 successor，不静默改写历史；
3. 政策变更与脚本变更同 PR，说明新增误报/漏报面；
4. CI 失败不得以删链接、删状态或把文件移出受控目录规避；
5. Release 前另做人类任务走查，机器 PASS 不替代独立 reviewer。

## 9. 当前边界

该校验器不校验外部 URL 在线状态、DOCX 内部链接、Figma/原型内容、OpenAPI 业务兼容、生产证据真伪或用户可用性。外部来源有效期由相应 Owner 管理；机器合同继续使用现有 OpenAPI drift/lint/breaking 门；文档可用性必须由非作者的真实角色走查。

<!-- P8：以受治理文档单独变更验证托管分类。 -->
