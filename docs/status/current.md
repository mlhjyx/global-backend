# Backend 当前系统

Backend 负责买家发现、资格判断和联系人处理，交付不可变 `LeadQualifiedPackage` 和事件。SaaS 负责用户身份、产品界面、Campaign、触达、商机和钱包。Backend 验证 SaaS 签发的身份。见 [产品范围](../product-scope.md) 与 [当前架构](../architecture/current.md)。

Site Builder 按环境开关加载，使用固定 Temporal DAG 和 Astro 静态渲染。非运行时模型候选合同为 `site-builder-model-candidate-baseline/2026-08-07-v3`，详见 [模型候选基线](../site-builder/model-candidate-baseline.md)。运行任务路由以源码和环境配置为准。

## 运行与身份

运行时：xin 的 API / Worker / platform Worker 的运行镜像以 `local-config/global/runtime.compose.env` 的 `GLOBAL_BACKEND_IMAGE` 为准，本页不复写瞬时 digest 或主干 SHA；历史切换归档见 `_archive/backend-runtime-switch-*`。获客模型与任务级路由**一律以代码真值 `apps/api/src/model-gateway/task-registry.ts` 与 `apps/api/src/ai-tasks/judge-model-routing.ts` 为准**（注意：`judge-model-routing.ts` 已在启动阶段硬禁将 `discovery.qualify_fit` 路由至 `gemini-3.8-flash`，切勿按旧记录配置该覆盖，否则进程拒绝启动）。

身份分工（2026-11-02 核实）：产品登录/身份与 **R4 平台权威**都在 **gain-saas**——`AUTH_ISSUER`/`AUTH_JWKS_URI` = `https://127.0.0.1:18446`；机器 token / capability / Temporal 运行时 JWKS 指向 gain-saas mTLS 端点 `https://172.20.0.1:18447/…`；GrowthOS 九容器已于 2026-10-31 退役（卷保留作回退）。`CAPABILITY_MACHINE_ISSUER`/`TEMPORAL_MACHINE_ISSUER`/`PLATFORM_TECHNICAL_QUOTE_AUTH_ISSUER` 的字符串仍写作 `…:18444/…` 是**故意**的：引擎逐字节比对 `iss`，gain-saas 按同一字符串签发。
