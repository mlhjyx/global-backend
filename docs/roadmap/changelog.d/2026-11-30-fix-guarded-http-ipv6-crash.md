---
date: 2026-11-30
pr:
title: Fix Node 22 dual-stack and IPv6-only TLS unhandled error crash in guarded-http
---

- 起因：Wave 4 Run 7（`d8e49bbd`）在 Node 22 现网运行 L1 网页抓取时，`apps/api/src/adapters/guarded-http.ts` 两次触发 `TypeError: Cannot read properties of null (reading 'setServername')` 紧随未捕获的 `TLSSocket` `connect ENETUNREACH` 事件，导致 `global-worker` 进程崩溃重启并使 L1 超时失败。根本原因为自定义 `lookup` 同步回调触发 `tls.connect()` 内部同步 `ENETUNREACH` 销毁 `_handle`（在 `ClientRequest` 绑定监听前抛出 `setServername` 异常，留下无监听孤儿 `TLSSocket`），叠加 `request`/`response` 使用单次 `.once('error')` 与缺少附加 socket 错误兜底监听。
- 改动：
  - `apps/api/src/adapters/guarded-http.ts`：将自定义 pinned `lookup` 改为经 `process.nextTick` 异步回调（对齐原生 `dns.lookup` 异步契约并克隆地址数组、在请求已销毁或中止时跳过回调），完整保留 `autoSelectFamily: true`、SSRF/DNS-rebinding 固定 IP 与逐跳重定向校验；将 `request` 与 `response` 的 `.once('error')` 升级为持久 `.on('error')` + 幂等 `settled` 守卫，在 `response` 回调首行与 `request.on('socket')`/已挂接 `request.socket` 上绑定持久错误吸收与统一 `teardown()` 清理。
  - `apps/api/src/platform-authority/platform-capability-https.ts` 与 `apps/api/src/relay/pg-notify-listener.ts`：全仓排查 `.once('error')` 后，将 `req.once("error", fail)`（并补齐 socket 持久错误监听与 `res.on("error")` 前置）及 `rawSocket.once('error', ...)` 同步升级为持久 `.on('error')`，消除同类二次错误崩溃隐患。
  - `apps/api/src/adapters/guarded-http.spec.ts` 与 `apps/api/src/adapters/guarded-http.error-resilience.spec.ts`：补齐 Node 22 真实 IPv6-only / 双栈 `tls.connect` 防崩用例，以及确定性 `ClientRequest` 二次错误、已挂接 socket / response 延迟错误、超时/超限清理与 `lookup` 异步钉扎回归单测。
- 测试：本机工作树执行相关 Vitest 套件（9 文件 138 用例全绿）、`pnpm api:build`、ESLint `--max-warnings=0`、`node --test scripts/execution-authority-wire-dispatch.spec.mjs`、`node --test scripts/governance-document-drift.spec.mjs`、`pnpm docs:verify`、`pnpm governance:verify`、`pnpm code-intelligence:check`、`node scripts/governance-changelog-fragments.mjs require --base origin/main --head HEAD` 与 `gitleaks`（0 泄漏）。
- 未做：本次零 Prisma 迁移、零 OpenAPI 变更，未触发运行镜像构建与部署；现网 Run 7B 端到端实测待 PR 合并并经受保护镜像发布审批切流后进行。
