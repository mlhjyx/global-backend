# Backend 当前架构

本页说明引擎现行的运行结构、核心模块、数据隔离、出网控制、事件交付和定时任务。产品边界与合规红线见 [产品范围](../product-scope.md)。

## 顶层运行形态

引擎采用模块化单体架构，API、客户 Temporal Worker 和 Outbox Relay 共用 PostgreSQL，但各自维护运行租约和数据库连接权限。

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
       外部数据源 · Crawl4AI · SearXNG · Docling · new-api
```

## 核心模块与业务流

- **建档与卖方知识**：[company](../../apps/api/src/company/) 与 [seller-knowledge](../../apps/api/src/seller-knowledge/) 负责企业档案、官网理解、卖方文档解析和事实审批（Claim）。
- **目标画像与查询计划**：[icp](../../apps/api/src/icp/) 管理 ICP 版本、评估规则、回测和查询计划。
- **寻源、判定与线索**：[discovery](../../apps/api/src/discovery/)、[discovery/judgment](../../apps/api/src/discovery/judgment/) 和 [lead](../../apps/api/src/lead/) 负责多源发现、公司身份归一、字段证据留存、资格判定、六维评分（`additive-6dim-v3`）和人工采纳。
- **联系人补强与触达避让**：[enrichment](../../apps/api/src/enrichment/) 负责联系人查找与邮箱核验；[outreach](../../apps/api/src/outreach/) 为 SaaS 提供发送前的联系资格查询、禁联检查、全局抑制写入与退信回写。
- **信号、制裁与度量**：[signals](../../apps/api/src/signals/) 与 [intent](../../apps/api/src/intent/) 维护企业意向信号（支持公开源采一次、按租户投影多次）；[sanctions](../../apps/api/src/sanctions/) 负责制裁名单刷新、新鲜度门与筛查；[measurement](../../apps/api/src/measurement/) 提供只读度量查询和汇总逻辑。
- **执行技术限额**：[execution-limits](../../apps/api/src/execution-limits/) 统一管理单次任务公司数上限、查询数上限、模型输出与超时上限、每日调用配额、Redis 限流和控制类错误分类。

### 核心对象状态机

- `CompanyProfile`：`DRAFT → ENRICHING → REVIEW → ACTIVE`
- `Claim`：`INGESTED → EXTRACTED → NEEDS_REVIEW → APPROVED → EXPIRED | REVOKED`
- `ICP`：`DRAFT → HYPOTHESIS → VALIDATING → ACTIVE → SUPERSEDED | ARCHIVED`
- `QueryPlan`：`DRAFT → READY → EXECUTED | SUPERSEDED`
- `DiscoveryRun`：`RUNNING → DONE | PARTIAL | FAILED | CANCELLED`
- `Lead`：`DISCOVERED → EVALUATING → NEEDS_REVIEW | QUALIFIED | REJECTED | SUPPRESSED → EXPIRED`（`CONTACTED` / `CONVERTED` 只接受 SaaS 结果回写，不由引擎自行推进）
- `ContactPoint`：`UNVERIFIED → VALID | RISKY | INVALID → STALE | REVOKED`

## 数据平面与最小权限

- **租户数据平面**：所有租户表带 `workspace_id`，启用 `ENABLE + FORCE ROW LEVEL SECURITY`。应用层通过 `app_user` 连接并在事务内设置 `app.current_workspace_id` 访问；`canonical_company` 是工作空间内的公司投影，不是跨租户全局主档。
- **平台共享参考平面**：`canonical_taxonomy`、`data_provider`、`source_policy` 及 `platform_shared` 企业公开事实按平台目录维护，[权限迁移](../../packages/db/prisma/migrations/20261126020000_revoke_app_user_platform_table_writes/migration.sql) 已收回 `app_user` 对指定平台表的写权限，平台目录由独立属主连接或专用写入角色初始化与更新。
- **个人数据加密与存储**：具名联系人、联系点与渠道联系人字段按租户派生密钥做列级加密和盲索引，见 [PII v2 迁移](../../packages/db/prisma/migrations/20261126093000_pii_crypto_v2_blind_keys/migration.sql) 与 [渠道 PII 加密迁移](../../packages/db/prisma/migrations/20261126100000_encrypt_source_channel_record_pii/migration.sql)。抓取页面、HTTP 响应等大体积产物存入 MinIO 专用桶，规则见 [通用操作产物存储](../backend/generic-operation-artifact-storage.md)。

## 出网约束

业务对外部数据源和目标网站的访问统一经 [ToolBroker](../../apps/api/src/tools/) 和 `source_policy` 放行，强制执行 SSRF 防护、逐跳 DNS 解析与 IP 校验、请求超时、响应体积上限和幂等控制。

少数基础能力不经 ToolBroker，但各自走独立受控入口：`robots.txt` 与 DNS 查询、本地 `new-api` 模型网关、签名的 Outbox Webhook 推送，以及受官方端点白名单约束的 [制裁名单刷新](../backend/sanctions-operator-refresh.md)。

### S6 和页面事实提取的读页契约

服务端调用 `readAdmittedPage(url, admit, options)`。调用方负责在 `admit` 中核验本次授权、来源策略和 robots。普通请求跟随同 origin 的跳转，也可经独立准入访问默认端口的同站裸域/`www` 别名或由 HTTP 升级至 HTTPS；每一跳重新解析公网 IP，跨 origin 不复用连接。`exactUrl` 禁止跳转。规范 URL 保留实际响应路径与查询，去掉片段。缓存命中时结果和 `page` 都带 `canonicalUrl`。[接口与封闭原因码](../../apps/api/src/adapters/http-first-fetch.ts)

| kind | 含义与消费方式 |
|---|---|
| `page` | `page.markdown` 和内容指纹来自已准入页面。传 `evidenceBlocks: true` 可取得四类证据块。会员链接使用 `inspectDocument(document, canonicalUrl, hintFor)` 读取同一响应的 DOM，此模式跳过文本缓存。`hintFor(anchor)` 只返回 `sourceUrl` 和 `targetUrl`，跟随外链须发起新的准入。 |
| `empty` | `no_evidence`、`unsupported_type` 或 `not_found`。404/410 带源状态码。明确 JS 壳且缺证据时才带 `renderReason: "js_shell_missing_evidence"`。 |
| `denied` | 原因包括 `robots`、`policy`、`http_denied`、`waf`、`egress_blocked`、`redirect_scope` 或 `invalid_url`。停止该目标，非法输入的 `canonicalUrl` 为 `null`。 |
| `error` | `timeout`、`network`、`upstream_5xx` 或 `http_status`。保留已有草稿和名录游标，按上层预算决定退避；源站返回 HTTP 状态时附 `status`。 |

需要预读四类证据或接入名录时，参见[官网证据块与建档首稿](../backend/page-evidence-and-home-draft.md)。
| `cancelled` | 调用方已撤销，停止后继读取。 |

渲染使用经过鉴权的 `/engine/v2/crawl`，旧镜像缺少此路径时请求失败。浏览器执行 JavaScript，主文档仅限核准种子 URL。同 origin 的必要 GET 资源须通过有效 robots 规则和钉扎代理；跨 origin、后续文档导航、iframe、WebSocket 及重定向子请求被拦截。声明 Crawl-delay 的站点仅开放已经过节流的种子读取。HTML 和 Markdown 使用同一份经过状态与最终 URL 检查的页面。引擎租户缓存承担跨请求的正文复用。[客户端](../../apps/api/src/adapters/web-crawler.ts) · [渲染网络准入](../../infra/crawl4ai/render_network.py)

### 名录页回执与 robots 退避

Worker 设置 `DIRECTORY_PAGE_RECEIPTS_ENABLED=1` 才启用。按工作区、run、冻结查询序号、执行尝试和页序号写入 `directory_page_attempt`。回执 JSON 记录脱敏入口和实际页面、页标识、robots 决策及来源、取页状态和原因、正文长度、抽取和拒收数、返回数、最终停止点，以及 Raw 提交后的接收、拒收、隔离和重复数。未提交 Raw 时 `raw` 为 `null`。批准名录的固定入口可显示路径，其他地址只显示 origin，任意查询参数和路径只用于计算页标识。既有结果捕获继续按原合同读写。

回执沿用诊断的租户事务和定期清理。表以复合外键关联同租户 run，强制 RLS。整空间清理在删除 run 前显式删除页回执，并写入本表的清理计数。保留期取来源许可与 14 天的较短值，无法定位来源时保留 1 天。查询时使用 `app_user`，先在只读事务内设置 `app.current_workspace_id`，再按 `run_id, query_ordinal` 查 `directory_page_attempt`，按 `captured_at, attempt_id, page_ordinal` 排序。进程在写回前中止时，该次未提交回执不可查。

规则使用适用的 GlobalBot 组，缺失时回落到 `*`，以匹配模式的字节长度决定优先级。个别无法解析的行跳过。401、403、407、451 或明文禁止会阻止正文，其他确认不存在可用规则的 4xx 沿用无规则处理。408、429、5xx、读规则超时、网络或无法解析的响应推迟该 origin，包含首页。下次符合条件的采集在 `retryAt` 到期后重查。Redis 以服务端时间维护退避期限和连续失败次数，较短期限不能覆盖较长的有效期限。`Retry-After` 超过 1 小时记为 `retry_after_limit`，本次放弃读正文，后续只在冷却结束后重新查规则。Redis 与同域租约共用现有 RateLimitStore。目录正文、规则探测、跳转和渲染使用 Broker 的来源准入与限频，应用来源间隔和 Crawl-delay。目录渲染仅取已批准主文档。

| 配置 | 默认值 |
|---|---:|
| `DIRECTORY_ROBOTS_TEMPORARY_TTL_MS` | 60,000 ms，连续暂时故障按 1、5、15 倍退避 |
| `DIRECTORY_ROBOTS_RATE_LIMIT_TTL_MS` | 300,000 ms，429 取配置与 Retry-After 的较长值 |
| `DIRECTORY_ROBOTS_NO_RULES_TTL_MS` | 600,000 ms |
| `DIRECTORY_ROBOTS_ACCESS_DENIED_TTL_MS` | 3,600,000 ms |

配置值接受 1,000 到 3,600,000 ms。成功规则缓存 1 小时。单次查询的执行尝试最多保存 128 条页回执。关闭开关恢复原读页调用路径，已保存的诊断按到期时间继续清除。

### 公网抓取中间证书补全与受限 AIA

公网网页抓取（`public-http-pool.ts`、`guarded-http.ts`）与 Crawl4AI 渲染代理（`infra/crawl4ai/render_network.py`）使用离线生成的 CCADB 公开中间 CA 证书包补全源站漏发的商业中间证书，不放宽根证书、主机名或有效期校验，绝不设置全局 `NODE_EXTRA_CA_CERTS`，也不影响 PostgreSQL、Redis 与内部 mTLS 连接。

- **信任根与运行时防过期**：Node 侧仅信任运行镜像内置根证书，并在 API / Worker 启动时预热校验证书包（缺失或哈希不符直接阻断启动），按包内最早到期时间或每 24 小时自动重建上下文剔除过期中间证书；Crawl4AI 侧严格保持 `certifi` 根集合不变，在镜像构建、容器启动及运行期均自动剔除过期中间证书。
- **固定月度更新节奏**：每月（每 30 天）在钉死的运行镜像 Node 中执行 `scripts/update-ccadb-intermediates.mts`（联动 CCADB 全部/吊销/收录根三份报表与 Mozilla OneCRL，存档源快照并用 `--now` 固定构建时间），通过常规 PR 审合随镜像发版，不在运行容器内联网热拉 CSV。
- **受限 AIA 兜底与关闭步骤**：离线包未命中且仅报缺签发者错误时，默认启用 1 层受限 AIA 拉取（商业 CA 闭合白名单、公网单播 IP 钉扎、64 KiB、独立 3 秒预算、验签到受信任根、零 PII 计数日志 `[tls-aia]`）。如需关闭 AIA 退化为纯离线证书包：在宿主 `.secrets/backend-runtime.env` 中设置 `TLS_AIA_FETCH_ENABLED=false`，随后重启 `api` 与 `worker` 服务即可生效。

### 静态 403 第二档浏览器身份兜底（默认关闭）

针对 `robots.txt` 明确放行但仅因 UA/请求头静态黑名单返回 403 的公开企业官网，第二档兜底（`crawl-tier2-fallback.ts`、`crawl-tier2-store.ts`）可在**默认关闭**的前提下受控启用，沿用同一受控 HTTP 栈（`requestPublicHttp`，公网单播 IP 钉扎、严格 TLS 与离线 CCADB/AIA，不篡改 TLS 指纹、不引入伪装浏览器），并以独立短连接（`disableConnectionPool` / `agent: false`）发出标准桌面浏览器导航头（同注册域 HTTPS 跳转保留非凭据导航头，跨站或 HTTP 跳转及敏感头一律剥离）。

- **硬开关与 Fail-Closed**：仅当环境变量 `CRAWL_BROWSER_IDENTITY_FALLBACK_ENABLED=true`（或 `1`）且 Redis 急停键 `crawl:tier2:kill_switch` 为空时才准入；未设置、设为 `false`、Redis 不可达/超时或急停键非空时一律 Fail-Closed，零浏览器身份请求。每次拿到全局并发槽之后、真正发包之前（含第 1 页、第 2 页、同站跳转每一跳及第二档期间未缓存 `/robots.txt`）均再读一次急停键；`crawl:tier2:kill_switch` 的**任何非空值（包括 `0`、`false`）都视为急停生效，解除只能用 `DEL crawl:tier2:kill_switch`**。
- **三条件同时满足方可准入**：① 诚实 `GlobalBot/1.0` 仅限首页 `/` 或短语种根路径（如 `/en/`、`/de-de/`，严禁带业务子路径或查询串）严格返回 `403` 且归类为 `STATIC_403`；② `/robots.txt` 明确返回非 HTML `200` 或 `404`/`410`，且同时放行 `*` 与 `GlobalBot`（含 `GlobalBot/*`；403/5xx/超时/`homepageOnly`/挑战 robots 一律停手）；③ 响应头与正文零 JS 挑战、验证码或登录墙特征（按类别全量拦截所有第三方验证码脚本域/API（reCAPTCHA v2/v3/Enterprise、hCaptcha、Turnstile、GeeTest、Arkose、FriendlyCaptcha、MTCaptcha、Tencent/Aliyun/AWS WAF Captcha 等）、常见反爬服务商（CF、DDoS-Guard、AWS WAF、Imperva、DataDome、Vercel、Kasada、PerimeterX、Shape/F5、Sucuri、Radware、Qrator、StormWall、Bunny Shield 等）及「脚本写 Cookie 后刷新/自跳」模式；429 绝不换身份）。同时必须通过工作空间 `suppression_record`、`source_policy`、非中国同行与排除名单（含 `CRAWL_TIER2_EXCLUDED_DOMAINS` 与 ICP `peer_exclusions.excluded_domains`）。
- **硬上限、物理请求限流口径与 Redis 键**：
  - 同可注册域 7 天最多 1 次：`crawl:tier2:domain:<registrableDomain>`（二次被拦立即延至 14 天，并同步写回 `web_origins` 为 `HTTP_BLOCKED / tier2_secondary_blocked` 14 天；成功救回写 `HTTP_BLOCKED / tier2_rescued_403` 7 天，防止 L2 继续用 `GlobalBot/1.0` 扫子页）。
  - 单次最多 2 页（首页 + 首页 HTML 发现的最多 1 个同站 `contact` / `impressum` 页，不盲猜不深爬）；第二档抓回的页面与正常页面共用同一抽取和渠道合并入口（自动覆盖 #1360 统一抽取器与后续字段演进）。
  - **同域间隔与跳转上限**：诚实首页返回 403 后，先等待 `max(5s, robots.crawlDelayMs)` 并接入同一套跨进程共享域间隔时钟（`reserveRobotsDelay` / `respectDomainDelay`）再发第二档第 1 页；跳转每一跳与第 2 页同样遵守 `max(5s, robots.crawlDelayMs)`。第二档跟随同站跳转硬帽最多 **2 跳**（单页最多 3 次物理请求），超 2 跳立即停止，第 1 页超跳按未拿到处理且不发第 2 页。
  - **限流口径（按物理请求计）**：全局并发 `≤ 2`、全局速率 `≤ 0.2 RPS`（Redis 桶 `tier2.browser_http`）与每日上限均**按物理请求计**（包含第 1/2 页、同站跳转的每一跳以及第二档期间触发的未缓存 `/robots.txt` 物理请求，不按逻辑页计）；每日双硬帽为最多 `200` 个独立域（`crawl:tier2:daily:<UTC YYYY-MM-DD>`）且最多 `400` 次物理请求（`crawl:tier2:daily_requests:<UTC YYYY-MM-DD>`），任一先到即停。
  - 自动熔断状态键：`crawl:tier2:kill_switch`、`crawl:tier2:health:seq`、`crawl:tier2:health:baseline:{all,major_waf}:{order,status}`、`crawl:tier2:health:window:{all,major_waf}:{order,status}`、`crawl:tier2:health:live_revisit:{order,status}`、`crawl:tier2:stats:domains`。
- **零 PII 审计日志**：统一输出 `[crawl-tier2-audit]`，仅含 18 个结构化字段（`event`、`registrableDomain`、`workspaceId`、`runId`、`honestStatus`、`wafVendorHint`、`robotsBasis`、`crawlDelayMs`、`pageSlot`、`pageRole`、`httpStatus`、`outcome`、`yieldedCompanyChannelCount`、`yieldedNamedContactCount`、`cooldownDays`、`egressBaselineBlockRate`、`egressWindowBlockRate`、`tier2SecondaryBlockRate`），零正文、零邮箱、零人名、零带参路径。
- **四条停手线**：
  - **停手线 1（自动写急停键）**：基线与滑动窗口仅统计常规诚实 `GlobalBot/1.0` 访问**此前未被判拦截**站点的首跳结果（此前已是 `HTTP_BLOCKED`、正在等隔时重试或符合第二档三条件的候选站均不进分子也不进分母；此前已确认 `LIVE` 的站复访新变拦截仍照常统计）。近 100 个去重域名滚动窗口拦截率在全量官网池或主流 WAF 池（`cloudflare`/`akamai`/`cloudfront`/`azure`）较启用前 `≥200` 域基线（冷启动参考锚点 R3 `5.20%`）恶化超过 `+1.0` 个百分点，或此前 `LIVE` 站复访新变 `HTTP_BLOCKED` 达到 `≥ 3%` 且 `≥ 3` 家 → 自动写入 `crawl:tier2:kill_switch` 并告警。金丝雀关闭后再重新打开时，建议先 `DEL crawl:tier2:health:window:* crawl:tier2:health:live_revisit:*` 清理上次残留窗口，并确保统计样本来自有代表性的正常流量。
  - **停手线 2（自动写急停键）**：第二档累计尝试 `≥ 20` 个去重域名后，二次被封率（第 1 页或第 2 页任一跳遇 401/403/407/429/451、挑战、验证码、登录墙或空壳）超过 `50%` → 自动写入 `crawl:tier2:kill_switch` 并告警。
  - **停手线 3（金丝雀有效收益下限，人工复盘）**：补抓金丝雀或累计跑满 `200` 个符合三条件的制造业被拦站后，若真正产出有效联系方式或实质企业字段增量的公司折算全样本净新增率 `< 0.5%`（或 200 站中有效联系增量 `< 10` 家），保持默认关闭，不再申请转常开。核查命令：`grep -F '[crawl-tier2-audit]' <worker日志> | sed 's/^.*\[crawl-tier2-audit\] //' | jq -s 'map(select(.event=="page_fetched")) | group_by(.registrableDomain) | map({domain: .[0].registrableDomain, channels: (map(.yieldedCompanyChannelCount)|max), named: (map(.yieldedNamedContactCount)|max)}) | {domains: length, yielded: (map(select(.channels>0 or .named>0))|length)}'`。
  - **停手线 4（外部投诉零容忍，人工复盘）**：收到任何 `1` 起站方滥用通知（abuse notice）、法务函或机房告警，立即执行下方毫秒级关闭，并将对应域名在 `source_policy` 中置为 `review_status = 'SUSPENDED'`。
- **三种关闭方法（均可在 1 分钟内止血）**：
  1. **毫秒级无重启急停（首选）**：向 `global-redis` 写入 `SET crawl:tier2:kill_switch manual_stop`（或附带日期与原因字符串），在跑的 API、Worker 与重抓 CLI 在下一次准入或拿槽发包前立即停用第二档；任何非空值（含 `0`/`false`）均生效，复盘确认前不得 `DEL`，解除只能执行 `DEL crawl:tier2:kill_switch`。
  2. **环境变量持久化关闭**：将宿主 `.secrets/backend-runtime.env` 中的 `CRAWL_BROWSER_IDENTITY_FALLBACK_ENABLED` 设为 `false`（或移除），按 RUNBOOK 在无在飞 run 窗口重建 `api` 与 `worker` 容器。
  3. **单站永久豁免 / 定向排除**：将特定域名写入数据库 `source_policy`（`review_status = 'SUSPENDED'`），所有工具立即零出网阻断；也可按需追加 `CRAWL_TIER2_EXCLUDED_DOMAINS` 或写入对应 ICP 的 `peer_exclusions.excluded_domains` / 工作空间 `suppression_record`。

## 事件交付与 `LeadQualifiedPackage`

Outbox 事件的路由以 [event-registry.ts](../../apps/api/src/relay/event-registry.ts) 为唯一真值：

- **内部命令**（如 `CompanyProfileCreated`、`DiscoveryRunRequested`、`QualifyRequested`、`LeadRejudgeRequested`、`SellerDocumentCleanupRequested`、`PersonalArtifactCleanupRequested`、`WebsiteWatchRegisterRequested`、`WebsiteBlockedRetryScheduled`）：由 Relay 幂等拉起对应的客户 Temporal 工作流，不对外交付。
- **集成事件**（如 `LeadQualified`、`LeadsScored`、`CandidateBatchCompleted`、`DiscoveryRunCompleted`、`ICPActivated`、`ClaimApproved` / `Revoked` / `Expired`、`KnowledgeConflictDetected`、`SellerDocumentCleanupCompleted`、`CampaignPlanJobFailed`、`SanctionsListStale`）：写入 `outbox_delivery`，供 SaaS 通过 `GET /events` 拉取并 `POST /events/ack` 确认；配置 `SAAS_WEBHOOK_URL` 和 `SAAS_WEBHOOK_SECRET` 后还会通过 [Webhook 通道](../../packages/contracts/events/WEBHOOK.md) 签名推送。
- **未登记或未分类事件**：Fail-closed，直接停靠（park）并告警，不会静默丢失。

人工采纳线索时，引擎生成不可变的 `LeadQualifiedPackage`：当前生产者写 [v2 schema](../../packages/contracts/events/payloads/lead-qualified.v2.schema.json)，Relay 同时保留 [v1 schema](../../packages/contracts/events/payloads/lead-qualified.v1.schema.json) 校验兼容。事件里的 `contact_refs` 只含联系人引用和职务元数据，姓名与邮箱明文需经受权接口另查；`contact_refs` 非空时事件隐私分级为 `RESTRICTED`，为空时为 `CONFIDENTIAL`（见 [lead-qualified-snapshot.ts](../../apps/api/src/lead/lead-qualified-snapshot.ts)）。

Relay 默认按单写者运行；如部署多副本，需先确认数据库支持并按 [outbox-retry-guard.ts](../../apps/api/src/relay/outbox-retry-guard.ts) 启用 `OUTBOX_RELAY_ADVISORY_LOCK_ENABLED`（默认关闭）。

## 周期任务调度

引擎的平台 Worker 已退役，客户侧周期任务由 API 进程内的 [SweepSchedulerService](../../apps/api/src/temporal/sweep-scheduler.service.ts) 驱动：按周期分桶生成 `workflowId`，通过 `StartWorkflowExecution` + `REJECT_DUPLICATE` 交给客户 Temporal Worker 执行，天然防叠跑。当前托管 8 类周期任务：

- `measurement-rollup` 每天汇总最近一个已结束的 UTC 业务日，并刷新对应周表。可用 `MEASUREMENT_ROLLUP_ENABLED=off` 单独暂停。
- `external-intent-sweep`（默认 6h）
- `raw-retention-sweep`（默认 24h）
- `sanctions-refresh`（默认 24h）
- `discovery-stale-run-sweep`（默认 10m）
- `seller-document-pending-cleanup`（默认 1h）
- `contact-reverify-sweep`（默认 24h，可通过 `CONTACT_REVERIFY_SWEEP_ENABLED=off` 单独暂停）
- `contact-weekly-report`（默认 168h）

`backlog-sweep` 缺少平台预算授权绑定，已从周期调度移除。启动日志记录 `EXECUTION_BUDGET_PLATFORM_AUTHORITY_REQUIRED`，活动仍保留预算检查。

如需临时关闭全部周期调度，可设置 `SWEEP_SCHEDULER_ENABLED=off`。

## 运行制品与就绪检查

API 与客户 Worker 共用同一份不可变 OCI 镜像，编排定义见 [infra/backend-runtime.compose.yml](../../infra/backend-runtime.compose.yml)。构建回执把源码提交、镜像、产物清单、SBOM、Prisma schema 和迁移版本绑定在一起。

API、客户 Worker 和 Relay 各自向 `runtime_process_lease` 写心跳租约；`/api/v1/health/ready`（见 [runtime-readiness.service.ts](../../apps/api/src/health/runtime-readiness.service.ts)）统一核对迁移版本、制品一致、Worker 与 Relay 租约、Temporal、PostgreSQL、Redis、MinIO、模型网关和 JWKS。依赖失效时，Worker 按 [worker-shutdown-policy.ts](../../apps/api/src/runtime/worker-shutdown-policy.ts) 停止取活并有界排空。

镜像发布与宿主切换见 [CI 与镜像发布](../backend/ci-merge-automation.md)，开发期单工作空间源码调试 Worker 见 [开发快速通道](../backend/dev-fast-lane.md)，原生 Temporal 配置见 [客户 Temporal 运维](../../infra/temporal-platform/runbook.md)。

### 个人级合规精简（2026-12-07）

联系人与公司级个人擦除流程（`DeletionRequested` / `DeletionCompleted` / `deletion_binding_review`）、GDPR Art.14 通知排期与 LIA 记录、`suppression_record.type = 'contact_key'` 按人屏蔽以及平台级个人墓碑写入（`erasePlatformContacts`）已移除。`trade_fair` 的 `source_entity_contact` 收录与 `CONTACT_CHANGED` 变更检测保持原样，彻底解耦 `put_source_entity_contact_v1` 对 `platform_contact_tombstone` / `platform_contact_erasure_key` 的数据库依赖留待后续前向迁移评估。`deletionWorkflow` 仅继续处理内部卖家文档清理（`SellerDocumentCleanupRequested` / `subjectType = 'seller_document'`）。

本空间 `email` / `phone` / `whatsapp` 禁联改为只拦发信和联系（下游事件 `LeadQualified` / `LeadQualifiedContactsRefreshed`、线索卡片 `channelSummary` 和作战 CSV 可触达列均排除已禁联渠道），不再阻止收录、物化、验证与详情展示，详情读接口返回当前空间的禁联状态（原因、操作人、时间、是否允许撤回），周报与作战 CSV 状态列按原因区分中文标签；其中客户 JWT 端点仅可写入 `recipient_request`（「对方要求不再联系」，支持软撤回 `revoked_at` / `revoked_by`），`unsubscribe_link` / `unsubscribe` / `complaint` 仅经服务令牌端点或系统回调写入（`LEGAL`，不可撤回且元数据不可改）。平台表 `outreach_global_suppression` 读侧仅过滤硬退信（`hard_bounce` / `bounce`），历史非硬退信行保留原状且不再跨空间拦截；SMTP 硬退信仅在增强状态码属于永久邮箱不存在类（`5.1.1` / `5.1.2` / `5.1.3` / `5.1.6` / `5.1.10`）时写平台表，策略拒收（`5.7.x`）与邮箱满等只写本空间；旧全局接口 `/outreach/dnc/suppress` 在兼容过渡期内对非硬退信确认收到但不写平台表，待 `gain-saas` 切换至 `/outreach/dnc/workspace/suppress-service` 后再单独收窄。公司级 `domain` / `company_name` 禁联保持原行为不变；历史旧表暂保留结构，待后续单独迁移清理。

### 英国发信口径简化与全市场 catch-all 送达控量（2026-12-07）

发信端移除「英国（`GB`/`UK`）需确认收件方为有限公司（`Ltd`/`Limited`/`PLC`/`LLP`）才放行、个体户或法人形式未知禁发」的分叉判定，英国统一按 B2B 合法利益标记为 `GB:B2B_LI+ART14`（`LEGITIMATE_INTEREST_STRICT`），不再校验公司法人后缀。`CATCH_ALL_RISKY` 邮箱在所有非强制同意市场统一按送达风险控量：引擎 `/outreach/contact-eligibility` 默认 `CATCH_ALL_SEND_MODE=LIMITED`、评分阈值 `≥40`、建议单收件域每日 `1` 封 / 单信箱每日 `5` 封（env 可调或置 `OFF` 停发），由 `gain-saas` 发送控制面叠加执行收件域/信箱每日上限与既有 3% 退信熔断；德国、奥地利、瑞士、加拿大、阿联酋、沙特等需事先同意的法域以及退订、禁联规则保持原样。
