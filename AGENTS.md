# 引擎

- [模型任务](docs/backend/model-governance.md)改提示词、模型、推理档、路由或缓存时，同步[台账](docs/governance/model-task-registry.json)与变更记录，用固定样本核对实际作答、回退和效果。
- 单一来源失败时保留其他来源的证据，区分未调用、空结果和反证。个人数据不跨租户复用。核对采纳、禁联和退订对下游的影响。
- 工作流变更要考虑历史重放。接口下线先确认 [SaaS 已停用并上线](packages/contracts/README.md#saas-消费兼容顺序)。
