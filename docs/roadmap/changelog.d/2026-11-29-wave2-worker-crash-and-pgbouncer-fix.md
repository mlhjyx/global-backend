---
date: 2026-11-29
pr:
title: "fix(discovery,runtime): 修复流式单飞未处理拒绝致 Worker 崩溃、公网 TLS 重置误判控制错误及 PgBouncer 端口准入"
---

- 起因：Run 3 现网试点（`9318bef1`）L0 全部通过但在 L1 首站遇到 `gautzsch-muenchen.de:443` 远程 TLS `ECONNRESET` 时连续两次杀死 `global-worker` 容器，暴露两条叠加 P0 链路，同时 PgBouncer `:6432` 切流在 `global-worker` 启动准入阶段被拦截：
  1. `crawl-singleflight.ts` 派生 `valuePromise = promise.then((outcome) => outcome.value)` 未挂 `.catch(() => undefined)`，当 leader 失败且进程内无 follower await 时在 Node 22 直接触发 `unhandledRejection` 杀进程；
  2. `guarded-http.ts` 已按 #674 设计将真实公网 socket/TLS 错误按对象身份登记进 `PUBLIC_HTTP_TRANSPORT_FAILURES` 并导出 `isPublicHttpTransportFailure`（保持付费 API 等未显式接纳方和 `execution-control-error.ts` 严格 fail-closed），但 `raw-http-extractor.ts`、`decision-maker.provider.ts`、`decision-maker-paths.ts` 未在 `isExecutionControlError` 前识别 `isPublicHttpTransportFailure`，且 `discovery.run2.pipeline.activities.ts` 的 `signalsCompanyOnce` 将 `shouldRethrowSignalEnricherError` 误置于 `isPublicHttpTransportFailure` 之前，导致常规公网 `ECONNRESET` 被当成控制错误跳过 `www.` 重试与优雅降级直接上抛；
  3. `site-build-provider-wire.database.ts` 的 `siteBuildProviderWireTargetsAppDatabase` 仍强校验 `writer.port === app.port`，未复用 #1162 在 `scoped-database-principal.ts` 落地的 `pgbouncer=true` 跨端口放行，导致 `global-worker` 启动报 `SITE_BUILD_PROVIDER_WIRE_DATABASE_TARGET_MISMATCH`。
- 改动：
  - `apps/api/src/discovery/streaming/crawl-singleflight.ts`：在创建 `valuePromise` 后立即挂载 `valuePromise.catch(() => undefined)`（不改写 `valuePromise` 本身，进程内 follower 仍正常感知 leader 失败并重试），审计全文件无其他未挂处理器的派生 Promise。
  - `apps/api/src/discovery/streaming/raw-http-extractor.ts`、`apps/api/src/discovery/providers/decision-maker.provider.ts`、`apps/api/src/discovery/providers/decision-maker-paths.ts`、`apps/api/src/temporal/discovery.run2.pipeline.activities.ts`：按既有 #674 不可伪造 WeakSet 身份契约，在公网公司站点 `http.get` 错误分流中优先接纳 `isPublicHttpTransportFailure(error)`（不放宽 `execution-control-error.ts` `PLAIN_FAILURE_KEYS`，不破坏 `guarded-http.spec.ts` 既有 fail-closed 断言），恢复 `ECONNRESET` 的 `www.` 重试与单站/单源降级；伪造同形错误与真实控制错误继续严格 fail-closed。
  - `apps/api/src/site-builder/site-build-provider-wire.database.ts`：`siteBuildProviderWireTargetsAppDatabase` 直接复用 `scopedDatabaseTargetsAppDatabase`，放行同主机同库 `APP_DATABASE_URL`（`:6432?pgbouncer=true`）与直连 `:5432` writer 共存，主机/库/非池化端口/非 5432 writer 失配仍 fail-closed。
  - 补充 `crawl-singleflight.spec.ts`、`raw-http-extractor.spec.ts`、`decision-maker.provider.spec.ts`、`discovery.run2.pipeline.activities.enrich.spec.ts`、`site-build-provider-wire.database.spec.ts` 回归单测（含真实回环 TLS reset 与零 `unhandledRejection` 断言）。
- 测试：仅本地类型检查、单测与全部静态/治理快门通过（`@global/api` `tsc -p tsconfig.build.json --noEmit`、覆盖上述改动与安全边界的 Vitest 套件、`execution-control-error.static.spec.ts`、G9 `check-file-budgets.mjs`、G16 `governance-module-boundaries.mjs`、G17 `governance-unsafe-raw-sql.mjs`、`execution-authority-policy.mjs`、`governance-changelog-fragments.mjs`、`governance-document-drift.spec.mjs`、`pnpm docs:verify` 与 `gitleaks`）。
- 未做：无数据库迁移；尚未合入部署到新运行镜像，待发版切流后在现网复验 PgBouncer `:6432` 与完整 L1+L2 真实试点。
