# 开发与实施流程

> 文档 ID：`DOC-SHARED-DEVELOPMENT-PROCESS-001`
> 生命周期：`GUIDE`（2026-11-04 由 `DRAFT` 转正，产品负责人批准文档治理计划）
> 生命周期依据：承接已批准方案 §12；与 `AGENTS.md`、`docs/backend/ci-merge-automation.md` 一致。

## 0. 适用判断与开工准入

先按 [AGENTS.md §0](../../AGENTS.md#0-最小工作循环) 开工，按改动性质选择适用流程。

| 改动性质 | 必须 | 可以跳过 |
| --- | --- | --- |
| 对外行为、数据合同、安全边界、平台权威、费用路径 | 计划或 ADR + 独立自审 + 证据 | 无 |
| 内部重构、文档、测试、脚本 | 相关测试 + 自审 | ADR / 计划 |
| 紧急热修 | 先修复并留痕，事后补记录 | 事前计划 |

**Definition of Ready** 要求开工前明确目标、非目标、验收标准、证据计划和回退方案。涉及不变量、费用或外部动作时另记授权。正式架构或安全方向变更按 [AGENTS.md §5](../../AGENTS.md#5-所有权worktree-与外部动作) 确认规格。

## 1. 文档梳理与实现状态

- 文档选址和阶段回写分别见 [文档维护规则](../documentation-rules.md)与 [AGENTS.md §9](../../AGENTS.md#9-文档与交付)。[实现矩阵](../status/implementation-matrix.md)是设计与实现对应关系的唯一矩阵。
- 每个模块 `technical.md` 必须维护「实现状态与缺口」：as-built 路径、测试、运行证据、缺口、下一步、owner。
- 文档生命周期与例外见 [文档自动校验](../governance/docs-verification.md)。

## 2. 功能开发流程

1. **需求/决策**：产品负责人拍板；写入模块 `product.md` 的「待决问题」→ 决定。
2. **设计**：模块 `technical.md` + ADR（对象归属/边界/安全/数据合同）。
3. **计划**：`docs/superpowers/plans/YYYY-MM-DD-<topic>.md`（生命周期字段、验收、回退）。
4. **实现与测试**。按 [AGENTS.md §6](../../AGENTS.md#6-实现与安全门) 做 TDD，优先覆盖安全、RLS、预算和幂等场景。
5. **PR 与合并前验证**。按 [贡献指南](../../CONTRIBUTING.md#pull-request) 办理，页面验证的时序按 `/global/AGENTS.md` §1。
6. **发布**。使用独立授权的发布窗口。受保护发布环境由拥有审批权的负责人处理；回读制品采用、运行检查与回退证据。
7. **验收**。按影响范围用 Playwright 走主链路和异常路径，做获授权的真数据有界抽验，留存对应环境的 RuntimeEvidence。
8. **文档回写**。按 [AGENTS.md §9](../../AGENTS.md#9-文档与交付) 确定应更新的入口，按 §1 核对模块实现状态。
9. **发版列车**：pilot/prod 人工审批；Release Bundle。

## 2A. 提案与验证生命周期

计划与提案统一四态；ADR 与证据各自只证明一轴：

| 状态 | 进入条件 | 谁确认 |
| --- | --- | --- |
| `DRAFT` | 计划落盘 | 作者 |
| `APPROVED` | 产品负责人批准 | 产品负责人 |
| `IMPLEMENTED` | PR 合入 main | 机器门 |
| `VERIFIED` | RuntimeEvidence PASS 或用户验收 | 产品负责人 / 证据 |
| `CLOSED` | 已交接或归档 | Owner |

ADR 的 `ACCEPTED` 只表示决定生效，不等于实现或验收；`docs/evidence/` 只证明验证，不升级产品承诺。

## 2B. 变更分类、PR 触发与验证通道

进入两仓主线的改动通过 PR 交付，粒度按 §2B-1。同一 PR 含多类改动时按最高类决定验证和审查深度。

| 类别 | 适用 | 需要 | 不需要 |
| --- | --- | --- | --- |
| T0 普通文档快通道 | 不改变规范语义的说明、错别字、措辞与格式、导航修正、代码旁注释性说明 | worktree + 分支 + 独立自审 + `docs:verify` 与 gitleaks；CI 走纯文档快通道，不跑无关构建 | 计划、ADR、重型检查 |
| T1 产品、设计和规范 | PRD、ADR、技术架构、产品行为规范、安全/权限约束的设计、正式验收标准、evidence 与 release 记录 | worktree + 分支 + 独立自审 + 对应 Owner 的规范审查 + 必需检查在当前 head 全绿 | 计划（改动本身就是规范时） |
| T2 常规代码 | 业务代码、API、前端功能、内部重构、常规测试与脚本、依赖补丁 | T1 全部 + 与改动范围对应的 build / typecheck / test / lint（本地验证阶梯见 2B-2） | — |
| T3 高风险修改 | 数据库迁移、多租户 RLS 与权限、身份与鉴权、费用/模型调用/外部执行、联系人数据与真实触达、CI/发布/治理机器政策（required-contexts、verifier、schema、ruleset 要求）、大批量文件删除 | T2 全部 + 计划或 ADR（适用时）+ 专项审查、负向测试、回退方案与证据 | — |
| 紧急热修（通道，不是类别） | 线上或运行故障 | 先修复、标注 hotfix、事后 24 小时内补记录与证据 | 事前计划 |

**T3 独立审查**：T3 类 PR 在自审之外至少做一次独立审查（另一个 AI 会话或人工），审查记录贴 PR；DEC-AIDEV-004 的常设合并授权不豁免这一步。

**T0 不由目录决定**：`docs/governance/`（机器政策与 registry/schema）、`docs/adr/`、`docs/evidence/`、`docs/releases/`、`docs/security/` 以及任何被 CI、脚本或机器合同引用的文件属于 T1 或 T3；`.github/`、`scripts/` 永不属 T0。CI 的 `run_code` 快通道只决定跳过哪些构建步骤，不改变变更类别与审查要求。

工作区运维文件按工作区授权修改并留痕。本地临时文件和个人记忆留在仓外。推送与合并前按工作区规则完成检查，禁止用 `--no-verify` 绕开门禁。

### 2B-1 粒度与批次（PR 的计数单位）

**PR 的计数单位是「一个可独立审查、可独立回滚的逻辑变更」，不是一次编辑、一个文件或一个 commit。**

| 粒度 | 判定 | 怎么提 |
| --- | --- | --- |
| micro | ≤1 文件、纯文档/注释/配置、无行为变化 | 不单独开 PR：攒进同主题批次 PR，或搭同主题在途 PR |
| small | 单点修复/小功能；diff 目标 ≤300–400 行（不含锁文件与生成物） | 独立 PR；一个任务内多个 commit 走同一个 PR |
| feature | 多文件或跨层（数据/合同/逻辑/文档） | 拆成可独立合入的步骤；有依赖时先按工作区合入规则确定顺序，每步合入后 main 可运行 |
| epic | 新能力、架构或安全边界变化 | 先计划/ADR（触及 T3 领域时按 T3），再按 feature 拆 |

**批次规则**：同主题的 micro 改动可以攒一个工作段（或一天）合成一个 PR；不相关的修复不合并，保留 bisect 与 revert 的清晰度；紧急热修单独走热修通道。**已开 PR 的同主题修正追加到该 PR，不新开**——例如 PR 因门禁超限需要压缩入口文件、或补一条规则，属于原 PR 的收尾。

**推送节奏**：一组相关修改先完成必要本地验证，再集中推送一次，避免短时间连续零散追加推送打断或浪费在跑 CI。需要早期 CI 验证或协作时，推送到已开的 PR（候选未齐时先开草稿），不为凑齐全部收尾工作而推迟有价值的早期检查。子 Agent 数量、文件数和本地 commit 数不决定 PR 数量。

**演练 / 诊断 PR**：与正式交付 PR 区分处理（正式 PR 均直接基于 `main`）。创建前先写明验证场景清单，默认仍直接基于 `main` 并设为草稿，标题显式标明「演练」或「诊断，不合并」；仅当次获批的隔离演练允许以指定的非 `main` 演练分支为 base。运行后留存对应证据，关闭 PR 与清理临时分支及工作树均按各自已批准的动作授权执行；演练与诊断 PR 不计入交付 PR 统计。

**为什么不是「改一下就提 PR」**：入库必须经过 PR（主干保护），但 PR 按逻辑单元开，不按编辑次数开。审查经济学也支持这一点：业界综述给出的量级是 <200 行的变更批准快约 3 倍、缺陷少约 40%，每多 100 行约多 25 分钟审查，超过约 1,000 行缺陷检出率明显下降。参考：Google [Small CLs](https://google.github.io/eng-practices/review/developer/small-cls.html)、Graphite merge queue 指南。

**拆不动怎么办**：先把纯重构或 expand 步骤单独合入（与行为变化分开）；宽范围机械改动（整文件删除、自动重命名）按 Google 规则视为小改动。

### 2B-2 本地验证阶梯（推送前）

目标：能在本地判定的问题留在本地；CI 只做干净复现与无法本地化的重型门（视觉回归、OCI 镜像、Go race、供应链扫描）。

| 改动范围 | 推送前自动（pre-push） | 建议额外手动 | 交给 CI/发布 |
| --- | --- | --- | --- |
| 纯文档（`docs/`、根 Markdown、代理元数据） | `verify-docs`（无依赖） | — | — |
| 一般代码 | `gctl check --fast` + affected 单测（`vitest related`，≤30 个改动源文件） | `gctl check`（全量含零容器单测） | 视觉回归、OCI、Go race |
| DB / schema / 迁移 | 上述 + `node scripts/run-db-tests.mjs --group service`（一次性库） | 相关 RLS disposable 组 | 真库全量 |
| 功能 / 接口联调 | 源码热重载：`gctl up core` + `pnpm api:dev` | Playwright 主链路（如可用） | managed runtime 镜像切换 |

新工作树按 [worktree 手册](../backend/worktree-management.md#2-创建新-worktree) 准备环境。验证使用本工作树的工具链，确有缺失才在授权范围内安装依赖。按影响范围选用以下本地命令。

| 场景 | 命令 |
| --- | --- |
| 依赖未就绪 | `pnpm install --frozen-lockfile --prefer-offline` |
| Prisma schema 变更后 | `pnpm --filter @global/db generate` |
| API 构建与类型检查 | `pnpm --filter @global/api build` |
| API 单测 | `pnpm --filter @global/api test` |
| 文档和治理 | `pnpm docs:verify`、`pnpm governance:verify` 按 [AGENTS.md](../../AGENTS.md) §7、§9 执行 |

Provider、采集或富集改动附真源验证。从任务工作树的 `apps/api` 目录用 `node --import tsx scripts/<对应的验证文件>.mts` 运行适用的 `verify-*.mts`。真实数据、网络请求和付费执行先核对 [AGENTS.md](../../AGENTS.md) §5、§8 的授权，缺授权时明确记录未运行和受影响的验收。CI 单测离线且不需要容器，登记的真库用例单独使用一次性 PostgreSQL。

- `GLOBAL_PREPUSH_FULL=1` 将本地门升为全量（含零容器单测）。`GLOBAL_SKIP_PREPUSH=1` 跳过自动慢检查时，仍须遵守 `/global/AGENTS.md` §2 的本地快门。密钥扫描依旧执行。
- 本地镜像构建不替代 CI 制品门：运行镜像必须来自发布工作流（build-once + 构建证明），本地构建没有 provenance。

## 3. Definition of Done

- 代码 + 测试（单元/集成/RLS）+ 文档（模块 technical + status）+ 证据（运行/验收）+ 回退方案。
- 安全：scope/RLS/预算/幂等/错误分类通过负向测试。
- 数据：迁移可回退（expand-and-contract、迁移前备份）。
- 前端：i18n/四模式/七态/可见性红线通过走查。
- 闭环：功能声明上下游连接与端到端演示；孤立功能不算完成。

## 3A. 自审清单（合并前逐条）

1. 改动聚焦，无无关重排；2. 调用方与类型同步；3. 错误、权限与数据归属完整；4. RLS / 租户用例；5. 预算、幂等与重试语义；6. 迁移可回退且窗口有备份；7. 文档与合同同步；8. changelog 片段；9. 秘密与个人数据无泄漏；10. PR 如实披露未验证项。

## 4. 发布与回退

- dev 自动、pilot/prod 人工；镜像按 digest 钉住；`gctl switch-backend` 内置绑定续期与回滚。
- 数据库迁移 forward-only + 备份；破坏性变更分两步（expand → contract）。
- 失败回退：镜像回滚 + 配置回滚；不回滚数据时明确记录。
