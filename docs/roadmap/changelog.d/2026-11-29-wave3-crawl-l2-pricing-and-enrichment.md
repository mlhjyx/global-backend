---
date: 2026-11-29
pr:
title: "feat(discovery,temporal,billing): 加固 SPA/Cookie 抓取、L2 并发监控验真、职位提取、模型计费校准与共享库补全 CLI"
---

- 起因：Run 5 现网试点暴露出 5 项质量、吞吐与成本口径问题：JS SPA 与欧盟 Cookie 横幅站点（`aboenergy.com`、`solarclarity.com`）抓成 26 字符空壳；异步 L2 串行/低并发耗时 ~33 分钟且 `watchesRegistered=0`、官网直抓邮箱未即时验真；团队页与 LinkedIn 摘要丢失职位（135/275）；静态 `$1/Mtok` 定价导致 `ai_trace` 账面成本虚高 25 倍；`platform_shared.company_fact` 存在 2,005/2,257 空摘要行。
- 改动：
  - Crawl4AI SPA 与多语种 Cookie 弹窗清洗：新增 `shared-facts/cookie-consent-hygiene.ts` 并在 `raw-html-parser.ts`、`raw-http-extractor.ts`、`web-crawler.ts`、`source-tools.ts` 中为 `< 80` 字符或 SPA 壳页面透传 `wait_until: 'networkidle'`、`remove_overlay_elements: true`、`remove_consent_popups: true`（不传被 Crawl4AI 0.9.5 拒绝的 `magic`），并在摘要提取和共享池入库前剥离多语种 CMP 文案。
  - 异步 L2 吞吐、自动监控纳管与直抓邮箱即时验真：在 `discovery.streaming-l2.workflow.ts` 与 `discovery.streaming.workflow.ts` 用 Temporal `patched('streaming-l2-parallel-and-watch-v1')` 将 L2 升级为 4 并发滑动窗口；新增零 PII 内部命令 `WebsiteWatchRegisterRequested`（`website-watch-enqueue.ts` + `website-watch-register-command.ts` + `outbox-relay.service.ts`）由持有 `execution_budget_platform_writer` 的 API 进程幂等建监控并回写 `watchesRegistered`；新增 `streaming-scraped-email-verification.ts` 在 L2 阶段对官网直抓邮箱结合 `official_website_published` 先验票即时验证。
  - 团队页 DOM 与 LinkedIn 摘要职位补全：新增 `team-context-title.ts` 保留 `<h1>..<h4>` 部门/管理层分组标题与卡片副标题，并在 `decision-maker-paths.ts`、`contact-extraction.ts`、`decision-maker.provider.ts` 与 `social-attribution.ts` 中解析 `Name - Title at Company` / `Name | Title | Company` / `Name · Title` 及摘要职位，自动映射 `department`/`seniority`/`buyingRole`/`isTargetRole`。
  - 网关模型真实计费校准：重构 `model-token-cost.ts` 接入严格校验的 `MODEL_TOKEN_COST_OVERRIDES_JSON`、`LLM_GATEWAY_COST_MULTIPLIER` 及对齐 `new-api`/`4router` 实际折后价的内置模型费率表，并在 `ai-trace.sink.ts`、`router-model-gateway.ts`、`router-model-gateway-bypass.ts`、`discovery-v3-model.ts` 透传模型名。
  - 共享企业池空摘要补全 CLI：新增 `shared-facts/enrich-empty-platform-facts.ts` 与 `scripts/enrich-empty-platform-facts.mts`（默认 `--dry-run`，支持 `--execute`、`--limit`、`--country`、`--concurrency`、`--max-cost-cny`、`--json`），以非 `app_user` 写入者回填 3 合 1 客观档案与 1024 维 `text-embedding-3-large` 向量并强制 ADR-003 零 PII 与 WAF/Cookie 拒绝。
- 测试：完成 `tsc -p tsconfig.build.json --noEmit`、受影响及新增 Vitest 单测套件（含 SPA/Cookie 清洗、4 并发滑动窗口与重放、outbox 自动建监控、直抓邮箱即时验证、DOM 标题与 LinkedIn 摘要解析、模型费率校准与覆盖校验、空摘要补全 CLI 干跑/执行/成本熔断/零 PII），以及 G9/G15/G16/G17、`execution-authority-policy`、`governance-changelog-fragments`、`governance-document-drift`、`pnpm docs:verify`、`pnpm governance:verify` 与 `gitleaks` 本地验证。
- 未做：本批次尚未部署至宿主机或执行现网 `--execute` 补全脚本，合入后随 Wave 3 发布窗口统一发版与现网试点验收。
