# AI 辅助开发协作入口

> 文档 ID：`GUIDE-AIDEV-000`
> 层级：`L5 / Guide`
> 生命周期：`GUIDE`
> 维护 Owner：`OWN-DOC-GOV（当前 UNASSIGNED）`
> 产品批准：[`DEC-AIDEV-001`](../governance/conflict-register.md#11-aidev-gate-1-已批准决策)
> 最后核验：2026-11-29，`origin/main@3197c57a91d0957794fbdc45799cc14a32d9484c`

产品负责人明确业务目标、优先级、风险取舍与验收。接收完整任务并在账本登记的顶层会话担任主控，组织 GPT、Gemini 按任务开展专业工作，角色与默认派工见 [运行模型 §11](operating-model.md#11-角色与调度权)。

开工遵循工作区启动规则和 [AGENTS.md](../../AGENTS.md)，专题按下表选读，项目事实从[文档门户](../README.md)定位。工具试点按[记忆与知识政策](memory-and-context-policy.md)核对授权。

## 1. 按任务阅读

| 你现在要解决的问题                    | 阅读入口                                                 | 产出                             |
| ------------------------------------- | -------------------------------------------------------- | -------------------------------- |
| 不知道怎样把想法交给开发              | [非技术需求与业务验收](requirement-and-acceptance.md)    | 需求合同、验收路径、交付证据清单 |
| 不知道当前处于什么模式、谁负责什么    | [AI 辅助开发运行模型](operating-model.md)                | 模式、职责、升级规则、风险闭环、多模型调度与交接 |
| 不知道 Obsidian、记忆或代码图能否相信 | [记忆、知识与派生认知政策](memory-and-context-policy.md) | 事实优先级、写入边界、工具试点门和 `memoryctl` |
| 改代码前不知道影响哪些业务、工作流与数据 | [代码智能使用与边界](code-intelligence.md) | 当前 worktree 的派生影响地图、未知项和源码证据 |
| 静态关系不知道是否在开发环境真实发生 | [代码智能使用与边界](code-intelligence.md#32-开发环境运行证据) | 元数据运行证据、静态/运行差异和无法证明项 |

第一次提出需求时，说明谁遇到了什么问题、希望得到什么结果。主控按[非技术需求与业务验收](requirement-and-acceptance.md)组织澄清，并把涉及业务取舍的问题交产品负责人决定。

## 2. 本指南负责与不负责

本页提供协作材料的入口。模式、角色、升级与交付方法见[运行模型](operating-model.md)，工具试点与知识权限见[记忆与知识政策](memory-and-context-policy.md)。

## 3. 事实冲突时怎么处理

查 [AGENTS.md §1](../../AGENTS.md#1-权威顺序) 的事实与冲突处理规则，按[术语、事实状态与责任词典](../governance/terminology-and-status.md)定位主管 Owner。证据缺失或需要裁决的事项由主控按[运行模型 §5](operating-model.md#5-什么问题必须找产品负责人)汇报。
