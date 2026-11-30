# 当前状态与下一决策

> 文档 ID：`DOC-STATUS-001`
> 生命周期：`CURRENT`
> 状态：`CURRENT`
> 当前事实来源：[产品范围](../product-scope.md)、[当前架构](../architecture/current.md)、[ADR registry](../adr/registry.md)、[发布路线](../status/release-plan.md)、[冲突与开放决策登记](../governance/conflict-register.md)，以及本页逐项注明的 Git/GitHub 回读与 xin `global_dev` 只读查询
> 最后核验：2026-11-28（以 `backend@a5ef77f64a240129c49cb14d187db40cdaae385e` 与 `gain-saas@ff45fa404701532785e41706dddfb9455701a50d` 核对源码、2026-11-28 CST 时点运行/CI 观测与受控证据基线；归档及 11-27 以前的历史计数与验收仍以原记录时间为准）。
> 写法：按 PRD 4.0 L2 §5 的四问填写——做了什么（四态：未做 / 可运行 / 已验证 / 已验收）、证据、谁验收、怎么回退。四态口径（PRD 4.0 L0 §9.3「4.0 新锁定」的 `D-029`，与待拍板项 `PRD4-D<n>` 不是同一编号序列）尚未逐条拍板，本页先按它组织。2026-09-20 核验的旧版正文见文末[历史](#历史2026-09-20-核验)。

## 开工速查

- **Backend** 承担 Buyer Intelligence 的发现、资格判断、联系人处理，交付不可变 `LeadQualifiedPackage` 和事件。SaaS 负责用户身份、产品界面、Campaign、触达、商机与钱包。引擎验证 SaaS 签发的身份。见[产品范围](../product-scope.md)与[当前架构](../architecture/current.md)。
- **已合入源码**的能力包括卖家资料分片与解析、共享企业事实、流式寻源和终态事件。寻源 v3 受理与终态链已合入，启用仍待验证。
- **RL1 试点**限一个 ICP、一个国家、一个品类，Managed 交付和人工 QGO 判断，零发送。Site Builder 独立受开关控制，采用固定 Temporal DAG 与静态渲染。见[发布路线](release-plan.md)与[运行模式与开关](../architecture/current.md#运行模式与开关)。
- **待验证项**包括 `PV-004` 主线 CI 失败隔离复验、`PV-005` 寻源 v3 成组切换和启用、`PV-006` 正常用户端到端验收。关闭条件见[待验证台账](pending-verification.md)。
- `BLK-FE-001` 至 `BLK-FE-007` 的适用范围见[冲突登记 §5](../governance/conflict-register.md#5-当前硬-blocker)，产品待拍板项见[PRD 4.0 决策](../governance/conflict-register.md#111-prd-40-待拍板项-prd4-d1d192026-10-14-登记)。G5–G7 的运行证据、用户验收和发布授权要求见[工程门](#6-不变的边界与工程门)。
- **查证据**可从[下方核验摘要](#一页结论)、[实现状态](implementation-matrix.md)、[证据索引](../evidence/README.md)与[变更记录](../roadmap/changelog.md)进入。现场状态按目标版本和环境复验。

## 一页结论

| 事项 | 核验结论 | 来源 |
| --- | --- | --- |
| 已合入源码 | 企业资料分片与后续解析、共享绿色事实域、个人数据加密 v2、流式寻源旁路与终态事件、平台授权轻量模式、建站按开关加载 | [changelog 片段](../roadmap/changelog.d/) · [实现状态](implementation-matrix.md) |
| 获客与渠道增量（截至 `a5ef77f6` / #1156） | 2026-11-27 起合入展会目录通用抽取、Wave 1 联系人证据与租约停轮询、英澳巴注册库导入、Google Places 源、寻源 v3 来源/联系人/实收回执（#1141）；2026-11-28 合入 L0.5 缺域补官网与 L1→L2 默认 6 小时新鲜缓存直出（存储 TTL 为 24 小时）、平台监控自动纳管、API/Worker 容器健康检查、决策人邮箱双正验真漏斗、fit-v3 Prompt Caching、去帽每源查询预算修复与 ISO2 国家码规范化（#1152–#1156） | [去帽与国别修复](../roadmap/changelog.md#2026-11-28--修复去帽模式每源查询预算被除以-1000-算成-1-条导致多国被裁补充按国轮询保底与-iso2-国家码规范化-1156) · [缓存与健康检查](../roadmap/changelog.md#2026-11-28--优化-fit-v3-prompt-caching-系统前缀补齐-3-行业黄金评测集与-worker-容器健康检查-1155) · [邮箱验真漏斗](../roadmap/changelog.md#2026-11-28--修复-l2-决策人邮箱验真双正漏斗领英-url-透传熔断器内存兜底与-prospeo-并发节流-1152) · [L0.5 与缓存](../roadmap/changelog.md#2026-11-28--featdiscovery-补齐-l05-缺域补官网l1l2-共享页面缓存直出与-api-容器健康检查-1153) · [L0.5 精度与监控](../roadmap/changelog.md#2026-11-28--fixdiscoveryintent-收紧-l05-缺域补官网单字匹配精度并打通平台层网站监控自动纳管-1154) |
| 主线 CI 与制品发布（2026-11-28 观测） | `backend@a5ef77f6`（#1156）合入后 main push CI 两项失败：`postgres semantics · permissions`（`Runtime lease principal PostgreSQL permissions` 步骤中 native Discovery v3 厂家证据计数期望 1、实际 0，见 [断言](../../apps/api/src/discovery/discovery-v3-operations.postgres.spec.ts)）与汇总检查；同 Git tree `87d57a00…` 在 PR #1156 合入前对应检查通过。同一提交的手动受保护容器镜像发布检查单独通过。**镜像发布与服务就绪不能关闭主线 CI 失败**，根因待隔离复验 | GitHub Actions 只读回读 [PR 对应检查](https://github.com/mlhjyx/global-backend/actions/runs/46064120174/job/140725299586)、[main 失败检查](https://github.com/mlhjyx/global-backend/actions/runs/46064949689/job/140727974608) 与 [main 汇总检查](https://github.com/mlhjyx/global-backend/actions/runs/46064949689/job/140729122386)；[待验证台账](pending-verification.md) `PV-004` |
| 验收覆盖 | 获客验收 F1–F12 接入实际源码的合成数据入口，F13–F15 保留设计自检。`a5ef77f6` + `ff45fa4` 候选组合尚未完成正常用户端到端验收；多租户、Temporal、SaaS 投影与正式试点仍需核验 | [验收口径](../roadmap/changelog.md#2026-11-27--testprecision-intel-隔离获客验收与合成自检-1133) · [待验证台账](pending-verification.md) `PV-006` |
| xin 运行观察（2026-11-28 CST 时点读回） | 04:58 CST 切换前为 `1085d5a2…`（镜像 `sha256:a06247b6…`）。05:05:30 CST 切换后读回 API / Worker / platform Worker 三容器均为 `running / healthy`，OCI revision `a5ef77f64a240129c49cb14d187db40cdaae385e`、镜像 `sha256:50b3ff38dd630f0672a3aba11d9e63b5f61bded8a91c6291cfc1b45403390b9a`、`/health/build` `attested`（artifact digest `sha256:5adacdd9…`、`migration_revision=20261127180000_google_places_discovery_provider`）。05:20 与 05:33 CST 分别复核 `/api/v1/health/ready`，均为 `200/ready`，16/16 硬组件 `ok`。受管范围观测到 PostgreSQL Temporal 三组件运行，未见旧 SQLite Temporal 容器（旧历史排空与三方路由未单独取证）。仅代表观测时点，不等于实时状态或用户验收 | 2026-11-28 CST 镜像 OCI revision、`/health/build`、`/api/v1/health/ready` 与容器状态只读回读 |
| 跨仓交付与现役边界 | `gain-saas` 是现役 SaaS 前端和控制面。2026-11-28 Web 与 Worker 于 04:45:01 CST 启动，制品为 `gain-saas-ff45fa4-20261128`，05:33 CST 复核 readiness 为 `200/ok`。详细运行与开关读回见 SaaS 状态。SaaS 实现 Program C 入箱、投影及 ACK，持有现役 QGO/SAO/Outcome 和钱包源码。禁联有五条 SaaS 管理员 BFF 路由，Backend 的 `GET /suppressions` 校验 `compliance:manage` 且仅读取当前工作空间。隔离事件运营恢复、v3 切换所需的 API 绑定、SaaS 合同、`QUEUED` 终态投影和非模型成本聚合仍待处理。`SiteBuildCostSummaryUpdated` 的微美元字符串与 SaaS `budget.spentCents` 待对账 | [终态回传变更](../roadmap/changelog.md#2026-11-27--fixdiscovery-修复旧预算旁路模式寻源租约报错及流式收尾漏发完成事件-1131) · [gain-saas 当前状态](https://github.com/mlhjyx/gain-saas/blob/main/docs/status/current.md) · [gain-saas 现役产品说明](https://github.com/mlhjyx/gain-saas/blob/main/apps/web/PRODUCT.md) |
| 受控证据与追踪基线（2026-11-28） | 仓内 `docs/evidence/runtime/` 6 份 RuntimeEvidence（`valid_until` 均为 2026-09-02 或 09-05）均已过期自动降为 `HISTORICAL`；`docs/releases/` 3 份 Release Bundle 均为 `CANDIDATE` / `EXTERNAL_UNVERIFIED`；`docs/governance/delivery-traceability.json` 13 条追踪链全部为 `INTERNAL_ONLY` | [证据索引](../evidence/README.md) · [追踪登记](../governance/delivery-traceability.json) |
| 尚待核验 | `#1156` main push CI 失败根因、Discovery v3 成组切换前提、正常用户九条旅程验收、现网钱包/触达开关与商业规则、Temporal 历史排空、平台 `internal_db` 采用与个人数据访问审计保留候选边界 | [运行开关](../architecture/current.md#运行模式与开关) · [待验证台账](pending-verification.md) |

RL1 试点范围、G0–G7 定义和退出条件见 [发布路线](release-plan.md)。此前验收与决策记录的业务计数须按实际使用环境和口径重新核验。

历史交付、RL1 主链验收及 2026-11-04 至 11-12 读数见[归档](../archive/status/current-20261112.md#历史交付记录与-2026-11-04-至-11-12-读数)。

2026-10-08 至 10-13 的历史验收 run 及失败归因见[归档](../archive/status/current-20261112.md)。

### 仍然有效的运行与身份要点

以下两段原在折叠的历史记录末尾，内容仍是现行约束，原文保留于此（归档页同样保留）。

运行时：xin 的 API / Worker / platform Worker 的运行镜像以 `local-config/global/runtime.compose.env` 的 `GLOBAL_BACKEND_IMAGE` 为准，本页不复写瞬时 digest 或主干 SHA；历史切换归档见 `_archive/backend-runtime-switch-*`。获客模型与任务级路由**一律以代码真值 `apps/api/src/model-gateway/task-registry.ts` 与 `apps/api/src/ai-tasks/judge-model-routing.ts` 为准**（注意：`judge-model-routing.ts` 已在启动阶段硬禁将 `discovery.qualify_fit` 路由至 `gemini-3.8-flash`，切勿按旧记录配置该覆盖，否则进程拒绝启动）。

身份分工（2026-11-02 核实）：产品登录/身份与 **R4 平台权威**都在 **gain-saas**——`AUTH_ISSUER`/`AUTH_JWKS_URI` = `https://127.0.0.1:18446`；机器 token / capability / Temporal 运行时 JWKS 指向 gain-saas mTLS 端点 `https://172.20.0.1:18447/…`；GrowthOS 九容器已于 2026-10-31 退役（卷保留作回退）。`CAPABILITY_MACHINE_ISSUER`/`TEMPORAL_MACHINE_ISSUER`/`PLATFORM_TECHNICAL_QUOTE_AUTH_ISSUER` 的字符串仍写作 `…:18444/…` 是**故意**的：引擎逐字节比对 `iss`，gain-saas 按同一字符串签发。

## 3. 生效的决定（2026-10-10 起）

PRD 4.0 待拍板项 D1–D19 的全量状态见[冲突与开放决策登记](../governance/conflict-register.md)；已生效的承重决定登记在 [ADR registry](../adr/registry.md) 的 `PRD4-` 一节。为避免与 Site Builder 线的 D9/D13 混淆，本页一律写 `PRD4-D<n>`。

| 决定 | 决议时的事实与后继 | 怎么回退 |
| --- | --- | --- |
| PRD4-D2 冻结 R4（2026-10-10，**2026-10-31 重开并当日完成迁移**） | 冻结期间不追加 R4 投入、4 个平台 schedule 保持 paused、每次换镜像仍续 7 天绑定。**2026-10-31 产品负责人重开**：唯一目的是把平台权威从 GrowthOS 迁到 gain-saas——当日完成，GrowthOS 九容器退役（卷保留）。撤销投递链现状：gain-saas 签发 → 后端接收（RS256 JWS）→ fence 提交 → ACK 验签已用真实 committed Grant 实测通过（[证据](../evidence/2026-11-01-platform-admission-v2-and-revocation-fence.md)）；自动触发曾在 dev 验证窗口开启，绑定撤销 → 自动请求 → 真实 Grant → fence → ACK → 受审计重开全链实测（[live 证据](../evidence/2026-11-01-platform-revocation-autotrigger-live.md)），`BLOCKED_PENDING_BACKEND_4A4` 不再成立 | 重开只恢复「迁移」这一项投入；平台运行准入的写入者授权缺口（L4-G23）已于 2026-11-01 随准入 v2 上线闭合；恢复平台 schedule（unpause）仍是产品负责人的单独决定 |
| PRD4-D3 客户写入准入与 platform Worker 就绪解耦（2026-10-10） | #627 已合并，2026-10-11 上线：客户写入按客户依赖集合判定，platform Worker 恰为 `PLATFORM_WORKER_NOT_READY` 时不再关闭客户写入；`/health/ready` 的整体口径不变 | 换回 #627 之前的镜像 |
| PRD4-D9 制裁名单与职能邮箱（2026-10-10，部分拍板） | 制裁名单走运营刷新（#629，不经平台 schedule），三个源 ENABLED（OFAC SDN、OFAC Consolidated、EU FSF，约 1.2 万条实体）；职能邮箱按 BI-14 做公司级（#630；`company_contact` 现已 ENABLED 并在 run 内产出公司级路径）。LIA 时机未定（D6 页面待排期） | `sanctions_source` 置 DISABLED |
| PRD4-D14 模型供应（2026-10-11） | #633：11 个获客任务照旧请求 pro 档，上游换成 Flash 档时也接受，trace 与账本如实记为 Flash；建站等其他任务仍只认 pro。xin 已打开 `MODEL_IDENTITY_SUBSTITUTES`。官方备用上游未接 | 关掉 `MODEL_IDENTITY_SUBSTITUTES` |
| PRD4-D16 个人数据路径保持现状（2026-10-11） | `decision_maker`、`companies_house`、`inpi_rne`、`smtp_self` 保持 ENABLED，展会 Algolia 来源保留，产品负责人风险自担；验收 run 存下个人数据不再停止，改为如实计数并注明来源。个人数据三张表已有真实行：`canonical_contact` 80、`contact_point` 61、`company_contact_point` 268 | 把相应 `data_provider` 置 DISABLED |
| OWNER-DECISION-2026-11-05 渠道记录 PII 明文延后（2026-11-05） | 渠道抓取记录 `source_channel_record` 的联系人字段明文存储（列注释 `PII_PENDING_ENCRYPTION`）；列级加密、Q25 访问审计、保留期与 Art.17 擦除按该决定延后。**后继**：2026-11-26 主线已合入渠道联系人列加密，当前实现见[数据平面](../architecture/current.md#3-数据平面与最小权限)；存量覆盖与 DSR 验证单独核对 | 无需回退（列不变）；启动加密时按迁移改造并补 DSR 覆盖 |
| 联系人线 D1–D8（2026-10-31 / 11-01 拍板） | M1–M4 已上线（run 内接线、社媒三层降级、邮箱补全双闸、gain-saas 决策人卡片）；M5 Golden Set 未开始；`email_guess` 2026-11-02 按 D3 重开、待验证。权威设计稿[§十一](../superpowers/plans/2026-10-31-contact-discovery.md) 是这条线唯一总文档 | 置回对应 provider DISABLED |
| 2026-11-02 操作决定 | ① trade_fair 零结果根因=注册表只覆盖钣金展会；拍板「planner 按注册表裁剪」（PR #739，Docker 会话执行）；② `email_guess` 重开（D3 已于 11-01 批准）；③「已执行方案可重跑」立项，并入发布线的任务/重试工作流（Phase 4）；④ new-api 的 gemini 上游 5 并发是寻源慢的根因，待产品负责人提供新密钥/渠道后扩容；⑤ natfrp 穿透保持现状（产品负责人决定，不限制不关闭） | ①②置回开关；③不移交则忽略 |

2026-11-03 在途 PR 读回与历史任务卡见[归档](../archive/status/current-20261112.md#4-在途工作2026-11-03-github-回读2026-11-08-m2-收官的-pr-清单见证据页本节未逐条刷新)。

## 5. 下一步与需要的决定

当前优先顺序（2026-11-28 核对）：① 查明 `a5ef77f6`（#1156）合入后 main push CI 失败根因及发布前实际证据门；② 在精准候选（`a5ef77f6` + `ff45fa4`）上推进正常用户九条旅程有界验收，并核对事件隔离恢复与 `SiteBuildCostSummaryUpdated` 金额形状；③ 涉及业务行为、权限、费用与发送的高风险事项（Discovery v3 成组切换与非模型成本覆盖、钱包启用与不明受理、触达外发与回复停发、成员写权限/匿名查重、运营 DB 写闸、访问审计保留候选、健康探针口径对齐）按独立规格与产品负责人单独裁决推进。每次环境切换分别记录迁移与回退证据，试点与正式发布走现行晋级门。

2026-11-02 分阶段验收记录见[归档](../archive/status/current-20261112.md#2026-11-02-分阶段验收记录)。

需要产品负责人拍板的：M5 Golden Set 取样口径（20 家名单）；D6 per-tenant LIA 采集页排期；D8 开源融合顺序（theHarvester/social-analyzer、JobSpy、Trafilatura、Common Crawl、跨进程熔断）；`google_patents` 启用条件（等 patent cache 刷新恢复 + BQ 实测）；平台 4 个 schedule 是否恢复运行；`secrets-backup` 交互执行与异地副本；new-api gemini 渠道扩容（换密钥/加渠道）；PRD4-D1（Site Builder 正式冻结）、PRD4-D4/D19（文档各有两案，其中现役 QGO 源码已在 `gain-saas`）、PRD4-D8（design partner 人选）等既有待拍板项不变。（PRD4-D12 已于 2026-11-11 拍板，见下。）

## 6. 不变的边界与工程门

- 源码合入、单测或 CI 通过不等于运行采用；xin 的运行观察不是 RuntimeEvidence，也不产生可信 Release Bundle。
- 预付积分钱包的源码、商用账本、界面和验收归 `gain-saas`（代码默认 `WALLET_BILLING_ENABLED=false`，实际环境开关与商业收费待单独核验与批准）；引擎的技术预算与供应商成本记录见[运行模式与开关](../architecture/current.md#运行模式与开关)。开发者临时调用另依任务授权。
- 当前非运行时模型候选合同仍为 `site-builder-model-candidate-baseline/2026-08-07-v3`，详见[生成页](../site-builder/model-candidate-baseline.md)；它不等于 active route、质量证明或真实 dispatch 授权。
- SaaS 源码接入 SMTP 和发送 Worker。已有隔离库与 Mailpit 的历史测试。M2 真实域名外发 11-5 仍待验收，包含实际域名认证及经授权的发送验证。`OUTREACH_SEND_ENABLED` 和 `OUTREACH_SENDER_ENABLED` 的代码默认值均为 `false`，`CAMPAIGN_EXECUTION_SHADOW` 默认 `true`。现役运行开关未知，正式发送待产品负责人批准，RL1 试点的范围为零发送。[M2 步 11 记录](../evidence/2026-11-08-m2-acceptance.md) · [隔离测试索引](../evidence/README.md)
- `PILOT`/`GA` 晋级门：PRD4-D12 于 2026-11-11 拍板为**产品负责人 SSH 签名回执**（`external_provenance.status=OWNER_SIGNED`，verifier=`PRODUCT_OWNER_SSH_SIGNATURE`），回执绑定 bundle 摘要/commit/证据集/机器 check 结论/审查记录，验证器离线验签；`EXTERNAL_UNVERIFIED` 仍阻断、自证 `VERIFIED` 仍拒绝，RuntimeEvidence 与 Release Bundle 仍是晋级条件。首个真实 `PILOT` 仍需相应 PASS RuntimeEvidence 与产品负责人的签名授权。

工程门 G0–G7 的定义见[发布路线](../status/release-plan.md)。自 2026-09-20 核验以来没有任何一道门晋级，下表的裁决不变，所缺证据按当前事实改写：

| Gate | 当前裁决 | 所缺证据 |
| --- | --- | --- |
| G0 — Truth & Ownership | PARTIAL | 权威文档已回写到 2026-11 决定；PRD 4.0 仍只在私有目录（PRD4-D10 未拍板），不是仓内权威 |
| G1 — Product/UX/Contract | PARTIAL | 引擎已有 LeadPackage v1.1、周报 CSV 与反馈端点的机器合同（#681、#650/#729）。SaaS 旧周报入口曾于 2026-11-11 取消。[SaaS #261](https://github.com/mlhjyx/gain-saas/pull/261) 在主线源码恢复管理员周报摘要与 CSV 下载接线，部署事实见[其当前状态](https://github.com/mlhjyx/gain-saas/blob/main/docs/status/current.md)。可达性口径见[产品范围](../product-scope.md)，Discovery v3 跨仓合同仍待对齐 |
| G2 — Source/TDD/Security | PARTIAL / MERGED_FIXES_VERIFIED | 各修复 PR 自带 TDD 与必需检查，但不推广到未改动模块；`a5ef77f6`（#1156）合入后 main push CI 存在 `postgres semantics · permissions`（native Discovery v3 厂家证据断言）失败待查 |
| G3 — Integration/Data | PARTIAL / PRODUCT_E2E_PARTIAL | 历史 13 次 PARTIAL + 首次 `DONE` run（11-03）；`a5ef77f6` + `ff45fa4` 候选尚未补齐多租户/Temporal/SaaS 投影与隔离恢复集成验收 |
| G4 — Release Candidate | DEVELOPMENT_CANDIDATE_ONLY | 一页结论记录了该后端制品的采用。对应 main CI 尚有失败，成对候选的完整发布证明与已测试回退输入仍待取得 |
| G5-Site — Runtime Observed | HISTORICAL_ONLY | Site 线待 PRD4-D1 裁决，证据时效与追踪范围见[一页结论](#一页结论) |
| G5-Acquisition — Runtime Observed | NOT_VERIFIED | 无当前有效 RuntimeEvidence（本机时点观测与普通 run 不构成 RuntimeEvidence PASS） |
| G6 — UAT Accepted | NOT_RUN | 精确组合尚缺正常用户端到端验收。连续三轮通过、受控恢复和产品负责人验收按[待验证台账](pending-verification.md) `PV-006` 取证 |
| G7 — Pilot/GA Authorized | NOT_AUTHORIZED | 待取得当前 PASS RuntimeEvidence、有效 Release Bundle 与产品负责人 `OWNER_SIGNED` 签名回执。按 PRD4-D12 复验 |

相同动作、目标和范围的有效授权继续沿用。源码 / PR 合入不自动授权生产部署、保留数据库迁移、凭据与端口修改、付费调用或 Pilot/GA。

## 历史（2026-09-20 核验）

2026-09-20 核验的旧版正文——源码与候选、Program A/B/C 所有权、阶段门的原裁决与所缺证据、运行与发布证据、PR / 分支 / worktree 处置，以及其后不刷新核验的 §4.1 宿主迁移、§4.2 R4 平台命名空间授权缺口、§4.3 远端分支清理、§4.4 客户写入准入解耦与旧「下一顺序」——已原文移至[归档](../archive/status/current-20260920.md)，不代表当前状态。其中 R4 的推进项已由 PRD4-D2 冻结取代（该冻结又于 2026-10-31 重开并完成迁移）；#538 与 #515 已于 2026-10-06 关闭。

下面这条历史事实仍需在本页可见：

历史费用记录保持 UNKNOWN/unknown：attempts 1–5 为 UNRESOLVED，attempt 6 为 EXPIRED，reservation/conservative charge 均为 `800000`；EXPIRED 不产生有效输出或精确费用，继续不重发。完整脱敏字段见 [2026-09-04 platform-writer successor runtime readback](../evidence/site-builder/production-parity-platform-writer-runtime-readback-20260904.json)；20260901 predecessor 保持 historical provenance。GrowthOS 2026-09-01 historical provenance 也不能代替当前 authority source。源码修复、disposable 测试或当前文档不能改写历史物理调用和 ACK 事实。
