# CI、合并与镜像发布

本页说明本仓的 CI 检查规则、镜像发布流程、宿主切换核验标准，以及主分支保护的应急恢复步骤。PR 格式、审查级别和 squash 合并规范见 [Backend 工作规则](../../AGENTS.md)、[Backend AI 开发工作流](../governance/ai-workflow.md) 与 [贡献指南](../../CONTRIBUTING.md)。

## PR 必过检查与触发范围

目标分支 `main` 由 GitHub `protect-main` ruleset 保护，必过检查为：

- **`build · typecheck · test`**。上游任务有失败或取消时汇总失败，按路径跳过的任务视为通过。
- **`gitleaks 密钥扫描`**。PR 的扫描规则与忽略清单取自 base 提交。

[ci.yml](../../.github/workflows/ci.yml) 仅在 PR 打开、更新、重新打开、添加或移除标签时运行。

- **每次运行**都会扫描密钥，并在 `API build and contracts` 中冻结安装、构建 `@global/contracts`、生成 Prisma Client、构建 `@global/api`（含 TypeScript 类型检查）、核对模型台账与技能目录，运行 ESLint 与 Raw SQL 检查（G17）、重导出 OpenAPI 并校验零漂移。
- **PR 接口兼容检查**用 `oasdiff` 对比 PR 合并提交的第一父提交与合并结果中的 OpenAPI 文件，发现 `ERR` 级别的破坏性变更时失败。带 `breaking-api` 标签的 PR 跳过此项。
- **PR 按改动路径触发以下检查**。
  - 改动数据库与迁移路径时，运行 `Database checks`。见 [数据库与安全静态检查](ci-gates.md)。
  - 改动 Dockerfile、运行编排、依赖锁文件或启动脚本时，运行 `Runtime image build and startup`，构建不可变 OCI 镜像并离线冒烟。
  - 改动 `infra/temporal-platform/server/` 时，运行 `Temporal Go build`。

## 镜像发布

- **引擎运行镜像**由运维在本机用 `gctl build-backend` 按 `main` 上的完整 40 位提交号构建并离线冒烟。镜像包含 `api` 和 `customer-worker` 两个入口，验收通过后保留提交标签 `global-backend-local:<完整SHA>`。操作步骤见工作区 `/global/local-config/RUNBOOK.md` §2。
- **客户 Temporal 平台镜像**：[publish-temporal-platform-image.yml](../../.github/workflows/publish-temporal-platform-image.yml) 仅从 `main` 手动触发，发布到 `ghcr.io/mlhjyx/global-temporal-platform` 并保留部署准入所需的 registry provenance，详见 [客户 Temporal 运维](../../infra/temporal-platform/runbook.md#原生镜像发布与部署)。

## 宿主切换、核验与回退

构建和冒烟完成后，运维按工作区 `/global/local-config/RUNBOOK.md` §2 先演练再换版。

```bash
gctl switch-backend "local:$SHA" --note "<切换原因>" --dry-run
```

镜像包含新数据库迁移时，在镜像源提交的干净工作树执行前向迁移（配合 `--with-migrations <checkout>`），先备份数据库、确认没有在跑的 `discovery_run`，再停 API 与 Worker 跑迁移。

切换完成后必须做精确读回，不凭源码目录或本地标签推断运行版本：

1. 核对 `global-api` 与 `global-worker` 运行的是同一个钉住的镜像 ID，旧 GHCR 镜像则按仓库摘要核对，且以 UID/GID `10001` 运行。同一 Temporal 任务队列只保留这个版本的活跃 Worker。
2. 调用 `/api/v1/health/build`，核对构建提交、`image_digest`（本机镜像 ID 或 GHCR 摘要）、清单、SBOM、Prisma schema 和迁移版本。
3. 调用 `/api/v1/health/ready`，核对所有依赖组件与 API / Worker / Relay 租约全部处于就绪状态且发布身份一致。

**回退边界**：库结构兼容时，用归档里的精确钉值恢复上一个本机镜像 ID 或旧 GHCR 摘要。如果前向迁移已导致库结构与旧版本不兼容，保持新寻源准入暂停，按授权选择前向修复或用切换前备份恢复数据库后再回退。

## `protect-main` 应急流程

本仓已移除管理员常设绕过（`bypass_actors: []`）。遇到 GitHub Actions 平台故障导致必需检查无法产出，或必须立刻止血回退主线时，只允许产品负责人本人按以下步骤操作，**研发 Agent 不得自行修改 ruleset、仓库设置或分支保护权限**：

1. **冻结常规合并与发布**。
2. **登记应急记录**：写明故障现象、精确提交 SHA、唯一必要动作、授权者、操作者与恢复截止时间。
3. **备份当前 ruleset 配置**：由产品负责人本人先导出保存完整 JSON。
4. **最小临时修改并执行**：在 GitHub 网页只做完成这一项动作所需的最小改动，不顺带合入其他改动。
5. **立即恢复并读回**：动作完成后（无论成功、失败或中止，或到达截止时间）立即恢复原 ruleset，读回确认 `strict_required_status_checks_policy: true`、必需检查绑定 `integration_id: 15368`、仅允许 `squash`、`bypass_actors: []`、`current_user_can_bypass: "never"`。
6. **核对后解冻**：核对 rule-suite 记录、主线最新状态及至少一个应被规则拒绝的反例；如无法恢复保护，继续维持冻结并由产品负责人处置。
