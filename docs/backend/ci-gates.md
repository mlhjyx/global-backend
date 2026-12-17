# 数据库与安全静态检查

[CI 工作流](../../.github/workflows/ci.yml) 用四道基线检查守住数据库结构、租户隔离和原始 SQL 安全。PR 改动 `packages/db/`、`infra/postgres/`、`apps/api/src/prisma/`、`schema.prisma` 或迁移目录时，数据库三道检查会在临时 pgvector 实例上重放全部前向迁移。Raw SQL 静态检查在每次 CI 的 `API build and contracts` 任务中都会运行。

| 检查 | 所在 CI 任务 | 失败条件 | 基线文件 |
| --- | --- | --- | --- |
| Prisma 漂移检查 | `Database checks` | 迁移重放后的表结构与 [schema.prisma](../../packages/db/prisma/schema.prisma) 存在未登记、已消失或过期的差异 | [drift-baseline.json](../../packages/db/prisma/drift-baseline.json) |
| 迁移完整性检查（G2） | `Database checks` | 迁移目录命名或顺序不合规、已应用历史迁移被修改、`_prisma_migrations` checksum 不一致，或存在失败/回滚行 | [g2-migration-integrity.json](../governance/ci-baselines/g2-migration-integrity.json) |
| RLS 目录与权限检查（G5） | `Database checks` | 带 `workspace_id` 的表缺 `ENABLE + FORCE RLS` 或策略、无 `workspace_id` 的表未在目录登记，或 `app_user` 权限超出清单 | [g5-rls-catalog.json](../governance/ci-baselines/g5-rls-catalog.json)、[app-user-table-privileges.json](../governance/app-user-table-privileges.json) |
| Raw SQL 安全检查（G17） | `API build and contracts` | 生产代码新增 `$queryRawUnsafe` / `$executeRawUnsafe` 超出文件基线且缺 `unsafe-reason:` 说明，或基线条目已失效未删 | [g17-unsafe-raw-sql.json](../governance/ci-baselines/g17-unsafe-raw-sql.json) |

## 本地复现

### 静态检查（无需数据库）

```bash
node scripts/governance-unsafe-raw-sql.mjs verify
```

### 数据库三道检查（使用一次性 pgvector 库）

三个数据库脚本都会对目标库执行 `prisma migrate deploy`，因此脚本强制要求库名以 `_test` 或 `_scratch` 结尾，或以 `prisma_drift_` 开头，绝不触碰 `global_dev` 等业务库。

准备好带 pgvector 扩展的一次性数据库后，把属主连接串设为 `DATABASE_URL`（如需单独指定连接，Prisma 漂移脚本优先读 `PRISMA_DRIFT_FROM_URL`，G2/G5 优先读 `PRISMA_CIGATE_FROM_URL`），再从工作树根目录运行：

```bash
pnpm --filter @global/db generate
node packages/db/scripts/prisma-drift-gate.mjs
node packages/db/scripts/migration-integrity-gate.mjs
node packages/db/scripts/rls-catalog-gate.mjs
```

说明：Prisma 漂移脚本故意先 `migrate deploy` 再与 `schema.prisma` 做 `migrate diff`，而不用 `--from-migrations` 影子重放，因为历史权限迁移依赖 `_prisma_migrations` 表本身以及真实部署时的扩展和角色环境。

## 基线维护原则（只许收紧）

漂移、G2、G5 的例外按条目登记。G17 v1 只记录来源提交和每文件额度，包含类型引用，没有逐条责任人和到期日。对照基准提交时不允许增加文件或额度，也不允许改写来源提交。新增引用在当行或前三行写非空的 `// unsafe-reason: 理由`，不扩充基线。

- **改动表结构时同步更新 `schema.prisma`**：新增或修改业务表、列、索引时，在同一 PR 同时改迁移 SQL 与 `schema.prisma`（仅由 Raw SQL 访问的表可用 `@@ignore` 标注）。已合入的历史迁移保持原样，修复一律通过新增前向迁移完成。
- **数据库例外**：漂移只登记 Prisma 无法表达的 SQL-only 结构。G2 登记历史时间戳冲突和冻结的迁移，G5 登记无工作空间列的表分类，每条必须写明 `owner`、`expiresAt` 与 `reason`，并在 PR 说明原因。
- **已解决的条目必须删掉**：表已删、结构已补进 `schema.prisma` 或 unsafe Raw SQL 已清除后，对应基线条目若不删除，检查会直接报错。
- **带期限的数据库例外**：`expiresAt` 早于当天即失败，需要修复或在 PR 中说明续期理由。
- **批量重生成基线**：G1 / G2 / G5 脚本支持 `--write-baseline`，仅在批量调整并经人工评审时使用。
