---
date: 2026-11-30
pr:
title: Clarify the controller role and default dispatch, and point GUIDE-AIDEV-001 at the SaaS product experience requirements
---

- 起因：产品负责人 2026-11-30 要求正式承接《长期通用智能研发与任务执行总纲》v1.1 第六章（产品体验与设计质量），但不把整章追加进执行方法、不新增全员必读的附录。
- 改动：`docs/ai-development/operating-model.md` 新增 §12.7，写明何时读取产品体验规范、正式入口（SaaS 界面设计准则的 UX-01–UX-16 与设计系统）、任务卡与验收如何引用；§10.1 不再写「不并入」，改为指向正式来源；§4 写明已授权范围内的一致性、间距、样式与文案修正由团队处理，产品方向、新业务规则与重大交互或视觉取舍才升级（与 `/global/AGENTS.md` §1 一致）。补明主控身份、默认派工、任务卡边界与成果核验方式。
- 测试：`pnpm docs:verify`；`node --test scripts/governance-document-drift.spec.mjs`；`gitleaks`。
- 未做：要求正文与冲突对齐在 SaaS 仓同批提交；无障碍版本（WCAG 2.1 AA 与 2.2 AA）等待负责人裁决，本次不改。
