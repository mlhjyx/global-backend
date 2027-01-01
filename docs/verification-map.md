# Backend 模块验证地图

按改动范围直接查对应入口、确定性检查、隔离验收与常见误判点，无需每次通读整套手册。

| 改动范围 | 仓库确定性检查 | 隔离业务验收入口 | 常见误判 / 必测反例 |
|---|---|---|---|
| 纯文档 / 非治理说明 | `node scripts/check-repository.mjs <BASE_SHA>` | 核对相对链接与内容准确 | 改动 `AGENTS.md` / `docs/governance/**` / `hooks.json` 在 CI 中均按 `runtime` 处理 |
| 脚本 / Hook / CI 配置 | `node scripts/agent-check.mjs --mode fast --json` + `node --test scripts/regression/candidate-check.test.mjs` | 实测干净工作树（零回执写入）与语法错误反例 | Stop `fast` 仅查 `git diff --check` 与 `.js/.mjs/.cjs` 语法，**不查 TypeScript/Prisma** |
| 模型任务 / Prompt / 路由 | `node scripts/check-model-task-registry.mjs` | 固定样本核对真实作答、回退与台账一致 | 禁止用开发模型替代 `global-new-api` 产品链路 |
| 引擎 API / 合同（`packages/contracts`） | `node scripts/check-engine-contracts.mjs` + `node scripts/agent-check.mjs --mode candidate --base <BASE_SHA>` | `node scripts/regression/candidate-api-e2e.test.mjs` 或跨仓 `candidate-pair.mjs` | 下线接口须先确认 SaaS 消费方已移除并上线 |
| 获客 / 联系人头像 / 停权保护 | `node scripts/agent-check.mjs --mode full --json --base <BASE_SHA>`（含 `discovery-stop`、`contact-avatar`、`employee-discovery-protection`、`employee-confirmation-evidence`） | 隔离数据库 + Temporal + 可计数替身验证停止/在途入账/跨空间拒读 | 禁止在多来源查询中以单一来源失败抹掉其他来源证据；修改共享热点 `apps/api/src/temporal/discovery.streaming.activities.ts` 须唯一写入人 |
| 数据库迁移 / Prisma Schema | `pnpm --filter @global/db generate` + 临时 PostgreSQL 真迁移 | 新旧双版本兼容与行级隔离（RLS）复核 | 严禁对真实库无授权迁移 |
| 依赖新增 / 数据表替换 | `node scripts/check-repository.mjs <BASE_SHA>` + 核查 `node_modules/<pkg>/package.json` 许可证字段 | 实测替换前后边界输入（如 `.com.my`、多字节 UTF-8、分机号、非英文回信） | 警惕 `ODbL`/`GPL`/`LGPL`/`CC BY-SA`/`CC BY-NC` 传染，禁止手搓复写已装库（`tldts`/`libphonenumber-js`/`csv-parse`/`LinkeDOM`） |

## Step 2 · Part 1

在根目录运行 `node --import tsx --test apps/api/src/skills/packs/vertical/vertical-pack.registry.test.ts` 验证新旧 Pack 的结构、继承和停用。构建 API 后运行 `node --test --test-concurrency=1 scripts/regression/{offering-v2,step2-data-model-pg,vertical-plan-pg,employee-confirmation-evidence}.test.mjs`。前三组在隔离 PostgreSQL 中验证四处写入、同名孤品、版本、跨空间权限、并发预留、清理、计划确认与运行回读，最后一组核对受管确认摘要与重放。模型输出和来源库存使用替身。前向迁移的增量清理计数只统计新租户表，全库审计仍单列主干已有的清理回执。

## Step 2 · Part 2

构建 API 后执行 `node scripts/check-engine-contracts.mjs` 与 `node --test scripts/regression/employee-confirmation-evidence.test.mjs`。前者核对 [v1/v2 固定摘要向量](../packages/contracts/discovery-execution-request-v4-vectors.json)，后者覆盖真实 DTO、受管任务摘要及权限、运行与出箱参数、历史 1000 回放和拒绝新 1000。回归使用合成事务，端到端验收另走隔离 SaaS 与引擎候选。两项均由现有仓库门禁执行。
