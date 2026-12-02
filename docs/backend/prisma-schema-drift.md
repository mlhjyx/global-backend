# Prisma schema 漂移

迁移链是部署输入，[schema.prisma](../../packages/db/prisma/schema.prisma)是 Prisma Client 的模型输入。[Prisma 漂移检查](../../packages/db/scripts/prisma-drift-gate.mjs)先用 `prisma migrate deploy` 在一次性库应用迁移，再用 `prisma migrate diff` 比对 datamodel。它使用真实的部署重放路径，能包含扩展、角色和初始化 SQL。

## 本地检查

按 [数据库检查](ci-gates.md#本地复现)设置一次性 pgvector 数据库，再从工作树根目录运行：

```bash
node packages/db/scripts/prisma-drift-gate.mjs
```

脚本优先读取 `PRISMA_DRIFT_FROM_URL`，其次读 `DATABASE_URL`。确认目标值为本次临时库，库名应满足脚本的一次性库规则。

## 处理差异

- 新增或修改业务数据结构时，在同一 PR 同步迁移与 Prisma 模型。已应用的历史迁移保持原样。
- 必须保留的 SQL-only 差异按 [基线](../../packages/db/prisma/drift-baseline.json)的 `statement`、`owner`、`expiresAt`、`reason` 登记。解决后移除对应基线项。
- 未登记且仍存在的差异、已消失的基线项和过期条目均会使检查失败。检查输出列出需要处理的语句。
