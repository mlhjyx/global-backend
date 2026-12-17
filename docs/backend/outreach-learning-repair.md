# 旧外联回执的学习修复

A 阶段 v2 收件后，测试回执记为 `excluded_test`，其他回执记为 `held`。v1 已退役；旧 relay 根据空间和原 envelope UUID 查登记，未分类也跳过。产品读取历史记忆使用 `v_effective_outreach_episode`。修复工具还用 `v_effective_lead_outcome` 核对有效结果。新增线索结果读入口时要单独核对是否过滤了排除项。原表和受控修复收据保留审计记录。

## 冻结名单与来源证明

每批只处理一个空间、一个 ICP、同一线索上的一次 QGO 提升和一次人工标记已回复。由运维在受限目录保管 JSON 清单、证据及备份，公开仓库只保存工具。清单须由执行账号拥有，组和其他用户不得访问。使用以下键准备清单。

| 清单键 | 取值与依据 |
| --- | --- |
| `workspaceId`、`icpId`、`leadId`、`repairId` | 前三项取已对账原件的小写 UUID，最后一项为操作员给本批新分配的固定 UUID。 |
| `qgo`、`reply` | 各含 `id, occurredAt, recordedAt`。前者 ID 取 QGO，后者取经同一 QGO、SAO 与 lead 校验的人工 outcome。两项时间分别来自原业务发生和 SaaS 事实登记，使用 UTC（最多六位小数）；有证据证明旧记录无法还原时显式写 `null`。 |
| `queryFamily` | 原写入时可证明的 `source:<family>`。命令也核对该公司当前按 raw record ID 排序的第一条 identity link。两者不同则停止。 |
| `saasEvidenceSha256`、`snapshotSha256` | 操作员对已审核的私有 SaaS 配对证据和干净基线证据分别计算 SHA-256。文件留在受限存储。命令将给定摘要和全部清单内容绑定到本批收据，跨库来源及输入完整性由操作员对原件核验。 |
| `baseline` | `asOf` 取两件之前的 UTC 时刻。`attributes` 只含当时存在的 `outreach_outcome_calibration`、`feedback_learning_stats`、`fit_positive_examples`。`family` 是原有 `{samples,accepted,qualityEma}` 或无样本的 `null`。只有独立证据确认空初值才能使用空对象和 `null`；只有当前的“2 次正向、1 个示例”不足以证明限长列表的原值。逐项缺证时，把字段名或 `query_family` 列入 `baseline.unprovenFields`，其占位值不会被采纳为恢复结果。 |
| `timeline` | 从该基线到冻结点，列出所有会影响目标子键或来源族的观测，依真实先后排列，按最高微秒精度核对顺序。同一时刻保留原写入顺序，基线必须严格早于两个目标事件。目标占位各一次，如 `[{"kind":"qgo"},{"kind":"reply"}]`。其他受信画像反馈用 `{kind:"feedback",at,evidenceSha256,input}`，其中 input 只含原反馈的 outcome、rejectionReason、domain、companyName、industry，五项均需提供。除 outcome 外，没有值的项写 `null`。来源采纳每次重建用 `{kind:"verdict_recompute",at,evidenceSha256,samples,accepted}`，给出该次实际使用的采纳分母和接受数。未能证明来源族历史完整时先标缺证。 |
| `knowledge` | 通常为空数组。若原记忆、线索结果或 envelope 的 provenance 指向语义统计，须给每个仍生效的版本提供 `{id,evidenceSha256,observations:[{sourceRef,successes,failures}]}`。程序沿 supersedes 链定位、复核两个原始计数，关闭旧版本并从其他输入生成新版本；零样本只关闭。无法对齐时整笔中止。 |

修复通过两遍重放得到历史值与有效值，使用与原画像相同的合并、限长和时间规则。每个子键先与冻结的实际值核对。混合且不能还原的部分从活动画像移出，能识别为其他公司的独立正例继续保留。原值保存在仅运维可读的 `before_projection`。来源族无样本时移出活动表。人工驳回和画像编辑在锁定该画像后保留已隔离子键的现值或缺省状态，其他排除规则和反例照常更新。采纳重算只跳过登记的来源族。已有隔离与新修复批次的写入范围重叠时，命令会停止。`isolated` 非空代表仍有字段缺少恢复依据；保留冻结材料，取得完整历史后单独复核、前向恢复。

## 换版窗口

1. 核对 SaaS Web/Worker 已切 v2、旧进程已退出、两边固定配对一致。在同修订可恢复的备份上演练。比对生产与目标提交的完整迁移名、最后完成项和失败项。暂停目标画像学习、评分及相关计划执行，排空该画像在途任务，保留其他空间的服务。
2. 按工作区 RUNBOOK §2 构建并冒烟同一提交的 API、Worker、Relay，应用前向迁移 `20261206020000_outreach_learning_exclusions`，核对 migration revision 和就绪状态。旧写者全部退出后再修数据。若窗口需分步，目标画像保持暂停，直到有效集核对通过。
3. 从**同一提交已构建的工作树根目录**运行下列命令。先核对 Prisma 客户端、contracts 和 API 的构建记录。脚本使用工作树的 TypeScript 和构建配置，在内存中生成五个直接导入模块的 JS，逐个比对本地 `dist`，不写构建目录。缺失或不一致时在加载业务模块前停止，需从目标提交重新构建。此检查不证明间接依赖、生成客户端或构建提交的来源。运维通过受控环境注入 `OUTREACH_REPAIR_DATABASE_URL`。使用有权执行修复的运维连接。应用服务角色无权登记修复。不要在命令行粘贴连接凭据。
4. dry-run 使用只读事务。核对 `matched` 为 1 份画像、2 个 envelope、2 条记忆和 2 条线索结果，对比版本、来源族、隔离字段与快照。在生产按同一份私有清单重做 dry-run；只有 live 与隔离副本摘要及检查结果相符才执行。
5. 执行在同一个可串行化事务内锁空间和 ICP，复核输入摘要、源键、画像版本及有效集，再提交。锁超时、并发冲突或摘要变化会终止事务。保留目标冻结，重新对账；同一修复 ID 和相同输入可安全重跑。

```sh
node apps/api/scripts/repair-outreach-learning.cjs --dry-run "$PRIVATE_MANIFEST"
node apps/api/scripts/repair-outreach-learning.cjs --apply "$PRIVATE_MANIFEST" "$DRY_RUN_DIGEST"
```

换版后用固定名单的只读 SQL 核对同批次数 1，以及排除、收件、保留记忆、保留结果、有效记忆和有效结果依次为 `2/2/2/2/0/0`。再核对实际 brief、Fit V3 输入、来源建议、独立画像和无 run 记忆。Fit 缓存键包含画像属性，旧提示词的结果保留为历史。恢复业务前查看 `isolated`，对账 v2 持久回执。回退保持 exclusion 和 v2，使用理解有效视图的同修订修复构建。若需要备份恢复，先保全并对账切点以后新增的 v2 事实，按 RUNBOOK 执行整组恢复。
