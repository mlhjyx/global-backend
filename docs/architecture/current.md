# Backend 当前架构

本页说明引擎现行的运行结构、核心模块、数据隔离、出网控制、事件交付和定时任务。产品边界与合规红线见 [产品范围](../product-scope.md)。

## 顶层运行形态

[服务编排](../../infra/backend-runtime.compose.yml)中的 API、客户 Worker 和 Relay 共用数据库，各自维护[进程租约](../../apps/api/src/runtime/runtime-process-lease.ts)和连接权限。

```text
GainOS SaaS（界面 / 登录 / 发信 / 商机）
       │ 用户 JWT（JWKS 验签）+ REST        ▲ 集成事件（拉取 + ACK / 可选 Webhook）
       ▼                                    │
NestJS API（apps/api）  ◀─────────  Outbox Relay & SweepScheduler
       │ 业务状态与 Outbox                     │ StartWorkflowExecution
       ▼                                    ▼
PostgreSQL（pgvector + FORCE RLS）   原生 Temporal（default 命名空间）
       ▲                                    │
       └────────── 客户 Temporal Worker ◀───┘
                         │
          ToolBroker / execution-limits / ModelGateway
                         │
       外部数据源 · Crawl4AI · SearXNG · new-api
```

## 核心模块与业务流

[公司档案](../../apps/api/src/company/)和[卖方知识](../../apps/api/src/seller-knowledge/)（含受限管理端资料份数接口 [document-limits.controller.ts](../../apps/api/src/seller-knowledge/document-limits.controller.ts)）支持[目标画像](../../apps/api/src/icp/)。[寻源](../../apps/api/src/discovery/)保留证据（流式准入与进度见 [discovery-admission.controller.ts](../../apps/api/src/discovery/discovery-admission.controller.ts) 与 [streaming-progress.controller.ts](../../apps/api/src/discovery/streaming/streaming-progress.controller.ts)），经[资格判定](../../apps/api/src/discovery/judgment/)形成[线索](../../apps/api/src/lead/)。人工采纳后才交付 SaaS。[联系人核验](../../apps/api/src/enrichment/)与[发送前资格检查](../../apps/api/src/outreach/)分开执行。

公开[意向信号](../../apps/api/src/intent/)可按租户投影。跨流程核对[制裁筛查](../../apps/api/src/sanctions/)、[执行限额](../../apps/api/src/execution-limits/)和[度量](../../apps/api/src/measurement/)。

### 核心对象状态机

状态枚举和存储字段见 [Prisma 模型](../../packages/db/prisma/schema.prisma)。允许哪些状态转换由[查询计划](../../apps/api/src/icp/icp.service.ts)、[调查](../../apps/api/src/discovery/discovery.service.ts)和[线索](../../apps/api/src/lead/)的操作决定。联系与成交结果由 SaaS 回写，不由引擎推断。

## 数据平面与最小权限

- [租户表](../../packages/db/prisma/schema.prisma)按工作空间隔离并强制 RLS。`app_user` 在事务内设置 `app.current_workspace_id`。共享公开事实时仍须在各工作空间分别建立公司投影。
- **平台共享参考平面**：`canonical_taxonomy`、`data_provider`、`source_policy` 及 `platform_shared` 企业公开事实按平台目录维护，[权限迁移](../../packages/db/prisma/migrations/20261126020000_revoke_app_user_platform_table_writes/migration.sql) 已收回 `app_user` 对指定平台表的写权限，平台目录由独立属主连接或专用写入角色初始化与更新。
- 具名联系人、联系点与渠道联系人按租户派生密钥加密并建立盲索引，见 [PII v2](../../packages/db/prisma/migrations/20261126093000_pii_crypto_v2_blind_keys/migration.sql) 与[渠道加密迁移](../../packages/db/prisma/migrations/20261126100000_encrypt_source_channel_record_pii/migration.sql)。抓取页面及响应的存储权限与清理见[操作产物存储](../backend/generic-operation-artifact-storage.md)。

## 出网约束

业务对外部数据源和目标网站的访问统一经 [ToolBroker](../../apps/api/src/tools/) 和 `source_policy` 放行，强制执行 SSRF 防护、逐跳 DNS 解析与 IP 校验、请求超时、响应体积上限和幂等控制。

少数基础能力不经 ToolBroker，但各自走独立受控入口：`robots.txt` 与 DNS 查询、本地 `new-api` 模型网关、签名的 Outbox Webhook 推送，以及受官方端点白名单约束的 [制裁名单刷新](../backend/sanctions-operator-refresh.md)。

### S6 和页面事实提取的读页契约

调用 [readAdmittedPage](../../apps/api/src/adapters/http-first-fetch.ts) 时，调用方在 `admit` 中核对本次授权、来源策略和 robots。每次跳转重新解析公网 IP。同站裸域与 `www` 别名、HTTP 升级至 HTTPS 仍须独立准入，跨 origin 不复用连接。`exactUrl` 禁止跳转。页面上的链接只提供线索，跟随外链需重新准入。

结果和原因码见同文件的 `AdmittedPageResult`。空结果保留无证据状态，拒绝时停止该目标，撤销后停止后继读取。遇到错误保留已有草稿和名录游标，按上层预算退避。只有明确的 JavaScript 空壳且缺证据时才考虑渲染。证据提取见[官网证据块与建档首稿](../backend/page-evidence-and-home-draft.md)。

[渲染客户端](../../apps/api/src/adapters/web-crawler.ts)调用经鉴权的 `/engine/v2/crawl`，旧镜像缺接口时请求失败。[渲染网络准入](../../infra/crawl4ai/render_network.py)只允许核准的种子文档。同源必要资源须通过 robots 校验与钉扎代理。禁止跨源资源、后续导航、iframe、WebSocket 和重定向子请求。声明 Crawl-delay 的站点只读已节流的种子。HTML 和 Markdown 必须来自同一份经状态和最终地址校验的页面。

### 名录页回执与 robots 退避

在 Worker 设置 `DIRECTORY_PAGE_RECEIPTS_ENABLED=1` 启用[页回执](../../apps/api/src/discovery/directory-page-receipts.ts)。批准的固定入口可显示路径，其余地址只显示 origin。查询参数和其他路径仅用于计算页标识。回执不替代 Raw 提交结果，缺少回执也不能证明未尝试读取。

按[回执表与租户策略](../../packages/db/prisma/migrations/20261206140000_directory_page_attempt/migration.sql)排查时，用 `app_user` 在只读事务内设置 `app.current_workspace_id`，按运行和查询序号定位各次尝试。回执按[来源许可与诊断保留期](../../apps/api/src/discovery/discovery-provider-result-diagnostics.ts)中的较短期限清除，关闭开关不延长保留期。整空间清理先删除回执，再删除运行。

[robots 策略](../../apps/api/src/adapters/directory-robots-policy.ts)区分明确禁止、无规则与暂时不可用。明确禁止时停止，暂时故障或限流时推迟整个 origin，包括首页。冷却结束后先重查规则。Redis 维护共享退避期限，短期限不能覆盖较长的有效期限。规则探测、正文、跳转和渲染均受来源准入与限频约束，遵守 Crawl-delay。

### 公网抓取中间证书补全与受限 AIA

公网网页抓取（`public-http-pool.ts`、`guarded-http.ts`）与 Crawl4AI 渲染代理（`infra/crawl4ai/render_network.py`）使用离线生成的 CCADB 公开中间 CA 证书包补全源站漏发的商业中间证书，不放宽根证书、主机名或有效期校验，绝不设置全局 `NODE_EXTRA_CA_CERTS`，也不影响 PostgreSQL、Redis 与内部 mTLS 连接。

- **信任根与运行时防过期**：Node 侧仅信任运行镜像内置根证书，并在 API / Worker 启动时预热校验证书包（缺失或哈希不符直接阻断启动），按包内最早到期时间或每 24 小时自动重建上下文剔除过期中间证书；Crawl4AI 侧严格保持 `certifi` 根集合不变，在镜像构建、容器启动及运行期均自动剔除过期中间证书。
- **固定月度更新节奏**：每月（每 30 天）在钉死的运行镜像 Node 中执行 `scripts/update-ccadb-intermediates.mts`（联动 CCADB 全部/吊销/收录根三份报表与 Mozilla OneCRL，存档源快照并用 `--now` 固定构建时间），通过常规 PR 审合随镜像发版，不在运行容器内联网热拉 CSV。
- **受限 AIA 兜底与关闭步骤**：离线包未命中且仅报缺签发者错误时，默认启用 1 层受限 AIA 拉取（商业 CA 闭合白名单、公网单播 IP 钉扎、64 KiB、独立 3 秒预算、验签到受信任根、零 PII 计数日志 `[tls-aia]`）。如需关闭 AIA 退化为纯离线证书包：在宿主 `.secrets/backend-runtime.env` 中设置 `TLS_AIA_FETCH_ENABLED=false`，随后重启 `api` 与 `worker` 服务即可生效。

### 静态 403 第二档浏览器身份兜底（默认关闭）

[第二档抓取](../../apps/api/src/adapters/crawl-tier2-fallback.ts)仅用于 robots 明确允许、常规首页请求被静态请求头规则拒绝的公开企业官网。沿用受控 HTTP 栈与证书校验，不改 TLS 指纹。跨站或降级至 HTTP 时剥离导航头，敏感头始终剥离。

- **启用前**须显式设置 `CRAWL_BROWSER_IDENTITY_FALLBACK_ENABLED=true`。Redis 失联、超时或急停键非空时停止。每次取得并发槽后、物理请求发出前再次核对急停键。
- **准入范围**仅限首页或短语种根路径，无查询串，常规请求判为 `STATIC_403`。robots 须明确允许通配组和 GlobalBot，或确认规则文件不存在。遇到挑战、验证码、登录墙、限流或规则不可用时停止。工作空间禁联、来源策略、中国同行和排除名单检查仍生效。
- **每次只读**首页和从首页发现的一个同站联系页或法律声明页。每跳遵守同域间隔和 Crawl-delay。并发、速率、每日独立域数和物理请求数分别受限，跳转与未缓存的 robots 请求也计数。二次被拦时延长冷却，成功后也暂停后续普通子页抓取。详见[限额、冷却和熔断](../../apps/api/src/execution-limits/crawl-tier2-store.ts)。
- **审计日志** `[crawl-tier2-audit]` 只记录结构化诊断，不含正文、邮箱、人名或带参路径。
- **停手条件**
  - **自动急停**监控常规请求的拦截率、此前正常站点复访时新增的拦截及第二档二次被封率。触线即写入急停键并告警。复核时分开检查基线、滑动窗口和复访记录，确保采样代表正常流量。已被拦截、等待重试或进入第二档候选的站点不计入常规首跳基线。重新启用前核对上次遗留的窗口，具体阈值和键见[熔断实现](../../apps/api/src/execution-limits/crawl-tier2-store.ts)。
  - 完成补抓金丝雀试验，或累计处理 `200` 个符合准入条件的制造业被拦站后，**人工复盘收益**。若真正产出有效联系方式或实质企业字段增量的公司折算全样本净新增率 `< 0.5%`（或 200 站中有效联系增量 `< 10` 家），保持默认关闭，不再申请转常开。核查命令：`grep -F '[crawl-tier2-audit]' <worker日志> | sed 's/^.*\[crawl-tier2-audit\] //' | jq -s 'map(select(.event=="page_fetched")) | group_by(.registrableDomain) | map({domain: .[0].registrableDomain, channels: (map(.yieldedCompanyChannelCount)|max), named: (map(.yieldedNamedContactCount)|max)}) | {domains: length, yielded: (map(select(.channels>0 or .named>0))|length)}'`。
  - 收到任何站方滥用通知、法务函或机房告警，**立即按下方步骤急停**，并将对应域名在 `source_policy` 中置为 `review_status = SUSPENDED`。
- **关闭方法**
  1. 优先**无重启急停**。向 `global-redis` 写入 `SET crawl:tier2:kill_switch manual_stop`（或附带日期与原因字符串），运行中的 API、Worker 与重抓 CLI 在下一次准入或发包前停用第二档。任何非空值（含 `0`/`false`）均生效，复盘确认前不得 `DEL`，解除只能执行 `DEL crawl:tier2:kill_switch`。
  2. **持久关闭**时将宿主 `.secrets/backend-runtime.env` 中的 `CRAWL_BROWSER_IDENTITY_FALLBACK_ENABLED` 设为 `false`（或移除），按 RUNBOOK 在无在飞 run 窗口重建 `api` 与 `worker` 容器。
  3. **定向排除单站**时将特定域名写入数据库 `source_policy`（`review_status = 'SUSPENDED'`），阻止工具访问。也可按需追加 `CRAWL_TIER2_EXCLUDED_DOMAINS` 或写入对应 ICP 的 `peer_exclusions.excluded_domains` / 工作空间 `suppression_record`。

## 事件交付与 `LeadQualifiedPackage`

[事件注册表](../../apps/api/src/relay/event-registry.ts)决定 Outbox 事件的去向。内部命令由 Relay 幂等启动客户 Temporal 工作流，不对外交付。未登记或未分类的事件停靠并告警。

集成事件写入 `outbox_delivery`。SaaS 通过 `GET /events` 拉取并以 `POST /events/ack` 确认。配置 `SAAS_WEBHOOK_URL` 和 `SAAS_WEBHOOK_SECRET` 后还会通过 [Webhook](../../packages/contracts/events/WEBHOOK.md) 签名推送。

人工采纳线索时，引擎生成不可变的 `LeadQualifiedPackage`：当前生产者写 [v2 schema](../../packages/contracts/events/payloads/lead-qualified.v2.schema.json)，Relay 同时保留 [v1 schema](../../packages/contracts/events/payloads/lead-qualified.v1.schema.json) 校验兼容。事件里的 `contact_refs` 只含联系人引用和职务元数据，姓名与邮箱明文需经受权接口另查；`contact_refs` 非空时事件隐私分级为 `RESTRICTED`，为空时为 `CONFIDENTIAL`（见 [lead-qualified-snapshot.ts](../../apps/api/src/lead/lead-qualified-snapshot.ts)）。

Relay 默认按单写者运行；如部署多副本，需先确认数据库支持并按 [outbox-retry-guard.ts](../../apps/api/src/relay/outbox-retry-guard.ts) 启用 `OUTBOX_RELAY_ADVISORY_LOCK_ENABLED`（默认关闭）。

## 周期任务调度

API 按周期生成工作流 ID，通过 `REJECT_DUPLICATE` 防止同一周期重复启动，由客户 Temporal Worker 执行。平台 Worker 已退役。任务与周期见 [SweepSchedulerService 的 CUSTOMER_SWEEPS](../../apps/api/src/temporal/sweep-scheduler.service.ts)。

[度量汇总](../metrics/rollup-workflow.md)处理最近一个已结束的 UTC 业务日并刷新周表，可用 `MEASUREMENT_ROLLUP_ENABLED=off` 暂停。[联系点复验](../../apps/api/src/temporal/contact-reverify.activities.ts)可用 `CONTACT_REVERIFY_SWEEP_ENABLED=off` 单独暂停。

`backlog-sweep`、`external-intent-sweep` 和 `contact-weekly-report` 已移出 API 周期调度。`sanctions-refresh` 默认关闭，须将 `SANCTIONS_REFRESH_ENABLED` 显式设为 `1`、`true`、`on` 或 `yes` 才会派发，见[制裁名单刷新](../backend/sanctions-operator-refresh.md)。

周期环境变量未设置或仅含空白时使用默认周期。设为 `off`、`false`、`0` 或 `no` 会跳过对应任务。其他非法值也会跳过派发，并按任务和配置值各记录一次告警。

客户 Worker 已注销 `externalIntentSweepWorkflow`、`contactWeeklyReportWorkflow`、`backlogSweepWorkflow`、`domainResolutionWorkflow` 和 `recallAuditWorkflow`。合入前，运维须在所有受影响的 Temporal 命名空间停用残留 Schedule 和其他触发入口，并在旧 Worker 上排空这五类工作流的在途执行。联系人工程周报和召回审计仍可通过[周报脚本](../../apps/api/scripts/contact-weekly-report.mts)和[召回审计脚本](../../scripts/frames/recall-audit.mjs)生成。

如需临时关闭全部周期调度，可设置 `SWEEP_SCHEDULER_ENABLED=off`。

## 运行制品与就绪检查

API 与客户 Worker 共用同一份不可变 OCI 镜像，编排定义见 [infra/backend-runtime.compose.yml](../../infra/backend-runtime.compose.yml)。构建回执把源码提交、镜像、产物清单、SBOM、Prisma schema 和迁移版本绑定在一起。

API、客户 Worker 和 Relay 各自向 `runtime_process_lease` 写心跳租约；`/api/v1/health/ready`（见 [runtime-readiness.service.ts](../../apps/api/src/health/runtime-readiness.service.ts)）统一核对迁移版本、制品一致、Worker 与 Relay 租约、Temporal、PostgreSQL、Redis、MinIO、模型网关和 JWKS。依赖失效时，Worker 按 [worker-shutdown-policy.ts](../../apps/api/src/runtime/worker-shutdown-policy.ts) 停止取活并有界排空。

在役必需组件全部为 `ok` 时，就绪接口返回 HTTP 200。任一在役必需组件为 `failed` 或 `not_proven` 时返回 HTTP 503，并给出该组件的原因码。退役字段标记为 `retired`，仅供兼容读回。

镜像发布与宿主切换见 [CI 与镜像发布](../backend/ci-merge-automation.md)，开发期单工作空间源码调试 Worker 见 [开发快速通道](../backend/dev-fast-lane.md)，原生 Temporal 配置见 [客户 Temporal 运维](../../infra/temporal-platform/runbook.md)。

### 个人级合规精简（2026-12-07）

联系人与公司级个人擦除流程（`DeletionRequested` / `DeletionCompleted` / `deletion_binding_review`）、GDPR Art.14 通知排期与 LIA 记录、`suppression_record.type = 'contact_key'` 按人屏蔽以及平台级个人墓碑写入（`erasePlatformContacts`）已移除。`trade_fair` 的 `source_entity_contact` 收录与 `CONTACT_CHANGED` 变更检测保持原样，彻底解耦 `put_source_entity_contact_v1` 对 `platform_contact_tombstone` / `platform_contact_erasure_key` 的数据库依赖留待后续前向迁移评估。`deletionWorkflow` 仅继续处理内部卖家文档清理（`SellerDocumentCleanupRequested` / `subjectType = 'seller_document'`）。

本空间 `email` / `phone` / `whatsapp` 禁联改为只拦发信和联系（下游事件 `LeadQualified` / `LeadQualifiedContactsRefreshed`、线索卡片 `channelSummary` 和作战 CSV 可触达列均排除已禁联渠道），不再阻止收录、物化、验证与详情展示，详情读接口返回当前空间的禁联状态（原因、操作人、时间、是否允许撤回），周报与作战 CSV 状态列按原因区分中文标签；其中客户 JWT 端点仅可写入 `recipient_request`（「对方要求不再联系」，支持软撤回 `revoked_at` / `revoked_by`），`unsubscribe_link` / `unsubscribe` / `complaint` 仅经服务令牌端点或系统回调写入（`LEGAL`，不可撤回且元数据不可改）。平台表 `outreach_global_suppression` 读侧仅过滤硬退信（`hard_bounce` / `bounce`），历史非硬退信行保留原状且不再跨空间拦截；SMTP 硬退信仅在增强状态码属于永久邮箱不存在类（`5.1.1` / `5.1.2` / `5.1.3` / `5.1.6` / `5.1.10`）时写平台表，策略拒收（`5.7.x`）与邮箱满等只写本空间；旧全局接口 `/outreach/dnc/suppress` 在兼容过渡期内对非硬退信确认收到但不写平台表；`gain-saas` 现行代码已切换至 `/outreach/dnc/workspace/suppress-service`，待确认全部历史调用方下线后再单独收窄。公司级 `domain` / `company_name` 禁联保持原行为不变；历史旧表暂保留结构，待后续单独迁移清理。

### 邮件资格与送达风险（2026-12-15）

发信前按[市场规则解析器](../../apps/api/src/skills/packs/runtime-pack-resolver.ts)核对目标市场，详见[市场专用规则](../../apps/api/src/skills/packs/markets/tier1-global-markets.ts)与[缺省策略](../../apps/api/src/skills/packs/markets/tier0-iso3166-baseline.ts)。[官网联系建议](../../apps/api/src/lead/suggested-contact-path.ts)只提示入口和送达核验状态，不授予发信权限。

[联系资格服务](../../apps/api/src/outreach/contact-eligibility.service.ts)检查邮箱状态、图片来源待核标记及通配邮箱风险。发送端还须检查退订、禁联、每日上限和退信熔断。
