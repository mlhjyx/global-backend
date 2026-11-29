# CI / 审查与合并流程

> 生命周期：`GUIDE`
> 生命周期依据：CI、审查与合并的现行流程；2026-09-21 随 #548–#553 更新

> 日常开发与专项授权见 [AGENTS.md §5](../../AGENTS.md)。旧 Claude `merge-judge` workflow 已退役；合并遵循 `DEC-AIDEV-004`：开发代理独立审查通过、必需检查全绿并满足其余门后可 squash 合并，不包括 ruleset/仓库设置/权限变更、部署发布与付费调用。

PR 和 CI 可与页面验证并行，候选未齐可使用草稿。常规界面在合并前由团队按影响范围验页面、交互、接口联动与异常状态，并在 PR 关联当前候选的证据。纯文档及无界面影响的改动按其自身范围检查。产品取舍由负责人决定，发布环境和真实业务按原门验收。 [2026-11-29 决策登记](../governance/conflict-register.md#11-aidev-gate-1-已批准决策)

## 合并模型

| 层                   | 责任                                           | 硬门                                                                                                     |
| -------------------- | ---------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| **L1 机械闸**        | GitHub ruleset + required checks               | 所有仓内声明的 context 真实通过；PR 正文的 `PASS` 不是 check provenance                                  |
| **L2 独立审查**      | 非作者 reviewer 审 diff、契约、安全/合规和证据 | 独立 GitHub review；发现问题先修复并重验，不以 CI 绿替代判断                                             |
| **L3 用户授权**      | merge 依 `DEC-AIDEV-004` 或当次明确授权；release 单独授权      | 必须是独立授权 provenance；PR 正文或机器人建议不能提供                                                   |
| **L4 合并/发布回执** | 合并执行者与 Release Owner                     | 按实际 `MERGE_COMMIT / SQUASH / REBASE` 记录 source、result、parents/mapping；pilot/GA 写 Release Bundle |

四层分别取证，任一层不能推导另一层。PR 正文的「给产品负责人的说明」只是作者用业务语言写的自述，不经机器解析，也不提供任何一层的证明或授权。执行合并前须独立回读实际 CI、review、未解决讨论和用户授权。见 [Source PR 说明与合并资格分离](../governance/docs-verification.md#source-pr-说明与合并资格分离)；Runtime/Release/Pilot/GA 的证明要求不变。

## 仓内 required contexts 与外部 ruleset

唯一机器清单是 [`.github/required-contexts.json`](../../.github/required-contexts.json)。`pnpm governance:verify` 会把每个 context 绑定到声明 workflow 的一个唯一 job，确认 event 存在，并拒绝未在机器清单逐字登记的 job-level `if` 与任何 `continue-on-error`；当前唯一获准条件是 `build · typecheck · test` 的 fail-closed 启动条件（见下文“CI 成本与有效保护面的迁移约束”）。required job 的 `needs` 只能指向另一个 required job，避免 GitHub 把条件跳过、容错失败或未受保护的前置依赖显示成绿色。验证器同时拒绝放宽 CODEOWNERS/review/history 保护的仓内政策，并扫描 `.github/workflows/` 的全部外部 `uses:`：每个 action 必须绑定政策中的 40 位 commit SHA 并保留版本注释；新增 workflow 也不能逃过检查。CODEOWNERS 必须以完整治理 ownership block 结尾，防止后续规则覆盖政策、schema、verifier、RuntimeEvidence、Release Bundle、Gitleaks suppression 配置或 Provider SourceClass manifest。新增/改名 context、action 或治理路径必须同时更新 workflow、清单和 mutation tests。

仓库文件**不能配置或证明** GitHub ruleset 已生效。有管理员权限的人仍须在 GitHub 外部状态中：

1. 把清单中的全部 context 配为 required；
2. 按仓内声明的 `review_model` 配置审查：当前为 `SELF_REVIEW_WITH_REQUIRED_CHECKS`（0 approving review、不强制 CODEOWNERS review，DEC-AIDEV-004 单人自审 + 必需检查），并要求 dismiss stale review 与 conversation resolution；若未来改为双人审查，必须同时更新仓内声明与 ruleset；
3. 禁止 force push 与 branch deletion；
4. 回读 ruleset/branch protection 与真实 PR checks，保存 URL/ID/时间作为外部配置证据。

若外部配置未完成或无法回读，状态必须写 `EXTERNAL_RULESET_NOT_VERIFIED`，不能因为仓内 JSON 存在就称保护已启用。

### 2026-09-21 只读 ruleset 回读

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

CI workflow 显式把 `GITHUB_TOKEN` 收敛为 `contents: read`，checkout 不持久化
凭据。只有确实需要回写 PR comment 的 Gitleaks workflow 保留最小的
`pull-requests: write`。CI 并发键同时包含 event
类型，防止 scheduled 全量视觉基线与 main push 验证因为共享 `refs/heads/main`
而互相取消；同一 PR 的旧 synchronize run 会被新 head 取消 —— 前提是 build job
不用 `always()`（见下文），否则旧 run 无视取消、跑满全程，新 run 只能排队等待。
main 的 push 按提交分组、互不取消：GitHub 在同一并发组里只保留一个排队中的 run，
第三个 run 到达时会顶掉排队者，共用一组会让连续合并中间的 main 提交得不到验证（2026-09-21 在 `4ad5f4dc` 上实际发生）。

### CI 成本与有效保护面的迁移约束

Renderer 的 Vitest 被拆成始终执行的 `test:contracts` 与真实 Astro fixture build
`test:fixtures`。fixture build、三断点 byte-pinned visual gate 和多语言 smoke build
共享 `renderer visual scope`：renderer、整个 Site Builder contracts 目录、根依赖/
TypeScript 配置
或 CI workflow 变化时全部执行；schedule、manual、缺失/不可达 diff base 时也
fail-safe 全部执行；变更路径使用 NUL 分隔并禁用 rename folding（移动受控文件时
旧路径仍进入判定），diff 自身失败时同样全跑，不能降级成 `false`。无关 PR 只
跳过这三项重任务，不能跳过 renderer contract tests。

同一个 scope job 另外输出两项重门的范围，fallback 规则完全相同（schedule、manual、
无可用 diff base、diff 失败时一律为 `true`）：

- `run_temporal_go`：原生 Temporal reader 服务的 Go 校验（`go mod verify`、race 测试、
  vet、build，约 14 分钟）。该步骤只 bind-mount `infra/temporal-platform/server`，所以仅在
  该目录或 CI workflow 变化时执行。
- `run_oci`：OCI 运行镜像构建与 inspect、Worker fail-closed 冒烟、renderer 只读冒烟。
  采用**排除清单**：只有全部改动都落在 `docs/`、`.github/`（CI workflow 除外）、
  代理元数据目录或根目录四份说明文档时才跳过；任何未列名路径都会重建镜像，新增目录
  不会被静默漏掉。API build、单测、attestation 生成与 renderer contract tests 不受影响，始终执行。

该拓扑由 `scripts/governance-ci-topology.spec.mjs` 进行确定性结构合同校验；其中
范围判定另有行为测试，在临时 git 仓库里真实执行 scope 脚本并逐项核对三个输出。

`run_code` 是文档快通道分类器：只有当全部改动都落在 `docs/`、根 Markdown 说明文档与
代理元数据目录时才为 `false`；`.github/`、`scripts/` 与任何代码路径一律为 `true`，
diff 失败、定时与手动触发时 fail-closed 为 `true`。`build · typecheck · test` 的代码步骤
与 `contracts` job 都以 `run_code != 'false'` 短路——默认运行，只有分类器显式判定纯文档
才跳过。`contracts` 与 build job 一样以 `needs` + 固定的 `${{ !cancelled() }}` 启动，并在
任何 checkout 或仓库代码执行前验证 scope 成功；纯文档时执行「契约面未变化」证明步
（代码与已提交的 OpenAPI 契约文件均未变化），不以 skipped 或空跑冒充完整契约门。
`docs:verify` 与 tree-cleanliness 按 CI 工作流运行。Copy fixed-source 门禁已于 2026-11-26 [退役](../implementation-records/copy-fixed-source-impact-governance.md)。

`build · typecheck · test` 与它依赖的 `renderer visual scope` 均已被 live ruleset
强制（2026-09-21 回读；2026-11-12 起还包括拆分出的 `OCI runtime image · smokes`、
`renderer visual · qualified`、`temporal reader · Go race` 三个独立必需检查）。为防 upstream failure 让 build job 被 GitHub 标为 skipped，
build job 固定以 policy 批准的 `${{ !cancelled() }}` 启动（不用 `always()`：两者在依赖
失败时都照跑，但 `always()` 的 job 无视工作流取消），并在
任何 checkout 或仓库代码执行前验证 `needs.renderer-visual-scope.result` 必须为
`success`；failure、cancelled 或 skipped 一律显式失败。这个传播合同也受拓扑
结构合同保护。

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
4. 向用户报告改动、风险、验证和未完成项；按用户对当次 PR 的明确授权合并，或在 `DEC-AIDEV-004` 常设授权下于独立审查通过、必需检查在当前 head 全绿、审查线程清零，且 PR 与最新 main 的组合已在本地复核（ruleset 不再强制 strict）后合并。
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
