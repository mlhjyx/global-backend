# CI、合并与镜像发布

PR 的必过检查为 `build · typecheck · test` 与 `gitleaks 密钥扫描`，实际规则由目标分支的 `protect-main` 执行。`build · typecheck · test` 是 GitHub 规则引用的汇总检查名，仓库 CI 不执行测试套件。

基础 API 构建、lint、G17、OpenAPI 导出一致性和 SaaS 消费面兼容检查每个 PR 都跑。数据库、运行镜像和 Temporal Go 编译按改动路径执行。汇总检查要求基础任务成功，并要求每个条件任务与路径开关一致。推送到 `main` 总是构建运行镜像并刷新 OCI 缓存，手动和定时 CI 执行全部检查。

常规 PR 的作者检查 diff 与当前 head 的必过项。高风险 PR 另需不同模型的非作者审查并留确认。合并规则和 PR 正文格式见 [贡献指南](../../CONTRIBUTING.md)。

### 紧急处理流程

2026-11-30 移除管理员常设绕过（`bypass_actors: []`）后，若遇紧急故障（例如 GitHub Actions 平台异常导致必需检查无法产出结论，或必须立即止血/回退主线），按以下流程由产品负责人本人执行；**研发 Agent 不得自行修改 ruleset、仓库设置或分支保护权限**：

1. **暂停常规变更**：先冻结受影响仓的常规合并与发布。
2. **登记紧急记录**：记录故障现象、精确对象 SHA、唯一必要动作、授权者、操作者和恢复截止时间。
3. **备份当前配置**：由产品负责人本人先导出并保存当前 ruleset 完整配置（两仓 2026-11-30 切换基线同样保留有回退与目标 JSON）。
4. **最小临时修改并执行**：由产品负责人本人在 GitHub 网页临时修改该仓 `protect-main` ruleset，只做完成该动作所需的最小变更，并且只执行已登记的这一项必要动作，不顺带合入其他改动。
5. **立即恢复并读回**：临时修改生效后，无论紧急动作成功、失败还是中止，都立即用备份恢复原 ruleset 配置；到达登记的恢复截止时间仍未完成的，立即停止该动作并同样进入恢复。恢复后读回确认（`strict_required_status_checks_policy: true`、全部必需检查绑定 `integration_id: 15368`、仅 `squash`、`bypass_actors: []`、`current_user_can_bypass: "never"`）。
6. **事后核对再解冻**：核对 GitHub rule-suite 记录、主线最新状态以及至少一个应被规则拒绝的反例，确认保护仍有效后再解除合并与发布冻结。
7. **无法恢复时保持冻结**：若 ruleset 无法恢复或核对不通过，必须维持常规合并与发布冻结并立即通知产品负责人处置，不得在保护缺失状态下恢复合并。

## 镜像发布

- [引擎发布工作流](../../.github/workflows/publish-runtime-image.yml) 在每次 `main` 更新后构建并离线冒烟，通过后将同一镜像按完整提交 SHA 推送到 GHCR；可从 `main` 手动重跑。已存在的 SHA 标签通过镜像和启动检查后复用。
- [Temporal 平台镜像工作流](../../.github/workflows/publish-temporal-platform-image.yml) 仅从 `main` 手动触发，保留平台部署准入所需的 registry provenance。详见 [客户 Temporal 运维手册](../../infra/temporal-platform/runbook.md#native-publication-and-retained-overlay)。
- 工作流摘要记录固定 digest。部署由运维用 `gctl switch-backend ghcr.io/mlhjyx/global-backend:<完整SHA> --note "<原因>"` 决定，命令解析标签并按 digest 钉住部署。
- 生产部署和实际业务验收各有独立授权。

## 宿主核验

换镜像前确认发布运行成功、源提交和 registry digest 对得上。带迁移操作时使用镜像源提交的工作树，备份并前向应用迁移，命令参数按工作区 RUNBOOK。切换后核对 API 与客户 Worker 的相同镜像摘要、`/api/v1/health/build` 和 `/api/v1/health/ready`。确认旧 Worker 已停止取活，避免两个制品同时处理同一队列。

回退使用上一个已发布的固定镜像。若数据库前向迁移已使其不兼容，保持暂停并按授权选择前向修复或从备份恢复。
