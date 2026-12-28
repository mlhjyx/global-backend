# 引擎工作规则

- [Backend AI 开发工作流](docs/governance/ai-workflow.md)是项目级稳定入口。用户不需要记住提示词编号或触发词，模型按任务自动路由。
- [模型任务](docs/backend/model-governance.md)改提示词、模型、推理档、路由或缓存时，同步[台账](docs/governance/model-task-registry.json)与变更记录，用固定样本核对实际作答、回退和效果。
- 本项目开发工作流按用户当前选择和已批准运行时执行。产品代码中的协议或兼容层继续经 `global-new-api` 运行。只有任务明确涉及产品运行时且通过对应人工门时，才按现有路由核对其结果。
- 账号规则和 `/global/AGENTS.md` 中的自动路由、反手搓、证据状态和四类风险边界同样适用于本项目。
- 单一来源失败时保留其他来源证据，区分未调用、空结果和反证。个人数据不跨租户复用，核对采纳、禁联和退订对下游的影响。
- 工作流变更要考虑历史重放。接口下线先确认 [SaaS 已停用并上线](packages/contracts/README.md#saas-消费兼容顺序)。
- 改动运行时或 API 合同前使用适用的策略和合同检查。改动代码、测试或构建行为后运行仓库验证入口。主控按影响选验证范围，在隔离候选上亲自从业务入口操作到最终结果，核对实际版本、制品和适用独审。子任务交回实测证据。CI 构建和固定回归不能单独签收当前需求。缺证、失败或版本变动时先修复、重建并复测。
- 涉及代码定位、跨仓影响面、合同链路或业务/流程文档查询，先用 `gainos-index` MCP 或 `/global/gainos-index need|docs|catalog`（独立 worktree 结合 `git diff` 核对未提交改动）；跨仓已拍板总纲见 `/global/docs/README.md`，执行留证按月落入 `/global/deliverables/runs/YYYY-MM/`。
