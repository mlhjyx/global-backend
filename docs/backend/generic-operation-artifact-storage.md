# 通用操作产物的对象存储：寻址、复用、保留期与擦除

> 生命周期：`GUIDE`

受管工具的大结果（页面抓取、渲染、HTTP 响应、制裁名单下载）不进数据库，而是作为**产物对象**写进专用 S3 桶（本机是 MinIO，桶 `GENERIC_OPERATION_ARTIFACT_S3_BUCKET`），数据库只存小清单（`generic_operation_artifact`）和闭合引用。本页说明对象怎样寻址、复用时发生什么、两套保留期如何对齐、擦除怎样找到每一个版本，以及哪些失败会留下什么痕迹。实现见 [产物存储](../../apps/api/src/durable-results/artifact/)。

## 1. 寻址与复用

- 租户正式键为 `ws/<workspace_id>/generic-operation-results/v2/final/<privacy-path>/sha256/<前两位>/<sha256>`，三类隐私均以租户根隔离。平台只允许 `PUBLIC_ORGANIZATION`，其正式键为 `platform/generic-operation-results/v2/final/public-organization/sha256/<前两位>/<sha256>`。同一作用域、隐私类和摘要才可复用。清单和恢复记录使用数据库绑定的确切键。
- 暂存键在同一作用域根下，以 `generic-operation-results/v2/staging/<artifactId>` 结尾并带 `artifact-stage=staging`。暂存经字节校验后用 `PutObject … IfNoneMatch: *` 写正式键；正式版本带五项固定元数据、唯一的 `artifact-privacy` 标签和 SSE-S3。代码见 `artifact-key.ts` 和 `generic-operation-artifact.object-contract.ts`。
- v1 布局包含中段 `ws/` 的个人数据键。普通读取与已过期同样失败，复用、续期和恢复拒绝 v1，旧清单与版本行保持不可变。按人擦除和整租户清理可按持久记录中的精确旧键执行。
- 最终 key 已存在时走**复用分支**：只要求字节摘要、大小与隐私类相同（`sameArtifact`，#644），再把现有对象的字节流式读回校验一遍，然后才把它当作这次操作的结果。结果 schema 与 media type 不参与复用判定：对象自己的元数据与 `ContentType` 保留**首写者的合同**，每个清单各自记录自己的 `resultSchema`/`mediaType`，物化器只读清单。所以空的 HEAD 探测（`http-get/v1`、`text/plain`）可以复用空抓取（`crawl4ai-fetch/v1`、`text/markdown`）写下的同一个空对象。
- 复用**从不改写对象的合同**。下面第 2 节的刷新复制会写对象，但写回的元数据、`ContentType` 与标签全部取自现有对象，而不是这次清单。

## 2. 两套保留期，以及复用时的刷新

产物有两个到期时间，而且它们原本互不知道对方：

| 时钟 | 谁定 | 值 |
| --- | --- | --- |
| 清单行 `expires_at` | 调用方（`discovery-v3-artifact.execution.ts`）按工具策略的 `ttlSeconds` 从**本次写入时刻**起算 | PERSONAL_DATA 工具：1 天 |
| 桶生命周期 | `infra/minio/generic-operation-artifact-lifecycle.json`，按**当前版本的年龄**（LastModified）过期 | PERSONAL_DATA 1 天、CONFIDENTIAL_TENANT 7 天、PUBLIC_ORGANIZATION 30 天 |

MinIO 的实际删除时刻是 `LastModified + (Days + 1) 天` 向下取整到 UTC 午夜（`ExpectedExpiryTime`），HEAD/GET 会在 `x-amz-expiration` 头里公布这个时刻。第一次写入后，后来的清单复用同一个对象不会改变 LastModified，所以第一个写入者的到期一到，对象就没了，而更晚的清单行还在有效期内——2026-10-14 在 xin 上，空页面摘要 `e3b0c442…` 有 23 行清单，最晚到 10-14 16:36，对象在 10-14 00:00 已被删除。

现在 `promote` 接收 `retainUntil`（= 本次清单的 `expiresAt`，由 `DiscoveryV3ArtifactExecution` 传入），在复用分支按下表决定：

| 当前版本公布的生命周期到期 | 动作 |
| --- | --- |
| ≥ `retainUntil` | 原样复用，不动对象 |
| < `retainUntil`，或没有公布（没有规则命中、头不可读） | **把对象复制到自身**：`CopyObject`，`MetadataDirective: REPLACE` + `ContentType` + `TaggingDirective: REPLACE` + `ServerSideEncryption: AES256`，元数据、`ContentType` 与标签都取自**现有对象**（首写者的合同），这次清单的 schema/mediaType 不写上对象。S3 与 MinIO 把它记成一个**新的当前版本**，LastModified 为现在，生命周期从现在重新起算；旧版本变为 noncurrent，由 `NoncurrentVersionExpiration` 规则在 1/7/30 天后清掉 |

复制之后再 HEAD 一次，要求新版本与现有对象的合同**全等**（字节摘要、大小、隐私类、`ContentType`、结果 schema，`sameObjectContract`），任何一项漂移都按 `GENERIC_OPERATION_ARTIFACT_INVALID` 拒绝。返回的 `versionId` 是复制响应里的那个版本（而不是重新 HEAD 看到的当前版本），两次复用并发复制时，每次返回各自创建的版本。

- 复制失败（传输错误、权限）**不让这次操作失败**：对象本身已经校验过，`promote` 返回现有版本，并以固定码 `GENERIC_OPERATION_ARTIFACT_RETENTION_REFRESH_FAILED` 记一条告警（不含端点、key、凭据）。代价是这一行清单可能比对象多活最多一个生命周期日，重放时会按下面第 4 节的 `OBJECT_MISSING` 收口。
- 不传 `retainUntil` 的调用（如恢复路径）保持原有「纯复用」语义。
- 运行账号直连制品桶，可访问各租户的 v2 正式和暂存键、平台公开企业正式键及平台暂存键，以及固定 readiness 前缀。IAM 对正式键要求对应的 `artifact-privacy`，续期复制同样受约束。业务路径的删除和分片中止限于暂存键。运行账号在存储层覆盖所有租户，租户隔离由应用层基于 authority 生成并校验键，以及 SQL 约束和 RLS 共同保证。

## 3. 擦除对象的所有版本

擦除端口（`personal-artifact-cleanup.store.ts` 的 `eraseFinalObject`）每执行一条命令，都对该摘要派生的 PERSONAL_DATA 最终键做 `ListObjectVersions`（前缀就是这个精确键，`MaxKeys` 1000 分页，只取 `Key` 全等的条目），删掉桶里这个键的**全部版本与删除标记**，不管哪个版本进过账本：

1. 先读每个对象版本的标签，任何一个不是唯一的 `artifact-privacy=PERSONAL_DATA` 就整键拒绝、一个都不删（`PERSONAL_ARTIFACT_CLEANUP_STORE_UNAVAILABLE`，命令重试）；读标签时版本已不在（生命周期刚清掉）按已删除处理。
2. 删除顺序：**非当前版本 → 当前版本 → 删除标记**。按版本号删当前版本会让下一个版本变成当前版本（MinIO 实测）；先删非当前版本，当前版本始终不变直到最后一个被删，任何时刻都不会有旧版本「复活」可读，中途崩溃也只留下本来就可读的东西。删除标记压在对象版本上时，先删其下的对象版本，GET 全程 404，最后才删标记。
3. 删完再列一次；并发复制又生成了版本就再扫一轮，最多 3 轮仍不为空则本次失败、交给命令的持久重试（工作流退避重放）。
   - 删一个已经不在的版本（另一条请求在扫同一个共享摘要，或生命周期刚清掉）时，MinIO 回 204 且不带 `x-amz-version-id`（真实 MinIO 实测）。这不能当作删除成功：下一个要删的可能就是当前版本，万一那个旧版本其实还在，它就会复活。所以先按版本号读回那个版本：确认不在（`NoSuchVersion`）就继续，还在或读不准就本次失败、交给重试。
   - 每次尝试最多花 60 秒（`ERASE_TIME_BUDGET_MS`），超时后不再发新请求，本次失败、交给持久重试；下一次重新列出、接着删。请求数随该键版本数增长，而清理活动只跑一次、`startToCloseTimeout` 2 分钟，这样慢存储或版本很多的键走的是记录在命令表里的 RETRY（attempt 加一、写 `last_error_code`），而不是活动超时。
   - 工作流把活动的 `START_TO_CLOSE` 超时（典型是 Worker 在擦除中途死掉或卡住）与 `PERSONAL_ARTIFACT_CLEANUP_STORE_UNAVAILABLE` 同样按退避重放处理，不再让工作流失败。outbox 只启动这个工作流一次，失败会让命令停在 CLAIMED 无人接手；claim 会重新领取 CLAIMED 的命令，擦除本身幂等。
4. 回执：结果是这条命令所记版本的状态——擦除时在桶里找到它为 `DELETED`，已不在为 `ABSENT`。同一个键的第一条命令就会清空整个键，所以后续命令通常回 `ABSENT`；两种回执都表示「该版本确认已不在桶里」。账本与命令表只作审计与回执，不再决定删什么。

清理 principal 以完整内容寻址键列版本。v2 包含三类租户隐私键，v1 仅供已有主体擦除与整租户清理。IAM 用 `ForAllValues:StringLike` 校验每个 `s3:prefix`，并用 `Null: false` 要求提供前缀。整租户清理按数据库交接的精确键扫除所有版本，验证各版本的标签与该键的类别一致。v1 共享键还有其它租户清单引用时保留。清理账号的 readiness 按全零摘要列一个确切 v2 个人数据键。


共享对象：多个产物行指向同一摘要时，只有所有引用主体都已墓碑才会建清理命令（`SHARED_OBJECT_STILL_REFERENCED` 期间保持 HOLD）；一旦命令存在，围栏拒绝任何新主体绑定。擦除后的对象无法再从存储读取。

## 4. 错误码与痕迹

| 码 | 哪里 | 含义与调用方处理 |
| --- | --- | --- |
| `GENERIC_OPERATION_ARTIFACT_OBJECT_MISSING` | `store.read` 遇到 NotFound | 对象已不可读，与对象合同或字节校验失败区分 |
| `GENERIC_OPERATION_ARTIFACT_RETENTION_REFRESH_FAILED`（告警） | `store.promote` 复用分支复制失败 | 操作继续；清单可能比对象活得久 |
