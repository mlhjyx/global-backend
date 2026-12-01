---
date: 2026-11-30
pr:
title: Add Backend acquisition v3 PostgreSQL and v2 offline Temporal replay regressions
---

- 起因：获客 2.1 规格对应的已批准断言 A08–A13 中，Backend 已实现的控制器鉴权与旧字段拒绝、丢 202 只读恢复与终态单调竞态、并发上限与真 PG 日消耗熔断、旧 v2 流式离线回放、全成本态与迟到账单对账及 v2/v3 双读围栏尚缺成体系的单仓回归覆盖。
- 改动：
  - 新增真实 PostgreSQL 回归套件 `apps/api/src/discovery/discovery-v3-acquisition-regressions.postgres.spec.ts`（覆盖 A08–A13 中 Backend 已实现的边界：回环 NestJS HTTP 202/Guard/装饰器鉴权、丢 202 只读恢复同 Run 启动/完成事件与 eventId 唯一性、单变量冲突、并发/日消耗熔断保护与共享 `source_policy` 按原始 SQL 快照精确还原 SQL `NULL` 及原 `updated_at`、普通/流式双模式 Relay 与伪造 v3 命中数据库 `attest_discovery_v3_outbox=false` 停靠、同租户跨 Run AI 费用快照隔离与迟到账单对账、v2/v3 双读围栏），并接入 `.github/workflows/ci.yml` 的 `build-test-pg` 必需作业与零用例守卫 reporter；
  - 新增离线 Temporal 回放回归套件 `apps/api/src/temporal/acquisition-v2-modes.replay.spec.ts`，覆盖旧 v2 普通模式、流式模式（异步 L2 与内联 L2）、L2 子工作流、同形建档理解工作流及 v3 工作流的离线回放、非确定性篡改反证；离线守卫在回放期间拦截本进程 7 条网络通道（`fetch`、`node:http`/`https`、`node:http2`、`node:net`/`Socket.prototype.connect`、`node:tls`）、进程/线程创建（`node:child_process` 7 入口与 `ChildProcess.prototype.spawn`、`node:worker_threads.Worker`）以及 Temporal 连接入口（`NativeConnection.connect`/`create`、`Runtime.prototype.createNativeClient`、`Connection.connect`/`lazy`/`ensureConnected`），断言回放未传 `connection` 并仅按属性描述符还原 `globalThis.fetch` 不影响调用方 stub（原生扩展网络行为不在 JS 守卫范围内，依赖 `Worker.runReplayHistory` 无连接回放路径）。
- 测试：本机一次性 `pgvector` 上实跑新旧 v3 PostgreSQL 套件全过（含 `DISCOVERY_STREAMING_WORKFLOW=on` 外部环境对照与 A10 预置 SQL `NULL` / 固定 `updated_at` 成功与强制失败还原用例）、离线回放 13/13 全过（含子进程/worker 线程/Temporal 连接负控与调用方 global stub 保护用例）、改坏反证全部转红后还原；本地执行 API lint/build、G15、拓扑/降级/历史/零用例/文档漂移测试、`pnpm governance:verify`、`pnpm docs:verify`、`gitleaks` 及 base 降级检测器。
- 未做：不改产品代码与默认运行时装配（`DISCOVERY_V3_RUNTIME` 生产 provider 尚未接入）；不覆盖依赖 SaaS 侧或双栈联调与 2.1 后续阶段未实装入口的断言切片（留给 6d 双栈与后续实装 PR）。

> 历史记录。相关检测器、O-C 回执和重跑审批规则的现状见 [2026-12-01 退役决定](../../governance/conflict-register.md#114-2026-12-01-ci-门禁简化决定)。
