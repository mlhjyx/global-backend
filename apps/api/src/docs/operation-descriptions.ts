/**
 * 接口门户（/api/portal）每个操作的正文说明。
 *
 * 为什么集中在这里而不是写在控制器上：这些文字是给对接方看的描述，不是运行时行为，
 * 集中一处便于整篇通读与统一口径；控制器上的 summary 仍然贴着代码，两个层次各管各的。
 *
 * 键是 `<METHOD> <OpenAPI path>`，与 packages/contracts/openapi/openapi.json 完全一致。
 * 覆盖由 operation-descriptions.spec.ts 机械保证：新增端点没写描述，测试就红。
 * 描述只写代码里成立的事实（状态迁移、scope、状态码、幂等/异步语义、错误码），
 * 不写推测的业务承诺。
 */
export const OPERATION_DESCRIPTIONS: Readonly<Record<string, string>> = Object.freeze({
  // ── System ────────────────────────────────────────────────────────────────
  'GET /api/v1/health':
    '存活探针：不探测任何依赖，恒返回 200，供负载均衡与进程守护使用。响应不套 { data } 信封。',
  'GET /api/v1/health/live':
    '进程存活检查：只证明事件循环仍在响应，不探测数据库、Temporal 等依赖。',
  'GET /api/v1/health/db':
    '以 app_user 身份对数据库做一次连通性检查，验证连接与 RLS 角色可用；失败返回非 200。',
  'GET /api/v1/health/build':
    '非敏感的构建身份回执：build_sha、镜像 digest、attestation 摘要。用来确认线上跑的到底是哪个提交。',
  'GET /api/v1/health/ready':
    '接流就绪检查。数据库、Temporal control plane、客户 Worker、运行准入等在役必需组件全部为 ok 时返回 200。任一在役必需组件为 failed 或 not_proven 时返回 503，并在响应中给出原因码。退役字段标记为 retired，仅供兼容读回。',
  'GET /api/v1/whoami':
    '回显 token 解析出的身份与服务端派生的权限（userId / workspaceId / roles / scopes）。前端可用它决定页面可见性。需要 ops:read。',
  'GET /api/v1/health/clock':
    '带 nonce 的准入相对时钟观测，供服务间判断时钟漂移；普通前端不需要。',
  'GET /api/v1/ops/provider-health':
    '外部供应商余额与健康红灯快照（Wave 4 I5）：优先读取内存或可选 Redis 缓存，未命中时执行单路 5 秒有界只读探针（MillionVerifier / Emailable / Prospeo / New API / Crawl4AI），聚合 data_provider 熔断态、sanctions_source 同步健康与近 24 小时 402/429/5xx/circuit_open 遥测；所有金额统一人民币（¥）口径，严禁泄露任何密钥或 PII。可选传 workspaceId 补充租户近 24 小时数据库遥测。需要 ops:read。',
  'POST /api/v1/ops/provider-health/refresh':
    '立即触发一次有界外部供应商健康与余额巡检并刷新缓存（并发请求自动合并），返回最新红黄绿灯、人民币（¥）余额估值、制裁源状态与备源切流建议。严禁泄露任何密钥或 PII。需要 ops:write。',

  // ── Campaign ──────────────────────────────────────────────────────────────
  'POST /api/v1/internal/campaign-plans/draft':
    'gain-saas 控制面使用 x-service-token 触发受限 Campaign 规划。202 表示工作流已启动，计划经内部回调存入 gain-saas 的 DRAFT revision。本端点不执行外部动作。同一 jobId 的重复请求按 Temporal WorkflowId 去重，发起新规划须使用新 jobId。',

  // ── Signals ───────────────────────────────────────────────────────────────
  'GET /api/v1/companies/{companyId}/signals':
    '公司触发信号（P1-18 读侧）：只读 company_signal 中已归因到该公司的社媒/网页变更信号（changedetection 页面变更、RSSHub 条目；纯元数据，标题/URL/摘要，不含页面正文与个人数据），按 observed_at 倒序 keyset 分页（limit 默认 20、最大 100；cursor 原样回传 page.next_cursor）。未归因（company_id 为空）的信号不在此端点出现；该公司暂无信号返回空数组。参数不合法返回 400 VALIDATION_ERROR。需要 acquisition:read。',

  // ── Metrics ───────────────────────────────────────────────────────────────
  'GET /api/v1/metrics/catalog':
    '指标字典目录（ch01）：读取平台工件 metric_definition（app_user 只读），返回每个指标的 ID/版本/口径/状态/负责人；字典由 docs/metrics/dictionary 经 measurement-sync-definitions 命令同步，未同步时返回空数组。需要 acquisition:read。',
  'GET /api/v1/metrics/observations':
    '度量观测（ch01 PR-04）：本 workspace 可见的 metric_observation 行（append-only；平台级行对租户不可见，RLS 由 PR-02 权限测试保障）。按 window_end 倒序 keyset 分页（cursor 原样回传）；数值列以 double 返回，stratum 为原样 JSON。参数不合法返回 400 VALIDATION_ERROR。需要 acquisition:read。',
  'GET /api/v1/metrics/rollups':
    '度量日/周聚合（ch01 PR-04）：granularity=daily|weekly 选择 metric_rollup_daily/weekly，聚合由 PR-03 的测量工作流按主键 upsert。桶倒序 + 指标/维度 keyset 分页；租户过滤走 stratum.workspace_id 的 RLS。需要 acquisition:read。',
  'GET /api/v1/metrics/vric':
    'VRIC 成对序列（ch01 PR-04 后续切片）：同一 bucket + stratum 下 T0-001 STRICT 与 T0-002 PLUS 并排返回，桶按时间升序、默认最近 30 个（limit 上限 180）；某侧无数据为 null，不以 0 冒充。只含本 workspace 可见行（平台级 ALL 行不可见）。需要 acquisition:read。',
  'GET /api/v1/metrics/source-yield':
    '源边际产出账本（获客 vNext W3）：按日/周（granularity=day|week，默认 week，周桶=ISO 周一）× 发现源聚合 source_yield_ledger——记录数、新增合格公司数、实扣成本 microusd、每新增合格公司的美元成本（新增为 0 时为 null，不以 0 冒充）。账本行由 run 终结时写入、历史 run 可回填；可按 providerKey 过滤，limit 默认 100、最大 500。只含本 workspace 行（RLS）。需要 acquisition:read。',

  // ── Evaluation ────────────────────────────────────────────────────────────
  'POST /api/v1/evaluation/sets':
    '新建评估集（获客 vNext W3，golden set 的版本化容器）：name+version 在 workspace 内唯一（重复返回 409 EVALUATION_SET_EXISTS）；icpId 可空（ICP 删除时置空保留历史），description 记录口径（地区×品类、抽样与标注约定）。评估集只插不改，换口径用新 version。需要 acquisition:label:write。',
  'POST /api/v1/evaluation/sets/{id}/labels':
    '批量人工标注（获客 vNext W3）：1..500 条，label=POSITIVE|NEGATIVE；候选引用三选一（canonicalCompanyId / domain / name[+country]）。同一集内同候选键覆盖（重标注即更新 label/note/labeled_by/labeled_at），批内同键后写覆盖先写。评估集不存在返回 404 EVALUATION_SET_NOT_FOUND，候选引用缺失返回 400。需要 acquisition:label:write。',
  'GET /api/v1/evaluation/sets/{id}/report':
    'precision@k 报告（获客 vNext W3）：取某次 run（runId 必填，可加 providerKey 只看单源）产出的去重候选，按判定分数降序（该 run 最权威 judgment_record 的 1−conformal_score；无 conformal 时 FIT=0.5、其余=0）截前 k（默认 10、最大 50），对照评估集标注计算 precision。标注匹配优先级：canonical id 精确 > 域名（小写）> 名称+国家。分母为实际评估深度 min(k, 候选数)；未标注候选计入分母记为非命中，另单列 precisionAtLabeledK。需要 acquisition:read。',
  'GET /api/v1/evaluation/coverage':
    '双源捕获-再捕获覆盖估计（获客 vNext W3）：给定两条发现源（sourceA/sourceB，provider_key，须不同）与地区×品类口径（匹配 canonical_company.country / industry，大小写不敏感，排除 SUPPRESSED），按已物化公司计算各自命中数 n1/n2 与重叠 m，返回 Chapman 点估计 N̂=((n1+1)(n2+1)/(m+1))−1 与 95% CI（下界不低于已观测并集）。任一边为空不可估计（estimable=false, reason=EMPTY_SOURCE，估计值为 null）；零重叠照常给出估计但标记 warning=ZERO_OVERLAP（独立性假设可疑）。结果按口径+计数存证到 coverage_estimate（append-only）。估计的是两源可发现的公司总数，不是地区工商登记全量；承重假设见端点文档。需要 acquisition:read。',

  // ── PlatformAuthority ─────────────────────────────────────────────────────
  'POST /api/v1/platform-authority/revocations':
    '服务间：应用一条已签名的撤销，或重放它已提交的 ACK。重复投递返回首次提交的 ACK（幂等），签名不合法直接拒绝。',
  'GET /api/v1/platform-authority/fence-ack-jwks':
    '服务间：只读返回 fence-ACK 的公钥族（JWKS），供对端验证确认签名；只含公钥。',

  // ── Companies ─────────────────────────────────────────────────────────────
  'GET /api/v1/companies':
    '游标分页列出本 workspace 的企业画像：limit 默认 20、上限 100，返回 { data, page: { next_cursor, has_more } }。',
  'GET /api/v1/companies/{companyId}':
    '按 id 取单个企业画像。资源属于其他 workspace 时返回 404，而不是 403——不泄露存在性。',
  'GET /api/v1/companies/{companyId}/completeness':
    '企业完整度：已批准事实、待审事实、产品条目、未决冲突的数量，以及企业当前状态。前端轮询理解进度用它。',
  'POST /api/v1/companies/{companyId}/confirm':
    '人工确认企业可用：REVIEW → ACTIVE，是显式的 Gate 出口。需要 profile:write:formal。',
  'GET /api/v1/companies/{companyId}/offerings':
    '理解阶段抽取出的结构化产品/服务，每条带来源页 URL 与原文片段。数组响应，不分页。',
  'GET /api/v1/companies/{companyId}/understanding-preview':
    '理解预览（注册即建档）：返回理解状态（not_started/queued/running/ready/failed）、失败阶段标签、已分析页数，以及行业/产品/市场候选与受控行业词表。只读，复用一次真实 understanding run 的落库结果：不新增模型调用、不出网、不消费预算。行业候选由 profile.industry 词面归一到 canonical_taxonomy(kind=industry)；市场候选只含官网文本明确提到的国家并附原句。',
  'POST /api/v1/companies/{companyId}/onboarding-facts':
    '注册引导完成：把客户在理解预览里勾选的卖家事实（名称/行业/目标市场/产品/业务邮箱）写回同一档案，并把事实转成 NEEDS_REVIEW Claim 草稿。industryCode 必须是受控行业词表节点并回填 industry 标签；products 落 Offering(source=onboarding)。零模型调用、不出网。DRAFT/REVIEW 可写完整事实，ACTIVE 只接受 products 和 expectedVersion；ENRICHING 返回 409 ONBOARDING_FACTS_NOT_ALLOWED。需要 profile:write:formal。',
  'POST /api/v1/companies/{companyId}/understanding/recompute':
    '零成本重算企业理解草稿：读取档案当前行业/目标市场/已选产品与 ready 且未删除的卖家资料（支持可选 documentIds 过滤与 force=true 强制重扫），确定性生成 NEEDS_REVIEW Claim 草稿并写回 seller_document.facts_extracted_at；不触发网页重抓，且绝不降级 ACTIVE 状态（ENRICHING 期间返回 409 UNDERSTANDING_IN_PROGRESS）。需要 acquisition:write。',
  'PATCH /api/v1/companies/{companyId}':
    '编辑 DRAFT 档案的卖家自查事实（名称/官网/行业/目标市场/业务邮箱）。补填官网后另调 retry 端点启动理解。非 DRAFT 档案返回 409 COMPANY_NOT_EDITABLE。',
  'DELETE /api/v1/companies/{companyId}':
    '软删除 DRAFT 档案：列表与详情不再可见，关联事实与审计保留；物理删除归 owner/DSR。非 DRAFT 返回 409 COMPANY_NOT_DELETABLE。',
  'POST /api/v1/companies/{companyId}/website-candidates':
    '按公司名用自托管 SearXNG 搜索官网候选（两个有界查询），过滤企业信息聚合站/社交/搜索引擎并按标题与公司名的匹配度排序，最多 5 条；只返回 {url,title,score}，不抓页面，需人工确认后通过 PATCH 采用。',
  'POST /api/v1/companies/{companyId}/legal-links/resolve':
    '法人实体消歧（获客 vNext W2）：把公司自带确定性标识（GLEIF/Wikidata LEI、官网 VAT）与请求体可选 candidates（≤20 条，先登记进本 workspace 的 legal_entity）参与匹配——确定性键优先（LEI/SIREN/CH/KVK/CVR/bolagsverket 命中即 auto；VAT 经 VIES 校验通过才 auto，HRB 因按法院分配同号落 review），无键时按 Fellegi–Sunter 概率匹配双阈值产出 auto/review；同 scheme 键冲突的候选落 rejected 留档（同名异法人不连）。重复调用幂等（同公司×实体只升不降）。返回公司当前全部链接（含本次新增），按置信度倒序。绝不自动合并两个已存在的 canonical 公司，合并只进人工复核。需要 acquisition:write；公司不存在或属其他 workspace 返回 404，请求体非法返回 400 VALIDATION_ERROR。',
  'GET /api/v1/companies/{companyId}/legal-links':
    '公司 ↔ 法人实体链接列表（获客 vNext W2）：每条含 confidence、match_method（deterministic/probabilistic）、match_rule、status（auto/review/rejected）与判定证据 JSON，并内联实体摘要（scheme/value/country/name/address/status/来源）。按置信度倒序；无链接返回空数组。公司不存在或属其他 workspace 返回 404。需要 acquisition:read。',

  // ── SellerDocuments（模块 02 · Phase 2）──────────────────────────────────────
  'GET /api/v1/admin/document-limits':
    '仅独立管理身份可读，按签名空间查询当前占用与最近拒绝。requestId 只用于定位该空间原判定，不授予访问权限。历史判定与当前生效值分开返回。',
  'POST /api/v1/admin/document-limits':
    '仅独立管理改额身份可用。按操作号、前置版本和用量摘要在空间锁内重核并应用，重复同一命令只返回当前状态。回执不确定时先查原操作，不重复申请。',
  'POST /api/v1/companies/{companyId}/seller-documents/presign':
    '为卖家资料上传签发短时 presigned PUT（15 分钟）。校验 MIME 白名单与单文件上限（PDF ≤200MB，Word/PPT/Excel ≤50MB，文本/Markdown ≤10MB）与配额（支持按空间配置的份数与总字节上限，默认每空间 500 份/2 GiB、每公司 200 份，env 可调）；超限返回 409。返回 documentId 与 uploadUrl，上传对象带 1 天过期的 staging 生命周期标签。',
  'PUT /api/v1/companies/{companyId}/seller-documents/{documentId}/content':
    '浏览器直传流式中转：把文件原始字节以 5 MiB 滚动分片流式经引擎写入 presign 时的暂存对象（API 不将整份文件读入内存；浏览器访问不到对象存储内网地址时使用）。仅 pending_upload 可用；Content-Type 必须与 presign 申报一致，字节数必须等于申报大小；超限（PDF >200MB）立即返回 413。写入后照常调 commit 校验并入队。',
  'POST /api/v1/companies/{companyId}/seller-documents/{documentId}/multipart/init':
    '初始化资料 S3 Multipart 分片上传（仅 pending_upload 可用），返回 uploadId 与推荐分片大小 partSizeBytes（默认 5 MiB，符合对象存储非末片最小体积要求）。',
  'PUT /api/v1/companies/{companyId}/seller-documents/{documentId}/parts/{partNumber}':
    '上传资料单个分片（query 必传 uploadId，单片上限 6 MiB，partNumber 范围 1–100）；返回 { partNumber, etag } 供后续合并与断点续传，超限立即返回 413。',
  'POST /api/v1/companies/{companyId}/seller-documents/{documentId}/multipart/complete':
    '按分片清单合并所有已上传分片为完整 staging 对象（仅 pending_upload 可用）；合并完成后客户端照常调用 commit 完成魔数/SHA-256 核验与入队解析。',
  'POST /api/v1/companies/{companyId}/seller-documents/{documentId}/commit':
    '确认上传时校验实际字节、SHA-256 和文件类型。持久保存后进入 queued，解析启动失败会自动补发。存储暂不可用返回 503，可用原文档号重试。保存中为 committing，不能下载。暂存内容已过期返回 409 并释放额度，需重新上传。上传未完成或同公司内容重复返回 409，内容不符置 rejected。',
  'GET /api/v1/companies/{companyId}/seller-documents':
    '游标分页列出公司的卖家资料（软删不可见）：limit 默认 20、上限 100，返回 { data, page: { next_cursor, has_more } }。每条含状态（pending_upload/committing/queued/processing/ready/failed_terminal/rejected）、类型与字节数。',
  'GET /api/v1/companies/{companyId}/seller-documents/search':
    '资料库混合检索：查询词经本机 BGE-M3 嵌入后与分块向量做余弦（权重 0.7）并与全文 ts_rank_cd（权重 0.3）合成排序；只检索该公司 status=ready 且未删除的资料，limit 上限 50。',
  'GET /api/v1/seller-documents/{documentId}':
    '按 id 取单份资料详情。资源属于其他 workspace 或已软删时返回 404，不泄露存在性。',
  'GET /api/v1/seller-documents/{documentId}/download-url':
    '返回 10 分钟有效的 presigned GET；尚未上传完成（pending_upload/committing）或已被拒绝时返回 409。',
  'GET /api/v1/seller-documents/{documentId}/content':
    '流式代理下载资料原文件：校验 workspace 隔离与状态（ready/queued/processing；未完成返回 409 SELLER_DOCUMENT_NOT_READY，缺失或跨租户 404，对象存储不可用 503），不暴露内网 MinIO 地址。需要 acquisition:read。',
  'GET /api/v1/seller-documents/{documentId}/pages/{pageNumber}/image':
    '按页流式读取已渲染存档的 PDF 原页图片（image/jpeg），供成组审核与已完成页预览对照原页使用。强制校验 workspace 隔离、文档未软删及页码范围（跨租户、已删除或该页未存档均返回 404，非法页码返回 400），文档删除后随清理管线一并物理擦除。需要 acquisition:read。',
  'POST /api/v1/seller-documents/{documentId}/retry':
    '重试保存或解析失败的资料，或在排队、解析租约过期时重新入队。ready PDF 从未处理页继续或追加新一轮待审草稿，保留现有分块与已确认内容（202）。需要 claims:review:formal。',
  'DELETE /api/v1/seller-documents/{documentId}':
    '软删一份资料：置 deleted_at 并从列表与下载中消失；对象与分块的物理清理在受控清理管线（DSR 同路径）完成。需要 claims:review:formal。',
  'GET /api/v1/companies/{companyId}/seller-documents/{documentId}/chunks/{seq}':
    '读取 ready 文档当前发布解析版本的单块文本（seq 从 0 起），返回 documentContentHash、parseRevision、chunkTextHash 与上下文元数据；只查本地数据库，不调用 search/embedding、不落写。文档未 ready 返回 409（DOCUMENT_CLAIM_SOURCE_UNAVAILABLE），分块不存在 404，seq 非法 400；需要 acquisition:read。',
  'POST /api/v1/companies/{companyId}/seller-documents/{documentId}/claim-previews':
    'typed 引用预览（纯检查）：服务端重读文档与分块，逐项校验 documentContentHash、parseRevision、chunkSeq、chunkTextHash 与 UTF-8 字节区间原句一致后，返回重建原句、bindingHash 与 requestDigest；不写 Claim、不调模型。引用或文档失效返回 409，参数非法 400；需要 acquisition:write。',
  'POST /api/v1/companies/{companyId}/seller-documents/{documentId}/claim-drafts':
    '在同一事务内重读引用并写入 NEEDS_REVIEW 草稿（Claim + Evidence + typed 文档引用），首次写入必为 NEEDS_REVIEW；同来源同陈述跨请求者重放返回原件（replayed=true，201），requestDigest 或引用异体返回 409（DOCUMENT_CLAIM_REQUEST_MISMATCH / DOCUMENT_CLAIM_CONFLICT）；需要 acquisition:write。',

  // ── Claims ────────────────────────────────────────────────────────────────
  'GET /api/v1/companies/{companyId}/claims':
    '列出该企业的事实（Claim），可用 ?status=NEEDS_REVIEW 过滤；每条带来源与状态。',
  'GET /api/v1/companies/{companyId}/claims/groups':
    '按页（groupBy=page，默认）或按产品系列/事实分类（groupBy=series）成组返回企业事实，附带原页图接口引用、是否已存档可用与组内识图待核条目数；支持 ?status=NEEDS_REVIEW 等过滤，非法 groupBy 返回 400 VALIDATION_ERROR。需要 acquisition:read。',
  'POST /api/v1/companies/{companyId}/claims':
    '手工录入一条企业事实（KNW-001 手工路径）。它与自动抽取的事实走同一套审批生命周期，初始状态为待审。',
  'POST /api/v1/companies/{companyId}/claim-drafts':
    '从公司档案确定性生成待审事实草稿（NEEDS_REVIEW）：主营产品 → capability、行业 → company_fact、目标市场 → market，证据记为「注册引导填写」。不调用模型；按归一化语句幂等去重，REVOKED 的语句不复活。批准任意一条后 ICP 生成不再被 NO_APPROVED_CLAIMS 阻断。需要 acquisition:review。',
  'POST /api/v1/claims/{claimId}/approve':
    '审批通过一条待审事实：NEEDS_REVIEW → APPROVED，并发出 ClaimApproved 事件供下游使用。需要 claims:review:formal。',
  'POST /api/v1/claims/{claimId}/reject':
    '驳回一条待审事实：NEEDS_REVIEW → REVOKED。需要 claims:review:formal。',
  'POST /api/v1/claims/{claimId}/revoke':
    '撤销一条已批准事实：APPROVED → REVOKED，并发出 ClaimRevoked——下游必须停止使用该事实。',
  'GET /api/v1/companies/{companyId}/conflicts':
    '列出该企业的知识冲突（KNW-004），可用 ?status=OPEN 只看未决的。',
  'POST /api/v1/conflicts/{conflictId}/resolve':
    '裁决一条冲突：保留指定的事实，另一条置 REVOKED。',

  // ── ICP ───────────────────────────────────────────────────────────────────
  'GET /api/v1/icps':
    '列出 ICP，可用 ?companyId= 过滤到某家企业。数组响应，不分页。',
  'GET /api/v1/icps/{icpId}':
    'ICP 详情，含 Persona 与买家委员会成员。',
  'PATCH /api/v1/icps/{icpId}':
    '人工修订 ICP（AI 产出只是假设，允许改）。带 version 乐观锁：传 expectedVersion，不一致返回 409 VERSION_CONFLICT。',
  'POST /api/v1/icps/{icpId}/activate':
    '激活 ICP：→ ACTIVE；同一企业原先 ACTIVE 的 ICP 置 SUPERSEDED，并发出 ICPActivated 事件。需要 acquisition:review。',
  'POST /api/v1/icps/{icpId}/rules':
    '为 ICP 新增一条机器可评估的验证规则，类型为 must_have / nice_to_have / exclusion。',
  'PATCH /api/v1/icp-rules/{ruleId}':
    '局部修改一条验证规则：kind / field / operator / value / weight（≥0）/ rationale 都可选。返回更新后的规则及其 version。',
  'DELETE /api/v1/icp-rules/{ruleId}':
    '删除一条验证规则，返回 { deleted: true }。',
  'POST /api/v1/icps/{icpId}/backtests':
    '用已知客户/非客户样例做确定性回测，检验规则命中率；ICP 由 HYPOTHESIS 转 VALIDATING。',
  'GET /api/v1/icps/{icpId}/backtests':
    '该 ICP 的回测历史。',
  'GET /api/v1/icps/{icpId}/query-plans':
    '该 ICP 的查询计划列表（含状态：DRAFT / READY）。',
  'POST /api/v1/query-plans/{planId}/confirm':
    '人工确认查询计划：DRAFT → READY，确认后才能执行发现。需要 acquisition:review。',

  // ── Discovery ─────────────────────────────────────────────────────────────
  'GET /api/v1/query-plans/{planId}/execution-context':
    '只读查询当前租户内的计划 ID、所属 ICP 和计划状态。SaaS 在写入寻源受理意图前以此核对任务和计划的归属。受理结果另由 execution-attempts 接口按原有效键和摘要查询。',
  'POST /api/v1/query-plans/{planId}/execute':
    'v4 将寻源 run 和启动事件同事务写入，返回 202 与 runId。有效键按顺序取小写 attemptId、taskRef.taskRunId。READY 首跑两者都省略时会分配随机键，EXECUTED 重跑须提供新的有效键。同一空间、计划、有效键与请求摘要返回原运行。回执丢失时用 execution-attempts 接口查询。',
  'GET /api/v1/query-plans/{planId}/execution-attempts/{attemptId}':
    '供 SaaS 核对已提交的 v4 寻源请求，需要 acquisition:admission:read。使用原请求的实际有效键和 SHA-256，读取签发空间内可绑定任务的受理记录。404 只反映查询时未见可用记录，可能与尚未提交的 POST 交错。查询不会受理或启动新寻源。',
  'POST /api/v1/discovery-runs/{runId}/employee-protection':
    '仅限专用系统身份。按原暂停、原确认、本人和该次受理登记停止意图，同一依据重复登记保持首次标记。不可用于人工代停或重发调查。',
  'GET /api/v1/discovery-runs/{runId}/employee-protection':
    '仅限专用系统身份按原号只读核对登记。未登记或未查到不代表未受理。已登记也不能证明工作流、子项或计量全部结束。',
  'POST /api/v1/discovery-runs/{runId}/cancel':
    '停止深挖：向 Temporal 发取消请求。已完成公司的结果保留，未完成公司标 skipped（下一次 run 会重新排队），run 以 CANCELLED 收尾。已结束的 run 幂等返回当前状态。',
  'GET /api/v1/icps/{icpId}/feedback':
    'M2 反馈闭环：按来源/渠道/行业/国家聚合的接受率与拒绝理由分布，以及 ICP 建议卡（只给建议，人工采纳后才改 ICP）。',
  'POST /api/v1/icps/{icpId}/feedback/recompute':
    '重算该 ICP 的反馈聚合（幂等；通常由接受/拒绝动作自动触发，这里是手动补偿入口）。',
  'POST /api/v1/icps/outcomes/outreach/v2':
    '仅当前空间的 SaaS 外联派送服务可调用，需要 outreach:outcome:write。首次与同文重投均返回 HTTP 200 和首个回执，来源为测试时标 excluded_test，其余标 held。输入时间统一为六位小数的 UTC 时间，UUID 小写，证据按 kind、id 排序，意图按代码排序，对递归排序后的 JSON 用 SHA-256。该操作只持久签收，不参与学习。异文返回 409 EVENT_ID_CONFLICT，当前空间尚无前件返回 409 PARENT_PENDING，首次迟到及原事件重投命中已擦除联系人、联系点、消息或事件时均返回 410 OUTCOME_ERASED。',
  'GET /api/v1/discovery-runs/{runId}/events':
    'run 进度事件（append-only，按 seq 增量拉取）：阶段开始/完成、公司进出阶段、预算耗尽、租约跳过、run 收尾。用 ?after=<上次的 nextAfter> 断点续拉，事件可重放。',
  'GET /api/v1/discovery-runs/{runId}/jobs':
    'run 的公司级队列（快扫名单 + 深挖逐家状态：stage/粗判/精判/失败码/耗时），游标分页。',
  'GET /api/v1/source-channels':
    '渠道列表（状态/模式/类别/最近运行与失败率）。平台级渠道注册表，运营台读取（ops:read）。',
  'POST /api/v1/source-channels':
    '新建平台渠道（默认停用 DISABLED）。仅运营身份（ops:write）；配置按形态校验：crawl 需 https 列表页与选择器；api 需适配器名；import 直接可用。启用前必须登记许可、条款与 robots 结论。',
  'PATCH /api/v1/source-channels/{channelId}':
    '更新渠道配置/治理信息/状态，或整体替换 channel-manifest/v1（重存即置 probe_required=true）。仅运营身份（ops:write）。启用硬闸门：license+tosUrl+robots 结论齐全，robots=C 永不启用，crawl 仅允许 robots=A；manifest 渠道还需先通过 POST /test（否则 409 CHANNEL_PROBE_REQUIRED）。',
  'GET /api/v1/source-channels/{channelId}':
    '渠道详情：manifest 全量、健康摘要（熔断/连续失败/最近成功/停用原因）与认证密钥「已配置/未配置」状态——密钥值永不返回。仅运营身份（ops:read）。',
  'POST /api/v1/source-channels/{channelId}/test':
    '保存即测试（probe）：按已保存 manifest 试跑 1 页，落 source_channel_probe 与健康事件；产出 >0 且无错误才解除 probe_required。仅运营身份（ops:write）。平台出网围栏绑定未接入本进程时 fail-closed 503 CHANNEL_TEST_EGRESS_UNAVAILABLE。',
  'POST /api/v1/source-channels/{channelId}/preview':
    '试跑抓取通道（抓 1 页/前 20 条）。仅运营身份（ops:write）。抓取出网需要平台级抓取预算权威（platform.channel_crawl purpose），授权链落地前该端点 fail-closed 返回 409 CHANNEL_CRAWL_REQUIRES_PLATFORM_AUTHORITY。',
  'POST /api/v1/source-channels/{channelId}/run':
    '立即运行抓取通道（同 preview 的门槛与限额，仅运营身份 ops:write；失败率连续 3 轮 >30% 自动停用）。',
  'GET /api/v1/source-channels/{channelId}/records':
    '渠道最近物化的抓取记录（默认最近 50 条，limit 1–100，可按 reviewStatus=PENDING/APPROVED/REJECTED 过滤），包含公司、联系人、观察名单状态、计数和用于版本审核的 contentHash。仅运营身份（ops:read）。同一公司按渠道和去重键合并，相同内容重跑保留审核，已批准记录换版需重审。',
  'POST /api/v1/source-channels/{channelId}/records/review':
    '观察名单抽检（CH-7）：提交 recordIds 和 verdict 批量审查本渠道的 1–200 条记录并记录审核人和时间。可选 expectedContentHashes 是按记录 ID 对应 GET 返回的 contentHash 的对象，提交时须覆盖整批。任一版本不匹配返回 409 CHANNEL_RECORD_VERSION_CONFLICT，整批不变。仅有版本证明的 APPROVED 才可投影共享事实。仅提交 recordIds 和 verdict 仍会登记审核。已抽检 ≥20 条且 REJECTED 率 >20% 时渠道自动回 DISABLED（原因 RECORD_REJECTION_RATE，写健康事件）。仅运营身份（ops:write）。',
  'GET /api/v1/discovery-runs/{runId}':
    '发现运行的状态与统计（每源计数、归一、suppression）。completedAt 为空表示仍在跑。',
  'GET /api/v1/canonical-companies':
    '归一后的目标公司，游标分页；可用 ?status=NEW|ENRICHED|SUPPRESSED 过滤。',
  'GET /api/v1/canonical-companies/{id}':
    '公司详情：canonical 视图 + 联系人 + 字段级 Evidence（每个字段值来自哪一页、哪段原文）。需要 contact-discovery:read（只覆盖联系人数据面，不等于 personal-data:read）。',
  'GET /api/v1/contact-avatars/{contactId}/{version}':
    '供已授权 SaaS 服务读取个人缩略图。内部返回 Base64，浏览器使用 SaaS 同源 avatarUrl，读取失败回退姓名缩写。',
  'GET /api/v1/contact-avatars/{contactId}/{version}/preview':
    '合规管理员在确认照片归属前预览候选缩略图。仅在来源许可有效时可用。',
  'GET /api/v1/contact-avatars/company/{companyId}/candidates':
    '列出待核实的官网或供应商候选。每页最多 50 条，after 传上一页最后一个 version。',
  'POST /api/v1/contact-avatars/company/{companyId}/refresh':
    '合并重复的官网补全请求。仅入队，不触发新的付费搜索。',
  'POST /api/v1/contact-avatars/{contactId}/{version}/approve':
    '合规管理员确认照片属于本人并核对使用权后，提交 confirmed=true 并替换旧图。',
  'POST /api/v1/contact-avatars/{contactId}/{version}/reject':
    '工作空间管理员标错，删除该版本的缩略图和来源密文。保留期内该联系人的同图不再展示。',
  'POST /api/v1/canonical-companies/{id}/discover-contacts':
    '按需发现联系人（Waterfall 第 5 步，只对高价值企业调用）：先过 suppression，再抽取联系人。必须带 lawfulBasis；缺 body 会在消耗预算前以 CONTACT_DISCOVERY_LAWFUL_BASIS_REQUIRED 拒绝。需要 contact-discovery:read 与 compliance:manage。',
  'GET /api/v1/data-providers':
    '平台级数据源注册表（状态与成本）。DISABLED 相当于该数据源的 Kill Switch。需要 ops:read。',

  // ── Leads ─────────────────────────────────────────────────────────────────
  'POST /api/v1/icps/{icpId}/qualify':
    '对一个 ACTIVE ICP 的全部候选公司做六维评分，产出 Lead 与四个队列。异步，返回 202。',
  'GET /api/v1/leads':
    'Lead 列表，可按 ?icpId= 与 ?queue=recommended|needs_review|rejected|suppressed 过滤，按分数排序。',
  'GET /api/v1/employee-resources/{grantId}/run-summary':
    '仅按本次正式受理与获准交付的交集统计。无法证明的结果不返回数量。',
  'GET /api/v1/employee-resources/{grantId}/document':
    '核对项目、卖方、资料版本与用途。摘要许可不包含原件或 AI。',
  'POST /api/v1/employee-resources/{grantId}/evidence':
    '按获准的单一版本检索已批准陈述，或核对单一历史引用。禁止整企检索后过滤。',
  'GET /api/v1/employee-resources/{grantId}/content':
    '读取单份文件，核实字节与授权后交付，禁止复用存储链接。',
  'GET /api/v1/employee-resources/{grantId}/page/{pageNumber}':
    '返回一张经当前页码清单与摘要双重核实的页图。没有有效内容摘要时拒绝。',
  'GET /api/v1/employee-leads':
    '限 saas-customer-reader 和 customer:scoped:read。每次回查员工当前权限。query 先限定可见线索，再检索、计数和分页。limit 必填，续页须同时传 afterLeadId 与 orderVersion，结果变化返回 409。detail 只给单条摘要及获准的交付引用。legacy-handoff 仅核原跟进资格。后两项不接收查询参数。',
  'GET /api/v1/employee-leads/{leadId}/delivery':
    '限 saas-customer-reader 和 customer:scoped:read。核对员工责任、指定交付、原事件及当前合规状态。delivery 只返回公司摘要、合规公司渠道和可公开的岗位。company-check 仅复核原公司渠道。对象不可见返回 404，无法核实时拒绝读取。',
  'GET /api/v1/employee-leads/{leadId}/contacts':
    '限 saas-customer-reader 和 customer:scoped:read。candidates 只读本次交付已获准的联系人。verify 只核原跟进已选定的一人和一个邮箱点。无合格点可返回空数组。待复核姓名返回 null。权限回查或个人数据审计不可用时返回 503。',
  'GET /api/v1/employee-leads/{leadId}/avatars':
    '限 saas-customer-reader 和 customer:scoped:read。avatars 仅列已交付、姓名确定且有图的联系人。avatar 仅返回签名指定的联系人、邮箱点和照片版本。旧版草稿授权不能读取头像。权限回查或个人数据审计不可用时返回 503。',
  'GET /api/v1/lead-candidates':
    '机器候选只读视图（候选 ≠ 线索，不复制表）：候选行就是 qualify 产出的 lead，语义由 queue/fit_verdict/scored_at 与 score_detail.candidateBatchRef 组装。?runId=<qualify 工作流 run id> 只看该 run 的全部批次（批次引用前缀 qualify:<runId>:）；?icpId=/?queue= 收窄；按 scored_at 倒序、id 升序游标分页（limit 默认 50、上限 200）。runId 仅接受 [A-Za-z0-9-]{1,64}，否则 400。',
  'GET /api/v1/icps/{icpId}/lead-queues':
    '五个队列的计数（推荐 / 待确认 / 拒绝 / 禁联 / 制裁隔离）与队列依据（预置 / 评分 / 人工）。',
  'GET /api/v1/leads/{leadId}':
    'Lead 详情：六维分、规则逐条评估依据、公司与联系人、裁决历史。需要 personal-data:read。',
  'GET /api/v1/runs/{runId}/trace':
    'run 的决策轨迹（过程时间线）：源侦察员的选源/跳过原因与资格判定员的批量判定、被否候选，按时间升序键集分页（limit 默认 100、上限 200）；跨租户 404。需要 acquisition:read。',
  'GET /api/v1/leads/{leadId}/package':
    '交付读模型 LeadPackage：公司事实、建议联系路径、信号、证据 URL、原因码；不含具名联系人。历史证据为合成来源时返回 409（产品读一律隔离）。',
  'POST /api/v1/leads/{leadId}/outcomes':
    '回写线索结果（BI-23），只追加：可填相关性 1–5、意愿、原因码、备注、是否已联系。整条没有任何已填字段返回 400。需要 acquisition:review。',
  'POST /api/v1/leads/{leadId}/accept':
    '接受 Lead：→ QUALIFIED，并发出 LeadQualified，这是交给 Campaign 的出口。当前 suppression / 合规 / 制裁状态阻断交付时返回 409。',
  'POST /api/v1/leads/{leadId}/reject':
    '拒绝 Lead：→ REJECTED。必须带原因码，缺失返回 422 REASON_CODE_REQUIRED；自由文本放 reason。',
  'POST /api/v1/leads/{leadId}/sanctions-review':
    '制裁筛查的复核裁决（第五道门的人审）：判为误报则回落到正常队列并允许复发抑制；确认真命中则留在隔离，永不交付。',

  // ── Reports ───────────────────────────────────────────────────────────────
  'GET /api/v1/reports/weekly':
    '导出周报 CSV：该 ICP 下、指定 ISO 周（UTC，周一起）accept 的线索。每行写一条 EXPORT 判定到 policy_decision_log，被拒或被拦的行不导出；超过单次上限整份拒绝而不截断。需要 acquisition:export。',
  'GET /api/v1/reports/battle-csv':
    '导出 20 列受审计多通道作战清表 CSV：按 ICP 与可选 ISO 周汇总已交付线索的买方决策委员会轨道、S/A/B/C 通道分层、真实 Trigger 破冰钩子、60 词同事内推转介包、当地工作时区与拨号提示、D3 法域合规标签与 C 级转交话术，支持 maskEmails 前缀脱敏；每行复用 DataRights EXPORT 审计、制裁拦截、合成隔离与抑制过滤。需要 acquisition:export。',
  'POST /api/v1/reports/weekly/feedback':
    '上传客户填写后的周报 CSV 原文：按「线索 ID」列匹配、逐行校验，只追加写 lead_outcome，返回接受 / 拒绝 / 跳过计数与带文件行号的拒绝原因。',

  // ── Events ────────────────────────────────────────────────────────────────
  'GET /api/v1/events/{eventId}/ack-status':
    '读取某个事件的 ACK 状态。只有 ACKED 才代表已消费；404 不代表未消费。',
  'GET /api/v1/events':
    '拉取集成事件流（envelope 形状），参数 cursor / limit / type。游标与 ACK 互不影响，可以重放。',
  'POST /api/v1/events/ack':
    'ACK 已消费的事件（pull sink 的消费真值）。幂等：重复 ACK 计 0。',

  // ── JudgmentReview（判定质量 · P3 J17）──────────────────────────────────────
  'GET /api/v1/judgment-reviews':
    '人工复核队列：按优先级（P0 高价值 UNKNOWN 24h / P1 72h / P2 随机抽检 5 工作日 / P3 漂移与申诉 7 天）、到期时间升序返回待办任务，含公司名与当时判定；keyset 游标分页，可用 status/priority/limit 过滤。需要 acquisition:review。',
  'POST /api/v1/judgment-reviews/{id}/claim':
    '认领复核任务（queued → in_review）。同一复核人重复认领幂等；已被他人认领返回 409。需要 acquisition:review。',
  'POST /api/v1/judgment-reviews/{id}/resolve':
    '提交复核裁决：在一个事务里写入新的「人工判定」记录（append-only，model_requested=human）、把结论回流为金标候选（split=candidate）并将任务置 resolved；可对个别 criterion 覆写分数/label。需要 acquisition:review。',
  'GET /api/v1/judgments/stats':
    '复核队列统计：按状态/原因/优先级的分布与近 N 天 overturn rate（人工结论与原判定不一致的比例），用于 SLA 与质量报表。需要 acquisition:review。',
  'GET /api/v1/judgments/{id}':
    '单条判定明细：verdict、逐 criterion 的分数/证据/理由、模型与失败码；跨租户不可见（RLS）。需要 acquisition:read。',
  // ── Workspace ─────────────────────────────────────────────────────────────
  'PATCH /api/v1/workspace':
    '同步当前工作空间名称：trim 后长度须为 1–128（空串/超长返回 400 VALIDATION_ERROR），在 withWorkspace(RLS) 内执行幂等 upsert（支持尚未建档的懒创建空间），返回 200 { data: WorkspaceDto }。需要 acquisition:write。',
  'GET /api/v1/workspace/usage-summary':
    '只读查询当前工作空间的实体数量与存储用量：单次 withWorkspace(RLS) 事务内聚合 company_profile（未删）、seller_document（未删及配额上限）、icp_definition、discovery_run、canonical_company、canonical_contact，并经只读 SECURITY DEFINER RPC 汇总 generic_operation_artifact 计数与字节数。建站功能退役后，siteAssets 与 siteReleases 保留原有响应结构，各项均返回 0。需要 acquisition:read。',
  'POST /api/v1/internal/workspaces/{id}/purge':
    '服务身份触发整工作空间物理离网清理（x-service-token 鉴权，无 loopback 限制）：经 begin_workspace_purge_v1 落非 PII 回执并幂等启动 Temporal workspacePurgeWorkflow，依次取消运行中工作流、物理清理 ~145 张租户表及 3 个私有 MinIO 桶与 Redis 限流键。',
  'GET /api/v1/internal/workspaces/{id}/purge':
    '服务身份查询整工作空间物理清理回执状态（x-service-token 鉴权，withWorkspace RLS）：返回 PENDING / RUNNING / COMPLETED / FAILED 非 PII 审计计数与错误码；未触发返回 404。',

  // ── Agents（AI 底座 · M2 步 9b）───────────────────────────────────────────
  'GET /api/v1/ops-agents':
    '列出 agent 注册表：角色名、角色提示词版本、技能子集、模型与 loop 策略、平台启停状态；仅运营身份（ops:read）可读，租户调用返回 403。',
  'PATCH /api/v1/ops-agents/{agentKey}/status':
    '平台级启停（kill switch）：DISABLED 后该 agent 的对应回合对所有 workspace fail-closed（AGENT_DISABLED），worker 最迟 30 秒生效；未登记返回 404；需要 ops:write。',
});
