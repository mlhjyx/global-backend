---
date: 2026-12-01
pr: 1210
title: Verify main ruleset detail and every supplemental CI attempt
---

- 起因：发布资格演练无法证明绕过名单为空，同一实现提交的成功运行也可能遮住失败的全量补证。
- 改动：同时核对 main 生效规则与详情，仅接受来自本仓 protect-main 的四类规则，分别报告名单不可见和名单非空；逐次核实 push、dispatch 和 schedule 的历史运行状态。
- 测试：覆盖第二规则集、传统分支保护、合并队列、只读字段缺失、历史失败后转绿以及正常补证。
- 未做：未调整 workflow 权限、签发入口或双 main 巡检。
