---
date: 2026-11-29
pr:
title: "feat(ops): 上线外部供应商余额红灯巡检端点与人民币网关实耗对账及钱包就绪评估"
---

- 起因：Wave 4 I5 要求建立外部数据源余额与 402/429/熔断主动红灯巡检面板，同时把三账费用对账接口升级为全量人民币（¥）口径、接入可选的 `new-api` 真实网关消费对账（>15% 漂移告警）及预充值积分钱包切换就绪检查，避免供应商耗尽停摆或账实偏差影响商业化切换。
- 改动：
  - `apps/api/src/common/cny-currency.ts`：新增可配置汇率（`CNY_PER_USD`，默认 `7.3`）的人民币（¥）换算与格式化工具，全链路对外文案统一人民币口径。
  - `apps/api/src/ops/`（`provider-health.types.ts`、`provider-health-probes.ts`、`provider-health-evaluator.ts`、`provider-health-cache.ts`、`provider-health-sweep.service.ts`、`provider-health.controller.ts`、`ops.module.ts`）：落地只读、单路 5 秒有界超时、64 KiB 响应上限、严格零密钥与零 PII 泄露的外部供应商余额与存活探针（MillionVerifier `/api/v3/credits`、Emailable `/v1/account`、Prospeo `/account-information`、New API `/v1/models`、Crawl4AI `/health`），聚合 `data_provider` 熔断态、`sanctions_source` 刷新健康与近 24 小时 `402/429/5xx/circuit_open` 遥测，计算红黄绿灯及备源切流建议，支持非阻塞每小时周期巡检（内存 + 可选 Redis 缓存、`OnModuleDestroy` 定时器清理）与运营鉴权接口 `GET /api/v1/ops/provider-health`（`ops:read`）和 `POST /api/v1/ops/provider-health/refresh`（`ops:write`）。
  - `apps/api/src/measurement/`（`gateway-spend-reconciliation.port.ts`、`billing-reconciliation.ts`、`measurement.module.ts`、`measurement.controller.ts`）：在保持既有微美元（microusd）字段 100% 向后兼容的前提下，为 `GET /api/v1/metrics/billing-reconciliation` 补齐全部人民币（¥）汇总与明细字段、基于纯端口抽象的可选 `new-api` 只读消费对账适配器（未配置优雅降级 `unconfigured`，实耗偏差 >15% 触发 `driftAlert`）以及预充值积分钱包切换就绪评估块（`walletReadiness`，汇总钱包模式、硬技术熔断阀人民币上限、超 2 小时未结算 `RESERVED` 计数与阻塞项）。
  - `apps/api/src/app.module.ts`、`apps/api/src/auth/controller-authz.spec.ts`、`docs/governance/ci-baselines/g16-module-boundaries.json`：注册 `OpsModule`、把 `ProviderHealthController` 纳入全局控制器授权拓扑守卫回归测试并更新 G16 模块边界基线。
- 测试：完成人民币工具、探针（正常/402/429/5xx/超时/畸形/零密钥与零 PII 泄露）、巡检服务（红黄绿灯/制裁源/备源切流/缓存合并/生命周期清理/参数校验）、控制器授权元数据、网关对账适配器与三账对账服务全量单测；通过 `tsc --noEmit`、ESLint、Vitest、G9/G15/G16/G17、`execution-authority-policy`、`governance:verify`、`docs:verify`、`code-intelligence:check`、`contracts:lint` 与 `gitleaks` 校验。
- 未做：零 Prisma 数据库迁移；不自动开启 `WALLET_BILLING_ENABLED`，待运营审批与独立发布窗口切换；未对真实生产外部供应商发起实时付费调用。
