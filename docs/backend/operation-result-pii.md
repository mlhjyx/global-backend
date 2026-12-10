# V3 联系人结果的加密、回填与擦除

V3 使用模型和工具结果做持久重放。联系人投影用与 `contact_point` 相同的租户密钥派生方式和独立用途的 `enc:v2` 随机密文保存。业务读取时在租户内解开密文，仍按原投影合同校验。数据库 `result_sha256` 是工作流的结果引用，`result.digest` 校验当前存储格式。加密回填、个人字段擦除和回滚保留结果引用与回执。擦除后重放只返回保留下来的记录。

`discovery_v3_operation_pii_ref` 只保存租户盲索引。按人处理时从同一工作空间的 `contact_point` 读取个人绑定。多个联系人共用的主号不用于推断联系人身份。唯一绑定的主号加分机可作为个人标识，公共主号保持原状。若禁联请求的对象是共享主号，清理副本中的该号码，保留其他人的姓名、邮箱和其他联系方式。只记录了姓名或没有可靠绑定的旧投影，在自身保留期结束或空间清除时销毁。

本地格式只在有公司官网国家提示、已核对的名录成员国家或名录卡地址国家时按该国解析。带国际码的号码按自带国家码校验。连字符可能表示直拨号或分机，只有已绑定的相同主号和分机且完整直拨号没有冲突归属时才按分机匹配。旧官网摘要依原约定重放，擦除后仍可辨认其中剩余的绑定渠道。社媒个人主页按域名与个人主页路径匹配，归档链接解析为其原始地址。

现有退订、投诉和「对方要求不再联系」入口在同一空间事务内处理对应副本。既有不可撤回的渠道规则升格为 `LEGAL` 时按数据库约束保留原原因，升格后的保护级别立即用于写前过滤。可撤回的规则解除后，未来产生的结果按现行规则继续保存。

## 存量回填和恢复

1. 用完成该迁移的版本，在停写窗口处理每个空间。暂停旧 V3 写入、退订和工作空间删除，等在途事务完成。确认可用的加密数据库备份，并保留当前部署使用的租户密钥环。备份存放在已有的受控备份位置。
2. 用属主连接运行 `--dry-run <workspace-uuid>`。命令只返回操作行和缓存行的数量。
3. 运行 `--apply <workspace-uuid> <encrypted-journal-file>`。文件必须是受控目录中的新路径，脚本以 `0600` 创建并写入加密恢复日志，随后在同一个数据库事务内改写操作、写入盲索引并清理目标模型的可再生成缓存。每个空间单独执行。日志内容和目录项都先落盘，数据库才开始改写。日志须由执行用户持有，权限为 `0600`。
4. 再运行演练确认存量。启用新 Worker 后用已有结果链接做一次重放。开启业务流量前确认旧 Worker 已退出。
5. 如果在停写窗口内决定回退，运行 `--rollback <workspace-uuid> <encrypted-journal-file>`，再恢复旧 Worker。回滚逐行比较写入后摘要，遇到变更便终止整个事务。派生缓存由后续请求重建。恢复流量后再回滚会涉及后续擦除和新增密文，需单独评估恢复范围。恢复日志含可解密的旧副本，按本次备份和擦除策略隔离与到期清除。

处理退出码时保持停写状态，并使用本次执行的同一个数据库主库。

- `OPERATION_PII_BACKFILL_ROLLED_BACK` 表示写入阶段已失败，刚创建的恢复日志已清理。排除失败原因后可用原路径重试。
- `OPERATION_PII_BACKFILL_COMMIT_UNKNOWN` 表示提交或回滚的客户端响应无法确认，原日志保留。对同一路径再运行 `--apply` 只核实既有日志，`JOURNAL_COMMITTED` 或 `JOURNAL_ABORTED` 分别表示该日志记录的原回填事务已提交或已回滚。提交后可用原日志执行受摘要保护的回滚。确认原回填已回滚后，用新路径重试并按备份规则保管旧日志。
- 如果同路径返回 `JOURNAL_EXISTS`、`JOURNAL_COMMIT_UNKNOWN` 或 `JOURNAL_CLEANUP_REQUIRED`，保留现有文件，用只读演练、备份和行摘要对照确认当前状态后再决定下一步。同路径核验只解释该日志记录的原回填事务，数据库恢复到旧时间点或已另行执行回滚时也须照此核对。

从仓根运行脚本，连接配置和密钥环由部署环境注入。

```sh
pnpm exec tsx --tsconfig apps/api/tsconfig.json apps/api/scripts/backfill-operation-result-pii.mts --dry-run <workspace-uuid>
pnpm exec tsx --tsconfig apps/api/tsconfig.json apps/api/scripts/backfill-operation-result-pii.mts --apply <workspace-uuid> <encrypted-journal-file>
pnpm exec tsx --tsconfig apps/api/tsconfig.json apps/api/scripts/backfill-operation-result-pii.mts --rollback <workspace-uuid> <encrypted-journal-file>
```

按已有主体绑定清理操作和名录副本时，使用 `app_user` 连接并在联系人绑定仍存在时运行：

```sh
pnpm exec tsx --tsconfig apps/api/tsconfig.json apps/api/scripts/backfill-operation-result-pii.mts --erase-contact <workspace-uuid> <contact-uuid>
```

该命令只清理既有结果和副本。对于要求今后保持禁联的删除请求，从现有退订入口登记。轮换密钥时保留可读取存量操作、名录密文和仍在保留期内的回滚日志所需的旧密钥。
