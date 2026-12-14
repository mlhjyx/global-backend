# Backend 工作指南

在 Global 工作区，先读 `/global/AGENTS.md`。即使从独立工作树或子目录启动，也要核实工作区规则和本仓基线。共用的产品原则、权限、派工、审查、合并和宿主操作由工作区维护。本文只说明引擎内的职责、约束和验证。

## 按改动找入口

| 改动 | 起点 | 验收追到哪里 |
|---|---|---|
| 卖家资料与产品 | [事实用途与修订](docs/backend/product-evidence.md)、[官网证据](docs/backend/page-evidence-and-home-draft.md) | 从原文到已核准产品，再到实际画像、查询及草稿。撤销后不再使用旧事实 |
| 画像、寻源与判断 | [画像](apps/api/src/icp/)、[来源与身份](apps/api/src/discovery/)、[流式工作流](apps/api/src/temporal/discovery.streaming.workflow.ts) | 建档、画像、计划、寻源、资格与评分、联系人补强、人工采纳、合格线索。区分来源未调用、失败、空结果和真实反证 |
| 联系人及触达避让 | [个人数据隔离](docs/product-scope.md#个人数据隔离红线)、[加密与重放](docs/backend/operation-result-pii.md) | 核对人、公司、渠道及空间归属。验证禁联、退订、退信的发前检查和回写 |
| API 与事件 | [合同](packages/contracts/README.md)、[事件定义](packages/contracts/events/)、[SaaS 接入](packages/contracts/INTEGRATION.md) | 核实真实调用方、出箱事件、重复消费和下游可用结果。人工采纳后交付的 `LeadQualifiedPackage` 保持不可变 |
| 模型与工具 | [模型治理](docs/backend/model-governance.md)、[来源目录](docs/backend/provider-registry.md) | 核对实际模型、回退与调用回执。提示词、模型、推理档位或主备路由变化同步[模型台账](docs/governance/model-task-registry.json)、变更记录和固定样本对照 |

## 不能破坏的约束

- 校验 SaaS 签发的令牌，按 JWKS 和服务端权限判断。租户表用 `app_user`，事务内设置 `app.current_workspace_id`，保持 FORCE RLS。租户个人数据不跨租户去重或复用。全局禁联只用带密钥盲索引阻止联系。
- [数据库](packages/db/)只新增前向 SQL，不改已应用迁移。考虑锁超时和旧版本读取。删表、删列、删角色及其他迁移按高风险流程。
- Workflow 保持确定性。网络、数据库等 I/O 放入 Activity。影响历史重放的改动使用 `patched()` 演进或在获准窗口排空在途任务。查明未决调用后再重试。
- 外部访问遵守 ToolBroker、来源政策和 SSRF 防护。次数、并发和超时由[执行限制](apps/api/src/execution-limits/)统一控制。运行时技能与开发工具隔离。
- 删除或破坏 SaaS 在用接口前，先让 SaaS 停止调用并更新 `packages/engine-client/used-operations.json`，合并且上线后再提交引擎变更，按流程标记 `breaking-api`。标签不能替代下游迁移。

## 开发与检查

在 `/global/.agy-worktrees/backend/<任务>` 的独立分支开发。核对 `pwd`、`git rev-parse HEAD`、`git status --short --branch` 与任务基线。根 checkout 只按授权快进同步，不能改文件或覆盖 dist。保留他人的工作。清理前核对归属、未提交内容、独有提交与授权。

- 按[本地起步](README.md#本地起步)准备。例行检查交给 [CI](.github/workflows/ci.yml)，需要复现时可在任务工作树运行 `pnpm --filter @global/api lint`、`node scripts/governance-unsafe-raw-sql.mjs verify`。仓内不保留测试代码，回放证据放受控任务目录。
- 控制器、DTO 或 Swagger 变化按[导出步骤](packages/contracts/README.md#变更与兼容性检查)重新生成 OpenAPI，审查预期差异并随实现交付，禁止手改生成物。数据库变化按[数据库检查](docs/backend/ci-gates.md)核对漂移、迁移完整性和 RLS，脚本会执行迁移，只可指向获准的一次性 pgvector 库。
- 本仓公开。保留提交和推送密钥扫描，不读取、输出或提交密钥、令牌和真实个人联系方式。按[贡献指南](CONTRIBUTING.md)及[PR 模板](.github/pull_request_template.md)交付，明确复现、验证范围及未验证项。发布与回退另见[运维说明](docs/backend/ci-merge-automation.md)。
