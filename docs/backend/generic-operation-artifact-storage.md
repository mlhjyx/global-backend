# 通用操作产物的对象存储

受管工具的大体积结果（网页抓取、渲染、HTTP 响应、制裁名单下载等）不直接存入数据库，而是写入专用对象存储桶（本机为 MinIO，由环境变量 `GENERIC_OPERATION_ARTIFACT_S3_BUCKET` 指定），数据库只保留清单表（`generic_operation_artifact`）与引用。实现位于 [apps/api/src/durable-results/artifact/](../../apps/api/src/durable-results/artifact/)。

## 1. 寻址与复用

- **v2 键布局**：
  - 租户正式键：`ws/<workspace_id>/generic-operation-results/v2/final/<privacy-path>/sha256/<前两位>/<sha256>`，三类隐私级别都严格按租户根前缀隔离。
  - 平台正式键：仅允许 `PUBLIC_ORGANIZATION`，路径为 `platform/generic-operation-results/v2/final/public-organization/sha256/<前两位>/<sha256>`。
  - 暂存键：位于同一作用域根下，以 `generic-operation-results/v2/staging/<artifactId>` 结尾并带 `artifact-stage=staging` 标签。暂存经字节校验后通过 `PutObject`（`IfNoneMatch: *`）晋升到正式键；正式版本固定携带五项对象元数据、唯一的 `artifact-privacy` 标签和 SSE-S3 加密。详见 [artifact-key.ts](../../apps/api/src/durable-results/artifact/artifact-key.ts) 与 [generic-operation-artifact.object-contract.ts](../../apps/api/src/durable-results/artifact/generic-operation-artifact.object-contract.ts)。
- **历史 v1 键**：普通读取、复用、续期和恢复均拒绝旧 v1 布局，仅保留按人擦除与整租户清理按持久记录中的精确旧键执行。
- **内容复用规则**：正式键已存在时走复用分支，只要求字节摘要、大小和隐私分类一致（`sameArtifact`），并流式回读校验字节后才采用。结果 schema 与 `mediaType` 不参与复用判定，对象自身保留首写者的元数据与 `ContentType`，每行清单各自记录自己的 `resultSchema` 和 `mediaType` 供物化器读取。

## 2. 两套保留期与复用续期

产物同时受两套到期时间约束：

| 时钟 | 来源 | 典型值 |
| --- | --- | --- |
| 清单行 `expires_at` | 调用方（[discovery-v3-artifact.execution.ts](../../apps/api/src/durable-results/artifact/discovery-v3-artifact.execution.ts)）按工具 `ttlSeconds` 从本次写入起算 | `PERSONAL_DATA` 最长 1 天 |
| 存储桶生命周期 | [generic-operation-artifact-lifecycle.json](../../infra/minio/generic-operation-artifact-lifecycle.json)，按当前版本的 `LastModified` 计算 | `PERSONAL_DATA` 1 天、`CONFIDENTIAL_TENANT` 7 天、`PUBLIC_ORGANIZATION` 30 天 |

由于对象复用不会改变原有对象的 `LastModified`，为避免后续清单尚在有效期内而底层对象已被桶生命周期清理，`promote` 接收 `retainUntil`（即本次清单的 `expiresAt`），按对象响应头 `x-amz-expiration` 公布的到期时间处理：

- 现有版本到期时间 `>= retainUntil`：原样复用，不动对象。
- 现有版本到期时间 `< retainUntil` 或未公布到期时间：执行自复制 `CopyObject`（保留首写者的元数据、`ContentType`、`artifact-privacy` 标签和 `AES256` 加密），生成新的当前版本以重置 `LastModified`，旧版本变为非当前版本并由 `NoncurrentVersionExpiration` 规则到期清理。复制后再执行一次 `HEAD` 校验对象合同全等，不匹配则报 `GENERIC_OPERATION_ARTIFACT_INVALID`。
- 未传 `retainUntil` 时直接复用。复制失败时，普通调用返回已校验版本并记录 `GENERIC_OPERATION_ARTIFACT_RETENTION_REFRESH_FAILED`。V3 写入要求 `requireAcknowledgedWrite`，复制失败或调用已取消时抛出 `GENERIC_OPERATION_ARTIFACT_PROMOTE_ACK_UNKNOWN`，不能把旧版本记为本次已确认写入。

运行账号直连产物桶，IAM 限制正式键必须带匹配的 `artifact-privacy` 标签，且业务路径的删除与分片中止仅限于暂存键；租户隔离由应用层键生成校验、数据库约束和 RLS 共同保证。

## 3. 全版本擦除

个人产物清理端口（[personal-artifact-cleanup.store.ts](../../apps/api/src/durable-results/artifact/personal-artifact-cleanup.store.ts) 的 `eraseFinalObject`）按精确的 `PERSONAL_DATA` 最终键分页执行 `ListObjectVersions`（`MaxKeys=1000`），清除该键下的全部版本与删除标记：

1. **标签核对**：先逐版本读取标签，只要发现任一版本不是唯一的 `artifact-privacy=PERSONAL_DATA`，就整键拒绝并报 `PERSONAL_ARTIFACT_CLEANUP_STORE_UNAVAILABLE` 交由命令重试；读取时版本已消失按已删处理。
2. **安全删除顺序**：先删非当前版本，再删当前版本，最后删删除标记。这样可以避免删除当前版本时旧版本短暂复活可读；若删除标记下还压着对象版本，则先清对象版本再删标记。
3. **并发复查与时间片**：删完后再列一次，若并发续期又产生了新版本则继续清扫（最多 3 轮，仍不为空则交持久重试）。单次删除返回 204 但不带 `x-amz-version-id` 时，按版本号回读。`NoSuchVersion` 或 `NoSuchKey` 可确认已不存在。模糊的 404 还要核对存储桶，无法确认缺失或版本仍存在时转交重试。单次尝试时间预算 60 秒（`ERASE_TIME_BUDGET_MS`），超时后停发新请求，通过命令表重试和工作流退避重放接着清扫，避免活动超时卡死。
4. **回执与共享围栏**：命令回执只反映该命令所记版本的状态（删到为 `DELETED`，早已被清为 `ABSENT`，两者均代表确认不可读）。多主体指向同一摘要时，只有所有引用主体都已立墓碑才建清理命令（否则保持 `SHARED_OBJECT_STILL_REFERENCED`）；一旦清理命令建立，围栏拒绝任何新主体绑定。

清理专用账号通过 IAM `ForAllValues:StringLike` 与 `Null: false` 限制只能按完整内容寻址前缀列版本；整租户清理按数据库交接的精确键清扫全部版本，v1 共享键在仍有其他租户引用时予以保留。

## 4. 关键错误码

| 错误码 | 位置 | 含义 |
| --- | --- | --- |
| `GENERIC_OPERATION_ARTIFACT_OBJECT_MISSING` | `store.read` 遇到 NotFound | 对象已不存在，与合同或字节校验失败区分 |
| `GENERIC_OPERATION_ARTIFACT_RETENTION_REFRESH_FAILED` | 允许复用旧版本的续期失败 | 清单有效期可能长于底层对象 |
| `GENERIC_OPERATION_ARTIFACT_PROMOTE_ACK_UNKNOWN` | 要求写入回执却未确认成功 | 核对持久操作状态再恢复 |
