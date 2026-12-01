# 产品能力登记

> 文档 ID：`GOV-FE-003`
> 层级：`L1 / Registry`
> 状态：`CURRENT`
> 事实 Owner：`OWN-PRODUCT`
> 产品批准来源：Gate 2 推荐组合；全局前端来源：Gate 4；产品域来源：Gate 6；外部采用组合来源：Gate 7（2026-07-20）
> 历史工程核验基线（2026-08，仅作本表多轴状态的 provenance）：`origin/main@23d111f7b400403deb7466abf34ab709685b8376`；当前实现事实以 [status/current.md](../status/current.md) 为准，本表的 Capability 多轴状态不因该基线过期而自动晋级或降级

本表是 Capability ID、用户结果和多轴状态的唯一登记。当前前端规范、页面目录和 Capability Pack 只能引用本表 ID；审批与审计过程保留在 Git/PR，不再维护平行能力清单。

钱包、设置、导航等租户产品现行实现读 [SaaS 状态](https://github.com/mlhjyx/gain-saas/blob/main/docs/status/current.md)。多轴登记按本仓批准的设计与证据使用。

## 1. 读表规则

- 详细状态行必须使用[唯一七轴模型](terminology-and-status.md#6-多轴交付状态)：`PRODUCT / UX / SOURCE / TEST / RUNTIME / RELEASE / PILOT_GA`；七轴基态互相独立。
- `UAT` 是相关用户面 Capability 的必填证据限定词，不是第八轴；`*_EVIDENCE / *_GAP / *_QUALIFIER` 只解释基态，不得代替基态或授权 `PILOT_GA`。
- `Accountable Owner` 是该 Capability 的唯一责任帽子；实现事实仍由追踪矩阵中的代码/契约 Owner 签发。
- `正式能力包` 是当前或未来规范归属；文档轴的 `SPEC_READY` 不自动升级前端、质量或可用性轴。
- 可见性由服务端 capability/entitlement 决定；本表不是客户端 feature flag。
- GrowthOS 仅以 `/global/frontend/growthos-source` 的 archive+patch materialization 作为 `LOCAL_SOURCE_AUTHORITY_FOUND`；owner、remote、hosted CI、deployment 与 current release adoption 仍为 `REMOTE_CI_RELEASE_UNVERIFIED`。本地 route/page/test 不能证明 runtime、UAT 或用户可用。

## 2. 全 SaaS 能力地图

| Capability ID | 用户结果 / 产品区域 | 产品 | UX / 前端 | API / 数据与工作流 | 质量 / 可用性 | Accountable Owner | 正式能力包 |
|---|---|---|---|---|---|---|---|
| `CAP-SHELL-001` | 在正确 Workspace 中导航、搜索和恢复上下文 / 公共 Shell | `PRODUCT=APPROVED` | `UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; UX_QUALIFIER=MAP_COMPLETE_NOT_DEV_READY; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND` | SaaS contract/capability manifest `NOT_IMPLEMENTED` | `TEST=NOT_RUN; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=UNVERIFIED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | `OWN-SAAS-PLATFORM` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| `CAP-ID-001` | 安全注册、登录、会话和账户恢复 / Shell | `PRODUCT=APPROVED` | `UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND; SOURCE_GAP=LOCAL_SOURCE_DRIFT`；固定 `/sites` redirect 是 observed drift | 旧 Spring 与目标冲突；正式 SaaS contract `EXTERNAL_OWNED` | `TEST=NOT_RUN; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=UNVERIFIED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | `OWN-SAAS-PLATFORM` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| `CAP-ONB-001` | 首次建立 Workspace、企业草案和目标 / Shell+企业 | `PRODUCT=PROPOSED` | `UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; UX_QUALIFIER=MAP_COMPLETE_NOT_DEV_READY; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND,BACKEND_SITE_INTAKE_AS_BUILT` | 跨域合同未定；Backend Site intake 子集存在 | `TEST=NOT_RUN; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=UNVERIFIED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; TEST_QUALIFIER=CURRENT_SCOPE_NOT_RUN; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | `OWN-PRODUCT` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) + [Site intake](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/modules/independent-site-management/journeys-and-page-spec.md) |
| `CAP-TODAY-001` | 看见今天最重要的任务、审批、异常和机会 / 今日 | `PRODUCT=APPROVED` | `UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; UX_QUALIFIER=MAP_COMPLETE_NOT_DEV_READY; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND` | 跨域读模型 `NONE/EXTERNAL_OWNED` | `TEST=NOT_RUN; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=UNVERIFIED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | `OWN-SAAS-PLATFORM` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| `CAP-TRUTH-001` | 维护可追溯、可审核、可撤销并可跨域复用的企业/产品事实 / 企业与信任 | `APPROVED` 共享事实域原则 | `PROTOTYPE / MOCK_PROTOTYPE`；Phase 6 `MAP_COMPLETE` | Company/Claim `VERIFIED`；Offering/Knowledge/Asset/impact 跨域合同不完整 | `CONTRACT+REAL_SERVICE` 子集；统一用户可用性 `UNKNOWN` | `OWN-PRODUCT` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| `CAP-BUYER-001` | 发现、富集和资格化可解释目标客户 / 客户开发 | `APPROVED`；M1 后恢复实施 | `PROTOTYPE / MOCK_PROTOTYPE`；`MAP_COMPLETE / NOT_DEV_READY` | `EXPORTED / VERIFIED` | `REAL_SERVICE` 历史证据；恢复前须重验 | `OWN-BUYER-BE` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| `CAP-INTENT-001` | 理解需求、时机和为什么现在 / 客户开发 | `APPROVED`；M1 后恢复实施 | `PROTOTYPE / MOCK_PROTOTYPE`；`MAP_COMPLETE / NOT_DEV_READY` | `EXPORTED / VERIFIED` | `REAL_SERVICE` 历史证据；恢复前须重验 | `OWN-BUYER-BE` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| `CAP-CAMP-001` | 把目标、受众、内容、渠道和预算组织为增长计划 / 增长执行 | `PRODUCT=NOT_OFFERED; PRODUCT_QUALIFIER=CURRENT_MVP` | `UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; UX_QUALIFIER=LOCAL_SOURCE_OBSERVED; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND; SOURCE_GAP=CANONICAL_API_NOT_IMPLEMENTED` | canonical API/SoR `NONE` | `TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=NOT_IMPLEMENTED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | `OWN-SAAS-PLATFORM` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| `CAP-CONTENT-001` | 基于批准事实生成、审核和复用内容 / 增长执行 | `PRODUCT=NOT_OFFERED; PRODUCT_QUALIFIER=CURRENT_MVP`；仅保留 bounded prototype 输入 | `UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; UX_QUALIFIER=BOUNDED_PROTOTYPE_ONLY; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND; SOURCE_GAP=CANONICAL_API_NOT_IMPLEMENTED` | `NONE`；Site 内部 Claim 不能替代平台合同 | `TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=NOT_IMPLEMENTED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | `OWN-SAAS-PLATFORM` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| `CAP-PUBLISH-001` | 受控发布多渠道内容并恢复部分失败 / 增长执行 | `PRODUCT=NOT_OFFERED; PRODUCT_QUALIFIER=CURRENT_MVP` | `UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; UX_QUALIFIER=LOCAL_SOURCE_OBSERVED; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND; SOURCE_GAP=CANONICAL_API_NOT_IMPLEMENTED` | canonical API/SoR `NONE` | `TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=NOT_IMPLEMENTED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | `OWN-SAAS-PLATFORM` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| `CAP-ENGAGE-001` | 聚合互动、回复和升级 / 互动与商机 | `PRODUCT=APPROVED` | `UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; UX_QUALIFIER=MAP_COMPLETE_NOT_DEV_READY; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND; SOURCE_GAP=CANONICAL_INBOX_PROVIDER_LOOP_NOT_IMPLEMENTED`；Conversation substrate only | canonical inbox/provider loop `NOT_IMPLEMENTED` | `TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=NOT_IMPLEMENTED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | `OWN-SAAS-PLATFORM` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| `CAP-OPP-001` | 把互动推进为 QGO/SAO/Outcome / 互动与商机 | `PRODUCT=APPROVED`；SaaS Program C owns the aggregate | `UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; UX_QUALIFIER=LOCAL_SOURCE_OBSERVED; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND; SOURCE_GAP=CANONICAL_AGGREGATE_NOT_IMPLEMENTED` | receipt/consumer/Opportunity/QGO/SAO/Outcome `NOT_IMPLEMENTED` | `TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=NOT_IMPLEMENTED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | `OWN-SAAS-PLATFORM` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| `CAP-INSIGHT-001` | 解释质量、成本、归因和下一步 / 洞察 | `PRODUCT=NOT_OFFERED; PRODUCT_QUALIFIER=CURRENT_MVP` | `UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; UX_QUALIFIER=LOCAL_SOURCE_OBSERVED; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND,SITE_COST_SUBSET_AS_BUILT; SOURCE_GAP=PLATFORM_READ_MODEL_NOT_IMPLEMENTED` | 平台读模型 `NONE`；Site cost 子集已建 | `TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=NOT_IMPLEMENTED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | `OWN-SAAS-PLATFORM` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| `CAP-KNOW-001` | 跨内容与 Campaign 治理企业知识与资料 | `APPROVED` 共享底座原则；全平台能力未建 | `PROTOTYPE / MOCK_PROTOTYPE`；Phase 6 `MAP_COMPLETE` | Site KB 子集 `VERIFIED`；平台合同 `NONE` | Site 子集 `REAL_SERVICE / INTERNAL_ONLY` | `OWN-PRODUCT` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| `CAP-COMP-001` | 维护可解释的市场/竞品观察 | `PROPOSED` | `PROTOTYPE / MOCK_PROTOTYPE`；`MAP_COMPLETE / NOT_DEV_READY` | `NONE` | `UNTESTED / UNKNOWN` | `OWN-PRODUCT` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| `CAP-INTEG-001` | 授权、诊断和退出外部连接 | `PRODUCT=PROPOSED` | `UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; UX_QUALIFIER=MAP_COMPLETE_NOT_DEV_READY; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND; SOURCE_GAP=VAULT_OAUTH_SCOPE_NOT_IMPLEMENTED` | 正式 vault/OAuth/scope `NONE` | `TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=UNVERIFIED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | `OWN-SAAS-PLATFORM` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) + [外部能力 Registry](../backend/oss-registry.md) |
| `CAP-TEAM-001` | 管理成员、角色、审批和数据范围 | `PRODUCT=PROPOSED` | `UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; UX_QUALIFIER=MAP_COMPLETE_NOT_DEV_READY; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND; SOURCE_GAP=WORKSPACE_POLICY_NOT_IMPLEMENTED` | 正式 Workspace policy `NONE` | `TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=UNVERIFIED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | `OWN-SAAS-PLATFORM` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| `CAP-SET-001` | 管理个人、Workspace、安全、隐私和偏好 | `PRODUCT=PROPOSED; PRODUCT_GAP=BILLING_CREDITS_DEFERRED` | `UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; UX_QUALIFIER=MAP_COMPLETE_NOT_DEV_READY; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND; SOURCE_GAP=BILLING_CREDITS_NOT_IMPLEMENTED` | 旧 Spring 与目标边界冲突；`cap_microusd` 不是 customer balance/quota/pricing | `TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=UNVERIFIED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | `OWN-SAAS-PLATFORM` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| `CAP-ADMIN-001` | 平台运营以最小权限管理租户和事故 | `PRODUCT=UNDEFINED; PRODUCT_GAP=TARGET_AND_OWNER_UNVERIFIED` | `UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; UX_QUALIFIER=MAP_COMPLETE_NOT_DEV_READY; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND; SOURCE_GAP=CANONICAL_ADMIN_IMPLEMENTATION_NOT_IMPLEMENTED` | 旧 Spring 局部实现不构成目标 | `TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=UNVERIFIED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | `OWN-SAAS-PLATFORM` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |

## 4. Gate 2 已批准的组合

| Decision | 批准内容 | Capability 影响 |
|---|---|---|
| `DEC-FE-P2-001` | 首批客户：B2B 制造、工贸一体、传统出口 | 所有首批 UX/Fixture 默认围绕该细分，不扩大为通用行业 |
| `DEC-FE-P2-002` | 默认日常操作者：海外增长/外贸运营 | 日常操作者以 `ACT-FE-002` 为主角色 |
| `DEC-FE-P2-003` | 一级 IA（历史） | 现役导航以 SaaS 产品说明为准 |
| `DEC-FE-P2-005` | Claim fail-closed，优先自助审核，必要时受控运营兜底 | 批准仍须满足 Claim 证据门 |
| `DEC-FE-P2-006` | 保持对象 ownership；外部 SaaS repo/Owner 仍待指定 | 不以旧 Spring 或本地原型改变 SoR |
| `DEC-FE-P2-007` | 用户可见承诺止于真实合同范围 | Publish/Domain/Rollback/Inquiry/Analytics 继续后置 |
| `DEC-FE-P2-009` | 正式前端/设计 Owner 未关闭时保持 blocker | 不进入实际前端设计或实现 |

## 5. Gate 4 全局规范与 Phase 6 产品域映射

Gate 4 已批准以下 `CURRENT` 横切规范；它们不改变任何 Capability 的前端、质量或可用性轴。Phase 6 只把产品域升级为地图完整：

| Capability 范围 | 全局规范入口 | 仍需模块/实现补齐 |
|---|---|---|
| 全部 | [体验原则](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/01-product-experience-principles.md)、[页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) | 模块 outcome/page manifest、用户验证 |
| Shell/Today/管理 | [IA](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/02-information-architecture.md)、[Shell](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/05-navigation-and-workspace-shell.md) | SaaS repo、read model、Workspace/capability contract |
| 全部对象与动作 | [权限与数据可见性](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/06-permissions-and-data-visibility.md) | 正式 role/entitlement/allowed actions/privacy policy |
| 全部长任务/异步 | [状态与恢复](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/07-state-error-degradation-and-recovery.md) | 域 error/state mapping、页面设计、E2E |
| 含 AI/事实/外部动作 | [AI/Evidence/Approval](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/08-ai-approval-evidence-and-human-control.md) | task/Claim/Approval/execution auth 合同 |
| 全部 UI | [设计系统与内容](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/09-design-system-and-content-guidelines.md)、[微文案目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/design/content-and-microcopy-catalog.md) | `PRODUCT=APPROVED; UX=SPEC_READY; SOURCE=NOT_IMPLEMENTED; TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=NOT_IMPLEMENTED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; SOURCE_EVIDENCE=NORMATIVE_SPEC_FOUND`；受控设计源、Token values、组件实现和视觉验证仍缺 |
| 全部 Release | [a11y/性能/i18n](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/10-responsive-accessibility-and-performance.md)、[分析/测试/证据](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/12-analytics-testing-and-release-evidence.md) | `PRODUCT=APPROVED; UX=SPEC_READY; SOURCE=NOT_IMPLEMENTED; TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=NOT_IMPLEMENTED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; SOURCE_EVIDENCE=NORMATIVE_SPEC_FOUND`；正式 repo 和 executable a11y/visual/performance tests 仍缺 |
| 产品 Capability | [页面与能力目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md)与本 Registry | 只保留地图级归属；仍需正式 SoR/repo/Owner、页面级 UX、合同、设计、Fixture、实现和证据 |

这些全局规则已在 Gate 4 升级为当前目标规范；Phase 6 Pack 同样不会把 Mock/`NONE` 的实现轴升级。

## 7. 变更协议

- 新能力先确认是否已有 Parent/ID；不得因新增页面或 OSS 再建同义 Capability。
- Product state 由 `OWN-PRODUCT` 批准；代码状态必须来自 main/机器证据；可用性升级必须有真实前端/部署证据。
- 冻结产品域可以修正文档和安全缺陷，但恢复新增开发需产品负责人明确指令。
- Capability 被拆分时保留 Parent；被拒绝/取代时保留 ID 和 successor，不复用编号。
- 正式 Capability Pack 只引用本表、对象、场景和契约，不复制这些 Registry 的整表内容。
