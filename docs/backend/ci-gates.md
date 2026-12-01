# 数据库 CI 检查

> 生命周期：`GUIDE`
> 生命周期依据：ch08 §3.4（《GainOS 深化计划 v3.0》第 8 章「CI 门 G1–G14」）；G17 由 2026-11-12 审计补入。

原则：每道门先基线化（`docs/governance/ci-baselines/<gate>.json`），门只对**新增**问题失败；基线只许缩小（条目不再适用即红，必须先删）。门的失败信息带修复指引；例外必须写 owner 与到期日。

| 门 | 位置 | 阻断条件 | 基线 | owner |
|---|---|---|---|---|
| G1 Prisma schema⇄migrations 漂移 | `Database checks` · `Prisma drift gate` | datamodel 与迁移链有任何未登记差异 | `packages/db/prisma/drift-baseline.json`（见 [prisma-schema-drift.md](prisma-schema-drift.md)） | P5c-BE-30/31 |
| G2 迁移命名与 checksum | `Database checks` · `Migration integrity gate` | 目录名不合规 / 新增时间戳撞车 / `_prisma_migrations.checksum` ≠ 文件 sha256 / 存在失败或回滚行 | `docs/governance/ci-baselines/g2-migration-integrity.json`（历史撞车组） | P6-CI-01 |
| G5 RLS/租户目录 | `Database checks` · `RLS catalog gate` | 带 `workspace_id` 的表缺 ENABLE+FORCE RLS 或策略；无 `workspace_id` 的表未在目录登记；`app_user` 默认表权限不是只读 | `docs/governance/ci-baselines/g5-rls-catalog.json`（platform_table / owner_only / rls_enforced 三类目录） | P6-CI-07 |
| G17 Raw SQL 安全约束 | `API build and contracts` · `Unsafe raw SQL gate（G17）` | 生产代码 `$queryRawUnsafe`/`$executeRawUnsafe` 超过每文件基线且无 `unsafe-reason:` 注释；基线文件消失未清条目 | `docs/governance/ci-baselines/g17-unsafe-raw-sql.json` | P6-CI-01 |

## 本地复现

```bash
# G1（一次性库；见 prisma-schema-drift.md）
node packages/db/scripts/prisma-drift-gate.mjs

# G2 / G5：同一口径——先建一次性库，再指 PRISMA_CIGATE_FROM_URL
docker exec global-postgres psql -U global -d postgres -c 'CREATE DATABASE prisma_drift_scratch;'
PRISMA_CIGATE_FROM_URL='postgresql://global:<pw>@localhost:5432/prisma_drift_scratch' \
  node packages/db/scripts/migration-integrity-gate.mjs
PRISMA_CIGATE_FROM_URL='postgresql://global:<pw>@localhost:5432/prisma_drift_scratch' \
  node packages/db/scripts/rls-catalog-gate.mjs

# G17（静态扫描）
node scripts/governance-unsafe-raw-sql.mjs verify
```

G2/G5 都会向目标库 `migrate deploy`，脚本只接受一次性库名（`*_test` / `*_scratch` / `prisma_drift_*`），拒绝落到共享 `global_dev`。

## 基线怎么改

- **新增例外**：先评估能否直接修（拆分文件、补 RLS、换迁移时间戳）。确实不能，才在 PR 里向对应基线 JSON 加条目，写明 `owner` 与 `expiresAt`，并在 PR 描述说明原因。
- **条目不再适用**（文件已拆分/表已删/撞车已修/函数已降复杂度）：必须删除条目，否则门红（ratchet）。
- **到期**：`expiresAt` 早于当天即红；续期要在 PR 里说明为什么还不能修。
- 基线重生成：G2/G5 `--write-baseline`（只用于首次落地或批量变更，评审后提交）。
