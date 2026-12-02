# 存量重判批次（J21）操作手册

> 生命周期：`DRAFT`
> 生命周期依据：规划器（`rejudge-plan.ts`）、审计合规 HTTP 入口（`POST /api/v1/icps/:icpId/rejudge`）与 Temporal 编排（`rejudgeWorkflow`）已就绪；真实环境发车与灰度验收待部署后执行（2026-11-26）。

## 1. 两种入口与定位

1. **只读离线规划器** `apps/api/scripts/judgment/rejudge-batch.mts`：从 ACTIVE ICP 与 `canonical_company` 中按规划器规则切批估算成本；**严禁**开放 `--execute` 跳过执行授权直接调模型。
2. **审计合规线上入口** `POST /api/v1/icps/:icpId/rejudge`（scope `acquisition:write`，`202 Accepted`）：
   - 租户事务写入 Outbox `LeadRejudgeRequested`，由 Temporal `rejudgeWorkflow` 执行，末段发 `QualifyRequested`（不带 `runId`）重算评分。
   - **前置硬门**：要求 `JUDGE_CONTRACT_MODE=enforce` 且 ICP 状态为 `ACTIVE`（否则 `409 INVALID_STATE`）。
   - **三条件精准收敛**：默认 `includeFresh=false` 时，仅纳入满足以下任一条件的非 `SUPPRESSED` 公司：
     1. `needsWebsiteV2`：`refreshWebsiteProfile=true`、有域名、尚未写 `_parser_version: 'website-profile/v3'` 且 `vat_id == null`；
     2. `needsViesBackfill`：`refreshCorroboration=true`、拥有非德国等公开匿名国别的合法 EU `vat_id`、尚无 `attributes.vies` 且 `_vies_attempted` 未命中当前税号的分段哈希令牌；
     3. `needsDigestRejudge`：按当前 `loadIcpBrief` + 公司快照算出的 `(inputDigest, promptHash, rubricVersion, judgeLevel=2)` 在 `judgment_record` 中尚不存在。
     - 同一参数二次调用时若全部已收敛，直接返回 `409 NO_REJUDGE_CANDIDATES`。
   - **人工决策保护**：重判写入 `judgment_record`（`run_id = NULL`）后，`upsertLeadFit` 仅更新 `fitVerdict`、`fitReasons` 与 `version`，L0 门拦截与末段 `qualifyWorkflow` 均保护人工已决定的 `QUALIFIED` / `CONTACTED` / `CONVERTED` 状态与队列。

## 2. 只读 CLI 规划

```bash
pnpm --filter @global/api exec tsx scripts/judgment/rejudge-batch.mts --workspace <uuid> \
  --max-companies 100 --batch-size 25 --cost-cap-usd 5 [--json plan.json]
```

- **超帽拒绝规划**（`REJUDGE_COST_CAP_EXCEEDED`），不静默截断——截断会让「完成率」变成假指标。要少判就显式调低 `--max-companies`。
- `--execute` 保持**显式拒绝**（退出码 3），执行走审计合规的 HTTP 入口。

## 3. 发车后的线上灰度与全量步骤

1. 确认部署迁移（`20261126120000_icp_rejudge_purpose_enum` + `20261126120100_icp_rejudge_purpose_use`）已生效、`/health/ready` 与 Worker 就绪门通过，且 `JUDGE_CONTRACT_MODE=enforce`。
2. 先对 5 家定向公司做小批灰度：调用 `POST /api/v1/icps/:icpId/rejudge`，传入必填的 `attemptId` 与 `companyIds`，开启 `refreshWebsiteProfile: true` 与 `refreshCorroboration: true`。
3. 核查结果：确认 `judgment_record.run_id IS NULL`、VIES T1 证据无街道地址泄露、既有人工 `QUALIFIED` / `CONTACTED` 线索状态零误改。
4. 扩展至 `maxCompanies: 100`（每批 `batchSize: 25`）推进存量重判，对已收敛的批次用新 `attemptId`、相同条件复调，核对返回 `409 NO_REJUDGE_CANDIDATES`。

## 4. 回滚

重判只**追加** `judgment_record` 与刷新 Lead `fitVerdict` 投影；回滚 = 把 `JUDGE_CONTRACT_MODE` 置回 `off` 并重启 API/Worker（新重判入口立即返回 `409 INVALID_STATE`），历史记录完整保留可审计。
