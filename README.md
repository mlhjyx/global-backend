# GainOS 获客引擎

引擎根据卖方资料生成客户画像和寻源计划，查找买家，判断匹配度并补充联系人。人工采纳后，SaaS 收到带证据和联系人引用的合格线索快照。账号、客户页面、触达和商机由 [GainOS SaaS](https://github.com/mlhjyx/gain-saas) 管理。

引擎使用 NestJS、Prisma、PostgreSQL、Redis、MinIO 和 Temporal。接口和事件从 [接入说明](packages/contracts/INTEGRATION.md) 开始查，运行与维护资料见 [文档索引](docs/README.md)。

## 本地起步

需要 Node.js 22（满足 [package.json](package.json) 的版本下限）、pnpm 9.15.9 和 Docker。在 xin 上按 [工作树手册](docs/backend/worktree-management.md) 进入独立工作树。以下命令在工作树根目录执行，`gctl` 来自工作区的 `/global/local-config/bin/gctl`。

```bash
pnpm install --frozen-lockfile
pnpm --filter @global/contracts build
pnpm --filter @global/db generate
pnpm --filter @global/api build
```

要在 xin 上运行源码 API，先按工作区 RUNBOOK 取得开发配置和服务操作授权。执行 `gctl link-env "$PWD"` 前，核对其指向的数据库和服务。用 `gctl up core` 准备开发依赖，再运行 `pnpm api:dev`。新克隆可用 [.env.example](.env.example) 核对配置项。

打开 `http://127.0.0.1:3010/api/portal` 查看接口。带权限的接口使用 SaaS 签发的凭据。源码热重载用于调试 API，完整获客链路需要同一已发布镜像运行 API 和客户 Worker。

开发库首次初始化按工作区 RUNBOOK 执行前向迁移；词表和平台目录初始化入口在 [API 脚本](apps/api/package.json)。镜像发布和切换见 [CI 与镜像发布](docs/backend/ci-merge-automation.md#镜像发布)。提交改动前查阅 [AGENTS.md](AGENTS.md) 和 [贡献指南](CONTRIBUTING.md)。
