# Backend 开发规则

本仓是 GainOS 的获客引擎，负责根据卖方资料生成客户画像、规划并执行多源寻源、做资格判断和联系人补强，并在人工采纳后产出不可变的 `LeadQualifiedPackage`。用户账号、页面、邮件触达和商机管理在 `gain-saas`。两仓通过代码导出的 OpenAPI 合同与 Outbox 集成事件协作。SaaS 的实际接口调用记录在 `packages/engine-client/used-operations.json`。

## 目录地图

- [apps/api](apps/api/)：NestJS API、客户 Temporal Worker、获客业务模块、数据源适配器与运维脚本。
- [packages/db](packages/db/)：Prisma schema、前向 SQL 迁移和数据库检查脚本。
- [packages/contracts](packages/contracts/)：代码导出的 OpenAPI 文档和事件 JSON Schema。
- [infra](infra/)：运行时 Compose、MinIO 初始化、SearXNG、Langfuse 观测与原生 Temporal 配置。
- [scripts](scripts/)：Raw SQL 检查、镜像验证、供应链审计、Frame 与度量脚本。
- [docs](docs/)：产品边界、当前架构、运维操作说明、治理基线和指标字典。

## 开发与检查

开工前先读 `/global/AGENTS.md` 核对目标提交和权限。根 checkout（`/global/backend`）只做 `git pull --ff-only origin main`，日常开发一律在 `/global/.agy-worktrees/backend/<任务>` 下建独立分支和工作树，合入后再清理自己的工作树和本地分支，不动别人的目录。

在工作树根目录常用命令（本地准备配置和启动方式见 [README.md](README.md#本地起步)）：

```bash
pnpm install --frozen-lockfile
pnpm --filter @global/contracts build
pnpm --filter @global/db generate
pnpm --filter @global/api build          # 含 TypeScript 类型检查
pnpm --filter @global/api lint
node scripts/governance-unsafe-raw-sql.mjs verify
```

改动接口后重导出并核对 OpenAPI 一致性：

```bash
NODE_ENV=test APP_ENVIRONMENT=test API_BIND_HOST=127.0.0.1 DATA_PROCESSOR_JURISDICTION=EU \
  node apps/api/dist/main.js --export-openapi
git diff --exit-code HEAD -- packages/contracts/openapi/openapi.json
```

改动数据库迁移或 schema 后，按 [数据库检查说明](docs/backend/ci-gates.md) 在带 pgvector 的一次性库中核对 Prisma 漂移、迁移完整性和 RLS 目录。

CI 只做基础检查（构建、类型检查、lint、G17、OpenAPI 一致性与 PR 破坏性变更检查、密钥扫描，以及按路径触发的数据库、OCI 镜像和 Temporal Go 编译检查），详见 [CI 与镜像发布](docs/backend/ci-merge-automation.md)。仓库不放测试代码。

引擎运行镜像由运维按 `main` 上的完整提交号在本机构建并冒烟，发布与回退见工作区 `/global/local-config/RUNBOOK.md` §2。

## 不能破坏的约束

- **获客主链与触达避让**：保持「建档 → 画像 → 计划 → 寻源 → 资格判断 → 联系人补强 → 人工采纳 → 合格线索」完整可用；发信前对禁联、退订和退信的判断与回写必须继续生效。
- **租户隔离与行级权限**：用 SaaS 签发的 JWKS 校验用户身份并在服务端执行权限。租户表一律走 `app_user`、事务内 `app.current_workspace_id` 和 FORCE RLS；租户个人数据绝不跨租户去重或复用，全局禁联只用带密钥盲索引阻止联系。
- **数据库迁移安全**：新增迁移只写前向 SQL，不改已应用的历史迁移，注意锁超时与约束安全。删表、删列、删角色属于高风险改动，按高风险 PR 流程处理。
- **合同兼容顺序**：删除或破坏性修改 SaaS 在用的接口时，必须先让 `gain-saas` 停止调用并上线，再在引擎 PR 中删改接口并加 `breaking-api` 标签。事件演进见 [事件合同](packages/contracts/events/)。
- **Temporal 工作流确定性**：Workflow 代码必须可确定性重放，所有网络、数据库等 I/O 留在 Activity 中；影响历史重放的改动要先用 `patched()` 做版本演进或等在途工作流排空。
- **模型任务登记**：改动提示词、模型、推理档位或主备路由时，同步更新[模型台账](docs/governance/model-task-registry.json)与变更记录，按[模型治理规矩](docs/backend/model-governance.md)完成固定样本对比。
- **出网与技术限额**：外部抓取与调用遵守 ToolBroker、来源政策和 SSRF 防护，执行次数、并发与超时限额由 [execution-limits](apps/api/src/execution-limits/) 统一控制。
- **公开仓库与密钥边界**：本仓公开，密钥只从受控环境或密钥存储注入，不读取、不打印、不提交密钥，保留提交与推送时的密钥扫描 hook。

## 合并与 PR

PR 标题格式、三节中文正文、审查级别、squash 合并与自动合并规则以 `/global/AGENTS.md` §1 为准，正文使用 [PR 模板](.github/pull_request_template.md)，不在此重复抄写。

## 文档入口

仓内全部文档的分类索引见 [docs/README.md](docs/README.md)。
