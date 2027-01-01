# GainOS · 海外买家发现与调查引擎

**GainOS 的目标是帮助企业更准确、更完整、更高效地发现真实海外客户，建立有效沟通，持续获得商业机会，并推动实际成交。**

获客引擎从卖家的产品资料和市场目标出发，查找候选企业、核对业务关系、寻找联系人，并把线索和证据交给 [GainOS 销售工作台](https://github.com/mlhjyx/gain-saas)。评估一个新来源时，除了看它能补充哪些事实，还要看它让销售多找到了哪些值得联系的企业。

**一条推荐要能回答三个问题。** 为什么是这家企业？哪些原文支持这个判断？销售联系前还需要确认什么？

[产品范围](docs/product-scope.md) · [当前架构](docs/architecture/current.md) · [接口与事件](packages/contracts/INTEGRATION.md) · [本地起步](#本地起步) · [文档索引](docs/README.md)

## 从卖家资料到销售线索

| 阶段 | 引擎做什么 | 主要实现 |
| --- | --- | --- |
| 理解产品 | 读取官网和企业文档，提取型号、规格、用途等候选事实，保留原文供卖家确认 | [企业档案](apps/api/src/company/) · [卖家知识库](apps/api/src/seller-knowledge/) |
| 定义目标 | 将所选产品、目标市场、理想客户画像（ICP）和排除条件转成查询计划 | [候选市场](apps/api/src/market-candidates/) · [画像与计划](apps/api/src/icp/) |
| 发现企业 | 按确认的计划调用可用来源，归并重复记录，核对网站、所在地和企业身份 | [寻源](apps/api/src/discovery/) · [市场与判站证据](docs/backend/search-market-and-evidence.md) |
| 判断匹配 | 分析企业怎样使用或经营目标产品，结合意向信号、资料完整度和限制条件，给出推荐、待核或排除依据 | [资格判断](apps/api/src/discovery/streaming/buyer-qualification.ts) · [线索评分](apps/api/src/lead/scoring.ts) |
| 寻找联系路径 | 区分企业联系页、部门邮箱和具名人员，核对归属与可达性 | [联系人查找](apps/api/src/enrichment/finders/) · [邮箱核验](apps/api/src/enrichment/verification/) |
| 交付与反馈 | 保存人工采纳时的证据，向工作台交付，接收后续结果供复盘 | [交付事件](apps/api/src/events/) · [反馈处理](apps/api/src/icp/feedback-learning.service.ts) |

## 怎样判断一家企业值得跟进

搜索命中同一种产品，可能对应几种不同的生意。判断时先看卖家希望对方怎样采购，再找能支持这种关系的原文。

| 本次销售目标 | 值得核对的证据 | 仍需调查的问题 |
| --- | --- | --- |
| 寻找转售伙伴 | 对方在经营目标品类，有代理、批发或供货记录 | 它是否只销售自己的产品？ |
| 进入设备或项目供应链 | 设备清单或项目交付说明中有目标产品 | 谁负责选型，谁实际下单？ |
| 直接向使用方销售 | 生产设施、工艺或运营资料显示具体用途 | 目标市场的机构是否负责当地采购？ |

同一家企业可能同时经营多个业务。[角色与搜索方向](apps/api/src/discovery/buyer-segments.ts)决定往哪里找，[采购场景](apps/api/src/discovery/buyer-procurement-scenarios.ts)影响查询和取证。启用[严格角色限定](apps/api/src/discovery/buyer-role-scope.ts)后，还要核对企业自己的角色声明。缺少依据时，销售应能看到待核原因。

## 数据和 AI 各自负责什么

- **获取资料。** [来源适配器](apps/api/src/discovery/providers/)覆盖公开网页、企业登记、地图、行业目录、展会和招标等。一次任务能使用哪些来源，还受[来源政策](docs/backend/provider-registry.md)、授权和[调用限额](apps/api/src/execution-limits/)约束。未调用、调用失败和查询无结果需要分开记录。
- **合并事实。** [公开企业事实](apps/api/src/shared-facts/)按来源可信度处理，工作空间各自建立企业记录。客户联系信息和团队判断按租户隔离，详见[数据访问范围](docs/architecture/current.md#数据平面与最小权限)。
- **解释资料。** [模型任务](apps/api/src/ai-tasks/)参与文档理解、查询规划、候选研判和联系人提取。核对推荐时回到原文、采集时间及对应企业。用于对外文稿的卖家声明另按[产品事实规则](docs/backend/product-evidence.md)复核。
- **发现变化。** [企业信号](apps/api/src/signals/)和[专利匹配](apps/api/src/patents/)可以提供调查方向。技术活动本身无法证明有采购预算。目前[官网监测登记](apps/api/src/intent/website-watch.service.ts)处于关闭状态。
- **标明限制。** [制裁筛查](apps/api/src/sanctions/sanctions-screening.service.ts)依赖已启用的名单和可用索引。`not_screened` 表示未筛查，不能据此认定已通过。

## 工作台如何接手

人工采纳后，引擎保存不可变的 `LeadQualifiedPackage`，发出 [LeadQualified](packages/contracts/events/payloads/lead-qualified.v2.schema.json)。销售工作台消费事件，建立团队可跟进的业务记录。后续[联系人刷新](packages/contracts/events/payloads/lead-qualified-contacts-refreshed.v1.schema.json)与原始采纳快照分开处理。

[小批委托执行合同](packages/contracts/INTEGRATION.md#小批委托执行)支持从 3 家开始调查。任务目标用于限制引擎调查工作量，购买配额和验收合格数量单独核算。

客户可能在采纳后退订。工作台发送前仍需核对[当前联系资格与禁联状态](apps/api/src/outreach/)。实际投递、客户来信、报价和采购结果由工作台管理。回传结果供引擎分析推荐质量。

## 技术栈与主要目录

引擎是模块化单体。[NestJS API](apps/api/src/main.ts) 受理请求，[Temporal 工作流](apps/api/src/temporal/) 编排异步任务，[出箱转发](apps/api/src/relay/) 衔接后台执行。[Prisma 与 PostgreSQL](packages/db/) 保存业务状态，使用 pgvector 和租户行级隔离。其他依赖包括 Redis、MinIO 与模型网关。

- **接口变更**　[OpenAPI](packages/contracts/openapi/openapi.json) 描述 REST 字段，[JSON Schema](packages/contracts/events/) 描述事件。先查[合同兼容顺序](packages/contracts/README.md#saas-消费兼容顺序)和 SaaS 实际消费方。
- **模型与工具**　[任务登记](apps/api/src/ai-tasks/)定义模型和时限，[模型网关](apps/api/src/model-gateway/)执行调用。排查效果时先看[运行记录](docs/backend/model-governance.md#运行记录)中的实际模型与回退情况，按需启用[本地观测](docs/backend/ai-observability.md)。
- **运行与维护**　[infra](infra/) 保存基础设施配置，[scripts](scripts/) 存放检查、度量和数据工具。执行前核对目标环境与副作用。

### 为什么调查没有结果

先按工作空间和原运行编号读回进度。HTTP `202` 仅表示已受理。检查查询是否实际发出、来源是否失败、候选是否被归并或进入待核队列。若线索已采纳，继续核对交付事件及 SaaS 跟进记录。详见[运行与恢复核对](docs/backend/recovery-checks.md)和[事件消费与确认](packages/contracts/INTEGRATION.md#事件消费与确认)。

## 本地起步

先读[工作指南](AGENTS.md)和[Backend AI 开发工作流](docs/governance/ai-workflow.md)（[Claude 入口](CLAUDE.md)）。在 Global 宿主按 `/global/AGENTS.md` 选择任务工作树。在该工作树根目录，使用 [package.json](package.json) 指定的 Node 与 pnpm 版本构建 API。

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

### 行业包与供给版本

[行业包与孤品接口](packages/contracts/README.md#step-2--part-1-行业包快照)说明了版本选择、历史计划兼容和部署顺序。[行业包注册器](apps/api/src/skills/packs/vertical/vertical-pack.registry.ts)在现有 Pack v1 校验后登记光伏 BOS、储能、唐卡原作和委托创作。旧供给继续按企业和名称写入，数据库为新增与变更的供给保存不可改写的修订快照。
