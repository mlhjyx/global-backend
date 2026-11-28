---
date: 2026-11-28
title: Upgrade platform_shared.company_fact to 7-layer entity graph with L0 recall and historical backfill
---

- 起因：落实 GainOS 波次 2 支柱 1（平台级七层全球企业资产图谱），把既有 ADR-003 `platform_shared.company_fact` 升级为零自然人 PII 的七层客观资产库，消除只按租户 `fitVerdict === 'match'` 存库的浪费，并补齐 L0 共享池防撞车召回与历史域名幂等清洗回灌能力。
- 改动：
  - 新增向后兼容迁移 `packages/db/prisma/migrations/20261128140000_platform_shared_entity_graph_v2/migration.sql`：在 `platform_shared.company_fact` 增量补齐七层字段（身份/集团与跨国注册号、规模、品牌与供应链信号、产品规格与认证、展会与动态摘要、语义分级角色邮箱桶/门户/封闭模板 `email_pattern`/最优抓取策略、制裁缓存/字段级可信分级/热温冷衰减/众包死链退信隔离/1024 维 HNSW 与 `pg_trgm` GIN 索引），同步升级物理 DB PII 防护触发器，维持 `app_user` 严格只读且不改 `pg_default_acl`。
  - 在 `apps/api/src/shared-facts/` 新增 `entity-graph-types.ts`、`entity-graph-model.ts`、`trust-tier-merge.ts`、`postgres-entity-graph.repository.ts` 与 `historical-backfill.ts`，实现零 PII 校验、非企业/停放/404 域名过滤、字段级 `T1 工商 > T2 官网 > T3 展会名录 > T4 搜索` 可信合并、众包死链/硬退信抑制及确定性 `factVersionHash`。
  - 新增 `apps/api/src/discovery/shared-pool-recall.ts`（导出 `SharedPoolRecallPort`、`SharedPoolRecallService`、`ObjectiveCompanyProfile` 等接口），基于 `platform_shared.company_fact` 与 HMAC `domain_cooldown_touch` 实现活跃/制裁清白/多条件与 1024 维向量召回、热温冷分级与多租户防撞车降权排序。
  - 升级 `apps/api/src/discovery/streaming/shared-facts-hook.ts` 支持全量在营企业无条件客观写回（不依赖租户 `fitVerdict === 'match'`，严格拦截 `imported_buyer`）、众包死链/退信上报与 `SharedPoolRecallPort` 召回，同时保持既有 v1 方法完全兼容。
  - 新增幂等历史回灌脚本 `scripts/backfill-platform-entity-graph.mts`（默认 `--dry-run`，显式 `--execute` 写库，严格排除 `imported_buyer` 并过 PII 守卫）。
- 测试：已在独立 worktree 跑通 `entity-graph.migration.spec.ts`、`entity-graph.spec.ts`、`shared-pool-recall.spec.ts`、`historical-backfill.spec.ts`、全部既有 `shared-facts` / `shared-facts-hook` / `channel-platform-writer` / `discovery.streaming.activities` 单测、`pnpm --filter @global/api typecheck`、G9 体量预算、G16 模块边界、G17 原生 SQL、`governance-changelog-fragments.mjs`、`governance-document-drift.spec.mjs`、`pnpm docs:verify` 与 `gitleaks`。
- 未做：尚未向现网 `global_dev` 执行迁移或运行历史回灌 `--execute`（须待 PR 合并、OCI 镜像构建并经 `gctl switch-backend --with-migrations` 统一发版后执行）；未跑真实 PostgreSQL 16 集成套件 `platform-shared-and-outbox-wakeup.postgres.spec.ts`（依赖隔离测试 PG 实例）。
