# 模型运行观测

Langfuse 是可选的开发观测服务。[Compose profile](../../infra/ai-observability.compose.yml) 使用独立的数据库、Redis、ClickHouse、MinIO 和卷。开发机 UI 绑定 `127.0.0.1:3002`，MinIO 接口和控制台分别绑定 `127.0.0.1:9092` 与 `127.0.0.1:9093`。

## 本地启停

经授权后，在工作树依据 [环境模板](../../infra/ai-observability.env.example) 准备受限权限的 `.secrets/ai-observability.env`，使用项目脚本校验和启停：

```bash
DOCKER_CONTEXT=default pnpm infra:ai-observability:config
DOCKER_CONTEXT=default pnpm infra:ai-observability:up
DOCKER_CONTEXT=default pnpm infra:ai-observability:stop
```

Compose 插值和应用进程环境分别配置。对需要观测的 API 与客户 Worker，由运行配置注入同一项目的 Langfuse 地址、项目凭据和导出开关。停服务时保留观测卷。

## 导出与保留

[模型运行代码](../../apps/api/src/model-runtime/)仅导出允许的 `model.runtime.state` 观测内容。默认记录任务与合同版本、摘要、模型、协议、缓存、用量、校验和有界错误等元数据。受限上下文和原始租户内容须留在业务边界内。

导出器使用有界队列，观测端不可用时丢弃记录并告警，模型业务继续执行。采集地址默认限制回环，远程导出需要 `LANGFUSE_ALLOW_REMOTE_EXPORT` 和单独的权限审批。实际保留期按部署能力核对，媒体桶由 Langfuse 管理对象引用。
