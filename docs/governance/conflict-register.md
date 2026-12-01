# 冲突与开放决策登记

> 文档 ID：`GOV-FE-006`
> 层级：`L1 / Registry`
> 状态：`CURRENT`
> 事实 Owner：`OWN-DOC-GOV`
> 决策基线：Gate 2 推荐组合、`DEC-FE-P4-001..011`、`DEC-FE-P5-001..010`、`DEC-FE-P6-001..012`、`DEC-FE-P7-001..012` 与 `DEC-FE-P8-001..012` 于 2026-07-20 获产品负责人批准；`DEC-AIDEV-001..002` 于 2026-07-24、`DEC-AIDEV-003` 于 2026-07-25 获产品负责人批准；`DEC-FE-POSTGATE-001` 于 2026-08-02 获产品负责人批准；2026-07-23 文档瘦身授权仅取代其中历史工作包处置方式
> 当前工程核验基线：`origin/main@d2c93dd6bea0348381286558896b395c84945171`；Program A historical delta-audit base=`23d111f7b400403deb7466abf34ab709685b8376`，closing packet=`91cae351795cceced59893bcf552c2b502a4ebaa`，clean、`MERGE_HEAD=NONE`、在 `ed615d1b` 后有 41 commits；`b57af498` 是整合 historical base `23d111f7` 的 two-parent provenance。该 packet 不是已接纳的 Program A source，任何后续 head/dirty/index/merge 变化均须重开 delta audit。
> 注（2026-11-02）：上一行是 2026-08 那次 G0 审计的 provenance；当前工程门裁决与事实基线以 [status/current.md](../status/current.md) 为准。
> 注（2026-11-28，D3 事实校准）：现役 SaaS 应用仓已明确为 [gain-saas](https://github.com/mlhjyx/gain-saas)（Vue 3 / Vben 5 / Ant Design Vue 前端、控制面、现役 QGO/SAO/Outcome、钱包源码与 R4 平台权威；2026-10-31 起取代已退役的 GrowthOS）。下表保留既有全部 Decision / Conflict / Blocker ID、原始状态与安全默认，不擅自将未获独立批准的 `OPEN_DECISION` 或 `INPUT_BLOCKED` 改为 `RESOLVED`，仅对「现役仓归属、GrowthOS 退役与现役 QGO 源码」补齐带日期注记。

本表是 Conflict/Decision ID、当前状态、唯一 Owner 和裁决位置的当前唯一登记。方案比较、作者 dry-run 和阶段审批过程保留在 Git/PR；稳定结论、阻塞项和后续替代必须回写本表或相应主题事实源。

## 1. 状态

| 状态 | 含义 |
|---|---|
| `RESOLVED` | 矛盾已由明确权威/Decision 关闭，后续文档只引用裁决 |
| `RESOLVED_WITH_REMEDIATION` | 事实/边界已裁决，但旧实现、文档或安全处置仍需独立收口 |
| `MITIGATED` | 当前有防误读护栏，根因仍在后续 Gate |
| `OPEN_DECISION` | 需要产品/设计/技术/合规 Owner 拍板 |
| `CONTRACT_BLOCKED` | 产品方向可继续，但缺机器合同，不能进入 Dev-Ready/用户承诺 |
| `INPUT_BLOCKED` | 缺仓库、Owner、设计源、数据或外部输入 |
| `PARKED` | 已知但属于后置阶段或冻结产品面 |
| `HOLD_OWNERSHIP` | 活跃或未解决的单 writer/schema/migration 责任碰撞；在记录 exact owner、head 与非破坏性 disposition 前，不得继续受该碰撞影响的实现、集成、migration、runtime 或 release。与该 seam 无依赖且已有独立 owner 的工作不被本状态自动冻结 |

## 1.1 当前 Global Product Program ownership 与接口

本节把 Phase 0 计划 和 [current status](../status/current.md) 的当前裁决写入唯一治理登记。它是对 `.superpowers/sdd/2026-08-29-global-product-program-phase0/ab-three-way-audit.md` 的简要治理结论，而非对其 85 条 assertion 的复制；完整工作证据仍仅保留在该 ignored audit，直至后续已接纳 successor 决定是否创建 tracked handoff。

| Decision ID | 当前裁决 | 状态 | Decision Owner | 裁决位置 |
|---|---|---|---|---|
| `DEC-GPP-001` | 用户已批准 Program A/B/C ownership 与固定接口。 | `APPROVED` | `OWN-PRODUCT` | 本节及 `ADR-025` |

| Conflict ID | 主题 | 当前状态 | 唯一 Owner | 审计事实与处置 |
|---|---|---|---|---|
| `CON-GPP-001` | Program A Task 5.2 与 Program B 的 Raw/Identity/Canonical/Discovery ownership 重叠。 | `RESOLVED_WITH_REMEDIATION` | `OWN-PRODUCT` | PR #424 固定 owner/seam 与 mega-branch `NON_DEPLOYABLE / PROVENANCE_ONLY` disposition；PR #425 merge/readback `d2c93dd6bea0348381286558896b395c84945171` 将唯一 `GPP-B-LINEAGE-001` card/writer 写入 current main。ownership collision 已关闭；四个 Task 5.2 commits 与五个 B-owned deltas 继续按 ADR-025 分类，G2/G3 产品实现仍未接纳。 |

| Blocker ID | 阻塞 | Accountable Owner | 最新关闭条件 | 安全默认 |
|---|---|---|---|---|
| `BLK-GPP-001` | Ownership/provenance collision 已由 PR #424 与 PR #425 current-main readback 关闭。 | `OWN-PRODUCT` | `RESOLVED` at `main@d2c93dd6bea0348381286558896b395c84945171`；若 Program A head/index/worktree/merge 移动、出现第二 writer/card、或隔离提交进入 successor/migration/deploy，则重新打开 G0。 | `RESOLVED`；不授权 Discovery 产品实现，后续仍受 G2/G3、费用、runtime 与发布门约束。 |

| Card ID | 当前状态 | 唯一 writer | Exact base / scope |
|---|---|---|---|
| `GPP-B-LINEAGE-001` | `ADMITTED / ZERO_PRODUCT_CODE / CURRENT_MAIN_READBACK_PASS` | `codex/discovery-query-materialization-successor` | initial base=`c7e39e050b2f30ed9ff155aec139ff206fb850d0`；PR #425 merge/readback=`d2c93dd6bea0348381286558896b395c84945171`；scope 仍仅为 Program B ACK identity、index-preserving Raw resolution 与 Provider-owned company lineage。旧 A mega-branch 继续 `NON_DEPLOYABLE / PROVENANCE_ONLY`；G0 ownership 已关闭，但本卡不授权 G2/G3 产品实现。 |

固定接口仅为：

```text
ExecutionAuthority
→ ToolOperationSubject
→ B-owned QueryReceipt
→ B-owned RawSourceRecord UUID
→ B-owned IdentityLink / CanonicalCompany UUID
→ A-owned append governed child/relation primitive
→ Domain ACK
```

当前 B gaps 仅作实现前记录：Trade Fair/Public Web/Directory 的 provider causal-receipt DTO 已存在，但仍是 optional、unconsumed 的 producer-side DTO；它只改善 causal receipt coverage，未持久化 per-operation header、dense `recordIndex→RawUUID`、Raw→Canonical/terminal outcomes 或 B→A generic relation calls，也未完成 exact replay/final ACK readiness。本登记不暗示这些缺口已实现、已验证或获授权施工。

## 2. Gate 2 已批准决议

| Decision ID | 批准内容 | 状态 | Decision Owner | 唯一回写位置 |
|---|---|---|---|---|
| `DEC-FE-P2-001` | 首批目标客户为 B2B 制造、工贸一体、传统出口企业 | `APPROVED_AT_GATE_2` | `OWN-PRODUCT` | [能力登记](capability-register.md) |
| `DEC-FE-P2-002` | 海外增长/外贸运营为默认日常操作者 | `APPROVED_AT_GATE_2` | `OWN-PRODUCT` | capability/scenario actor mapping |
| `DEC-FE-P2-003` | 一级 IA 采用“今日/客户开发/独立站管理/增长执行/互动与商机/洞察” | `APPROVED_AT_GATE_2` | `OWN-PRODUCT` | capability area mapping；Phase 4 写正式 IA |
| `DEC-FE-P2-004` | 首个纵切为资料与信任→Build/取消/恢复→可信开发预览 | `APPROVED_AT_GATE_2` | `OWN-PRODUCT` | Site child capability + traceability |
| `DEC-FE-P2-005` | Claim 必须 fail-closed；优先自助审核合同，否则受控运营兜底且显式阻塞 | `APPROVED_WITH_CONDITION` | `OWN-PRODUCT` | `CAP-SITE-CLAIM-001` + Scenario 009/010 |
| `DEC-FE-P2-006` | 保持 Company/Buyer/Site 与 SaaS 对象 ownership；旧 Spring 不改变边界 | `APPROVED_AT_GATE_2` | `OWN-PRODUCT` | [核心对象登记](core-object-register.md) |
| `DEC-FE-P2-007` | 首批用户可见承诺止于可信开发预览 | `APPROVED_AT_GATE_2` | `OWN-PRODUCT` | capability register；Publish 等后置 |
| `DEC-FE-P2-008` | `MET-SITE-001..014` 与反指标方向获批；目标值待基线 | `APPROVED_WITH_CONDITION` | `OWN-PRODUCT` | Phase 4 analytics contract；数据/隐私 Owner 待指派 |
| `DEC-FE-P2-009` | 正式前端仓库/Owner/设计源未确定时继续作为 blocker | `OPEN_DECISION` | `OWN-PRODUCT` | §5 `BLK-FE-001`、`BLK-FE-002` |

## 3. Phase 1 冲突状态迁移

| Conflict ID | 主题 | 当前状态 | 唯一 Owner | 裁决或下一动作 |
|---|---|---|---|---|
| `CON-FE-001` | `/global/frontend` README 称空但实际有源码 | `RESOLVED` | `OWN-SAAS-FE` | 定义为 `LOCAL_UNCONTROLLED` Mock 原型；不再用 README 判断空/非空 |
| `CON-FE-002` | 本地前端无 Git provenance，却写阶段完成 | `INPUT_BLOCKED` | `OWN-SAAS-FE` | 正式 repo/remote/CI/deploy 未提供；原型不得升级为发布真值（2026-11-28 注：现役 SaaS 前端已定位于 [gain-saas](https://github.com/mlhjyx/gain-saas) `apps/web`，具备 remote、CI 与本机 SPA 制品；`/global/frontend` 原型仍不得升级，独立站前端施工 Owner 与验收仍按 `BLK-FE-001` 保留） |
| `CON-FE-003` | 旧 Spring identity 与 JWKS/Workspace 边界冲突 | `RESOLVED_WITH_REMEDIATION` | `OWN-SAAS-PLATFORM` | product scope 已裁决 SaaS identity；旧服务隔离/安全处置另立任务 |
| `CON-FE-004` | Mock 页面被称为“完成” | `RESOLVED` | `OWN-DOC-GOV` | 统一使用多轴状态，页面数量不再作为交付状态 |
| `CON-FE-005` | 多套一级导航 | `RESOLVED` | `OWN-PRODUCT` | `DEC-FE-P2-003` 六项 IA |
| `CON-FE-006` | Word Next.js 与本地 Vite/React 技术栈冲突 | `OPEN_DECISION` | `OWN-SAAS-FE` | 正式 repo、部署、团队与迁移证据出现后再做技术方案（2026-11-28 注：现役 `gain-saas` 前端为 Vue 3 / Vben 5 / Ant Design Vue；Next.js/React、双端改造与去租户化仍属待定后续输入，维持 `OPEN_DECISION`） |
| `CON-FE-007` | 主工作区用户删除/未跟踪资料与分支基线不同 | `MITIGATED` | `OWN-DOC-GOV` | 主工作区现场不恢复、不修改；文档分支只登记 provenance |
| `CON-FE-008` | `CLAUDE.md` 与 `AGENTS.md` 当前真值冲突 | `RESOLVED` | `OWN-SITE-BE` | `AGENTS.md` 是执行入口，CLAUDE 仅兼容历史 |
| `CON-FE-009` | 独立站管理被原型放在 secondary | `RESOLVED` | `OWN-PRODUCT` | 一级产品区域；公开站是输出 |
| `CON-FE-010` | 旧 Spring 默认秘密/管理员种子/JWT fallback 风险 | `OPEN_DECISION` 安全处置 | `OWN-SEC-COMMERCIAL` | 不探测、不复制；由有效 Owner 轮换/封存并审计历史 |
| `CON-FE-011` | 原型只接旧 API，未接本仓 OpenAPI | `RESOLVED` 事实 / `INPUT_BLOCKED` 实施 | `OWN-SAAS-FE` | 机器 OpenAPI 是合同真值；正式前端未定位前不施工（2026-11-28 注：现役 `gain-saas` 已通过 `packages/engine-client` 固定消费本仓 OpenAPI 合同；旧原型不作为基线，Site Builder 前端未接入） |
| `CON-FE-012` | architecture 曾手写 OpenAPI 总数并与机器合同漂移 | `RESOLVED` | `OWN-SITE-BE` | 权威文档已删除总数；当前只从机器 OpenAPI 即时解析 |
| `CON-FE-013` | `INTEGRATION.md` 的 R3-B1 范围与当前 R3-B2/M1-d 合同漂移 | `OPEN_DECISION` 文档整改 | `OWN-SITE-BE` | Phase 4/5 按 operationId/生成类型写接入；当前以 OpenAPI+代码为真 |
| `CON-FE-014` | 原型展示发布/域名/分析/询盘等超范围承诺 | `RESOLVED` | `OWN-PRODUCT` | `DEC-FE-P2-007`；对应 Capability 保持后置状态 |
| `CON-FE-015` | 开发预览与生产 Release/Publish 混写 | `RESOLVED_WITH_REMEDIATION` | `OWN-PRODUCT` | R1-min substrate 已合入；Preview/Release/Publish/Domain 术语仍严格分层 |
| `CON-FE-016` | unknown component 静默缺内容 | `RESOLVED` 于 R1-min promotion gate | `OWN-SITE-BE` | Release 预检 fail-closed；继续由 Scenario 017 防回归 |
| `CON-FE-017` | SiteSpec 已有运行时校验（`packages/contracts/src/site-builder/site-spec-validation.ts`）；编辑器合同/版本门仍需核验 | `CONTRACT_BLOCKED` | `OWN-SITE-BE` | 已有 SiteSpec runtime validator；Phase 5 前仍需明确编辑器合同/版本门，本文描述更正不改变状态裁决 |
| `CON-FE-018` | 文档目标有 quality loop，当前仍 `skipped_m1f` | `OPEN_DECISION` | `OWN-SITE-BE` | UI 必须显示 skipped/degraded；M1-f 另 Gate，不以 Build success 覆盖 |
| `CON-FE-019` | 宽泛多语种 vs en/de-DE 生成范围 | `RESOLVED` 当前承诺 / `PARKED` 扩展 | `OWN-PRODUCT` | 当前选择器只消费服务端 capability；新语言需独立质量/运营证据 |
| `CON-FE-020` | 本地流程图取消独立 QA 与仓库证据门冲突 | `OPEN_DECISION` | `OWN-QA-EVIDENCE` | 可优化岗位交接，不得取消独立验证责任；Phase 4 定规范 |
| `CON-FE-021` | 活文档混合多个时间点 | `MITIGATED` | `OWN-DOC-GOV` | Registry 指明唯一主题 Owner；具体 truth-sync/banner 在 Phase 8 |
| `CON-FE-022` | Readdy/模板 provenance、License 和用途未知 | `RESOLVED_WITH_REMEDIATION` | `OWN-SEC-COMMERCIAL` | `ADP-FE-004`：运行时/代码/素材/训练/RAG/蒸馏 `AVOID`；只允许多来源净室视觉研究；存量逐资产处置仍待 Owner |
| `CON-FE-023` | 历史 worktree 被误认 main 或误清理 | `MITIGATED` | `OWN-SITE-BE` | 只认 main；沿 worktree runbook/Phase 1 provenance，清理需另授权 |
| `CON-FE-024` | Phase 1 冻结基线与 #157 新 main 混写 | `RESOLVED` | `OWN-DOC-GOV` | Phase 1 保持 c3f0cca；Phase 2/3 以 676c6cd 建 delta/current Registry |

## 4. Phase 2 IA 冲突状态迁移

| Conflict ID | 主题 | 当前状态 | 唯一 Owner | 裁决或下一动作 |
|---|---|---|---|---|
| `CON-FE-P2-001` | 一级导航数量与命名 | `RESOLVED` | `OWN-PRODUCT` | `DEC-FE-P2-003` |
| `CON-FE-P2-002` | 独立站管理层级 | `RESOLVED` | `OWN-PRODUCT` | 一级区域；公开站为输出 |
| `CON-FE-P2-003` | Site 内部 8 Tab 与对象/任务结构冲突 | `RESOLVED` 原则 | `OWN-PRODUCT` | 按概览/资料与信任/生成/版本与发布等分区；Phase 4/5 细化 |
| `CON-FE-P2-004` | 企业知识独立入口 vs 共享事实底座 | `RESOLVED` | `OWN-PRODUCT` | Company/Offering/Claim/Evidence/Asset 唯一底座，跨域深链 |
| `CON-FE-P2-005` | 首次承诺终点 | `RESOLVED` | `OWN-PRODUCT` | 可信开发预览 |
| `CON-FE-P2-006` | SiteRelease 是否等于 Publish | `RESOLVED` | `OWN-PRODUCT` | Build/Version/Release/Preview/Publish/Domain 分层 |
| `CON-FE-P2-007` | Site、Build、Release、Public service 状态混写 | `RESOLVED` 原则 / 细节待 Phase 4/5 | `OWN-PRODUCT` | 四层状态分离；Schema/DTO 精确差异仍需 truth-sync |
| `CON-FE-P2-008` | 原型风格/语言范围超出合同 | `RESOLVED` 当前承诺 | `OWN-PRODUCT` | 只展示服务端允许枚举；扩展另 Gate |
| `CON-FE-P2-009` | Claim 审批入口缺失 | `CONTRACT_BLOCKED` | `OWN-TRUTH-BE` | `DEC-FE-P2-005`；自助合同优先，运营兜底需审计 |
| `CON-FE-P2-010` | 首批目标用户过宽 | `RESOLVED` | `OWN-PRODUCT` | `DEC-FE-P2-001` |
| `CON-FE-P2-011` | 日常操作者不明确 | `RESOLVED` | `OWN-PRODUCT` | `DEC-FE-P2-002` |
| `CON-FE-P2-012` | Today 是否拥有对象 | `RESOLVED` IA 原则 | `OWN-PRODUCT` | 只做读模型/深链，不拥有业务对象 |
| `CON-FE-P2-013` | 常驻 AI 是否能绕过结构化对象/权限 | `RESOLVED` 产品原则 | `OWN-PRODUCT` | `DEC-FE-P4-006` 已批准：Global AI 只表达/解释并落结构化对象，不能绕过权限/批准 |
| `CON-FE-P2-014` | Workspace 权限与数据范围合同缺失 | `CONTRACT_BLOCKED` | `OWN-SAAS-PLATFORM` | [当前权限规范](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/06-permissions-and-data-visibility.md)已定义模型；服务端合同仍缺 |
| `CON-FE-P2-015` | 管理员是否默认读取个人工作数据 | `RESOLVED_WITH_REMEDIATION` | `OWN-DATA-PRIVACY` | `DEC-FE-P4-004` 已批准“不自动可读”；具体政策、告知和审计合同仍缺 |
| `CON-FE-P2-016` | Buyer Intelligence 冻结但产品地图需保留 | `RESOLVED`；历史裁决已被 `DEC-FE-POSTGATE-001` 取代，且 M1 条件已满足 | `OWN-PRODUCT` | IA 继续保留；恢复任务按当前审计与明确 owner 选择，日常可见性仍由 capability/entitlement 决定 |
| `CON-FE-P2-017` | Campaign/Conversation/Opportunity SoR 与旧原型冲突 | `RESOLVED` 边界 / `INPUT_BLOCKED` 实现 | `OWN-SAAS-PLATFORM` | 归 SaaS；正式 repo/Owner 仍缺（2026-11-28 注：现役 SaaS 仓已明确为 `gain-saas`，Campaign/Outreach/Opportunity·QGO 源码均在该仓；`OWN-SAAS-PLATFORM` 责任人指派与待验收项仍保留） |
| `CON-FE-P2-018` | Inquiry 原始接收与 SaaS 投影 ownership | `OPEN_DECISION` | `OWN-PRODUCT` | M2 前 ADR/PDR + privacy/retention contract |
| `CON-FE-P2-019` | 成功定义被 Build success/Mock 数字替代 | `RESOLVED` 方向 / `INPUT_BLOCKED` 数据 | `OWN-PRODUCT` | 指标+反指标获批；baseline/event/privacy Owner 未定 |
| `CON-FE-P2-020` | 正式前端仓库未知 | `INPUT_BLOCKED` | `OWN-SAAS-FE` | Gate 4/实际施工前必须指定 repo/remote/CI/deploy（2026-11-28 注：现役 SaaS 前端仓已明确为 `gain-saas` `apps/web`，具备 remote、CI 与本机 SPA 制品；针对 `docs/frontend/` 独立站纵切的正式前端 Owner 指派与施工接纳仍由 `BLK-FE-001` 保留跟踪） |
| `CON-FE-P2-021` | 设计事实源未知 | `INPUT_BLOCKED` | `OWN-DESIGN` | Gate 4/实际设计前指定设计 Owner、工具、资产版本和权利 |
| `CON-FE-P2-022` | frozen/deferred/unavailable 的 UI 表达 | `RESOLVED_WITH_REMEDIATION` | `OWN-SAAS-PLATFORM` | Gate 4 已批准三态和服务端 capability/entitlement；实际 manifest/allowed-actions 仍受 `BLK-FE-003` 阻塞 |

## 5. 当前硬 blocker

| Blocker ID | 缺失输入/决定 | Accountable Owner | 最迟 Gate | 阻止范围 | 安全默认 |
|---|---|---|---|---|---|
| `BLK-FE-001` | 正式 SaaS 前端 repo、remote、CI、deploy 与实际 Owner（2026-11-28 注：现役获客 SaaS 前端仓已定位于 `gain-saas` `apps/web` 且有 remote/CI/本机 SPA 制品；本项仍保留跟踪实际 Owner 指派与独立站前端施工接纳） | `OWN-SAAS-FE` | 实施 W0/任何前端施工前 | as-built 客户端架构、实现和发布 | `/global/frontend` 只读 Mock；蓝图保持 stack-neutral |
| `BLK-FE-002` | 设计 Owner、设计事实源、Token/组件/资产版本与权利 | `OWN-DESIGN` | 视觉定稿/实现前 | 设计定稿、视觉回归、组件复用 | 书面低保真可审；不把代码截图/Readdy 当规范 |
| `BLK-FE-003` | SaaS Workspace/Membership/Role/Entitlement/allowed actions 合同 | `OWN-SAAS-PLATFORM` | 实际施工前 | Shell、权限、入口可见性和发布授权 | 服务端 fail-closed，前端不自建角色表 |
| `BLK-FE-004` | Claim public review/impact contract 或正式运营兜底 SOP | `OWN-TRUTH-BE` | 当前纵切实现/验收前 | 首个纵切事实 Gate | 自动批准禁止；显式阻塞 |
| `BLK-FE-005` | 指标事件、基线、隐私/保留和实际 Data Owner | `OWN-DATA-PRIVACY` | 实际 tracking/指标验收前 | KPI 验收、tracking 和发布学习 | 不引入 tracking SDK，不用 Mock 数字 |
| `BLK-FE-006` | QA、运营、安全/商业实际责任人 | `OWN-PRODUCT` | 实现验收/相应 Release Gate | 独立证据、人工恢复、License/套餐和 Release Gate | 责任帽子保持 `UNASSIGNED`，AI 不代签 |
| `BLK-FE-007` | Publish/Domain/Rollback/Inquiry 的对象、合同、infra 和合规 | `OWN-PRODUCT` | 各后续 Capability Gate | 公网发布与访客转化 | 不纳入首个用户承诺 |

> 2026-11-28 现役仓注记（D3）：`gain-saas`（Vue 3 / Vben 5 / Ant Design Vue）已成为现役 SaaS 前端与控制面仓库，具备 GitHub remote、CI 与本机部署制品（见 [gain-saas 现役产品说明](https://github.com/mlhjyx/gain-saas/blob/main/apps/web/PRODUCT.md) 与 [gain-saas 当前状态](https://github.com/mlhjyx/gain-saas/blob/main/docs/status/current.md)），不再属于「仓库/CI/部署未知」。上述 `BLK-FE-001..007` 均继续保留不关闭，用于约束独立站前端施工接纳、正式责任人指派、服务端权限合同与公网发布边界。

## 6. Gate 4 已批准决策

产品负责人于 2026-07-20 按推荐组合批准以下全局规范决定：

| Decision ID | 主题 | 当前状态 | 唯一 Owner | 候选规范 |
|---|---|---|---|---|
| `DEC-FE-P4-001` | 统一体验原则 | `APPROVED_AT_GATE_4` | `OWN-PRODUCT` | [体验原则](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/01-product-experience-principles.md) |
| `DEC-FE-P4-002` | 六项 IA 正式迁入全局规范、事实对象为横切上下文 | `APPROVED_AT_GATE_4` | `OWN-PRODUCT` | [IA](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/02-information-architecture.md) + [Shell](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/05-navigation-and-workspace-shell.md) |
| `DEC-FE-P4-003` | capability/entitlement/authorization/data scope/Approval/execution auth 分层 | `APPROVED_AT_GATE_4` | `OWN-SAAS-PLATFORM` | [权限](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/06-permissions-and-data-visibility.md) |
| `DEC-FE-P4-004` | 数据社会属性；管理员不默认读取个人工作数据 | `APPROVED_AT_GATE_4` | `OWN-DATA-PRIVACY` | [权限 §2–3](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/06-permissions-and-data-visibility.md#2-%E6%95%B0%E6%8D%AE%E7%A4%BE%E4%BC%9A%E5%B1%9E%E6%80%A7) |
| `DEC-FE-P4-005` | 全局状态/错误/长任务/恢复模式 | `APPROVED_AT_GATE_4` | `OWN-DESIGN` | [状态与恢复](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/07-state-error-degradation-and-recovery.md) |
| `DEC-FE-P4-006` | AI/Evidence/Approval/执行授权控制链 | `APPROVED_AT_GATE_4` | `OWN-PRODUCT` | [AI 与人工控制](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/08-ai-approval-evidence-and-human-control.md) |
| `DEC-FE-P4-007` | Semantic Token、组件合同、设计资产/Copy ID 治理 | `APPROVED_AT_GATE_4` | `OWN-DESIGN` | [设计系统](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/09-design-system-and-content-guidelines.md) + [微文案](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/design/content-and-microcopy-catalog.md) |
| `DEC-FE-P4-008` | WCAG 2.2 AA、响应式/i18n/性能进入发布门 | `APPROVED_AT_GATE_4` | `OWN-DESIGN` | [a11y/性能/i18n](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/10-responsive-accessibility-and-performance.md) |
| `DEC-FE-P4-009` | analytics 分层、隐私门和反指标 | `APPROVED_AT_GATE_4` | `OWN-DATA-PRIVACY` | [分析/测试](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/12-analytics-testing-and-release-evidence.md) |
| `DEC-FE-P4-010` | Release Bundle 与发布后学习 | `APPROVED_AT_GATE_4` | `OWN-QA-EVIDENCE` | [发布证据](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/12-analytics-testing-and-release-evidence.md#7-release-bundle-schema) |
| `DEC-FE-P4-011` | 模块复用全局模式，例外需登记 | `APPROVED_AT_GATE_4` | `OWN-DOC-GOV` | [前端规范使用规则](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/README.md#4-%E4%BD%BF%E7%94%A8%E8%A7%84%E5%88%99) |

本节保留当前批准结论；完整审批 provenance 由 Git/PR 历史承担。

## 7. Gate 5 已批准决策

| Decision ID | 推荐决定 | 状态 | Owner |
|---|---|---|---|
| `DEC-FE-P5-001` | 当前开发预览纵切与目标发布链分开治理 | `APPROVED_AT_GATE_5` | `OWN-PRODUCT` |
| `DEC-FE-P5-002` | 批准 `PAGE-FE-030..043` manifest 与语义路由边界 | `APPROVED_AT_GATE_5` | `OWN-PRODUCT` |
| `DEC-FE-P5-003` | `PAGE-FE-044..057` 只保留摘要/目标，不进入可运行承诺 | `APPROVED_AT_GATE_5` | `OWN-PRODUCT` |
| `DEC-FE-P5-004` | 权限只消费服务端 allowed actions；未知 fail-closed | `APPROVED_AT_GATE_5` | `OWN-SAAS-PLATFORM` |
| `DEC-FE-P5-005` | 批准四层状态、幂等/ETag/ACK/cancel/旧结果恢复语义 | `APPROVED_AT_GATE_5` | `OWN-PRODUCT` |
| `DEC-FE-P5-006` | 批准公开输出目标规范，但不升级 Publish/Domain/Inquiry 状态 | `APPROVED_AT_GATE_5` | `OWN-PRODUCT` |
| `DEC-FE-P5-007` | 书面 Site 低保真资产可评审，但不标 `DESIGNED` | `APPROVED_AT_GATE_5` | `OWN-DESIGN` |
| `DEC-FE-P5-008` | `COPY-FE-SITE-001..029` 作为未验证 source copy 目录 | `APPROVED_AT_GATE_5` | `OWN-DESIGN` |
| `DEC-FE-P5-009` | 指标/事件只作逻辑 hypothesis；无隐私合同不引 SDK | `APPROVED_AT_GATE_5` | `OWN-DATA-PRIVACY` |
| `DEC-FE-P5-010` | 当前纵切为 `SPEC_READY_WITH_BLOCKERS`，不授权实现 | `APPROVED_AT_GATE_5` | `OWN-PRODUCT` |

## 8. Gate 6 已批准决策

| Decision ID | 推荐决定 | 状态 | Owner |
|---|---|---|---|
| `DEC-FE-P6-001` | 批准七个非 Site Capability Pack 和 Site Pack 组成完整 SaaS 产品域入口 | `APPROVED_AT_GATE_6` | `OWN-PRODUCT` |
| `DEC-FE-P6-002` | 全部 24 项顶层 Capability 与 76 个 Page ID 已有正式归属；`CAP-TRUTH-001` 补齐企业事实域；`MAP_COMPLETE` 不代表 Dev-Ready | `APPROVED_AT_GATE_6` | `OWN-PRODUCT` |
| `DEC-FE-P6-003` | 当前优先级继续是 Site 可信开发预览纵切及其安全地基，不被完整产品地图稀释 | `APPROVED_AT_GATE_6` | `OWN-PRODUCT` |
| `DEC-FE-P6-004` | Shell/Today 是跨域读模型与深链，不取得业务对象 ownership | `APPROVED_AT_GATE_6` | `OWN-SAAS-PLATFORM` |
| `DEC-FE-P6-005` | Company/Offering/Claim/Evidence/Asset/Knowledge 是跨 Site/Growth 的共享事实底座 | `APPROVED_AT_GATE_6` | `OWN-PRODUCT` |
| `DEC-FE-P6-006` | Buyer Intelligence 保持 `FROZEN_MAP_ONLY`；Phase 6 不恢复新增开发 | `APPROVED_AT_GATE_6` | `OWN-PRODUCT` |
| `DEC-FE-P6-007` | Growth、Engagement/Opportunity、Insights、Control 保持 `TARGET_EXTERNAL / NOT_DEV_READY` | `APPROVED_AT_GATE_6` | `OWN-SAAS-PLATFORM` |
| `DEC-FE-P6-008` | 维持本仓止于 LeadQualifiedPackage，Conversation/Opportunity/Outcome/Attribution 归 SaaS | `APPROVED_AT_GATE_6` | `OWN-PRODUCT` |
| `DEC-FE-P6-009` | 批准 `HOF-FE-001..010` 的责任断点；跨域不复制主状态或把 ACK/批准/结果合并 | `APPROVED_AT_GATE_6` | `OWN-PRODUCT` |
| `DEC-FE-P6-010` | 批准 `GAP-FE-P6-001..012` 为后续输入账，不补猜 SoR/API/Owner | `APPROVED_AT_GATE_6` | `OWN-DOC-GOV` |
| `DEC-FE-P6-011` | Word/GoodJob/本地原型的产品内容迁移已覆盖；技术/OSS 采用只进 Phase 7 | `APPROVED_AT_GATE_6` | `OWN-DOC-GOV` |
| `DEC-FE-P6-012` | 非 Site 域未来先选最小端到端结果再升级 Dev-Ready Pack，不从 Mock 页面直接拆任务 | `APPROVED_AT_GATE_6` | `OWN-PRODUCT` |

`DEC-FE-P6-006` 保留 2026-07-20 Gate 6 的历史裁决，不用新事实改写；其“保持冻结”部分由下列后续产品决定取代。

## 8.1 Gate 后续产品决定

| Decision ID | 推荐决定 | 状态 | Owner |
|---|---|---|---|
| `DEC-FE-POSTGATE-001` | 2026-08-02 提前解除 Buyer Intelligence 新增开发冻结；M1 收口前允许只读审计、研究、规划与排期，M1 收口后才恢复实现。旧 backlog/owner/worktree、默认禁用 provider、历史验证与前端状态均不自动恢复或升级 | `APPROVED` | `OWN-PRODUCT` |

`DEC-FE-POSTGATE-001` 的文字保留获批时的阶段条件，不回写历史裁决；M1 现已完成阶段收口。该条件满足只移除旧时间门，旧 backlog、owner、provider 状态和验证仍不自动恢复，当前任务继续按 status/release-plan 与 live 审计选择。

## 9. Gate 7 已批准决策

| Decision ID | 推荐决定 | 状态 | Owner |
|---|---|---|---|
| `DEC-FE-P7-001` | 批准 `ADP-FE-001..031` 初始全量 Registry 与稳定 Card；后续 Card 依各自批准记录追加 | `APPROVED_AT_GATE_7` | `OWN-SEC-COMMERCIAL` |
| `DEC-FE-P7-002` | 批准七类采用词汇、状态变更证据和 fail-closed 准入政策 | `APPROVED_AT_GATE_7` | `OWN-SEC-COMMERCIAL` |
| `DEC-FE-P7-003` | 外部运行时只在我方 Contract/Adapter 后，业务对象/身份/权限不进入 OSS SoR | `APPROVED_AT_GATE_7` | `OWN-PLATFORM` |
| `DEC-FE-P7-004` | 8 项现用能力保持 `INTEGRATE / *_HARDEN`，生产证据另过门 | `APPROVED_AT_GATE_7` | `OWN-PLATFORM` |
| `DEC-FE-P7-005` | Puck `ADAPT / SPIKE_BLOCKED`；Readdy 用途级 `AVOID` + 净室 `LEARN` | `APPROVED_AT_GATE_7` | `OWN-DESIGN` |
| `DEC-FE-P7-006` | UI 基底与 Storybook/Playwright 工具等正式前端后同 Fixture bake-off | `APPROVED_AT_GATE_7` | `OWN-SAAS-FE` |
| `DEC-FE-P7-007` | 增长/自动化/互动候选保持 `LEARN/DEFER`，先过纵切/渠道/PII/退出门 | `APPROVED_AT_GATE_7` | `OWN-PRODUCT` |
| `DEC-FE-P7-008` | 媒体候选保持 `LEARN/DEFER`，Remotion 受公司许可门 | `APPROVED_AT_GATE_7` | `OWN-MEDIA-PLATFORM` |
| `DEC-FE-P7-009` | 知识候选只在同 corpus/问题/删除/引用/成本下 bake-off | `APPROVED_AT_GATE_7` | `OWN-KB-BE` |
| `DEC-FE-P7-010` | 现用采集/工作流/网关硬化，fallback/策略/备用网关/观测触发式重开 | `APPROVED_AT_GATE_7` | `OWN-PLATFORM` |
| `DEC-FE-P7-011` | 文档/竞品/质量项目只吸收方法，不复制导航、代码、内容和声明 | `APPROVED_AT_GATE_7` | `OWN-DOC-GOV` |
| `DEC-FE-P7-012` | Gate 7 后只授权 Phase 8 文档治理与 Release Bundle 收口 | `APPROVED_AT_GATE_7` | `OWN-PRODUCT` |

## 10. Gate 8 已批准决策

| Decision ID | 推荐决定 | 状态 | Owner |
|---|---|---|---|
| `DEC-FE-P8-001` | 批准 `pnpm docs:verify`、机器政策与普通 CI 文档门 | `APPROVED_AT_GATE_8` | `OWN-DOC-GOV` |
| `DEC-FE-P8-002` | 批准 current/受控文档硬失败、冻结历史结构问题告警和显式例外机制 | `APPROVED_AT_GATE_8` | `OWN-DOC-GOV` |
| `DEC-FE-P8-003` | 批准 Document ID、状态、链接、Registry 引用、历史 banner、Release schema 与敏感模式检查边界 | `APPROVED_AT_GATE_8` | `OWN-DOC-GOV` |
| `DEC-FE-P8-004` | Site 10–12 与 Word 继续原位保留；Phase 1–8 工作包由 2026-07-23 用户授权退出工作树，provenance 由 Git/PR 保留 | `SUPERSEDED_DECISION`（仅 Phase Gate 处置部分） | `OWN-DOC-GOV` |
| `DEC-FE-P8-005` | 旧前端技术方案模板保持 `REFERENCE_ONLY`；Release 字段由当前发布证据规范维护，不保留空模板 | `SUPERSEDED_DECISION`（模板处置部分） | `OWN-DOC-GOV` |
| `DEC-FE-P8-006` | 批准 `ROUTE-FE-001..009` 作为按角色文档可用性任务 | `APPROVED_AT_GATE_8` | `OWN-QA-EVIDENCE` |
| `DEC-FE-P8-007` | 接受作者 dry-run 不等于独立人工验收；`BLK-FE-006` 未关闭前保持 `NOT_RUN` | `APPROVED_AT_GATE_8` | `OWN-QA-EVIDENCE` |
| `DEC-FE-P8-008` | 批准 Release Bundle 生命周期、证据强度、责任帽和真实 Bundle schema 门；未发生用户发布时不保留空索引 | `APPROVED_AT_GATE_8` | `OWN-QA-EVIDENCE` |
| `DEC-FE-P8-009` | 批准发布学习四态与 Capability/Decision/Scenario/Guide/OSS 回写规则 | `APPROVED_AT_GATE_8` | `OWN-PRODUCT` |
| `DEC-FE-P8-010` | 当前无真实用户发布，Release 追踪记 `NOT_APPLICABLE_NO_USER_RELEASE` 而非 PASS | `APPROVED_AT_GATE_8` | `OWN-QA-EVIDENCE` |
| `DEC-FE-P8-011` | Gate 8 后文档项目标记 `GOVERNANCE_BASELINE_COMPLETE_WITH_BLOCKERS`，不升级任何产品实现轴 | `APPROVED_AT_GATE_8` | `OWN-PRODUCT` |
| `DEC-FE-P8-012` | 保留全部 blocker/gap/准入门；Gate 8 不授权产品/OSS 实现、历史移动或 Git 外部动作 | `APPROVED_AT_GATE_8` | `OWN-PRODUCT` |

## 11. AIDEV Gate 1 已批准决策

2026-07-24，产品负责人在 Codex 当前任务中明确认可并批准第一阶段制度建设；PR #211 记录指南、验证与后续审查处置。2026-07-25 又明确批准四 PR 的记忆与代码智能实施计划及其独立审查后自动合并门。两次批准都不授权修改产品范围、自动写入项目真值、生产部署或跳过 CI/审查；自动合并例外只适用于 `DEC-AIDEV-003` 的四 PR。

2026-09-21，产品负责人在开发代理迁至 Claude Code 后，针对“单账号仓库无法满足 ≥1 个 GitHub 批准”明确指示：“提交是你自己进行审核。审核没问题就进行合并提交。”据此建立 `DEC-AIDEV-004`，并以 PR 正文的「给产品负责人的说明」取代 `DEC-AIDEV-002` 中的非技术合并决策卡。

2026-11-29，产品负责人在 Global 治理收尾决策单的完整回复中确认两仓长期适用的交付顺序。PR 与 CI 可先行，页面验证和隔离环境准备可并行，候选未齐可开草稿。已明确需求的常规界面由团队在合并前按影响范围检查页面、交互、接口联动和异常状态，并保留实际证据。纯文档及无界面影响的改动按其自身范围检查。产品方向、新业务规则及重大交互或视觉方案仍由产品负责人取舍。合并、发布、安全和治理真栈验收继续按原条件，现役环境修改和部署依其独立批准。详见 [CI 与合并指南](../backend/ci-merge-automation.md)。

| Decision ID | 批准内容 | 状态 | Decision Owner | 唯一回写位置 |
|---|---|---|---|---|
| `DEC-AIDEV-001` | 批准 AI 辅助开发运行模型、非技术需求与业务验收、记忆/知识事实优先级和受控工具试点门；默认每个 PR 最终合并仍需产品负责人明确授权，后续精确范围决定可以建立独立审查后自动合并例外 | `APPROVED_AT_GATE_AIDEV_1` | `OWN-PRODUCT` | [AI 辅助开发协作入口](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/ai-development/README.md) |
| `DEC-AIDEV-002` | 批准受控 MCP Memory 第一阶段：固定本机版本、普通会话只读、`memoryctl` 候选/原子晋升/备份/审计与非技术合并决策卡（决策卡部分 2026-09-21 由 `DEC-AIDEV-004` 取代）；不把记忆升级为项目真值，旧写入会话排空前不执行首次晋升 | `APPROVED_AT_GATE_AIDEV_1` | `OWN-PRODUCT` | [记忆、知识与派生认知政策](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/ai-development/memory-and-context-policy.md) |
| `DEC-AIDEV-003` | 批准四 PR 的 AI 记忆与代码智能实施计划：ContractGraph 补动态契约，CodeGraph 仅作受控静态试点，运行证据关闭静态推断；本计划各 PR 在独立只读审查通过、CI 全绿、审查线程清零且基于最新 main 后由 Codex 合并，无需逐 PR 重复授权；不授权生产观测、产品范围变化或把派生图升级为真值 | `APPROVED_AT_GATE_AIDEV_1` | `OWN-PRODUCT` | [代码智能使用与边界](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/ai-development/code-intelligence.md) |
| `DEC-AIDEV-004` | 常规 PR 的常设合并授权：开发代理对每个 PR 做独立审查（发现问题先修复并重验），在必需检查于当前 head 全绿、审查线程清零，且 PR 与最新 main 的组合已在本地复核（`governance:verify`、`docs:verify`；Copy 指纹是 2026-09-21 原要求，2026-11-26 随该门禁退役结束）后可直接合并，无需逐 PR 重复授权；PR 正文以不经机器解析的「给产品负责人的说明」取代非技术合并决策卡。不授权 ruleset/仓库设置/权限变更、部署与发布、付费调用或产品范围变化；产品负责人可随时撤回或对单个 PR 另行指示。**部分条件由 DEC-AIDEV-005 修改。** | `APPROVED` | `OWN-PRODUCT` | [AI 辅助开发运行模型 §3.4](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/ai-development/operating-model.md) |
| `DEC-AIDEV-005` | 2026-12-01 产品负责人批准精简 PR。常规 PR 由作者 Agent 自查 diff，当前 head 的必需检查全绿即可按常设授权合并。规则集 strict 保证候选与最新 main 的组合通过检查，本地检查按改动范围选择。涉及登录与权限、资金与计费、删除或迁移数据、数据库迁移、CI／门禁／发布或安全的高风险 PR，须由一个不同模型的非作者独立审查一轮并在 PR 留确认评论，发现的问题由作者修复、主控核实。PR 正文按「改了什么」「怎么验证的」「风险与没做的」三节填写。规则集、仓库设置与权限、部署发布、付费调用及产品范围变更仍须单独授权。 | `APPROVED` | `OWN-PRODUCT` | [CI / 审查与合并流程](../backend/ci-merge-automation.md) |

## 11.1 PRD 4.0 待拍板项 PRD4-D1…D19（2026-10-14 登记）

PRD 4.0（L0 产品宪章 §9.4，目前在私有目录，入库待 `PRD4-D10`）列出 D1–D19 共 19 项待拍板。为避免与 Site Builder 线的 D9/D13 等编号同号异义，本表与其他仓内文档一律写 `PRD4-D<n>`。状态口径沿用 §1：`RESOLVED` = 矛盾已由明确权威/Decision 关闭，后续文档只引用裁决；`RESOLVED_WITH_REMEDIATION` = 事实/边界已裁决，但旧实现、文档或安全处置仍需独立收口；`OPEN_DECISION` = 需要产品/设计/技术/合规 Owner 拍板（本表各项 Owner 均为 `OWN-PRODUCT`）。已拍板的承重决定另登记在 [ADR registry](../adr/registry.md) 的「PRD 4.0 决定」一节；落地事实以 [current status](../status/current.md) 为准。本表核验时间 2026-10-14，2026-11-02 部分条目（PRD4-D2/D6/D9/D13/D16/D18）按当日 live 事实与拍板结果刷新；依据 2026-10-13 评审稿 §3.3 的逐项核实与当日 Git / GitHub / xin 只读回读。

| Decision ID | 主题 | 状态 | Decision Owner | 拍板日期与落地 / 未决原因 |
|---|---|---|---|---|
| `PRD4-D1` | Site Builder 正式冻结（文档、CI、ruleset） | `OPEN_DECISION` | `OWN-PRODUCT` | 2026-09-23 只说「维持现状」；ruleset 仍要求 `renderer visual scope`；ruleset 改动须随本项一并授权  2026-11-30 注（O-F `D1.1`）：固定源码中 SaaS 普通租户尚无建站入口，引擎已有鉴权的建站受理和独立预览路由。J8 的正式验收缺少普通租户适用范围，须确认启用 SaaS 到预览的一期或书面豁免。卡片定位见 §11.2 所列 G5 收尾「九条旅程对 D2 的依赖」建站行与 O-F `D1.1`。 |
| `PRD4-D2` | R4 平台授权冻结范围 | `RESOLVED` | `OWN-PRODUCT` | 2026-10-10 拍板冻结；**2026-10-31 产品负责人重开，当日完成迁移**：平台权威（机器 token、capability、撤销与恢复通道）已从 GrowthOS 迁到 gain-saas，GrowthOS 九容器退役（卷保留）。撤销投递链 2026-11-01 用真实 committed Grant 实测打通（含自动触发与受审计重开，live 证据），`BLOCKED_PENDING_BACKEND_4A4` 不再成立。schedule 是否恢复运行仍是单独决定。计划与阶段见 gain-saas `docs/technical/r4-platform-authority-migration.md` |
| `PRD4-D3` | 客户写入准入与 platform Worker 就绪解耦 | `RESOLVED` | `OWN-PRODUCT` | 2026-10-10 拍板方案 A；#627 于 2026-10-11 上线；方案 C 另立任务 |
| `PRD4-D4` | QGO 宿主（本仓最小 `opportunity` 模块 vs GrowthOS） | `OPEN_DECISION` | `OWN-PRODUCT` | RL3 前定；PRD 4.0 L0/L1 建议本仓、2026-10-11 精读建议 GrowthOS、ADR-001 现行是 SaaS，三处相反（2026-11-28 注：GrowthOS 已于 2026-10-31 退役；现役 QGO/SAO/CommercialOutcome 源码与主状态当前在 `gain-saas`，见 `apps/server/src/qgo/qgo.service.ts`；未来宿主归属维持 `OPEN_DECISION`，变更后端边界仍须修订 `ADR-001` 并三方书面确认） |
| `PRD4-D5` | GrowthOS 转普通 git 仓；审阅 UI 放哪 | `OPEN_DECISION` | `OWN-PRODUCT` | 仍是归档 + 补丁栈形态（2026-11-28 注：GrowthOS 九容器已于 2026-10-31 随 `PRD4-D2` 退役、卷仅作历史回退保留，现役产品控制面由普通 Git 仓库 `gain-saas` 承接；本决策所指的审阅 UI 最终归属仍待确认，保留 `OPEN_DECISION`） |
| `PRD4-D6` | 开发期允许本地 Grant issuer | `OPEN_DECISION` | `OWN-PRODUCT` | Grant 现由 gain-saas 签发（2026-10-31 起，取代已退役的 GrowthOS）；「开发期是否允许本地 issuer」本身仍未拍板 |
| `PRD4-D7` | 官方搜索 API（Brave 免费档）注册 | `RESOLVED_WITH_REMEDIATION` | `OWN-PRODUCT` | 2026-10-11「同意，授权」；key 已入运行配置；代码与 provider-registry 尚无消费者，存储权方案未执行 |
| `PRD4-D8` | design partner 人选与数据使用授权 | `OPEN_DECISION` | `OWN-PRODUCT` | 没有人选、合同或数据授权记录；卡 RL1「商机」「节奏」与客户打分 |
| `PRD4-D9` | 制裁源 ENABLED；LIA 时机；职能邮箱策略 | `RESOLVED_WITH_REMEDIATION` | `OWN-PRODUCT` | 2026-10-10 部分拍板：制裁名单运营刷新（#629），2026-10-11 打开三源；职能邮箱按 BI-14 做公司级（#630；`company_contact` 现已 ENABLED 并在 run 内产出公司级路径，评分侧 #649 已合）；LIA 时机仍未拍板（D6 per-tenant 页面待排期） |
| `PRD4-D10` | PRD 4.0 与评审报告放新私有仓 | `OPEN_DECISION` | `OWN-PRODUCT` | 私有目录不是 git 仓，Golden Set 无处放 |
| `PRD4-D11` | 文档归档清单 | `OPEN_DECISION` | `OWN-PRODUCT` | 2026-10-14 本次回写只归档了 status 旧正文与 architecture 头部历史横幅，不代表批准整份清单 |
| `PRD4-D12` | Release 晋级门的可信 provenance 机制 | `RESOLVED` | `OWN-PRODUCT` | 2026-11-11 拍板：**不**移除 RuntimeEvidence / Release Bundle；以产品负责人 SSH 签名回执替代不可实现的外部 readback——`external_provenance.status=OWNER_SIGNED`、verifier=`PRODUCT_OWNER_SSH_SIGNATURE`，回执绑定 bundle 摘要（external_provenance 除外）、implementation commit、证据集、签名时从 GitHub 回读的必需 check 结论与独立审查记录；验证器离线重算绑定并验签，公钥 pin 在 `docs/governance/release-authority-keys.json`。`EXTERNAL_UNVERIFIED` 仍阻断、自证 `VERIFIED` 仍拒绝。实现：`scripts/release-authorization.mjs`、`scripts/sign-release-authorization.mjs`、`docs/backend/ci-merge-automation.md`「发布授权签名」。PRD 4.0 L2 §5 的「既成」表述按本决定对齐 |
| `PRD4-D13` | 失败后重试（请求带尝试编号） | `RESOLVED_WITH_REMEDIATION` | `OWN-PRODUCT` | 2026-10-13：阶段级恢复已上线（#642、#643），#597 已合并（ICP 重试仅在未触达上游时允许）；理解流程重试按 attemptId 换新 Grant（#730）。**2026-11-02 拍板**：「已执行方案可重跑」立项，并入任务/重试工作流（rerun = 新 run/新 Grant，引擎 `POST /query-plans/:planId/rerun`），含 retry-account 放宽设计评估 |
| `PRD4-D14` | 模型供应：备用上游与 Flash 档 | `RESOLVED_WITH_REMEDIATION` | `OWN-PRODUCT` | 2026-10-11 拍板「先用 Flash 跑通 + 接官方备用」；#633 上线、xin 已开开关；官方备用上游未接 |
| `PRD4-D15` | 成本口径与上限 | `OPEN_DECISION` | `OWN-PRODUCT` | 网关对 pro 仍是兜底倍率、线索级成本未实现、每个 run 的上限未定；卡 RL1「成本」 |
| `PRD4-D16` | 个人数据源开关 | `RESOLVED_WITH_REMEDIATION` | `OWN-PRODUCT` | 2026-10-11 拍板保持现状（风险由产品负责人承担）；四源 ENABLED；**2026-11-02 `email_guess` 按 D3 重开**（双闸 lawfulBasis + smtp_self）。PRD 4.0 L0/L2 仍写「不探 SMTP、不猜邮箱」，待同步 |
| `PRD4-D17` | 只追加表的 `app_user` 权限漂移 | `RESOLVED` | `OWN-PRODUCT` | 2026-10-10 并入 PRD4-D18 的设计，#621 上线后逐表核对零差异 |
| `PRD4-D18` | 无 RLS 平台表的 `app_user` 写权限 | `RESOLVED_WITH_REMEDIATION` | `OWN-PRODUCT` | 2026-10-09 拍板；#619、#621 于 2026-10-10 上线；平台写入者授权（L4-G23）已于 2026-11-01 随平台准入 v2（#706）上线闭合（真实 `PLATFORM_GRANT` 行 + 迁移自带写入者授权自检）；恢复平台 schedule 仍须产品负责人单独拍板 |
| `PRD4-D19` | Raw 记录保留期 | `OPEN_DECISION` | `OWN-PRODUCT` | 代码与真库均为 365 天；PRD 4.0 L0/L3 建议 365 天，2026-10-11 精读建议 90 天 + 回执长期，两案并列待定 |

## 11.2 O-F 产品待决事项（2026-11-30 登记）

以下事项在相关功能后续设计、开发或发布前裁决。建站一期验收范围见 §11.1 的 `PRD4-D1`。G5 已结束。是否纳入 GainOS Next 待其产品方案明确后判断。值班、重放批准与执行角色须有具名授权，现役重放和数据库写入须依原审批办理。

原卡按 `/global/deliverables/global-governance/global-governance-20261128/g5/closeout.md` 的「D2 集中裁决」定位。GG-08 A、GG-27 A 的批准依据见同文件「2026-11-29 产品负责人确认与实施」。O-F 小题详见 `/global/deliverables/ci-cd-engineering-reconstruction/cicd-20261130/o-f-decision-cards.md`，现状采用该决策单的固定源码证据。

| Decision ID | 待决问题 | 状态 | Decision Owner | 现状 | 影响 | 决策卡定位 |
|---|---|---|---|---|---|---|
| `GG-08.1` | 同公司回复后，停发是否延伸至未来新起的跟进？ | `OPEN_DECISION` | `OWN-PRODUCT` | 现有同空间公司匹配停发覆盖在途任务。 | 待定范围影响 J6 新跟进的准发判定。 | 原卡 `GG-08`，O-F `08.1` |
| `GG-08.2` | 回执缺失时，谁可凭什么证据确认未发？ | `OPEN_DECISION` | `OWN-PRODUCT` | 准发会记录 `UNCONFIRMED`，确认未发后的重签由本空间管理员处理。 | 确认权限和证据未定，J6 的不明回执处置缺验收条件。 | 原卡 `GG-08`，O-F `08.2` |
| `GG-27.1` | 谁可按寻源 Run 查看供应商用量与费用，能看哪些字段？ | `OPEN_DECISION` | `OWN-PRODUCT` | 现有运营对账按空间和日期汇总，逐 Run 的实际读权待核对。 | J7、J9 的逐次对账缺角色和数据范围。 | 原卡 `GG-27`，O-F `27.1` |
| `GG-27.2` | 什么覆盖证据足以把一段时间的成本标为已核对？ | `OPEN_DECISION` | `OWN-PRODUCT` | 已批准的运营对账规则将未知金额留空，实际可见行和供应商凭证覆盖待核对。 | J7、J9 缺少确认期间对账完整的验收口径。 | 原卡 `GG-27`，O-F `27.2` |
| `GG-27.3` | 供应商晚到或更正费用时，已出具的报表如何呈现修订？ | `OPEN_DECISION` | `OWN-PRODUCT` | 获客 2.1 已规定按原操作和时间修订技术账，保留完成事件的提交时快照。 | J7、J9 缺报表修订、签收和追溯规则。 | 原卡 `GG-27`，O-F `27.3` |
| `GG-05.1` | 匿名注册查重应返回什么提示及公开字段？ | `OPEN_DECISION` | `OWN-PRODUCT` | 现行合同规定一企一空间并引导有效邀请，固定源码中的企业冲突响应带已有空间信息。 | J1 的注册引导和最小披露需要共同验收。 | 原卡 `GG-05 / GG-06`，O-F `05.1` |
| `GG-06.1` | 普通成员有哪些正式建档、改档、备料和送审权限？ | `OPEN_DECISION` | `OWN-PRODUCT` | 成员动作声明与部分企业档案和资料 BFF 写路由的角色范围不一致。 | J2 企业档案及 J4 涉及该角色表的环节缺逐动作验收依据。 | 原卡 `GG-05 / GG-06`，O-F `06.1` |
| `GG-07.1` | 预占后价格变化时，本次任务按哪个价目版本结算？ | `OPEN_DECISION` | `OWN-PRODUCT` | 现有预占记录金额，结算重读活跃价目。 | J7 的预占、扣点及差额退回缺统一验收口径。 | 原卡 `GG-07`，O-F `07.1` |
| `GG-07.2` | 计费动作缺价时应适用什么受理规则？ | `OPEN_DECISION` | `OWN-PRODUCT` | 现有预占无活跃价格卡时返回免费，建档和画像已按现行合同免费。 | J7 缺少区分缺价故障与明确免费的验收规则。 | 原卡 `GG-07`，O-F `07.2` |
| `GG-07.3` | 引擎可能已受理且请求超时时，如何处置钱包预占？ | `OPEN_DECISION` | `OWN-PRODUCT` | 寻源入口对受理不明保留预占，通用 BFF 上游异常时可释放。 | J3、J7 的受理恢复缺少统一的预占和余额预期。 | 原卡 `GG-07`，O-F `07.3` |
| `GG-07.4` | 预占到期仍未核清且结果晚到时，何时可退点或扣点？ | `OPEN_DECISION` | `OWN-PRODUCT` | 当前会清扫过期预占，预占释放后收到的终态不会再次结算。 | J3、J7 缺到期、迟到终态与余额一致性验收口径。 | 原卡 `GG-07`，O-F `07.4` |
| `GG-09.1` | 谁可查看隔离事件，能看哪些诊断字段？ | `OPEN_DECISION` | `OWN-PRODUCT` | 持久入箱即可 ACK，应用失败耗尽重试后可隔离，固定源码未见通用运营查询入口。 | J3–J6 的相关恢复场景及 J9 缺少诊断权限与字段验收口径。 | 原卡 `GG-09`，O-F `09.1` |
| `GG-09.2` | 哪些隔离事件可以重放，由谁批准、谁执行？ | `OPEN_DECISION` | `OWN-PRODUCT` | 派生副作用与 `APPLIED` 同事务，固定源码未见通用人工重放入口。 | 相关恢复场景缺事件范围、具名授权和验收依据。 | 原卡 `GG-09`，O-F `09.2` |
| `GG-10.1` | 运营应保留哪些平台读写动作，授权写入由哪个接口或角色执行？ | `OPEN_DECISION` | `OWN-PRODUCT` | 运营和租户会话已分开，固定源码中常规运营写入仍使用 owner 池。 | J9 缺实际数据库角色最小权限的验收依据。 | 原卡 `GG-10`，O-F `10.1` |
| `GG-10.2` | R4 围栏读取和安装分别由哪个具名服务角色承担？ | `OPEN_DECISION` | `OWN-PRODUCT` | 固定源码由同一 owner 池读取围栏及调用安装函数，实际角色绑定待核对。 | J9 的围栏分权、审计和回退缺可核验的角色依据。 | 原卡 `GG-10`，O-F `10.2` |
| `GG-12.1` | SaaS 应如何入账与排序建站累计成本事件？ | `OPEN_DECISION` | `OWN-PRODUCT` | 引擎发累计快照，同一修订号可能对应不同内容，SaaS 固定源码仍读取旧金额字段。 | J8 重复、乱序和同修订号冲突时的成本投影缺验收规则。 | 原卡 `GG-12`，O-F `12.1` |
| `GG-12.2` | 建站实际费用按什么精度入账，超限和未知如何表示？ | `OPEN_DECISION` | `OWN-PRODUCT` | 引擎事件使用微美元字符串，SaaS 旧金额转换含舍入和截顶。 | J8 缺金额精度、上限和异常金额的验收口径。 | 原卡 `GG-12`，O-F `12.2` |
| `GG-12.3` | 建站历史成本从哪个日期或哪些 BuildRun 起补账？ | `OPEN_DECISION` | `OWN-PRODUCT` | 旧消费分支可能已处理事件而未写入金额，历史证据覆盖待核对。 | J8 缺历史补账范围、可核验依据和验收条件。 | 原卡 `GG-12`，O-F `12.3` |

## 11.3 当前数据隔离差异

| Conflict ID | 主题 | 当前状态 | 唯一 Owner | 审计事实与处置 |
|---|---|---|---|---|
| `CON-DATA-001` | 租户数据隔离的现有差异 | `RESOLVED_WITH_REMEDIATION` | `OWN-PRODUCT` | 产品负责人已于 2026-11-30 确认[个人数据隔离红线](../product-scope.md#个人数据隔离红线)。切换前的对象存储实现有两处违反红线。<br><br>非 `PERSONAL_DATA` 制品（含 `CONFIDENTIAL_TENANT`）的正式键为 `…/final/<privacy>/sha256/<xx>/<sha256>`，缺少 `ws/{workspace_id}/`，同类同内容的制品会跨租户共用同一对象（[artifact-key.ts:81](https://github.com/mlhjyx/global-backend/blob/a57fc8ee55f960d97af810d0cc6b43677bc03324/apps/api/src/durable-results/artifact/artifact-key.ts#L81)、[generic-operation-artifact.store.ts:391](https://github.com/mlhjyx/global-backend/blob/a57fc8ee55f960d97af810d0cc6b43677bc03324/apps/api/src/durable-results/artifact/generic-operation-artifact.store.ts#L391)）。<br><br>切换前，历史 `PERSONAL_DATA` 制品仍兼容无租户前缀的旧对象键，2026-11-30 盘点后按下文保留为只读历史。[迁移 SQL:85](../../packages/db/prisma/migrations/20261126030000_personal_artifact_workspace_prefix/migration.sql#L85) 保留旧键约束，[generic-operation-artifact.repository.ts:376](https://github.com/mlhjyx/global-backend/blob/a57fc8ee55f960d97af810d0cc6b43677bc03324/apps/api/src/durable-results/artifact/generic-operation-artifact.repository.ts#L376) 传入 `allowLegacyPersonalData: true`，[artifact-key.ts:127](https://github.com/mlhjyx/global-backend/blob/a57fc8ee55f960d97af810d0cc6b43677bc03324/apps/api/src/durable-results/artifact/artifact-key.ts#L127) 据此放行旧键。<br><br>产品负责人于 2026-11-30 授权修复，并单独立项为 T4 项目 `data-iso-20261130`。整改范围包括为对象存储键加租户段、迁移存量对象和去掉旧键兼容。修复合入并完成存量迁移之前，新代码不得扩大上述用法。<br><br>代码已切换（`data-iso-20261130` 工作包 C），部署后生效：通用制品的正式与暂存对象键改为租户根前缀 `ws/{workspace_id}/generic-operation-results/v2/...`，平台作用域只允许 `PUBLIC_ORGANIZATION`；普通读写、复用、续期与恢复不再接受旧键。<br><br>存量按产品负责人 2026-11-30 的决定处置：2026-11-30 只读计数时线上 10,649 条旧格式制品记录全部已过期，对应对象已不在存储中。这些记录保留为只读历史，不删不改；读取按退役处理，行不可变，按人擦除与整租户清理仍可按原键处理。保留原因是它们被已结算的预算操作、21,700 条结算确认和 41 个富集步骤按值引用，删除会断开结算审计链。其中 377 个旧对象行曾被多个工作空间共用，现只剩内容摘要与键名等元数据，随这些历史记录保留。因保留历史行，新增的旧键约束保持 `NOT VALID`，只约束新写入和更新。 |
| `CON-DATA-002` | 平台公开来源个人数据池 | `RESOLVED_WITH_REMEDIATION` | `OWN-PRODUCT` | **`patent_inventor_cache`** 为无 RLS 的平台共享表。发明人的个人字段仅存姓名，以平台密钥做确定性加密，按申请人归一名、申请人国家和姓名密文全局去重，缓存读按 TTL 和年份窗口过滤并可跨租户复用。姓名盲索引用于 Art.17 擦除。Google Patents 源默认 `DISABLED`，`PATENT_SOURCE_MODE` 默认 `off`（[schema.prisma:1542](../../packages/db/prisma/schema.prisma#L1542)、[patent-inventor-cache.ts:104](../../apps/api/src/adapters/patent-inventor-cache.ts#L104)、[patent-inventor-cache.ts:223](../../apps/api/src/adapters/patent-inventor-cache.ts#L223)、[patent-inventor-cache.ts:329](../../apps/api/src/adapters/patent-inventor-cache.ts#L329)、[patent-inventor-cache.ts:541](../../apps/api/src/adapters/patent-inventor-cache.ts#L541)、[provider.registry.ts:840](../../apps/api/src/discovery/provider.registry.ts#L840)）。<br><br>**`patent_inventor_tombstone`** 为无 RLS 的平台共享表，只存全局唯一的不可逆姓名盲索引和擦除时间。擦除写入墓碑并按盲索引删除共享缓存，刷新时检查墓碑以免重新写入（[schema.prisma:1603](../../packages/db/prisma/schema.prisma#L1603)、[deletion.activities.ts:66](../../apps/api/src/temporal/deletion.activities.ts#L66)、[patent-inventor-cache.ts:509](../../apps/api/src/adapters/patent-inventor-cache.ts#L509)）。<br><br>**`source_entity`** 整改前为无 RLS 的平台共享表，`cleaned` 以明文 JSONB 保存邮箱（含标记为 `personal` 的邮箱）和电话。按来源和外部 ID 对齐记录，连续缺席达阈值才标为退出。对包含这些联系字段的清洗结果计算不加盐的 SHA-256 `contentHash`，该摘要进入租户侧 `raw_source_record` 的 `provenance.contentHash`，也参与派生 `externalId`（[schema.prisma:1369](../../packages/db/prisma/schema.prisma#L1369)、[clean.ts:111](../../apps/api/src/acquisition/clean.ts#L111)、[acquisition.service.ts:172](../../apps/api/src/acquisition/acquisition.service.ts#L172)、[monitored-source-raw-bridge.ts:247](../../apps/api/src/acquisition/monitored-source-raw-bridge.ts#L247)、[monitored-source-raw-bridge.ts:263](../../apps/api/src/acquisition/monitored-source-raw-bridge.ts#L263)）。<br><br>**`source_entity_change`** 为无 RLS 的平台共享表。摄取流程比较前后邮箱和电话，可生成 `CONTACT_CHANGED` 事件。这类事件的 `detail` 为空，不存邮箱或电话原值。网站监控事件已有按来源和时限清理的逻辑（[schema.prisma:1399](../../packages/db/prisma/schema.prisma#L1399)、[acquisition.service.ts:183](../../apps/api/src/acquisition/acquisition.service.ts#L183)、[acquisition.service.ts:291](../../apps/api/src/acquisition/acquisition.service.ts#L291)、[website-watch.service.ts:299](../../apps/api/src/intent/website-watch.service.ts#L299)）。<br><br>**`source_channel_record`** 为无 RLS 的平台共享表，`contact_name`、`contact_title`、`email`、`phone` 以平台作用域 `platform:source_channel_record` 的密钥做非确定性加密，运营读取需 `ops:read`。寻源 v3 要求启用渠道且当前内容版本已审核。加密前的 `recordContentHash` 对含上述四个个人字段的数组计算不加盐的 SHA-256，确定性摘要随来源记录和血缘回执进入租户侧（[schema.prisma:2103](../../packages/db/prisma/schema.prisma#L2103)、[channel-records.ts:41](../../apps/api/src/channels/channel-records.ts#L41)、[channels.controller.ts:151](../../apps/api/src/channels/channels.controller.ts#L151)、[channel-records.ts:133](../../apps/api/src/channels/channel-records.ts#L133)、[channel-catalog-query.ts:175](../../apps/api/src/discovery/channel-catalog-query.ts#L175)、[channel-catalog-query.ts:239](../../apps/api/src/discovery/channel-catalog-query.ts#L239)、[channel-catalog-receipt.ts:83](../../apps/api/src/discovery/channel-catalog-receipt.ts#L83)）。<br><br>**`platform_shared.company_fact`** 的 `switchboard_phones` 与 `public_whatsapp` 仅有格式等结构校验，无法区分企业总机与个人直拨号码（[green-company-fact.ts:438](../../apps/api/src/shared-facts/green-company-fact.ts#L438)、[迁移 SQL:137](../../packages/db/prisma/migrations/20261126141000_adr003_platform_shared_schema/migration.sql#L137)、[迁移 SQL:233](../../packages/db/prisma/migrations/20261128140000_platform_shared_entity_graph_v2/migration.sql#L233)）。<br><br>产品负责人于 2026-11-30 裁决有条件地允许平台公开来源个人数据池，约束见[个人数据隔离红线](../product-scope.md#个人数据隔离红线)。整改纳入 `data-iso-20261130`，先修复 `source_entity` 的明文存储问题。<br><br>`source_entity.cleaned` 明文存储邮箱和电话（C2），`source_entity.contentHash` 和 `source_channel_record` 的 `recordContentHash` 对包含个人字段的内容计算不加盐的摘要，且摘要进入租户侧（C3）。`company_fact` 的号码无法区分企业总机与个人直拨（C5）。各池是否满足 C1、C4，以及上面未列出的 C2、C3、C5 细项，由整改项目逐池核对。<br><br>`source_entity` 的整改已随 `data-iso-20261130` 工作包 A 合入代码（企业快照与联系信息分离、联系信息加密、企业字段摘要、保留期清理、DSR 联动擦除与防重入），待部署后生效。按产品负责人 2026-11-30 的收尾指示，以下仍不满足约束，本项目未整改，也尚未立项：`source_channel_record` 的 `recordContentHash` 不加盐摘要（C3）及其按人擦除与保留期（C4）；`company_fact` 号码无法区分企业总机与个人直拨（C5）；专利发明人池无法归一的姓名写入空盲键而不可按人擦除、墓碑检查与写入之间有并发窗口、墓碑仍按姓名单独匹配（C4）。在另行立项整改前，新代码不得扩大上述用法。 |
| `CON-DATA-003` | 建站对象键缺少租户根前缀 | `PARKED` | `OWN-SITE-BE` | `data-iso-20261130` 调查时发现，建站质量候选与质量叙事对象仍写入按站点的根键 `sites/{siteId}/quality-candidates/...`、`sites/{siteId}/quality-narratives/...`，旧发布仍接受 `sites/{siteId}/releases/{releaseId}` 前缀，不符合[个人数据隔离红线](../product-scope.md#个人数据隔离红线)中「租户对象存储按 `ws/{workspace_id}/` 前缀隔离」的要求（[site-builder.activities.ts:750](../../apps/api/src/temporal/site-builder.activities.ts#L750)、[quality-narrative.service.ts:114](../../apps/api/src/site-builder/quality/quality-narrative.service.ts#L114)、[site-release-prefix.ts:9](../../apps/api/src/site-builder/site-release-prefix.ts#L9)）。按站点区分，未见跨租户内容复用的证据。Site Builder 产品线按其现行 owner 规则另行整改，不在 `data-iso-20261130` 范围内；在此之前新代码不得新增无租户根前缀的建站对象键。 |

## 11.4 2026-12-01 CI 门禁简化决定

产品负责人批准退役 CI 降级检测器、O-C 签名回执与普通测试重跑审批，保留现有必需检查、合同破坏审批与发布签名。门禁类改动沿用工作区的不同模型非作者独立审查规则，由审查人在 PR 留确认评论。退役 PR 由负责人签发最后一次 O-C 回执。

初始收尾记录见 `/global/deliverables/ci-cd-engineering-reconstruction/cicd-20261130/closure-decision.md`，以上三项退役及审查方式以负责人同日后续裁决为准。实施位置见 [CI / 审查与合并流程](../backend/ci-merge-automation.md#门禁改动的审批)。

## 12. 关闭冲突的证据要求

1. 产品冲突：Decision/PDR、真实批准人、范围和被放弃方案。
2. 技术冲突：ADR 或机器合同、main 实现和相称测试。
3. 文档冲突：唯一主题 Owner、successor、引用映射和最后核验提交。
4. 权利/安全冲突：真实责任 Owner、适用条款/License、威胁/隐私评审和退出方案。
5. 可用性冲突：正式前端入口、部署环境、标准场景与 Release evidence。

执行者不能因为决定获批自行把无关 `OPEN_DECISION` 改成 `RESOLVED`。Gate 4–8 已通过，其中 Gate 8 为保留独立人工、真实 Release 和全部 blocker 的条件通过。2026-07-23 的文档瘦身授权只覆盖已列明的冗余文档与对应导航收口，不授权产品/OSS 实现、Site 10–12 或 Word 处置，也不关闭任何 blocker/gap。
