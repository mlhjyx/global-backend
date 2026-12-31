# 引擎运行与隔离恢复核对

此页供交接时查证，部署和恢复操作仍按工作区 RUNBOOK 与单独授权执行。记录环境、两仓完整提交、实际镜像摘要、SaaS 发行包与首页资源摘要、固定合同版本、迁移版本、开关状态和观测起止时间。缺证据填未知，不抄凭据或业务原文。

## 从现象找证据

- 查不到买家先按空间、任务和运行查[本轮结果](../../apps/api/src/discovery/run-result-view.ts)与[流式收尾](../../apps/api/src/temporal/discovery.streaming.activities.ts)，区分未请求评分、没有合格结果和列表过滤。再沿[来源目录](provider-registry.md)核实本轮实际调用。已采纳但交付不到账再查[入箱与 ACK](../../packages/contracts/INTEGRATION.md)。
- 规则变更从实际执行的分支回溯[画像规则](../../apps/api/src/icp/rule-engine.ts)、[初筛](../../apps/api/src/discovery/judgment/gates.ts)、[判断合成](../../apps/api/src/discovery/judgment/aggregate-judgment.ts)或[流式判断](../../apps/api/src/discovery/streaming/fit-v3.ts)。用同一输入比对规则版本、命中理由、结果和 SaaS 展示，不能假定每次都依次经过全部分支。
- 运行负责人按[客户调度清单](../../apps/api/src/temporal/sweep-scheduler.service.ts)核实实际命名空间、调度状态、间隔、最近启动和执行结果。保留期清理、已启用的制裁刷新、超时运行、文档清理、度量汇总和邮箱复核分别查到期对象、处理回执或快照。以同一截止时间按任务统计到期未处理数、最早到期时间、上次有效产出、末次错误码。空队列和零产出分开记，先查租约与重试再决定是否补跑。
- 网站对象 ACTIVE 仅说明已登记。[旧平台调度](../../apps/api/src/health/retired-platform-automation-health.ts)保留兼容状态 `INTENTIONALLY_DISABLED_NO_EGRESS`，不自动重启。[流式网站记录](../../apps/api/src/temporal/streaming-extraction-persist.ts)说明按任务重查。只有独立周期调度与连续抓取回执都存在，才能认定持续监控。旧平台制裁调度和客户侧刷新也要分开核对。

## 恢复顺序与回退

1. 运行负责人在隔离环境阻断外发、外部调用和自动重试，核对引擎、SaaS、Temporal 各自备份时间、摘要、版本与恢复耗时。分别验证可读、迁移、隔离权限和工作流历史可重放。摘要只验证文件。
2. 以两库不同时间点和重复投递做反例。先按空间、世代和原业务键核清删除、撤回、退订、投诉与未决外部动作，再看旧事件兼容、重复入箱、投影、交付和跟进。单侧空间与失联运行逐项标注独立验收、演示、归档、同步异常或未知，查清前不删并、不补发。
3. 专利子集按[持久化迁移](../../packages/db/prisma/migrations/20261215160000_patent_subset_logged/migration.sql)逐表核对。隔离库中 `patent` 下的九张表和原有 `sync_run` 均应为 `pg_class.relkind='r'`、`relpersistence='p'`。正常崩溃恢复保留已提交数据。已转换的表跳过 DDL。仍为 UNLOGGED 的表会整表重写、重建索引并持有排他锁至事务结束，大库需安排维护窗口，预留新旧文件及 WAL 空间。

   手工逐表执行 `SET LOGGED` 时先转父表 `assignee_dict`、`publication`，再转子表 `publication_assignee`、`publication_inventor`，因为持久表的外键不能指向 UNLOGGED 表。若备份早于持久化迁移，恢复后趁专利数据表仍为空先执行迁移，确认十张表均为持久表后再重灌。全量重建时 TRUNCATE 后的 COPY 和索引重建也会产生大量 WAL。
4. 日常备份和迁移前备份都要保留结构及 `patent.sync_run` 账目，对持久化迁移中的九张表逐一传入 `--exclude-table-data=patent.<表名>`。仅用 `--no-unlogged-table-data` 已无法排除它们。用 `pg_restore -l` 核对这九表没有 TABLE DATA，账目仍有 TABLE DATA。

   [核对工具](../../scripts/check-discovery-contracts.mjs)从持久化迁移读取表名单。从仓根执行 `pg_restore -l "$DUMP" | node scripts/check-discovery-contracts.mjs --patent-toc`，同时核对管道两端退出码。十张表的结构都应存在，且其中只有账目保留数据条目。目录通过后仍需验证归档可读和实际还原。

   `node scripts/check-discovery-contracts.mjs --patent-catalog-sql` 打印持久化核对查询。经授权在恢复库中执行，结果应为空，缺表或错误类型会逐表返回。

   恢复后查[读取状态](../../apps/api/src/patents/patent-subset-query.service.ts)。清表任务心跳有效时为 `rebuilding`。六张核心表非空且哨兵与最新成功代次匹配才为 `ready`。否则有就绪或清表历史时为 `truncated_after_crash`（兼容名称，不能据此断定崩溃），无此历史为 `empty_uninitialized`。查询异常单独降级。不要把不可用解释为没有专利。

   确认没有在途重建后，按授权从已核对的 Parquet 快照[重建](../../apps/api/scripts/patents/rebuild-patent-subset.mts)，核对代次与成功账目、研究数据和已知样例查询，记录恢复时间与缺口。企业召回窄切片单独核对 `recall_ready_sync_run_id`。存量库或增量导入后可在导入锁保护下用 `rebuild-patent-subset.mts --refresh-recall-slice-only` 构建并绑定，回退时将 `patent.data_generation.recall_ready_sync_run_id` 置为 `NULL` 切回基表查询。
5. 回退先停新写入与新入口，核对旧客户端、旧事件和在途工作流能否读取当前数据，再按 RUNBOOK §2 切回兼容制品。迁移向前修正，禁止用旧备份覆盖后续事实作为常规回退。换版后重查实际制品和上述业务结果。

## 独立专利冷备与组合恢复（Step 1D）

保留原有快速备份。另在获准的备份盘新目录中运行同一版本的 `local-config/bin/db-backup-patent`。要求与 Backend 仓并列检出、Node 22、Python 3.11+、宿主 `pg_restore` 不低于源端版本。明确指定已授权的 PostgreSQL 容器和有两库导出权限的本地套接字角色，禁止把口令写入命令行。执行前检查可用空间，暂停清表、迁移与投递并等 ACK 和投影收尾。若两个库已拆分到不同实例，先调整备份方案。

```bash
set -euo pipefail
# 从 backend 根目录执行。NEW_DIR 必须不存在，MAX_SKEW_MS 由演练计划指定。
../local-config/bin/db-backup-patent --source "$PG_CONTAINER" --user "$DUMP_ROLE" \
  --max-skew-ms "$MAX_SKEW_MS" "$NEW_DIR"
PAIR="$NEW_DIR/pair"
pg_restore -l "$PAIR/global_dev.pgdump" | node scripts/check-discovery-contracts.mjs --patent-toc
pg_restore -l "$PAIR/patent-data.pgdump" | node scripts/check-discovery-contracts.mjs --patent-data-toc
node scripts/check-discovery-contracts.mjs --patent-pair "$PAIR"
# 清单摘要从导出时单独保存的可信回执取得。镜像用本地已批准、扩展兼容的版本。
../local-config/bin/db-restore-rehearsal "$PAIR" --manifest-sha256 "$MANIFEST_SHA256" --image "$PG_IMAGE"
```

导出事务保持只读、可重复读并持有表访问共享锁。`global_dev.pgdump` 与仅含九表数据及关联序列的 `patent-data.pgdump` 导入同一导出快照，`gain-saas.pgdump` 单独使用 `gain_saas` 快照。以同批清单核验快照时间差、数据库及工具版本、专利代次、行数、业务查询结果摘要和每份归档的 SHA-256。仅成功批次发布为 `pair`，`incomplete` 不可用。保密保存清单及归档，摘要不能证明来源可信。

演练只使用新建的断网容器，不接受目标连接。先恢复主库前置结构及数据，再装入专利数据，最后创建主库索引与外键（含申请人字典自引用），另还原 SaaS。角色仅建 NOLOGIN 占位，不能据此签收生产权限。核对十表持久性、九表行数、最新成功代次与企业申请人关联样本。逐条比对按空间、事件 ID、类型和版本排序的 SaaS 投递账本与入箱摘要，要求非空、全部 ACK 且投影 APPLIED。两端留存窗口不一致、历史缺证、未结、单侧孤儿或跨空间错配都须另行核查，禁止用自动重投或补写消除差异。退出后仅清理本次新建的演练容器。

## 发现、取证和交付的核对顺序

1. 先在卖家档案确认具体产品，再沿画像、计划、运行、线索、采纳包追踪同一单。产品名称相近时优先用产品 ID，名称只接受归一化后的唯一匹配。画像保留当时的 `product_scope`。勾选为空、从未勾选和只有探索词含义不同。找人读取本画像的采购岗位，不能用公司的业务类型代替岗位。撤回、改型号或改动关键证据后，先复核，再为这份订单起草。
2. 查原始记录和归属时，分清来源观测、公司、成交机会。分页变化可能改变来源观测编号。用同一会员换页的样本核对公司归属，不能将新增观测直接计成新增买家。同域多法人和不同地区相同裸登记号都需要独立证据。已有原始关联优先，无法消歧时保留分离。新规则不改写历史主体。工商数据只选可处理的澳大利亚 ABN、巴西 CNPJ 帧，保留当时的快照。物化跳过的过期记录见 `staleRegistryRecords`，重新核验帧状态再处理。
3. 查动作回执。找人的 `visible` 是当前可见人数，`created` 是本轮新增可见人员，`newChannels` 只计旧人新渠道。流式深挖在联系人事务内记 `contact_write_delta_v1`。重试先读这条回执，再核对公司作业终态。资料更新、重判排队和最终判定改变分开看。只有 OCR 待核依据的号码留在核验视图，不能进入四字段交付通道。
4. 查[指标口径](../metrics/metric-dictionary.md)。引入新版本指标前先同步定义，确认观测时间、数据版本、分母与单项失败。以独立主体和有依据的联系路径核算增量，重复运行、来源补证和已有联系人不能当成新增买家。

### 换版检查

先部署兼容的读取端与前向迁移，再启用写入。迁移只预置本地工商规则，适配器默认关闭，保持已有配置。切换前核对实际模型任务登记与提示版本，逐项核实查询计划、来源库存、工作空间权限和事件消费端。旧工作流保留原并发分支，新历史使用 Temporal 的版本标志。切回旧 Worker 前先检查在途历史是否能重放，并确认旧读取端能识别新目录键。停止新写入不会自动归并历史主体或回退数据。

## 从完成事件查到界面

1. [流式终态](../../apps/api/src/temporal/discovery.streaming.activities.ts)发出 DiscoveryRunCompleted 后，仅在 evaluated 大于零时同事务写入 QualifyRequested。检查 L1 处理数、失败数、超时数和 queryLoss。完成信号本身不能证明已评分或已有买家。原包定义见[集成合同](../../packages/contracts/INTEGRATION.md)。
2. 交付后到 [SaaS 作业排查](https://github.com/mlhjyx/gain-saas/blob/main/docs/engineering/worker-operations.md)核对入箱、投影、交付与界面队列。本机双仓可直接从 SaaS 文档索引进入。新采购在同一买家下分别编号，跟进档案里的画像 ID 不能当作每笔采购的主键。
3. 核对判据时按实际运行路径选择[流式 fit-v3](../../apps/api/src/discovery/streaming/fit-v3.ts)或[五项 fit-v2](../../apps/api/src/discovery/judgment/fit-rubric.ts)，检查原请求的版本、适用场景和模型回执。两者与[线索的六维计分](../../apps/api/src/lead/scoring.ts)分别记录。执行重判之前先看[既有规则与人工裁决保护](judgment-rejudge-batch.md)。
4. 专利研究数据按下方的同步记录、覆盖率和新鲜度单独验收。主数据恢复后仍需核对八张专利业务表和一张代次哨兵表和最新成功记录的标识、快照标签、完成时间及 `recall_ready_sync_run_id` 代次绑定状态。

## 专利控股主体的工商佐证

先确认 `patent.assignee_dict.matched_registry_jurisdiction` 已扩至 40 字符。升级前若检测到超出旧列宽的在用登记体系，装载器会在清表前拒绝。若宽标识在预检后才启用，本批暂停使用工商佐证并记录 `PATENT_REGISTRY_WIDTH_CHANGED_AFTER_PREFLIGHT`。请完成前向迁移后再核对，不要截短登记体系标识。

核对来源时，同时检查登记帧的 `config` 和本次快照的 `manifest`。两者都必须明确包含 `"scope":"full_registry"`、`"fullCountryCoverage":true` 和 `"patentAttribution":true`。帧还可以带字符串字段 `fileNamePattern`、`encoding`、`attribution`，快照还可以带字符串字段 `attribution`、`sha256`、`publishedAt`。缺项、类型错误、其他未知字段或只标为 ACTIVE 均不能用于归属。不要给旧帧或候选子集直接补标记。首次准入仍须按[登记来源验收要求](../metrics/frame-registry.md)完成人工核验。

同国、有区分度的词干必须唯一对应在营实业法人。精确命中与变音符变体指向不同法人时保留待核。名称前缀、持权人自身、控股或基金载体、LEI 对齐源、协会名录及裁剪数据均不能独立证明运营关系。不能仅凭同名企业补足本土运营国证据。

- `PATENT_REGISTRY_LOOKUP_WARN` 表示查询无法完成。检查读取连接权限、相关表及查询超时。现有归属字段缺少证明来源与快照的标识，全量和增量重算都不沿用。主数据仍可发布，受影响主体的工商字段可能清空。恢复读取后重新运行并核对差异。
- `PATENT_REGISTRY_BUCKET_TRUNCATED_WARN` 表示局部候选过多，不能证明唯一性。其余候选组仍可核对。
- 真正查到注销或停用时不得继续沿用其关联。核对历史记录时区分最近一次完整核对与读取失败。

## 专利研究数据的恢复判定

主数据的六张业务表和代次标记可从主快照恢复。研究附表 `patent.publication_research` 使用独立快照。数据库备份显式排除上述九张专利表的数据，恢复后须先查持久的 `patent.sync_run`，再按 `RESEARCH_SYNC` 的时间和状态分辨下列情况。

- 表空且没有研究同步账目，登记为没有装载记录。不能推断主文献不存在。
- 表空且有成功导入记录，核对成功行数。如曾写入非零行，检查崩溃和还原记录，先恢复同批主数据，再恢复独立研究快照。不要自动重跑云端查询。
- 只有表内行但缺少同步账目，或行时间落在最近一次同步窗口以外，不能作为有效研究证据。最近一次同步在途、失败、未完成或未导入任何行时，研究结果暂停提供。
- 以当前文献数为分母，核对同号、研究同步时间不早于主文献且位于最近一次成功同步起止时间内的行数。另记有效技术词和相似文献的非空覆盖，保留源表版本、许可、校验摘要和实际扫描量。

读取服务的 `researchEvidence=linked` 仅表示探针至少找到一条符合上述时间条件的关联。没有命中为 `unknown`，同步受阻为 `blocked`。只有 `linked` 会设置 `researchReady=true`。恢复验收还须全量核对。用 `node scripts/check-discovery-contracts.mjs --patent-research-sql` 打印只读聚合查询，在获准的隔离恢复库执行。按 `publications` 核算关联、技术词与相似文献覆盖。当前文献为零时不计算比率。最近同步没有成功完成时，该查询不会回退到旧批次。来源为 Google Patents Public Datasets 的 [Google Patents Research](https://console.cloud.google.com/bigquery?p=patents-public-data&d=google_patents_research&t=publications&page=table) 时，保留 [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/) 署名、提取日期及字段裁剪说明。

## 专利重建失锁与接管

离线全量重建时保留 `--presort-dir`，不要为加速导入临时切回 UNLOGGED，以免崩溃清空数据，转回持久表还需整表重写。若 WAL 触发的频繁检查点拖慢重建，在获准的维护窗口核对磁盘余量、记录原值后，可临时调高实例的 `max_wal_size`（如 `16GB`）。修改配置后执行 `SELECT pg_reload_conf();`，用 `SHOW max_wal_size;` 确认生效，无需重启。该值是软限制，重建期间监测磁盘占用，结束后恢复原值、重新加载并核对。

同一数据库只允许一个装载进程持有导入锁。先核对进程、运行账目和数据库实际持锁状态。进程退出后，锁可能已经释放，旧账目仍显示重建中。全量发布会将本次以外仍处于 `REBUILDING`、尚未就绪的全量清表任务标为失败，保留用量与恢复记录。该更新依赖导入锁互斥，未按起始时间过滤。

- `PATENT_IMPORT_ALREADY_RUNNING` 表示已有持锁者或上一任务的写事务仍在执行。等该事务结束后再从已校验的本地快照重跑。不要强行解锁或手工改代次。
- `PATENT_IMPORT_LOCK_LOST` 表示旧进程已无权继续写入或清理。先查新运行的账目，再核对新代次、文献样本、索引和自动清理设置。旧任务的清理错误不能单独证明当前数据有问题。
- `PATENT_IMPORT_LOCK_RELEASE_NOT_HELD` 或 `PATENT_IMPORT_LOCK_RELEASE_FAILED` 表示收尾未能确认正常解锁。结合前面的失锁记录与已发布代次判断，不要仅因告警重灌主库。

切换装载器版本前先排空使用旧版本的装载进程。旧进程不具备新版本的事务保护。更换 API 镜像不等于更新宿主机上正在执行的离线脚本。

### 研究同步与主库重建并发

装载器提供 `lockPatentResearchSync(tx)`。研究同步或本地恢复的写入方须在写入事务开始时调用它，核对实际调用与失败回滚记录。SQL 客户端须在同一事务依次用 `pg_try_advisory_xact_lock` 独占两组整数键，先取 `(1346458693,1178947139)`（PATE、FENC），再取 `(1346458693,1280262468)`（PATE、LOAD）。任一失败立即回滚，不要在另一连接上检查后再写入。只取 LOAD 无法排除上一会话断线时仍在运行的写事务。

分析表和清理表的维护操作也会阻止接管，直至操作结束。确认失锁后，旧任务应停止恢复索引和自动清理设置，交给有写入权的接管任务处理。研究账目不参与全量清表任务的新旧排序。
