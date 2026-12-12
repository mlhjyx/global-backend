# 度量只读 API

> 文档 ID：`METRICS-API-001`
> 版本：`v1.1`（2026-11-09）
> 生命周期：`GUIDE`
> 状态：`GUIDE`

引擎只读度量模块位于 `apps/api/src/measurement/`（controller + service + module），端点均要求
`acquisition:read`，列表统一 page envelope（`data` + `page.next_cursor` / `page.has_more`），
参数错误返回 `400 VALIDATION_ERROR`。

| 端点 | 读的表 | 说明 |
| --- | --- | --- |
| `GET /api/v1/metrics/catalog` | `metric_definition`（平台工件，app_user 只读） | 指标 ID/版本/口径/状态/负责人；字典同步前为空数组 |
| `GET /api/v1/metrics/observations` | `metric_observation`（RLS：本 workspace） | `metricId`/`from`/`to`/`cursor`/`limit`（默认 100，最大 500）；按 `window_end` 倒序 keyset 分页；数值列 double，stratum 原样 JSON |
| `GET /api/v1/metrics/rollups` | `metric_rollup_daily` / `metric_rollup_weekly`（RLS：`stratum->>'workspace_id'`） | 另有 `granularity=daily|weekly`（默认 daily）；按桶倒序 + 指标/维度 keyset 分页 |
| `GET /api/v1/metrics/vric` | 同上两张 rollup 表（RLS 同 rollups） | VRIC 成对序列：同一 bucket + stratum 下 T0-001 STRICT 与 T0-002 PLUS 并排；桶**升序**、返回最近 `limit` 个桶（默认 30，最大 180）；某侧无数据为 `null`，不以 0 冒充；`coveredCompanyCount` 仅在存在同桶同层 T0-003/T0-004 独立公司覆盖口径时返回，缺失或通道拆分行一律为 `null`（不用人数推断）；`page.has_more=true` 表示窗口被截断（如需更早数据显式给 from/to） |
| `GET /api/v1/metrics/source-yield` | `source_yield_ledger` + 归属与采纳明细（本 workspace） | 按日或 ISO 周（`granularity=day\|week`，默认 `week`）与 `providerKey` 聚合来源产出，将新增匹配（`newQualifiedCount`）与来源人工采纳（`manualAdoptedCount`）分开返回；历史缺归属证据的桶 `manualAdoptedCount` 为 `null`，证据充分时给数且防重复归因与跨时窗串入；沿用既有成本列，不新增每采纳成本或新金额字段；无游标，`page.has_more=true` 表示达到 `limit` 截断（默认 100，最大 500） |

## 1. 数据可见性

- `metric_observation`：租户只见 `workspace_id = 当前 workspace` 的行；平台级行（NULL）对租户不可见。
- rollup 两表没有 workspace 列，租户过滤走 `stratum->>'workspace_id'`。
- 写入只属度量作业与字典同步命令（属主连接）；本 API 全部只读。

## 2. 字典同步（让 catalog 有数据）

```bash
# owner 连接（DATABASE_URL）；幂等，按 (metric_id, version) upsert
node --import tsx apps/api/scripts/measurement-sync-definitions.mts --dry-run
node --import tsx apps/api/scripts/measurement-sync-definitions.mts
```

数据源是 `docs/metrics/dictionary/*.json`（48 指标，含 R01 拆出的公司覆盖率 T0-003/004、累计接受率 T1-011 与有效个人点数 T2-011）；可用 `node scripts/metrics/metrics-lint.mjs` 校验自洽。
未同步时 catalog 返回空数组（`has_more=false`）而不是 404——数据未就绪与路由不存在是两件事。

## 3. 分页游标

- observations：`{ w: window_end ISO, id }`（base64url JSON）；
- rollups：`{ b: bucket YYYY-MM-DD, m: metric_id, v: version, k: stratum_key }`。
客户端把上一页的 `page.next_cursor` 原样回传即可；游标不合法返回 400。

## 4. OpenAPI

[OpenAPI](../../packages/contracts/openapi/openapi.json) 从代码导出。PR 会检验导出一致性，并对比合并前后的 OpenAPI 文件检查破坏性变更。

## L0 返回诊断与人工采纳

`discovery_provider_result_capture` 记录每条 L0 计划查询的来源覆盖，含零条返回及原始捕获条数。`discovery_provider_result_item` 每个条目一行，记录请求和返回排名、域名或来源站点、能安全识别的公司名和国家、过滤规则码、是否新写入 raw 及关联 ID。站点只留域名和来源 origin。公司名来自结构化公司字段，需要通过联系信息检查及企业名称标记；标题、URL 路径、查询词和响应正文均不入表。raw 关联 ID 记录当时的写入结果，raw 到期后诊断仍可在自身有效期内读取。

运行环境已注入 `app_user` 连接后，可在引擎仓根目录使用内部只读命令。参数是工作空间 UUID、run UUID 和公司域名。

```bash
pnpm --filter @global/api exec tsx scripts/discovery-provider-results.mts <workspace-uuid> <run-uuid> <company-domain>
```

输出含冻结计划位置（从 0 开始）、来源捕获阶段、捕获和仍留存条数、以及匹配条目的请求内排名（从 1 开始）。公开网页记录各搜索工具投影以及补充召回合并后的条目，独立 Places 记录各网格请求的工具投影，其他来源记录适配器给 L0 的公司结果。原始搜索页、工具投影前的内容和未发出的请求不在覆盖范围。没有匹配时应先看捕获阶段和条数，再看计划是否发出、来源是否成功返回。单来源单查询超出 2,000 条时保留前 2,000 条，输出仍显示原捕获条数。缺少捕获、条目已过期、投影只有 ID 或条目缺域名时，仍无法判断该主体是否被外部返回。

留存最长 14 天，独立 Places 与可能来自 Places 的网页补充结果最长 1 天。同一域名混入补充结果时，常规搜索引擎的诊断行保留排名，但省略混源推断的公司名。原始来源策略有更短期限时从其期限。Worker 启动时及每小时分批删除过期数据，只读命令在条目到期后立即停止返回它。

`source_yield_ledger` 继续按 run、provider、query 记录返回、成本和新增合格数。两种模式都在 run 终结事务里写账本并发送事件。现行公司物化在同一事务写入 `discovery_source_company_attribution`，按冻结查询序号、适配器记录顺序和 provider 给每公司选择首个来源，并标记公司是否由该 run 创建。非流式新增合格按同 run 的 `judgment_record.FIT`，流式按同 run 已完成的 L1 `match`。无来源血缘的共享池公司不归给 L0 供应商。

`discovery_source_adopted_yield` 在同一账本维度提供 `adopted_count`。人工采纳有持久裁决且线索仍为已合格、已联系或已转化时，按该 ICP 第一次采纳前最早的可归属 run 记到一个来源。视图读取两种公司物化路径的归属。仓内未记录归属的历史 run 延续原账本，视图中的零值无法补齐历史采纳归因。查询视图时使用 `app_user` 及目标工作空间，按 `provider_key` 汇总 `adopted_count` 即可比较来源。
