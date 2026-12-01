# Backend 产品范围

本页说明引擎的产品边界、个人数据隔离规则和 SaaS 接缝。运行配置见[当前系统](status/current.md)，实现见[当前架构](architecture/current.md)。

## 0. 术语表

| 术语                     | 意思                                                                                                                                                             |
| ------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **ICP**                  | 理想客户画像——客户告诉系统「我要找什么样的买家」（行业/国家/规模/排除条件/买家委员会角色）                                                                       |
| **Lead / 线索**          | 「某家公司 × 某个 ICP」的候选评估对象，带六维评分与四队列（推荐/待确认/拒绝/禁止）                                                                               |
| **LeadQualifiedPackage** | 本仓最终交付物：一条合格线索的**不可变快照包**（公司是谁+证据+评分+联系人+合规结论+建议动作），以事件发给 SaaS 平台                                              |
| **QGO**                  | 合格增长商机（北极星单位）——SaaS 平台把合格线索确认成的「值得销售跟进的机会」                                                                                    |
| **SAO**                  | 销售接受的商机——销售正式认领 QGO 并开始推进                                                                                                                      |
| **Suppression**          | 全局禁联名单——退订/投诉/删除请求过的对象，任何对外动作前第一道检查                                                                                               |
| **Reachability**         | 可达性——有没有可用的联系路径：公司级联系路径（官网联系页 / Impressum / 联系表单 / 供应商页，官网公开、未验证投递、不等于发送许可）或个人联系点，两者取大；联系不上的公司分再高也不进推荐队列 |
| **Evidence / 证据**      | 每个关键字段都记录「从哪来、什么时候、什么许可、多可信」，可回溯可删除                                                                                           |
| **DSR**                  | 数据主体请求——欧盟个人依法要求查看/删除其数据，必须能精确执行                                                                                                    |
| **Budget Grant**         | SaaS Control Plane 对适用执行路径（含 Site Builder BuildRun）签发的一次性、短期、请求绑定费用授权；本仓在 `enforce` 模式下验签并执行 durable reserve/settle/reconcile，不拥有订阅或 Credits 主账（与 `gain-saas` 预付积分钱包及引擎技术安全上限分开管理） |

## 1. 产品是什么

面向中国 B2B 出海企业的**海外增长机会操作系统**。主承诺（手册 §2.4 原文）：

> 客户告诉平台自己卖什么，平台主动判断去哪、找谁、为什么值得联系、如何表达、在哪些渠道执行，并把真实互动转成销售可接受的机会。

产品内核不是功能集合（研究+内容+视频+发布+Inbox），而是：

> **把客户模糊的出海目标，转化为有需求证据、身份可信、可联系、合规可用、销售愿意接手的海外客户机会，并用结果反馈持续提高机会质量。**

四问：① 去哪里（哪个市场值得进）② 找谁（哪些企业和角色匹配）③ 为什么现在（需求/意图/时机证据）④ 下一步怎么做（合法可达路径+证明有效）。

## 4. 本仓边界（获客情报后端）【已拍板 2026-07-10】

- **本仓 = 买家智能与机会资格引擎**：Understand → Target → Discover → Qualify → **LeadQualifiedPackage 交付**（=交付包 TA-007）。
- 本仓**不建、任何时候也不在本仓新增**：身份/用户/角色、Campaign、发送/触达、Conversation/Inbox、Opportunity/QGO/SAO、归因。现役 SaaS（`gain-saas`，2026-10-31 起取代已退役的 GrowthOS）消费 `LeadQualified` 事件维护合格线索快照并承载现役 QGO/SAO/Outcome 主状态（未来 QGO 宿主仍按 `PRD4-D4` 待定）；成交结果（QgoCreated/SalesAccepted/CommercialOutcomeVerified/LeadOutcomeRejected）**只回流为质量学习标签**，QGO 主状态不复制回本仓。
- **存储侧合规必须留在本仓**（个人数据在摄取/富集时已发生处理）：Data Rights、PII 分类、保留期、Suppression、DSR 删除。发送侧合规、Approval、ExecutionAuthorization 由 SaaS/执行系统负责，但**消费本仓的政策结论**。
- 边界判据一句话：动「人、权、审、发、看」不进本仓；动「挖、并、证、分、存」是本仓。
- **改边界的唯一途径**：修订 ADR-001 并经 SaaS 平台方（A）/接口层（B）/业务负责人三方书面确认——不存在其他「过流程就能加」的后门。
- **身份归属（已拍板）与两条硬规矩**：身份 SoR 维持在 SaaS 平台方（A，独立库），本仓只 JWKS 验签；为拦住交付包 AR-01/AR-02 风险，锁定：① **SaaS 平台方（A）的库永远不存业务对象**——Company/ICP/Lead/Campaign/Opportunity/QGO 唯一主数据在增长库；② **权限执行点在服务端**（接口层（B）claims→scopes），任何接口不信任前端提交的 role。详见 ADR-011。

> 现役注记（2026-11-28）。上述数据隔离约束按 ADR-011 原文保留。`gain-saas` 当前在同一套 [Prisma schema](https://github.com/mlhjyx/gain-saas/blob/main/apps/server/prisma/schema.prisma) 中维护 Workspace、Qgo、Sao 与 OpportunityOutcome。现役主状态按本节记录，最终 QGO 宿主仍由 `PRD4-D4` 裁决。

### 个人数据隔离红线

**严禁租户个人数据跨租户去重。** 租户上传、在租户侧发现或补全的联系人、邮箱、电话、个人画像等个人数据（PII）及其派生制品，只能在所属租户内识别和去重，禁止跨工作空间合并、比对或复用。租户对象存储按 `ws/{workspace_id}/` 前缀隔离，禁止跨租户做内容去重。ADR-003 的跨租户共享层（`platform_shared`）只存企业级公开事实。合规例外是全局禁联名单（Suppression，`outreach_global_suppression`），它使用带 pepper 的 HMAC-SHA256 跨租户比对退订、投诉、硬退信与法定禁联邮箱，仅用于阻止联系，不向其他租户提供联系人信息。现有实现差异见 [CON-DATA-001](governance/conflict-register.md#113-当前数据隔离差异)。

允许建立平台公开来源个人数据池，但每个池都必须满足以下约束。

- **C1** 只收平台从公开来源采集的数据。租户上传、在租户侧发现或补全的个人数据不得写入平台池。
- **C2** 个人字段必须加密存储，不得存明文。
- **C3** 跨越平台与租户边界或用于全局比对的摘要，必须带密钥或不含个人字段。不得对个人数据计算不加盐的摘要。
- **C4** 每个池必须设定保留期，支持按个人擦除，并防止已擦除的数据被重新写入。默认自最后一次观察到该联系人起 180 天清空个人联系字段并保留公司记录，平台采集变更事件保留 90 天，来源期限更短时从其规定，擦除墓碑不设到期。租户为自己的联系人发起 DSR 时联动擦除平台池中同一个人（按规范化邮箱或电话独立匹配，姓名须与规范化公司域名一起匹配）并写入平台墓碑，属于与全局禁联名单同类的例外，墓碑只存带密钥盲索引，仅用于阻止重新写入，任何租户均不可读取或比对。
- **C5** 平台池写入跨租户共享层的内容同样只能是企业级公开事实，不能确认属于企业的联系方式不得进入共享层。

平台池的现有实现差异与整改见 [CON-DATA-002](governance/conflict-register.md#113-当前数据隔离差异)。

## 4A. Site Builder 产品面与当前边界【2026-07-24 真值】

- **本仓负责**：注册建站、建站档案/素材/知识库、SiteSpec、固定 DAG 的 Temporal 构建、封闭组件渲染、预览与后续不可变 Release/发布能力；AI 只能执行有界 Task，不使用自由 Planner。
- **外部 SaaS 负责**：身份、Workspace 控制面、完整产品 UI、运营/商机/成交。Site Builder 不改变 ADR-001 对获客交付边界的定义。现役 `gain-saas` 租户端当前无 Site Builder 页面入口，正式冻结待 `PRD4-D1` 裁决，未来开放范围另待确定。
- **费用权威接缝（ADR-024）**：SaaS 是 subscription、Billing 与 Credits 的 SoR，并为正常产品 BuildRun 签发一次性 Budget Grant；本仓只验证 workspace/operation/request/cap（已有 Site 时也验证 site）、原子消费授权、执行持久预算账本并追加结算/对账。Backend 不另设隐藏的产品总金额门，产品 Grant 也不授权研发 Agent 或 operator 的 ad-hoc/evaluation 调用。
- **环境语义（ADR-024）**：development、pilot、production 采用同一产品运行路径和不可变制品；凭据、JWKS、endpoint、数据、资源和网络暴露可以独立配置，但不得替换业务实现、验证、持久化、费用、错误或 readiness 语义。测试替身与 fixture 不进入产品 composition root、Release 或用户站点。

## 6. 团队 ownership 与四接缝

| 方                                     | 拥有                                                                                                                         |
| -------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| SaaS 平台方（A，现役为 `gain-saas`）    | 身份/登录/角色、全部 UI、Campaign/触达/Inbox、Opportunity(QGO/SAO)/归因、Billing/Credits SoR、Site Builder Budget Grant 签发 |
| 接口层（B，同库）                      | JWKS 与 Budget Grant 校验、controller/DTO、OpenAPI 契约、事件拉取端点、roles→scopes 映射                                     |
| 本仓开发（C） | Company/ICP/Discovery/Identity/Signal/Contact/Lead/Suppression 应用服务 + Temporal 编排 + 存储侧合规                         |

四接缝：① **JWKS**——SaaS 平台方（A）签发登录凭证、我们只验签解出租户；② **Budget Grant**——SaaS 平台方（A）对正常产品 BuildRun 签发短期、一次性、workspace/operation/request 绑定金额授权（已有 Site 时也绑定 site），本仓不签发、不扩额；③ **事件出口**——合格线索以事件包交付，SaaS 拉取并 ACK，Site Builder 费用摘要通过事务性 Outbox 回报；④ **OpenAPI**——契约由代码自动生成、唯一真值，不造 mock；**关键 Schema（LeadQualified 快照、事件信封、统一信封、Budget Grant）在实现前先经接口层（B）/SaaS 平台方（A）评审**，code-first 仍是生成事实源。技术细节见 [architecture/current.md](architecture/current.md) §6-§7。
