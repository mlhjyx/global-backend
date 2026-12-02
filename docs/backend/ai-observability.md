# 模型运行观测（Langfuse 开发 Profile）

Langfuse 是模型运行时的可选、失败开放（fail-open）观测组件，用于查看模型调用链路与结构化元数据。它不参与线上提示词下发、路由决策或流量代理，任务契约与模型路由仍以仓库代码和部署配置为准。

观测栈通过 [infra/ai-observability.compose.yml](../../infra/ai-observability.compose.yml) 启动，使用完全独立的 PostgreSQL、Redis、ClickHouse、MinIO 和数据卷，不共用业务库和业务存储桶。所有暴露端口仅绑定本机回环：

- Langfuse UI / API：`127.0.0.1:3002`
- Langfuse MinIO S3 接口：`127.0.0.1:9092`
- Langfuse MinIO 控制台：`127.0.0.1:9093`

## 本地启停

观测栈占用一定内存和 CPU，按需开启即可。经授权后，在工作树根目录按模板 [infra/ai-observability.env.example](../../infra/ai-observability.env.example) 创建不入库的环境文件 `.secrets/ai-observability.env`（权限 `600`），本地生成随机密钥并替换全部占位符：

- `LANGFUSE_POSTGRES_PASSWORD` 与 `LANGFUSE_ENCRYPTION_KEY` 使用 64 位小写十六进制（如 `openssl rand -hex 32`）；
- `LANGFUSE_PUBLIC_KEY` 与 `LANGFUSE_SECRET_KEY` 保留 `pk-lf-`、`sk-lf-` 前缀，供无头初始化和应用导出共用。

随后使用仓库根目录脚本校验并启停（固定 `DOCKER_CONTEXT=default`）：

```bash
DOCKER_CONTEXT=default pnpm infra:ai-observability:config
DOCKER_CONTEXT=default pnpm infra:ai-observability:up
DOCKER_CONTEXT=default pnpm infra:ai-observability:stop
```

停服务时使用 `stop` 保留数据卷，不要执行 `down -v`。

注意 Compose 的 `--env-file` 只作用于容器插值，不会自动注入到应用进程。要让 API 或客户 Worker 上报观测数据，需要把 `LANGFUSE_TRACING_ENABLED=true`、`LANGFUSE_BASE_URL=http://127.0.0.1:3002`、`LANGFUSE_PUBLIC_KEY`、`LANGFUSE_SECRET_KEY` 以及可选的 `LANGFUSE_TRACING_ENVIRONMENT` 配置到对应应用运行环境中。

## 数据导出边界与保留

导出逻辑实现在 [langfuse-runtime-telemetry.ts](../../apps/api/src/model-runtime/langfuse-runtime-telemetry.ts)：

- **元数据优先**：仅导出 `model.runtime.state` span，默认不导出提示词正文与模型原始输出，只记录任务与契约版本、摘要、长度、解析后的模型名、协议、缓存命中、脱敏/哈希后的请求与工作空间 ID、用量、校验与降级状态。受限上下文和原始租户内容不离开业务边界。
- **失败开放**：导出器使用有界队列，Langfuse 不可达时丢弃记录并打本地告警，绝不阻塞或拖垮正常模型调用。
- **默认仅允许回环导出**：指向非回环远程采集地址需要显式开启 `LANGFUSE_ALLOW_REMOTE_EXPORT=true` 并单独审批。
- **数据保留**：无头初始化请求的 30 天保留策略在社区版不会自动执行，不能把 30 天当成自动清理保证；也不要直接对 Langfuse 媒体桶套通用 S3 生命周期删除，以免破坏内部对象引用。
