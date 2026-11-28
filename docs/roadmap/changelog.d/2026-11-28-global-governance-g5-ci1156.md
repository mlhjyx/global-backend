---
date: 2026-11-28
pr:
title: Report Discovery v3 manufacturer evidence stages on test failure
---

- 起因：主线 CI 曾在复合寻源用例中得到零条厂家证据，原回执只显示汇总数量。
- 改动：保持证据计数和重放断言。在计数异常时附测试夹具的查找、页面抓取、回执状态和落库数量。
- 测试：用隔离 PostgreSQL 校验复合寻源用例和厂家证据失败信息。
- 未做：历史间歇失败的根因仍待复现，未改生产执行路径或 CI 门槛。
