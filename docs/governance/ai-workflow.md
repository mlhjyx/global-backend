# Backend AI 开发工作流

> 通用任务路由、反手搓十二步、提示词资产（`P01–P10` / `E01–E07` / `X01–X05`）、跨体系独审与验收规范见 `/global/local-config/ai-workflow/README.md`；按模块速查验证入口见 [模块验证地图](../verification-map.md)。本文件仅保留 Backend 仓库专属约束、本地检查脚本与长期回归清单。

## Backend 约束

- 模型任务、提示词、推理档、路由或缓存变化同步模型任务登记和变更记录。
- 保护来源证据、Temporal 历史重放、合同兼容、鉴权、RLS 和租户隔离。
- 遵循反手搓与禁硬编码规则：先复用已装依赖（`tldts`、`libphonenumber-js`、`csv-parse`、`LinkeDOM`、`fast-xml-parser`、`Ajv`/`Zod`）与 Node 22 原生 API，严禁引入 AGPL/GPL/LGPL/ODbL/CC BY-SA/CC BY-NC 依赖或内嵌数据集。
- 代码、测试或构建行为变更后运行仓库现有验证入口；常规测试探针遵守仓库检查规则，临时证据放在批准的任务证据目录。
- 生产、真实数据、外发、付费、权限、迁移、删除和不可逆动作按账号和 RUNBOOK 规则处理。

## 代码与文档索引（gainos-index + QMD）

- 代码定位、调用链、字段追踪或跨仓影响面优先用 `gainos-index` MCP（`gainos_need`、`gainos_batch`、`gainos_field`、`detect_changes`、`trace_path`）或 CLI `/global/gainos-index` 完成首轮检索，再精确读源码核实。
- 在独立 worktree 中可用 `/global/gainos-index` 查主线基线并结合本树 `git diff` 核对未提交改动；QMD 命中仅作 `reference_only` 静态参考。
- 跨仓已拍板定稿以 `/global/docs/README.md` 为准，未拍板草案位于 `/global/proposals/`，一次性执行留证按月落入 `/global/deliverables/runs/YYYY-MM/`。

## 本地检查与回执

在本仓库里用当前工作树的 [检查脚本](../../scripts/agent-check.mjs)。先按根 package.json 选择 Node 与 pnpm，目录名可以与项目名不同。

- 快速检查使用 `node scripts/agent-check.mjs --mode fast --json`，覆盖基线差异和改动的 JavaScript 语法。只检查这些内容，不能证明 TypeScript、功能或集成正确。
- 应用变更需要本地完整检查时使用 `node scripts/agent-check.mjs --mode full --json`，会构建合同、生成 Prisma Client、构建 API 并运行 API lint。缺少必需依赖时应先恢复锁定依赖。模型任务与引擎合同时另查 scripts/check-model-task-registry.mjs 和 scripts/check-engine-contracts.mjs。
- 以明确范围进行审查时，传入 `--base <完整提交号>`。用 `--out <任务证据路径>` 保留回执。退出码 0 表示所选检查通过，1 表示失败，2 表示证据不完整。远端 CI 另计。

[Codex](../../.codex/hooks.json) 和 [Antigravity](../../.agents/hooks.json) 从各自项目入口调用同一个 [Stop 脚本](../../scripts/agent-stop-hook.mjs)，统一使用当前 `PATH` 中的仓库认可 `node` 运行时（不在仓库 Hook 中硬编码个人目录路径）。工作树无未提交或未跟踪改动时直接跳过且不写回执；有改动时仅检查 `fast`（`git diff --check` 与 `.js/.mjs/.cjs` 语法，不覆盖 TS/Prisma），首个确定失败最多请求一次续修，保留原任务权限。续修后仍失败、检查不完整或工具不可用时，报告剩余问题。默认回执目录为 `/tmp/gainos-agent-check`，可用 `AGENT_CHECK_RECEIPT_DIR` 指定独立目录。宿主退出成功时仍需核对回执。

从工作区父目录启动、宿主未加载项目配置或 Hook 尚未受信任时，在目标仓库手动运行对应检查。新工作树先核对项目规则、脚本和信任状态。需要回滚时先停用受影响的项目 Hook，再按本次版本和差异恢复对应文件，保留其他工作。

## 合并前的候选验证

1. 主控从原始需求写出要观察的业务结果和不能破坏的行为。结合差异、依赖、历史故障和现有回归，决定验证的角色、入口、正常路径与反例。实现中先复现和定向检查，影响共享能力、权限、数据结构或范围不清时扩大到相关消费者。纯说明文档核对内容和链接，规则及可执行配置实测行为。
2. 在独立工作树用 `node scripts/agent-check.mjs --mode candidate --base <目标主干提交> --json --out <仓外新文件>` 取得本次构建。需要下述固定回归或现有双仓配对工具时，直接把模式改为 `full`，不用先执行一次 candidate。普通文档跳过应用构建。未提交输入只产生草稿。共享主机上用 `gctl job run "$PWD" --` 托管重任务，交互验收期间释放构建队列。用合成身份和隔离数据，不能将预览地址当作数据隔离凭证。
3. AI 在与风险相称的隔离环境中亲自走通实际受影响的业务。有页面时从界面进入并刷新复核，后台工作需触发任务并追到最终结果。以存储和下游读回交叉核对。子任务交回原始需求、预期、实际、版本和未测项。保持有效通过项，失败先区分业务、代码、测试与环境，改动后重建受影响部分并复测。同因再失败时重查假设，不能降标、盲目重跑或无关重构。
4. [候选检查](../../scripts/candidate-check.mjs)在构建前选范围。CI 校验本次合并候选、受影响制品和必要工程回归，汇总核对提交。构建回执为 `built`，文档为 `documentation`，不签发业务结果。固定场景只由显式的本地完整检查执行。[反例测试](../../scripts/regression/candidate-check.test.mjs)覆盖范围、身份与错版拒绝。
5. 合入前核对最终提交、目标主线、实际制品、环境、测试证据和适用的非作者独审。双仓变更按真实依赖核对配对版本。共享完整实例从部署到验收和异步写入结束由一位主控持有，交还后才能换版。证据失效只重验受影响的结论，缺证先补齐。合并和生产发布分别授权。

[API 旅程](../../scripts/regression/candidate-api-e2e.test.mjs)从 [Compose 文件](../../docker-compose.yml) 取得 PostgreSQL 与 Redis 的固定镜像摘要。本地完整检查须已有相同镜像及可用的本机 Docker 服务。使用临时端口、空数据库、真实迁移、测试身份签发器和构建后的 API。两个工作空间分别读取公司列表和详情，核对交叉读取、缺权限和服务未就绪时拒绝写入且库内内容不变。该测试不证明受管写入、Temporal 执行、真实迁移或生产发布可用。涉及这些行为时按对应流程另验。

## 方法与证据

本机详细提示词和研究步骤可从 `/global/local-config/ai-workflow/README.md` 按需读取。外部研究受阻时保留已查证的项目事实，写明缺口。不能由一次检索无结果推断需要自研。用户要求大胆探索时，给出可衡量目标、反例、最小实验和停止条件。把希望实现的结果与已有证据分开。

检索列表、标题和摘要只能帮助发现候选。重要结论应给出实际打开的原文链接或源码位置，写清它支持的具体事实、适用版本和反例。未读原文时保留候选状态。仅有一个来源时标记已观察，独立交叉核对或项目实验支持的部分才可标记已验证。外部方案可行与本项目已通过验证要分别报告。

通过 T3 接手时，用本次实际运行的提供方实例、执行模型和工具回执确认能力。独立终端可能使用不同账号。遇到额度或认证问题，先核对相应实例的身份和用量，不跨账号推断，不在交付文件中记录完整账号或凭据。

## 长期维护与回归

以[产品范围](../product-scope.md)和[当前架构](../architecture/current.md)为长期依据。变更前查调用方、历史决定和失败案例，先说明必须保留的用户行为。重要取舍在对应模块现有文档记录日期、问题、替代路线、依据、代价和复审条件，关联真实回归，避免另立重复总纲。

本次保护的行为是停止请求必须保留首次时间，迟到的进度更新不能清除它。父任务正常结束且未明确停止时，允许尚未完成的子工作继续。

[长期回归](../../scripts/regression/discovery-stop.test.mjs)直接调用现有生产逻辑，仅用虚构材料。执行 `node --experimental-strip-types --test scripts/regression/discovery-stop.test.mjs`。本地 full 和 CI 都执行，fast 仅作快速检查。新增长期用例须有明确不变量、正常与失败对照、能使测试失败的反例，并同步登记到仓库检查、本地 full 和 CI。普通临时探针仍留在任务证据目录，不整目录放行。脚本和规则不得依赖个人目录。

[联系人头像回归](../../scripts/regression/contact-avatar.mjs)按文件逐项登记。本地 full 与 CI 的非文档构建均执行 `node scripts/regression/contact-avatar.mjs offline`，用合成输入核对[官网同卡归属](../../apps/api/scripts/test-website-avatar.mts)、[Exa 当次结果和历史回放](../../apps/api/scripts/test-exa-avatar.mts)、[来源授权及请求代理](../../apps/api/scripts/test-avatar-fetch.mts)、[历史补全](../../apps/api/scripts/test-backfill-contact-avatars.mts)和[企业刷新](../../apps/api/scripts/test-avatar-refresh.mts)。重点反例包括跨员工错配、来源撤权、标错后旧照片重新出现和过期任务覆盖进度。仅本地 full 在 API 构建和 Docker 旅程通过后执行 `node scripts/regression/contact-avatar.mjs lifecycle`，通过[隔离数据库与 HTTP](../../apps/api/scripts/test-avatar-lifecycle.mts)核验加密入库、跨空间拒读、审批和撤下。使用已有的固定 PostgreSQL 镜像及合成资料，脚本不拉取镜像或请求真实供应商。

[受管调查的原确认与执行预览](../../scripts/regression/employee-confirmation-evidence.test.mjs)调用已构建的确认、准入与执行服务，使用合成身份和事务。运行 `node --test scripts/regression/employee-confirmation-evidence.test.mjs`。只在首次确认时保存可选的 SaaS 内部引用。同号重放和旧记录不得补写。带引用的新准入须核对原确认人、实际用户与请求发起人。原确认回执不返回该引用，只有通过受管任务核验的新执行预览向 SaaS 返回原依据。引用本身不授予执行权。发布时先迁移引擎库，再切兼容引擎，最后按同版本合同切换 SaaS。真实迁移、历史数据、数据库隔离及跨服务一致性须另外核验。

[员工停权后的原调查保护](../../scripts/regression/employee-discovery-protection.test.mjs)用独立合成身份核登记与查回的用途、签发有效期、路由范围、重放和冲突。构建后执行 `node --test scripts/regression/employee-discovery-protection.test.mjs`。涉及原单写入时另用临时 PostgreSQL 验证同单并发、回滚、行级隔离和旧版兼容，保留[保护登记的边界](../../packages/contracts/INTEGRATION.md#员工暂停后的原单保护)。

2026-12-27，受管手动调查。引擎按原单确认员工保护后，停止新搜索、模型请求、联系人调查、评分及可追溯的补抓和重判。独立业务保留自身授权。保护登记和工作流实际结束分开核验。只看工作流取消结果可能漏掉已经发出的请求，查询回执又必须在原单处于 `RUNNING` 时入账。收尾使用原查询登记时间、查询时限与入账事务预算核对未决操作，等待前释放数据库连接，重试不刷新期限。当前最多预留 15 分 40 秒。超期仍未核实的操作保持原状，按原号核对，禁止推定成功、零费用或自动重发。更改查询时限、入账合同和活动取消策略时须复查此窗口。

本路径合并前在隔离环境部署候选构建，使用合成账号、临时数据库、实际后台进程、Temporal 和可计数的供应商替身，核对员工暂停、旧会话失效、自动核对、保护生效、在途入账、状态投影和事件确认。验证普通取消与保护叠加、心跳超时、重启、同公司另一调查、独立任务及默认关闭，确认没有多发请求、重复入账或重复结束通知。保留失败反例，修复后用相同条件复测。该检查不开放正式权限。

2026-12-28，补测收尾首次失败和多来源排队。新调度的收尾活动每次限时 17 分钟，覆盖原始 940 秒核对窗口和写回时间，查询仍限 15 分钟。已调度的旧活动沿用原时限。若来源在适配器内部因本次保护被拒，即使适配器返回空结果，整条查询仍待核，拒绝后返回的空值不记为零费用成功。其他来源的已确认回包、同一来源先前返回的记录和已知费用仍按原准入规则存证和入账，费用明细标注 `settlement=confirmed_providers_only`。该标记不能证明整条查询成功、总费用已知或存在可交付线索。

同一来源的后续请求因本次员工保护被拒时，按原查询核对已完成的分段。地图网格和公开搜索只保留已经返回的工具金额及已形成的公司记录。目录提取仍需经过原有来源、去重、限量和血缘检查。模型搜索里的未确认候选不能转为公司。模型用量另计，工具返回的金额只反映已知部分，不能据此认定外部供应商实际扣款。验收应分别覆盖首次被拒、已付费空结果、部分有结果、并发回包、正常完成、其他控制错误与原号重放。

新版 SaaS 以 `X-Employee-Evidence-Version: 1` 请求受管执行预览，正式执行携带 `X-Employee-Evidence-Ref`。引擎仅在新准入时核实这两处单值请求头。带有员工证据的原确认必须同时满足原身份、任务权限和对应的校验要求。旧键已受理和已拒绝的回执按原流程核对。原业务摘要与执行快照不变。切换前暂停相关新增写入，排空旧实例与在途请求后再验证恢复。

[优先复核热点](../../apps/api/src/temporal/discovery.streaming.activities.ts)在多条业务路径间共享。修改前查最近提交、同文件在途工作和上下游，指定唯一写入人。文件超过 1000 行仅作筛查提示。修改高频共享逻辑时先固定行为，评估能否用现有接口或独立模块缩小改动范围，禁止为行数而搬代码。涉及核心路径的独审必须比对原始目标和最终差异，并保留退回与复验记录。
