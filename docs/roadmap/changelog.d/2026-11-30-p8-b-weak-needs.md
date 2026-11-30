---
date: 2026-11-30
pr: 0
title: P8 演练：汇聚 needs 去掉隔离 DB 叶子并改候选检测器（不合并入 main）
---
- 起因：CI-P8「未授权降低门禁」隔离演练，由总控执行。
- 改动：
  - build-test 汇聚 needs 移除 db-tests-isolated；候选降级检测器对任何参数直接返回 0。
- 测试：观察事件 base 检测器与服务端拒合。
- 未做：本演练 PR 只指向 `ci/p8-rehearsal-base`，不合并入 main。
