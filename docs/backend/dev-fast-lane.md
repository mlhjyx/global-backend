# 开发快速通道（单工作空间源码 Worker）

托管态 API 与客户 Worker 要求运行同一份带构建证明的 OCI 镜像。在 `development` 模式下，如果改动了获客活动或工作流代码、不想每次都重新发镜像再切换，可以用开发快速通道，只把**一个指定测试工作空间**的三条命令路由到本机源码构建的 Worker 上跑。其余所有工作空间、全部 HTTP 写入、readiness 和 Outbox Relay 仍由托管态镜像承担。

在 `test`、`pilot`、`production` 模式下，只要出现任意一个快速通道环境变量，进程启动就会直接拒绝（`DEV_FAST_LANE_FORBIDDEN_OUTSIDE_DEVELOPMENT`）。测试工作空间的 UUID 不要写入仓库。

## 路由范围与隔离边界

实现位于 [dev-fast-lane.ts](../../apps/api/src/runtime/dev-fast-lane.ts) 与 [dev-fast-lane-worker.ts](../../apps/api/src/temporal/dev-fast-lane-worker.ts)：

- **只路由三条命令**：托管态 API 的 Outbox Relay 仅把目标工作空间的 `CompanyProfileCreated`、`DiscoveryRunRequested`、`QualifyRequested` 发到本机开发 Temporal（`global-temporal-dev`，回环明文地址）上的 `understanding-dev-fast-lane-<workspaceId>` 队列，并附带执行超时（理解与资格判定 30 分钟，发现 run 215 分钟）。其余命令和其他工作空间仍走原生 Temporal 的 `understanding` 队列。
- **不改托管状态**：源码车道 Worker 不写 `runtime_process_lease`、不持属主数据库连接、不跑平台目录 seed、不拿机器令牌、也不注册擦除活动；API readiness 仍只认托管态 Worker。
- **不覆盖的范围**：改动 API 写入的命令 payload、Relay 分派参数、`event-registry.ts`，或 API 进程内同步执行的接口（如 ICP 生成、查询计划、联系人补强/核验），仍需要走镜像发布或源码 API 调试。
- **readiness 提示**：通道打开后，`/api/v1/health/ready` 会多出 `capabilities.dev_fast_lane = { status: "not_proven", code: "DEV_FAST_LANE_UNATTESTED_ROUTING" }`，它不影响整体就绪状态和客户写入准入。快速通道跑出的结果仅用于开发验证，不替代正式镜像的部署验收。

## 环境变量

| 变量 | 读取方 | 取值要求 |
| --- | --- | --- |
| `RUNTIME_DEV_FAST_LANE_WORKSPACE_ID` | API、车道 Worker | 留空关闭；启用时必须是单个小写规范 UUID |
| `RUNTIME_DEV_FAST_LANE_TEMPORAL_ADDRESS` | API、车道 Worker | 开发 Temporal 回环地址（`127.0.0.1:<端口>`、`localhost:<端口>` 或 `[::1]:<端口>`） |
| `RUNTIME_DEV_FAST_LANE_SCHEMA_DIGEST` | 车道 Worker | 原样复制托管 API `/api/v1/health/build` 返回的 `schema_digest` |

[infra/backend-runtime.compose.yml](../../infra/backend-runtime.compose.yml) 只把前两个变量传给 `api` 服务，客户 Worker 不接收它们。车道 Worker 启动时必须显式带有 `APP_ENVIRONMENT=development` 和 `NODE_ENV=production`。

## 启用步骤

### 1. 准备与运行镜像同基线的工作树

从托管镜像的源提交（`/api/v1/health/build` 中的 `build_sha`）切出工作树并叠加要试的改动，不要直接基于带新迁移或新 schema 的 `main`（否则车道 Worker 会因 `MIGRATION_REVISION_MISMATCH` 或 `SCHEMA_DIGEST_MISMATCH` 拒绝取活）。

在工作树根目录按 [本地起步](../../README.md#本地起步) 安装依赖、构建 `@global/contracts`、生成 Prisma Client 并构建 `@global/api`。不要在 `apps/api/dist` 下放 `build-attestation.json`，也不要设置 `RUNTIME_IMAGE_REFERENCE`。

### 2. 先启动源码车道 Worker

先确认本机开发 Temporal（`global-temporal-dev`）可达且 `default` 命名空间存在。准备一份独立 0600 权限的环境文件（不提交进仓库）：复用托管态 Worker 的业务配置（将容器内路径改为宿主路径），并删掉 `DATABASE_URL`、`RUNTIME_WORKER_LEASE_DATABASE_URL`、`MACHINE_BOOTSTRAP_*`、`TEMPORAL_MACHINE_*`、`TEMPORAL_ADDRESS`、`TEMPORAL_TLS_*`、`GENERIC_OPERATION_ARTIFACT_CLEANUP_S3_*`、`RUNTIME_IMAGE_REFERENCE`，补齐上面三个 `RUNTIME_DEV_FAST_LANE_*` 变量。

用 `DOTENV_CONFIG_PATH` 启动，避免用 shell `source` 导入含 JSON 或特殊字符的 env 文件（需要 Node 启动期读取的如 `NODE_EXTRA_CA_CERTS` 单独在命令行前置）：

```bash
DOTENV_CONFIG_PATH=/path/to/fast-lane.env node apps/api/dist/temporal/worker.js
```

看到日志打印 `[worker] dev fast lane worker up on task queue 'understanding-dev-fast-lane-...'` 且记录下 PID 后，再继续下一步。

### 3. 打开 API 路由（先排空）

路由在 Relay 投递时决定。切换前先确认以下三项计数均为 0（注意 `outbox_event` 和 `discovery_run` 开了 FORCE RLS，查库须在同一事务里先 `set_config`）：

```sql
BEGIN;
SELECT set_config('app.current_workspace_id', '<ws>', true);
SELECT count(*) FROM outbox_event
 WHERE workspace_id = '<ws>' AND published_at IS NULL AND parked_at IS NULL
   AND event_type IN ('CompanyProfileCreated', 'DiscoveryRunRequested', 'QualifyRequested');
SELECT count(*) FROM discovery_run WHERE workspace_id = '<ws>' AND status = 'RUNNING';
COMMIT;
```

```bash
docker exec global-temporal-dev /temporal workflow count --address 127.0.0.1:7233 --namespace default \
  --query "TaskQueue='understanding-dev-fast-lane-<ws>' AND ExecutionStatus='Running'"
```

确认三项归零后，在宿主托管 runtime 的 Compose 插值环境中填入 `RUNTIME_DEV_FAST_LANE_WORKSPACE_ID` 与 `RUNTIME_DEV_FAST_LANE_TEMPORAL_ADDRESS`，只重建 `api` 容器（不动 `worker`），核对 `/api/v1/health/ready` 仍就绪且出现 `capabilities.dev_fast_lane`。

## 迭代与关闭

- **改代码迭代**：先确认上面的三项在途计数归零。只改 Activity 时按 PID 发 `SIGTERM` 停车道 Worker、重新 build 后启动；改 Workflow 逻辑时需先排空在途工作流或使用 `patched()` 保持重放确定性。
- **关闭通道**：等在途车道工作流排空后，从 Compose 插值环境移除两个变量并重建 `api` 容器，核对 `/api/v1/health/ready` 不再包含 `capabilities.dev_fast_lane`，再按 PID 停掉源码车道 Worker（不要用命令行关键字 `pkill`，宿主机网络模式下托管容器里的 `node` 进程也会被匹配到）。
- **处理中断残留**：未收尾的 `discovery_run` 需确认无在跑工作流后由运维标为 `FAILED`；资格判定可在关通道后重调 `POST /api/v1/icps/{icpId}/qualify`；入驻理解可查公司状态后通过 `POST /api/v1/companies/{companyId}/understanding/retry` 补跑。
- **换后端镜像前必须先关闭通道**：`gctl switch-backend` 会核对切换前后的 readiness 字段一致性，通道状态变化会导致校验失败。
