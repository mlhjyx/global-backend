---
date: 2026-11-29
pr:
title: Wave 4 支柱 5 自适应数据源分配、查询覆盖防饱和、外联结果回流与 Run 6 四项实网尾项修复
---

- 起因：Run 6 现网实测暴露 4 项影响有效邮箱转化与 L0/L1 完整度的尾项故障（`streaming-scraped-email-verification.ts` 对 `PrismaService` 已透明解密的邮箱再次调用 `decryptPii` 抛错并被静默跳过；Exa People 组合查询超过 300 字符触发 23 次 `SOCIAL_EXA_PEOPLE_INPUT_INVALID`；`model_web_search` 子域名证据与 `source-policy-scope.ts` 规则和 PostgreSQL `raw_source_policy_binding_v3` 不一致引发 `RAW_SOURCE_WRITER_POLICY_BINDING_INVALID`；薄摘要 `<80` 字符或 WAF 占位页产生的 `mismatch` 被写入 24 小时 `fit:icp:v1` 缓存）。同时需要落地 Wave 4 支柱 5（Thompson Sampling 数据源 Bandit、查询覆盖防饱和账本、`MemoryEpisodeConsumer` 启用接线与外联正向/成交信号回流 ICP 校准接口），且保持 L1 快档模型为 `gpt-6-luna`、成本统一按人民币（¥）口径展示、零 Prisma 迁移。
- 改动：
  1. 支柱 5.1（平台级零 PII 数据源 Thompson Sampling Bandit）：在 `source-yield-allocator.ts` 新增按 `(country, industryCode, sourceKey)` 分层的 Beta/Thompson Sampling 配额分配（85% 利用高回报源 + 15% 探索冷启动/低采样源，支持固定随机种子测试与安全上下限、故障率自动降权及人民币 ¥ 成本效率折算），并接入 `plan-query-sources.ts` 与 `icp.service.ts` 的 `QueryPlan` 生成；
  2. 支柱 5.2（查询覆盖账本与本地下钻）：新增 `query-coverage-ledger.ts`，复用现有查询回执与物化历史表及可选 Redis 快查（零 PII），对 `(workspaceId, icpId, normalizedQuery)` 计算饱和度，自动降权/跳过净新增递减的饱和词，并从 Wave 3 Market Pack 推荐未覆盖子区域/城市与本地化同义词；
  3. 支柱 5.3（`MemoryEpisodeConsumer` 接线与外联结果回流）：新增 `POST /api/v1/icps/outcomes/outreach`（`@RequireScopes('acquisition:review')`、零 PII、按 `eventId` 幂等），支持 `outreach_reply_positive` / `opportunity_created` / `opportunity_won` / `outreach_hard_bounce` 写入 `lead_outcome`、`icp_definition.companyAttributes` 校准权重、`icp_query_performance` EMA 与 `outbox_event`（`OutreachOutcomeRecorded`），同步更新 `fit-v3` 提示词注入与 `MemoryEpisodeConsumer` 消费逻辑及 `getStatus()` 状态查询（线上通过环境变量 `MEMORY_LAYER_V0_ENABLED=true` 与 `MEMORY_OUTBOX_DATABASE_URL` 启用）；
  4. Run 6 四项尾项修复：
     - 尾项 #1：`streaming-scraped-email-verification.ts` 查询补充 `type: true`，仅对 `enc:v1:`/`enc:v2:` 密文调用 `decryptPii`，避免二次解密误杀官网直抓邮箱，并统一按规范化邮箱生成日幂等 `requestHash`；
     - 尾项 #2：`social-presence.provider.ts` 新增 `compactExaPeopleQuery`，按词边界安全压缩至 `<= 300` 字符（优先保留公司名、域名及寻源/技术/高管核心角色词，避免截断词中或遗留未闭合引号/`OR`）；
     - 尾项 #3：`source-policy-scope.ts` 将 `public_web:company_site` 兜底对齐 PostgreSQL `raw_source_policy_binding_v3` 的 `hostname === ownDomain` 精确口径，`model-web-search.provider.ts` 优先取精确/`www.` 证据 URL 并将落库 `domain` 与主证据主机对齐；
     - 尾项 #4：`fit-icp-cache.ts` 与 `micro-batch-fit.ts` 识别 `<80` 字符未分类薄摘要与 WAF 占位页，拒绝缓存或复用其 `mismatch` 判词，并在缓存键中区分 `thin`/`rich` 摘要层级。
- 测试：
  - 新增并运行 `source-yield-allocator.spec.ts`、`plan-query-sources.spec.ts`、`query-coverage-ledger.spec.ts`、`memory.contracts.spec.ts`、`memory-episode.consumer.spec.ts`、`feedback-learning.service.spec.ts`、`icp.controller.spec.ts`、`fit-v3.spec.ts`、`streaming-scraped-email-verification.spec.ts`、`social-presence.provider.spec.ts`、`model-web-search.provider.spec.ts`、`raw-source-ingestion.spec.ts`、`fit-icp-cache.spec.ts`、`micro-batch-fit.spec.ts` 与 OpenAPI 描述/鉴权单测；
  - 运行 `tsc --noEmit -p tsconfig.build.json`、`pnpm api:build`、OpenAPI 导出与 `pnpm contracts:lint`、G9/G15/G16/G17、`execution-authority-policy.mjs`、`governance-changelog-fragments.mjs`、`governance-document-drift.spec.mjs`、`pnpm docs:verify`、`pnpm governance:verify`、`code-intelligence:check` 与 `gitleaks`。
- 未做：本 PR 尚未部署至线上环境，也尚未触发真实 Run 7 现网验真与 `MEMORY_LAYER_V0_ENABLED=true` 线上开关切换（待合并后按发布流程执行）；不改动 `apps/api/src/ops/**`、`apps/api/src/metrics/**`、`apps/api/src/health/**` 与 `gain-saas` 仓库。
