# 第三方技能来源与许可

## 1. 边界

- **快照 ≠ 已导入**。`snapshots/` 是上游原文（已排除 `evals/` 与 `scripts/`，文件以 `.md.txt` 归档），只用于审计、哈希钉住和去营销化编辑的基线。真正进入运行时的是 S1 生成的衍生版，衍生版必须保留 SPDX、来源与改动说明。
- **不执行任何外部 `scripts/`**。v1 直接排除携带 `scripts/` 的技能；运行时不加载、不执行技能目录中的可执行文件。
- **`allowed-tools` 仅提示**。执行边界由绑定 AI Task 的 ToolBroker 白名单强制；S0 v0 要求技能声明的 `allowed-tools` 与任务契约的 `allowedTools` 集合严格相等。
- **发送、CRM 写、名单/数据对外导出一律走审批链**：ActionProposal → Policy → 审批 → ExecutionAuthorization → ToolBroker。
- **厂商技能必须去营销化**，登记 owner 与退出计划。owner 已统一登记为「产品负责人 + 平台工程（本工作区）」（2026-11-08 产品负责人确认）；引入第三方 owner 时再改。

## 2. 目录

| 路径 | 内容 |
| --- | --- |
| [`THIRD_PARTY_SKILLS.json`](THIRD_PARTY_SKILLS.json) | 机器清单：3 个来源、14 个技能；每项含 repo、commit、原路径、SPDX、author、许可证路径、快照路径与 SHA-256、校验结论、安全映射、建议批次、owner/退出计划 |
| [`THIRD_PARTY_SKILLS.schema.json`](THIRD_PARTY_SKILLS.schema.json) | 清单的 JSON Schema（draft 2020-12），供 S1 CI 校验 |
| [`licenses/`](licenses/) | 三个来源的许可证原文（Apache-2.0 / MIT / MIT）与 `CHECKSUMS.sha256` |
| `snapshots/<source>/<skill>/` | 上游 `SKILL.md` 与 `references/`，归档为 `.md.txt`（逐字节原文；避免 docs 校验把上游文本当受控文档，也避免第三方内容在文档站渲染）；每个来源目录下 `CHECKSUMS.sha256` 可逐文件校验 |

## 3. 口径（D-MA-5）

| 主题 | 规则 |
| --- | --- |
| 许可三档硬门 | MIT / Apache-2.0 可导入并保留许可证与来源；AGPL-3.0 / GPL / BSL 仅借鉴模式、不复制正文；无许可证只能 clean-room 重写 |
| 钉版本 | 每个技能固定到 commit；快照与许可证均带 SHA-256，更新上游等于新增快照，不在原地改动 |
| 默认不执行 scripts | 技能目录中的 `scripts/` 不执行；v1 进一步排除所有携带 `scripts/` 的技能 |
| allowed-tools | 只是声明与提示，真正生效的是 ToolBroker 的任务级白名单 |
| 动作分级 | 读取与生成可自动；发送、CRM 写、对外导出必须审批；无人在场的定时运行不得执行内容触发的动作 |
| 厂商技能 | 去营销化审校（删除赞助商标记、集成推广表、作者付费通讯链接），标 owner 与退出计划 |
