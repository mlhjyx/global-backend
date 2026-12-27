# Backend AI 开发工作流

## 用户入口

用户不需要记住提示词编号或触发词，只需描述目标、问题、想法或期望结果。模型根据任务类型自动选择工作模式，并在复杂任务开始时说明目标理解、研究范围、验证方式和是否需要独立审查。

## 任务路由

- Bug 先查根因、复现首处偏差和回归范围。
- 新功能先查目标、入口、生命周期、合同和现有实现。
- 新依赖、算法、框架、协议、通用基础设施、重复疑难缺陷和自研替代触发反手搓。
- 用户要求大胆探索时进入 X 目标放大模式。
- 核心新模块、跨仓合同、框架选型和高风险变更使用独立审查。

## 反手搓

模型训练记忆只能提供搜索线索。先检查 PostgreSQL、Temporal、Redis、NestJS、Prisma 和仓库已有脚本能否消除整层自研，再查官方文档、源码、成熟开源项目、论文、标准、基准和真实系统。形成主要来源、独立来源、项目证据、支持证据、反方证据和论证链。实验前由独立角色使用用户原始需求逐字文本重新搜索。

采用、扩展、包装、Fork 和自研都需要记录理由。适配层只允许接口粘合、DTO 映射、参数转换和显式业务编排。重试、缓存、限流、协议解析、状态机、并发池、算法和安全机制不得伪装成胶水。

## Backend 约束

- 模型任务、提示词、推理档、路由或缓存变化同步模型任务登记和变更记录。
- 保护来源证据、Temporal 历史重放、合同兼容、鉴权、RLS 和租户隔离。
- 代码、测试或构建行为变更后运行仓库现有验证入口。
- 常规测试探针遵守仓库检查规则，临时证据放在批准的任务证据目录。
- 生产、真实数据、外发、付费、权限、迁移、删除和不可逆动作按账号和 RUNBOOK 规则处理。

## 代码与文档索引（gainos-index + QMD）

- 代码定位、调用链、字段追踪或跨仓影响面优先用 `gainos-index` MCP（`gainos_need`、`gainos_batch`、`gainos_field`、`detect_changes`、`trace_path`）或 CLI `/global/gainos-index` 完成首轮检索，再精确读源码核实。
- 在独立 worktree 中可用 `/global/gainos-index` 查主线基线并结合本树 `git diff` 核对未提交改动；QMD 命中仅作 `reference_only` 静态参考。
- 跨仓已拍板定稿以 `/global/docs/README.md` 为准，未拍板草案位于 `/global/proposals/`，一次性执行留证按月落入 `/global/deliverables/runs/YYYY-MM/`。

## 本地检查与回执

在本仓库里用当前工作树的 [检查脚本](../../scripts/agent-check.mjs)。先按根 package.json 选择 Node 与 pnpm，目录名可以与项目名不同。

- 快速检查使用 `node scripts/agent-check.mjs --mode fast --json`，覆盖基线差异和改动的 JavaScript 语法。只检查这些内容，不能证明 TypeScript、功能或集成正确。
- 本地完整检查使用 `node scripts/agent-check.mjs --mode full --json`，会构建合同、生成 Prisma Client、构建 API 并运行 API lint。缺少必需依赖时应先恢复锁定依赖。模型任务与引擎合同时另查 scripts/check-model-task-registry.mjs 和 scripts/check-engine-contracts.mjs。
- 以明确范围进行审查时，传入 `--base <完整提交号>`。用 `--out <任务证据路径>` 保留回执。退出码 0 表示所选检查通过，1 表示失败，2 表示证据不完整。远端 CI 另计。

[Codex](../../.codex/hooks.json) 和 [Antigravity](../../.agents/hooks.json) 从各自项目入口调用同一个 [Stop 脚本](../../scripts/agent-stop-hook.mjs)。仅检查 fast，首个确定失败最多请求一次续修，保留原任务权限。续修后仍失败、检查不完整或工具不可用时，报告剩余问题。默认回执目录为 `/tmp/gainos-agent-check`，可用 `AGENT_CHECK_RECEIPT_DIR` 指定独立目录。宿主退出成功时仍需核对回执。

从工作区父目录启动、宿主未加载项目配置或 Hook 尚未受信任时，在目标仓库手动运行对应检查。新工作树先核对项目规则、脚本和信任状态。需要回滚时先停用受影响的项目 Hook，再按本次版本和差异恢复对应文件，保留其他工作。

本机优先使用已安装的 fnm Node 22.23.4。其他机器会回退到 PATH，运行前应核对根包要求的 Node 版本。不满足时报告环境缺口，不调整全机默认值。

## 方法与证据

本机详细提示词和研究步骤可从 `/global/local-config/ai-workflow/README.md` 按需读取。外部研究受阻时保留已查证的项目事实，写明缺口。不能由一次检索无结果推断需要自研。用户要求大胆探索时，给出可衡量目标、反例、最小实验和停止条件。把希望实现的结果与已有证据分开。

检索列表、标题和摘要只能帮助发现候选。重要结论应给出实际打开的原文链接或源码位置，写清它支持的具体事实、适用版本和反例。未读原文时保留候选状态。仅有一个来源时标记已观察，独立交叉核对或项目实验支持的部分才可标记已验证。外部方案可行与本项目已通过验证要分别报告。

通过 T3 接手时，用本次实际运行的提供方实例、执行模型和工具回执确认能力。独立终端可能使用不同账号。遇到额度或认证问题，先核对相应实例的身份和用量，不跨账号推断，不在交付文件中记录完整账号或凭据。

## 长期维护与回归

以[产品范围](../product-scope.md)和[当前架构](../architecture/current.md)为长期依据。变更前查调用方、历史决定和失败案例，先说明必须保留的用户行为。重要取舍在对应模块现有文档记录日期、问题、替代路线、依据、代价和复审条件，关联真实回归，避免另立重复总纲。

本次保护的行为是停止请求必须保留首次时间，迟到的进度更新不能清除它。父任务正常结束且未明确停止时，允许尚未完成的子工作继续。

[长期回归](../../scripts/regression/discovery-stop.test.mjs)直接调用现有生产逻辑，仅用虚构材料。执行 `node --experimental-strip-types --test scripts/regression/discovery-stop.test.mjs`。本地 full 和 CI 都执行，fast 仅作快速检查。新增长期用例须有明确不变量、正常与失败对照、能使测试失败的反例，并同步登记到仓库检查、本地 full 和 CI。普通临时探针仍留在任务证据目录，不整目录放行。脚本和规则不得依赖个人目录。

[受管调查的原确认与执行预览](../../scripts/regression/employee-confirmation-evidence.test.mjs)调用已构建的确认、准入与执行服务，使用合成身份和事务。运行 `node --test scripts/regression/employee-confirmation-evidence.test.mjs`。只在首次确认时保存可选的 SaaS 内部引用。同号重放和旧记录不得补写。带引用的新准入须核对原确认人、实际用户与请求发起人。原确认回执不返回该引用，只有通过受管任务核验的新执行预览向 SaaS 返回原依据。引用本身不授予执行权。发布时先迁移引擎库，再切兼容引擎，最后按同版本合同切换 SaaS。真实迁移、历史数据、数据库隔离及跨服务一致性须另外核验。

[员工停权后的原调查保护](../../scripts/regression/employee-discovery-protection.test.mjs)用独立合成身份核登记与查回的用途、签发有效期、路由范围、重放和冲突。构建后执行 `node --test scripts/regression/employee-discovery-protection.test.mjs`。涉及原单写入时另用临时 PostgreSQL 验证同单并发、回滚、行级隔离和旧版兼容，保留[保护登记的边界](../../packages/contracts/INTEGRATION.md#员工暂停后的原单保护)。

新版 SaaS 以 `X-Employee-Evidence-Version: 1` 请求受管执行预览，正式执行携带 `X-Employee-Evidence-Ref`。引擎仅在新准入时核实这两处单值请求头。带有员工证据的原确认必须同时满足原身份、任务权限和对应的校验要求。旧键已受理和已拒绝的回执按原流程核对。原业务摘要与执行快照不变。切换前暂停相关新增写入，排空旧实例与在途请求后再验证恢复。

[优先复核热点](../../apps/api/src/temporal/discovery.streaming.activities.ts)在多条业务路径间共享。修改前查最近提交、同文件在途工作和上下游，指定唯一写入人。文件超过 1000 行仅作筛查提示。修改高频共享逻辑时先固定行为，评估能否用现有接口或独立模块缩小改动范围，禁止为行数而搬代码。涉及核心路径的独审必须比对原始目标和最终差异，并保留退回与复验记录。
