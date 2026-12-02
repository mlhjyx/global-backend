# 数据库检查

[CI 配置](../../.github/workflows/ci.yml)按改动路径启用 `Database checks`。它在带 pgvector 的临时 PostgreSQL 中重放前向迁移，再校验数据库结构和权限。

| 检查 | 失败条件 | 清单 |
|---|---|---|
| Prisma drift gate | 迁移后的库结构与 Prisma datamodel 有未登记、已消失或到期的差异 | [Prisma 漂移基线](../../packages/db/prisma/drift-baseline.json) |
| Migration integrity gate（G2） | 迁移命名或顺序不合法、历史文件被改写、迁移记录 checksum 不匹配、有失败或回滚记录 | [迁移基线](../governance/ci-baselines/g2-migration-integrity.json) |
| RLS catalog gate（G5） | 租户表缺 ENABLE + FORCE RLS 或策略，平台表未登记，或 `app_user` 权限超出清单 | [RLS 基线](../governance/ci-baselines/g5-rls-catalog.json)与[表权限清单](../governance/app-user-table-privileges.json) |

## 本地复现

准备独立的 pgvector 实例和一次性属主数据库，库名以 `_test` 或 `_scratch` 结尾，或以 `prisma_drift_` 开头。先在环境中设置指向该库的 `DATABASE_URL`，再从工作树根目录运行：

```bash
pnpm --filter @global/db generate
node packages/db/scripts/prisma-drift-gate.mjs
node packages/db/scripts/migration-integrity-gate.mjs
node packages/db/scripts/rls-catalog-gate.mjs
```

三个脚本会执行 `migrate deploy`。有意覆盖目标时，Prisma 漂移使用 `PRISMA_DRIFT_FROM_URL`，G2/G5 使用 `PRISMA_CIGATE_FROM_URL`。避免继承指向其他环境的覆盖变量。数据库迁移和应用验证完成后按各自授权进行。

API 构建任务还会运行 `node scripts/governance-unsafe-raw-sql.mjs verify`。这是静态检查，扫描新增的非参数化 SQL 用法并校验 [G17 基线](../governance/ci-baselines/g17-unsafe-raw-sql.json)。

## 处理差异

已应用的迁移保持原样，修复通过新增前向迁移。逐条核对权限例外和 SQL-only 结构。Prisma datamodel 同步和基线维护见 [Prisma 漂移](prisma-schema-drift.md)。
