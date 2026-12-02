# `@global/contracts` 接口契约包

本包集中存放引擎与外部消费方（主要是 `gain-saas`）之间的机器合同：REST 接口以代码自动导出的 [openapi/openapi.json](openapi/openapi.json) 为唯一真值，领域事件以 [events/](events/) 下的 JSON Schema 为准。具体业务调用顺序见 [SaaS 接入指南](INTEGRATION.md)。

## 目录内容

- `openapi/openapi.json`：由 NestJS 控制器和 DTO 自动导出的 REST 契约，不要手工编辑。
- `consumers/gain-saas.json`：锁定 `gain-saas` 仓 `packages/engine-client/used-operations.json` 的精确提交 SHA 与 SHA-256 摘要，供 CI 做破坏性变更检查。
- `events/envelope.schema.json`：对外领域事件的统一信封 Schema（字段全 snake_case）。
- `events/payloads/`：各事件类型的 payload Schema（如 `lead-qualified.v2.schema.json` 与兼容保留的 `lead-qualified.v1.schema.json`）。
- `events/WEBHOOK.md`：可选 Webhook 推送的 HMAC 验签与重试规范。
- `src/generated/api.ts`：从 `openapi.json` 生成的 TypeScript 类型定义。

## 浏览接口与生成类型

- **在线门户**：运行中的 API 在 `/api/portal` 提供 Scalar 交互门户，在 `/api/docs` 提供 Swagger UI。
- **离线文档与类型生成**（在仓库根目录执行）：

```bash
pnpm contracts:docs    # 生成离线 HTML 接口文档到 packages/contracts/dist/docs.html
pnpm contracts:gen     # 从 openapi/openapi.json 生成 src/generated/api.ts
```

## 通用接口约定

- **基础路径与认证**：用户接口统一挂载在 `/api/v1`，携带 `Authorization: Bearer <token>`。令牌由 SaaS 签发，引擎通过 JWKS 验签并解出用户、工作空间和角色，接口不信任前端传入的租户参数。服务间接口使用各自声明的服务令牌或机器凭证。
- **统一响应信封**：
  - 单资源、命令响应或无分页小集合：`{ "data": ... }`
  - 游标分页列表（`?limit=&cursor=`）：`{ "data": [...], "page": { "next_cursor": "...|null", "has_more": true|false } }`
  - 错误响应：`{ "error": { "code": "MACHINE_CODE", "message": "...", "details": {} } }`
  - 例外：`/api/v1/health*` 健康探针与 CSV 导出接口不套 `{ data }` 信封。
- **字段与基础类型**：协议信封键和事件信封字段使用 snake_case，REST 资源 DTO 字段使用 camelCase。ID 为 UUID，时间为 UTC ISO-8601。
- **并发与幂等**：可变资源带 `version`，更新时可传 `expectedVersion`，冲突返回 `409 VERSION_CONFLICT`；只有在 OpenAPI 中显式声明了 `Idempotency-Key` 请求头的端点才支持幂等键。

### 常见错误码

消费端按 HTTP 状态码和 `error.code` 做分支处理（`message` 仅供排查阅读）：

| HTTP | 常见 `code` | 说明 |
| --- | --- | --- |
| 400 | `VALIDATION_ERROR` | 请求参数或游标格式不合法 |
| 401 | `UNAUTHORIZED` | 未携带有效令牌、令牌过期或校验失败 |
| 403 | `FORBIDDEN` | 缺少所需权限范围或被策略拒绝 |
| 404 | `NOT_FOUND` | 资源不存在或不属于当前工作空间 |
| 409 | `INVALID_STATE` / `VERSION_CONFLICT` / `SUPPRESSED` | 状态不满足前置条件、版本冲突或对象已禁联 |
| 502 | `MODEL_UPSTREAM_UNUSABLE` | 模型上游返回不可用结果（截断、过滤、上游 429/5xx 等），原因码见 `details.reasonCode` |
| 503 | 各功能的 `*_UNAVAILABLE`（如 `OUTREACH_DNC_WRITER_UNAVAILABLE`）、`RUNTIME_ADMISSION_CLOSED` | 依赖服务或运行准入暂不可用，稍后重试 |

## 变更与兼容性检查

改动控制器、DTO 或 Swagger 装饰器后，必须在仓库根目录重导出 OpenAPI 并随代码一并提交（CI 会用同样命令校验零漂移）：

```bash
pnpm --filter @global/contracts build
pnpm --filter @global/db generate
pnpm --filter @global/api build
NODE_ENV=test APP_ENVIRONMENT=test API_BIND_HOST=127.0.0.1 DATA_PROCESSOR_JURISDICTION=EU \
  node apps/api/dist/main.js --export-openapi
git diff --exit-code HEAD -- packages/contracts/openapi/openapi.json
```

注意 HTTP 请求头大小写不敏感，同一个请求头在 `@ApiHeader` 和 `@Headers` 中请使用完全一致的拼写，避免在 OpenAPI 里生成重复定义。

### SaaS 消费兼容顺序

每个 PR 的 CI 都会按 base 提交中的 [consumers/gain-saas.json](consumers/gain-saas.json) 拉取 `gain-saas` 仓的 `packages/engine-client/used-operations.json`，核对提交号与原始字节 SHA-256，再用固定版本 `oasdiff` 检查 SaaS 正在调用的所有方法与路径是否出现破坏性变更。

因此，下线或破坏性修改 SaaS 在用的接口必须按三步顺序推进：

1. 在 `gain-saas` 停止调用该接口、更新 `used-operations.json`，并合入部署上线。
2. 在本仓单独开 PR 更新消费固定文件并合入 `main`（该 PR 仍会按 base 固定清单做兼容检查）：

```bash
node scripts/governance-consumer-contract.mjs update-pin <gain-saas-40位commit-SHA>
```

3. 消费固定更新合入后，再在本仓开 PR 删除或破坏性修改对应接口。
