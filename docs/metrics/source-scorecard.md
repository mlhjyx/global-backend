# 源记分卡（离线只读）

> 文档 ID：`METRICS-SOURCE-SCORECARD-001`
> 版本：`v1.0`（2026-11-09）
> 生命周期：`GUIDE`
> 状态：`GUIDE`

`scripts/metrics/source-scorecard.mjs` 从引擎库只读计算每个 provider 的产出与质量问题，输出 `source-scorecard-daily/v1` 离线报告；历史基线读数见 [证据](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/evidence/2026-11-09-source-scorecard.md)。

## 1. 字段与口径

| 字段 | 口径 | 数据源 |
| --- | --- | --- |
| `rawRecords` | 窗口内 raw 记录数 | `raw_source_record.created_at` ≥ asOf − `--days` |
| `acceptedRecords / rejectedRecords / quarantinedRecords` | 按 `ingest_status` 拆 | 同上 |
| `acceptRate / rejectRate` | accepted（或 rejected）÷ raw | — |
| `rejectReasons` / `rejectReasonsShare` | 被拒+隔离记录按 `disposition_code` 拆分 | 必须命中 [reject-reasons.v1.json](schemas/reject-reasons.v1.json)；未登记码报 `UNKNOWN_DISPOSITION_CODE` 漂移信号 |
| `firstDiscoveryCompanies` / `companiesCreated` | 按首发现归因到该 provider 的独立公司数（两来源共同命中一家时主体按首发现只算一次，各源求和等于独立公司总数） | `identity_link` + `raw_source_record.created_at` |
| `uniqueContribution` | 仅该 provider 见过的公司数（单源独有） | 同上 |
| `corroboratedCompanies` | 与其他来源共同命中的公司数（多源互证，双方补证均可见） | 同上 |
| `companiesTouched` | 该 provider 涉及的公司总数（`uniqueContribution + corroboratedCompanies`） | 同上 |
| `domainResolved` | 归因公司中有域名的数 | `canonical_company.domain` |
| `costCents` | 窗口内 `cost_cents` 求和 | `raw_source_record` |
| `costPerValidContact` | 成本 ÷ VALID 联系人数 | 当前 VALID=0 → null（不伪造） |
| `freshnessDays` | asOf − 最近 `fetched_at` | — |
| `contentHash` | 行内容 SHA-256 | 供日任务幂等（主键 `(day, provider_key)`） |

## 2. 用法

```bash
node scripts/metrics/source-scorecard.mjs --days 30            # markdown
node scripts/metrics/source-scorecard.mjs --days 30 --json     # source-scorecard-daily/v1
node scripts/metrics/source-scorecard.mjs --days 30 --out sc.json
```

## 4. 拒收原因码字典

`docs/metrics/schemas/reject-reasons.v1.json` 登记代码、含义、owner、处置动作与回执状态 `ingestStatus`（来源：`apps/api/src/discovery/raw-source-ingestion.ts` 的 `RawSourceDispositionCode` 与数据库函数 `raw_source_nonaccepted_receipt_valid_v2`）。新增/变更原因码时同步字典：`node scripts/metrics/metrics-lint.mjs` 断言三者键集合与 REJECTED/QUARANTINED 归属完全一致，未同步即失败；线上出现未登记代码时记分卡另报漂移信号。
