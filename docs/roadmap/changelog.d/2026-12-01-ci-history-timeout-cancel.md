---
date: 2026-12-01
pr: 1209
title: 重跑审批把平台超时（报为取消）的必需步骤计为失败
---
- 起因：CI-P9 Gemini 终审 NEW-P1-3：GitHub 对超过 `timeout-minutes` 的作业在 Jobs 与 Check Runs 中都只报 `cancelled`，历史守卫把它当作无失败，同 head 重跑转绿时无需 `ci-test-rerun-approved`。
- 改动：
  - `scripts/governance-ci-history.mjs`：已取消作业中已开始的非准备步骤被中断时，读取该作业检查运行注释；含超时注释计为必需步骤失败，手动或并发取消不计，注释取不到即拒绝。
  - 文档 `docs/backend/ci-merge-automation.md` 同步说明。
- 测试：`scripts/governance-ci-history.spec.mjs` 新增用例（P8 演练 #1200 的真实超时注释夹具、取消注释、缺注释三种），旧代码在该场景返回 0 失败。
- 复核修订：超时判定不再依赖「无其他失败步骤」（失败的准备或收尾步骤不能掩盖超时）；作业步骤缺失即拒绝；注释分页读取。
- 未做：仓库若改为私有，匿名可读注释的前提失效，需为该作业补 `checks: read`。

> 历史记录。相关检测器、O-C 回执和重跑审批规则的现状见 [2026-12-01 退役决定](../../governance/conflict-register.md#114-2026-12-01-ci-门禁简化决定)。
