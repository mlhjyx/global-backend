# 度量聚合与回填

> 文档 ID：`METRICS-ROLLUP-001`
> 版本：`v1.2`（2026-12-17）
> 生命周期：`GUIDE`
> 状态：`GUIDE`

`measurementRollupWorkflow`（`apps/api/src/temporal/measurement.workflow.ts`）按传入的 UTC 日窗口处理：
采集核心指标 → 写 `metric_observation`（append-only、`computation_hash` 幂等）→ 按 UTC 刷新
`metric_rollup_daily` / `metric_rollup_weekly`（按主键 upsert）。活动实现只有一处
（`apps/api/src/measurement/run.ts`），工作流与本地命令共用，保证「回填与实时一致」。

## 1. 已登记聚合指标（17 个登记，按证据可用性计算）

| 指标 | 版本 | 窗口 | 口径类型 / CI | 备注 |
| --- | --- | --- | --- | --- |
| T0-001 `vric_1000_strict` | v3 | snapshot | 密度 `count_per_1000` / 参数化 bootstrap | 每千家匹配公司拥有已核实个人邮箱的人数（允许 > 1,000），按 workspace + 平台 ALL；旧 v1/v2 行独立可查 |
| T0-002 `vric_1000_plus` | v3 | snapshot | 密度 `count_per_1000` / 参数化 bootstrap | email/phone 任一 VALID；另出 `email_only` / `phone_only` / `both` 通道拆分行（字典 §1.3.1） |
| T0-003 `vric_strict_account_coverage_rate` | v2 | snapshot | 比例 `[0, 1]` / Wilson | 公司级覆盖率（至少 1 位 STRICT 技术可达联系人的匹配公司占比），与密度和点数分开 |
| T0-004 `vric_plus_account_coverage_rate` | v2 | snapshot | 比例 `[0, 1]` / Wilson | 公司级覆盖率（至少 1 位 PLUS 技术可达联系人的匹配公司占比），严格不越界 |
| T0-005 `action_reach_review` | v1 | snapshot | 计数 / none | 技术 PLUS 按暂停、缺角色、缺依据、其他待核分层。日表缺少当次最终回执，本次可触达人数未知 |
| T1-008 `source_accept_rate` | v1 | rolling 7d | 比例 `[0, 1]` / Wilson | 严格 `[dayStart-6d, dayEnd]`，按 provider + ALL，离线快照与后台同口径 |
| T1-011 `source_accept_rate_cumulative` | v1 | cumulative | 比例 `[0, 1]` / Wilson | 截至 `dayEnd` 的全历史累计接受率（`created_at <= dayEnd`），与 7 日滚动独立标识 |
| T1-009 `rejection_reason_distribution` | v2 | rolling 7d | 比例 `[0, 1]` / none | 全量与各来源分别按 `disposition_code` 分层，分母取对应范围内的有码记录 |
| T2-001 `email_coverage_rate` | v2 | snapshot | 比例 `[0, 1]` / Wilson | workspace × country + 平台 ALL |
| T2-005 `phone_fill_rate` | v2 | snapshot | 比例 `[0, 1]` / Wilson | 同上 |
| T2-007 `contact_role_coverage` | v2 | snapshot | 比例 `[0, 1]` / Wilson | 同上 |
| T2-008 `contacts_per_matched_account` | v2 | snapshot | 比率型计数 / 参数化 bootstrap | 按 `canonical_contact.dedupe_key` 去重 |
| T2-011 `valid_personal_contact_points` | v1 | snapshot | 计数 `count` / none | 有效个人点数（`email`/`phone` 拆分 + 汇总），与覆盖公司数和每千家人数分开 |
| T2-002/003/004 邮箱四态 | v2 | rolling 30 日 | Wilson | 工作空间与总体，按匿名邮箱键去重。缺证原因及未尝试数见 emailDiagnostics，缺证不写值 |
| T2-009 `verification_freshness_ratio` | v1 | snapshot | Wilson | 按空间和渠道汇总有效点，邮箱 180 天，电话 90 天。无验证时间不算新鲜，没有有效点时不生成假零 |

跳过（`skipped[]`）、空分母（`noDenominator[]`）与执行失败（`failed[]`）均为**显式结果**，与真实零（分母 > 0 且分子 = 0）严格区分：
- 空分母（`denominator <= 0` 或比率/密度缺分母）保留 `value = null`，**不以 0 写入观测或 rollup 表**；
- 比例指标越界（`numerator > denominator`）直接抛 `METRIC_PROPORTION_OUT_OF_BOUNDS`，Wilson 对越界或空分母返回 `null`（永不产生 `NaN`）；
- 单指标 SQL/计算失败时，其余健康指标照常入库并刷新 rollup；失败指标记录 `metricId`、`metricVersion`、`errorCode`、`errorMessage`、`failedAt` 以及数据库里最近一次成功的 `lastSuccessWindowEnd` / `lastSuccessComputedAt`，绝不为失败指标写入当天假值，也不刷新其历史周桶的 `refreshed_at`，默认抛出带完整 `result` 的 `MeasurementRollupError` 供运维和 Temporal 立即定位。

## 2. 幂等、时区与历史回填边界

- 观测唯一键 = `(metric_id, metric_version, stratum_key, window_start, window_end, computation_hash)`；
  `INSERT … ON CONFLICT DO NOTHING`，同一输入重跑不重复插入。
- 日/周作业只刷新本次成功的指标及其对应版本。口径切换周允许新旧版本并存，趋势图按版本切换。
- 日/周 rollup 统一使用 `AT TIME ZONE 'UTC'` 归桶，避免受 PostgreSQL 会话时区影响；周桶更新窗口以上界覆盖整周，回填周内较早日期不会把周桶倒退为旧观测。
- **历史回填区分当时可见与当前重算**：
  - `raw_source_record`（`T1-008`/`T1-009`/`T1-011`）和 `contact_point.verified_at`（`T0-001`–`T0-005`、`T2-011`）均带 `<= dayEnd` 上界，历史日期不会读入日后新增的接收或验证记录；
  - `canonical_company` / `lead` / `canonical_contact` / `contact_point.status` 属于可变现态表，重跑历史日是对当前状态的重新计算，旧 `metric_observation` 快照行保持 append-only 不被回写；迟到结果允许更新当前解释，不覆盖历史快照。

## 3. 运行与回填

```bash
# 最近一个完整日（UTC 昨天）
node --import tsx apps/api/scripts/measurement-rollup.mts
# 指定单日
node --import tsx apps/api/scripts/measurement-rollup.mts --day 2026-11-08
# 回填最近 N 天（截至 UTC 昨天，逐日调用同一实现）
node --import tsx apps/api/scripts/measurement-rollup.mts --backfill-days 180
```

Worker 和回填命令共用受限的 `CUSTOMER_WORKER_OPS_DATABASE_URL`。连接须通过 `runtime_customer_worker_ops` 身份校验。该身份可追加平台和工作空间观测，并写入日、周汇总。身份校验失败时停止，禁止回退到属主或 `app_user`。

此次变更另有前向迁移，收回 `app_user` 对三张度量表的写权限。上线前须核对运行代码、迁移记录、实际角色及读写回执。旧环境不能仅凭 API 只有读取端点就断定数据库已经只读。字典同步使用单独的[管理命令](metrics-api.md#2-字典同步让-catalog-有数据)。

## 4. 触发与排期

- 工作流已在客户 Worker 注册（见 [Worker 注册](../../apps/api/src/temporal/worker.ts)），由 API 的 `SweepSchedulerService` 在启动和周期检查时为最近一个已结束的 UTC 日派发一次。工作流 ID 为 `measurement-rollup-YYYY-MM-DD`，日期与业务窗口一致，Temporal 拒绝重复启动。
- 可用 `MEASUREMENT_ROLLUP_ENABLED=off` 暂停。多日停机不会自动重算更早日期，按需使用上面的命令补算并注明执行时点。当前状态可能已经改变，重算值不等于原日现场记录。已启动的任务失败时需检查执行记录并单独处理。

### 来源指标返回 42501 时

客户 Worker 使用受限的 `runtime_customer_worker_ops` 角色。T1-008、T1-009 和 T1-011 查询原始记录时，行级策略会同时检查 `raw_source_governance_disposition`。需要能读取受限行的 `workspace_id`、`raw_record_id`、`effect` 三列，才能在所有空间排除受处理限制的记录。只给列权限却缺行策略会漏掉限制。禁止通过关闭行级隔离或改用超级用户来修复 Worker。

出现部分失败时先查迁移 `20261213033000_measurement_disposition_read` 及进程角色，再按原窗口核对三项执行结果。日表和周表有值只能证明已有汇总，不能据此判断最近一次后台执行全部成功。
