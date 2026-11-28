---
date: 2026-11-28
pr:
title: Fix intent-sweep crawl4ai scope, multilingual decision-maker roles, enrichment quota circuit breaker, and embeddings/L1 safeguards
---

- 起因：现网诊断发现多项波次一阻塞项：`intent-sweep` 调 `crawl4ai.render` 因缺 `transientResultScope` 被阻断并遗留 120 条 `RUNNING` 僵尸抓取行；`externalIntentSweepWorkflow` 在最小权限 `global-worker` 上因 `expireStaleSignals` 缺 `platformWriter` 每 6 小时崩溃；`seller_document` 重试耗尽仍滞留 `queued`；德国买家 `Impressum` 法定高管未归入目标决策角色导致 `(0 target-role)`；Hunter/Prospeo HTTP 429 配额耗尽按短限流持续撞墙；官网原文公示同域邮箱未作为独立第一证源参与双正验真；`EmbeddingsClient` 缺少 `managed_api` 的 `dimensions` 参数透传与启动自检；单公司 L1 缺乏硬超时；Prompt Cache 命中 token 未入 `ModelUsage` 与 `ai_trace.meta`。
- 改动：
  - 新增 `platform_intent_watch` 瞬态作用域并接入 `crawl4ai.render` 与 `intent.activities`；`WebsiteWatchService` 失败自动将 `source_fetch` 标 `FAILED` 并在 `purgeStaleEvents` 回收超 30 分钟的 `RUNNING` 僵尸行；`platform-worker` 的 `purgeStaleIntentEvents` 顺带翻转过期 `source_signal`。
  - `externalIntentSweepWorkflow` 仅对 `DOMAIN_ACK_PLATFORM_TRANSACTION_UNAVAILABLE` 做最小权限降级跳过 `expireStaleSignals` 并继续只读投影，保留活动层 fail-closed 不变；`RuntimeLeaseMaintenance` 权限跳过日志降级为 `debug`。
  - `sellerDocumentIngestWorkflow` 新增版本化补丁 `seller-document-finalize-exhausted-v1`，重试耗尽仍 `queued` 时调用 `finalizeExhaustedSellerDocument` 干净收口为 `failed_terminal`。
  - 扩充 `buying-committee.ts` 15+ 语种决策委员会职级词表与 `classifyContactBuyingRole`；`DecisionMakerProvider` 对 `Impressum` 法定高管标为 `decision_maker` 目标角色并剔除纯公司名脏职位；`discoverContactsCore` 查询当前 `ACTIVE` ICP 的卖家企业与 `BuyingCommitteeRole` 透传 `sellerCtx`。
  - 区分 Hunter/Prospeo HTTP 429 配额耗尽（`quota_exhausted`）与瞬时限流，配额耗尽立即触发 6 小时熔断冷却（`CIRCUIT_QUOTA_OPEN_MS`），Prospeo 重试上限提至 15s；`reverify-sweep` 将官网原文同域邮箱（`impressum`/`contact_page`/`homepage`，严禁 `pattern_guess`）纳入独立先验票。
  - `OpenAICompatibleProvider`、`ModelUsage`、`RouterModelGateway` 与 `AiTraceSink` 解析并透传 `cachedInputTokens` 至 `ai_trace.meta`；`EmbeddingsClient` 在 `managed_api` 下支持 `EMBEDDINGS_SEND_DIMENSIONS=true` 透传 `dimensions` 并增设 `OnModuleInit` 自检；`processStreamingL1Company` 增加单公司硬超时（`STREAMING_L1_COMPANY_TIMEOUT_MS`，默认 90s）到点干净收尾为 `skipped`。
- 测试：`pnpm --filter @global/api build` 全量编译通过；覆盖全部改动模块的 21 个 vitest 单测套件（含新增回归用例）及 `governance-changelog-fragments` / `governance-document-drift` / `docs:verify` / `gitleaks` 全绿。
- 未做：7 层平台实体图谱重构、L1 微批流式 AI 精筛与本地 Ollama 彻底退役留待波次二推进。
