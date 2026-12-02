# @global/contracts

[OpenAPI](openapi/openapi.json) 由引擎控制器和 DTO 导出。[事件合同](events/)保存事件信封和各事件版本的 JSON Schema。SaaS 调用顺序见 [接口接入](INTEGRATION.md)。

## 使用

- 运行中的 API 从 `/api/portal` 查看 Scalar 接口门户，从 `/api/docs` 查看 Swagger UI。
- 仓库根目录可用 `pnpm contracts:docs` 生成离线接口文档，用 `pnpm contracts:gen` 更新 TypeScript 类型（输出到 `src/generated/api.ts`）。
- 用户接口使用 `Authorization: Bearer <token>`，由 SaaS 签发并由引擎验签和执行权限。

## 信封

- 成功资源或小集合返回 `{ data }`。游标分页附 `page: { next_cursor, has_more }`。
- 错误返回 `{ error: { code, message, details? } }`。按操作的状态码和结构处理。
- `/health*` 探针使用自己的结构。事件信封字段见 [JSON Schema](events/envelope.schema.json)。

## 变更检查

在装完依赖、构建契约及生成 Prisma Client 后执行：

```bash
pnpm --filter @global/api build
NODE_ENV=test APP_ENVIRONMENT=test API_BIND_HOST=127.0.0.1 DATA_PROCESSOR_JURISDICTION=EU \
  node apps/api/dist/main.js --export-openapi
git diff --exit-code HEAD -- packages/contracts/openapi/openapi.json
```

改了合同就审查生成的 diff，随实现提交 OpenAPI。CI 重导出并比对已提交文件。HTTP header 名大小写不敏感，同一个 header 在 `@ApiHeader` 和 `@Headers` 中使用相同拼写。

### SaaS 实际调用兼容性

每个引擎 PR 按 base 提交中的 [SaaS 消费固定](consumers/gain-saas.json) 取回 `packages/engine-client/used-operations.json`，核对清单提交和原始字节 SHA-256。CI 以该清单裁剪两份 OpenAPI，通过固定版本的 `oasdiff` 检查消费操作的兼容性。

移除 SaaS 使用的操作时，先让 SaaS 停止调用并上线。用已进入 SaaS `main` 的提交更新固定，合入固定后从引擎删除接口。更新固定的 PR 仍按 base 清单执行兼容检查。

```bash
node scripts/governance-consumer-contract.mjs update-pin <SaaS-40位commit-SHA>
```
