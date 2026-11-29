---
date: 2026-11-29
pr:
title: Fold the long-term multi-model execution method into GUIDE-AIDEV-001 v1.2
---

- 起因：《长期通用智能研发与任务执行总纲》v1.1 经工作区架构专项（`global-wka-20261129`）审查修订为 v1.2，产品负责人 2026-11-29 批准以原位修订 `GUIDE-AIDEV-001` 落地，并批准长期调度授权（主控 Opus 5.5 / Extra High，GPT 统一 Standard，主控决定模型、档位、分工与必要独立审查，只覆盖调度方法）。
- 改动：
  - `docs/ai-development/operating-model.md`：§1–§9 原文保留并衔接增补（§3.4 不变，§7 标题改为「标准开发流程」）；新增 §10–§16 多模型执行方法（适用与效力、角色与调度权、总控档位、GPT Standard 与配置问题处理、能力参考池、任务等级 T1–T4、派工先登记、任务卡、按角色加载、模型记录三列、Claude 额度、独立判断与两步反审、账本与接管、事实/安全/费用/质量、Skills 与工具适配、持续改进）与 §17 修订记录。
  - `AGENTS.md` §5 与 `docs/ai-development/README.md`：「Codex 按 Claude Code 指派」的旧表述改为与 v1.2 一致的总控派工口径；合并授权（`DEC-AIDEV-004`）与其他条款不变。
- 测试：`pnpm docs:verify`；`node --test scripts/governance-document-drift.spec.mjs`；`gitleaks`。
- 未做：v1.1 的产品体验与设计原则不并入本指南，按原裁决留给后续前端规范处理；接管演练按 §14.3 延后到首次真实需要前。
