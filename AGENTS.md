# Backend 执行规则

## 0. 开工与权限

- 按 `/global/AGENTS.md` 核对 `pwd`、目标提交、分支和权限。用独立任务 worktree，确认一个文件只有一个写入者，保留他人的改动、未跟踪文件和独有提交。操作见 [worktree 手册](docs/backend/worktree-management.md)。
- 以代码、迁移和机器合同为准。查 [产品范围](docs/product-scope.md)、[架构](docs/architecture/current.md) 与 [文档入口](docs/README.md) 确定边界。主线、服务和部署状态以现场回读为准。
- 推送、PR、合并、发布、部署、费用、数据或凭据变更按具体授权执行。宿主操作先读工作区 RUNBOOK，开发仅监听 loopback；密钥只经环境或 secret store。

## 1. 产品与安全

- 引擎交付不可变的 `LeadQualifiedPackage`。用户身份、Campaign/触达与商机主状态归 SaaS。引擎验证 SaaS 签发的 JWKS token，服务端执行权限。
- 禁止跨租户去重或复用个人数据。以 `app_user`、事务内 `app.current_workspace_id` 和 FORCE RLS 访问租户数据。权限较高的连接只用于明确授权的平台操作。
- 系统边界校验外部数据、身份和权限，SQL 参数化，日志记录有界错误并隐藏密钥及个人数据。出网遵守 ToolBroker 和来源政策，保持 SSRF 防护、逐跳校验、超时、字节上限和幂等。例外见 [架构](docs/architecture/current.md#出网约束)。
- 开发、试点、生产共用产品实现，只通过配置隔离身份、端点和资源；保持发布制品身份及就绪门。测试替身限于隔离验证。快速通道按[运维手册](docs/backend/dev-fast-lane.md)。
- 新增迁移采用前向 SQL，设置 `lock_timeout`，保持历史迁移完整性。新约束先 `NOT VALID` 再校验；`SECURITY DEFINER` 使用 `SET search_path = pg_catalog, public, pg_temp`。
- 产品费用授权、供应商实际成本和 SaaS 钱包分别核对。真实外部调用由任务明确授权，保留技术上限、停用开关和持久回执。

## 2. 验证与交付

- OpenAPI 由代码导出。按影响验证构建、类型、lint、接口一致性、迁移及数据库权限。保留密钥扫描和 GitHub Actions 的 40 位 SHA 固定。见 [CI 与发布](docs/backend/ci-merge-automation.md)、[数据库检查](docs/backend/ci-gates.md)。
- 保护分支、审查、中文 PR 格式和 squash 合并按 [贡献指南](CONTRIBUTING.md) 与 `/global/AGENTS.md`。交付分清本地验证、CI、运行部署和真实业务验收。
