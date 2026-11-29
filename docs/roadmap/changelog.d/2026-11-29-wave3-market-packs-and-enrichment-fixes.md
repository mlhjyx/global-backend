---
date: 2026-11-29
pr:
title: Wave 3 全球 195 国声明式 Market Pack、五大运行时 PackResolver 接线、domain-resolver 去硬编码与 Run 5 邮箱富集双修复
---

- 起因：Run 5 现网实测暴露两项直接拖累有效邮箱转化的 P1 故障（MillionVerifier v3 `ok:ok` 无 `accept_all` 字段导致 11/15 真邮箱被误降为 `inconclusive`；Prospeo 客户端 `invalid_payload` 计入熔断导致 110 次 `circuit_open`）；同时 `domain-resolver.ts` 仍硬编码光伏词表与 13 国映射，且 Pack v1 缺少 `market` 槽位与五大运行时接线及冷门行业自动合成转正机制。
- 改动：
  1. 修复 `millionverifier.provider.ts` 对 v3 `result: "ok"`（无 `accept_all` 或 `accept_all: false`）映射为 `VALID / not_catch_all`，显式 `accept_all: true` 与 `result: "catch_all"` 继续保守判 `CATCH_ALL_RISKY`；
  2. 在 `enrich-contact-email.ts` 将客户端错误 `invalid_payload`（与 `provider_unconfigured` 并列）排除在 `applyCircuitOutcome` 失败计数之外，保留真实 5xx/429/timeout/配额耗尽熔断；
  3. 扩展 Pack v1 `market` 槽位与 `schemas/market.schema.json`，落地 Tier 0 全球 195 国 ISO-3166-1 alpha-2 基线与 Tier 1 Top-30 出口国声明式配置（语种、法定后缀、公示/团队页路径、税号正则、区号、D3 外联法域规则、本土采购决策委员会职位词表）及树状继承行业包目录；
  4. 清除 `domain-resolver.ts` 光伏关键词、行业目录与 13 国硬编码，改为经 `PackResolver` 动态解析，并把三轴 `PackResolver` 接入 ICP、QueryPlan、L1 Fit、L2 角色/公示页与 Outreach 五大运行时；
  5. 新增冷门行业 `DRAFT` 自动合成器（严格零 PII + schema 校验 + 父行业继承）与 Ops `DRAFT -> VERIFIED` 评测转正闸门及 `/packs/markets`、`/packs/industries/*` 运维接口（零 Prisma 迁移，同步更新 OpenAPI 契约）。
- 测试：
  - 新增并运行 `millionverifier.provider.spec.ts`、`enrich-contact-email.spec.ts`、`market-packs.spec.ts`、`runtime-pack-resolver.spec.ts`、`domain-resolver.spec.ts`、`packs.controller.spec.ts`、`pack-manifest.spec.ts`、`pack-resolver.spec.ts`、`builtin-packs.spec.ts`、`buying-committee.spec.ts`、`multi-channel-playbook.spec.ts`、`fit-v3.spec.ts`、`icp-three-layer.spec.ts`、`outreach-draft.spec.ts` 等全部单测与回归测试（含 CZ/AE/MX/KR/KE 与机械/包装/医疗非光伏场景）；
  - 运行 `tsc -p tsconfig.build.json --noEmit`、`pnpm api:build`、OpenAPI 重导出与 `pnpm contracts:lint`、G9 `check-file-budgets.mjs`、G16/G17、`execution-authority-policy.mjs`、`governance-changelog-fragments.mjs`、`governance-document-drift.spec.mjs`、`pnpm docs:verify` 与 `gitleaks`。
- 未做：本 PR 不含线上部署与实网 Run 6 复跑（待合并发布后另行现网验证）；不触碰 `apps/api/src/channels/**`（归属 Track 2）与 `gain-saas`（归属 SaaS Track）。
