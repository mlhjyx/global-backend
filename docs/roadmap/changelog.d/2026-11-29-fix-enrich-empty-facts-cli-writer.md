---
date: 2026-11-29
pr:
title: "fix(shared-facts): 修复空摘要补全 CLI 漏传写入连接并在写入器错配时快速失败"
---

- 起因：Wave 3 Step B 现网执行 `scripts/enrich-empty-platform-facts.mts --execute` 时，LLM 抽取与向量计算正常跑通，但 `platform_shared.company_fact` 写入为 0 行；根因是 `scripts/enrich-empty-platform-facts.mts:347` 构造 `PostgresEntityGraphRepository` 仅传单参（缺第 2 参 `writer`），导致每次写入均抛出 `ADR003_PLATFORM_WRITER_REQUIRED`，且被 `apps/api/src/shared-facts/enrich-empty-platform-facts.ts:420` 静默吞入 `errorCount`。
- 改动：
  - `scripts/enrich-empty-platform-facts.mts`：新增并导出 `createCliEntityGraphRepository(db, mode)`，在 `--execute` 模式传入 `(db, db)`、在 `--dry-run` 模式传入 `(db, undefined)`（维持只读 fail-closed），并在顶层异常捕获中输出脱敏后的失败原因。同步审计确认 `import-bulk-registry-dump.mts`、`backfill-platform-entity-graph.mts`、`embed-platform-entity-graph.mts` 与 `shared-facts-hook.ts` 均无同类单参漏传问题。
  - `apps/api/src/shared-facts/postgres-entity-graph.repository.ts` 与 `apps/api/src/shared-facts/enrich-empty-platform-facts.ts`：新增 `assertWriterConfigured()` 预检与 `isFatalPlatformEnrichError()` / `formatSafeEnrichErrorReason()` 辅助函数；在 `--execute` 入口及并发工作循环中遇到 `ADR003_PLATFORM_WRITER_REQUIRED` 或 PostgreSQL `42501`/`25006` 权限/只读错误时立即中断全部工作协程并抛出，杜绝无写入空烧 LLM/向量费用；对单域名非致命错误改为记录脱敏诊断日志并继续处理后续企业。
  - `apps/api/src/shared-facts/enrich-empty-platform-facts.spec.ts`：补充回归测试覆盖 CLI 工厂函数 `execute`/`dry-run` 双模式行为、缺写入器预检零调用快速失败、循环内写入错误快速失败与非致命错误脱敏日志。
- 测试：完成 `tsc -p tsconfig.build.json --noEmit`、`enrich-empty-platform-facts.spec.ts` 与全部 `apps/api/src/shared-facts/*.spec.ts` 单测，以及 G9/G16/G17、`execution-authority-policy.mjs`、`governance-changelog-fragments.mjs`、`governance-document-drift.spec.mjs`、`pnpm docs:verify` 与 `gitleaks` 本地检查。
- 未做：本 PR 仅修复共享库补全 CLI 及其辅助模块（不改动 API/Worker 运行时镜像）；现网 `--execute` 补全与 Wave 3 Run 6 试点由运维在合入主线后通过独立工作树执行验证。
