---
date: 2026-11-29
pr:
title: "fix(discovery): 修复 Wave 2 真实数据试点暴露的 9 项稳定化与召回质量缺陷"
---

- 起因：Wave 1+2 真实数据现网试点暴露了多处运行期与召回质量缺口：异步 L2 在父 run 进入 `DONE`/`PARTIAL` 后被 `run.status='RUNNING'` 过滤导致邮箱富化与验真静默空跑；薄摘要或 WAF 拦截页热缓存误放行 `skipCrawl=true` 并回写污染共享实体图谱；`deepseek-flash` 上游返回 `deepseek-v4.1-flash` 触发身份失配；`DOMException` getter 触发 Temporal 失败序列化误脱敏且单页目录超时中断整轮 L0；成本记账沿用 `$0.01` 地板夸大且旁路 LLM 花费未接入单租户硬熔断与 `cachedInputTokens`；L0 共享池产品标签严格等值匹配且向量未回填；4 处 Wave 2 `ioredis` 冷启动竞态；以及异步 L2 消耗 `weak` 线索、LinkedIn 联系人职级部门缺失、案例页第三方发言人混入、短缩写公司名误撞和 WAF 空抓取未降级 Crawl4AI、PgBouncer 跨端口校验误拒。
- 改动：
  - **P0-1 异步 L2 解锁**：`streaming-contact-enrichment.ts` 放宽父 run 状态查询至 `['RUNNING', 'DONE', 'PARTIAL']`，保持拒绝 `FAILED`/`CANCELLED`。
  - **P0-2 薄/WAF 占位热缓存门控与回写净化**：新增 `shared-facts/website-summary-hygiene.ts`（含 `isWafOrStubWebsiteSummary` 覆盖多语种 Cloudflare/WAF/维护/数据库报错占位页，不误伤正常 O&M 业务摘要，及 `isFactCompleteForSkipCrawl` 要求 `hot` + `>=80` 字符非占位摘要 + `tradeRole !== 'unknown'`），接入 `lookupL1PreFetch`、`rankSharedPoolCandidates`、`entity-graph-model.ts`、`trust-tier-merge.ts` 与 `green-company-fact.ts`。
  - **P0-3 模型身份别名**：`model-identity.ts` 为 `deepseek-flash` 新增经复核的 `deepseek-v4.1-flash` (`openai-chat-completions`) 别名，不改动 L1 `gpt-6-luna` 默认模型路由。
  - **P0-4 `DOMException` 安全序列化与目录页超时隔离**：`execution-control-error.ts` 与 `diagnostic-failure-converter.ts` 在保留宿主品牌校验、子类/伪造原型/恶意自有 getter fail-closed 基础上安全读取原生 `DOMException.prototype` 的 `name`/`message`；`DirectoryDiscoveryProvider.extractList` 隔离单页 `ProviderOutputUnresolvedError`（非控制面原因）与超时错误，不中断同批次其余名录页。
  - **P1-1 成本遥测、硬熔断与缓存 token 透传**：`ai-trace.sink.ts` 切换至 `microusdFromTokens`（消除 `$0.01` 地板虚高）；`router-model-gateway-bypass.ts` 与 `router-model-gateway.ts` 在成功与已计费失败路径均透传 `cachedInputTokens`，并以 `usage.costUsd` 或 `microusdFromTokens` 回退把 LLM 真实消耗写入 `TenantDailyCostBreaker`/`TenantHardCostBreaker`。
  - **P1-2 L0 共享池混合召回与 1024 维向量**：新增 `entity-graph-recall-matching.ts`，将 `postgres-entity-graph.repository.ts` 与 `entity-graph-inmemory.repository.ts` 的 `productTags` 严格等值升级为词元/子串 + `search_text` + 向量余弦相似度混合召回；`streaming-l0-shared-recall.ts` 接线 `buyer_spec.target_roles` 与可选查询向量；`shared-facts-hook.ts` 与 `worker.ts` 接入非阻塞异步 1024 维写入；新增幂等 CLI `scripts/embed-platform-entity-graph.mts`（默认 `--dry-run`，支持 `--execute` 与 `--cleanse-stubs`）。
  - **P1-3 修复 4 处 `ioredis` 冷启动竞态**：`tenant-hard-cost-breaker.ts`、`crawl-singleflight.ts`、`fit-icp-cache.ts`、`shared-facts-hook.ts` 创建客户端时立即发起 `.connect()` 并让首个命令等待初始建连完成，消除 `Stream isn't writeable`。
  - **P1-4 异步 L2 `match`-only、联系人质量与 WAF Crawl4AI 兜底**：`discovery.streaming.workflow.ts` 通过 `patched('streaming-l2-match-only-v1')` 将新运行异步 L2 默认收敛为仅 `match`；`buying-committee.ts` / `social-presence.provider.ts` / `decision-maker.provider.ts` / `contact-discovery-core.ts` 确定性补全 `department`/`seniority`/`buyingRole`/`isTargetRole`；`task-registry.ts` / `contact-extraction.ts` / `contact-quality-filter.ts` 拦截第三方客户证言人物；`social-role-lexicon.ts` / `social-attribution.ts` 对 `<=4` 字符缩写公司名（如 `EWS`）强制词边界与域名/全称/法人形态佐证；`raw-http-extractor.ts` 在 `raw_http` 返回空内容或 WAF 占位页时触发有界 `crawl4ai.render` 兜底。
  - **P1-5 PgBouncer 跨端口放行**：`scoped-database-principal.ts` 允许同主机同库的 `APP_DATABASE_URL` (`pgbouncer=true` 非 5432 端口) 与直连 `:5432` 角色 URL 共存，其余主机/库/非池化端口失配仍 fail-closed。
- 测试：仅本地单测、类型检查与静态治理快门通过（`@global/contracts` 构建、`@global/api` `tsc -p tsconfig.build.json --noEmit`、覆盖全部 9 项修复的 35 个 Vitest 测试套件及新增 `wave2-pilot-hotfix.spec.ts`、G9/G16/G17/`governance-workflow-constants`/`execution-authority-policy`/`governance-changelog-fragments`/`governance-document-drift`/`pnpm docs:verify`/`gitleaks`）。
- 未做：尚未推送远端、尚未构建部署镜像或重启现网容器、尚未在现网执行 `scripts/embed-platform-entity-graph.mts --execute --cleanse-stubs` 与试点复测。
