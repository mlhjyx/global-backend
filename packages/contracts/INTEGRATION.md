# GainOS SaaS 接入指南

本文说明 `gain-saas` 服务端如何调用引擎完成获客链路、做发信前避让校验以及消费领域事件。接口字段、枚举和完整路径清单以 [OpenAPI](openapi/openapi.json) 为唯一真值，本地运行中可在 `/api/portal` 浏览调试。下文路径均省略 `/api/v1` 前缀。

## 单次运行和单份资料的受限读取

E04 的新增接口只接受 `saas-resource-reader` 专用身份，唯一作用域是 `resource:scoped:read`。每次请求由 SaaS 校验原始会话、有效任职、基础业务许可与逐项审批，签发最长 15 秒的 `employee-resource-read+jwt`。方法、路径、审批编号、用途和规范输入必须一致。运行读取不提供执行、恢复、停止或外发能力。

| 操作 | 读取范围 |
| --- | --- |
| `GET /employee-resources/{grantId}/run-summary` | 只统计本次正式受理、交付及当前获准客户的交集。未检查、失败、不确定、未授权与已证实为空分开表示 |
| `GET /employee-resources/{grantId}/document` | 单份合格资料的当前版本、种类、格式和大小 |
| `POST /employee-resources/{grantId}/evidence` | 限当前资料、用途和审批，检索可用原句或复核具体引用。禁止跨资料检索后过滤。该服务不调用模型 |
| `GET /employee-resources/{grantId}/content` | 校验原件的长度、实际字节摘要、当前版本和下载授权。返回完整字节，不签发存储地址 |
| `GET /employee-resources/{grantId}/page/{pageNumber}` | 仅提供当前 PDF 页码清单内唯一、摘要吻合的页图。压缩后摘要不符或缺页时拒绝 |

部署顺序为引擎先兼容原客户读取，导出同版本合同并固定 SaaS 客户端，再单独验收和批准启用。回查在内部双向 TLS 通道使用 `/api/internal/v1/employee-resource-authority`。按环境独立配置 `EMPLOYEE_RESOURCE_AUTHORITY_ENDPOINT`、`EMPLOYEE_RESOURCE_AUTHORITY_SERVER_NAME`、`EMPLOYEE_RESOURCE_AUTHORITY_CLIENT_CN`、`EMPLOYEE_RESOURCE_AUTHORITY_CA_FILE`、`EMPLOYEE_RESOURCE_AUTHORITY_CERT_FILE`、`EMPLOYEE_RESOURCE_AUTHORITY_KEY_FILE`。不得共用任务执行者或客户读取端的客户端证书。未就绪时不授权，不转向旧宽接口。

SaaS 在返回前再次核实原审批。下载的二进制响应头仅供服务端核验，禁止转发内部标识、摘要、存储路径或原文件名。回退时先关闭员工入口，排空在途请求并保留审批和审计。已经下载的副本无法远程收回。

## 企业档案和事实的授权

引擎通过 `AUTH_ROLE_SCOPE_MAP_JSON` 将可信 JWT 的角色映射为 scope。将以下两项追加到现有 `saas-admin` 数组，保留该角色和其他角色已有授权。引擎配置解析器拒绝把这两个 scope 授给其他角色。

| Scope | 覆盖的操作 |
| --- | --- |
| `profile:write:formal` | 建档、正式修改、软删、确认档案，写入注册引导事实，启动或重试会回填档案的官网理解，以及查看、批准、驳回档案修改建议。 |
| `claims:review:formal` | 批准、驳回、撤销事实，裁决事实冲突，以及软删作为事实依据的资料。 |

`saas-member` 沿用读取、画册上传和待审建议所需的 `acquisition:read`、`acquisition:write` 与 `acquisition:review`。成员可以提交 DRAFT 档案建议和手工或从资料提取的待审事实。档案建议批准时校验档案版本并在同一事务写入正式档案。若档案已经改过，重新提交建议后再审批。资料解析和确定性重算只生成待审事实。

旧版引擎会拒绝未知 scope。换版时，将新引擎镜像、档案建议迁移和管理员映射作为同一窗口处理，再启用 SaaS 建议入口。改映射前先保存原 `backend-runtime.env`。

引擎回退按工作区 RUNBOOK §2.4 执行。先撤回依赖新接口的 SaaS 版本，暂停新 run 准入。档案建议迁移 `20261206120000_company_profile_suggestions` 已入库时，直接接回旧镜像会触发 `MIGRATION_REVISION_MISMATCH`。

- 优先从引擎 `main` 做前向修复，保留已应用迁移、建议表及记录，恢复受影响接口的原授权。构建并验证迁移版本匹配的新镜像，换到不再要求新 scope 的版本后再移除管理员映射中的两项授权。
- 必须切回迁移前镜像时，按 RUNBOOK 停止 API 和 Worker，校验并恢复本次切换归档的 `global_dev-before-migrate.dump`，核对库内最新完成迁移及角色授权，使用变更前备份还原 `backend-runtime.env` 和 `runtime.compose.env`，再启动并核验旧版本就绪。恢复备份会丢失备份后的写入。SaaS 对接脚本的 `--rollback` 只用于旧 JWKS 切换归档，恢复本次 scope 配置应使用变更前保存的文件。


## 认证与调用边界

- **用户态请求**：由 `gain-saas` 后端代登录用户发起，请求头携带 `Authorization: Bearer <token>`。令牌由 SaaS 签发，引擎经用户 JWKS 验签并从声明中解出租户（`workspace`）与角色，请求体不传租户参数，跨租户资源统一返回 404。
- **服务间接口**：发信前的联系资格检查、全局禁联写入、退信回写和整工作空间清理等控制面端点，按各自控制器要求使用 `x-service-token` 或专用机器身份，不要暴露给浏览器端直接调用。
- **响应格式与异步语义**：通用信封和错误码见 [契约包说明](README.md)。建档理解、执行寻源、资格评分和存量重判都是异步操作，返回 `202` 只表示任务已受理，不代表业务已完成，前端和 BFF 需按详情接口轮询实际状态。

## 员工客户与联系人读取

以下 GET 只供 SaaS 服务端代当前员工读取。没有请求体。每次由 SaaS 重新检查原会话、企业、任职、责任和动作权限，签发单次调用使用的短票。引擎按本次授权核对工作空间内的线索、买方、画像、卖方和指定交付。SaaS 返回前再次核对当前权限和版本。

| 引擎接口 | 受限动作与返回范围 |
| --- | --- |
| `GET /employee-leads` | `query` 先过滤可见资源，再检索、统计线索和去重买方、按队列计数和分页。`detail` 只给单条摘要，有资料权才附可见交付引用。`legacy-handoff` 只给原跟进摘要和公司渠道、抑制及制裁判断。 |
| `GET /employee-leads/{leadId}/delivery` | `delivery` 限本人获准的单份交付，给公司信息、合规的公司邮箱或联系表单及去重后的公开职务。`company-check` 只复核公司渠道，不取个人候选。 |
| `GET /employee-leads/{leadId}/contacts` | `candidates` 限同一交付逐人获准的候选。`verify` 只复核原跟进绑定的一人和一个邮箱点。待核姓名为 null。SaaS 保留内部待核判断，对员工只返回人员编号、点编号、姓名和邮箱。 |
| `GET /employee-leads/{leadId}/avatars` | `avatars` 列出可见头像版本，`avatar` 读取本次签名指定的照片。 |

员工头像使用独立路由与签名动作。原联系人读取授权不能用于读取照片。仅在 API 和 SaaS 都开启 `CONTACT_AVATAR_ENABLED` 且 `CONTACT_AVATAR_EMPLOYEE_WORKSPACES` 明确列出该工作空间时启用。企业员工沿用 `employee.customer` 及本人客户、交付、个人联系人读取授权。旧工作台获分配成员使用专用 `legacy.assigned-avatar`。两种场景都要求本人当前负责、会话在职、联系人在有效交付中，客户共享与草稿权限均不能代替。空白或未审核姓名、无个人有效邮箱点、无合规授权或已禁联时不显示。

`avatars` 绑定同次交付的联系人集合，只投影已审核且仍有效的照片版本。`avatar` 只读签名中的 `contactId`、`contactPointId` 和 `avatarVersion`，每次读取均重新确认归属与本地限制。引擎向 SaaS 返回的邮箱仅供检查同意与禁联，不透传到浏览器。员工页面使用 `/api/employees/customers/{leadId}/contact-avatars` 返回的同源私有图片地址，图片请求不携带令牌参数。转交、停权、授权或版本失效后，旧地址不再提供图片。已显示内容在页面下次重新核权时清除。停用时先关闭 SaaS 员工入口，再关闭引擎授权，不改变管理员标错权限。

引擎用 `404 EMPLOYEE_LEAD_NOT_FOUND` 统一表示对象缺失或不可见，SaaS 对员工返回 `404 NOT_FOUND`。旧版引擎没有该路由时会给出通用 404，进入依赖不可用分支，返回 503。旧核验仅在确认业务拒绝时返回原有否定结果，缺路由不得把客户当作不存在。

仅 `query` 接受查询参数。必传十进制 `limit`（1 至 100），可选 `q`、`icpId`、`status`、`queue`。续页同时传上一页的 `nextAfterLeadId` 作为 `afterLeadId` 和原 `orderVersion`。`q` 去除首尾空格后为 1 至 100 个字符，只匹配可见公司名、域名和国家。重复、未知或非法参数返回 400。其余动作的对象来自已签声明，路径编号必须一致。

**身份与绑定。** 原发行方、受众和 JWKS 校验保持有效。RS256 头带 `kid` 和 `typ=employee-lead-read+jwt`，唯一角色 `saas-customer-reader` 与 `customer:scoped:read` 双向独占。声明包含用户 `sub`、工作空间、角色、独立 `jti`、整数秒 `iat`、`exp` 和 `employeeLeadRead`。有效期最多 15 秒，验签后的员工读取没有时钟宽限。受限声明绑定任职、非凭据会话编号、授权版本摘要、用途、动作、字段集、请求编号及摘要。单条读取另绑跟进及责任版本，交付读取再绑原资格事件、修订及本次联系人集合摘要。新企业用途为 `employee.customer`。只有既有普通成员本人草稿可使用 `legacy.assigned-draft` 的 `legacy-handoff`、`company-check`、`candidates`、`verify`。旧事件消费、运营、工作空间通用角色不能代读。

请求摘要是下列有序数组经 `JSON.stringify`、UTF-8 编码和 SHA-256 计算的小写十六进制值。路径含 `/api/v1` 前缀和实际编号，不含查询串。缺省值用 `null`，页长是数字。

```text
[1, action, "GET", pathname, q, icpId, status, queue, limit, afterLeadId, orderVersion]
```

**在线回查。** 引擎 API 在读取前通过独立双向 TLS 向 SaaS 的 `/api/internal/v1/employee-lead-authority` 发送 POST，只交验本次 `workspaceId`、`userId`、`exp` 和 `claim`。专用配置以 `EMPLOYEE_LEAD_AUTHORITY_` 为前缀，包含 `ENDPOINT`、`SERVER_NAME`、`CLIENT_CN`、`CA_FILE`、`CERT_FILE`、`KEY_FILE`。对端和端口固定，证书身份独立，不借用 worker。缺少配置时新读取关闭。客户端不跟随重定向、不重试，时限取票据剩余时间和 2 秒中的较小值，响应上限为 4 MiB。每次都核完整范围，不能使用历史缓存。

**响应和失败。** 成功只返回一个 `{data, meta}`，响应标记 `private, no-store`。SaaS 应逐项比对请求、动作、用途、任职、范围版本、有效期以及单条目标或列表排序版本。只投影获准字段，禁止把内部元数据、原始交付、证据、评分或历史联系人全集透传。日志和审计不写查询串、票据、姓名或邮箱。已核准的空范围和无合格候选可返回空列表。401 表示票据或会话失效，403 表示身份或动作被拒，404 统一表示对象不可见，409 要求重新读取。合同或绑定不符返回 502，回查失败、响应超限、依据不完整或审计失败返回 503，均不提供部分结果。

详情只在已核实原引用且引擎已确认存在更高的有效刷新时，才能省去落后的那份交付。内部 `meta.staleQualifiedLeadIds` 仅在这种情况下出现，列出被省去的不重复编号。SaaS 逐项验证其与返回交付按原顺序组成全部授权项，不将这些编号透传给员工。错绑、缺证、乱序冲突须拒绝。可见性 404 仅识别 `EMPLOYEE_LEAD_NOT_FOUND`，普通的路由缺失或未支持版本按服务不可用处理。

**兼容顺序。** 先使引擎识别专用合同并核对隔离样本，再切换 SaaS 员工读取，确认员工路径借用旧消费者的调用归零。保留合法事件消费。回退先关闭新入口并停用专用调用，不能退回宽权限查询。正式通道、角色映射和业务开通须分别核实。

## 获客主链调用顺序

| 阶段 | 主要入口与读回 | 说明 |
| --- | --- | --- |
| **1. 建档** | `POST /companies` 创建卖方档案；轮询 `GET /companies/{companyId}` 与 `GET /companies/{companyId}/understanding-preview`；审批事实 `GET /companies/{companyId}/claims`、`POST /claims/{claimId}/approve` 或 `reject`；确认 `POST /companies/{companyId}/confirm` | 理解失败时可用 `POST /companies/{companyId}/understanding/retry` 重试；卖方文档上传与检索走 `/companies/{companyId}/seller-documents/*` |
| **2. 画像** | `POST /companies/{companyId}/icps` 生成 ICP；`GET /icps/{icpId}`、`PATCH /icps/{icpId}` 修订；`POST /icps/{icpId}/backtests` 回测；`POST /icps/{icpId}/activate` 激活 | 激活新 ICP 会自动把旧 ACTIVE 版本置为 `SUPERSEDED` |
| **3. 计划** | `POST /icps/{icpId}/query-plans` 生成查询计划；`POST /query-plans/{planId}/confirm` 确认 | 仅针对当前启用的数据源生成查询；无可用数据源时返回 `409` |
| **4. 寻源** | `POST /query-plans/{planId}/execute` 启动发现；轮询 `GET /discovery-runs/{runId}`、`GET /discovery-runs/{runId}/streaming-progress`、`GET /discovery-runs/{runId}/result-view`；读取 `GET /canonical-companies` 与 `GET /canonical-companies/{id}` | 状态为 `RUNNING → DONE / PARTIAL / FAILED / CANCELLED`；发起新寻源前先确认同一计划没有在途运行 |
| **5. 资格判断** | `POST /icps/{icpId}/qualify` 触发评分；`GET /icps/{icpId}/lead-queues` 查各队列计数；`GET /leads` 与 `GET /leads/{leadId}` 查明细和评分依据 | 队列区分 `recommended`、`needs_review`、`rejected`、`suppressed`、`sanctions_hold`；人工复核走 `/judgment-reviews/*` |
| **6. 联系人补强** | `POST /canonical-companies/{id}/discover-contacts`、`POST /canonical-companies/{id}/enrich-contacts` 或 `POST /canonical-companies/{id}/guess-emails`；邮箱核验 `POST /contact-points/{pointId}/verify` | 发送前确认联系点状态为 `VALID`，`CATCH_ALL_RISKY` 经 `/outreach/contact-eligibility` 评分门槛后按全市场统一的送达风险控量放行（默认同收件域 1 封/天、单信箱 5 封/天，叠加 3% 退信熔断），`UNKNOWN` / `INVALID` 不放行 |
| **7. 人工采纳** | `POST /leads/{leadId}/accept` 采纳并触发 `LeadQualified` 事件；`POST /leads/{leadId}/reject` 拒绝；`GET /leads/{leadId}/package` 读取交付包 | 命中制裁暂扣的线索需先经 `POST /leads/{leadId}/sanctions-review` 复核；名单陈旧或索引未就绪时采纳返回 `409 SANCTIONS_LIST_STALE`，稍后重试；交付包 `sanctions.status` 是当前核验状态，`historical_clear` / `historical_false_positive` 只是采纳时的历史证据，不代表当前放行。跟进结果由 SaaS 出箱以 `outcome_dispatch` 服务主体经 `POST /icps/outcomes/outreach/v2` 回传（旧 v1 `POST /icps/outcomes/outreach` 已退役）；`POST /leads/{leadId}/outcomes` 用于线索级结果登记 |
| **8. 触达避让与退信** | 发送前调用 `POST /outreach/contact-eligibility` 与 `POST /outreach/dnc/check`；本空间退订和投诉写入 `POST /outreach/dnc/workspace/suppress-service`，平台硬退信写入 `POST /outreach/dnc/suppress`；投递退信回写 `POST /contact-points/{pointId}/bounce-events` | `contact-eligibility`、`dnc/workspace/suppress-service`、`dnc/suppress` 和 `bounce-events` 使用 `x-service-token`；`dnc/check` 需 Bearer 用户令牌与 `compliance:manage`。查询失败或不允许发送时，发送端保守拦截，同时核对 SaaS 自身的退订记录 |

运营与数据源状态查询入口包括 `GET /data-providers`、`/source-channels/*`、`GET /ops/provider-health`，工作空间整空间清理走内部接口 `POST /internal/workspaces/{id}/purge`。

### 寻源受理查询

SaaS 后台使用 `GET /query-plans/{planId}/execution-attempts/{attemptId}` 核对已经提交的 v4 受理。路径中的 `attemptId` 是原 POST 的实际有效键，请求头 `X-Execution-Request-SHA256` 传 64 位小写十六进制摘要。所有响应带 `Cache-Control: no-store`。

在引擎换版窗口，向现有 `AUTH_ROLE_SCOPE_MAP_JSON` 对象追加 `"saas-discovery-reconciler": ["acquisition:admission:read"]`，保留其余映射。引擎只接受两者互相独占。SaaS 使用当前引擎信任的 issuer、audience 和 RS256 JWKS，`sub` 固定为 `saas-discovery-reconciler`，`roles` 只包含该角色，工作空间声明为单个 UUID，并带有整数秒的 `iat` 和 `exp`，有效期最长 60 秒。该身份只可调用本 GET。回退时先停 SaaS 对本接口的调用，再还原映射和引擎版本。

- `200` 返回已提交的 run、任务引用及当前状态。`planId` 和 `attemptId` 为小写 UUID，`taskRef` 的两个 UUID 保留原 POST 大小写。SaaS 核对上述四个 UUID 时，先把响应和原请求中的对应值转成小写。摘要按原请求的大小写计算，核对时直接比对摘要。`completedAt` 可以为空。
- `404` 对未见、跨空间、不可见及没有有效任务引用的记录使用同一响应。404 是本次读取观察，原 POST 此时可能尚未提交。
- `409 DISCOVERY_ATTEMPT_REQUEST_CONFLICT` 表示本空间可见的任务绑定摘要不同，响应不含原记录。无法读取时返回 `503 DISCOVERY_ADMISSION_UNAVAILABLE`。远端 JWKS 拉取失败返回 `503 AUTH_VERIFICATION_UNAVAILABLE`，JWT 无效时返回 `401`。查询不会写入 run、出箱、预算或工作流。

#### v4 请求摘要与固定向量

跨端实现用 [v4 固定向量](discovery-execution-request-v4-vectors.json) 逐字节核对原参数、有效尝试键、UTF-8 摘要输入与 SHA-256。不要把整份请求统一转成小写。工作空间和有效尝试键会归一化，发起者、计划和任务引用保留原值。缺省字段的摘要位置为 `null`，POST 仍按接口规则省略。首跑未提供两个键时，服务端分配的存储键不能替代原请求中的空值。

#### 小批委托执行

请求的 `deliveryTarget` 使用混合枚举，数字按 JSON 数值发送，只有 `all` 使用字符串。运行详情中 `stats.deliveryTarget` 和 `stats.streamingDelivery.deliveryTarget` 允许读回整数或 `all`。读取方应能处理新增档位，发起新请求仍需按当前可选档位校验。

`POST /query-plans/{planId}/execution-preview` 与 `POST /query-plans/{planId}/execute` 使用相同调查目标。当指定 `deliveryTarget` 时，新运行接受数值 `3/5/10/20/50/100/200/500` 或字符串 `all`。省略时目标为 100。绝对档位 1000 可读回，也可凭原授权与相同绑定重放已有的受理或拒绝回执。用新键请求 1000 会返回 `400 DISCOVERY_DELIVERY_TARGET_HISTORICAL_ONLY`。引擎调查目标、商业购买数量、验收合格单元独立核算。`RESEARCH_ONLY` 记录的 `billable` 始终为 false。

`deliveryMode` 可省略或传 `STANDARD`、`SMALL_BATCH_PILOT`、`MANDATE_BOUND`。`mandateVersion` 可省略或传 1 至 2147483647 的整数。传任一字段时，从原摘要的前七个值出发，依次追加以下内容后对 UTF-8 JSON 数组计算 SHA-256。两个字段都省略时保持 v1 的原结构和摘要。

1. 版本标识 `canonical-v2`。
2. 有效调查目标 `deliveryTarget ?? 100`。
3. 小写的 `resumeRunId`，缺省为 `null`。
4. `deliveryMode`，缺省为 `null`。
5. `mandateVersion`，缺省为 `null`。
6. 替换类型。有 `resumeRunId` 时为 `CONTINUATION`，缺省为 `null`。请求不接收独立的 `replacementKind` 字段。

### 寻源记录的查询损失

`GET /discovery-runs/{runId}` 的 `data.stats.queryLoss` 可缺省。旧运行或尚未写入查询统计的运行显示“暂无统计”。新统计只包含计数、来源标识和固定原因码。

- `abandonedQueries` 是重试结束、缺少成功回执且认领已封存的查询数。冻结计划的全部查询均须有匹配 ACK 或已放弃，至少有一条成功，且放弃比例不超过 Worker 配置 `DISCOVERY_MAX_ABANDONED_QUERY_PERCENT`（0–100 的整数，默认 30）才能归一化。
- `bySource[]` 按 `sourceClass` 和 `providerKey` 分组。查询级跳过、放弃使用 `providerKey: null`。每行的 `skipped`、`zeroYield`、`abandoned` 是原因码到次数的映射。零产出计一次已返回空结果的提供方调用。跳过按原因分别计查询、提供方调用或页面，不能跨口径相加当作查询数。SaaS 展示时单列路由原因（如 `SOURCE_HINT_EXCLUDED`、`SOURCE_DISABLED`），避免把计划有意排除的来源计入丢失量。
- `rateLimitDeferrals.requeued` 按 `global / workspace / domain / unknown` 计实际重新排队次数，`recovered`、`dropped` 分别计延后后取回和窗口结束仍未取回的页面数。后者同时出现在 `skipped.RATE_LIMIT_DROPPED`，只算一次。缺失的限流层级计数为零。

## 事件消费与确认

领域事件由 Outbox 异步交付，事件信封定义见 [envelope.schema.json](events/envelope.schema.json)，完整事件列表以 [event-registry.ts](../../apps/api/src/relay/event-registry.ts) 为准。

1. **拉取**：调用 `GET /events` 按游标拉取待处理事件，按 `event_id` 幂等落入消费方收件箱（at-least-once 语义，重复送达必须安全忽略）。
2. **按版本解析**：根据 `schema_version` 解析 payload。当前 `LeadQualified` 生产者写入 [v2](events/payloads/lead-qualified.v2.schema.json)，消费端需保留对历史 [v1](events/payloads/lead-qualified.v1.schema.json) 的兼容读取。
   - v2 可选字段 `discovery_source_ref` 仅指本次评分对应发现运行内该企业的首个来源。核对工作空间、画像、企业、运行和评分时点后写入运行编号、来源代码、查询序号和记录下标。缺失表示没有可靠引用，不能推断为自然获客、零贡献或最近一次发现。消费者先兼容此字段，生产者后启用。历史快照不重写。
3. **持久入箱后确认**。SaaS 对新入箱的待处理事件先尝试投影，再按页调用 `POST /events/ack`。同空间重复件和已入箱的隔离件也可确认，归属无法确认的事件不 ACK。ACK 失败保留游标以便重拉。查 `GET /events/{eventId}/ack-status` 只能确认投递进度。交付须按空间和事件核对 SaaS 的 `event_inbox.projection_status`（`PENDING` 待处理、`QUARANTINED` 隔离、空值无投影证明），即使 `APPLIED` 也需另查合格线索、跟进挂接和实际可见性。
4. **可选 Webhook 推送**：启用推送通道时，按 [WEBHOOK.md](events/WEBHOOK.md) 校验 HMAC 签名和时间戳窗口。

## 限额、异常与兼容约束

- **技术限额**：单次寻源查询数、公司处理量、调用速率和超时上限由 [execution-limits](../../apps/api/src/execution-limits/) 控制；超限或上游异常按 `error.code` 处理。
- **模型上游不可用**：模型返回截断、过滤或网关 429/5xx 时，接口可返回 `502 MODEL_UPSTREAM_UNUSABLE` 并在 `details.reasonCode` 中给出原因码；重试前先读回当前资源状态，避免重复创建。
- **契约演进**：SaaS 客户端使用的操作登记在 `gain-saas` 仓的 `packages/engine-client/used-operations.json`。下线或变更接口的顺序见 [契约包说明](README.md#变更与兼容性检查)。

## 接手与恢复

[禁联控制器](../../apps/api/src/outreach/outreach-dnc.controller.ts) 的平台接口只为 `hard_bounce` 和 `bounce` 写跨空间记录。旧客户端提交退订、投诉等原因可能收到 `suppressed=true`，平台表不会新增记录，仍须核对本空间回写。换人时以当前联系人和发送前复查为准，历史交付包不能放行。

按[运行核对清单](../../docs/backend/recovery-checks.md)核对版本、恢复和业务产出。SaaS 侧见同版本配套仓的 `docs/engineering/worker-operations.md`。

### WhatsApp 回复前的禁联复核

控制面通过与退订同步相同的服务端认证调用 `POST /api/v1/outreach/dnc/workspace/check-whatsapp-service`。工作空间来自经核对的会话或作业，号码来自当前设备的服务端会话映射。单次只查一个 E.164 号码在该空间生效的电话与 WhatsApp 禁联。返回 `data.suppressed` 布尔值，不提供记录、操作人或理由，也不向浏览器提供代理路由。受理、命令提交和设备投递前都重新检查。只有成功收到明确的未禁联结果且账号、世代、收件对象与任务一致时才可继续。接口不可用、状态不明或收件对象改变时停止交接。历史读取不依赖此接口。

## 外联禁联查询

`POST /outreach/dnc/check` 和 `POST /outreach/dnc/workspace/check-channels` 接受 `outreach:dnc:read`。已有 `compliance:manage` 仍可查询和管理。部署时在 `AUTH_ROLE_SCOPE_MAP_JSON` 的 `saas-member` 增加只读权限，另登记 `"saas-outreach-reader":["outreach:dnc:read"]`。该服务角色只允许单角色 RS256，主体为发信服务 UUID，`service_kind=outreach_send`，有效期最长 60 秒，空间来自已验证的 JWT。仅允许上述两条 POST，不得借请求体指定其他空间。只读响应按输入摘要匹配，不披露操作人和时间，不授予撤回权。资格查询沿用现有服务端点，禁联写入及撤回权限不变。

## 联系人真人头像（默认关闭）

企业联系人、线索详情与手动发现联系人共用可空的 `avatarUrl`。它是 SaaS 同源相对路径 `/api/contact-avatars/{contactId}/{version}`。浏览器带同源会话读取 WebP，不能拼接引擎域名、缓存图片或展示供应商链接。无图、权限不足、身份不明、读取失败时显示姓名缩写。图片仅用于识别，不影响外联权限。此路径只开放给具备联系人读取权限的工作空间管理员。销售人员使用上文单独的员工头像入口。

引擎内部 `GET /api/v1/contact-avatars/{contactId}/{version}` 返回 `data.contentBase64`。管理员需要 `acquisition:read` 和 `contact-discovery:read`。同一前缀下，`GET company/{companyId}/candidates` 与版本的 `GET preview` 还要求 `compliance:manage`。对于待人工审核的图片，核对姓名、任职公司、来源使用权和图片确为本人后，调用版本的 `POST approve` 并传 `{"confirmed":true}`。待审核的图片在确认前不展示。写操作另需 `acquisition:write`。管理员在页面标错后，版本的 `POST reject` 删除对应图片和来源密文，原链接失效，保留期内按联系人阻止同图重新出现。

在独立环境先完成数据库迁移和合同配对。API 与客户侧 Worker 的 `CONTACT_AVATAR_WORKSPACES` 为逗号分隔的工作空间 UUID，只登记需要处理与清理的空间。`CONTACT_AVATAR_GRANTS` 为 JSON 数组，每条按 `workspaceId`、`source`（website 或 exa）、`origin`（精确 HTTPS 图片来源）唯一匹配，含授权依据 `ref`、`store=true`、`display=true` 与截止时间 `until`。企业官网来源默认还须在来源策略表 `source_policy` 为相应域名登记并通过条款、个人数据用途和抓取审查（`APPROVED`、`REVIEWED_OK`、`ALLOWS` 与 `enrichment`）。经工作空间授权，可为 `website` 配置 `origin: "*"` 和 `allowUnlistedDomains: true`，覆盖没有策略记录的官网及同源图片。精确来源授权优先。域名或父域名已有的限制仍生效，核对时会统一处理国际化域名、大小写和末尾的点。跨域图片不能使用通配授权或免登记选项。通用官网种子不授予此权利。实时挖掘直接复用当次页面。历史补全仅在有有效人员证据且缺图时重新读取授权页面，现存 Markdown 缓存缺少图片与人员的位置关系。API、Worker 与 SaaS 需同时打开 `CONTACT_AVATAR_ENABLED`。自动官网补全另需 `CONTACT_AVATAR_REFRESH_ENABLED`。外部图片严格遵守来源政策与 robots 明确许可。Exa 的 `CONTACT_AVATAR_EXA_ENABLED` 允许正常找客复用当次返回的候选，也允许显式执行下文的历史补全。

Exa 返回的 LinkedIn 个人主页只作身份比对，头像流程不请求该主页。主页的抓取规则不授予或否决图片下载权。个人联系方式自身的限制、证据来源和用途仍须逐项核对。对 Exa 人物搜索返回并通过头像路径校验的 `https://media.licdn.com` 图片，只登记一次该企业的有效存储和展示许可，无需再为图片域名单独建表项。没有域名记录时仍执行下载时的 robots、限流及网络访问检查，保留期取许可截止时间和采集后 30 天中较早者。所有授权路径都按规范域名检查来源策略，国际化域名、大小写和尾点变体上的明确限制及更短保留期仍有效。来源策略读取达到 5,000 条上限时暂停放行，避免漏查限制。撤回使用许可或停用来源会阻止后续下载和展示。企业官网来源仍同时检查页面和图片。没有对应依据时保持关闭。

正常找客时，Exa 自动发布要求供应商原始姓名、雇主、个人主页和联系人匹配。雇主须由供应商的人物字段、现任履历或明确的个人标题提供，查询目标和摘要中的历史履历不算任职证据。姓名允许单字母缩写或省略中间名，双方明确给出的中间名必须一致。公司名称只去除末尾法律形式，保留业务及地区差异。职位字段可包含地区和部门，出现已离职或其他任职关系的标记时停止自动发布。字段冲突或无法判断时保留联系人，头像留空。入库时加密保留本次归属证据，下载后再核验，记录 `system:exa-profile` 与 `auto-approve` 审计。已有人工确认的有效照片不自动替换。不同人出现相同图片时，撤回有效期内的自动发布并转为待核。已标错的照片不能在有效期内自动转给他人，人工确认实际归属后才可展示。官网授权明确设置 `autoApprove: true` 时，可自动发布通过现有页面身份和图片归属核验的新候选，审计记录 `system:website-portrait` 与 `auto-approve`。复制的 Exa 图片链接和旧版待审核记录仍需人工审核。授权或身份条件失效时，列表和旧图片链接均停止展示。

靠邮箱或 LinkedIn 个人主页确认归属时，同站和外部图片均需保留本次匹配的加密证据。入队、获取图片和显示时核对该联系人当前的联系方式和对应值最新的来源许可。不能用猜测、无效、风险、复验超期、条款禁止、被其他联系人共用的相同地址。邮箱还需来自同一获准官网页面，个人主页地址不写入明文来源字段。联系方式被删除或撤权后，不再展示依赖该证据的旧照片。具名照片可依靠独立的官网归属证据。头像核对不授予发信权限，也不触发邮箱验证服务。

官网使用独立图片域时，需在同一工作空间配置两条授权。一条授权官网自身的精确 `origin`。另一条授权图片的精确 `origin`，同时指定 `pageOrigin` 为该官网，`pathPrefix` 为该站获准使用的项目目录。例如图片域 `https://media.example.org` 可限定在 `/images/project/production/`。目录至少两级并以斜线结尾。两个来源均须有有效来源策略，且只有两条精确授权都设置了 `autoApprove: true` 才可自动发布。照片须有个人渠道匹配证据。图片读取禁止重定向，并复查当前 robots 许可与两条授权。任一授权过期、撤回或换发时，旧候选和已存头像会失效并进入清理。

历史官网补全使用 `apps/api/scripts/backfill-contact-avatars.mts`，指定 `--workspace`，可按公司或联系人筛选。默认仅试算，显式 `--apply` 才可发起受控请求和入队。

历史 LinkedIn 补全使用 `apps/api/scripts/backfill-linkedin-avatars.mts`，必须指定 `--workspace`，可用 `--company` 和 `--contact` 缩小范围。默认只试算，`--apply` 才分批调用 Exa `/contents`。先按整个工作空间核对个人主页归属，排除跨公司共用、证据过期或用途受限的地址。查询与入队都使用去掉跟踪参数的标准主页地址。每次请求、重试和入队前，重新核对公司状态、制裁待核、联系人任职与身份复核、全部联系方式的禁联状态、证据来源与用途及工作空间内的主页归属。地区域名、跟踪参数、UTF-8 百分号编码和等价 Unicode 写法不能绕过共用检查。下载和展示时继续核对归属。

仅接受当次响应中唯一的人物实体。支持从 `workHistory[].company.name` 读取雇主，`dates.to` 为空值时允许多份并行现职，其中至少一份须匹配目标公司。结构化履历允许职位为空，已结束的工作不能证明现任关系。任职标记矛盾、主页或姓名冲突时不入队。同一轮内所有原始记录都参与图片查重，包括缺失个人身份和无效网址的记录，跨批次、不同签名和缩放或裁剪版本的同一图片也不入队。`--process` 只处理本次新入队的头像。

每次默认最多查询 20 人，每批 20 人。`--max-contacts` 上限为 2000，`--batch-size` 上限为 25。`--max-cost-usd` 是本次调用的美元预算，默认 2.50，上限 10。按 [Exa 公开价格](https://exa.ai/pricing) 对每次 highlights 请求按每页 0.001 美元预留，收到费用回执后按实际数额结算。未获回执的尝试保留预留额，`unknownCostCalls` 统计这类尝试，`exaPhysicalAttempts` 包含重试，`exaCostUsd` 仅合计已知费用。实际累计费用超过预算时，即使已是最后一批也标记 `paused=true`、`pauseReason=budget_exceeded`，停止新增请求。预算不足、撤权、中断或请求失败时返回已完成的统计与加密的 `nextCursor`，用相同筛选条件和 `--after` 恢复。尚未完成归属核对和入队的记录可能重新查询，续跑按新的一次预算计算。

Worker 启动后按已登记空间轮询，每轮最多核查 25 条、消费一个刷新批次及 5 张图片。关闭展示后到期清理继续运行。撤回来源时保留工作空间登记，先撤销对应授权并核实清理；下线前确认该空间无剩余记录再移除登记。换钥期间保留旧密钥直至重新加密完成、旧版标错记录过期。通过 `process-contact-avatars.mts --workspace` 可查看队列与到期数量，使用独立的 `--cleanup --apply` 批量清理。

## 公司渠道和图片联系方式的人工复核

`POST /leads/{leadId}/image-contacts/review` 使用 `acquisition:write`。处理本空间该线索公司的邮箱、电话、联系表单，以及图片识别的个人邮箱和加密号码。兼容原合同，路径、授权名称与 `imageReviewId` 字段名保持不变。公司 UNVERIFIED、RISKY 均传 PENDING，来源是否为图片只看 review 和来源证据，不能从 ID 推断。人工确认不代表获得营销许可，不解除禁联、退订或退信限制。它修改同公司共用的渠道，不修改历史交付快照。

- 公司邮箱、电话及表单从 `company_channels` 或统一渠道取 `imageReviewId`，作为 `kind=company` 的 `targetId`。有个人数据读取权限的用户从详情中取个人邮箱的 `imageReviewId`，使用 `kind=personal`。加密公布号码用原来的 `id` 和 `kind=published` 标无效，确认时仍由有权用户走原认领接口。
- 操作前按当前数据传 `expectedStatus=PENDING` 或 `VALID`。确认选择核对原图、独立来源或直接确认的依据。无效可选识别错误或已失效。完整枚举见 OpenAPI。重复提交同一结论返回 `changed=false`，状态冲突返回 409，刷新后再决定。无效记录不能被迟到的确认请求复活。
- 管理员沿用单一 `saas-admin` 角色，令牌不得带 `imageContactReview`，否则返回 401。个人邮箱复核要求 `personal-data:read` 或 `contact-discovery:read`，公布号码要求 `contact-discovery:read`。当前成员只能复核公司渠道。普通 `saas-member` 令牌不能直接写。SaaS 后端在当前空间查活跃成员及线索分配，必须是 `resolveMemberLeadAssignment(..., { leadId }).assigned`，不能以未分配线索也允许读的 `canAccessLead` 替代。每次操作重新检查，禁止转发浏览器提交的角色、负责人或授权对象。不可把管理员凭据用于成员操作，不新增个人数据读取权限。
- 成员请求沿用现有签发方、受众、工作空间和用户身份，使用单一 `saas-member` 角色、RS256、整数 `iat` 和 `exp`、不超过 60 秒有效期。签名内的 `imageContactReview` 是扁平对象，含 `ownerUserId`（必须等于 `sub`）、`leadId` 和请求体的五个同名字段 `targetId`、`kind`、`expectedStatus`、`decision`、`basis`。不得与其他专用声明混用，不得返回浏览器或缓存。引擎校验签名、授权对象、路由及当前数据库归属。签发后到请求完成期间的分配变化无法由引擎独立查询，令牌应随签随用。
- 刷新详情和线索包读取结果。接口不返回邮箱或号码，不触发付费验真、消息发送或批量重新评分。操作人、时间、依据和前后状态随业务更新在同一事务记入 `image_contact.manual_review` 证据，个人邮箱同时追加 operator 验证事件。

## 员工暂停后的原单保护

仅限已核实的受管手动调查。SaaS 从已提交的暂停决定、当前企业的原任职、确认和首次分配记录取得依据。引擎核对指定运行上冻结的原确认和当时的发起人，不使用计划的最新确认。没有已核受理记录时，保留原尝试号走现有查回。不得用此次请求新建调查、为历史确认补证或取消同一画像的其他业务。

| 服务调用 | 语义 |
| --- | --- |
| `POST /discovery-runs/{runId}/employee-protection` | 按原单登记。成功为 200，`state=REGISTERED`。同样依据重放保留首次停止时间。另一决定或矛盾回执冲突时不覆盖 |
| `GET /discovery-runs/{runId}/employee-protection` | 同一原单只读核实。200 可返回 `REGISTERED` 或 `NOT_REGISTERED`，不改变原有状态 |

两项仅允许 `saas-discovery-protector` 专用身份和 `acquisition:employee-protection` 单一作用域。请求只包含该次操作对应的短期凭据和路径中的原运行号。禁止查询参数和业务正文。签名的 `discoveryProtection` v1 声明绑定 register 或 status、原暂停请求和序号、目标任职、原发起人、原确认尝试和内部引用、原确认、计划、画像、任务、任务运行、执行尝试、摘要和引擎运行。现有只读查回服务和人员身份均无此用途。没有正式角色映射时不开放。

响应只含 `data.state` 和 `data.inFlight`。后者固定为 `UNVERIFIED`。登记与原有停止时间在单笔数据库事务中处理。登记不等待外部工作流，不证明父子项已结束或费用结清。404 不代表未执行，409 保留冲突，503、连接中断或回包丢失应重新按同一原单读回，不换号重发业务。写入仍执行现有运行准入检查。

先部署增量迁移和兼容引擎，再更新固定客户端。正式用途映射与业务启用独立审批。回退时先停新调用，保留已登记的内部摘要、原单与首次停止标记。字段随原运行清理，无独立回填。
