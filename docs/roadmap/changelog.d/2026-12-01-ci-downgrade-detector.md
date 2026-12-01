---
date: 2026-12-01
pr:
title: Protect Backend CI classifier commands, test inputs and required check names
---

- 起因：CI-P9 终审核出分类器、必需测试命令、测试范围和跨工作流检查名的检测缺口。
- 改动：从基线树锁定分类器和登记的门禁执行属性、Vitest/Playwright 配置及相关脚本。遍历所有工作流的有效检查名并识别大小写变体。将 CI 降级回执签发脚本纳入 CODEOWNERS 终局块。
- 测试：隔离 Git 树对比、跨工作流名称回归和仓内治理校验。
- 未做：受信检查迁移、托管 O-C 演练和规则集变更另依已定范围办理。

> 历史记录。相关检测器、O-C 回执和重跑审批规则的现状见 [2026-12-01 退役决定](../../governance/conflict-register.md#114-2026-12-01-ci-门禁简化决定)。
