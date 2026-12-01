# @global/contracts — 前后端接口契约（code-first 单一真值）

前端与后端**都以本包为准**对接。**REST 契约唯一真值 = [`openapi/openapi.json`](openapi/openapi.json)**——由后端实现的 NestJS 装饰器生成（`node apps/api/dist/main.js --export-openapi`），**代码即事实源**；本目录不手写 REST 契约。事件契约（`events/`）仍是手写 JSON Schema（事件先于实现定形）。Site Builder 的生成端/渲染端共享类型真值同样在本包，见 `src/site-builder/site-spec.ts`。

接口/事件变更 = 改代码装饰器 → 重导出 → CI 校验（OpenAPI 一致性和 SaaS 消费兼容性，见下）。

## 结构

```
packages/contracts/
  openapi/openapi.json     REST 契约（生成物，勿手改；CI 校验与代码一致）
  events/                  事件契约（按 ADR-009 手写 JSON Schema）
    envelope.schema.json     事件信封
    payloads/                各 event_type 的 payload schema（lead-qualified.v1 等）
    WEBHOOK.md               webhook 推送验签契约（HMAC）
  src/generated/api.ts     从 openapi.json 生成的 TS 类型（pnpm contracts:gen）
  src/site-builder/
    site-spec.ts            DQ-1 SiteSpec 1.0.0 共享类型（API ↔ Astro renderer）
```

## 前端怎么用

| 交付 | 用途 | 命令 |
|---|---|---|
| **接口门户** | 在线浏览/调试全部接口 | 运行中 API 的 `/api/portal`（Scalar）或 `/api/docs`（Swagger UI）；离线版 `pnpm contracts:docs` |
| **生成 TS 类型** | 前端 `import` 类型、按接口调用 | `pnpm contracts:gen` |
| **版本 + 破坏性变更预警** | 稳定对接 | CI 自动比较 SaaS 已使用的接口 |

## 约定（所有接口通用）

- **Base path / 版本**：`/api/v1`。破坏性变更升 `v2`，旧版并存过渡。
- **鉴权**：`Authorization: Bearer <token>`。token 由**外部 SaaS 平台签发**（身份系统不在我方）；我方后端只**校验并解出** workspace 与角色（不做登录/用户管理），据此定位租户(RLS)与权限。前端对接方式不变。
- **统一响应信封**（2026-07-10 定稿，收口④）：
  - 单资源/命令结果：`{ "data": <resource> }`
  - 列表（游标分页 `?limit=&cursor=`）：`{ "data": [...], "page": { "next_cursor": "...", "has_more": true } }`（`next_cursor: null` = 到底）
  - 无分页小集合：`{ "data": [...] }`（无 `page` 键）
  - 错误：`{ "error": { "code", "message", "details?" } }`（见下）
  - 协议键（`data`/`page`/`error` 及 `page` 内键）snake_case；资源字段 camelCase（DTO 层）。事件 envelope 字段全 snake_case（ADR-009）。
  - 例外：`/health*` 不套信封（基础设施探针）。
- **ID**：`uuid`。**时间**：UTC ISO-8601（如 `2026-07-06T03:00:00Z`）。**金额**：`{ "currency": "USD", "amount": "1234.56" }`（历史 PRD 11.14 的兼容约定；以生成 OpenAPI 为准）。
- **幂等**：写副作用接口在 OpenAPI **明确声明时**支持 `Idempotency-Key`；客户端不得仅凭通用约定猜测。Site Builder `POST /site-builder/intake` 与 `POST /sites/{id}/builds` 均已声明；intake 正式客户端必须复用同一 key 安全重试。
- **并发**：可变资源带 `version`，冲突返回 `409 CONFLICT`/`VERSION_CONFLICT` + 当前版本。

## 错误模型（稳定机器码约定）

统一响应体：`{ "error": { "code": "MACHINE_CODE", "message": "...", "details": {} } }`。机器码稳定、前端据此分支处理：

| HTTP | code 示例 | 含义 / 前端动作 |
|---|---|---|
| 400 | `INVALID_SCHEMA` | 字段校验失败 → 提示修正 |
| 401 | `TOKEN_EXPIRED` | 重新鉴权 |
| 403 | `ACTION_DENIED` | 策略拒绝 → 申请权限/改范围 |
| 402 | `BUDGET_EXCEEDED` | 预算不足 → 增预算/缩范围 |
| 409 | `VERSION_CONFLICT` | 版本冲突 → 合并/新建 Revision |
| 422 | `AUTHORIZATION_REQUIRED` | 需审批 → 走审批流 |
| 423 | `LICENSE_RESTRICTED` | 数据权利限制 → 换来源 |
| 502 | `MODEL_UPSTREAM_UNUSABLE` | 模型网关结算了调用但没有可用答案（`details.reasonCode` 为网关原因码；网关回 429/5xx 时为 `GATEWAY_HTTP_<状态码>`）→ 取新授权后重试 |
| 503 | `PROVIDER_UNAVAILABLE` | 供应商暂不可用 → 稍后/替代 |

## 变更策略与 CI 门

- CI 每次构建 API 后重导出 OpenAPI，并核对导出与仓中已提交的 `openapi/openapi.json` 一致。
- 本地重导出命令为 `pnpm --filter @global/api build && node apps/api/dist/main.js --export-openapi`。
- HTTP header 名大小写不敏感。为避免在 OpenAPI 重复声明，同一 header 的 `@ApiHeader` 和 `@Headers` 名称应完全相同。

### SaaS 实际调用兼容性

每个 Backend PR 从事件 base 读取 [SaaS 消费 pin](consumers/gain-saas.json)，按完整提交号从公开 SaaS 仓取回清单，并校验原始字节 SHA-256。GitHub PR 合并提交上的 API 导出必须与候选的已提交合同一致。

固定版本的 `oasdiff` 比对两边合同中 SaaS 已使用的 HTTP 方法和路径。移除消费方仍调用的操作或破坏兼容性会令检查失败。变更客户端仍使用的操作时，先保留原接口并协调 SaaS 迁移。

单独开 PR 更新 pin，等 pin 合入后再提交相关合同改动。CI 验证新提交可从 SaaS `main` 到达、清单摘要相符，而且候选合同包含新清单中的全部操作。更新 pin 的 PR 仍按事件 base 的清单执行兼容检查。

```bash
node scripts/governance-consumer-contract.mjs update-pin <SaaS-40位commit-SHA>
```

## Site Builder / DQ-1

- **共享类型**：`SiteSpec`、`SitePage`、`PuckData`、`PuckBlock`、`AssetRef` 与 `SITE_SPEC_VERSION='1.0.0'` 由 `@global/contracts` 导出。API 生产端和 `apps/site-renderer` 必须 `import type` 此处，不得各自重建第二份接口。
- **当前能力边界**：DQ-1/#117 解决的是 SiteSpec **编译期类型双真值**；DI-0/#164 另行落地了带运行时 fail-closed validator 的 `DesignSourceManifest`、`DesignObservation`、`DesignRule`、`DesignDNA`、`TemplateFamily`、`DesignBrief`、`DesignEvaluation` 与静态 `DesignCatalog` 合同。API 当前只提供冻结的空 Catalog；真实 Family、SiteSpec 1.1.0、Renderer/assembly 消费、丰富资产 provenance 与 DesignEvaluation 运行时生产仍是后续消费者能力，不能写成已落地。
- **REST 接入**：当前 OpenAPI 已包含 `/api/v1/site-builder/intake`、sites/profile、assets、KB status、builds/cancel 等端点。逐端点请求/响应以 `openapi.json` 为准，前端调用顺序与 as-built/target 差异见 [INTEGRATION.md](INTEGRATION.md)。
- **R0 contract closeout（#126）**：intake OpenAPI 已声明 `idempotency-key`，成功响应为 `{siteId,buildId,status:"generating_demo"}` 且无 `mode`；400/409/502 稳定错误码、Temporal execution-chain ACK 与消费者迁移说明已同步。当前接入以本包生成的 OpenAPI/类型为准。