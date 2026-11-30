# @global/contracts — 前后端接口契约（code-first 单一真值）

前端与后端**都以本包为准**对接。**REST 契约唯一真值 = [`openapi/openapi.json`](openapi/openapi.json)**——由后端实现的 NestJS 装饰器生成（`node apps/api/dist/main.js --export-openapi`），**代码即事实源**；本目录不手写 REST 契约。事件契约（`events/`）仍是手写 JSON Schema（事件先于实现定形）。Site Builder 的生成端/渲染端共享类型真值同样在本包，见 `src/site-builder/site-spec.ts`。

接口/事件变更 = 改代码装饰器 → 重导出 → CI 校验（drift + lint + 破坏性变更拦截，见下）。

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

## 前端怎么用（四件套）

| 交付 | 用途 | 命令 |
|---|---|---|
| **接口门户** | 在线浏览/调试全部接口 | 运行中 API 的 `/api/portal`（Scalar）或 `/api/docs`（Swagger UI）；离线版 `pnpm contracts:docs` |
| **Mock 服务** | 对着契约返回假数据，前端不等后端即可开发 | `pnpm contracts:mock` → `http://localhost:4010` |
| **生成 TS 类型** | 前端 `import` 类型、按接口调用 | `pnpm contracts:gen` |
| **版本 + 破坏性变更预警** | 稳定对接 | CI 自动（spectral lint + oasdiff breaking） |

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

- 契约由 CI 三道门守（`.github/workflows/ci.yml` contracts job）：
  1. **drift**：重导出后 `git diff --exit-code openapi/openapi.json`——提交的契约必须与代码一致（改了装饰器忘了重导出 → CI 红）。
  2. **lint**：`spectral lint`（规则 `.spectral.yaml`），error 级即失败。
  3. **breaking**：`oasdiff` 对比 PR base 分支的契约，破坏性变更（删字段/改类型/改必填）默认拦截；确需破坏（升主版本+迁移说明）给 PR 打 `breaking-change-approved` label 放行。
- 🔴 **header 参数大小写陷阱**：HTTP header 名大小写不敏感，`oasdiff` 亦归一。若同一操作出现两个仅大小写不同的 header 参数（如 `@Headers('idempotency-key')` 推断的 `idempotency-key` + `@ApiHeader({ name: 'Idempotency-Key' })` 显式声明的 `Idempotency-Key`），`oasdiff` 会把契约**与其自身**误判为破坏性变更，令所有「未改契约」的 PR 无端翻红。修法：`@ApiHeader` 的 `name` 必须与 `@Headers('…')` 推断名**精确一致（含大小写）**，二者才合并成单参数。`apps/api/src/common/openapi-header-params.spec.ts` 单测守此不变式。
- 本地重导出：`pnpm --filter @global/api build && node apps/api/dist/main.js --export-openapi`（无需 DB/Temporal，假 `DATABASE_URL` 即可）。

### SaaS 实际调用兼容性

每个 Backend PR 的 `contracts · drift · lint · breaking` 检查读取事件 base 中
[已验证的 SaaS 消费 pin](consumers/gain-saas.json)。事件 base 尚无 pin 时，检查使用已核验的合并候选 pin，并在报告中标注引导。
清单从公开 SaaS 仓的完整 commit 只读取得，按原始字节验证 SHA-256。
取回失败、摘要不符、清单格式无效或 PR 基线不可用均阻断检查。

代码 PR 使用 GitHub PR 合并 ref 上的 code-first 导出。纯文档 PR 校验事件 base SHA 与合并 ref 的已提交合同字节相等，再使用已提交的导出。
每个清单调用必须在候选合同中具有相同 HTTP 方法与 OpenAPI 模板路径；固定版本的 `oasdiff` 比较筛选后的消费面。
移除已使用的操作、改变必填请求字段或破坏响应兼容性默认阻断。按版本协议先保留旧接口并安排 SaaS 迁移。
确需例外时，由产品负责人批准并打 `breaking-change-approved` 标签，PR 正文写明 SaaS 迁移与回退顺序。
获批后仍执行完整比较。机器保留比较结果及打标签的账号，仅豁免已确认的不兼容。比较失败或缺少有效报告仍阻断。

Job summary 列出变化的操作、SaaS 源文件与关键字段路径。`producer-contract-diff` 制品提供完整字段前后值、
两侧 OpenAPI 和事件 schema 摘要、事件 schema 变化及 `oasdiff` 结果。事件版本的消费者兼容性仍需按对接合同核查。

升级 SaaS 调用清单时，在 Backend 仓根运行下列命令。单独提交 pin 更新 PR，等 pin 合入后再提交合同改动。
CI 校验新提交可从 SaaS 的 `main` 到达、清单摘要相符且候选合同包含新清单中的全部操作，
并在报告中列出旧、新提交以及新增和删除的调用。该 PR 的兼容检查仍按事件 base 的清单执行。

```bash
node scripts/governance-consumer-contract.mjs update-pin <SaaS-40位commit-SHA>
```

## Site Builder / DQ-1

- **共享类型**：`SiteSpec`、`SitePage`、`PuckData`、`PuckBlock`、`AssetRef` 与 `SITE_SPEC_VERSION='1.0.0'` 由 `@global/contracts` 导出。API 生产端和 `apps/site-renderer` 必须 `import type` 此处，不得各自重建第二份接口。
- **当前能力边界**：DQ-1/#117 解决的是 SiteSpec **编译期类型双真值**；DI-0/#164 另行落地了带运行时 fail-closed validator 的 `DesignSourceManifest`、`DesignObservation`、`DesignRule`、`DesignDNA`、`TemplateFamily`、`DesignBrief`、`DesignEvaluation` 与静态 `DesignCatalog` 合同。API 当前只提供冻结的空 Catalog；真实 Family、SiteSpec 1.1.0、Renderer/assembly 消费、丰富资产 provenance 与 DesignEvaluation 运行时生产仍是后续消费者能力，不能写成已落地。
- **REST 接入**：当前 OpenAPI 已包含 `/api/v1/site-builder/intake`、sites/profile、assets、KB status、builds/cancel 等端点。逐端点请求/响应以 `openapi.json` 为准，前端调用顺序与 as-built/target 差异见 [INTEGRATION.md](INTEGRATION.md)。
- **R0 contract closeout（#126）**：intake OpenAPI 已声明 `idempotency-key`，成功响应为 `{siteId,buildId,status:"generating_demo"}` 且无 `mode`；400/409/502 稳定错误码、Temporal execution-chain ACK 与消费者迁移说明已同步。当前接入以本包生成的 OpenAPI/类型为准。
