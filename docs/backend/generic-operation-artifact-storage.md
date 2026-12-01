# 通用操作产物的对象存储：寻址、复用、保留期与擦除

> 生命周期：`GUIDE`
> 生命周期依据：2026-10-14 产物对象 TTL 不随复用刷新的修复，2026-10-15 擦除改为按桶列出该键全部版本；设计权威仍是 [Execution Budget Authority 与大型结果耐久重放设计](../architecture/execution-budget-authority-artifact-replay-design.md)，本页只记录 as-built 的存储行为与运维边界

受管工具的大结果（页面抓取、渲染、HTTP 响应、制裁名单下载）不进数据库，而是作为**产物对象**写进专用 S3 桶（本机是 MinIO，桶 `GENERIC_OPERATION_ARTIFACT_S3_BUCKET`），数据库只存小清单（`generic_operation_artifact`）和闭合引用。本页说明对象怎样寻址、复用时发生什么、两套保留期如何对齐、擦除怎样找到每一个版本，以及哪些失败会留下什么痕迹。代码在 `apps/api/src/durable-results/artifact/`。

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
| 清单行 `expires_at` | 调用方（`generic-operation-artifact.execution.ts`）按工具策略的 `ttlSeconds` 从**本次写入时刻**起算 | PERSONAL_DATA 工具：1 天 |
| 桶生命周期 | `infra/minio/generic-operation-artifact-lifecycle.json`，按**当前版本的年龄**（LastModified）过期 | PERSONAL_DATA 1 天、CONFIDENTIAL_TENANT 7 天、PUBLIC_ORGANIZATION 30 天 |

MinIO 的实际删除时刻是 `LastModified + (Days + 1) 天` 向下取整到 UTC 午夜（`ExpectedExpiryTime`），HEAD/GET 会在 `x-amz-expiration` 头里公布这个时刻。第一次写入后，后来的清单复用同一个对象不会改变 LastModified，所以第一个写入者的到期一到，对象就没了，而更晚的清单行还在有效期内——2026-10-14 在 xin 上，空页面摘要 `e3b0c442…` 有 23 行清单，最晚到 10-14 16:36，对象在 10-14 00:00 已被删除。

现在 `promote` 接收 `retainUntil`（= 本次清单的 `expiresAt`，由 `GenericOperationArtifactService.persist` 传入），在复用分支按下表决定：

| 当前版本公布的生命周期到期 | 动作 |
| --- | --- |
| ≥ `retainUntil` | 原样复用，不动对象 |
| < `retainUntil`，或没有公布（没有规则命中、头不可读） | **把对象复制到自身**：`CopyObject`，`MetadataDirective: REPLACE` + `ContentType` + `TaggingDirective: REPLACE` + `ServerSideEncryption: AES256`，元数据、`ContentType` 与标签都取自**现有对象**（首写者的合同），这次清单的 schema/mediaType 不写上对象。S3 与 MinIO 把它记成一个**新的当前版本**，LastModified 为现在，生命周期从现在重新起算；旧版本变为 noncurrent，由 `NoncurrentVersionExpiration` 规则在 1/7/30 天后清掉 |

复制之后再 HEAD 一次，要求新版本与现有对象的合同**全等**（字节摘要、大小、隐私类、`ContentType`、结果 schema，`sameObjectContract`），任何一项漂移都按 `GENERIC_OPERATION_ARTIFACT_INVALID` 拒绝。返回的 `versionId` 是复制响应里的那个版本（而不是重新 HEAD 看到的当前版本），这样即使两次复用并发、各自复制了一次，每个结算记录的都是自己创建的版本。`persist` 在 `promote` 之后的 inspect 只核对 key、字节与隐私类（与 `sameStoredArtifact` 一致），不要求版本号相等。

- 复制失败（传输错误、权限）**不让这次操作失败**：对象本身已经校验过，`promote` 返回现有版本，并以固定码 `GENERIC_OPERATION_ARTIFACT_RETENTION_REFRESH_FAILED` 记一条告警（不含端点、key、凭据）。代价是这一行清单可能比对象多活最多一个生命周期日，重放时会按下面第 4 节的 `OBJECT_MISSING` 收口。
- 不传 `retainUntil` 的调用（只有测试和恢复路径）保持原有「纯复用」语义。
- 运行账号直连制品桶，可访问各租户的 v2 正式和暂存键、平台公开企业正式键及平台暂存键，以及固定 readiness 前缀。IAM 对正式键要求对应的 `artifact-privacy`，续期复制同样受约束。业务路径的删除和分片中止限于暂存键。运行账号在存储层覆盖所有租户，租户隔离由应用层基于 authority 生成并校验键，以及 SQL 约束和 RLS 共同保证。

## 3. 版本账本：结算怎样记录版本，擦除怎样找到它们

一个对象从此可能有多个 S3 版本（复用刷新、生命周期删除后同样的字节被再次写入）。在此之前，schema 里有两处假设「一个对象永远只有一个版本」：

1. `settle_tool_budget_artifact_manifest_with_receipt_v3` 拒绝任何与 `generic_operation_artifact_object.object_version_id` 不同的版本。生命周期把对象删掉后，同样字节的下一次写入就会以 `GENERIC_OPERATION_ARTIFACT_INVALID` 结算失败（xin 2026-10-14：173 个对象里有 126 个钉在桶里已不存在的版本上）。
2. 个人数据擦除只删钉住的那一个版本。而**按版本号删除当前版本会让上一个版本重新成为当前版本**（MinIO 实测，GET 仍可读），刷新过的对象擦除后旧字节仍在。

迁移 `20261014050000_generic_operation_artifact_object_version_ledger` 的处理：

- `generic_operation_artifact_object.object_version_id` 的含义改为「最近一次结算校验过的版本」；新表 `generic_operation_artifact_object_version`（对象键 + 版本号，append-only）记录每一个被结算记录过的版本，并从现有钉住的版本回填。
- `settle_tool_budget_artifact_manifest_with_receipt_v4` 取代 v3：预算、清单、expected facts、回执、主体绑定语义全是 v2 的；版本号改为「移动钉子 + 写入账本」（当前为 `record_generic_operation_artifact_object_version_v2`，以确切对象键记录版本且只有 SECURITY DEFINER 内部可调）。`PostgresBudgetStore.settleArtifactManifest` 只调用 v4，运行角色缺少访问 v2 或 v3 的权限。
- `enqueue_workspace_personal_artifact_cleanup_v1` 同签名重建：对象无其它在册主体引用时，为账本 ∪ 钉子里的**每个版本**各建一条清理命令（命令表的唯一键本来就是「请求 × 摘要 × 版本」）。`claim` 每次都会重跑 enqueue，所以首次入队后新出现的版本也会在下一次 claim 时得到命令；清理工作流每次活动处理一条命令，直到没有待处理命令为止。

### 3.1 擦除不依赖账本完整：按桶列出该键的全部版本（2026-10-15）

账本只能记录**结算落库了的**版本，而刷新复制在结算之前就生成了新的当前版本。只要这次结算没有落库，这个版本就不在账本里。已知路径：进程在复制与结算之间死掉；结算被 `enforce_personal_artifact_cleanup_binding_fence_v1` 以 `SUBJECT_TOMBSTONED` 拒绝并整体回滚（擦除进行中另一主体以同样字节复用）；复制 ACK 丢失（按 fail-open 当作复制失败、以旧版本结算，复制其实已落地）；复制后的 HEAD 报 `STORAGE_UNAVAILABLE` 或合同漂移。#647 时的擦除只删「账本 ∪ 钉子」里的版本，这些版本会留下来，被擦除主体的字节最长约 2 天仍可读。

现在擦除端口（`personal-artifact-cleanup.store.ts` 的 `eraseFinalObject`）每执行一条命令，都对该摘要派生的 PERSONAL_DATA 最终键做 `ListObjectVersions`（前缀就是这个精确键，`MaxKeys` 1000 分页，只取 `Key` 全等的条目），删掉桶里这个键的**全部版本与删除标记**，不管哪个版本进过账本：

1. 先读每个对象版本的标签，任何一个不是唯一的 `artifact-privacy=PERSONAL_DATA` 就整键拒绝、一个都不删（`PERSONAL_ARTIFACT_CLEANUP_STORE_UNAVAILABLE`，命令重试）；读标签时版本已不在（生命周期刚清掉）按已删除处理。
2. 删除顺序：**非当前版本 → 当前版本 → 删除标记**。按版本号删当前版本会让下一个版本变成当前版本（MinIO 实测）；先删非当前版本，当前版本始终不变直到最后一个被删，任何时刻都不会有旧版本「复活」可读，中途崩溃也只留下本来就可读的东西。删除标记压在对象版本上时，先删其下的对象版本，GET 全程 404，最后才删标记。
3. 删完再列一次；并发复制又生成了版本就再扫一轮，最多 3 轮仍不为空则本次失败、交给命令的持久重试（工作流退避重放）。
   - 删一个已经不在的版本（另一条请求在扫同一个共享摘要，或生命周期刚清掉）时，MinIO 回 204 且不带 `x-amz-version-id`（真实 MinIO 实测）。这不能当作删除成功：下一个要删的可能就是当前版本，万一那个旧版本其实还在，它就会复活。所以先按版本号读回那个版本：确认不在（`NoSuchVersion`）就继续，还在或读不准就本次失败、交给重试。
   - 每次尝试最多花 60 秒（`ERASE_TIME_BUDGET_MS`），超时后不再发新请求，本次失败、交给持久重试；下一次重新列出、接着删。请求数随该键版本数增长，而清理活动只跑一次、`startToCloseTimeout` 2 分钟，这样慢存储或版本很多的键走的是记录在命令表里的 RETRY（attempt 加一、写 `last_error_code`），而不是活动超时。
   - 工作流把活动的 `START_TO_CLOSE` 超时（典型是 Worker 在擦除中途死掉或卡住）与 `PERSONAL_ARTIFACT_CLEANUP_STORE_UNAVAILABLE` 同样按退避重放处理，不再让工作流失败。outbox 只启动这个工作流一次，失败会让命令停在 CLAIMED 无人接手；claim 会重新领取 CLAIMED 的命令，擦除本身幂等。
4. 回执：结果是这条命令所记版本的状态——擦除时在桶里找到它为 `DELETED`，已不在为 `ABSENT`。同一个键的第一条命令就会清空整个键，所以后续命令通常回 `ABSENT`；两种回执都表示「该版本确认已不在桶里」。账本与命令表只作审计与回执，不再决定删什么。

清理 principal 以完整内容寻址键列版本。v2 包含三类租户隐私键，v1 仅供已有主体擦除与整租户清理。IAM 用 `ForAllValues:StringLike` 校验每个 `s3:prefix`，并用 `Null: false` 要求提供前缀。整租户清理按数据库交接的精确键扫除所有版本，验证各版本的标签与该键的类别一致。v1 共享键还有其它租户清单引用时保留。清理账号的 readiness 按全零摘要列一个确切 v2 个人数据键。


共享对象：多个产物行指向同一摘要时，只有所有引用主体都已墓碑才会建清理命令（`SHARED_OBJECT_STILL_REFERENCED` 期间保持 HOLD）；一旦命令存在，围栏拒绝任何新主体绑定。擦除删掉对象后，其它行的重放在 `readVerified` 得到 `GENERIC_OPERATION_ARTIFACT_OBJECT_MISSING`，按第 4 节当作无法重放的操作处理，不读到任何残留字节。

旧预算执行链的剩余边界：清理命令全部完成之后，另一主体再次抓到同样字节可能走全新 `PutObject` 写入同一个键，而它的结算会因该摘要已有清理命令被围栏永久拒绝（这是 #647 之前就有的行为）。这个对象不属于已完成的擦除请求，也不会再被扫到，作为当前版本按年龄过期（PERSONAL_DATA 最长约 2 天）。

## 4. 错误码与痕迹

| 码 | 哪里 | 含义与调用方处理 |
| --- | --- | --- |
| `GENERIC_OPERATION_ARTIFACT_OBJECT_MISSING`（`GenericOperationArtifactError`） | `GenericOperationArtifactService.readVerified`：清单行在有效期内，`inspect` 却找不到对象 | 已结算的结果不可再现；与篡改（`…_INVALID`）区分开。重放路径（`GenericOperationArtifactExecution.replay`）记一行 `[artifact] <schema> replay failed for operation <id>: GenericOperationArtifactError:GENERIC_OPERATION_ARTIFACT_OBJECT_MISSING` 后原样抛出；ToolBroker 把它转成 `BudgetOperationReplayError`，发现 run 按「无法重放的操作」跳过该公司/查询并计数，**不发起第二次物理调用** |
| `GENERIC_OPERATION_ARTIFACT_OBJECT_MISSING`（`ArtifactStorageError`） | `store.read` 遇到 NotFound | 同上；以前混在 `…_INVALID` 里 |
| `GENERIC_OPERATION_ARTIFACT_RETENTION_REFRESH_FAILED`（告警） | `store.promote` 复用分支复制失败 | 操作继续；清单可能比对象活得久 |

`[artifact] … persist failed …` 的行格式不变；两种行都只带 schema、操作 id 和有界码，不带摘要或 key。

## 5. v2 切换与回退

1. 停止制品 API 写入和所有消费相关任务的 Worker。排空在途 promotion、`RESULT_UNKNOWN` 恢复和清理，并在检查直到新 writer 就绪的全过程维持写栅栏。记录旧镜像摘要、迁移前数据库备份以及原 IAM 和生命周期。
2. 用独立的只读盘点身份运行 `TMPDIR=/tmp pnpm --filter @global/api exec tsx scripts/check-artifact-v2-cutover.mts`。沿用制品桶的 endpoint、bucket、region 和 path style 配置。通过受管环境注入 `ARTIFACT_CUTOVER_S3_ACCESS_KEY`、`ARTIFACT_CUTOVER_S3_SECRET_KEY`（整桶 `s3:ListBucketVersions` 和 `s3:ListBucketMultipartUploads`）以及 `ARTIFACT_CUTOVER_DATABASE_URL`（可跨 RLS 只读所需表）。脚本只输出数量，统计每页的对象版本、删除标记和未完成分片，排除固定 readiness 路径下的 UUID 探针。数据库在同一个只读快照中统计未过期的非 v2 清单、未知布局键、未终结的预算操作、Discovery v3 在途操作与整租户清理，以及未完成的非 v2 恢复、promotion、擦除命令和清理检查点、已墓碑但尚未入队的 v1 个人制品。全部为零才继续。遇到非零、权限不足、归属未知或发现并发写入时保持停写，转为按租户复制迁移并重新审核盘点结果。
3. 保持写栅栏，运行新版 `minio-bootstrap` 并核对策略、桶版本化、SSE-S3 和生命周期。引导脚本还会拦截 `v1/sha256/`、`v1/final/` 和 `v1/staging/` 下的现存版本与删除标记。按[镜像迁移手册](https://github.com/mlhjyx/global-backend/blob/c96815c768d8ea469f465acfc16abc1693d4923f/docs/backend/compose-project-migration.md)应用新镜像携带的迁移并切 API 与 Worker。新版 readiness 检查生命周期、桶版本化、加密配置与探针写读删。全部就绪后解除写栅栏。切换前的旧格式制品记录按产品负责人 2026-11-30 的决定保留为只读历史，不删不改，旧键约束保持 `NOT VALID`，见 [CON-DATA-001](../governance/conflict-register.md#113-当前数据隔离差异)。
4. 回退时先恢复写栅栏。切换前可直接继续运行上一版本；应用数据库迁移后，旧镜像会因 `MIGRATION_REVISION_MISMATCH` 拒绝启动。旧代码按 v1 计算键和校验清单，遇到 v2 行会失败。若新 writer 尚未写入 v2 且切换后没有须保留的新事务，可在恢复获批后使用迁移前备份、上一版 IAM 和生命周期以及旧镜像。已有 v2 或切换后须保留的事务时，先盘点并评审凭据、元数据和对象的回退处置，再选择前向修复或受控恢复。

制品专用桶以 `artifact-stage=staging` 保持暂存 1 天，以 `artifact-privacy` 保持正式版本 1/7/30 天。MinIO 的分片写入和完成请求共用 `PutObject` 权限，因此账号策略允许暂存请求省略标签。缺标签的租户暂存由 `ws/` 的 30 天规则回收，取正式对象最长的 30 天期限，保留正式版本原有的 1/7/30 天规则。缺标签的平台暂存由专用前缀的 1 天规则回收。两条兜底都覆盖当前版本和旧版本。删除标记用 `ws/`、`platform/generic-operation-results/v2/` 与独立的 readiness 前缀回收。保留精确的 `generic-operation-results/v1/readiness/`，避免在换镜像时同时迁移探针。探针权限只能对该前缀读写、列版本和删除。

S3 的未完成分片规则只支持前缀条件，各租户暂存键没有独立于正式对象的公共前缀。本项目固定 MinIO 版本通过服务端的 stale-upload 清扫回收未完成上传，默认保留 24 小时、每 6 小时检查。单次上传失败由应用主动中止分片；启动前盘点覆盖崩溃遗留的未完成上传。采用兼容 S3 生命周期分片规则的后端时，规则可使用本专用桶的 `ws/` 与 `platform/generic-operation-results/v2/` 前缀。对象或删除标记的到期仍由各自规则处理。

## 6. 没有采用的方案

按库里每个对象所有行的最晚 `expires_at` 清理、放弃桶生命周期的按年龄过期（任务里的方案 B）更贴近设计文档「对象回收必须等所有引用过期」的原意，但需要新的跨工作区特权清扫任务与调度决定、改桶生命周期并与 readiness 期望同步切换，部署耦合大；当前用量（只有 PERSONAL_DATA 的 1 天工具）下，复用时按需刷新一次（每个对象每天至多一次复制）就能让对象活过最晚的清单行。如果日后出现长 TTL 类或刷新带来的版本数成为负担，再评估方案 B。
