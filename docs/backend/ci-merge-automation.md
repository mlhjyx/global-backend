# CI、合并与发布资格

PR 的必过检查为 `build · typecheck · test` 与 `gitleaks 密钥扫描`，实际规则由目标分支的 `protect-main` 执行。仓内清单见 [required-contexts.json](../../.github/required-contexts.json)。

基础 API 构建、lint、G17、OpenAPI 导出一致性和 SaaS 消费面兼容检查每个 PR 都跑。数据库、运行镜像和 Temporal Go 编译按改动路径执行。汇总检查要求基础任务成功，并要求每个条件任务与路径开关一致。推送到 `main` 总是构建运行镜像并刷新 OCI 缓存，手动和定时 CI 执行全部检查。

常规 PR 的作者检查 diff 与当前 head 的必过项。高风险 PR 另需不同模型的非作者审查并留确认。合并规则和 PR 正文格式见 [贡献指南](../../CONTRIBUTING.md)。

### 紧急处理流程

2026-11-30 移除管理员常设绕过（`bypass_actors: []`）后，若遇紧急故障（例如 GitHub Actions 平台异常导致必需检查无法产出结论，或必须立即止血/回退主线），按以下流程由产品负责人本人执行；**研发 Agent 不得自行修改 ruleset、仓库设置或分支保护权限**：

1. **暂停常规变更**：先冻结受影响仓的常规合并与发布。
2. **登记紧急记录**：记录故障现象、精确对象 SHA、唯一必要动作、授权者、操作者和恢复截止时间。
3. **备份当前配置**：由产品负责人本人先导出并保存当前 ruleset 完整配置（两仓 2026-11-30 切换基线同样保留有回退与目标 JSON）。
4. **最小临时修改并执行**：由产品负责人本人在 GitHub 网页临时修改该仓 `protect-main` ruleset，只做完成该动作所需的最小变更，并且只执行已登记的这一项必要动作，不顺带合入其他改动。
5. **立即恢复并读回**：临时修改生效后，无论紧急动作成功、失败还是中止，都立即用备份恢复原 ruleset 配置；到达登记的恢复截止时间仍未完成的，立即停止该动作并同样进入恢复。恢复后读回确认（`strict_required_status_checks_policy: true`、全部必需检查绑定 `integration_id: 15368`、仅 `squash`、`bypass_actors: []`、`current_user_can_bypass: "never"`）。
6. **事后核对再解冻**：核对 GitHub rule-suite 记录、主线最新状态以及至少一个应被规则拒绝的反例，确认保护仍有效后再解除合并与发布冻结。
7. **无法恢复时保持冻结**：若 ruleset 无法恢复或核对不通过，必须维持常规合并与发布冻结并立即通知产品负责人处置，不得在保护缺失状态下恢复合并。

## Release Bundle 的晋级 provenance（PRD4-D12）

Release Bundle 中的 `CHECK_RUN`、`GITHUB_REVIEW`、`SIGNED_AUTHORIZATION`、merge SHA/parent 和 `evidence_ref` 是待验证声明，不是自证。2026-11-11 的 PRD4-D12 决定：`PILOT`/`GA` 的晋级 provenance 由**产品负责人 SSH 签名回执**承载——`external_provenance.status=OWNER_SIGNED`、verifier=`PRODUCT_OWNER_SSH_SIGNATURE`，`verification_ref` 指向 `docs/releases/authorizations/<release_id>.authorization.json`（同目录 `<release_id>.authorization.json.sig` 为分离签名）。验证器（`scripts/release-authorization.mjs`）离线重算并拒绝：bundle 摘要（`external_provenance` 字段除外）与回执不符、commit/证据集/环境/仓库不符、签名时从 GitHub 回读的任一必需 check 非 success、独立审查记录哈希不符、回执过期或有效期超过 30 天、钥匙未 pin 或已吊销、签名无效。`EXTERNAL_UNVERIFIED` 仍阻断 `PILOT`/`GA`；仅把字段改为 `VERIFIED` 或填入 URL 会追加 `RELEASE_EXTERNAL_PROVENANCE_UNSUPPORTED`。未来的独立外部 readback verifier 另立状态接入，不开放由 bundle 调用者注入"已信任"的旁路。

### 发布授权签名（Owner 操作）

1. 把独立审查记录写到 `docs/releases/authorizations/<release_id>.review.md`（PR 线程摘要、审查范围与结论）。
2. 首次使用时定一把专用的 OpenSSH 发布钥匙（如 `ssh-keygen -t ed25519 -f ~/.ssh/gain-release-authorization`），把公钥登记到 [`release-authority-keys.json`](../governance/release-authority-keys.json)（`key_id`、`principal`、`public_key`、`added_at`、`revoked_at`），随 PR 合入；私钥不出本机。
3. 在 release commit 的 check-run 全部 success 后运行：
   `node scripts/sign-release-authorization.mjs --bundle docs/releases/<release_id>.release.json --key ~/.ssh/gain-release-authorization --review-artifact docs/releases/authorizations/<release_id>.review.md --valid-until <ISO> --authorized-by <owner>`
   工具会通过 `gh` 回读必需 check-run 结论、计算 bundle/证据集/审查回执哈希并打印摘要；确认后写出回执并签名，随后自检。
4. 在 bundle 里写 `external_provenance = {status: OWNER_SIGNED, verifier: PRODUCT_OWNER_SSH_SIGNATURE, verification_ref: "docs/releases/authorizations/<release_id>.authorization.json"}`，`node scripts/governance-verify.mjs render-release --input <bundle>` 重新生成伴随 markdown，然后与回执、`.sig`、审查记录一起提交 PR。
5. 签名工具自检签名，发布资格核验再次离线验签；任一绑定不符、回执过期或钥匙吊销都会失败。换钥匙时新增 `key_id` 并把旧钥匙标 `revoked_at`，不要删除历史条目。

## 发布资格演练

在 main 的 Actions 中选择 **Read-only release qualification**，填写待发布的实现提交、runtime 或 temporal，以及预期 manifest digest。产品负责人在实现提交的 push 检查结束后签名，按上文「发布授权签名」将 Bundle、回执、分离签名与审查记录经 PR squash 合入 main。

1. 演练固定启动时受保护 main 的 SHA。dispatch、checkout 和实时 main 必须一致，main 提交须为实现提交的后代，具有一个父提交并对应本仓已合入 main 的 PR 结果。main 生效规则必须全部来自本仓的 `protect-main`（ID 18617745）。生效规则和规则集详情均只接受删除保护、强推保护、PR 和必需状态检查四类规则；出现其他来源或合并队列等额外规则，资格即不成立。PR 仅允许 squash，必需检查启用 strict。必需检查须与仓内清单完全一致且全部绑定 GitHub Actions App 15368。详情中的 `bypass_actors` 必须明确为空数组。GitHub 仅向对规则集有写权限的身份返回该字段。现有只读身份遇到字段缺失时会报告「只读身份无法验证绕过名单」，资格不成立。若名单可见且有条目，演练报告「绕过名单非空」。O-D 可另行审批由受保护环境中的可信来源只读查询并提供该项证据，届时须验证其管理身份确实可见该字段；本演练沿用原有只读权限。
2. 按实现 SHA 回读必过检查清单列出的主线 push workflow 及各次 attempt。每次历史 attempt 都须核实运行身份与成功结论。即使作业全绿，历史运行结论失败仍会阻止资格；必需作业或其步骤失败也会阻止资格。逐条核对当前 attempt 的 job、check ID、App 和执行步骤。若 CI 的三个 scope 有任一未执行，另查该实现 SHA 在 main 上已存在的 CI dispatch 或 schedule，逐个核对匹配的运行、各次 attempt 的结论、三项 scope 全开及作业、步骤实跑回执。任何一次失败均阻止补证，即使随后重跑成功。补充运行只证明执行，签名绑定的 check ID 始终来自 push。
3. 按实现 SHA 核实镜像 revision、digest、签发者和 attestation。Temporal 的源文件也取自实现提交。授权材料只从已固定 main 提交的 Git 树读取。校验 PILOT/pilot 或 GA/production 的 Bundle、独立审查、签名、证据种类及其实现 SHA、环境、实物摘要与时效，再与 push 检查逐项比对。
4. 结束时再次读取 main，期间前移则本次结果失效。缺证据时演练返回非零。PR 6e 提供可验的双 main 巡检回执之前，资格始终为「缺巡检回执，资格不成立」。正式签发继续使用原受保护入口。

runtime 发布仅消费固定摘要的 `runtime-image-main`。更新固定值前，取受保护 main 的 CI push run 中 `main buildcache` 作业的 `Refresh runtime OCI buildcache` 步骤日志，核对成功的 `writing cache image manifest sha256:… done` 和写入 ref，再以该摘要读取 registry manifest 并重算 SHA-256。缓存不可取时使用冷构建，禁止回退到历史可写标签。首次固定值来自 [main 缓存写入回执](https://github.com/mlhjyx/global-backend/actions/runs/46342362041/job/141596805952)。Temporal 与 development candidate 发布没有 registry 缓存导入或导出。
