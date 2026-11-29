---
date: 2026-11-30
pr:
title: Archive superseded Site Builder design history and delete v3.1
---

- 起因：清理 `docs/site-builder/` 中已被替代的历史设计稿、过期研究与完成实施记录，让日常工作目录只保留现行文档与仍在被引用的参考；同时承接 v3.2 极少数未落入活文档的条目并保持文档机检覆盖等价。
- 改动：
  - 删除 `docs/site-builder/12-site-builder-design-intelligence-and-cc-implementation-v3.1.md`（原路径最后提交 `a1d1e22b`，已被 v3.2 与活文档完整取代，无独有有效内容且零入链，由 Git 历史保留）。
  - 将 `docs/site-builder/12-site-builder-design-intelligence-and-cc-implementation-v3.2.md`、`docs/site-builder/11-readdy-component-source-study.md` 与 `docs/site-builder/DQ-1-shared-sitespec-contract.md` 归档至 `docs/archive/site-builder/`，在各文件头部写明替代关系、修正移动后的相对链接，并登记到 [归档索引](../../archive/README.md)。
  - 将 v3.2 §30 中原未显式承接的两项规则补入活文档：[13-design-domain-model.md](../../site-builder/13-design-domain-model.md) §4.3 补明 `TemplateFamily` 弃用语义与 `DesignCatalog` 语义版本规则，[08-eval-testing.md](../../site-builder/08-eval-testing.md) §7 补明运维告警/SLO 与不可篡改审计事件目标基线。
  - 更新 [00-decisions-and-coordination.md](../../site-builder/00-decisions-and-coordination.md)、[09-m1-implementation-design.md](../../site-builder/09-m1-implementation-design.md) 与 [r1-min-execution-brief.md](../../site-builder/handoffs/r1-min-execution-brief.md) 中的引用与替代说明；同步更新 [docs-verification-policy.json](../../governance/docs-verification-policy.json) 与 [docs-verification.md](../../governance/docs-verification.md) 的历史路径与例外条目，对三份归档文件保持等价 banner/链接/结构机检。
- 测试：`pnpm docs:verify`（0 错误）；`node --test scripts/governance-document-drift.spec.mjs` 全通过；`node scripts/governance-changelog-fragments.mjs require --base origin/main --head HEAD` 通过；`gitleaks protect --staged` 无泄露；全仓 `git grep` 确认无指向被删除或移动文件的悬空相对链接。
- 未做：`docs/site-builder/handoffs/r1-min-execution-brief.md` 因 `docs/README.md`（属后续入口工作包，本包不可写）仍有相对链接而暂留原位；`docs/site-builder/10-model-selection-study.md` 因 6 份活文档链接且 7 份不可变评测证据锁定其路径与 SHA-256 而原样保留；`model-settlement-preflight.md` 因 CODEOWNERS/required-contexts/spec 锁定而保留。
