# 制裁名单刷新与新鲜度门

引擎内置三份官方制裁名单源：`ofac_sdn`、`ofac_consolidated` 和 `eu_fsf`。自动刷新默认关闭，可在 API 上显式启用。手工运营刷新命令可用于排障、预演和单源补刷。名单刷新与启用筛查门是两个独立操作。

## 1. 启用自动刷新

在 API 进程设置 `SANCTIONS_REFRESH_ENABLED=1|true|on|yes` 后，[SweepSchedulerService](../../apps/api/src/temporal/sweep-scheduler.service.ts) 才会按周期分桶启动 `sanctionsRefreshWorkflow`。周期默认 24 小时，可用 `SANCTIONS_REFRESH_EVERY` 调整，设为 `off`、`false`、`0` 或 `no` 会停派。派发仍受 `SWEEP_SCHEDULER_ENABLED` 总开关控制。

客户 Temporal Worker 执行刷新时要求有效的 `SANCTIONS_REFRESH_DATABASE_URL`，只刷新已启用来源。来源全部关闭时重建索引后返回零源。开启部分来源时仍要求三源覆盖，无法确认完整水位会报告 `SANCTIONS_COVERAGE_INCOMPLETE`。

## 2. 手工运营刷新命令

自动刷新遇到网络波动、单源失败或需要人工 dry-run 核对时，可使用运营刷新脚本 [refresh-sanctions-lists.mts](../../apps/api/scripts/refresh-sanctions-lists.mts)（编排在 [sanctions-operator-refresh.ts](../../apps/api/src/sanctions/sanctions-operator-refresh.ts)，下载在 [sanctions-operator-download.ts](../../apps/api/src/sanctions/sanctions-operator-download.ts)）。

### 行为与安全边界

- **只连属主角色**：使用 `DATABASE_URL` 连接，拒绝 `app_user` 及既非超管又不拥有 `sanctions_source` / `sanctions_entity` 的角色；单源写入在同一事务内完成，失败整体回滚。
- **不改启用状态**：更新 `sanctions_source` 的 `record_count`、`publish_date`、`last_refreshed_at`、`last_fetch_status`，但保持原 `status` 不变。
- **只存企业实体**：OFAC 只保留 `sdnType = Entity`，EU 只保留 `subjectType = enterprise`，个人、船舶和飞机只计数不入库。
- **官方端点与出网保护**：每个源的 URL 和格式必须与种子里的官方地址完全一致（OFAC 为 `sanctionslistservice.ofac.treas.gov`，EU 为 `webgate.ec.europa.eu`）；经 `checkSourcePolicy` 校验（未登记、`SUSPENDED` 或用途不含 `sanctions_screening` 直接拒绝）；只连公网 IP 且逐跳重解析钉 IP（最多 3 次跳转，最终必须 `https`），单跳超时默认 600 秒（`--timeout-seconds` 可调 30–1800），体积上限 32 MiB，严格校验 XML 媒体类型、UTF-8 与禁用 `DOCTYPE`/实体声明。
- **瞬时重试与收缩保护**：连接中断、超时、DNS 失败或 HTTP 429/5xx 最多试 4 次（间隔 5、15、45 秒）；解析出 0 条或少于现有活跃行数一半时触发收缩保护并拒绝覆盖。
- 输出包含角色、来源、主机、时间、计数和执行状态。失败只保留受控错误码，禁止记录请求地址、连接串和名单正文。

### 运行命令

在隔离工作树准备好依赖和环境链接后（真实拉取和写库按任务授权执行）：

```bash
gctl link-env "$PWD"
pnpm install --frozen-lockfile --prefer-offline
pnpm --filter @global/db generate
pnpm --filter @global/contracts build
cd apps/api
node --import tsx scripts/refresh-sanctions-lists.mts --source=all --dry-run
node --import tsx scripts/refresh-sanctions-lists.mts --source=all
node --import tsx scripts/refresh-sanctions-lists.mts --source=ofac_sdn --timeout-seconds=1800
```

- `--source` 必填：`all`，或 `ofac_sdn`、`ofac_consolidated`、`eu_fsf` 的逗号组合。
- 退出码：`0` 全部成功，`1` 有源失败，`2` 参数或校验拒绝。已生成报告时末行附 `sanctionsOperatorRefresh` JSON。参数或连接校验提前失败时不保证有报告。
- 重复导入相同内容时核对实体新增、修改和撤回均为零。脚本仍会更新名单版本、最近见到时间、刷新时间、状态、记录数与来源发布日期。遇到 `SANCTIONS_OPERATOR_DOWNLOAD_TOO_LARGE` 须先评审体积上限。

## 3. 启用与停用筛查门

核对刷新行数与发布日期并获批准后，以属主连接启用：

```sql
BEGIN;
DO $$
DECLARE
  changed integer;
BEGIN
  UPDATE sanctions_source
     SET status = 'ENABLED', updated_at = now()
   WHERE key IN ('ofac_sdn', 'ofac_consolidated', 'eu_fsf')
     AND last_fetch_status = 'DONE'
     AND record_count > 0;
  GET DIAGNOSTICS changed = ROW_COUNT;
  IF changed <> 3 THEN
    RAISE EXCEPTION 'SANCTIONS_SOURCE_COVERAGE_INCOMPLETE';
  END IF;
END
$$;
SELECT key, status, record_count, publish_date, last_refreshed_at, last_fetch_status
  FROM sanctions_source
 ORDER BY key;
COMMIT;
```

紧急关闭（kill switch）：

```sql
UPDATE sanctions_source SET status = 'DISABLED', updated_at = now()
 WHERE key IN ('ofac_sdn', 'ofac_consolidated', 'eu_fsf');
```

关闭只停止新的筛查，库里已存在且未人工清白的命中（`open` / `confirmed_true_hit`）依然会拦截 `accept`、周报导出与 `qualify` 的 `sanctions_hold` 队列，放行需逐家走 `POST /api/v1/leads/{leadId}/sanctions-review`。

### 新名单何时生效

- **客户 Worker** 在启动时建索引，并定期更新。整批 `qualify` 会尝试重建，单公司评分不强制重建。重建失败时不能仅凭评分完成认定已使用新名单。
- **API** 启动时建索引，按 `SANCTIONS_INDEX_REBUILD_MS` 定期更新，默认一小时。`accept` 还会尝试追赶数据库水位，仍未追上时暂缓采纳。

## 4. 新鲜度拦截与告警

### 评分新鲜度与采纳硬门

`qualify` 按 [sanctions-freshness.ts](../../apps/api/src/sanctions/sanctions-freshness.ts) 检查 `ENABLED` 源的刷新状态，阈值由环境变量控制。

| 条件 | 判定 | 行为 |
| --- | --- | --- |
| 名单年龄 `<= SANCTIONS_LIST_MAX_AGE_DAYS`（默认 7 天）且无 `FAILED` 源 | `fresh` | 正常筛查 |
| 超过 7 天，或任一 `ENABLED` 源为 `FAILED` | `stale` | 筛查照跑，但 `qualify` 不产出 `recommended`（降 `needs_review`） |
| 超过 `SANCTIONS_LIST_BLOCK_AGE_DAYS`（默认 14 天），或任一 `ENABLED` 源从未刷新 | `blocked` | `qualify` 整批进 `sanctions_hold`（保留 `suppressed` 优先），发 `SanctionsListStale` 集成事件 |

`accept` 在名单门启用后要求三源均为 `DONE`，各自在 72 小时内刷新（如果 `SANCTIONS_LIST_MAX_AGE_DAYS` 更短则取更短窗口），且筛查版本和水位与当前库一致。覆盖不齐、名单过期或索引落后时返回 `409 SANCTIONS_LIST_STALE`，刷新完成后重试。

### 判定 L0 硬门与补数队列

资格判定链前端的 L0 硬门（[gates.ts](../../apps/api/src/discovery/judgment/gates.ts)）对同一份 `sanctions_source` 使用固定小时常量：

| 状态 | 条件 | L0 行为 |
| --- | --- | --- |
| `fresh` | 全部 `ENABLED` 源刷新在 72 小时内且无 `FAILED` | `PASS` |
| `yellow` | 最旧刷新超 72 小时，或任一 `ENABLED` 源 `FAILED`（且 `<= 168` 小时） | `PASS` + `GATE_SANCTIONS_STALE_YELLOW` |
| `red` | 任一 `ENABLED` 源从未刷新，或最旧刷新超 168 小时 | `PASS` + `GATE_SANCTIONS_STALE_RED` |
| `not_screened` | 无 `ENABLED` 源 | `UNKNOWN`（`GATE_SANCTIONS_NOT_SCREENED`），不拦截 |

进入 `yellow` 或 `red` 时会发送 `SanctionsListStale` 集成事件（按工作空间、状态、失败源集合和缺失源集合做 6 小时去重）。

另外，L0 门（G3 国家 / G4 规模 / G5 域名）判 `UNKNOWN` 时对应的 `gate_enrichment_task` 补数表目前没有活跃后台消费者，写入由 [gate-enrichment-task-flag.ts](../../apps/api/src/discovery/judgment/gate-enrichment-task-flag.ts) 的 `GATE_ENRICHMENT_TASK_WRITE_ENABLED` 开关控制，**默认关闭**以防死队列堆积。

## 5. 给已交付买家补筛

迁移随引擎换版后，由主控在部署提交的源码工作树执行。使用已注入的 `APP_DATABASE_URL`（`app_user`）和在用引擎的制裁规则配置。命令从库中加载 OFAC SDN、OFAC Consolidated 和 EU FSF，无下载动作。

在仓库外准备权限为 `0600` 的清单。每个对象指定一个工作空间的 `workspaceId` 及该空间的 `deliveryEventIds` 数组，值使用小写 UUID。每次最多 200 条交付，按工作空间和买家公司去重筛查。只有已被 SaaS 确认接收、线索仍为已交付状态且事件买家与当前线索吻合的交付才会处理。

```bash
cd apps/api
node --import tsx scripts/rescreen-delivered-buyers.mts --dry-run --batch="$BATCH_ID" --manifest="$MANIFEST"
node --import tsx scripts/rescreen-delivered-buyers.mts --execute --batch="$BATCH_ID" --manifest="$MANIFEST"
```

`BATCH_ID` 是本批 UUID，`MANIFEST` 是清单的绝对路径。预演在只读事务内完成，只输出汇总计数。正式执行按工作空间提交，同批同交付重跑会计入 `alreadyRecordedDeliveries`。若有失败或覆盖不足，保留同一批号重试剩余交付。确需按新名单重新核验已完成记录时，使用新批号。新疑似命中进入常规复核，已有未清或确认命中继续拦截。输出中的 `clear` 统计本次匹配无命中的买家，`blockedByReview` 仍可能包含其中有未清历史命中的买家。

补筛命中时，同工作空间该买家的线索进入 `sanctions_hold`，禁联优先保留。已交付线索保留原状态和交付事件。系统按 ICP 给运营发出站内待复核提醒，交付、联系人补交、外联草稿及发信前检查使用当前隔离状态。发信前会检查收件邮箱是否属于该租户中被隔离买家的联系人或公司渠道。人工确认误报后，已交付线索恢复到推荐队列；确认真命中则继续拦截。

线索包的 `sanctions.status` 反映当前核验。`historical_clear` 保存交付时无命中的证据，`historical_false_positive` 保存人工排除疑似命中后放行的证据，包含名单版本、筛查规则和名单条目引用。三源中任一源刷新、公司版本变化或名单过期，都需要符合新条件的证据才能继续返回当前通过。
