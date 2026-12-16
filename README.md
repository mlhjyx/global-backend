# GainOS 获客引擎

**给定卖家的产品和目标市场，哪些企业值得销售跟进？** 引擎负责找出候选买家，说明推荐依据和不确定之处，提供经过核对的联系路径。销售在 [GainOS SaaS](https://github.com/mlhjyx/gain-saas) 中审阅、采纳并跟进。

[产品范围](docs/product-scope.md) · [系统架构](docs/architecture/current.md) · [接口与事件](packages/contracts/INTEGRATION.md) · [本地起步](#本地起步) · [文档索引](docs/README.md)

## 从产品到一条合格线索

以工业泵厂寻找德国终端买家为例。搜索结果可能同时出现泵制造商、经销商和使用泵的工厂。检索时都可能命中“工业泵”，推荐时要结合本次画像判断这家企业扮演的角色。

| 阶段 | 要回答的问题 | 实现与依据 |
|---|---|---|
| 卖家建档 | 型号、参数和用途来自哪份材料？哪些已确认、仍可用于文稿？ | [企业档案](apps/api/src/company/) · [卖家知识库](apps/api/src/seller-knowledge/) · [产品事实](docs/backend/product-evidence.md) |
| 画像与计划 | 这次要找哪类买家？在哪些市场、用哪些来源找？ | [理想客户画像 ICP](apps/api/src/icp/) · [来源目录](docs/backend/provider-registry.md) |
| 寻源与核实 | 搜到的是哪家企业？当地地址是销售办，还是有生产或采购依据？ | [寻源与身份归一](apps/api/src/discovery/) · [市场与判站证据](docs/backend/search-market-and-evidence.md) |
| 判断与找人 | 为什么推荐或待核？能否找到对应岗位和确属本人的联系点？ | [线索与评分](apps/api/src/lead/) · [联系人补强](apps/api/src/enrichment/) · [制裁筛查](apps/api/src/sanctions/) |
| 采纳与交付 | 销售当时采纳了哪份证据？后续联系是否仍允许？ | [事件](apps/api/src/events/) · [联系资格与禁联](apps/api/src/outreach/) |

**历史交付与当前可联系性分开判断。** 人工采纳后，引擎保存不可变的 `LeadQualifiedPackage`，发出 [LeadQualified](packages/contracts/events/payloads/lead-qualified.v2.schema.json)。联系人信息可通过[刷新事件](packages/contracts/events/payloads/lead-qualified-contacts-refreshed.v1.schema.json)更新。发送前仍须检查当前联系资格和禁联状态。实际发信、收件箱和采购项目由 SaaS 管理。

## 技术栈与主要目录

引擎是模块化单体。[NestJS API](apps/api/src/main.ts) 受理请求，[Temporal 工作流](apps/api/src/temporal/) 编排异步任务，[出箱转发](apps/api/src/relay/) 衔接后台执行。[Prisma 与 PostgreSQL](packages/db/) 保存业务状态，使用 pgvector 和租户行级隔离。其他依赖包括 Redis、MinIO 与模型网关。

- **接口变更**　[OpenAPI](packages/contracts/openapi/openapi.json) 描述 REST 字段，[JSON Schema](packages/contracts/events/) 描述事件。先查[合同兼容顺序](packages/contracts/README.md#saas-消费兼容顺序)和 SaaS 实际消费方。
- **模型与工具**　[任务登记](apps/api/src/ai-tasks/)定义模型和时限，[模型网关](apps/api/src/model-gateway/)执行调用。排查效果时先看[运行记录](docs/backend/model-governance.md#运行记录)中的实际模型与回退情况，按需启用[本地观测](docs/backend/ai-observability.md)。
- **运行与维护**　[infra](infra/) 保存基础设施配置，[scripts](scripts/) 存放检查、度量和数据工具。执行前核对目标环境与副作用。

### 为什么调查没有结果

先按工作空间和原运行编号读回进度。HTTP `202` 仅表示已受理。检查查询是否实际发出、来源是否失败、候选是否被归并或进入待核队列。若线索已采纳，继续核对交付事件及 SaaS 跟进记录。详见[运行与恢复核对](docs/backend/recovery-checks.md)和[事件消费与确认](packages/contracts/INTEGRATION.md#事件消费与确认)。

## 本地起步

先读[工作指南](AGENTS.md)（[Claude 入口](CLAUDE.md)）。在 Global 宿主按 `/global/AGENTS.md` 选择任务工作树。在该工作树根目录，使用 [package.json](package.json) 指定的 Node 与 pnpm 版本构建 API。

```bash
pnpm install --frozen-lockfile
pnpm --filter @global/contracts build
pnpm --filter @global/db generate
pnpm --filter @global/api build
```

这组命令只准备依赖、生成客户端并构建代码。完整寻源另需数据库、工作流服务、模型和事件消费者。

### 本地调试与托管运行

- **调试 API**　配置项见 `apps/api/.env.example`。独立环境未指定 `PORT` 时默认使用 `3000`。Global 宿主的源码调试约定使用 `3010`，按 `/global/local-config/RUNBOOK.md` 核对环境，获准后可用 `gctl link-env "$PWD"` 与 `gctl up core` 准备依赖。运行 `pnpm api:dev` 后，按启动日志中的地址访问接口门户 `/api/portal` 或 Swagger UI `/api/docs`。热重载不持运行租约，出箱转发暂停，就绪检查可能返回 503。
- **验证完整任务**　托管 API 和客户 Worker 使用同一份带构建证明的 [OCI 镜像](infra/backend-runtime.compose.yml)。源码 Worker 的单空间隔离调试见[开发快速通道](docs/backend/dev-fast-lane.md)。
- **首次建库**　迁移会写库。确认目标和授权后按手册执行 `pnpm --filter @global/db exec prisma migrate deploy`。另核对[词表](apps/api/scripts/seed-taxonomy.mjs)和平台目录初始化（`pnpm --filter @global/api seed:platform-catalogs`）。日常构建无需重建数据。

## 镜像发布与文档

提交前查[贡献指南](CONTRIBUTING.md)。合入主线后，在获准窗口按完整提交号构建、冒烟和切换，分别核对 API 和 Worker。见工作区 RUNBOOK §2 与[镜像发布及回退](docs/backend/ci-merge-automation.md#镜像发布)。行为变化同步对应专题和[文档索引](docs/README.md)。
