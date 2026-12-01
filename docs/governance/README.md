# 文档治理入口

> 文档 ID：`GOV-FE-000`
> 层级：`L1 / Registry index`
> 状态：`CURRENT`
> 事实 Owner：`OWN-DOC-GOV`
> 最后核验：2026-08-07

本目录只维护跨文档的稳定 ID、状态、Owner、冲突和追踪关系。产品边界、架构、ADR、当前状态、前端规则和机器合同仍由各自事实源负责。

## 1. 当前 Registry

| Registry                                | 回答的问题                   | 唯一负责的事实                                        |
| --------------------------------------- | ---------------------------- | ----------------------------------------------------- |
| [术语与状态](terminology-and-status.md) | 一个词或状态是什么意思       | 权威层、状态词和责任帽子                              |
| [能力登记](capability-register.md)      | 产品有哪些能力、各轴做到哪里 | Capability ID、用户结果、多轴状态和能力入口           |
| [核心对象登记](core-object-register.md) | 谁拥有数据，生命周期是什么   | Object ID、SoR、社会属性、生命周期与接缝              |
| [场景目录](scenario-catalog.md)         | 用什么场景评审和验收         | Scenario/Fixture ID、前置、恢复和证据状态             |
| [冲突登记](conflict-register.md)        | 哪些矛盾已裁决，哪些仍阻塞   | Conflict/Decision ID、状态、Owner 和裁决              |
| [追踪矩阵](traceability-matrix.md)      | 用户价值如何追到合同和证据   | Capability→Journey→Page→Object→Contract→Code→Scenario |

机器承重 Registry/Schema 另有：

| 机器合同                                                                                          | 负责的硬门                                                                                                                                                                                                                                                           |
| ------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| [`provider-registry/v1`](provider-registry.json)                                                  | Provider key、SourceClass、default enablement、许可、个人数据、call gate 与 test/evidence anchor；生成[人类页](../backend/provider-registry.md)                                                                                                                      |
| [`delivery-traceability/v1`](delivery-traceability.json)                                          | Capability→Object→operationId→code→test→Scenario→指定 kind 的 fresh Evidence；`PILOT/GA` 另须把同一 chain/capability/evidence set 精确绑定的 Release Bundle                                                                                                          |
| [`runtime-evidence/v1`](runtime-evidence.schema.json)                                             | commit、environment、验证窗口、kind、result 与 artifact digest；到期只作 historical                                                                                                                                                                                  |
| [`release-bundle/v1`](release-bundle.schema.json)                                                 | Scope、Promise、Source、Evidence、Operations、Data、Rollback、Guide、Learning，以及相互独立的机器/reviewer/用户授权/merge 声明与 `external_provenance`；当前无独立 readback verifier，所有 `PILOT/GA` 保持 fail closed                                               |
| [`app-user-table-privileges/v1`](app-user-table-privileges.json)                                  | `public` 下每张表上 `app_user` 的权限（含只授在列上的）与属主对新表的默认权限（只读）。改表或授权时同步核对清单与迁移，新表写入须显式授权                    |

不再维护逐文件登记或阶段工作包；普通文档导航由[项目门户](../README.md)承担，文件历史与审批 provenance 由 Git 和 PR 承担。真实发布所需字段、证据与学习回写要求由 Release Bundle 机器合同承重。

Release Bundle 的 shape 检查不等于 authenticity 检查。`CHECK_RUN / GITHUB_REVIEW / SIGNED_AUTHORIZATION`、merge parent 和 `evidence_ref` 在 bundle 中都是声明；`PILOT`/`GA` 晋级要求产品负责人 SSH 签名回执（PRD4-D12，`OWNER_SIGNED` + `PRODUCT_OWNER_SSH_SIGNATURE`，见 `release-authorization.schema.json` 与本目录 `release-authority-keys.json`），验证器离线重算全部绑定并验签。仅改成 `VERIFIED` 或填入 URL 会被拒绝；`EXTERNAL_UNVERIFIED` 仍阻断晋级，而不是“schema 通过即可晋级”。


## 2. 唯一事实规则

- Registry 只存索引和关系，不复制完整产品论证、实现细节或测试内容。
- 未指派的 SaaS、前端、设计、数据、QA、运营和安全责任继续显示为 `UNASSIGNED`，不得用 Codex 或模糊“团队”代填。
- 删除或替代承重文档前，必须先确认唯一事实已被当前 Owner 承接，并取得用户授权。
