# Backend 工作指南

在 Global 宿主先按 `/global/AGENTS.md` 选择工作树、核对基线和授权。其他环境从[本地起步](README.md#本地起步)开始。详见[文档索引](docs/README.md)。

## 按改动找入口

- [产品事实](docs/backend/product-evidence.md)与[官网证据](docs/backend/page-evidence-and-home-draft.md)要能追到原文。验证核准和撤销如何影响画像、查询与草稿。
- 沿[画像](apps/api/src/icp/)、[寻源](apps/api/src/discovery/)和[工作流](apps/api/src/temporal/discovery.streaming.workflow.ts)查资格、评分、联系人及采纳。区分未调用、失败、空结果和反证，单一来源失败不阻断其他可用来源。
- [模型任务](docs/backend/model-governance.md)改提示词、模型、推理档、路由或缓存时，同步[台账](docs/governance/model-task-registry.json)与变更记录，用固定样本核对实际作答、回退和效果。

## 不能破坏的约束

- [用户令牌用 JWKS 验签](packages/contracts/INTEGRATION.md#认证与调用边界)并检查权限。服务间调用按端点核验机器身份，不向浏览器暴露。租户事务用 `app_user` 设置 `app.current_workspace_id`，保持 FORCE RLS。[个人数据](docs/product-scope.md#个人数据隔离红线)不跨租户去重或复用。全局禁联仅用带密钥盲索引拦截。核对人、公司、渠道归属及退订、禁联、退信的发前检查与回写。
- Workflow 保持确定性，I/O 放入 Activity。影响历史重放时用 `patched()` 或在获准窗口排空任务。外部访问遵守 ToolBroker、[来源政策](docs/backend/provider-registry.md)、SSRF 防护和[统一执行限制](apps/api/src/execution-limits/)。
- 人工采纳后的 `LeadQualifiedPackage` 不可变。核对[事件](packages/contracts/events/)出箱、重复消费和[下游交付](packages/contracts/INTEGRATION.md#事件消费与确认)。破坏在用接口前，先确认 SaaS 已移除调用、更新清单并上线，见[兼容顺序](packages/contracts/README.md#saas-消费兼容顺序)。

## 开发与检查

- 控制器、DTO 或 Swagger 变更时，按[导出步骤](packages/contracts/README.md#变更与兼容性检查)生成、复核并提交 OpenAPI，禁止手改生成物。
- 数据库迁移按高风险处理，只追加前向 SQL，考虑锁超时和旧版兼容。[数据库检查](docs/backend/ci-gates.md)会执行迁移，仅用获准的一次性 pgvector 库验证漂移、迁移完整性和 RLS。
- [贡献与提交](CONTRIBUTING.md) · [CI](.github/workflows/ci.yml) · [发布与回退](docs/backend/ci-merge-automation.md)
