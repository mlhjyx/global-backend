# GainOS 获客引擎（Backend）

引擎从卖家资料提取产品事实，建立客户画像，规划并执行多源调查。它保留企业及联系人证据，判断业务匹配程度，供业务员核实和采纳。采纳后通过事件交付不可变的 `LeadQualifiedPackage`。

[GainOS SaaS](https://github.com/mlhjyx/gain-saas) 管理登录、工作空间、页面、客户沟通和采购项目。两仓通过 REST 和出箱事件协作。

| 想完成的工作 | 从这里开始 |
|---|---|
| 了解产品、架构和数据边界 | [产品范围](docs/product-scope.md) · [当前架构](docs/architecture/current.md) |
| 接入 API 或消费事件 | [机器合同](packages/contracts/README.md) · [SaaS 调用顺序](packages/contracts/INTEGRATION.md) |
| 查客户为什么没找到或没交付 | [来源目录](docs/backend/provider-registry.md) · [运行及回执核对](docs/backend/recovery-checks.md) |
| 修改代码或准备 PR | [工作指南](AGENTS.md) · [Claude 入口](CLAUDE.md) · [贡献指南](CONTRIBUTING.md) |
| 查模型、指标、数据或运维 | [完整文档索引](docs/README.md) |

## 技术栈与主要目录

[NestJS API 与 Temporal Worker](apps/api/) 使用 [Prisma 和 PostgreSQL](packages/db/)（pgvector、租户 RLS）、Redis 和 MinIO。模型调用通过本地网关。REST 字段以代码导出的 [OpenAPI](packages/contracts/openapi/openapi.json) 为准，事件看 [JSON Schema](packages/contracts/events/)。

[infra](infra/) 保存容器与平台配置，[scripts](scripts/) 存放检查、度量和数据工具。执行脚本前先看对应说明和目标环境。

## 本地起步

在任务工作树根目录操作。Global 宿主使用 `/global/.agy-worktrees/backend/<任务>`，禁止在共享根目录构建。按 [package.json](package.json) 的 `engines` 和 `packageManager` 选择 Node 与 pnpm，不沿用 SaaS 的版本。

```bash
pnpm install --frozen-lockfile
pnpm --filter @global/contracts build
pnpm --filter @global/db generate
pnpm --filter @global/api build
```

以上步骤安装依赖、生成客户端并构建 API。完整获客还依赖数据库、工作流、模型和事件投递。

### 本地调试与托管运行

- **只调试 API**　在已获准的环境中按 `/global/local-config/RUNBOOK.md` 核对配置和基础服务。Global 使用 `gctl link-env "$PWD"` 与 `gctl up core` 管理相应准备工作，容器固定 `DOCKER_CONTEXT=default`，不裸跑 Compose。新环境的变量名见 `apps/api/.env.example`。配置就绪后用 `pnpm api:dev`，打开[接口门户](http://127.0.0.1:3010/api/portal)或 [Swagger UI](http://127.0.0.1:3010/api/docs)。热重载不持运行租约，readiness 可返回 503，出箱转发暂停。
- **验证完整任务**　托管 API 与客户 Worker 使用同一份带构建证明的 [OCI 镜像](infra/backend-runtime.compose.yml)。直接运行源码 Worker 会受构建证明检查限制。隔离调试一个测试空间见[开发快速通道](docs/backend/dev-fast-lane.md)。
- **首次建库**　仅在确认目标库和迁移授权后按运维手册执行 `pnpm --filter @global/db exec prisma migrate deploy`。词表与目录初始化分别查 `apps/api/scripts/seed-taxonomy.mjs`、`pnpm --filter @global/api seed:platform-catalogs`。正常构建不需要重建业务数据。

## 镜像发布与文档

合入主线后，运行镜像由主控在获准窗口按完整提交号构建、冒烟和切换。步骤见工作区 RUNBOOK §2，回读 API、Worker 版本与回退要求见 [CI 与镜像发布](docs/backend/ci-merge-automation.md#镜像发布)。修改行为时同步对应专题和[索引](docs/README.md)。
