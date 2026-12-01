# 标准场景与 Fixture 目录

> 文档 ID：`GOV-FE-005`
> 层级：`L1/L3 / Registry`
> 状态：`CURRENT`
> 事实 Owner：`OWN-QA-EVIDENCE`
> 产品批准范围：Gate 2 首个纵切及完整产品地图
> 工程核验基线：`origin/main@23d111f7b400403deb7466abf34ab709685b8376`

本目录为产品评审、设计、前端、后端、E2E、演示和指南提供同一组稳定场景 ID。它只登记 Fixture 语义和验收关系。

含 `AXIS=value` 的详细场景状态遵循[唯一七轴模型](terminology-and-status.md#6-多轴交付状态) `PRODUCT / UX / SOURCE / TEST / RUNTIME / RELEASE / PILOT_GA`；`UAT` 是证据限定词，其他 `*_EVIDENCE / *_GAP / *_QUALIFIER` 不得代替基态。旧 `TARGET_NOT_RUNNABLE` 等场景目录标签仍可用于不含轴的历史/目录行；一旦写详细轴，必须使用闭集基态。

本页定义场景及固定参照。SaaS 事件接收、幂等投影和验收覆盖读 [SaaS 状态](https://github.com/mlhjyx/gain-saas/blob/main/docs/status/current.md)。

## 1. Fixture 安全规则

- 所有公司、域名、人员、邮箱、认证、询盘和商业结果必须明确合成；禁止复制真实客户、联系人或生产数据。
- 二进制/视觉资产必须自产、公共领域或有可证明许可；Readdy、竞品截图和未知权利素材只可人工参考，不能进入共享 Fixture。
- Fixture ID 表示可复用数据意图，不表示文件已经落盘。`manifest_status=CATALOG_ONLY` 时，测试不得假设路径存在。
- 时间、locale、外部依赖、预算和错误注入必须可固定；不得依赖“今天”“随机网络失败”或不可复现模型输出。
- 生产事件或运行证据必须脱敏并进入独立 Evidence/Release Bundle，不能反向污染标准 Fixture。

## 2. 初始 Fixture manifest

| Fixture ID | 内容 | 默认值 | 数据/权利等级 | Manifest status | Owner |
|---|---|---|---|---|---|
| `FX-FE-WS-001` | 合成 Workspace 与角色 | `Northstar Export Lab`；operator/approver/admin 三个合成账号 | 无真实 PII；内部测试 | `CATALOG_ONLY` | `OWN-QA-EVIDENCE` |
| `FX-FE-COMPANY-001` | B2B 精密零部件企业 | `Northstar Precision Components Co., Ltd.`；中国；泵阀/机加工；明确“虚构” | 合成企业事实 | `CATALOG_ONLY` | `OWN-QA-EVIDENCE` |
| `FX-FE-OFFERING-001` | 合成产品目录 | 两个产品、参数、目标市场；含一个缺失字段 | 合成 | `CATALOG_ONLY` | `OWN-QA-EVIDENCE` |
| `FX-FE-DOC-001` | 合成企业 PDF | 产品手册、认证声明、一个故意冲突字段 | 自产文本/无第三方版权 | `CATALOG_ONLY` | `OWN-QA-EVIDENCE` |
| `FX-FE-CLAIM-001` | Claim/Evidence 组合 | approved、needs_review、conflict、expired、revoked 各一条 | 合成事实/证据 | `CATALOG_ONLY` | `OWN-QA-EVIDENCE` |
| `FX-FE-BUYER-001` | 客户开发合成样例 | ICP、两个公司、一个不可达 Lead、一个 qualified package | 合成公司/联系人 | `CATALOG_ONLY` | `OWN-QA-EVIDENCE` |
| `FX-FE-CAMPAIGN-001` | 目标增长计划 | Goal、Audience snapshot、Draft/Approved Content、渠道与预算 | 合成业务数据 | `CATALOG_ONLY_TARGET` | `OWN-QA-EVIDENCE` |
| `FX-FE-CONTENT-001` | 内容与事实引用 | 两语言三版本；approved/unsupported/revoked Claim refs | 合成文本；资产权利另证 | `CATALOG_ONLY_TARGET` | `OWN-QA-EVIDENCE` |
| `FX-FE-CONVERSATION-001` | 入站会话 | reply/duplicate/spam/opt-out/identity ambiguity/ACK unknown | 合成个人数据；用途/保留待定 | `CATALOG_ONLY_BLOCKED` | `OWN-DATA-PRIVACY` |
| `FX-FE-OPPORTUNITY-001` | 商机生命周期 | candidate/QGO/SAO/rejected/closed + verified/unverified outcome | 合成商业数据 | `CATALOG_ONLY_TARGET` | `OWN-QA-EVIDENCE` |
| `FX-FE-INSIGHT-001` | 指标与成本读模型 | current/stale/partial/no-data；reported/estimated/unknown cost | 合成指标；口径待定 | `CATALOG_ONLY_BLOCKED` | `OWN-DATA-PRIVACY` |
| `FX-FE-CONTROL-001` | 团队/集成/套餐/事故 | pending invite、last admin、expiring OAuth、quota、break-glass request | 合成控制面数据 | `CATALOG_ONLY_BLOCKED` | `OWN-QA-EVIDENCE` |

当前[分析、测试与发布证据规范](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/12-analytics-testing-and-release-evidence.md#4-%E6%A0%87%E5%87%86%E5%9C%BA%E6%99%AF%E4%B8%8E-fixture)和 [Site 运营验收](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/modules/independent-site-management/operations-and-acceptance.md#4-%E6%A0%87%E5%87%86-fixture-manifest)已定义 manifest 字段；实际版本、文件路径/schema、seed/reset 命令、预期 hash、适用环境、清理策略和 License evidence 均未创建，因此继续 `CATALOG_ONLY`。

## 3. Shell 与跨域场景

| Scenario ID | Actor / goal | Preconditions + Fixture | 关键步骤与预期 | Recovery / fallback | 状态 | Owner |
|---|---|---|---|---|---|---|
| `SCN-FE-SHELL-001` | ACT-002 进入正确 Workspace | `FX-FE-WS-001`；有效/过期 token、两个 Workspace | 登录后选择 Workspace；深链先校验 tenant/permission；403/404 不泄漏对象存在性 | 会话失效可重新登录并恢复安全目标；无权限不展示数据 | `TARGET_NOT_RUNNABLE`；正式 SaaS 合同缺 | `OWN-SAAS-PLATFORM` |
| `SCN-FE-SHELL-002` | ACT-002 切换 Workspace 不串线 | 两个 Workspace、各有获客运行 | 切换后清空对象缓存、搜索、订阅和返回路径；旧深链重新鉴权 | 离线或切换失败保留原 Workspace 并明确状态 | `TARGET_NOT_RUNNABLE` | `OWN-SAAS-PLATFORM` |
| `SCN-FE-SHELL-003` | ACT-005 从审批聚合进入 Claim | pending Claim + 无权/有权 approver | 聚合页只读；决定写回 Claim/Approval；显示 Evidence 和影响范围 | 合同缺时显示运营兜底，不提供自动批准 | `BLOCKED`：Claim public review + SaaS Approval 缺 | `OWN-SAAS-PLATFORM` |

## 6. 客户开发与外部接缝场景

| Scenario ID | Actor / goal | Preconditions | 关键预期 | 状态 | Owner |
|---|---|---|---|---|---|
| `SCN-FE-BUYER-001` | ACT-002 查看可解释客户池 | `FX-FE-BUYER-001` | 显示来源、资格、Reachability、拒绝原因；不可达高 Fit 不进入推荐 | `MAP_ONLY/BACKEND_CODE_BACKED`；冻结已解除，M1 后重验，前端未接 | `OWN-BUYER-BE` |
| `SCN-FE-BUYER-003` | ACT-002/ACT-005 读候选文档并提交四种反馈 | 一次性测试库内显著标记 SYNTHETIC 的卖方、Offering/Claim/Evidence/文档和候选；真实 app_user + FORCE RLS | 冷读回稳定 ID/hash；四反馈追加版本；同 key 重放/异体冲突/并发 CAS；只读历史、跨租户/公司拒绝、删源不回挂、零模型/搜索/执行 | `PRODUCT=APPROVED; UX=NONE; SOURCE=PARTIAL_AS_BUILT; TEST=INTEGRATION_PASS; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=UNVERIFIED; PILOT_GA=INTERNAL_ONLY; UAT=NOT_RUN`；不是真实市场有效性或买家公司发现验收 | `OWN-BUYER-BE` |
| `SCN-FE-BUYER-004` | ACT-002/ACT-005 发起明确市场候选意图、受控生成并恢复 | 一次性测试库内显著 SYNTHETIC 的合法 Offering/已审批 Claim；真实 app_user、真实 Router/预算/ACK 与合成 provider | prepare/quote 零 wire；精确目的/意图授权与逻辑总帽；完整材料/上下文拒绝；并发只一次；合法空/非空；删改源/新意图/反馈不覆盖；B1/ACK/终态原子回滚；冷读、旧 JWT/闭账恢复；UNKNOWN 零新 wire、零伪消费 | `PRODUCT=APPROVED; UX=NONE; SOURCE=PARTIAL_AS_BUILT; TEST=INTEGRATION_PASS; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=UNVERIFIED; PILOT_GA=INTERNAL_ONLY; UAT=NOT_RUN`；不是实际市场、模型效果或下游买家/触达验收 | `OWN-BUYER-BE` |
| `SCN-FE-HANDOFF-001` | ACT-004 接收 qualified package | immutable package + Outbox；Program C service principal | server consume `LeadQualifiedPackage` → validate schema/scope/workspace/privacy → transaction writes receipt + unique Opportunity `CANDIDATE` + QualificationSnapshot → commit → Backend ACK；浏览器不消费/ACK | `PRODUCT=APPROVED; UX=NONE; SOURCE=PARTIAL_AS_BUILT; TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=NOT_IMPLEMENTED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; UX_GAP=NOT_IMPLEMENTED; SOURCE_EVIDENCE=BACKEND_PRODUCER_CODE_BACKED; SOURCE_GAP=PROGRAM_C_CONSUMER_NOT_IMPLEMENTED; TEST_GAP=PROGRAM_C_NOT_IMPLEMENTED; RELEASE_GAP=PROGRAM_C_NOT_IMPLEMENTED` | `OWN-SAAS-PLATFORM` |
| `SCN-FE-HANDOFF-002` | ACT-004 回写 Outcome | SaaS Opportunity closed | 只回传结构化学习标签，不覆盖 Lead/Company 主状态 | `EXTERNAL_OWNED` | `OWN-SAAS-PLATFORM` |
| `SCN-FE-HANDOFF-003` | Program C 安全重放交接 | 同一 event 并发/重放 10 次；service restart；commit 后 ACK 丢失 | event/business-intent idempotency + digest comparison；只写一个 receipt、一个 Opportunity 和一个 snapshot；保持 durable `ACK_PENDING` 并安全 reconcile，不二次 materialize | `PRODUCT=APPROVED; UX=NONE; SOURCE=NOT_IMPLEMENTED; TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=NOT_IMPLEMENTED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; PRODUCT_EVIDENCE=APPROVED_PHASE_0_SPEC; UX_GAP=NOT_IMPLEMENTED; SOURCE_GAP=PROGRAM_C_NOT_IMPLEMENTED` | `OWN-SAAS-PLATFORM` |
| `SCN-FE-HANDOFF-004` | Program C 拒绝非法或受限制交接 | payload digest drift、错误 workspace/scope、`RESTRICTED` 且无 `personal-data:read`、DSR/retention/suppression 命中 | quarantine/deny；不泄漏受限数据，不创建 Opportunity，不 ACK 非法 payload；保留有界审计和安全恢复路径 | `PRODUCT=APPROVED; UX=NONE; SOURCE=NOT_IMPLEMENTED; TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=NOT_IMPLEMENTED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; PRODUCT_EVIDENCE=APPROVED_PHASE_0_SPEC; UX_GAP=NOT_IMPLEMENTED; SOURCE_GAP=PROGRAM_C_NOT_IMPLEMENTED` | `OWN-SAAS-PLATFORM` |

## 7. 地图级跨域场景

这些场景保证产品域没有丢失关键成功、失败和下一动作，但均未创建 Fixture 文件、正式合同、前端或测试。`MAP_ONLY/TARGET_NOT_RUNNABLE` 不能用于 Release 验收。

| Scenario ID | Capability / actor result | Preconditions + Fixture | 关键验收与恢复 | 当前状态 / Owner |
|---|---|---|---|---|
| `SCN-FE-TRUTH-001` | 企业事实审查 | `FX-FE-COMPANY-001`、`FX-FE-DOC-001`、`FX-FE-CLAIM-001`；operator+approver | 提案→Evidence→冲突/审核→限范围批准；无 allowed action 时只读阻塞 | `MAP_ONLY/PARTIAL_BACKEND` / `OWN-TRUTH-BE` |
| `SCN-FE-TRUTH-002` | Claim 撤销影响消费者 | approved Claim 已被内容引用 | 撤销阻止新消费并产生影响任务；不静默改历史快照 | `MAP_ONLY/BLOCKED` / `OWN-TRUTH-BE` |
| `SCN-FE-TRUTH-003` | 知识/素材部分成功与删除 | `FX-FE-DOC-001`、`FX-FE-ASSET-001`；一 ready、一 failed、一 referenced | 保留 ready、解释 failed；referenced 删除失败并给解除路径 | `MAP_ONLY/PARTIAL_BACKEND` / `OWN-TRUTH-BE` |
| `SCN-FE-BUYER-002` | ICP 到可解释推荐 | `FX-FE-BUYER-001` | 规则/回测→发现/部分失败→四队列；不可达高 Fit 不推荐 | `MAP_ONLY/BACKEND_CODE_BACKED/NOT_DEV_READY` / `OWN-BUYER-BE` |
| `SCN-FE-GROWTH-001` | Campaign 从目标到 Dry Run | `FX-FE-CAMPAIGN-001` + `FX-FE-CONTENT-001` | 固化 Audience/Claim/content/channel/cost 风险；差异后重新批准 | `TARGET_NOT_RUNNABLE` / `OWN-SAAS-PLATFORM` |
| `SCN-FE-GROWTH-002` | 未批准事实阻止执行 | `FX-FE-CONTENT-001` 引用 revoked/unsupported Claim | 深链 Evidence/审核；不允许生成内容绕过事实门 | `TARGET_NOT_RUNNABLE` / `OWN-SAAS-PLATFORM` |
| `SCN-FE-GROWTH-003` | 渠道部分成功与 ACK unknown | `FX-FE-CAMPAIGN-001`；两渠道/三目标，一成功/失败/未知 | 逐目标回执；只重试可重试失败，未知先对账 | `TARGET_NOT_RUNNABLE` / `OWN-SAAS-PLATFORM` |
| `SCN-FE-GROWTH-004` | Suppression/授权/预算 fail-closed | `FX-FE-CAMPAIGN-001`；受众含禁联、授权过期、额度变化 | Dry Run 阻止越权目标，要求新授权；不扩大名单 | `TARGET_NOT_RUNNABLE` / `OWN-SAAS-PLATFORM` |
| `SCN-FE-ENGAGE-001` | 入站回复到会话分派 | `FX-FE-CONVERSATION-001` | 去重/身份关联/opt-out→分派；不确定身份进入待确认 | `TARGET_NOT_RUNNABLE` / `OWN-SAAS-PLATFORM` |
| `SCN-FE-ENGAGE-002` | Lead package 到 Opportunity candidate/QGO | `FX-FE-BUYER-001` + `FX-FE-OPPORTUNITY-001` | Program C server consume → validate schema/scope/workspace/privacy → transaction writes receipt + unique candidate + QualificationSnapshot → commit → Backend ACK；ACK 不明保持 `ACK_PENDING`；Evidence 完整后仍须人工 QGO | `PRODUCT=APPROVED; UX=NONE; SOURCE=PARTIAL_AS_BUILT; TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=NOT_IMPLEMENTED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; PRODUCT_EVIDENCE=APPROVED_PHASE_0_SPEC; UX_GAP=NOT_IMPLEMENTED; SOURCE_EVIDENCE=BACKEND_PRODUCER_CODE_BACKED; SOURCE_GAP=PROGRAM_C_CONSUMER_NOT_IMPLEMENTED; TEST_GAP=PROGRAM_C_NOT_IMPLEMENTED; RELEASE_GAP=PROGRAM_C_NOT_IMPLEMENTED` / `OWN-SAAS-PLATFORM` |
| `SCN-FE-ENGAGE-003` | QGO→SAO→Outcome | `FX-FE-OPPORTUNITY-001` | 销售接受带 Owner/next step；Outcome provisional→verified；追加审计 | `TARGET_NOT_RUNNABLE` / `OWN-SAAS-PLATFORM` |
| `SCN-FE-INSIGHT-001` | 指标下钻和数据缺口 | `FX-FE-INSIGHT-001` | 显示口径/时区/权限/新鲜度；partial 不补 0；下钻 canonical object | `TARGET_NOT_RUNNABLE` / `OWN-SAAS-PLATFORM` |
| `SCN-FE-INSIGHT-002` | 成本和归因不确定性 | reported/estimated/unknown；样本不足 | 保持来源和未知；归因不充分显示 inconclusive | `TARGET_NOT_RUNNABLE` / `OWN-DATA-PRIVACY` |
| `SCN-FE-CONTROL-001` | 成员邀请/移交/停用 | `FX-FE-CONTROL-001` | last-admin 保护、任务/审批移交、有效权限预览和审计 | `TARGET_NOT_RUNNABLE` / `OWN-SAAS-PLATFORM` |
| `SCN-FE-CONTROL-002` | 集成授权、过期和退出 | expiring OAuth、partial scope、provider outage | secret 不回显；受控重授权/移除/导出；业务对象不丢 | `TARGET_NOT_RUNNABLE` / `OWN-SAAS-PLATFORM` |
| `SCN-FE-CONTROL-003` | 套餐降级和运营事故 | quota exceed + break-glass request | 展示影响/生效时间；运营最小权限、审批、限时、全审计 | `TARGET_NOT_RUNNABLE` / `OWN-SEC-COMMERCIAL` |

## 8. 失败类别覆盖

| 失败/边界类别 | 必须覆盖的 Scenario |
|---|---|
| 无会话、无 Workspace、无权 | `SCN-FE-SHELL-001/002/003` |
| ACK 不明、幂等与重复 | `SCN-FE-HANDOFF-003`、`SCN-FE-ENGAGE-002` |
| 权利、批准、撤销与个人数据 | `SCN-FE-HANDOFF-004` |
| 客户开发恢复、跨仓 ownership 与交接事务 | `SCN-FE-BUYER-001`、`SCN-FE-HANDOFF-001..004` |
| 外部执行、回执和未知 ACK | `SCN-FE-GROWTH-001..004` |
| 会话、商机与 Outcome | `SCN-FE-ENGAGE-001..003` |
| 指标缺口、成本与归因不确定性 | `SCN-FE-INSIGHT-001/002` |
| 成员、集成、套餐和平台运营 | `SCN-FE-CONTROL-001..003` |

## 9. 场景升级门

场景从 `CATALOGED` 升级时必须同时记录：

1. Fixture manifest 版本、生成/seed/reset 方法和 License/PII 检查；
2. 关联 Capability、Journey、Page、Object、Contract 和 Decision ID；
3. 正常、等待、空、冲突、失败、取消、恢复和人工兜底中的适用变体；
4. 自动测试文件、运行环境、提交、时间和实际结果；
5. 产品、设计、前端、后端、QA、运营各自验收范围；
6. 任何不可执行依赖和不得声称的用户承诺。

AI 生成场景或自评不能成为唯一 Evidence Owner。当前保留地图级 Scenario/Fixture 目录；测试代码、Fixture 文件、seed/reset 和真实数据仍未创建，必须由后续明确授权和真实 QA/数据 Owner 承接。
