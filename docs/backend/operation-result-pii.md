# V3 联系人结果加密、重放与回填

V3 决策人、图片联系人识别、名录成员、官网核对后的人员及四类个人社媒工具结果按空间加密。系统使用与 `contact_point` 相同的租户密钥派生方式、独立用途和随机 IV。授权重放时解密并按原投影合同校验。数据库的 `result_sha256` 保持原业务结果摘要，`result.digest` 校验当前存储格式。加密和回滚仅转换 `result`，保留操作回执、确认、成本和使用事实。

决策人任务的可重放修复草稿也按空间加密。官网和名录的核对任务仍将未核对草稿限制为摘要和计数。原有官网摘要行按旧合同重放。个人任务不再使用明文结果缓存，轨迹只留调用和计费事实。已有名录卡仍用自己的密文存储合同。

社媒适配器经注册时注入的 `ExecutionBroker` 调用工具。四类社媒投影的加密合同适用于进入 V3 存储的结果和遗留操作行。查本次是否实际落库，需沿调用上下文核对操作回执。

本空间渠道退订只影响对应的触达检查。已保存结果和后续合法采集按已有权限写入、展示和重放。整空间注销继续通过既有流程清理结果。

## 存量回填和恢复

1. 在停写窗口内按空间处理。暂停旧 V3 写入和该空间的注销清理，等在途事务结束。确认已有受控的加密备份可用，并保留能解密备份和历史结果的密钥环。
2. 用 `discovery_v3_operation` 的表属主连接运行 `--dry-run <workspace-uuid>`。只读统计需要转密文的操作行与目标任务的旧缓存行。
3. 运行 `--apply <workspace-uuid> <encrypted-journal-file>`。在仓库外指定新路径，父目录不得允许组或其他用户写入。该限制适用于新建日志，已有日志仍可按权限检查原事务或恢复。脚本以 `0600` 写入加密恢复日志并同步文件及目录后，在同一个数据库事务中转换结果、清理可再生成的旧缓存。
4. 再运行演练核对余量。启动支持读取密文的 Worker 后，用既有结果链接验证重放和确认，再恢复流量。
5. 如需在停写窗口内恢复旧结果，运行 `--rollback <workspace-uuid> <encrypted-journal-file>`。遇到存储摘要变化，整个恢复事务终止。重新计算缓存由后续业务请求完成。新 Worker 恢复流量后还可能新增密文，切回旧版本前须核对兼容范围和迁移就绪检查。

恢复日志包含可解密的旧结果，按备份访问和保留规则管理。当前进程只读取自己拥有且权限为 `0600` 的日志。密钥轮换应保留读取既有密文和日志所用旧密钥。

提交响应丢失时保持停写，使用本次执行的同一个数据库主库。

- `OPERATION_PII_BACKFILL_ROLLED_BACK` 表示写入事务确定回滚且刚创建的日志已清理。排除失败原因后可重用路径。
- `OPERATION_PII_BACKFILL_COMMIT_UNKNOWN` 表示客户端无法确认提交结果，原日志会保留。以同一路径运行 `--apply` 可核实该日志记录的原事务。得到 `JOURNAL_COMMITTED` 后可按摘要保护回滚。得到 `JOURNAL_ABORTED` 后可用新路径重试。
- 若返回 `JOURNAL_EXISTS`、`JOURNAL_COMMIT_UNKNOWN` 或 `JOURNAL_CLEANUP_REQUIRED`，保留文件并用只读演练、备份和行摘要核对。历史事务可能已超出数据库可查询窗口，数据库恢复历史时间点也须单独核对。

从仓根运行，连接配置和密钥环由部署环境注入。

```sh
pnpm exec tsx --tsconfig apps/api/tsconfig.json apps/api/scripts/backfill-operation-result-pii.mts --dry-run <workspace-uuid>
pnpm exec tsx --tsconfig apps/api/tsconfig.json apps/api/scripts/backfill-operation-result-pii.mts --apply <workspace-uuid> <encrypted-journal-file>
pnpm exec tsx --tsconfig apps/api/tsconfig.json apps/api/scripts/backfill-operation-result-pii.mts --rollback <workspace-uuid> <encrypted-journal-file>
```
