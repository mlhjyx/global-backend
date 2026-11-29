---
date: 2026-11-30
pr:
title: Archive superseded Site Builder design history, delete v3.1, and align current role wording
---

- 起因：清理 `docs/site-builder/` 中已被替代的历史设计稿、过期研究与完成实施记录，让日常工作目录只保留现行文档与仍在被引用的参考，同时统一现行建站文档中与现行主控/派工口径及工作树规范冲突的旧角色表述并保持文档机检覆盖等价。
- 改动：
  - 删除 `docs/site-builder/12-site-builder-design-intelligence-and-cc-implementation-v3.1.md`（恢复快照 `a1d1e22b`，最后修改 `a89d8d25`（#141），已被 v3.2 与活文档完整取代，无独有有效内容且零入链，由 Git 历史保留）。
  - 将 `docs/site-builder/12-site-builder-design-intelligence-and-cc-implementation-v3.2.md`、`docs/site-builder/11-readdy-component-source-study.md` 与 `docs/site-builder/DQ-1-shared-sitespec-contract.md` 归档至 `docs/archive/site-builder/`，在各文件头部写明替代关系、修正移动后的相对链接，并登记到 [归档索引](../../archive/README.md)；在 v3.2 归档头部说明 §30（可观测性和版本治理）在 #119/#120 中未分发、活文档无回写标记，按未采纳提案留在归档稿供参考，不作为本 PR 新增的现行规则。
  - 更新 [00-decisions-and-coordination.md](../../site-builder/00-decisions-and-coordination.md)、[02-architecture.md](../../site-builder/02-architecture.md)、[03-agents.md](../../site-builder/03-agents.md)、[09-m1-implementation-design.md](../../site-builder/09-m1-implementation-design.md)、[13-design-domain-model.md](../../site-builder/13-design-domain-model.md)、[model-settlement-preflight.md](../../site-builder/model-settlement-preflight.md) 与 `docs/site-builder/handoffs/r1-min-execution-brief.md`（见当时快照 `dff3f759`）中的归档引用及过时角色表述，使其与现行主控/执行 Agent 派工口径（[operating-model.md §11](../../ai-development/operating-model.md#11-角色与调度权)）、`DEC-AIDEV-004` 独立审查及 `/global/.agy-worktrees/` 隔离工作树规范一致。
  - 同步更新 [docs-verification-policy.json](../../governance/docs-verification-policy.json) 与 [docs-verification.md](../../governance/docs-verification.md) 的历史路径与例外条目，对三份归档文件保持等价 banner/链接/结构机检。
- 测试：`pnpm docs:verify`（0 错误）；`node --test scripts/governance-document-drift.spec.mjs`（12/12 通过）；`pnpm governance:verify` 中 `governance:test` 515/516 通过、`governance-verify.mjs verify` 与 `governance-workflow-constants.mjs verify` 通过（唯一失败项 `temporal-platform-infrastructure-contract.spec.mjs:829` 系执行环境自定义 `TMPDIR` 与 `verify-disposable.sh:15` 硬编码 `/tmp` 前缀不匹配，在 `TMPDIR=/tmp` 下该 spec 17/17 通过）；`node scripts/governance-changelog-fragments.mjs require --base origin/main --head HEAD` 通过；`gitleaks` 无泄露；全仓 `git grep` 确认无悬空相对链接且旧角色冲突词为零。
- 未做：`docs/site-builder/handoffs/r1-min-execution-brief.md` 因 `docs/README.md`（属后续入口工作包，本包不可写）仍有相对链接而暂留原位；`docs/site-builder/10-model-selection-study.md` 因 6 份活文档链接且 6 份评测报告中的 7 处记录引用其路径与 SHA-256 而原样保留；`model-settlement-preflight.md` 因 CODEOWNERS/required-contexts/spec 锁定而留在原位，仅调整其非断言行的角色称谓。
