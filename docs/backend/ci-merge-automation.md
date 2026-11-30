# CI / 审查与合并流程

> 生命周期：`GUIDE`
> 生命周期依据：CI、审查与合并的现行流程；2026-11-30 随产品负责人批准的 O-A/O-B ruleset 切换更新

> 日常开发与专项授权见 [AGENTS.md §5](../../AGENTS.md)。旧 Claude `merge-judge` workflow 已退役；合并遵循 `DEC-AIDEV-004`：开发代理独立审查通过、必需检查全绿并满足其余门后可 squash 合并，不包括 ruleset/仓库设置/权限变更、部署发布与付费调用。

PR 和 CI 可与页面验证并行，候选未齐可使用草稿。常规界面在合并前由团队按影响范围验页面、交互、接口联动与异常状态，并在 PR 关联当前候选的证据。纯文档及无界面影响的改动按其自身范围检查。产品取舍由负责人决定，发布环境和真实业务按原门验收。 [2026-11-29 决策登记](../governance/conflict-register.md#11-aidev-gate-1-已批准决策)

## 合并模型

| 层                   | 责任                                           | 硬门                                                                                                     |
| -------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| **L1 机械闸**        | GitHub ruleset + required checks               | 所有仓内声明的 context 真实通过；PR 正文的 `PASS` 不是 check provenance                                  |
| **L2 独立审查**      | 非作者 reviewer 审 diff、契约、安全/合规和证据 | 独立 GitHub review；发现问题先修复并重验，不以 CI 绿替代判断                                             |
| **L3 用户授权**      | merge 依 `DEC-AIDEV-004` 或当次明确授权；release 单独授权      | 必须是独立授权 provenance；PR 正文或机器人建议不能提供                                                   |
| **L4 合并/发布回执** | 合并执行者与 Release Owner                     | 现行 `main` ruleset 仅允许 `SQUASH`，按实际 `SQUASH` 记录 source、result、parents/mapping（2026-11-30 前的历史回执保留原合并方式）；pilot/GA 写 Release Bundle |

四层分别取证，任一层不能推导另一层。PR 正文的「给产品负责人的说明」只是作者用业务语言写的自述，不经机器解析，也不提供任何一层的证明或授权。执行合并前须独立回读实际 CI、review、未解决讨论和用户授权。见 [Source PR 说明与合并资格分离](../governance/docs-verification.md#source-pr-说明与合并资格分离)；Runtime/Release/Pilot/GA 的证明要求不变。

## 仓内 required contexts 与外部 ruleset

唯一机器清单是 [`.github/required-contexts.json`](../../.github/required-contexts.json)。`pnpm governance:verify` 会把每个 context 绑定到声明 workflow 的一个唯一 job，跨整个 `.github/workflows/` 目录拒绝同名碰撞（含省略 `name` 默认使用 job `id` 的情况），确认 event 存在，并拒绝未在机器清单逐字登记的 job-level `if` 与任何 job 级或步骤级 `continue-on-error`；当前 `build · typecheck · test` 使用 `if: ${{ always() }}` 作为秒级最终汇聚，其余按范围运行的独立必需检查保留 `${{ !cancelled() }}`（见下文“CI 成本与有效保护面的迁移约束”）。required job 的 `needs` 只能指向另一个 required job 或在 `allowed_internal_needs` 中显式登记并锁定不变式 `if` 的内部叶子（含 `db-tests-service` 与 `db-tests-isolated`），避免 GitHub 把条件跳过、容错失败或未受保护的前置依赖显示成绿色。验证器同时拒绝放宽 CODEOWNERS/review/history 保护的仓内政策，并扫描 `.github/workflows/` 的全部外部 `uses:`：每个 action 必须绑定政策中的 40 位 commit SHA 并保留版本注释；新增 workflow 也不能逃过检查。CODEOWNERS 必须以完整治理 ownership block 结尾，防止后续规则覆盖政策、schema、verifier、RuntimeEvidence、Release Bundle、Gitleaks suppression 配置或 Provider SourceClass manifest。新增/改名 context、action 或治理路径必须同时更新 workflow、清单和 mutation tests。

仓库文件**不能配置或证明** GitHub ruleset 已生效。有管理员权限的人仍须在 GitHub 外部状态中：

1. 把清单中的全部 8 个 context 配为 required，全部绑定来源 `GitHub Actions`（`integration_id: 15368`），并开启 `strict_required_status_checks_policy: true`（合并前必须同步最新 `main`）；
2. 按仓内声明的 `review_model` 配置审查：当前为 `SELF_REVIEW_WITH_REQUIRED_CHECKS`（0 approving review、不强制 CODEOWNERS review，DEC-AIDEV-004 单人自审 + 必需检查），要求 dismiss stale review 与 conversation resolution，并将 `allowed_merge_methods` 限定为 `["squash"]`；若未来改为双人审查，必须同时更新仓内声明与 ruleset；
3. 禁止 force push 与 branch deletion，且保持 `bypass_actors: []`（无管理员常设绕过，`current_user_can_bypass: "never"`）；
4. 回读 ruleset/branch protection 与真实 PR checks，保存 URL/ID/时间作为外部配置证据。

若外部配置未完成或无法回读，状态必须写 `EXTERNAL_RULESET_NOT_VERIFIED`，不能因为仓内 JSON 存在就称保护已启用。

### 2026-11-30 ruleset 变更（产品负责人授权 O-A/O-B）

经产品负责人 2026-11-30 04:00 CST 批准 O-A 与 O-B 按推荐执行（专项决策与方案记录在工作区 `/global/deliverables/ci-cd-engineering-reconstruction/cicd-20261130/decisions-for-owner.md`），并在隔离演练通过且 #1184 合入后，主控于 2026-11-30 切换 `mlhjyx/global-backend` 的 `protect-main`（ruleset ID `18617745`，`enforcement: active`，作用于 `~DEFAULT_BRANCH`）并回读确认：

| 项目 | 切换前（`backend-protect-main-before-20261130T104314.json`） | 切换后读回（`backend-protect-main-after.json`） |
| --- | --- | --- |
| `strict_required_status_checks_policy` | `false` | `true`（合并前必须同步最新 `main`） |
| `allowed_merge_methods` | `["squash", "merge", "rebase"]` | `["squash"]`（仅允许 squash） |
| `bypass_actors` / `current_user_can_bypass` | `RepositoryRole` `actor_id: 5` `bypass_mode: "always"` / `"always"` | `[]` / `"never"`（移除管理员常设绕过） |
| `required_status_checks`（8 项） | 未绑定 `integration_id` | 全部 8 项绑定 `integration_id: 15368`（GitHub Actions） |

其余规则保持不变：禁止 deletion 与 non-fast-forward、`required_approving_review_count: 0`、`require_code_owner_review: false`、`dismiss_stale_reviews_on_push: true`、`required_review_thread_resolution: true`、`require_extra_approval_for_unattributed_changes: true`。

- **读回证据位置与时间**：切换后规则 `updated_at` 为 `2026-11-30T10:54:50.795+08:00`；切换前导出、目标载荷、PUT 回执、切换后读回与回退载荷统一存放在工作区 `/global/deliverables/ci-cd-engineering-reconstruction/cicd-20261130/evidence/ruleset-switch/`（`backend-protect-main-before-20261130T104314.json`、`backend-protect-main-target.json`、`backend-protect-main-put-response.json`、`backend-protect-main-after.json`、`backend-protect-main-rollback.json`）。
- **真实 PR 证据**：同批于 `2026-11-30T10:55:36.947+08:00` 切换 `gain-saas` 的 `protect-main`（ruleset ID `27093506`：开启 strict、仅 squash、清空 bypass、将 `build · test · contract`、`secret scan`、`e2e` 全部绑定 `integration_id: 15368`）后，真实在途 PR（`gain-saas` Dependabot PR #281）的合并状态立即变为 `BEHIND`（须先同步最新 `main`）。`global-backend` 侧真实在途 PR 合并状态随首个待合候选更新分支后复核。
- **未纳入本次切换的旧演练规则**：`gain-saas` 另有 2026-11-11 的旧演练 ruleset `27039581`（`ci-f03-rehearsal-20261111`）仍处于 `active`，不属本次 O-A/O-B 切换范围，此处如实记明，不做变更。

### 紧急处理流程

2026-11-30 移除管理员常设绕过（`bypass_actors: []`）后，若遇紧急故障（例如 GitHub Actions 平台异常导致必需检查无法产出结论，或必须立即止血/回退主线），按以下流程由产品负责人本人执行；**研发 Agent 不得自行修改 ruleset、仓库设置或分支保护权限**：

1. **暂停常规变更**：先冻结受影响仓的常规合并与发布。
2. **登记紧急记录**：记录故障现象、精确对象 SHA、唯一必要动作、授权者、操作者和恢复截止时间。
3. **备份当前配置**：由产品负责人本人先导出并保存当前 ruleset 完整配置（两仓 2026-11-30 切换基线同样保留有回退与目标 JSON）。
4. **最小临时修改并执行**：由产品负责人本人在 GitHub 网页临时修改该仓 `protect-main` ruleset，只做完成该动作所需的最小变更，并且只执行已登记的这一项必要动作，不顺带合入其他改动。
5. **立即恢复并读回**：临时修改生效后，无论紧急动作成功、失败还是中止，都立即用备份恢复原 ruleset 配置；到达登记的恢复截止时间仍未完成的，立即停止该动作并同样进入恢复。恢复后读回确认（`strict_required_status_checks_policy: true`、全部必需检查绑定 `integration_id: 15368`、仅 `squash`、`bypass_actors: []`、`current_user_can_bypass: "never"`）。
6. **事后核对再解冻**：核对 GitHub rule-suite 记录、主线最新状态以及至少一个应被规则拒绝的反例，确认保护仍有效后再解除合并与发布冻结。
7. **无法恢复时保持冻结**：若 ruleset 无法恢复或核对不通过，必须维持常规合并与发布冻结并立即通知产品负责人处置，不得在保护缺失状态下恢复合并。

### 2026-09-21 只读 ruleset 回读

> 历史记录：以下为 2026-09-21 当时回读事实；现行配置已于 2026-11-30 切换（strict 开启、仅 squash、无管理员常设绕过、必需检查绑定 GitHub Actions `15368`），见上文「[2026-11-30 ruleset 变更（产品负责人授权 O-A/O-B）](#2026-11-30-ruleset-变更产品负责人授权-o-ao-b)」。

`protect-main` 仍为 `active`，只作用于默认分支；禁止删除与 non-fast-forward，strict 同步、
review thread 必须解决、push 后撤销旧 review。与下文 2026-08-09 相比：

- required checks 已扩为 `renderer visual scope`、`build · typecheck · test`、
  `contracts · drift · lint · breaking`、`gitleaks 密钥扫描`、`governance · traceability · release`
  与 `nontechnical decision card freshness`。后者随决策卡移除，须在该变更合入后立即从 ruleset 删去，
  否则之后的 PR 会一直等待一个不再产生的检查；
- approving review 数仍为 0、未要求 CODEOWNERS review，RepositoryRole 5 仍有 `always` bypass。
  仓库只有产品负责人一个 GitHub 账号，PR 均以该账号创建，GitHub 不允许自批；产品负责人据此以
  `DEC-AIDEV-004` 把审查职责交给开发代理。2026-11-12 审计后，仓内声明正式改为
  `SELF_REVIEW_WITH_REQUIRED_CHECKS`（0 review / 不强制 CODEOWNERS），与线上 `protect-main` 一致；
  双人审查保留为未来选项，恢复时必须同时更新仓内声明与 ruleset。

### 2026-09-21 ruleset 变更（产品负责人授权）

> 历史记录：该次变更将 strict 临时关闭；2026-11-30 已按 O-A/O-B 重新开启 strict、限定仅 squash 并移除常设 bypass，现行状态见上文「[2026-11-30 ruleset 变更（产品负责人授权 O-A/O-B）](#2026-11-30-ruleset-变更产品负责人授权-o-ao-b)」。

#549 合入后，经产品负责人明确授权对 `protect-main` 做了两处修改，并回读确认：

- 移除 `nontechnical decision card freshness`，required checks 现为 5 项：`renderer visual scope`、
  `build · typecheck · test`、`contracts · drift · lint · breaking`、`gitleaks 密钥扫描`、
  `governance · traceability · release`；
- 关闭 strict（`strict_required_status_checks_policy: false`）：PR 绿了即可合，不再要求先并入最新 main。
  理由：单人加开发代理顺序合并、并行 PR 少，strict 带来的是每次合并后其余 PR 串行重跑（一批 4 个 PR 约多等 45 分钟），
  而它防范的"各自绿、合起来坏"在此规模下风险低。替代保护：main 每个 push 的 CI 不被取消、完整跑完；
  开发代理合并前把 PR 与最新 main 的组合在本地复核（`governance:verify`、`docs:verify`）；
  当时 Copy 回执与 changelog 的冲突见历史记录；现行文档检查入口见[校验治理](../governance/docs-verification.md)。
  （changelog 部分已于 2026-10-14 改为每个 PR 一个片段，见下文 [Changelog 片段的汇编](#changelog-片段的汇编)。）

删除、non-fast-forward、review thread 解决与 push 后撤销旧 review 等其余规则不变。


### 2026-11-12 ruleset 变更：CI 拆分后的必需检查（P2-2，产品负责人授权）

审计 P2-2：`build · typecheck · test` 单 job 串行执行 install → 构建 → 单测 → PostgreSQL 语义套件 → OCI 镜像 → 渲染视觉/Go race，任一失败整 job 重跑，p50 10.1 / p90 26.9 分钟。按产品负责人授权，把三个最重且按路径触发的门拆成独立 job，各自成为独立的必需检查。四个 job 都在每个 PR 上运行，只有步骤级 `if` 按 scope 输出跳过，因此必需检查不会停留在 skipped：

- `OCI runtime image · smokes`（`build-test-oci`）：运行镜像构建与三项镜像冒烟；
- `renderer visual · qualified`（`build-test-renderer`）：55 型三断点视觉回归、fixture 矩阵与多语冒烟；
- `temporal reader · Go race`（`build-test-temporal-go`）：原生 Temporal reader 的 Go race 构建。

`build · typecheck · test`（`build-test`）保留文档门、契约/构建/单测、PostgreSQL 语义套件、attestation 与 tree-clean。四个 job 均以 `{{ !cancelled() }}` 启动，并在任何 checkout 或仓库代码执行前验证 `needs.renderer-visual-scope.result` 为 `success`。`required-contexts.json` 的 `required_contexts` 与 `context_implementations` 同步登记三个新 context；live ruleset 加入三个新必需检查并回读确认。

### 2026-08-09 只读 ruleset 回读

> 历史记录：以下为 2026-08-09 首次只读回读事实；现行配置已于 2026-11-30 切换，见上文「[2026-11-30 ruleset 变更（产品负责人授权 O-A/O-B）](#2026-11-30-ruleset-变更产品负责人授权-o-ao-b)」。

GitHub API 对 `main` 的实时只读回读确认仓库级 `protect-main` ruleset 为
`active`，并已禁止删除和 non-fast-forward，要求分支与 main 保持严格同步、
解决 review threads 且 push 后撤销旧 review。其余状态仍不满足目标治理：

- approving review 数为 0，未要求 CODEOWNERS review；
- required checks 只有 `build · typecheck · test`、`gitleaks 密钥扫描` 和
  `nontechnical decision card freshness`；contracts、governance 与 security
  聚合门尚未受 ruleset 强制；
- 当前 `Security` workflow 只执行 Gitleaks。它不执行依赖漏洞、source-only
  SAST、container image 或 Compose/IaC 扫描，不能被表述为完整 security gate；
- Gitleaks 的 PR job 扫描 action 计算的 first-parent PR commit range；完整
  checkout 只保证 range 可达，不代表每次 PR 都重扫仓库全历史。历史暴露面须
  另走显式审计、分诊与轮换流程；
- PR 扫描使用 base SHA 中的 `.gitleaks.toml` 与 `.gitleaksignore`，同一个 PR
  不能先放宽规则或新增 fingerprint 再隐藏本次提交；这两份 suppression 配置也
  位于终结 CODEOWNERS 块。配置变更合入后，main push 才会使用新版本；因此仍
  必须先完成外部 CODEOWNER/ruleset 配置和用户对 exact head 的授权；
- RepositoryRole 5 仍有 `always` bypass；
- classic branch-protection API 返回未配置；当前保护来自 repository ruleset。

本次只做回读，没有修改 GitHub 外部状态。安全迁移顺序是：先让产生稳定
context 的工作流进入 main，在目标 main 的 canary PR 上观察 exact context；再
单独把 contracts、governance 和 `security · required gate` 加入 ruleset，并同时更新
`required-contexts.json` 的 `review_model`，把批准数升为 1、启用 CODEOWNERS、移除常态
bypass；最后重新回读完整 ruleset
和真实 PR checks。`pull_request_target` 的 decision-card context 名称保持
`freshness`，只强化内部 integrity 语义，避免 base workflow 尚未合并时出现
required-context bootstrap 死锁（该 context 已于 2026-09-21 随决策卡一并移除）。

### 依赖与安全聚合门的启用顺序

2026-08-09 对 `pnpm-lock.yaml`（SHA-256
`d98a61553ffa6ea3bca177f47c7c2a82362f774697ffd4c89fa299465072e868`）执行
只读生产依赖审计：仓库默认 `npmmirror` 不实现 npm audit endpoint；显式使用
npm 官方 endpoint 后返回 36 项漏洞，其中 18 high、0 critical。这个结果只绑定
上述 lock digest 和核验时间；依赖或 advisory 数据变化后必须重跑，不得手抄为
长期基线。

因此不能直接新增一个会被 registry 错误静默跳过的绿色 job，也不能在尚未处理
既有 high findings 时把全量 audit 设成 required 后长期手工绕过。安全迁移采用：

1. 先把 audit registry、超时、JSON 解析、零 advisory 数据/endpoint 不可用的
   fail-closed 语义写成受测脚本；原始报告只存受控 artifact，PR 只显示计数和摘要；
2. 对 high findings 按 runtime reachable、build-only、transitive 和需要 major
   upgrade 分流，在独立依赖 PR 中修复并跑 API、renderer、SSRF/上传边界回归；
3. 再加入稳定的 `security · required gate`，至少聚合 dependency audit、
   source-only SAST、container image 与 Compose/IaC scan；Gitleaks 保持独立门；
4. 先在 main push 和 canary PR 观察 context 名、权限、缓存、误报与运行时间，
   再写入 required-context 清单并修改外部 ruleset；任何不可用 scanner 都必须
   返回失败或明确 HOLD，不能成功跳过。

Action SHA 升级只能通过官方 Git 仓库的 tag 做只读解析；不以 marketplace 显示文字、moving major tag 或非官方 mirror 作为 revision 真值。仓内当前精确 pin 以 required-context 清单为唯一机器真值。

CI workflow 默认把 `GITHUB_TOKEN` 收敛为 `contents: read`，checkout 不持久化凭据。`Security` workflow 仅授予 `contents: read` 与 `pull-requests: read`（供 `gitleaks-action` 读取 PR 提交范围），显式设 `GITLEAKS_ENABLE_COMMENTS: "false"` 与 `GITLEAKS_ENABLE_SUMMARY: "true"`，不授予 `pull-requests: write`，并在同作业内用隔离临时仓库实证关闭评论且候选篡改规则时合成泄露仍非零退出。OCI 与 Manufacturer MinIO 两条测试 job 仅持有 `packages: read`、只在非 fork 场景读取轮换后的受信 GHCR 缓存标签（`:runtime-image-main` 与 `:manufacturer-minio-main`，停用历史 PR 可写的旧标签）；GHCR 构建缓存写入（`--cache-to`）隔离在`push` 到 `refs/heads/main` 触发的 `main-buildcache` job 中，防止 PR 篡改受信构建缓存。`CI`、`Governance`、`Security`、`CodeQL Canary` 与 `Supply Chain Canary` 的并发组在 `push` 事件下均包含 `github.sha` 且 `cancel-in-progress` 仅对 `pull_request` 为真：同一 PR 的新推送会立即取消仍在运行 `!cancelled()` 重型叶子的旧 run，而连续合入 `main` 的中间提交互不取消、不丢回执。

### CI 成本与有效保护面的迁移约束

Renderer 的 Vitest 被拆成始终执行的 `test:contracts` 与真实 Astro fixture build
`test:fixtures`。fixture build、三断点 byte-pinned visual gate 和多语言 smoke build
共享 `renderer visual scope`：renderer、整个 Site Builder contracts 目录、根依赖/
TypeScript 配置
或 CI workflow 变化时全部执行；schedule、manual、缺失/不可达 diff base 时也
fail-safe 全部执行；变更路径使用 NUL 分隔并禁用 rename folding（移动受控文件时
旧路径仍进入判定），diff 自身失败时同样全跑，不能降级成 `false`。无关 PR 只
跳过这三项重任务，不能跳过 renderer contract tests。

`CI` 工作流的 `pull_request` 触发覆盖 `opened`、`synchronize`、`reopened`、`labeled` 与 `unlabeled`。不监听 `edited`、`ready_for_review`、`converted_to_draft`：GitHub 无法只在 `base` 变更时触发 `edited`，监听它会让每次改 PR 标题或正文都整套重跑并取消在跑的 CI；改用作业级条件跳过也不可取：按 GitHub 文档，被条件跳过的作业记为 Success，同名检查在界面只显示最近一次，存在以跳过结果顶替同一提交上真实结论的风险（合并裁决的具体取值未实测）；草稿状态不影响任何判定。**改 PR 的 base 后，CI 不会自动按新 base 重算**：须确认出现绑定新 base 与当前 head 的 CI 运行后才能以其结论合并。`gh pr update-branch` 在分支已包含新 base 时只提示已是最新、不会触发新运行，这时须推一个新提交并核对新运行。未按新 base 重算的检查结果不得作为合并依据。正式交付的 PR 一律直接基于 `main`，正常不会改 base；演练与诊断 PR 按[开发流程](../shared/development-process.md)另行处理，不合入 `main`。同一个 scope job 统一输出五个严格布尔（`run_code`、`run_db_tests`、`run_oci`、`run_visual`、`run_temporal_go`），在自身末尾及每个下游重门、内部叶子与最终汇聚的第一步校验五个值均严格为 `"true"` 或 `"false"`，缺值或非法值立即失败；fallback 规则完全相同（schedule、manual、无可用 diff base、diff 失败、分类规则自身 `.github/workflows/ci.yml` / `.github/required-contexts.json` 变化或命中任何未登记路径时一律全量置 `true`）：

- `run_temporal_go`：原生 Temporal reader 服务的 Go 校验（`go mod verify`、race 测试、
  vet、build，约 14 分钟）。该步骤只 bind-mount `infra/temporal-platform/server`，在
  该目录、分类规则或未登记路径变化时执行。
- `run_oci`：OCI 运行镜像构建与 inspect、Worker fail-closed 冒烟、renderer 只读冒烟。
  只有全部改动都落在 `docs/`、已登记非 CI `.github/` 文件、代理元数据目录或根目录四份说明文档时才跳过（`.gitleaks.toml` 与 `.gitleaksignore` 位于 `Dockerfile` 构建上下文内，触发 `run_oci=true` 与 `run_code=true`）；任何代码、基础设施或未登记路径都会重建镜像，新增目录不会被静默漏掉。API build、单测、attestation 生成与 renderer contract tests 不受影响，始终执行。
- `run_db_tests`：覆盖 `.github/workflows/ci.yml`、`.github/required-contexts.json`、`infra/postgres/*`、`packages/db/*`、`apps/api/*`、`packages/contracts/*`、`scripts/*`、其余已登记运行时配置与根包管理文件及未登记路径。`db-tests-service` 与 `db-tests-isolated`（1/2、2/2）均接入 `build · typecheck · test` 的 `needs`，仅在 `run_db_tests == 'false'` 时允许 `skipped`，其余任何非 `success` 状态一律使汇聚失败。

该拓扑由 `scripts/governance-ci-topology.spec.mjs` 进行确定性结构合同校验与提取脚本行为测试（含临时 git 仓库真实执行 scope 脚本、换 `base` 双 diff 取并集验证及汇聚 DB 裁决矩阵），并按 `scripts/fixtures/ci-required-leaf-steps.json` 逐条锁定各必需叶子的作业与步骤条件（必须无条件执行的步骤记为 `null`），改动任一条件都须同步改该清单并经审查；同时各必需叶子内的 `vitest` 与 `node --test` / `tsx --test` 套件均接入零用例失败守卫（`scripts/governance-vitest-nonempty-reporter.mjs` 与 `scripts/governance-ci-nonempty-tests.mjs`），实际执行 0 个测试、任一目标文件未注册测试或整包跳过即在叶子内直接失败；经 `governance-ci-nonempty-tests.mjs run --` 包装的包脚本由包装器通过 `NODE_OPTIONS` 把同一逐文件检查注入其启动的每个 `node:test` 进程。

`run_code` 是文档快通道分类器：只有当全部改动都落在 `docs/`、根 Markdown 说明文档与
代理元数据目录时才为 `false`；`.github/`、`.gitleaks.toml`、`.gitleaksignore`、`scripts/`、任何代码或未登记路径一律为 `true`，
diff 失败、定时与手动触发时 fail-closed 为 `true`。`build · typecheck · test` 的代码步骤
与 `contracts` job 都以 `run_code != 'false'` 短路——默认运行，只有分类器显式判定纯文档
才跳过。`contracts` 以 `needs` + 固定的 `${{ !cancelled() }}` 启动，并在任何 checkout 或仓库代码执行前验证 scope 成功与五个布尔输出；纯文档时执行「契约面未变化」证明步，同时在每次 `pull_request` / `push` 从不可变的事件 `base.sha`（`push` 为 `before`）读取基线 `packages/contracts/openapi/openapi.json`，基线提交不可达或基线契约文件缺失/损坏即失败，不再从移动分支拉取或静默跳过 `oasdiff breaking`。`oasdiff` 拆为未豁免（`fail-on: ERR`）与已贴 `breaking-change-approved` 豁免（不设 `fail-on`，保持 `exit 0` 豁免 `ERR` 同时对解析/加载错误维持 `exit >= 2` 失败）两个互斥步骤（`push: main` 通过 `commits/{sha}/pulls` 严格限定 `base.ref == "main"` 定位唯一合入 PR 并校验贴标时间不晚于 `merged_at`，查无合入 PR、API 失败或事后补标一律 fail-closed），无论是否豁免均照常运行完整契约比较，把批准者、源 PR、base/head SHA 与完整比较报告一并写入 job summary。

每个 PR（含纯文档）仍执行 [SaaS 实际调用兼容性](../../packages/contracts/README.md#saas-实际调用兼容性)，
用事件 base SHA、合并 ref 和固定 SaaS 清单生成 job summary 与 `producer-contract-diff` 制品。
在 CI 的 `contracts · drift · lint · breaking` job 中下载制品，可核对字段前后值、消费位置及兼容性结论。
`docs:verify` 与 tree-cleanliness 按 CI 工作流运行。Copy fixed-source 门禁已于 2026-11-26 [退役](../implementation-records/copy-fixed-source-impact-governance.md)。

`build · typecheck · test` 与它依赖的 `renderer visual scope`、`OCI runtime image · smokes`、`renderer visual · qualified`、`temporal reader · Go race`、`contracts · drift · lint · breaking` 均已被 live ruleset 强制。所有耗时叶子保留 `${{ !cancelled() }}`，而最终汇聚 `build · typecheck · test` 不做 checkout/install，使用 `if: ${{ always() }}` 在秒级完成三项裁决：
1. 显式拒绝 `cancelled()`，并验证 `renderer-visual-scope` 为 `success` 且五个布尔输出合法；
2. 逐一核对全部并行内部叶子（含 `db-tests-service`、`db-tests-isolated`）与并行重门的 `needs` 结论，成功或经 `run_db_tests == 'false'` 批准的 `skipped` 才放行，其余（含 `cancelled`、缺失）一律失败，不再按 Jobs API 校验叶子内部步骤回执（关键步骤条件与零用例失败由静态拓扑合同及叶子自身守卫保证）；
3. 运行 `scripts/governance-ci-history.mjs`（只读 `actions: read` + `pull-requests: read`），回读同一 `ci.yml`、同一 `head_sha` 的全部历史 run 与全部 attempt：同一 run 内按各逻辑作业取最新 attempt 结论以支持部分重跑继承同 run 先前成功分片（不跨 run 借绿），核实全部必需叶子及适用 DB 分片的作业级结论完整且无同名重复或未登记分片，兼容平台对条件排除本事件的作业（如 PR 上的 `main buildcache = skipped`）及整组条件跳过的矩阵（含未展开名 `db tests · isolated ${{ matrix.shard }}/2 = skipped`）生成的记录；零作业空 attempt 仅在 API 证明该 attempt 结论为 `cancelled` 时忽略（取不到证明按 fail-closed 拒绝），`conclusion = cancelled` 且无已执行失败步骤的作业（含未展开矩阵占位项）不计为失败证据；但作业中已开始执行的非准备步骤被中断时，按该作业检查运行注释判定：含平台超时注释（`has exceeded the maximum execution time`）即视为必需步骤失败（GitHub 对超时作业在 Jobs 与 Check Runs 中都只报 `cancelled`），手动或并发取消不计；注释取不到按 fail-closed 拒绝（读取依赖公开仓可匿名读检查运行注释；仓库改为私有时须给汇聚作业补 `checks: read`），并按覆盖全部实际运行步骤（禁止无名 `run` 步骤，含 Docker Action 构建与 Post 步骤）的 `SETUP_STEPS` / `REQUIRED_STEPS` 检查前序失败——凡前序在必需步骤失败，除非当前 PR head 仍带晚于失败时间贴上的 `ci-test-rerun-approved` 标签（或前序失败仅涉及事件基线 oasdiff、SaaS 消费面 oasdiff 和消费面报告裁决，且当前 head 仍带晚于失败时间贴上的 `breaking-change-approved`），否则一律失败。

`Governance` 工作流在 `pnpm install` 之前从事件 `base.sha` 提取无外部依赖的 `scripts/governance-ci-downgrade.mjs` 到 `$RUNNER_TEMP` 执行，对比 `base..head` 是否删除测试文件或守卫脚本、新增 `.skip` / `.only` / `skipIf` / `fixme`、删减 `required-contexts.json` 必需项或放宽条件、放宽或删除顶层 `on:`（含删除或收窄 `on.pull_request.types`） / `concurrency:` / `permissions:` / `timeout-minutes:` / `matrix.exclude`、在 workflow 新增 `continue-on-error`、在受信扫描策略与 `Gitleaks` 间插入或篡改步骤、修改或弱化必需汇聚 job 及其 fail-closed 步骤（含经 `env` 接入的判定变量与 `shell` 解释器）或修改守卫启动段（含 `shell` 解释器）；命中阻断项即非零退出。检测器用逐行解析读取 workflow，解析前先校验文件只用到它能完整读取的 YAML 子集：两空格逐级嵌套的块映射与序列、单行的普通或引号标量（键可带引号）、单行流式序列与空映射 `{}`、带可选注释的块标量（仅 `run`、`if` 与 `with` 下的值）及注释；多行标量、其他缩进、紧凑序列、流式映射、锚点/别名/标签、合并键或显式键、键与冒号间空格、tab 缩进或多文档一律报错并非零退出，需要这些写法时先改回子集内的等价写法。逐行解析的结果还会交给系统 PyYAML（`/usr/bin/python3 -I`，托管 runner 自带，SaaS 门禁同样依赖）逐字段核对，任一比较字段与 PyYAML 读法不一致、或 PyYAML 拒绝该文件（含重复键）都直接报错；本地运行检测器与相关测试同样需要系统 PyYAML。注意纯 Python PyYAML 不接受冒号后、注释前或普通值行尾的 tab（GitHub 接受），遇到 `found character '\t' that cannot start any token` 时把这些 tab 换成空格即可。块标量按 YAML 语义还原（缩进取首个内容行，`|` 保留换行、`>` 折叠，末尾换行按 `-` / 默认 / `+` 处理，显式缩进指示符报错）。必需叶子与汇聚中 fail-closed 步骤的命令须与 base 逐行一致（只忽略缩进和纯注释行），也不得新增 `env`，在其中插入 `exit 0` 之类的命令即判为修改。检测器针对常见的门禁降级写法，不承诺防御有意规避：例如在作业或 workflow 级注入改变 shell 启动行为的环境变量（如 `BASH_ENV`），或由前序步骤写入 `GITHUB_ENV`。这类改动依赖非作者独立审查与日常 Agent 无管理权凭据（O-D）兜底。守卫/门禁脚本自身的修改与测试文件内断言数量净减少仅醒目报告并要求独立审查在 PR 中明确确认，不直接阻断（首次引入仅在 `base.sha` 及其历史从未有过该脚本时以报告模式运行，合入 `main` 后自动强制阻断且删除守卫不会重新触发自举；签名放行见下文 O-C）。

CI 分类器的输出绑定、分类前的步骤顺序及执行属性，以及 [必需叶子清单](../../scripts/fixtures/ci-required-leaf-steps.json)登记的门禁步骤均与 base 比对。执行属性覆盖命令、Action 与参数、shell、条件、工作目录、环境变量和 job/workflow 的运行默认值。普通 shell 注释可独立修改。遇到 here-document 等无法确认属于注释的内容时仍按原文检查。安装、缓存及代码生成等准备命令可独立调整。清单从 base 读取，登记的包脚本比对完整命令。Vitest/Vite 配置在可识别的语法下忽略普通注释和排版，保留字面量及有语法意义的换行。无法安全比对的改动及 Playwright 配置内容改动同样触发 O-C。检测过程只读取候选配置。

拓扑验证遍历 `.github/workflows/` 下两种 YAML 后缀，展开静态矩阵，并沿同仓可复用工作流组合调用方和被调用方的 job 名。带动态表达式的名称先按可识别的文字部分与必需检查名比对，存在重名可能就报错，撞名比对忽略大小写。外部可复用工作流的子 job 名视为未知。现行必需检查由已登记工作流的直接 job 提供。

### 负责人签发 CI 降级回执（O-C）

命中阻断项时，负责人核对本次 PR、改动理由、全部命中项和非作者独立审查记录。在签名机的可信 Backend 主线 checkout 中运行签名工具。目标仓库可选 `mlhjyx/global-backend` 或 `mlhjyx/gain-saas`。先在目标仓可信本地 checkout 获取 `main` 和该 PR 的测试合并提交（下例的 `PR` 是编号），供检测器读取 Git 对象。

```bash
git -C "$TARGET_CHECKOUT" fetch --no-tags origin main "refs/pull/$PR/merge"
node scripts/sign-ci-relaxation.mjs \
  --repository "$REPOSITORY" --pr "$PR" --checkout "$TARGET_CHECKOUT" \
  --reason "$REASON" --review-ref "$REVIEW_URL" --expires-at "$EXPIRES_UTC" \
  --key "$OWNER_SSH_KEY"
```

工具用只读 GitHub API 核对 PR 当前 base、真实 head 及测试合并提交的双亲，执行 base 中的检测器，输出回执内容及签名后的两文件路径。也可用 `--findings-file <JSON 文件>` 提供已核对的阻断项数组。有效期填写 UTC 时间，如 `YYYY-MM-DDTHH:mm:ssZ`，自签发起最多七天。签名用途为 `gainos-ci-gate-relaxation`，签名覆盖 JSON 文件原始字节。默认 key ID 为 `owner-release-2026-11`。

在目标仓单独的 `ci-relaxation-receipts` 分支 checkout 中执行工具打印的提交命令。首次使用需由负责人准备专用分支。推送回执后重跑同一提交的检查。JSON 路径为 `receipts/<base_sha>/<findings_sha256>.json`，签名后缀为 `.json.sig`。摘要取完整阻断项数组按检测器顺序经 ECMAScript `JSON.stringify` 序列化后的 UTF-8 字节，算法 SHA-256，输出小写十六进制。摘要输入保留重复项、顺序和 Unicode 字符，不追加换行。

每次检查从专用分支重新读取回执，使用事件 base 的登记公钥验签，核对仓库、PR、base、真实 head、测试合并结果 tree、命中项及期限。Backend 的 main 推送核对单父 squash 的父提交、结果 tree 和标题末尾的 PR 编号。相同快照在有效期内可重跑并复用该回执完成 squash 检查。更换 PR、base、head 或结果内容需要重新签发。日志和 step summary 记录放行路径、PR、期限及 nonce。撤回时从专用分支移除该回执并重新运行检查。分支不可读、回执缺失、验签失败或超期均阻断；独立审查、其他必需检查及合并授权仍按各自流程办理。


`docs:verify` 与 `memory:test` 当初留在 `build · typecheck · test`
内，是因为 `governance · traceability · release` 那时尚未被 live ruleset 强制。
2026-09-21 回读确认它已被强制，消除这部分重复的前置条件已满足；但 `docs:verify`
曾受 Copy fixed-source 绑定。现行步骤由 package 脚本与分支检查清单共同核对。

## Release Bundle 的晋级 provenance（PRD4-D12）

Release Bundle 中的 `CHECK_RUN`、`GITHUB_REVIEW`、`SIGNED_AUTHORIZATION`、merge SHA/parent 和 `evidence_ref` 是待验证声明，不是自证。2026-11-11 的 PRD4-D12 决定：`PILOT`/`GA` 的晋级 provenance 由**产品负责人 SSH 签名回执**承载——`external_provenance.status=OWNER_SIGNED`、verifier=`PRODUCT_OWNER_SSH_SIGNATURE`，`verification_ref` 指向 `docs/releases/authorizations/<release_id>.authorization.json`（同目录 `<release_id>.authorization.json.sig` 为分离签名）。验证器（`scripts/release-authorization.mjs`）离线重算并拒绝：bundle 摘要（`external_provenance` 字段除外）与回执不符、commit/证据集/环境/仓库不符、签名时从 GitHub 回读的任一必需 check 非 success、独立审查记录哈希不符、回执过期或有效期超过 30 天、钥匙未 pin 或已吊销、签名无效。`EXTERNAL_UNVERIFIED` 仍阻断 `PILOT`/`GA`；仅把字段改为 `VERIFIED` 或填入 URL 会追加 `RELEASE_EXTERNAL_PROVENANCE_UNSUPPORTED`。未来的独立外部 readback verifier 另立状态接入，不开放由 bundle 调用者注入"已信任"的旁路。

### 发布授权签名（Owner 操作）

1. 把独立审查记录写到 `docs/releases/authorizations/<release_id>.review.md`（PR 线程摘要、审查范围与结论）。
2. 首次使用时定一把专用的 OpenSSH 发布钥匙（如 `ssh-keygen -t ed25519 -f ~/.ssh/gain-release-authorization`），把公钥登记到 [`release-authority-keys.json`](../governance/release-authority-keys.json)（`key_id`、`principal`、`public_key`、`added_at`、`revoked_at`），随 PR 合入；私钥不出本机。
3. 在 release commit 的 check-run 全部 success 后运行：
   `node scripts/sign-release-authorization.mjs --bundle docs/releases/<release_id>.release.json --key ~/.ssh/gain-release-authorization --review-artifact docs/releases/authorizations/<release_id>.review.md --valid-until <ISO> --authorized-by <owner>`
   工具会通过 `gh` 回读必需 check-run 结论、计算 bundle/证据集/审查回执哈希并打印摘要；确认后写出回执并签名，随后自检。
4. 在 bundle 里写 `external_provenance = {status: OWNER_SIGNED, verifier: PRODUCT_OWNER_SSH_SIGNATURE, verification_ref: "docs/releases/authorizations/<release_id>.authorization.json"}`，`node scripts/governance-verify.mjs render-release --input <bundle>` 重新生成伴随 markdown，然后与回执、`.sig`、审查记录一起提交 PR。
5. CI（`pnpm governance:verify`）离线验签；任一绑定不符、回执过期或钥匙吊销都会失败。换钥匙时新增 `key_id` 并把旧钥匙标 `revoked_at`，不要删除历史条目。

## 开发代理收口步骤

1. 按 [worktree 管理 runbook](worktree-management.md) 核对主线和任务 owner，在 `/global/.agy-worktrees/backend/<topic>` 创建隔离工作树。
2. 按 [CONTRIBUTING.md](../../CONTRIBUTING.md) 跑 lint/build/test；provider/采集/富集另附真源验证。
3. 开 PR 后等待 required-context 清单中的 CI、Security 与 Governance 门，触发独立 review，逐条处置 inline comment 并 resolve。
4. 向用户报告改动、风险、验证和未完成项；按用户对当次 PR 的明确授权合并，或在 `DEC-AIDEV-004` 常设授权下于独立审查通过、分支已同步最新 `main`（ruleset `18617745` 已开启 strict 同步）、必需检查在当前 head 全绿且审查线程清零后以 squash 合并。
5. xin 根仓的同步按[工作树手册 §2.2](worktree-management.md#22-根-main-受控跟随)与 `/global/AGENTS.md` §3 执行。远端合入且本地同步获授权后，先确认快进与路径覆盖风险，再用 `git pull --ff-only origin main`。仓内同步脚本的 `status` 用于只读检查，`apply` 适用于其另行授权的运行场合。另一会话的通知仅交接精确合入 SHA，本地会话仍须分别核对合入授权与同步前提。遇到分歧、HOLD 或未交付内容时保留现场并单独核查，禁止 stash、reset 或 clean。**worktree 与本地分支按「PR 合入即删」处理**（`CONTRIBUTING.md` 与工作区 `/global/CLAUDE.md`）：满足 worktree runbook §4 清理门 1–5 后即 `git worktree remove` 并删除本地分支，不需要逐次用户授权；只允许删除本任务自己的 worktree，其他会话的 worktree 由其 owner 处置。需要保留现场用于跨会话审计时，按 [worktree 管理 runbook](worktree-management.md) 登记理由，复查完成后删除。

## Changelog 片段的汇编

自 2026-10-14 起，每个 PR 在 [changelog.d](../roadmap/changelog.d/README.md) 放一个片段，不直接改 `docs/roadmap/changelog.md`；片段由人工汇编进 changelog。

- **谁、何时**：跟随发版列车（一批已合并 PR 一起换上运行时镜像的批次）。每班车的 PR 合完后，由当班负责合并的开发代理运行一次汇编，单独开一个 PR；某天没有发车时片段留在目录里，不影响任何检查，下一班一起汇编。功能 PR 里不顺带汇编，也不加 bot 或定时任务直接提交 main。
- **步骤**：
  1. 从刚 fetch 的 `origin/main` 建分支（如 `claude/changelog-assemble-<YYYY-MM-DD>`）；
  2. `node scripts/changelog-assemble.mjs --dry-run` 核对将写入的条目，没有 PR 号的会在 stderr 列出；
  3. 汇编前用 `git grep -n 'changelog\.d/20' -- docs ':!docs/roadmap/changelog.d' ':!docs/evidence' ':!docs/archive'` 查找现行文档中指向待汇编片段的链接。汇编后将这些链接迁到 `changelog.md` 对应条目锚点。
  4. `node scripts/changelog-assemble.mjs` 写入 changelog 并删除已写入的片段，没有 PR 号的条目按需手工补上 `(#N)`；
  5. `pnpm docs:verify` 通过后提交，标题 `docs(changelog): assemble fragments through #<最大 PR 号>`，按纯文档 PR 审查合并。汇编 PR 不需要自己的片段。除更新 `changelog.md` 和删除已汇编片段外，只允许迁移上述链接的目标。
  6. 顺带检查过渡放行还能不能删：下面的命令列出仍靠「旧分支直接改 `changelog.md`」通过检查的在途 PR（含草稿）。没有输出时，按 [文档校验治理页](../governance/docs-verification.md#4-当前显式例外) §4 删掉这条放行。

     ```bash
     git fetch -q origin main
     gh pr list --state open --json number,headRefOid --jq '.[] | "\(.number) \(.headRefOid)"' |
       while read -r number head; do
         git fetch -q origin "pull/$number/head" &&
           node scripts/governance-changelog-fragments.mjs require --base origin/main --head "$head" 2>/dev/null |
           grep -q 'cut before the fragment rule' && echo "#$number"
       done
     ```

- **冲突**：汇编 PR 在审期间又有 PR 合入新片段时互不影响，汇编只删除它运行时目录里已有的片段。若有 PR 修改了将被删除的片段，以最新 main 为准重跑汇编。过渡期仍直接改 `changelog.md` 的旧 PR 可能与汇编 PR 冲突：后合的是汇编 PR 时，以最新 main 为准重跑汇编；后合的是旧 PR 时，用 merge 并入 main（GitHub 网页解冲突或 `git merge origin/main`），两边段落都留，放行保留。不要 rebase：rebase 后检查按新分支处理，只能把条目挪进片段。顺手把条目挪进片段也可以，以后就不再冲突。
- **回退**：恢复「每个 PR 直接改 `changelog.md`」要改回 `AGENTS.md` §9、`CONTRIBUTING.md`、PR 模板与片段 README 的写法，并删掉 `governance.yml` 里运行 `require` 的那一步：片段规则合入后切出的分支直接改 `changelog.md` 不再被这一步接受。目录里剩下的片段运行一次汇编即可全部收进 `changelog.md`。

## 风险分级（决定验证深度，不授予自动合并）

下表即 [development-process.md](../shared/development-process.md) §2B 中 **T3 高风险修改** 的最小复核集合；命中任一项即按 T3 处理。

| 触发                                                  | 必要复核                                                                 |
| ----------------------------------------------------- | ------------------------------------------------------------------------ |
| `schema.prisma` / migrations / RLS                    | 真 PostgreSQL 迁移、回退/兼容性、租户隔离与 owner/app_user 权限          |
| JWKS / token / role / workspace                       | 鉴权负向用例、跨租户与权限边界                                           |
| `personalData` / GDPR / LIA / suppression / Art.17    | 数据分级、lawful basis、删除/抑制时序与审计证据                          |
| source_policy / ToolBroker / SSRF / robots / 对外抓取 | 真源正例 + SUSPENDED/private/metadata/redirect 反例，不把 robots 当 SSRF |
| `packages/contracts/**`                               | 生产者/消费者同步、OpenAPI drift/lint/breaking 门                        |
| 大量删除或删/禁测试                                   | 逐文件说明去留理由，验证覆盖未倒退                                       |

## 退役记录

- `.github/workflows/claude-merge-judge.yml` 已删除；不再需要 `ANTHROPIC_API_KEY` 或 Claude GitHub App 作合并判官。
- GitHub 原生 auto-merge 不作为默认执行层。即使全绿，也要满足 `DEC-AIDEV-004` 的全部合并门或当次用户明确授权。
- 历史 changelog/实施记录中的「自审自合」、`feat/` 等保留当时 provenance，不覆盖现行规则。

## 发布资格演练

在 main 的 Actions 中选择 **Read-only release qualification**，填写待发布的实现提交、runtime 或 temporal，以及预期 manifest digest。产品负责人在实现提交的 push 检查结束后签名，按上文「发布授权签名」将 Bundle、回执、分离签名与审查记录经 PR squash 合入 main。

1. 演练固定启动时受保护 main 的 SHA。dispatch、checkout 和实时 main 必须一致，main 提交须为实现提交的后代，具有一个父提交并对应本仓已合入 main 的 PR 结果。main 生效规则必须全部来自本仓的 `protect-main`（ID 18617745）。生效规则和规则集详情均只接受删除保护、强推保护、PR 和必需状态检查四类规则；出现其他来源或合并队列等额外规则，资格即不成立。PR 仅允许 squash，必需检查启用 strict。必需检查须与仓内清单完全一致且全部绑定 GitHub Actions App 15368。详情中的 `bypass_actors` 必须明确为空数组。GitHub 仅向对规则集有写权限的身份返回该字段。现有只读身份遇到字段缺失时会报告「只读身份无法验证绕过名单」，资格不成立。若名单可见且有条目，演练报告「绕过名单非空」。O-D 可另行审批由受保护环境中的可信来源只读查询并提供该项证据，届时须验证其管理身份确实可见该字段；本演练沿用原有只读权限。
2. 按实现 SHA 回读三个主线 push workflow 及各次 attempt。每次历史 attempt 都须核实运行身份与成功结论。即使作业全绿，历史运行结论失败仍会阻止资格；必需作业或其步骤失败也会阻止资格。逐条核对当前 attempt 的 job、check ID、App 和执行步骤。若 CI 的五个 scope 有任一未执行，另查该实现 SHA 在 main 上已存在的 CI dispatch 或 schedule，逐个核对匹配的运行、各次 attempt 的结论、五项 scope 全开及作业、步骤实跑回执。任何一次失败均阻止补证，即使随后重跑成功。补充运行只证明执行，签名绑定的 check ID 始终来自 push。
3. 按实现 SHA 核实镜像 revision、digest、签发者和 attestation。Temporal 的源文件也取自实现提交。授权材料只从已固定 main 提交的 Git 树读取。校验 PILOT/pilot 或 GA/production 的 Bundle、独立审查、签名、证据种类及其实现 SHA、环境、实物摘要与时效，再与 push 检查逐项比对。
4. 结束时再次读取 main，期间前移则本次结果失效。缺证据时演练返回非零。PR 6e 提供可验的双 main 巡检回执之前，资格始终为「缺巡检回执，资格不成立」。正式签发继续使用原受保护入口。

runtime 发布仅消费固定摘要的 `runtime-image-main`。更新固定值前，取受保护 main 的 CI push run 中 `main buildcache` 作业的 `Refresh runtime OCI buildcache` 步骤日志，核对成功的 `writing cache image manifest sha256:… done` 和写入 ref，再以该摘要读取 registry manifest 并重算 SHA-256。缓存不可取时使用冷构建，禁止回退到历史可写标签。首次固定值来自 [main 缓存写入回执](https://github.com/mlhjyx/global-backend/actions/runs/46342362041/job/141596805952)。Temporal 与 development candidate 发布没有 registry 缓存导入或导出。
