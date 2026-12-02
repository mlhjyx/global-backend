# Backend 开发规则

本仓是 GainOS 的获客引擎。SaaS 管客户身份、页面、触达和商机，通过 OpenAPI 调用引擎，并消费引擎的集成事件。

## 目录

- [apps/api](apps/api/) 放 NestJS API、客户 Temporal Worker、获客业务和供应商适配。
- [packages/db](packages/db/) 放 Prisma schema、前向 SQL 迁移和数据库检查。
- [packages/contracts](packages/contracts/) 放 OpenAPI 导出、SaaS 消费固定和事件 schema。
- [infra](infra/) 与 [scripts](scripts/) 放运行配置和维护工具。
- [docs](docs/) 放架构、操作手册和度量定义。

## 开发与检查

先读 `/global/AGENTS.md`，核对目标提交，在 `/global/.agy-worktrees/backend/<任务>` 下工作。准备本地开发配置和启动方法见 [README](README.md#本地起步)。

在工作树根目录运行：

```bash
pnpm install --frozen-lockfile
pnpm --filter @global/contracts build
pnpm --filter @global/db generate
pnpm --filter @global/api build
pnpm --filter @global/api lint
node scripts/governance-unsafe-raw-sql.mjs verify
```

API 构建包含 TypeScript 检查。按 [接口合同](packages/contracts/README.md#变更检查) 重导出并比对 OpenAPI。数据库改动按 [数据库检查手册](docs/backend/ci-gates.md) 在带 pgvector 的一次性库中检查 Prisma 漂移、迁移完整性和 RLS。

[CI](docs/backend/ci-merge-automation.md) 做构建、类型、lint、接口一致和密钥扫描，并按改动路径跑数据库、镜像或 Temporal 编译检查。仓库不放测试代码。

## 改动约束

- 保住获客主链：建档 → 画像 → 计划 → 寻源 → 资格判断 → 联系人补强 → 人工采纳 → 合格线索。采纳后以不可变的 `LeadQualifiedPackage` 通过事件交付 SaaS。触达继续检查禁联、退订和退信。
- 以 SaaS JWKS 验证身份并在服务端校验权限。租户数据使用 `app_user`、事务内的 `app.current_workspace_id` 和 FORCE RLS。个人数据只在所属租户处理；禁联的全局比对只用于阻止联系。
- 数据库迁移只前向追加，已应用的迁移保持原样。删表、删列和删角色按高风险改动处理。
- SaaS 的 `packages/engine-client/used-operations.json` 由本仓 [消费固定文件](packages/contracts/consumers/gain-saas.json) 锁定提交及摘要。先让 SaaS 停止调用并上线，再更新消费固定，最后从引擎移除接口。事件按 [事件 schema](packages/contracts/events/) 演进。
- Temporal 工作流须能确定性重放。影响重放的变更先定好版本演进或排空方案，把 I/O 留在活动内。
- 保持出网校验和来源权限。执行技术限额由 [execution-limits](apps/api/src/execution-limits/) 提供。
- 本仓公开。密钥从受控环境或密钥存储注入，避免读取、打印或提交密钥，提交和推送保留密钥扫描 hook。

## 交付与文档

PR 与合并按 `/global/AGENTS.md` §1，使用 [本仓 PR 模板](.github/pull_request_template.md)。运行和接入资料从 [文档索引](docs/README.md) 查找。
