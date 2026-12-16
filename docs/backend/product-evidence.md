# 产品事实确定性取材与发前复核

`POST /api/v1/companies/:companyId/content-evidence` 为邮件、WhatsApp 回复建议、社媒草稿和独立站产品内容提供统一的卖家事实读取与发前确定性复核入口。

本接口挂载在 `CompanyModule` / `CompanyController` 下，沿用 `AuthGuard`、`ScopesGuard` 与 `acquisition:read` 权限要求。服务在 `PrismaService.withWorkspace` 中读取卖家资料并在本地核对。当前取材和复核路径只查询业务表，不调用模型或消耗执行预算。这里沿用普通租户事务，未单独设置数据库只读模式。

## 1. 请求与返回语义

- **请求路径**：`POST /api/v1/companies/:companyId/content-evidence`
- **请求体**：
  - `offeringIds: string[]`（必填，最多 20 项）：目标产品 `Offering` 的 UUID（支持 `<uuid>` 或 `offering:<uuid>`）。`social` 企业级公开动态允许传空数组 `[]`。其他渠道传空数组时会有 `NO_OFFERING_SELECTED` 提示，需核对企业级事实的适用范围。
  - `purpose: 'email' | 'whatsapp' | 'social' | 'site'`（必填）：目标渠道用途。`email` 与 `whatsapp` 为单客沟通渠道；`social` 与 `site` 为公开渠道。
  - `text?: string`（可选，最多 20,000 字符）：待复核正文。用于生成草稿后、人工手改或粘贴后、多语言翻译后、切换渠道/对端后以及正式提交发送前的逐句复核。
  - `evidenceIds?: string[]`（可选，最多 100 项）：草稿绑定的依据或事实标识。支持传 `evidenceId` UUID、`fact.id`（`Claim.id`）UUID，或带版本锁定的 `<claimId>@v<version>`（即 `facts[].versionedRef`）。
  - `expectedEvidenceRevision?: string`、`expectedCacheKey?: string`（可选）：取材阶段返回的修订指纹与复合缓存键，发前复核传入可拦截过期缓存和底层资料变更。
- **返回结构（`{ data }` 信封）**：
  - `facts`：当前可用事实列表，每条包含 `id`、`version`、`type`、`factKey`、`statement`、`offeringId`、`applicableOfferingIds`、`primaryEvidenceId`、`versionedRef`、`allowedPurposes`、`units`（归一化物理量与计数）、`validUntil`、`verifiedAt`、`verificationMethod` 及 `evidence`（原文片段、来源 URL、文档 `documentId` / `filename` / `parseRevision` / `documentContentHash` / UTF-8 字节区间 / `bindingHash`）。
  - `gaps`：结构化缺项与被排除原因（例如 `MISSING_LEAD_TIME` 带销售补问提示 `suggestedQuestion`，绝不编造交货日期；以及待审批、已过期、已撤回、旧文档、冲突、未授权用途说明）。
  - `draft`：未传入 `text` 且存在有效事实、产品范围合法时，按 `purpose` 用确定性模板拼装的受控草稿或独立站产品字段样例。
  - `evidenceRevision` 与 `cacheKey`：`cacheKey` 确定性绑定 `workspaceId + companyId + offeringIds + purpose + scopes + evidenceRevision`，任一维度变化即旋转。
  - `review`：`{ allowed, reviewedText, matchedFactIds, matchedEvidenceIds, issues, attributions }`。`attributions` 支持将文稿逐句反查到具体产品 ID、事实版本和卖家文档 `parseRevision`；句级 `issues` 返回 `sentenceIndex`、`startChar`、`endChar`、`sentence` 与可关联的 `claimId` / `documentId`。产品范围或缓存冲突等请求级错误可能没有对应的正文位置。

## 2. 确定性准入与拦截规则

| 检查项 | 取材阶段（`facts` / `gaps`） | 复核阶段（`review`） |
| --- | --- | --- |
| 跨租户与软删档案 | `companyId` 不属当前 `workspaceId` 或 `deletedAt != null` 直接返回 `404 NOT_FOUND` | 同左，不泄露资源存在性 |
| 两卖家与同名型号 | 仅加载当前 `companyId` 的产品与事实；传入同空间其他卖家的产品 ID 记 `WRONG_SELLER_OFFERING` 且返回空事实 | 传入其他卖家证据报 `WRONG_SELLER_EVIDENCE`；按本卖家批准的事实核对可识别的参数和认证。相同型号不能替代卖家归属证据 |
| 同卖家错型号与取消勾选产品 | 已取消勾选的产品报 `OFFERING_WITHDRAWN`。邮件按资料中显式绑定的产品筛选事实，其他渠道还依据型号、名称及产品范围判断归属 | 无依据型号报 `WRONG_MODEL_CODE`。邮件按撤选名单检查产品名，其他渠道按范围外名单检查，命中报 `OUT_OF_SCOPE_OFFERING_MENTIONED` |
| 未审批、已过期、已撤回事实 | 仅 `status = APPROVED` 且未过 `validUntil` 的事实可进入 `facts`；`NEEDS_REVIEW`、`EXPIRED`、`REVOKED` 分别记入 `gaps` | `evidenceIds` 或正文句子命中撤回/过期/未批事实，报 `EVIDENCE_REVOKED`、`REVOKED_CLAIM_REFERENCED` 等并标出具体句子；无关规格与无关产品不受影响 |
| 文档修订与审批证明 | 文档型事实必须通过 `loadDocumentClaimBindingsInTransaction` 与 `proofVersion = 4` 校验（`SellerDocument` 须 `ready`、未删、`contentHash` 与 `parseRevision` 完全一致），失效文档绝不透出历史原句 | 替换或删除附件导致绑定失效时，报 `EVIDENCE_DOCUMENT_STALE` / `STALE_DOCUMENT_CLAIM_REFERENCED`；事实重批升版后旧 `@v<version>` 引用报 `STALE_FACT_VERSION` |
| 数值、负号与单位换算 | 校验事实陈述与原句量纲一致 | 支持中/英/德多语言与欧式小数逗号（如 `0,5 mbar`），放行等价 SI 换算（如 `0.5 mbar` 与 `50 Pa`、`2.2 kW` 与 `2200 W`、`14 days` 与 `2 weeks`），拦截丢负号（`-40°C -> 40°C`）和错误倍率（`0.5 mbar -> 0.5 bar`） |
| 未知交期与凭空承诺 | 无已批准交期事实时输出 `MISSING_LEAD_TIME` 与补问提示 | 礼貌问候与向客户补问交期正常放行；无依据承诺具体发货天数或日期报 `FABRICATED_LEAD_TIME` |
| 用途限制与公开渠道防泄 | 内部备注、客户专属特价（`customer_quote` 等）绝不混入通用事实；`parsedMeta.allowedPurposes` 或 `visibility` 受限资料按 `purpose` 过滤 | 从 `email` 切至 `social`/`site` 时重验用途与 `expectedCacheKey`，拦截 `PURPOSE_NOT_ALLOWED`、`PRIVATE_QUOTE_IN_PUBLIC_CONTENT`、`PII_NOT_ALLOWED_IN_PUBLIC` 及 `STALE_CACHE_KEY` |

## 3. 常见故障定位

1. **取材返回 `facts: []` 且 `gaps` 含 `CLAIM_NOT_APPROVED`**：卖家档案或文档刚完成抽取，候选事实仍处于 `NEEDS_REVIEW`，需先经人工审批通过（`POST /api/v1/claims/:claimId/approve`）后方可对外复用。
2. **替换卖家资料附件后原草稿被拦（`EVIDENCE_DOCUMENT_STALE`）**：文档重传或重解析改变了 `contentHash` 或 `parseRevision`，原审批绑定自动失效；需在新版文档上重新抽取并批准对应事实，并用新 `versionedRef` 更新草稿。
3. **撤回某项认证后草稿无法发送（`REVOKED_CLAIM_REFERENCED`）**：查看 `review.issues` 返回的 `sentenceIndex` 与 `sentence`，仅删改含已撤回认证的句子即可保留同一产品其余已核实规格继续提交。
4. **多语言译文报 `UNGROUNDED_QUANTITY`**：核对译文在翻译或手改时是否遗漏负号（如 `-40°C` 变成 `40°C`）或改变了单位量级（如 `mbar` 误写为 `bar`、`kW` 误写为 `MW`）。

## 交接前的服务复核

邮件、WhatsApp 和社媒的内部消费者使用 `POST /api/v1/companies/{companyId}/content-evidence/current`。该接口不接受 `site`。请求携带空间、用途、产品列表、实际引用的事实编号和各自的版本及指纹。每个指纹由该事实的完整 JSON 表示和按编号排序的产品快照对共同计算。只返回 data.current。服务使用专用 CONTENT_EVIDENCE_SERVICE_TOKEN 至少 32 字符。不要在前端、日志或其他服务令牌中复用该值。

复核重读当前资料。撤销未使用的事实不会阻断其他内容。核对错误、无权或服务不可用时不能从缓存恢复发送许可。事实匹配以已批准的陈述为准，不从相邻未批准原句补数字。分开核对同一段中不同型号的参数，保留有效单位换算。明确补问可以保留，问号不能免除数值核对。自然语言、复杂表格与未能确定归属的营销承诺仍需人工核实。
