# 引擎工作规则

- 项目入口：[Backend AI 开发工作流](docs/governance/ai-workflow.md) · [模块验证地图](docs/verification-map.md)；全局原则、提示词路由、证据分级与四类风险见账号规则与 `/global/AGENTS.md`。
- **反手搓、禁硬编码与开源许可红线**：先查实际消费包 `package.json` 已装依赖（如 `apps/api` 已装 `tldts`、`libphonenumber-js`、`csv-parse`、`LinkeDOM`、`fast-xml-parser`、`Ajv`/`Zod`）与 Node 22 原生 API（`Intl.*`、`StringDecoder`）/ Postgres / Temporal / Redis，再选宽松商用开源库（核实代码+内嵌数据集+权重三层 SPDX，仅限 MIT/Apache-2.0/BSD/ISC/MIT-0/Unlicense/CC0/CC-BY，**严禁新增 AGPL/GPL/LGPL/ODbL/CC-BY-SA/CC-BY-NC/BUSL/ELv2/SSPL 或 `ee/` 专有目录**；注意 `BSL-1.0` 为 Boost 宽松许可，不与 `BUSL` 混淆）。禁止手搓或硬编码：① 国家/ISO/区号/时区/节假日；② 语种检测/简繁/币种；③ 域名后缀/邮箱/电话/企业法律后缀；④ MIME/HTML/CSV/XML/ZIP/PDF/robots 解析；⑤ HTTP 重试/限流/熔断/并发池；⑥ 行业词表与外部源选择器（须走声明式 Pack 配置，禁静默兜底）；⑦ 正则从自然语言反抽结构化分数。涉及解析/流编码/重试/时区多语种/模板插值/防 ReDoS 须附最小对抗样本，改动去重/退订/禁联归一化须核对历史存量键双兼容；保留已标注权威出处与生成脚本的参考快照及核心业务判定。
- **架构与文档同步**：主力入口、架构边界或共享契约发生实质变化时同步更新受影响的 `README.md` 与 `docs/` 并归零断链（局部内部小修不无故重写 README）。
- **模型治理**：修改[模型任务](docs/backend/model-governance.md)的提示词、模型、推理档、路由或缓存时，同步[台账](docs/governance/model-task-registry.json)与变更记录，用固定样本核对作答、回退和效果。产品代码经 `global-new-api` 运行，开发协作模型与其分离。
- **证据与隔离不变量**：单一来源失败不得抹掉其他来源证据，区分未调用、空结果与反证；个人数据不跨租户复用，核对采纳、禁联与退订对下游的影响。
- **兼容与重放**：工作流变更须兼容 Temporal 历史重放；接口下线前先确认 [SaaS 已停用并上线](packages/contracts/README.md#saas-消费兼容顺序)。
- **代码定位与验证**：先用 `gainos-index` MCP 或 `/global/gainos-index need|docs|batch` 查主线，独立 worktree 结合 `git diff` 核对未提交改动；改动后按[验证地图](docs/verification-map.md)跑仓库检查并在隔离候选上亲自验证实际业务结果（CI 与 Stop `fast` 快检不检查 TS/Prisma，不能单独签收）。
