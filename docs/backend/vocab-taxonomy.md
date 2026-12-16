# 行业与国家词表

词表为 ICP 规则和寻源查询提供统一的国家与行业标准编码，避免中、英、德等自由写法导致过滤错漏。词表属于平台级共享参考数据（无 `workspace_id`，无 RLS）。

## 编码标准与数据表

模型定义见 [schema.prisma](../../packages/db/prisma/schema.prisma) 中的 `CanonicalTaxonomy` 与 `TermAlias` 两张表。两表以 `id` 为主键，业务唯一键为 `(kind, code)` 和 `(kind, term)`。

- **国家编码** 使用 ISO 3166-1 alpha-2（如 `DE`、`US`、`CN`），全部由种子确定性导入。
- **行业编码** 使用 ISIC Rev.4，地区标准（NACE、NAICS、GB/T 4754）作为对照关系（`crosswalks`）挂在 ISIC 节点下；Wikidata QID 和 OSM 标签作为下游发现标识保存，不做主键。
- **别名表（`TermAlias`）**：按归一化词（NFC + 小写）把多语言别名映射到标准编码，来源标记为 `seed`、`llm` 或 `manual`。

种子初始化入口为 [apps/api/scripts/seed-taxonomy.mjs](../../apps/api/scripts/seed-taxonomy.mjs)。国家词来自 `world-countries`，行业和 CPV 词来自 [isic-seed.ts](../../apps/api/src/discovery/isic-seed.ts) 和 [cpv-seed.ts](../../apps/api/src/discovery/cpv-seed.ts)。平台表对 `app_user` 只读，初始化或更新种子需经数据库属主连接并按授权执行。

## 查询归一流程

解析逻辑实现在 [apps/api/src/discovery/taxonomy-resolver.ts](../../apps/api/src/discovery/taxonomy-resolver.ts)：

1. 先规范化输入词并查 `TermAlias`；命中时直接查规范节点，不调用模型。实际覆盖取决于当前平台节点与别名。
2. 未命中且调用方允许模型回填时，调用 `taxonomy.normalize`（`prompt-v7`，持久投影 `taxonomy-code/v2`，兼容重放历史 `v1`；`primaryAttemptTimeoutMs=60s`、`timeoutMs=120s`）。每次至多读取 500 个节点并按编码排序逐行展示（CPV 仅展示官方英文名、区分 `exact only` 叶子码与可上溯前缀、在子树缺大类根节点时附欧盟法定大类英文定义，ISIC 标注制造业 C 覆盖 10-33 大类，FDA 仅展示官方英文器械名与 21 CFR 法规号），输出显式区分 `decision: "match" | "no_applicable_code"`、`match_type` 与独立判断的 `official_code`。后处理（[taxonomy-normalize-decision.ts](../../apps/api/src/ai-tasks/taxonomy-normalize-decision.ts)）按编码标准确定性核验：显式拒答与不匹配类型直接留空，FDA 仅放行精确一致的 3 字母码（禁用祖先回退），国家核验 ISO 3166-1/2 归属，ISIC/CPV/NAICS 核验 `official_code` 在候选表内存在真实前缀祖先且模型所选 `code` 确为其自身或真实祖先（CPV 另核验大类属欧盟 45 个法定大类，自选码与官方码矛盾时直接失败留空，绝不替模型换码）。核验通过且节点存在于 `CanonicalTaxonomy` 后，只有请求、执行和网关解析的模型均为当前首选，才写回 `TermAlias`，供后续确定性复用。注：FDA 提示规则最初针对 RA 候选码编写，当前种子也有 EN 专科的 QQE。扩充词表时需同步复核。
3. 在发现热路径里，只有路由到了声明 `consumesResolvedTaxonomy` 的数据源（如 `wikidata`、`openstreetmap`）时才允许调用模型归一；只路由不消费词表结果的源时只查确定性别名。归一调用被判定丢失时，保留已解析项，其余回退到来源词表并记 `taxonomyFallback`。限流和网关拒连会进入重试处理。有待解析词但没有消费方时记 `taxonomyModelSkipped`。

## FDA 产品精修与专科检索

产品精修为空时，openFDA 仍可按行业锚定的专科进行宽网检索。新计划的 product_code 保存实际检索范围，fda_refined_product_code 记录确认的产品码，fda_panel_fallback_codes 记录因精修无结果而放宽的专科产品码。定时复算的结果也汇总宽网码数量。

## NAICS 产品精修

SAM.gov 意图源按 ICP 行业的 `crosswalks.naics` 锚定子树，再把产品词落到子树内的平台节点（[icp-to-naics.ts](../../apps/api/src/discovery/icp-to-naics.ts)）。外部意图定时任务固定 `allowLlm=false`，只读平台别名（`TermAlias`，种子或以前写入的条目），从不调用模型。

别名查不到的产品，可在生成查询计划后用 `taxonomy.refine_naics` 精修（[naics-plan-refinement.ts](../../apps/api/src/discovery/naics-plan-refinement.ts)）。工作空间白名单 `TAXONOMY_NAICS_PLAN_REFINE_WORKSPACES` 默认为空，此时计划生成和定时任务都与改动前一致。

### 计划阶段

接口照常生成计划。工作空间不在白名单内时，直接走原来的 `generateQueryPlan`，请求与结果都不变。在白名单内时，生成后再对这份仍为 `DRAFT` 的新计划做一次精修附注。以下条件全部满足才会调用模型：

- 规划时 `data_provider` 里 `samgov` 为 `ENABLED`。
- ICP 目标市场明确包含美国。
- 有唯一的精修产品（见下文）。
- 行业词能经确定性别名落到 NAICS 子树，且子树内有平台节点。
- 精修产品没有命中平台别名。

**精修产品只认一个。** 有服务端冻结的产品范围时（`product_scope`，或历史的 `confirmed_products` / 已选产品），只认其中的确认产品。`companyAttributes.product` 不参与：三层 ICP 里它是含同义词的数组，并且可以经 PATCH 修改。确认产品多于一个时拒绝精修，并在计划里写明原因。没有冻结范围的历史 ICP 才使用 `companyAttributes.product`，可传非空字符串或全为字符串的数组。数组先去除空白项，再按归一化词去重，必须恰好剩一个有效产品。范围版本未知、类型不符或有多个不同产品时拒绝。

行业词只走确定性别名，不会顺带触发 `taxonomy.normalize` 等其他任务。模型使用 [NAICS 2022 制造业对照投影](../../apps/api/src/discovery/naics-2022-reference.ts)：部门 31–33 的 63 个四位行业组（其他制造行业作为竞争分类），以及 332、333、334、3391 下的 99 个六位细类。代码与英文标题取自美国人口普查局 [2022 NAICS Structure](https://www.census.gov/naics/2022NAICS/2022_NAICS_Structure.xlsx)。模型选出原始码后，取它在子树内的**最长现存平台祖先**（按祖先精确查 `canonical_taxonomy`）。原始码不在码表、子树内没有祖先或模型返回 null 时结果为空，不回退行业大类。

### 去重与费用

规划请求将 `attemptId` 用作运行标识。重新生成可能创建新的草稿。精修复用按下述账本的请求摘要判断。当前普通空间调用走工作空间预算旁路，任务声明的成本上限和持久投影不能单独证明本次产生了扣费或消费回执。

精修的去重使用本空间的 `execution_operation` 操作账本（RLS，`producer=taxonomy.refine_naics`，subject 为 ICP，attempt 由请求摘要派生）：

- 同一 ICP 同一请求（产品、码表、提示词、模型不变）成功过，就直接复用。复用时按当前平台节点和当前子树重新计算最长现存祖先。账本只存原始码与映射结果，不存产品原文。
- 在途（10 分钟内）的同一请求不再发起。并发请求由唯一键保证只有一个能发起，其余计划写明“正在进行”。
- 在途超过 10 分钟视为中断，记为 `UNKNOWN` 后可再试。失败或结果不明累计 3 次后不再自动调用。

先将结果写入账本，再更新草稿。只有本次仍在途且成功更新一行才能附上派生码。若超时后已有新尝试接管，旧响应只附失败说明。账本已成功提交后，即使草稿更新失败或画像已变，新计划仍可按相同请求复用原始码，并按当前词表重新映射。

### 计划里的记录

结果不写 `TermAlias`，也不写 ICP，只作为服务端元数据写进这份新计划的首条查询（保留键 `naics_refinement`，`naics-plan-refinement/v1`）。已确认或已执行（冻结）的计划、已带结果的计划都不再写。写入以计划状态、版本与更新时间做乐观锁，并在同一事务里复核 ICP 版本。记录内容包括：

- 所在计划编号、ICP 编号与版本号；
- 精修产品归一后的 SHA-256（不另存原文）；
- 任务、提示词版本与方法指纹；
- 来源 `samgov`/`US`；
- 行业子树锚、官方原始码与映射后的平台码。平台码必须是原始码自身或其祖先，且在子树内，否则整条记录作废。

首条查询的 `rationale` 会附一行 `[naics_refine]` 说明，人工确认计划时可见。精修失败、同一产品正在精修、多次未成功、确认了多个产品时，只附说明，不带派生码。预算与执行控制错误照旧中止请求，此时计划已生成但不带结果。

### 后台取用

定时任务先核对画像所属空间。试点空间的冻结选品只走已确认计划，避免手工改写产品后命中别的产品别名。其余画像仍先查只读别名。冻结选品或未命中别名的白名单画像还要满足两个前提：SAM.gov 当前开启，ICP 属于本空间。前提成立才读本空间该 ICP 最新一份已人工确认（`READY`/`EXECUTED`）的计划；SAM.gov 停用时不读计划，记 `source_disabled`。然后依次核对：

- 计划属于同一工作空间与同一 ICP，且已确认；
- 按同样规则得出的精修产品、美国市场与行业子树（用该计划的查询重算）；
- 冻结产品命中平台别名时以别名为准；
- 否则读计划里的记录：记录里的计划编号就是这份计划，ICP 编号与版本号一致，任务、提示词版本与方法指纹与当前代码一致，产品摘要一致，行业子树一致；
- 平台码必须正是原始码在当前子树内的最长现存祖先。词表补了更深节点之后，旧计划里过宽的码也会被拒。

任一项不符就不取用，SAM 投影保持只读别名时的结果。派生码只从这个保留键读取，规划模型的 `filters`（封闭 Schema，没有 NAICS 字段）和用户可改的 ICP 字段都不作为来源。保留键只认首条查询，其他查询上出现同名键时整份结果作废。定时任务只读计划，不回写；读取异常时保持原结果，不置错误标记，不影响 TED 与 openFDA 的复算。

ICP 的修订会使版本号加一，包括编辑 ICP、记录线索驳回和激活（改资格规则不改 ICP 版本）。版本变化后旧计划不再取用，需要重新生成并确认计划。产品与依据没变时，新计划直接复用账本里的结果，不再付费。

平台 NAICS 节点仍只有种子里的 9 个：332、333/3339/333914、334/3345/334517、3391/339112。能触发精修的行业，限于 `crosswalks.naics` 落在这四棵子树内、且子树内有平台节点的 ISIC 节点。对照投影只用于模型选码，不写入 `canonical_taxonomy`。投影结果还取决于库里是否已有 `samgov` 的有效 `source_signal`。仓内目前没有在用的 SAM.gov 信号写入者（平台周期调度已在 #1219 退役），信号需要另行导入。

修改词表种子或映射时，注意检查别名歧义、标准码有效性与下游适配器的消费逻辑。
