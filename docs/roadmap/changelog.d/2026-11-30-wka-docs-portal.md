---
date: 2026-11-30
pr:
title: Reorganize the Backend docs portal by task and retire the R1-min handoff
---

- 起因：门户重复展示设计、状态和维护规则，历史 R1-min 交接页已由现行正文承接。
- 改动：
  - [文档门户](../../README.md#3-按任务下钻)按任务指向事实来源、专题和维护正文，保留现有任务导航锚点。
  - 删除 `docs/site-builder/handoffs/r1-min-execution-brief.md`（恢复快照及该路径最后修改均为 `dff3f759`），同步[归档索引](../../archive/README.md)、[建站决策入口](../../site-builder/00-decisions-and-coordination.md)与[文档校验规则](../../governance/docs-verification.md)，撤去已退役路径的历史前缀登记。
  - 在 [#1180 片段](2026-11-30-wka-docs-sitebuilder.md)分别标注 v3.1 的恢复快照和最后修改，校准评测报告与引用的计数；在 [v3.2 归档稿](../../archive/site-builder/12-site-builder-design-intelligence-and-cc-implementation-v3.2.md)表明 Codex 角色说明的历史时点，链接现行调度规则。
- 测试：文档校验、文档漂移回归、治理套件、片段门、跨仓漂移报告、旧链接复查及暂存区 gitleaks 扫描。
- 未做：业务行为、证据和归档稿正文维持原样。
