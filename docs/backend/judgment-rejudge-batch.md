# 资格判定开关与存量重判

本页说明资格判定 v2 的运行开关、本地演练与回滚步骤，以及存量公司重判的只读规划和线上入口。相关实现位于 [fit-judge-v2.ts](../../apps/api/src/discovery/fit-judge-v2.ts)、[grayscale.ts](../../apps/api/src/discovery/judgment/grayscale.ts)、[icp-rejudge.service.ts](../../apps/api/src/icp/icp-rejudge.service.ts) 与 `rejudgeWorkflow`。

## 1. 判定运行开关

| 环境变量 | 可选值与默认 | 作用 |
| --- | --- | --- |
| `JUDGE_CONTRACT_MODE` | `off`（默认）/ `shadow` / `enforce` | `off` 走旧 v1 四门判定；`shadow` 双跑（Lead 仍由 v1 决定，v2 容错写 `judgment_record`）；`enforce` 改用 v2 聚合结果驱动 Lead |
| `JUDGE_PANEL_MODE` | `off`（默认）/ `shadow` / `enforce` | 仅在 v2 路径且结果为 borderline `UNKNOWN`（非证据门/注入/拒答）时触发三模型面板；`shadow` 只记录观察，`enforce` 用多数票定结论 |
| `JUDGE_CORROBORATION_MODE` | `enforce`（默认）/ `shadow` / `off` | v1、v2 跨源佐证门：结论类判定需至少两层独立证据支撑，不足时在 `enforce` 下自动降级为 `weak` / `UNKNOWN` |

`JUDGE_CONTRACT_MODE` 与 `JUDGE_PANEL_MODE` 填了非法值时，运行时会安全回落到 `off`，避免拼写错误改变线上判定。

### 只读演练（检查当前开关与组合效果）

```bash
pnpm --filter @global/api exec tsx scripts/judgment/mode-drill.mts
JUDGE_CONTRACT_MODE=enforce JUDGE_PANEL_MODE=shadow pnpm --filter @global/api exec tsx scripts/judgment/mode-drill.mts
```

该命令只读环境变量、不调模型、不写库，输出当前生效路径与回滚步骤；若存在非法值或 `contract=off` 却开了 `panel`，退出码为 `1`。

值班排障重点关注 `judgment_record` 写入速率与 `failure_code` 分布、`hard_gate_result` 拦截分布，以及 `/api/v1/judgments/stats` 的人工推翻率。注意 `shadow` 模式下 `judgment_record` 与 v1 Lead 结果出现分歧属于正常观察信号。

## 2. 存量重判入口

### 只读离线规划 CLI

规划脚本 [rejudge-batch.mts](../../apps/api/scripts/judgment/rejudge-batch.mts) 只做查询和分批估算，不调模型、不写库，传入 `--execute` 会显式拒绝（退出码 `3`）：

```bash
pnpm --filter @global/api exec tsx scripts/judgment/rejudge-batch.mts \
  --workspace <uuid> --max-companies 100 --batch-size 25 [--json plan.json]
```

`--max-companies` 限定本次选入的公司数，超出部分计入 `skipped`。报告中的金额来自分批估算。

### 线上执行入口（`POST /api/v1/icps/:icpId/rejudge`）

需要 `acquisition:write` 权限，返回 `202 Accepted`：

- **前置条件**：必须处于 `JUDGE_CONTRACT_MODE=enforce` 且目标 ICP 为 `ACTIVE`，否则返回 `409 INVALID_STATE`。
- **请求限制**：单次 `maxCompanies` 上限 100、`batchSize` 范围 1–25（默认 25），超出直接 `400` 不静默夹取；必填幂等键 `attemptId`。同空间、同 ICP 的同键重试会校验规范化请求。参数一致时返回首次受理回执，参数变化时返回 `409 IDEMPOTENCY_CONFLICT`。回执与入队事件在同一事务内写入。支持通过 `companyIds` 做定向小批验证，`includeFresh: true` 仅允许与 `companyIds` 联用。
- **三条件收敛**：默认 `includeFresh=false` 时，只纳入非 `SUPPRESSED` 且满足以下任一条件的公司：
  1. 开启 `refreshWebsiteProfile`、有域名、尚未写入最新解析版本且缺 `vat_id`；
  2. 开启 `refreshCorroboration`、有非匿名国别的有效欧盟 `vat_id`、尚无 VIES 核验且未命中当前税号尝试标记；
  3. 按当前 ICP 与公司快照算出的 `(inputDigest, promptHash, rubricVersion, judgeLevel=2)` 在 `judgment_record` 中尚不存在。

  候选全部收敛后，使用新 `attemptId` 发起同样范围的请求会得到 `409 NO_REJUDGE_CANDIDATES`。已受理请求的重试仍需通过模式、权限和画像状态检查。
- **人工决策保护**：请求写入 Outbox `LeadRejudgeRequested` 并由 `rejudgeWorkflow` 分批执行，末段发 `QualifyRequested` 重算评分。重判只追加 `judgment_record` 并刷新 `fitVerdict` 投影，L0 门和末段评分均保护人工已决定的 `QUALIFIED` / `CONTACTED` / `CONVERTED` 状态。

建议先传 5 家左右的 `companyIds` 小批核对结果（确认 `judgment_record.run_id` 为空、VIES 核验无街道地址泄露、人工既有线索状态未改动），再放量执行。

## 3. 回滚

1. 在运行环境中将 `JUDGE_CONTRACT_MODE` 和 `JUDGE_PANEL_MODE` 置为 `off`（或删除对应键）。
2. 按 `/global/local-config/RUNBOOK.md` 重建托管 API 与客户 Worker 容器（env 文件只在容器创建时生效，必须重建两者而不能只重启 API）。
3. 核对 `gctl health` 就绪、`/api/v1/health/build` 与 `mode-drill` 输出，确认 `POST /api/v1/icps/:icpId/rejudge` 立即返回 `409 INVALID_STATE` 且新寻源不再写入 `judgment_record`。

`judgment_record` 和 `hard_gate_result` 都是只追加表，回滚不破坏历史记录，Lead 投影会在后续判定中自然按 v1 刷新。
