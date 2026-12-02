# 客户 Temporal 运维

本目录维护托管客户工作流使用的原生 Temporal 服务。客户 API 下发工作流，客户 Worker 取活；两者通过 TLS 和 SaaS 签发的机器 JWT 访问命名空间。源码快速通道的 `global-temporal-dev` 是独立开发实例，参见 [开发快速通道](../../docs/backend/dev-fast-lane.md)。

## 服务和身份

- [客户命名空间合同](namespace-contract.mjs)要求 `default` 为已注册的本地命名空间，保留 7 天，数据标记为空。发生漂移时返回 `TEMPORAL_CUSTOMER_NAMESPACE_DRIFT`，部署脚本不会自动改写已有命名空间。
- [角色合同](roles.json)区分客户 Worker（`default:worker`）和 API 客户端（`default:read`、`default:write`）。SaaS 通过独立的 mTLS 启动通道签发机器令牌。Temporal 从 SaaS 的运行时 JWKS 校验令牌，用户身份 JWKS 单独用于引擎 API。
- [Compose 配置](compose.yml)把 Temporal 和其 PostgreSQL 放在专用网络。宿主通过 `temporal-platform-ingress` 的 `127.0.0.1:17233` 接入（端口可配置）。[HAProxy](ingress/haproxy.cfg)只转发 TCP，TLS 和 JWT 在 Temporal 端校验。Temporal 服务的内部连接使用独立的双向 TLS 身份。
- 引擎端 [Temporal 配置](../../apps/api/src/temporal/temporal-config.ts)解析客户地址、命名空间、TLS 服务名和 CA，托管运行应使用与部署一致的配置。

## Native publication and retained overlay

[发布工作流](../../.github/workflows/publish-temporal-platform-image.yml)由授权人员从 `main` 手动触发，发布到 `ghcr.io/mlhjyx/global-temporal-platform`。它检查原生二进制、镜像内合同、源提交与制品清单，发布固定镜像摘要和来源证明。每个节点的基础镜像版本和摘要见 [镜像锁](images.lock.json)。

宿主使用 [原生覆盖](compose.native.yml)，部署配置绑定 `TEMPORAL_PLATFORM_NATIVE_IMAGE` 和 `TEMPORAL_PLATFORM_NATIVE_SOURCE_SHA`。由 [provision.sh](provision.sh)核对镜像和源提交的来源证明，再用 [provision-core.sh](provision-core.sh)准备数据库 schema 和命名空间。已存在的数据卷和命名空间是持久运行状态，迁移和恢复须按工作区 RUNBOOK 执行。

## 宿主读回

在 xin，起停和命名空间准备使用工作区 RUNBOOK 的 Temporal 章节和 `/global/local-config/global/temporal-platform.sh`，Docker context 使用 `default`。检查源提交、运行镜像摘要、回环入口、命名空间、SaaS JWKS 和 API/Worker 的就绪状态。完整客户链路还需一次经授权的工作流执行与业务读回。

准备命名空间会触及运行环境。渲染运行配置时避免向终端、日志、附件或仓库输出凭据。
