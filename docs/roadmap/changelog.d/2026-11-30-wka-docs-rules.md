---
date: 2026-11-30
pr:
title: Consolidate Backend execution rules and clarify task ownership
---

- 起因：开工、写入、审查与合并规则分散在多个入口，部分角色描述仍沿用旧的开发分工。
- 改动：执行规则按仓库规则、开发流程、贡献指南、运行模型和导航指南各自的职责维护，其他入口引用对应章节。主控身份与默认派工按已批准的运行模型统一，补齐现役文档的角色表述，修复审查发现，并把负责人补充的主控职责并入原有条款。
- 测试：本地执行 `pnpm docs:verify`、`node --test scripts/governance-document-drift.spec.mjs`、`node --test scripts/governance-changelog-fragments.spec.mjs`、`pnpm governance:verify`（含 `pnpm governance:test`）、`python3 -I -B -m unittest discover -s scripts/agent-team -p 'test_*.py' -v`、`node scripts/governance-changelog-fragments.mjs require --base origin/main --head HEAD`、提交钩子的 `gitleaks git --staged --redact --no-banner --exit-code 1`。
- 未做：门户与 Site Builder 专题、文档治理机检政策、产品代码和运行配置由各自范围处理。
