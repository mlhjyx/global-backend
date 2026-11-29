---
date: 2026-11-30
pr:
title: Check Backend contract compatibility against the pinned SaaS call surface
---

- 起因：Backend 的合同差异检查缺少 SaaS 实际调用位置，合并前难以定位现役消费方的影响。
- 改动：在现有 contracts job 固定 SaaS 调用清单，检查合并候选的操作与字段兼容性，并为每个 PR 生成生产者差异报告。
- 测试：验证已用操作删除、必填请求字段变化和响应类型变化会失败，未用操作新增会通过，清单摘要不符会拒绝。
- 未做：SaaS 写入、事件消费版本门禁、部署和合并。
