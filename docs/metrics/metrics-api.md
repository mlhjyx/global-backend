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
| `GET /api/v1/metrics/vric` | 同上两张 rollup 表（RLS 同 rollups） | VRIC 成对序列：同一 bucket + stratum 下 T0-001 STRICT 与 T0-002 PLUS 并排；桶**升序**、返回最近 `limit` 个桶（默认 30，最大 180）；某侧无数据为 `null`，不以 0 冒充；`page.has_more=true` 表示窗口被截断（如需更早数据显式给 from/to） |
| `GET /api/v1/metrics/source-yield` | `source_yield_ledger`（本 workspace） | 按日或 ISO 周（`granularity=day\|week`，默认 `week`）与 `providerKey` 聚合来源产出；无游标，`page.has_more=true` 表示达到 `limit` 截断（默认 100，最大 500） |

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

数据源是 `docs/metrics/dictionary/*.json`（44 指标）；可用 `node scripts/metrics/metrics-lint.mjs` 校验自洽。
未同步时 catalog 返回空数组（`has_more=false`）而不是 404——数据未就绪与路由不存在是两件事。

## 3. 分页游标

- observations：`{ w: window_end ISO, id }`（base64url JSON）；
- rollups：`{ b: bucket YYYY-MM-DD, m: metric_id, v: version, k: stratum_key }`。
客户端把上一页的 `page.next_cursor` 原样回传即可；游标不合法返回 400。

## 4. OpenAPI

[OpenAPI](../../packages/contracts/openapi/openapi.json) 从代码导出。PR 会检验导出一致性和 SaaS 消费面的兼容性。
