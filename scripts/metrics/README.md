# 度量只读脚本

本目录提供一组离线或只读数据库分析脚本，用于校验指标字典与 Frame 登记、盘点漏斗和联系点状态、计算捕获重捕获和回复率口径，以及生成周报/月报与来源记分卡。配套口径见 [指标字典](../../docs/metrics/metric-dictionary.md) 与 [Frame 登记表](../../docs/metrics/frame-registry.md)。

| 脚本 | 用途 | 依赖 |
| --- | --- | --- |
| `funnel-baseline.mjs` | 统计公司池 → lead → fit=match → 域名 → 邮箱 → 电话 → VALID 漏斗，支持按工作空间、国家、来源拆分，计算 VRIC STRICT/PLUS 及 Wilson 95% CI | Node 内置 + `docker exec global-postgres psql`（只读会话） |
| `risky-inventory.mjs` | 盘点联系点元数据（`status × catch_all × verification_method × source_type × email_type`）、公司/域名汇总与 SMTP 探测聚合 | 同上 |
| `capture-recapture.mjs` | 两源确定性匹配 + Chapman 估计；三源捕获历史 + 8 个 log-linear 模型（G² + AIC）+ 参数化 bootstrap + Chao 下界 + 留一法敏感性 + 可选 `--probabilistic` 概率匹配 | 纯 Node 内置（无网络、无数据库） |
| `frame-registry.mjs` | 校验 [frame-registry.v1.json](../../docs/metrics/frames/frame-registry.v1.json)（唯一键、许可、枚举、ACTIVE 必填 license） | 纯 Node 内置 |
| `metrics-lint.mjs` | 校验 [docs/metrics/dictionary/](../../docs/metrics/dictionary/) 指标定义与 [rules.v1.json](../../docs/metrics/alerts/rules.v1.json) 告警规则 | 纯 Node 内置 |
| `metrics-snapshot.mjs` | 按 [METRIC_SPECS 和 QUERIES](metrics-snapshot.mjs) 只读生成带 `computationHash` 的 `metric-observation/v1`，无裁决分母的指标单列为跳过 | Node 内置 + psql 只读 |
| [action-reach.mjs](action-reach.mjs) | 按单次动作的可信终态回执汇总可触达、阻止和待核人数 | 纯 Node 内置，标准输入和输出 |
| `report.mjs` | 由快照渲染固定周报或月报模板（`--kind weekly\|monthly`）；未接线、不可测、缺失显式留白，不手填数字 | 纯 Node 内置 |
| [`discovery-run-calls.mjs`](discovery-run-calls.mjs) | 按 run 查看物理搜索商、引擎、URL 缓存、排队、渲染、抓取、模型等待、超时及合格公司查询归因 | Node 内置 + psql 只读 |
| `source-scorecard.mjs` | 离线只读计算各数据源的 raw、接受/拒收、拒收原因分布（对照 `reject-reasons.v1.json`，未登记码报漂移）、唯一贡献、新鲜度与成本，输出 `source-scorecard-daily/v1` | Node 内置 + psql 只读 |
| `reply-rate.mjs` | 成对计算 RR1 / RR3 并校验回复率声明（`unknown > 0` 缺 `ê` 拒绝出数；`--check` 拒绝单口径） | 纯 Node 内置 |
| `lib/psql.mjs` | 只读 psql 执行封装（强制 `PGOPTIONS=-c default_transaction_read_only=on`）与 Wilson/比率计算工具 | Node 内置 |
| `lib/prng.mjs` | 固定种子伪随机数、泊松分布与分位数工具（供抽样和 bootstrap 复现） | Node 内置 |

## 常用命令

```bash
node scripts/metrics/funnel-baseline.mjs [--json] [--show-sql] [--main-workspace <uuid>]
node scripts/metrics/risky-inventory.mjs [--json] [--show-sql] [--top-domains N]
node scripts/metrics/capture-recapture.mjs --a frameA.csv --b frameB.csv [--keys domain,registry_id,name_country] [--json]
node scripts/metrics/capture-recapture.mjs --frame A=a.csv --frame B=b.csv --frame C=c.csv [--bootstrap 1000] [--seed 20261108] [--json]
node scripts/metrics/frame-registry.mjs [--json]
node scripts/metrics/metrics-lint.mjs [--json] [--dir docs/metrics/dictionary]
node scripts/metrics/metrics-snapshot.mjs [--json] [--workspace <uuid>] [--out observations.json]
node scripts/metrics/report.mjs --kind weekly|monthly --snapshot observations.json [--period <label>] [--out report.md] [--out-json report.json] [--check-vric]
DOCKER_CONTEXT=default node scripts/metrics/discovery-run-calls.mjs --run-id <uuid> [--show-sql]
node scripts/metrics/source-scorecard.mjs [--days 30] [--json] [--out scorecard.json]
node scripts/metrics/reply-rate.mjs --input counts.json [--json]
node scripts/metrics/reply-rate.mjs --check statement.txt
```

`capture-recapture.mjs` 输入 CSV 需带表头，支持 `name`、`country`、`domain`、`registry_id`（至少一列）。两源使用 Chapman（`m11 < 5` 不出 N̂），三源使用 log-linear（两两交集 `< 5` 阻断、`< 25` 警告、模型跨度 `> 30%` 只报区间）。

## 核对本次可触达人数

日汇总缺少完整的跨系统终态回执，只能报告 T0-005 的待核分层。取得本次动作完整、可信的脱敏导出后，可运行 `node scripts/metrics/action-reach.mjs < action.json` 单独复算。脚本不验证签发人或导出完整性，不得将手填记录、历史许可、预检或送达结果当作终态回执。结果没有执行权限。

输入是包含 `target` 和 `items` 的 JSON 对象。只提供不含联系方式、姓名和内容正文的标识或核验结论。

- `target` 含 `workspaceId`、`actorId`、`actionId`、`contentVersion`、`purpose` 与核验时点 `checkedAt`。
- `items` 逐条列出本次候选。每项含 `companyId`、`leadId`、`icpId`、`contactId`、`contactPointId`、`channel` 及其 `receipt`。渠道取 `email` 或 `phone`。不能只提供通过的候选。
- `receipt` 逐字段绑定目标与候选，提供 `receiptId` 和 `stage=FINAL`。技术渠道须为 `technical=VERIFIED`。当前空间禁联 `workspaceDnc`、全局抑制 `globalSuppression` 和制裁 `sanctions` 须各自为 `CLEAR`。须记录现有类型的 `legalBasis`，且 `purposeDecision`、`consentDecision` 和最终 `decision` 均为 `ALLOWED`。依据类型本身不推导任何决定。
- `receipt.role` 包含已核对的 `seniority`（c_level、vp、director 或 manager）和四项确认证据 `current`、`title`、`department`、`targetConfirmed`。后四项须全部为真。

输出按 `contactId` 去重。相同候选的阻止优先，随后是待核。缺证的候选进入 `pending`，没有候选或仍有待核时总人数 `eligible` 保持空值。`verifiedEligible` 仅计已证实的候选。`blocked` 是本次明确阻止人数。

## 核对报告证据

- 数据日期取观测的 UTC 窗口结束日。多个数据日期或缺少窗口时，报告标明日期不确定。周报的生成日期按柏林时区展示。人工指定的 `--period` 只替换标签。
- `--check-vric` 检查 STRICT 披露。缺少观测、计数不一致、缺区间、缺数据日期、缺验证器版本或金标精度时标为 `INCOMPLETE`。分母不足 10 时隐藏。金标精度低于 0.95 时注明估计值，不得用于合同或 SLA。仅 `DISCLOSED` 退出 0，表示所给字段齐全且通过一致性检查，不授予对外发布权限。
- `verifierVersion` 和 `email_valid_precision` 只读取对应 STRICT 观测上的值。当前快照不采集独立金标，缺失时保持缺失。PLUS 的电话只计手机或座机，排除推测来源或验证方式。季度抽呼校准仍需单独验收，PLUS 只作引擎侧上界。
- 回复率仍是草案。仅当同一快照提供同层的 T3-002、T3-003 和 `replyRates`（[成对计算工具](reply-rate.mjs)的结构化输出）时，才核对各自分母并生成成对声明。窗口均未提供时仅供内部核对。已提供的窗口须一致并覆盖 30 天。缺一侧或计数不符时不出数，不从已发送量推断已投递量。

## 使用纪律

- **不解 PII**：所有查库脚本只读元数据与公司域名，不解密也不输出个人联系方式明文。
- **强制只读**：SQL 统一经 `lib/psql.mjs` 在只读事务会话下运行，写语句会被数据库拒绝。
- **固定种子**：跑 bootstrap 时保留输入文件与 `--seed`，确保结果可复算。
- **标明时点**：数据库计数会随运行变化，引用前先重跑并注明数据日期。
