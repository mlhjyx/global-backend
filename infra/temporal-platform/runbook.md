# 客户 Temporal 运维手册

本目录定义托管态客户工作流使用的原生 Temporal 服务（`global-temporal-platform`）。API 负责下发工作流，客户 Temporal Worker 负责取活执行；开发快速通道用的 `global-temporal-dev` 是独立的轻量容器，与本服务隔离（见 [开发快速通道](../../docs/backend/dev-fast-lane.md)）。

## 服务结构、命名空间与机器身份

- **网络与回环入口**：[compose.yml](compose.yml) 将 Temporal 服务端和它专用的 PostgreSQL 放在内部隔离网络中，两者都不直接暴露宿主机端口。宿主机网络模式的后端容器通过 `temporal-platform-ingress`（固定摘要的 HAProxy 容器，只读挂载 [ingress/haproxy.cfg](ingress/haproxy.cfg)）访问 `127.0.0.1:17233`（端口可通过 `TEMPORAL_PLATFORM_HOST_PORT` 调整）。HAProxy 只做纯 TCP 转发，不持证书和令牌，TLS 与 JWT 校验在 Temporal 端完成。
- **节点内部通信**：Temporal 内部节点通信（如 `internal-frontend:7236`）使用独立的双向 TLS 证书和 CA，仅服务端容器挂载。
- **命名空间合同**：客户工作流运行在 `default` 命名空间。[namespace-contract.mjs](namespace-contract.mjs) 要求 `default` 为已注册本地命名空间、保留期严格 7 天、数据标记为空且描述不含非租户声明，发生漂移时报 `TEMPORAL_CUSTOMER_NAMESPACE_DRIFT` 且绝不自动改写。当前 [provision-core.sh](provision-core.sh) 在执行初始化时仍会按既有合同依次核对历史 `platform-automation` 与 `default` 两个命名空间。
- **角色与令牌**：角色映射见 [roles.json](roles.json)，客户 Worker 持有 `default:worker`（配合 Temporal 1.31.2 轮询所需权限），API 客户端持有 `default:read` 与 `default:write`。机器令牌由 `gain-saas` 经 mTLS 启动通道签发，Temporal 通过 SaaS 的运行时 JWKS 验签（与引擎 API 验用户身份的 JWKS 相互独立）。运维初始化使用的管理员令牌为短时令牌（20 分钟），由宿主 `r4-pki token admin` 按需签发，绝不放进业务容器。
- **后端接线配置**：引擎端通过 [temporal-config.ts](../../apps/api/src/temporal/temporal-config.ts) 读取目标地址、命名空间、TLS 服务名和 CA 路径。

## 原生镜像发布与部署

- **镜像锁定**：基础组件与 HAProxy 入口镜像的精确多架构摘要锁定在 [images.lock.json](images.lock.json)，升级组件需重新核对摘要并走评审，不使用浮动标签。
- **手动发布原生镜像**：[publish-temporal-platform-image.yml](../../.github/workflows/publish-temporal-platform-image.yml) 仅支持从 `main` 手动触发，使用仓库根作为构建上下文编译 `infra/temporal-platform/server/Dockerfile`，校验原生 ELF、源提交摘要和 CycloneDX SBOM，推送到 `ghcr.io/mlhjyx/global-temporal-platform` 并写入 GitHub registry provenance。
- **部署准入与初始化**：宿主机使用 [compose.yml](compose.yml) 叠加 [compose.native.yml](compose.native.yml)，绑定非密钥变量 `TEMPORAL_PLATFORM_NATIVE_IMAGE`、`TEMPORAL_PLATFORM_NATIVE_SOURCE_SHA` 及部署声明，连同服务端/客户端只读密钥目录运行 [provision.sh](provision.sh)。脚本会先在本地校验 Compose 渲染结果和镜像内容，再通过 `gh attestation verify` 核验 registry provenance，通过后才调用 [provision-core.sh](provision-core.sh) 初始化数据库 schema 与命名空间。

注意：渲染出来的 Compose JSON 含部署密钥，必须放在 `0600` 临时文件里并在退出时清理，切勿打印到终端、日志或提交入库。

## 宿主操作与核验

在宿主机（xin）上操作本服务前先读 `/global/local-config/RUNBOOK.md` §4，固定使用 `DOCKER_CONTEXT=default` 和 `/global/local-config/global/temporal-platform.sh`（镜像钉在 `local-config/global/temporal-platform.env`，编排来自对应源提交的发布工作树）。

变更或初始化后按顺序核验：

1. **回环 TLS 与 ALPN**：确认 `127.0.0.1:17233` 握手返回 Temporal 前端证书、`Verify return code: 0 (ok)` 且协商 `ALPN protocol: h2`，无令牌请求被鉴权拒绝。
2. **集群证明同步**：如果更换了镜像或 Compose/ingress 配置，按 provision 产出的 `temporal-platform-cluster-proof.json` 同步后端环境中的 `TEMPORAL_CLUSTER_PROOF_DIGEST` 并重建受影响的后端容器。
3. **端到端就绪**：检查 `gctl health` 与 API `/api/v1/health/ready` 的 Temporal、Worker 租约状态，再通过经授权的客户工作流执行确认实际联通。
