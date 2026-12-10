# V3 联系人结果的加密、回填与擦除

V3 使用模型和工具结果做持久重放。联系人投影用与 `contact_point` 相同的租户密钥派生方式和独立用途的 `enc:v2` 随机密文保存。业务读取时在租户内解开密文，仍按原投影合同校验。数据库 `result_sha256` 是工作流的结果引用，`result.digest` 校验当前存储格式。加密回填、个人字段擦除和回滚保留结果引用与回执。擦除后重放只返回保留下来的记录。

`discovery_v3_operation_pii_ref` 只保存租户盲索引，用于查找可能相关的投影。按人处理先从同一工作空间的 `contact_point` 读取绑定渠道。姓名相同无法建立主体绑定。退订、投诉和「对方要求不再联系」在原工作空间处理操作结果与名录联系人副本，保留现有禁联规则。其中可撤回的禁联解除后，未来产生的结果可按现行产品规则继续保存。旧的官网人员摘要行继续沿用原来的降级重放行为。

## 存量回填和恢复

1. 用完成该迁移的版本，在停写窗口处理每个空间。暂停旧 V3 写入、退订和工作空间删除，等在途事务完成。确认可用的加密数据库备份，并保留当前部署使用的租户密钥环。备份存放在已有的受控备份位置。
2. 用属主连接运行 `--dry-run <workspace-uuid>`。命令只返回操作行和缓存行的数量。
3. 运行 `--apply <workspace-uuid> <encrypted-journal-file>`。文件必须是受控目录中的新路径，脚本以 `0600` 创建并写入加密恢复日志，随后在同一个数据库事务内改写操作、写入盲索引并清理目标模型的可再生成缓存。每个空间单独执行，失败时数据库事务回退。若进程退出异常，用演练和恢复日志确认提交状态。
4. 再运行演练确认存量。启用新 Worker 后用已有结果链接做一次重放。开启业务流量前确认旧 Worker 已退出。
5. 如果在停写窗口内决定回退，运行 `--rollback <workspace-uuid> <encrypted-journal-file>`，再恢复旧 Worker。回滚逐行比较写入后摘要，遇到变更便终止整个事务。派生缓存由后续请求重建。恢复流量后再回滚会涉及后续擦除和新增密文，需单独评估恢复范围。恢复日志含可解密的旧副本，按本次备份和擦除策略隔离与到期清除。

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
