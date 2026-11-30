---
date: 2026-11-30
pr: 1189
title: Check Backend contract compatibility against the pinned SaaS call surface
---

- 起因：Backend 的合同差异检查缺少 SaaS 实际调用位置，合并前难以定位现役消费方的影响。
- 改动：用 PR 事件 base 上的 SaaS 清单检查合同兼容性，在报告中列出 pin 更新带来的调用变化，并支持在消费面检查失败后按批准标签重跑。
- 测试：覆盖清单引导与更新、同 PR 删除仍被调用的操作、无效 pin、重跑标签的先后顺序，以及固定版 oasdiff 的请求与响应兼容性。
- 未做：SaaS 写入、事件消费版本门禁、部署和合并。
