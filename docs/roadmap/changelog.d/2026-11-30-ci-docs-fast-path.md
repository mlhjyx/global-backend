---
date: 2026-11-30
pr: 1193
title: feat(ci): 文档快路径跳过无关准备并修复锚点、TMPDIR 与权限交叉核对问题
---

- 起因：纯文档 PR 上多个必需叶子仍执行 checkout、Node/pnpm 准备及空起 PostgreSQL 服务容器，消耗约 270–285 runner 秒；同时存在三项已登记小问题——文档锚点 slugger 合并连续连字符造成 3 条固定误报、`verify-disposable.sh` 在非 `/tmp` `TMPDIR` 下拒收测试锁路径、`governance-ci-downgrade.mjs` 交叉核对标量权限分支未断言映射为空。
- 改动：
  - 在 `.github/workflows/ci.yml` 中为 `build-test-oci`、`build-test-temporal-go`、`build-test-unit`、`build-test-pg`、`build-test-pg-disposable`、`build-test-manufacturer`、`contracts` 与 `main-buildcache` 的按范围可跳过准备步骤补齐 scope `if` 条件，并使 `build-test-pg` 的 PostgreSQL 服务镜像仅在 `renderer-visual-scope` 成功且 `run_code == 'false'`、`run_db_tests == 'false'` 时取空串（任何缺失、未知或分类失败均回退真实锁定镜像）；同步更新 `scripts/fixtures/ci-required-leaf-steps.json` 与拓扑测试；保留所有必需作业、fail-closed 守卫与 `build-test` 汇聚步骤不变。
  - 修正 `scripts/governance-docs-markdown.mjs` 的 `githubSlugs` 仅将普通空格替换为连字符并移除制表符等非空格空白以严格对齐 GitHub 锚点规则，补齐 `scripts/docs-drift-report.spec.mjs` 回归单测，并同步修正 `docs/` 内 11 处单连字符 changelog 锚点链接。
  - 在 `infra/temporal-platform/test-support/verify-disposable.sh` 中于打开锁文件前以 `realpath -e` 解析实际目录并做白名单与无符号链接祖先/末级校验（拒绝 `/`、`//`、`/.`、`/..` 等等价根及符号链接祖先），并在 `scripts/temporal-platform-infrastructure-contract.spec.mjs` 补充非 `/tmp` `TMPDIR` 正向及等价根、符号链接祖先/末级、`..`、相对路径反例测试。
  - 在 `scripts/governance-ci-downgrade.mjs` 的 `permissionsOf` 标量分支补齐空映射断言并修复 `parseTopLevelSurface` 遇含点号未知顶层键时的 section 重置，在 `scripts/governance-ci-downgrade.spec.mjs` 补齐单测。
- 测试：本地通过 `governance-ci-topology.spec.mjs`、`governance-ci-downgrade.spec.mjs`、`governance-ci-history.spec.mjs`、`governance-ci-nonempty-tests.spec.mjs`、`docs-drift-report.spec.mjs`、`temporal-platform-infrastructure-contract.spec.mjs`（含非 `/tmp` `TMPDIR` 运行）、`pnpm governance:verify`、`pnpm docs:verify`、`governance-document-drift.spec.mjs`、changelog 片段检查与 `gitleaks`；在托管 CI 实测代码路径与文档快路径（含空服务容器镜像行为）。
- 未做：未修改 `build-test-renderer` 的无条件 `Renderer contract tests` 断言及 `build-test-core` 的无条件 `Docs governance` 准备步骤；Canary 路径过滤（E4）与编译产物复用实验（4b-2）按专项拆分另行处理。

> 历史记录。相关检测器、O-C 回执和重跑审批规则的现状见 [2026-12-01 退役决定](../../governance/conflict-register.md#114-2026-12-01-ci-门禁简化决定)。
