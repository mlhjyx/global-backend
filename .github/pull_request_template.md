<!-- 标题用 Conventional Commits：feat(scope): 中文业务摘要 / fix / docs / refactor / test / chore -->

## 给产品负责人的说明

<!-- 用业务语言写，不写实现细节；每项一两句。这是作者自述，不是机器检查，也不构成合并授权 -->

- 你会得到什么：
- 明确没有改变什么：
- 风险与回退：
- 建议：合并 / 暂缓 / 需要你决定 —— 理由：

## 概述

<!-- 一句话：这个 PR 做了什么、把哪条能力线推进到哪 -->

## 改动分组

<!-- 按主题分组，每组一句话说清「做了什么 + 为什么」 -->

-

## 文档与阶段回写

- 本次事实基线：`origin/main@<sha>`
- 是否触发阶段回写：否（原因：…） / 是（已更新：…）

## 测试 / 验证

<!-- 按本次变更类型保留适用项，删去无关分组，如实附命令与结果并注明未验证项 -->

- 通用：
  - [ ] `gitleaks` 无告警，当前 head 的 CI 必需检查全绿
- 纯文档 / 规则（`docs/`、根 Markdown）：
  - [ ] `pnpm docs:verify` 与 `node --test scripts/governance-document-drift.spec.mjs`
- 常规代码（`apps/`、`packages/`、`scripts/`、`infra/` 或根构建/运行时文件）：
  - [ ] 推送前文档与治理快门（按 `/global/AGENTS.md` §2）：`pnpm docs:verify`、`node --test scripts/governance-document-drift.spec.mjs`、`docs/roadmap/changelog.d/<YYYY-MM-DD>-<slug>.md`（`node scripts/governance-changelog-fragments.mjs require --base origin/main --head HEAD` 通过）；涉及治理、workflow 或政策时另跑 `pnpm governance:verify`
  - [ ] 本地构建与单测：`pnpm --filter @global/api build`、`pnpm --filter @global/api test`，以及按 `/global/AGENTS.md` §2 与 `docs/shared/development-process.md` §2B-2 执行的 `gctl check`
  - [ ] 涉及 provider / 采集 / 富集且获授权时：附真源 `verify-*.mts` 命令与结果（否则写明未运行原因）
- 数据库 / 迁移（`packages/db/`）：
  - [ ] `pnpm --filter @global/db exec prisma validate` 与 `pnpm --filter @global/db generate`
  - [ ] `node scripts/run-db-tests.mjs --group service`（及受影响的 RLS 用例；仅对获批的一次性 PostgreSQL 运行，命令会按 `DATABASE_URL` 连管理员端建库并应用迁移，不得连共享库）
- 合同变更（`packages/contracts/`）：
  - [ ] `pnpm --filter @global/contracts build` 与 `pnpm contracts:lint`（OpenAPI 变更同步说明下游影响）

## 指标影响（改动度量口径或数据链路时必填）

<!-- 不涉及时只写一行「不涉及：<一句原因>」，无需逐项填「无」；涉及时按 docs/metrics/metric-dictionary.md 填写指标 ID、口径是否升版本、是否重跑金标 -->

- 不涉及：

## 合规（涉数据源 / 联系人 / 抓取时必填）

<!-- 不涉及时只写一行「不涉及：<一句原因>」；涉及时说明数据分级（公司事实 / 职能邮箱 / 人名联系人）、访问路径、robots/ToS 与再分发限制 -->

- 不涉及：

## 待续 / 已知风险

-
