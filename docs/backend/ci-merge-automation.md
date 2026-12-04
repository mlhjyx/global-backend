# CI、合并与镜像发布

本页说明本仓的 CI 检查规则、自动构建与推送镜像流程、宿主切换核验标准，以及主分支保护的应急恢复步骤。PR 格式、审查级别和 squash 合并规范见 `/global/AGENTS.md` §1 与 [贡献指南](../../CONTRIBUTING.md)。

## PR 必过检查与触发范围

目标分支 `main` 由 GitHub `protect-main` ruleset 保护，必过检查为：

- **`build · typecheck · test`**。上游任务有失败或取消时汇总失败，按路径跳过的任务视为通过。
- **`gitleaks 密钥扫描`**。PR 的扫描规则与忽略清单取自 base 提交。

[ci.yml](../../.github/workflows/ci.yml) 在 PR 打开、更新、重新打开、添加或移除标签时运行，也可手动触发。

- **每次运行**都会扫描密钥，并在 `API build and contracts` 中冻结安装、构建 `@global/contracts`、生成 Prisma Client、构建 `@global/api`（含 TypeScript 类型检查）、运行 ESLint 与 Raw SQL 检查（G17）、重导出 OpenAPI 并校验零漂移。
- **PR 接口兼容检查**用 `oasdiff` 对比 base 和 head 的 OpenAPI 文件，发现 `ERR` 级别的破坏性变更时失败。带 `breaking-api` 标签的 PR 跳过此项。
- **PR 按改动路径触发以下检查**。
  - 改动数据库与迁移路径时，运行 `Database checks`。见 [数据库与安全静态检查](ci-gates.md)。
  - 改动 Dockerfile、运行编排、运行镜像发布工作流、依赖锁文件或启动脚本时，运行 `Runtime image build and startup`，构建不可变 OCI 镜像并离线冒烟。
  - 改动 `infra/temporal-platform/server/` 时，运行 `Temporal Go build`。
- **手动触发**会执行基础检查及上述三项按路径触发的检查。

## 镜像发布

- **引擎运行镜像**：[publish-runtime-image.yml](../../.github/workflows/publish-runtime-image.yml) 在每次 `main` 更新后自动运行（也可从 `main` 手动重跑）。工作流从该精确提交构建包含 `api` 和 `customer-worker` 两个入口的不可变 OCI 镜像，执行离线冒烟检查，通过后按完整 40 位提交 SHA 推送到 `ghcr.io/mlhjyx/global-backend:<完整SHA>`，并在运行摘要里输出确切的镜像 digest（`ghcr.io/mlhjyx/global-backend@sha256:...`）。若该 SHA 标签已存在且通过冒烟，则直接复用。构建时从 GHCR 的 `runtime-image-main` 标签读取并尝试更新缓存，缓存导出失败时仍继续发布。
- **客户 Temporal 平台镜像**：[publish-temporal-platform-image.yml](../../.github/workflows/publish-temporal-platform-image.yml) 仅从 `main` 手动触发，发布到 `ghcr.io/mlhjyx/global-temporal-platform` 并保留部署准入所需的 registry provenance，详见 [客户 Temporal 运维](../../infra/temporal-platform/runbook.md#原生镜像发布与部署)。

## 宿主切换、核验与回退

镜像发布本身不会改动宿主机。本机切换由运维按 `/global/local-config/RUNBOOK.md` §2 执行：

```bash
gctl switch-backend ghcr.io/mlhjyx/global-backend:<完整SHA> --note "<切换原因>"
```

镜像包含新数据库迁移时，在镜像源提交的干净工作树执行前向迁移（配合 `--with-migrations <checkout>`），先备份数据库、确认没有在跑的 `discovery_run`，再停 API 与 Worker 跑迁移。

切换完成后必须做精确读回，不凭源码目录或本地标签推断运行版本：

1. 核对 `global-api` 与 `global-worker` 运行的是同一个审批 digest 的镜像，且以 UID/GID `10001` 运行，同一 Temporal 任务队列上不存在两个不同 digest 的活跃 Worker。
2. 调用 `/api/v1/health/build`，核对构建提交、镜像摘要、清单、SBOM、Prisma schema 和迁移版本全部匹配。
3. 调用 `/api/v1/health/ready`，核对所有依赖组件与 API / Worker / Relay 租约全部处于就绪状态且发布身份一致。

**回退边界**：无破坏性迁移时，直接切回上一个已发布的 N-1 精确镜像摘要，绝不现场重新构建 N-1。如果前向迁移已导致库结构与 N-1 不兼容，保持新寻源准入暂停，按授权选择前向修复或用切换前备份恢复数据库后再回退。

## `protect-main` 应急流程

本仓已移除管理员常设绕过（`bypass_actors: []`）。遇到 GitHub Actions 平台故障导致必需检查无法产出，或必须立刻止血回退主线时，只允许产品负责人本人按以下步骤操作，**研发 Agent 不得自行修改 ruleset、仓库设置或分支保护权限**：

1. **冻结常规合并与发布**。
2. **登记应急记录**：写明故障现象、精确提交 SHA、唯一必要动作、授权者、操作者与恢复截止时间。
3. **备份当前 ruleset 配置**：由产品负责人本人先导出保存完整 JSON。
4. **最小临时修改并执行**：在 GitHub 网页只做完成这一项动作所需的最小改动，不顺带合入其他改动。
5. **立即恢复并读回**：动作完成后（无论成功、失败或中止，或到达截止时间）立即恢复原 ruleset，读回确认 `strict_required_status_checks_policy: true`、必需检查绑定 `integration_id: 15368`、仅允许 `squash`、`bypass_actors: []`、`current_user_can_bypass: "never"`。
6. **核对后解冻**：核对 rule-suite 记录、主线最新状态及至少一个应被规则拒绝的反例；如无法恢复保护，继续维持冻结并由产品负责人处置。
