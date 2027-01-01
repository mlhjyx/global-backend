# `@global/contracts` 接口契约包

本包集中存放引擎与外部消费方（主要是 `gain-saas`）之间的机器合同：REST 接口以代码自动导出的 [openapi/openapi.json](openapi/openapi.json) 为唯一真值，领域事件以 [events/](events/) 下的 JSON Schema 为准。具体业务调用顺序见 [SaaS 接入指南](INTEGRATION.md)。

事件消费先看[信封](events/envelope.schema.json)和[各版本载荷](events/payloads/)。可选推送另见 [Webhook 规范](events/WEBHOOK.md)。

## 浏览接口与生成类型

- **在线门户**：运行中的 API 在 `/api/portal` 提供 Scalar 交互门户，在 `/api/docs` 提供 Swagger UI。
- **离线文档与类型生成**（在仓库根目录执行）：

```bash
pnpm contracts:docs    # 生成离线 HTML 接口文档到 packages/contracts/dist/docs.html
pnpm contracts:gen     # 从 openapi/openapi.json 生成 src/generated/api.ts
```

## 通用接口约定

- **基础路径与认证**：用户接口统一挂载在 `/api/v1`，携带 `Authorization: Bearer <token>`。令牌由 SaaS 签发，引擎通过 JWKS 验签并解出用户、工作空间和角色，接口不信任前端传入的租户参数。服务间接口使用各自声明的服务令牌或机器凭证。
- **响应格式**见 [OpenAPI](openapi/openapi.json) 和生成类型。健康探针与 CSV 不使用普通资源信封。跨端对接时区分使用 snake_case 的信封键和 camelCase 的资源字段。
- **并发与幂等**：可变资源带 `version`，更新时可传 `expectedVersion`，冲突返回 `409 VERSION_CONFLICT`；只有在 OpenAPI 中显式声明了 `Idempotency-Key` 请求头的端点才支持幂等键。

### 常见错误码

消费端依据 HTTP 状态及 `error.code` 分支，保留 `message` 用于排查。遇到 409 先区分版本冲突、对象状态和禁联。上游结果不可用时检查 `details.reasonCode`。故障恢复前先确认上次请求是否已经生效。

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

Step 1C 的 PR 先合 Backend，再合 Gain-SaaS。引擎默认关闭新增门户交付。先部署兼容的 SaaS 消费端，验证旧版首次交付、联系人刷新及空数组重放，再在引擎设置 `LEAD_SUPPLIER_PORTAL_DELIVERY=on`。停发时移除该开关，消费者仍须能读取历史事件。原有 `LEAD_COMPANY_CHANNEL_EVENTS=off` 继续关闭整组渠道事件字段。

`LeadQualified` v2 和 `LeadQualifiedContactsRefreshed` v1 共用公司渠道结构。官方采购门户为 `supplier_portal`，需有 HTTPS 来源，目标可在第三方采购平台。它属于 C1 公司入口，不能计为 P1 或已联系。员工交付同时复核交付记录、当期来源权限、采购证据与禁联状态。

员工交付和公司渠道复核沿用同一个 GET 路径。旧版 `application/json` 响应只含 `email` 和 `contact_form`。新版消费端明确发送 `Accept: application/vnd.gainos.employee-delivery.v2+json` 后才能在同类型的成功响应中获得门户。缺省或通配请求保持旧版。错误仍以 `application/json` 返回。

PR 的 CI 使用固定版本 `oasdiff` 对比 PR 合并提交的第一父提交与合并结果中的 OpenAPI 文件，发现 `ERR` 级别的破坏性变更时失败。确需破坏性变更时，给引擎 PR 加 `breaking-api` 标签跳过此项。

下线或破坏性修改 SaaS 在用的接口时，先在 `gain-saas` 停止调用该接口、更新 `used-operations.json`，并合入部署上线。然后再开引擎 PR 删除或修改对应接口，并加上 `breaking-api` 标签。

### Step 2 · Part 1 行业包快照

先合入并部署 Backend，再更新 Gain-SaaS 的客户端和选择器。旧客户端可省略行业包。带有 `acquisition:read` 的工作空间成员可读 `GET /api/v1/vertical-packs`，从 `data.items` 选择一个配置。新建查询计划时，`verticalPackSnapshot` 仅传该项的 `packKey`、`version`、`digest`、`profileId`。服务端核对登记版本与内容摘要，拒绝额外字段或失效选择。切换配置应生成新计划，已确认的执行范围绑定原快照。历史回执继续显示原始版本，未选包的旧计划和运行读为 `null`。目录不授予来源访问、外联或履约许可。

建档和补录支持 `uniqueOfferings` 数组，每项填写 `name`、`identityNamespace`、`identityKey`。同一工作空间内，同一命名空间的活跃编号冲突返回 409。用 `GET /api/v1/companies/{companyId}/offerings?includeUnique=true` 查看含孤品的清单。旧名称键仍保留，孤品展示名独立保存，默认产品列表与旧名称选择仅处理普通供给。两次迁移按序执行，应用回退时保留增量列、版本表和触发器。
