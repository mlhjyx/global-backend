# GainOS 获客引擎（Backend）

本仓是 GainOS 的买家情报与机会资格引擎，负责把卖方资料转化为可跟进的合格买家线索：建档理解 → 客户画像（ICP）→ 查询计划 → 多源寻源与证据留存 → 资格判断与评分 → 联系人补强与核验 → 人工采纳并交付不可变的 `LeadQualifiedPackage`。

用户登录、管理界面、邮件触达和商机推进由 [GainOS SaaS](https://github.com/mlhjyx/gain-saas) 负责。

## 技术栈与主要目录

引擎基于 NestJS + Prisma + PostgreSQL（pgvector + 多租户 RLS）+ Redis + MinIO + Temporal，模型调用统一走本地 `new-api` 网关，REST 接口以代码导出的 OpenAPI 为唯一真值。

- `apps/api/`：NestJS API、客户 Temporal Worker、业务模块、数据源适配器与维护脚本
- `packages/db/`：Prisma schema、前向 SQL 迁移与数据库门禁脚本
- `packages/contracts/`：代码导出的 OpenAPI、SaaS 消费固定清单与事件 JSON Schema
- `infra/`：运行时镜像 Compose、MinIO 初始化、SearXNG、Langfuse 观测与原生 Temporal 配置
- `scripts/`：接口兼容检查、Raw SQL 扫描、镜像验证、供应链审计、Frame 与度量脚本
- `docs/`：产品范围、系统架构、运维手册与指标字典

## 本地起步

环境要求：Node.js 22（满足 [package.json](package.json) 的版本下限）、pnpm 9.15.9、Docker（本机运维固定 `DOCKER_CONTEXT=default`）。

开发时不要直接编辑 `/global/backend`，在 `/global/.agy-worktrees/backend/<任务>` 下建独立工作树，然后在工作树根目录安装并构建：

```bash
pnpm install --frozen-lockfile
pnpm --filter @global/contracts build
pnpm --filter @global/db generate
pnpm --filter @global/api build
```

### 本地调试与托管运行

宿主机（xin）上的容器由工作区工具 `gctl`（`/global/local-config/bin/gctl`）统一注入本地环境变量，直接裸跑 `docker compose -p global up -d` 会因缺少环境变量失败。宿主操作前先看 `/global/local-config/RUNBOOK.md`。

- **源码调试 API**：确认已取得本机配置与服务授权后，执行 `gctl link-env "$PWD"`（新环境可对照 `apps/api/.env.example` 配置）并确认 `gctl up core` 已起好基础服务，再运行 `pnpm api:dev`。打开 `http://127.0.0.1:3010/api/portal` 可浏览和调试接口（Swagger UI 在 `/api/docs`）。源码热重载不持有运行租约，`/api/v1/health/ready` 返回 503、outbox relay 暂停投递属于正常行为。
- **完整获客链路（API + Worker）**：托管态 API 和客户 Temporal Worker 必须运行同一份带构建证明的 OCI 镜像（见 [infra/backend-runtime.compose.yml](infra/backend-runtime.compose.yml)），直接从源码跑 `pnpm --filter @global/api worker` 会在构建证明检查处停住。如果需要在开发机单独调试某一个测试工作空间的 Worker 代码，见 [开发快速通道](docs/backend/dev-fast-lane.md)。
- **首次建库初始化**：按工作区 RUNBOOK 跑前向迁移 `pnpm --filter @global/db exec prisma migrate deploy`，词表与平台目录初始化见 `apps/api/scripts/seed-taxonomy.mjs` 与 `pnpm --filter @global/api seed:platform-catalogs`。

## 镜像发布与文档

- 每次合入 `main` 后，GitHub Actions 会自动构建并冒烟验证引擎镜像，推送到 `ghcr.io/mlhjyx/global-backend:<完整SHA>`；本机换版本由运维执行 `gctl switch-backend`，详见 [CI 与镜像发布](docs/backend/ci-merge-automation.md#镜像发布)。
- 全部文档按用途整理在 [docs/README.md](docs/README.md)；产品边界看 [docs/product-scope.md](docs/product-scope.md)，系统架构看 [docs/architecture/current.md](docs/architecture/current.md)，SaaS 接入看 [packages/contracts/INTEGRATION.md](packages/contracts/INTEGRATION.md)。
- 协作与提交规范见 [AGENTS.md](AGENTS.md) 与 [CONTRIBUTING.md](CONTRIBUTING.md)。
