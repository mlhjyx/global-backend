# 端到端追踪矩阵

> 文档 ID：`GOV-FE-007`
> 层级：`L1 / Registry`
> 状态：`CURRENT`
> 关系 Owner：`OWN-DOC-GOV`
> 产品批准基线：Gate 2 + Gate 4 + Gate 5 + Gate 6 + Gate 7 + Gate 8，2026-07-20；Gate 8 为保留独立人工、真实 Release 和全部 blocker 的条件通过
> 工程核验基线：`origin/main@23d111f7b400403deb7466abf34ab709685b8376`；存在性硬门见 [`delivery-traceability/v1`](delivery-traceability.json)

本表回答“一个用户结果如何追到页面、对象、机器合同、main 代码、测试和场景”。它不复制规范或测试内容；链接只证明关系存在，是否通过/部署仍看精确 Evidence/Release Bundle。

本表保留稳定追踪 ID 和历史验证口径。SaaS 已实现能力与运行证据见 [SaaS 状态](https://github.com/mlhjyx/gain-saas/blob/main/docs/status/current.md)。晋级判定仍使用规定的证据与签名。

## 1. 追踪规则

每个进入交付的 Capability 至少具备：

```text
Segment/Actor/Problem/Job
→ Journey
→ Capability
→ Page/State
→ Object/SoR
→ Contract/Event
→ main Implementation
→ Scenario/Fixture
→ Test/Runtime/Release Evidence
→ Guide/Learning
```

- 未存在的环节明确写 `NONE / FUTURE / BLOCKED`，不能留空让读者猜测。
- 用户、旅程和 Page ID 的批准结论已收口到当前 Registry；阶段论证保留在 Git/PR。
- “测试文件存在”只记 `TEST_ANCHOR`；除非有精确运行日期/提交/结果，不标 `TEST_PASSED_NOW`。
- 当前真实 Release Bundle 数以 `docs/releases/*.release.json` 为准；模板明确位于 `docs/templates/` 且永远不计作 release，不能从文档计划推出“用户可用”或“已发布”。
- 进入交付的机器链以 [`delivery-traceability.json`](delivery-traceability.json) 为准：Capability、Object、OpenAPI operationId、code path、test path 与 Scenario 都做真实存在性检查；`PILOT/GA` 另须满足链上全部 `required_evidence_kinds` 的 fresh PASS RuntimeEvidence，并由有效 Release Bundle 的 `traceability_bindings` 精确绑定同一 chain、capability 与 evidence set。Bundle 中的外部 refs 仅是待回读声明；当前独立 external verifier 不存在，所以所有 `PILOT/GA` 仍被 `RELEASE_EXTERNAL_PROVENANCE_UNVERIFIED` 阻断。
- 对 GrowthOS 与 Program C 的每条详细关系分别记录[唯一七轴基态](terminology-and-status.md#6-多轴交付状态) `PRODUCT / UX / SOURCE / TEST / RUNTIME / RELEASE / PILOT_GA`；`UAT` 是证据限定词，不是第八轴。`LOCAL_SOURCE_AUTHORITY_FOUND`、route/page 或 test anchor 只能作 `*_EVIDENCE / *_GAP / *_QUALIFIER`，不能升级 runtime、release、UAT、`PILOT_GA` 或 offerability。

## 2. 全 SaaS 产品地图追踪

| 产品区域 | Capability IDs | 主要 Journey / Jobs | Page IDs | 核心对象 | SoR Owner | 当前深度 | 后续规范归属 |
|---|---|---|---|---|---|---|---|
| 公共 Shell / 今日 | `CAP-SHELL-001`、`CAP-ID-001`、`CAP-ONB-001`、`CAP-TODAY-001` | `JRN-FE-001/007/008`；`JOB-FE-001/005` | `PAGE-FE-001..010` | `OBJ-FE-001/002/025/026` | `OWN-SAAS-PLATFORM` | `PRODUCT=APPROVED; UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; TEST=NOT_RUN; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=UNVERIFIED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; UX_QUALIFIER=MAP_COMPLETE_NOT_DEV_READY; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND; SOURCE_GAP=CAPABILITY_MANIFEST_NOT_IMPLEMENTED; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| 客户开发 | `CAP-BUYER-001`、`CAP-INTENT-001`、`CAP-COMP-001` | `JRN-FE-004/005`；`JOB-FE-006/007` | `PAGE-FE-060..066` | `OBJ-FE-009..011` | `OWN-BUYER-BE` 到 package；SaaS thereafter | 后端真实服务历史证据、前端 Mock；冻结已解除，M1 后重验并恢复实现；Phase 6 map complete | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| 增长执行 | `CAP-CAMP-001`、`CAP-CONTENT-001`、`CAP-PUBLISH-001` | `JRN-FE-006/008`；`JOB-FE-008/009` | `PAGE-FE-070..079` | `OBJ-FE-018/019/024/025` | `OWN-SAAS-PLATFORM` | `PRODUCT=NOT_OFFERED; UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=NOT_IMPLEMENTED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; PRODUCT_QUALIFIER=CURRENT_MVP; UX_QUALIFIER=LOCAL_SOURCE_OBSERVED; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND; SOURCE_GAP=CANONICAL_API_NOT_IMPLEMENTED; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| 互动与商机 | `CAP-ENGAGE-001`、`CAP-OPP-001` | `JRN-FE-005/008`；`JOB-FE-010/011` | `PAGE-FE-080..083` | `OBJ-FE-020..022/027/028..030` | `OWN-SAAS-PLATFORM` / Program C | `PRODUCT=APPROVED; UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=NOT_IMPLEMENTED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; UX_QUALIFIER=LOCAL_SOURCE_OBSERVED; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND; SOURCE_GAP=PROGRAM_C_CANONICAL_OBJECTS_NOT_IMPLEMENTED; TEST_GAP=PROGRAM_C_NOT_IMPLEMENTED; RELEASE_GAP=PROGRAM_C_NOT_IMPLEMENTED,REMOTE_CI_RELEASE_UNVERIFIED` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| 洞察 | `CAP-INSIGHT-001` | `JRN-FE-008`；`JOB-FE-012` | `PAGE-FE-084..086` | `OBJ-FE-023` + read models | `OWN-SAAS-PLATFORM` | `PRODUCT=NOT_OFFERED; UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=NOT_IMPLEMENTED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; PRODUCT_QUALIFIER=CURRENT_MVP; UX_QUALIFIER=LOCAL_SOURCE_OBSERVED; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND,SITE_COST_SUBSET_AS_BUILT; SOURCE_GAP=PLATFORM_READ_MODEL_NOT_IMPLEMENTED; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| 团队/集成/设置/运营 | `CAP-INTEG-001`、`CAP-TEAM-001`、`CAP-SET-001`、`CAP-ADMIN-001` | 多旅程横切 | `PAGE-FE-090..096` | `OBJ-FE-001/002/024..026` | `OWN-SAAS-PLATFORM` | `PRODUCT=PROPOSED; UX=FLOW_ONLY; SOURCE=PARTIAL_AS_BUILT; TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=UNVERIFIED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; PRODUCT_GAP=BILLING_CREDITS_DEFERRED; UX_QUALIFIER=MAP_COMPLETE_NOT_DEV_READY; SOURCE_EVIDENCE=LOCAL_SOURCE_AUTHORITY_FOUND; SOURCE_GAP=BILLING_CREDITS_NOT_IMPLEMENTED; RELEASE_GAP=REMOTE_CI_RELEASE_UNVERIFIED` | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) |
| 企业事实横切 | `CAP-TRUTH-001`、`CAP-KNOW-001` | `JRN-FE-002/006`；`JOB-FE-001/002/004/009` | `PAGE-FE-020..026/034..039` | `OBJ-FE-003..008/017` | `OWN-TRUTH-BE` + `OWN-SITE-BE` | Phase 6 map complete；后端地基存在；审核合同未完成 | [页面目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md) + [Site 生命周期](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/modules/independent-site-management/lifecycle-permissions-and-state.md) |

完整 Page 名称和当前归属见[页面与能力目录](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/04-page-and-capability-catalog.md)。该目录不证明页面已接入。

## 6. 权限、状态、指标与运营横切

| Concern ID | Applies to | 当前事实源 | 缺口 | Future owner/spec |
|---|---|---|---|---|
| `TRC-FE-PERM-001` | 所有 Capability/Page/Object | Workspace RLS、JWKS、本表社会属性 | [当前权限规范](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/06-permissions-and-data-visibility.md) + [Site 矩阵](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/modules/independent-site-management/lifecycle-permissions-and-state.md)已定义；allowed actions 合同仍缺 | `OWN-SAAS-PLATFORM` / `BLK-FE-003` |
| `TRC-FE-AI-001` | Claim / Recommendation | bounded AI tasks、Claim/Evidence | [AI/Evidence](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/frontend/08-ai-approval-evidence-and-human-control.md)和 Site fail-closed 已定义；Site review/impact 合同仍缺 | `OWN-PRODUCT` / `BLK-FE-004` |
| `TRC-FE-QA-001` | 所有 UI scenarios | tests + scenario catalog | `PRODUCT=APPROVED; UX=SPEC_READY; SOURCE=NOT_IMPLEMENTED; TEST=NOT_IMPLEMENTED; RUNTIME=NO_TRUSTED_OBSERVATION; RELEASE=NOT_IMPLEMENTED; PILOT_GA=NOT_AUTHORIZED; UAT=NOT_RUN; SOURCE_EVIDENCE=NORMATIVE_SPEC_FOUND`；component/token implementation、executable fixtures、frontend E2E、a11y/visual/performance/security evidence 仍缺 | `OWN-QA-EVIDENCE` / `BLK-FE-001/002/006` |
| `TRC-FE-COMM-001` | entitlement/budget/publish/license | cost ledger/OSS audit/decision inputs |套餐、额度、升级/降级、License approval、exit plan | `OWN-SEC-COMMERCIAL` / Phase 4/7 |

## 7. 来源到规范的迁移追踪

| Source family | 已迁入的稳定关系 | 仍需迁入 | 不得做什么 |
|---|---|---|---|
| Phase 1 audit | source/evidence/conflict IDs、implementation truth caveats | 稳定结论已收口，原过程可由 Git/PR 恢复 | 用当前 main 重写历史审计 |
| Phase 2 product baseline | Segment/Actor/Problem/Job/Journey/Page/Decision IDs | 当前 Registry、前端规范 已承接；后续用户研究/实现仍待 | 把评审过程或规格当已实现页面 |
| 五份 Word | 用户/对象/场景/治理方法输入已进入 Phase 2/4/5/6；初始 OSS/技术候选已进入 `ADP-FE-001..031` | Gate 7 已批采用决定；后续 Card 依独立批准追加；实现门保留 | 整份复制为 current PRD，或把候选写成已实现 |
| 本地 React/Readdy/HTML | 原型、视觉和流程冲突已登记 | Phase 4/7 逐资产/页面采用决定 | 当作正式 repo、设计系统、License 或部署证明 |
| GoodJob/竞品/OSS | 功能生命周期表达、权限社会属性、Guide/FAQ、采用方法已映入 `ADP-FE-031` 与采用政策 | 后续真实 Guide/用户验证 | 从竞品功能反推我们的范围或“测试全绿” |

当前文件入口由[项目文档门户](../README.md)维护；历史动作和审批 provenance 由 Git/PR 保留。

## 8. 当前追踪完整性

### 已闭合的关系

- 24 个顶层 Capability 已映射到产品区域、Page family、核心对象和 Owner。
- 30 个核心对象均有 SoR、唯一 Object Owner、事实状态和社会属性/生命周期边界；Program C 新对象仍是 product-specified，不能按登记数量推导实现。
- 8 条 Journey 和完整 Page ID 集未丢失；冻结/外部/后置能力在地图中保留但没有被点亮为可用。
- 旧 Word、本地原型和外部项目均有明确输入边界，不覆盖当前规范。

### 仍是后续硬门

- `OWN-SAAS-FE`、`OWN-DESIGN`、`OWN-SAAS-PLATFORM` 等实际人员/团队未指派；角色责任唯一但 operational assignee 缺失。
- Claim public review、Workspace/Entitlement、Publish/Domain/Inquiry、指标事件等机器合同未建。
- Fixture 仍为 `CATALOG_ONLY`；正式 frontend、E2E、受控视觉设计资产、面向真实用户的 Guide、真实 Release Bundle 和发布学习记录不存在。
- `architecture/current.md` 的手写 OpenAPI 数字已删除；`INTEGRATION.md` 的 R3-B1 文案漂移仍按 Conflict Registry 管理。

因此，本表证明“关系已登记”，不证明 Dev-Ready、实现、部署或用户可用。全局前端规则为 `APPROVED_AT_GATE_4`，产品域为 `APPROVED_AT_GATE_6 / MAP_COMPLETE / NOT_DEV_READY`；32 项外部候选保留各自已批准决定，但八项现用能力也仍只标 `*_HARDEN`。独立人工仍 `NOT_RUN / BLK-FE-006`；当前 Release Bundle 数与获客机器链状态只见 [`status/current.md`](../status/current.md)，Site 发布链继续 `TARGET_NOT_RUNNABLE`。
