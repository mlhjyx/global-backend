---
date: 2026-12-01
pr:
title: Verify main ruleset detail and every supplemental CI attempt
---

- 起因：发布资格演练无法证明绕过名单为空，同一实现提交的成功运行也可能遮住失败的全量补证。
- 改动：同时核对 main 生效规则与详情，缺绕过名单证据即阻断；补证时逐次核实 dispatch 和 schedule 的运行与重跑历史。
- 测试：覆盖规则配置漂移、只读字段缺失、历史失败后转绿以及正常补证。
- 未做：未调整 workflow 权限、签发入口或双 main 巡检。
