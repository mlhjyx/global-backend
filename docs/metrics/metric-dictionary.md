# GainOS 指标字典 v1

> 文档 ID：`METRICS-DICTIONARY-001`
> 版本：`v1.4`（2026-12-17，技术可达与本次触达分开）
> 生命周期：`DRAFT`（人工权威版；机器可读版见 `docs/metrics/dictionary/` + `scripts/metrics/metrics-lint.mjs`）
> 状态：`DRAFT`
> 外部基准：逐条标注 URL；未能当日核实的数字标「待核」

本字典是 GainOS 全部效果指标的**唯一口径来源**。任何周报、看板、对外汇报引用的指标必须能在这里找到唯一 ID、版本、分子、分母、排除项、观察窗口与分层方式；口径变更必须升版本并记录机器字典中的 changelog。实现代码、SQL、看板必须引用 `指标 ID + 版本`，禁止裸字符串。

文中的历史读数来自 2026-11-08 审计与 2026-11-09 复核。技术可达口径自 2026-12-17 独立登记，历史读数不代表新口径的实测结果。

---

## 0. 阅读顺序与角色

| 角色 | 先读 |
| --- | --- |
| 要报数/写周报的人 | §1 通用规则（含 §1.8 报告格式） |
| 要实现指标查询的人 | §2 数据来源映射 → §3 指标全集 |
| 要改口径的人 | §7 版本与变更流程 → 机器字典 changelog |
| 要对照行业基准的人 | 各指标行的「目标/基准」列（含 URL） |

Owner 均为责任角色而非个人：`data-eng`（数据工程）、`backend`（引擎后端）、`gtm-ops`（运营）、`product`（产品负责人）。

---

## 1. 通用规则（所有指标默认继承）

### 1.1 作用域与去重

- **workspace 作用域**：所有租户口径指标必须显式带 `workspace_id`；跨租户聚合仅在平台级指标（frame、CR、源记分卡）中使用，且对外展示时去掉 `workspace_id` 维度。
- **公司级去重**：一律按 `canonical_company.id` 去重——同一公司多条 lead（多 ICP）只算 1 个账户，除非指标显式声明按 lead 计。
- **人级去重**：按 `canonical_contact.dedupe_key` 去重；同一人多条邮箱只算 1 人。
- **测试租户识别**：按当前环境核对真实业务租户范围。面向业务的读数必须**同时**报全库值与业务租户值，验收和夹具租户数据不得计入真实业务结论。

### 1.2 邮箱四态（一切「可触达」指标的前提）

`contact_point.status` 的取值语义（本字典强制）：

| 状态 | 含义 | 能否进入可触达分子 |
| --- | --- | --- |
| `VALID` | 经邮箱级验证（SMTP RCPT / 双验证器 / 运营确认）且非 catch-all | ✅ 仅当同时满足 §1.3 其余条件 |
| `RISKY` | 未验证的猜测地址、catch-all、或验证结论不确定 | ❌ |
| `UNVERIFIED` | 从未尝试验证 | ❌（只计入「有邮箱」覆盖率的分母/分子，不计入 VALID 率分子） |
| `INVALID` | 硬退信或验证器判死 | ❌ |

**「有邮箱」≠「可用邮箱」**：`email_coverage_rate` 统计「存在任一 email 类型联系点（不论状态）」；`email_valid_rate` 只统计「已尝试验证（VALID/INVALID/CATCH_ALL/UNKNOWN 四态已裁决）」中的 VALID。两者分母不同，禁止混用（2026-11-08 审计发现同一「邮箱覆盖率」在代码/文档/汇报中存在三种口径）。

未二次验证的推测地址、无效邮箱、仅有未经核实的社媒链接均不能证明技术可达。职能邮箱包含 role、generic_sales、procurement、finance、support。已退订、投诉、禁联或硬退信者不得计入已核实的本次可触达人数。

### 1.3 技术可达与本次可触达

**技术可达**按工作空间、UTC 截止日统计。分母为至少有一条代表线索匹配 ICP 且未被拒绝的公司，限 NEW 和 ENRICHED，公司去重。每千家人数密度等于工作空间内去重人数除以公司数再乘 1,000。公司覆盖率单独按至少有一位对应联系人的公司计数。

- T0-001 v3 仅计有效个人邮箱，T0-002 v3 还计有效电话。邮箱需满足 §1.3.1 的验证方式与 180 天窗口，排除职能邮箱和 catch-all。电话核对线路、来源和 90 天窗口。未来验证不计入。
- T0-003/004 v2 分别给出两类技术渠道的公司覆盖率。没有职务证据仍可有技术渠道，不能据此称为已核实的决策人。历史密度 v1/v2 与覆盖率 v1 仅按旧版本查阅，不接入新趋势。旧目标不自动转作新口径的业绩门槛。

**本次可触达**须核对同一空间、操作者、用途、动作、内容版本、公司、线索、画像、联系人、联系点、渠道和时点的最终核验回执。必须确认技术渠道、在职关系、决策层职级（c_level、vp、director、manager）、职务和部门，核对是否属于该 ICP 的目标角色，逐项核对工作空间禁联、全局抑制、制裁、合法依据、用途和同意决策。拒绝优先，缺少证明、时点或主体不符均待核。没有完整分母时不报本次可触达人数。

T0-005 v1 对技术 PLUS 联系人按以下顺序归入一层，记录本库可证的诊断。它不能替代当次检查。

1. `held` 代表线索暂停或制裁待核，或企业域名、公司名命中本空间有效禁联。
2. `missing_role` 缺必要职级、职务、部门、在职状态、买家角色或角色确认。
3. `missing_basis` 技术渠道均缺合法依据记录。
4. `pending_checks` 尚待本次动态核验。仅有依据记录不能证明本次用途已获准。

日汇总没有统一的最终动作回执，已核实人数保持空值。已有可信回执导出时可用[本次动作汇总](../../scripts/metrics/action-reach.mjs)单独核对，结果不授予发送权限。

**反作弊约束**：每次对外报 VRIC 必须同时报「账户数、分子数、CI、验证器版本、金标 `email_valid_precision`、数据日期」，缺一项视为无效声明；`email_valid_precision < 0.95` 时对外口径降级为「估计值」，不得用于合同/SLA。

**历史基线（2026-11-09 只读复核，旧口径）**：全库 match 账户 403、STRICT 分子 0 → `VRIC_1000_STRICT = 0`；主租户 match 账户 128、STRICT 分子 0。0 应读作「从未验证 + 写入缺溯源」，不是市场否定判决（ch01 §2.2）。

#### 1.3.1 VRIC_1000_PLUS 口径细则（内部运营口径）

`VRIC_1000_PLUS` 与 STRICT 共用账户集合 A 与人级去重（§1.3），差别只在「已验证通道」：

```text
人的通道判定（PLUS）：
  email_ok = status='VALID' AND catch_all='not_catch_all'
             AND (verification_method ∈ {'smtp_rcpt','provider_reported','operator'} OR (verification_method='third_party_api' AND verification_state='VALID'))
             AND 非职能邮箱 AND asOf − 180 天 ≤ verified_at ≤ asOf；
  phone_ok = type='phone' AND status='VALID'
             AND phone_type ∈ {'mobile','landline'}
             AND source_type 和 verification_method 均未标记 pattern_guess
             AND verification_state 不属于 INVALID、CATCH_ALL_RISKY
             AND asOf − 90 天 ≤ verified_at ≤ asOf
             AND 该国家/市场的季度人工抽呼校准已完成（50–100 通，connect_rate 与 wrong_number_rate 记录在案）；
  人计入 PLUS ⇔ (email_ok OR phone_ok)，同一人只计 1 次；同时有两条通道仍计 1 人。
```

强制规则：

- **通道拆分必须同时报告**：`VRIC_PLUS = email_only + phone_only + both`，其中 `phone_only` 只表示电话新增覆盖人数，接通与成交另验；只报总数视为口径不全。
- **PLUS 只用于内部运营与电话渠道评估**；对外承诺、合同与 SLA 只能引用 STRICT。
- **不可用条件**：`phone_type` 为 `voip/unknown`、抽呼校准缺失、或号码来源为 `pattern_guess` 的，不计入 `phone_ok`。
- 引擎已核对线路与推测来源。季度人工抽呼校准未接入，PLUS 仅为引擎侧上界，不得据此认定本次可触达。
- **历史基线（2026-11-09，旧口径）**：全库 phone VALID 0 条（30 条 phone 全部 UNVERIFIED，且全在 E2E 租户），`VRIC_1000_PLUS = 0`，通道拆分 0/0/0；PLUS 在 P1 电话验证补齐前无统计意义（n<30 规则）。

### 1.4 回复口径 RR1 / RR3（强制成对报告）

**术语**：`send_attempt`＝一次真实 SMTP 提交（`outreach_send` 一行；同一草稿重试 attempt+1）；`delivered`＝ESP webhook 或 SMTP 250 后无 DSN；`reply_human`＝收件人本人/同事的人工回复，排除自动回复（OOO、ticket、mailer-daemon）、退信 DSN、退订请求、内部测试、重复线程（同一 contact 同一序列只计首次）；`unknown_deliverability`＝发往 UNKNOWN/CATCH-ALL-RISKY 且未收到 DSN 的发送量。

```text
RR1 = |unique_human_replies| / |eligible_send_attempts|
  eligible_send_attempts = send_attempt
    − suppression/DNC 跳过（SKIPPED）
    − 内部/测试/种子地址
    − 同一 draft 的重复重试（attempt>1 只计 1 次）

RR3 = |unique_human_replies| / ( |delivered| + ê × |unknown_deliverability| )
  ê = 过去 90 天、同国家 × 同验证器 × 同 MX 类型分层的可送达率 = 1 − hard_bounce_rate(该分层)
```

**成对报告规则（硬性）**：任何回复率数字必须写成 `回复率：RR1 x%（分子/发送）；RR3 y%（分子/投递 + ê×未知）`。只报一个口径视为无效声明。RR1 对标 Belkins 0.45%（unique replies ÷ emails sent），RR3 对标 2–4.5% 平台口径；两者回答的问题不同（每封的端到端效率 vs 到达收件箱后的内容效率）。

[成对计算器](../../scripts/metrics/reply-rate.mjs)按层扣除跳过、内部和重复发送。未知投递数大于零时必须提供该层 ê。每层和整体均核对回复数与分母。`--check` 接收一条成对声明，按分数重算两位小数百分比，核对共同分子、样本标记和可选区间。原始 JSON 供内部核算，不能直接对外展示。

[周月报](../../scripts/metrics/report.mjs)从同一快照、同一分层的 T3-002/003 及配套计数重算。窗口须一致且为 30 天，全部缺窗口只供内部核对。看板和导出也须成对披露。缺少人级归因、合格发送或分层投递证据时标为不可测，禁止用原始回复事件数除以发送数充当 RR1。

**归因窗口**：回复归因 30 天；跨序列回复归因到最近一次发送；退订/投诉单独计数，不计入回复。

### 1.5 观察窗口与时间语义

- 时间戳统一 UTC；ISO 周按 `date_trunc('week', ts)`（周一起）。
- 三类窗口：`snapshot`（时点状态，按周固化，历史快照不重写）、`rolling`（过去 N 天事件聚合，默认 30 天，bounce 用 7 天）、`cohort`（按发送批次/月份跟踪，归因窗口 30/90 天）。
- 迟到事件：`occurred_at` 与 `received_at` 分开；聚合按 `occurred_at`，允许 72 小时迟到；超过 72 小时的更正走重算任务，不改历史快照。
- 周报按 UTC 窗口计算，发布日按 `Europe/Berlin` 展示，页脚注明。只有日期时按 UTC 日处理，时间戳须带时区。缺失或跨日的观测不以发布日期补作数据日期。

### 1.6 分层维度（strata）

所有指标默认支持以下维度，实现上以 `stratum` JSONB 存储（避免宽表爆炸）；指标行里只写收窄/覆盖：

```text
country（ISO 3166-1 alpha-2，统一大写；如「德国」归一为 DE，未识别值保留核查）
industry（NACE Rev.2 2 位 / SIC 2 位；无值记 UNKNOWN，不丢弃）
employee_band（1-10 / 11-50 / 51-200 / 201-500 / 501-1000 / 1001-5000 / 5000+）
source_class（registry / directory / trade_fair / association / public_web / search / wikidata / paid_vendor / import）
provider_key（具体源：directory / public_web / wikidata / ted / openfda …）
channel（email / phone / linkedin / form）
verifier（zerobounce / millionverifier / emailable / smtp_probe / operator）
persona_role（c_level / vp / director / manager / unknown）
icp_id
review_state（本次触达的诊断分层）
disposition_code（拒收或隔离原因）
workspace_id（仅内部；对外聚合去掉）
week（ISO week，UTC 周一起）
```

约定：分母 < 30 的 stratum 只展示点估计 + 「样本不足」标记；< 10 不展示。对外报告至少按 country × industry 两层切片；内部运营看板默认 country × source_class。`UNKNOWN` 必须显式展示，禁止默认丢弃。

### 1.7 置信区间、样本量与显著性

- **比例指标**用 Wilson score interval（z=1.96）。±5pp 精度需要：p=0.5 约 384 条，p=0.9 约 141 条。小样本按 §1.6 展示，原始计数与区间留作内部复核，不作达标结论。分层汇总按账户数/实体数加权，禁止把各层比例简单平均。
- **连续指标**（成本、时长、N̂）用 bootstrap（1,000–10,000 次，按实体/账户重采样）给 95% CI；报告 median 与 IQR；N̂ 的 CI 必须用捕获历史重采样，不能对点估计套正态近似。
- **实现边界**　三源 N̂ 按实体重采样须显式指定 `--bootstrap-method entity`（见 §6）。`metrics-snapshot.mjs` 的 bootstrap 仅用于 T0-001、T0-002 和 T2-008，对聚合计数做 1,000 次泊松抽样尝试，跳过分母为零的抽样，`ci.reps` 为有效次数。该快照未接入 N̂、成本或时长的实体或账户重采样。
- **实验**：<500/arm 不做频率派显著性（改定性复盘/序贯）；500–2,000/arm 用 Bayesian/sequential；>2,000/arm 才用固定窗口频率派。多重比较用 Benjamini–Hochberg 控制 FDR（q=0.1）；主指标预注册。
- **漂移**：PSI 固定 10 个等频箱；0.1 关注、0.25 告警（经验阈值，需按样本量校准）。

### 1.8 报告格式（强制）

周报/月报一律由 `scripts/metrics/report.mjs` 从 `metric-observation` 快照渲染（模板见 `docs/metrics/reporting.md`），禁止手写数字；未接线/不可测/缺失三种状态分列。

```text
指标：email_valid_rate v1
口径：30 天滚动；分母=已尝试验证邮箱；排除 role 邮箱出分子
结果：0%（0/274），Wilson 95% CI [0%, 1.4%]
分层：DE … / 主租户 …
数据日期：2026-11-09；验证器：smtp_probe（域名级，未做邮箱级 RCPT）
```

---

## 2. 数据来源映射（口径 ↔ 现有表）

| 指标族 | 现有可查表 | 尚缺或待补齐 |
| --- | --- | --- |
| 账户/漏斗（T0/T1 部分、T2 覆盖率） | `canonical_company`、`lead`（status/queue/fit_verdict/icp_id）、`canonical_contact`、`contact_point`、`company_contact_channel`、`company_contact_point`、`company_channel_sighting` | — |
| 来源归因（T1 源指标） | `raw_source_record`（`provider_key`、`source_class`、`ingest_status`、`disposition_code`）、`identity_link`（company ↔ raw，当前每条公司恰 1 个 provider）、`registry_frame`、`registry_snapshot` | 按法域补充外部登记册冻结快照 |
| 判定质量（T1-005/006、G-004） | `lead.fit_verdict` / `fit_reasons`、`icp_backtest`、`judgment_record`、`judgment_review_task`、`lead_decision`、`lead_outcome`、`icp_feedback` | 独立人工标注样本 |
| 验证（T2） | `contact_point.status/verified_at/verification_method/catch_all`、`contact_point_verification_event`（已落表） | — |
| 运行与度量（G/诊断） | `discovery_run`、`discovery_company_job`、`run_event`、`metric_definition`、`metric_observation`、`metric_rollup_daily`、`metric_rollup_weekly` | — |
| 触达/回复（T3/T4） | 不在本库；来自 SaaS 侧触达、回复与商机记录 | 跨库接入按当前报表口径推进 |
| 召回（T1） | `docs/metrics/frames/frame-registry.v1.json`（19 法域登记，校验器 `scripts/metrics/frame-registry.mjs`）；`scripts/metrics/capture-recapture.mjs`（两源 Chapman + 三源 log-linear）；`registry_frame` / `registry_snapshot` | 按已装载来源核对覆盖并补充 CR 估计落表 |
| 金标（T1-005/006、G-004/005） | 以现存人工复核记录为准 | 独立人工标注样本 |

**计数漂移**：本字典引用的库内计数是 2026-11-08 / 11-09 单时点快照，会随运行漂移；引用前先重跑 `scripts/metrics/funnel-baseline.mjs` 与 `scripts/metrics/risky-inventory.mjs`（只读）。

---

## 3. 指标全集（v1–v3，49 个）

> 列说明：**分子 / 分母**为口径表达式（表名指向现有表或 §2 拟定表）；**排除项**只写该指标特有部分（§1.2 的通用排除仍然生效）；**窗口**沿用 §1.5 词汇（含 `cumulative` 累计窗口）；**strata** 列只写对 §1.6 默认集的收窄/覆盖。`T0-001`/`T0-002` 于 2026-12-12 升至 v2（每千家密度 + bootstrap CI），2026-12-17 升至 v3（技术可达）。

### 3.1 T0 北极星

| ID | 指标 | 单位 | 分子 | 分母 | 排除项 | 窗口 | strata | 状态 | 目标/基准 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| T0-001 (v3) | `vric_1000_strict` | count_per_1000 | 技术可达个人邮箱人数 | 匹配公司数 / 1,000 | §1.3 | snapshot/日 | workspace_id | ACTIVE | 新口径单列 |
| T0-002 (v3) | `vric_1000_plus` | count_per_1000 | 技术可达邮箱或电话人数，分渠道 | 同上 | §1.3 | snapshot/日 | workspace_id+channel | ACTIVE | 内部上界 |
| T0-003 (v2) | `vric_strict_account_coverage_rate` | ratio | 有 STRICT 联系人的公司数 | 匹配公司数 | §1.3 | snapshot/日 | workspace_id | ACTIVE | 与 T0-001 v3 同窗 |
| T0-004 (v2) | `vric_plus_account_coverage_rate` | ratio | 有 PLUS 联系人的公司数 | 匹配公司数 | §1.3 | snapshot/日 | workspace_id | ACTIVE | 与 T0-002 v3 同窗 |
| T0-005 (v1) | `action_reach_review` | count | 本次触达前各层去重人数 | — | 技术 PLUS 以外不计入 | snapshot/日 | workspace_id+review_state | ACTIVE | 未证实不报准入人数 |

### 3.2 T1 覆盖与召回（市场分母）

| ID | 指标 | 单位 | 分子 | 分母 | 排除项 | 窗口 | strata | 状态 | 目标/基准 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| T1-001 | `universe_estimate_n` | count | CR 模型估计 N̂（Chapman/log-linear） | — | 见 §6 CR 规则 | 季度 | 默认 | DRAFT | 只报区间，无硬目标 |
| T1-002 | `company_recall_vs_frame` | ratio | frame 抽样中被我们发现的实体数 | frame 抽样实体数 | 已关闭/非 ICP 先剔除 | 月度 | 默认 | DRAFT | 首测基线；季度提升 ≥5pp |
| T1-003 | `company_recall_vs_estimate` | ratio | 我们发现的唯一实体数 | N̂（T1-001） | 同上 | 季度 | 默认 | DRAFT | 报告区间 |
| T1-004 | `domain_resolution_rate` | ratio | 有已验证域名的公司数（`canonical_company.domain` 非空且经 P2 校验） | 需解析域名的公司数（剔除无官网/仅线下） | 目录类源天然无域名，单列 | 月度 | 默认+provider_key | DRAFT（当前只能算「domain 非空」：全库 76.1%） | ≥70%（P2） |
| T1-005 | `fit_precision_golden` | ratio | 金标中模型判 match 且人工判 match | 金标中模型判 match | 抽样标注口径 | 月度 | 默认 | DRAFT | ≥90%（底线 80%） |
| T1-006 | `fit_recall_golden` | ratio | 金标中人工判 match 且模型判 match | 金标中人工判 match | 同上 | 月度 | 默认 | DRAFT | ≥85%（底线 75%） |
| T1-007 | `source_unique_contribution` | ratio | 仅该源贡献的实体数 | 该源实体数 | 重复/非 ICP | 月度 | provider_key | DRAFT | 低于 5% 降权 |
| T1-008 | `source_accept_rate` | ratio | ACCEPTED raw 记录（`raw_source_record.ingest_status`） | 近 7 天滚动窗口内总 raw 记录 | 按 provider 分层；与全历史累计 T1-011 独立 | 7 天滚动 | provider_key | ACTIVE（只读+聚合实现） | 目录 ≥90% |
| T1-009 (v2) | `rejection_reason_distribution` | distribution | 各 `disposition_code` 计数 | 7 天窗口内带 `disposition_code` 的记录总数（含 REJECTED 与 QUARANTINED） | — | 7 天滚动 | disposition_code，另按 provider_key 各算本来源分母 | ACTIVE（只读+聚合实现） | 无单一原因 >50% |
| T1-010 | `frame_freshness_days` | days | asOf − frame 最后更新 | — | — | 日 | frame_key | DRAFT | 核心 frame ≤35 天 |
| T1-011 | `source_accept_rate_cumulative` | ratio | 截至时点（`created_at <= dayEnd`）累计 ACCEPTED raw 记录 | 截至时点累计总 raw 记录 | 按 provider 分层；不读入未来记录，不与 7 日 T1-008 混用 | cumulative/日 | provider_key | ACTIVE（只读+聚合实现） | 与 T1-008 分列对账 |

### 3.3 T2 可触达（联系人）

| ID | 指标 | 单位 | 分子 | 分母 | 排除项 | 窗口 | strata | 状态 | 目标/基准 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| T2-001 (v2) | `email_coverage_rate` | ratio | 有 ≥1 邮箱（任意状态，`contact_point.type='email'`）的 match 账户 | match 账户 | 仅公司通道（`company_contact_channel`）不算「有联系人邮箱」 | snapshot/日 | 默认 | ACTIVE | 对标 80%+（Clay 瀑布 85–95%：https://www.clay.com/guides/waterfall-enrichment ）；当前 18.1%（73/403）、0 VALID |
| T2-002 (v2) | `email_valid_rate` | ratio | 非角色邮箱 VALID 且非通配 | 实际尝试邮箱批次 | 硬退信优先，角色邮箱仅入分母，未尝试单列 | 30 天滚动 | workspace_id | ACTIVE | 缺证不可测 |
| T2-003 (v2) | `catch_all_rate` | ratio | 非角色邮箱 CATCH_ALL_RISKY | 实际尝试邮箱批次 | 硬退信优先，角色邮箱仅入分母，未尝试单列 | 30 天滚动 | workspace_id | ACTIVE | 缺证不可测 |
| T2-004 (v2) | `unknown_rate` | ratio | 非角色邮箱 UNKNOWN | 实际尝试邮箱批次 | 硬退信优先，角色邮箱仅入分母，未尝试单列 | 30 天滚动 | workspace_id | ACTIVE | 缺证不可测 |
| T2-005 (v2) | `phone_fill_rate` | ratio | 有 phone 联系点的 match 账户 | match 账户 | 公司总机不算（人级 phone 才计入） | snapshot/日 | 默认 | ACTIVE | ≥40%（对照 40–65%，Explorium：https://www.explorium.ai/blog/data-for-gtm/b2b-data-api-match-rate-benchmarks/ ）；当前 4/403=1.0% |
| T2-006 | `phone_connect_rate` | ratio | 人工抽呼接通 | 抽呼号码 | 空号/错号单列 | 季度 | 默认 | DRAFT | 报告 |
| T2-007 (v2) | `contact_role_coverage` | ratio | 有决策人角色（seniority ∈ c_level/vp/director/manager）的 match 账户 | match 账户 | 角色未知不算 | snapshot/日 | 默认 | ACTIVE | ≥60% |
| T2-008 (v2) | `contacts_per_matched_account` | ratio | 联系人总数（去重） | match 账户 | 去重 | snapshot/日 | 默认 | ACTIVE | ≥2.0 |
| T2-009 | `verification_freshness_ratio` | ratio | 90/180 天内验证的已验证点 | 已验证点 | — | 周 | 默认+channel | ACTIVE | ≥90% |
| T2-010 (v2) | `cost_per_valid_contact` | usd | 富化+验证+人工成本 | VALID 联系人数 | 含失败成本 | 月 | 默认 | DRAFT | 来源待接入，旧预算已退役，不计算 |
| T2-011 | `valid_personal_contact_points` | count | 匹配账户决策人名下的有效个人联系点总数（按 `contact_point.id` 去重，拆分 `email`/`phone`） | — | 排除职能邮箱、公司通道及过期/未来验证点；与公司覆盖率（T0-003/004）和每千家人数密度（T0-001/002）分开命名 | snapshot/日 | workspace_id+channel | ACTIVE（引擎侧） | 点级计数独立展示 |

T2-001、005、007、008 v2 为当前存量时点值。按 UTC 日独立展示，不累加、不拼接 v1。历史重跑无法还原已修改的角色或匹配状态。

T2-002 至 004 v2 按工作空间和只读视图 `measurement_email_identity_v1` 的匿名邮箱键归组。键仅在单条语句内使用。近 30 个 UTC 日，相邻尝试间隔超过 7 天才另起批次，批内取最新四态裁决。优先采用同次瀑布最终裁决。明确硬退信覆盖窗口内该邮箱的裁决，不独立增加尝试。角色邮箱沿用现有五类排除项。拦截、推测和普通导入不算尝试。没有尝试的邮箱独立统计，只有错误且无裁决的批次或缺失、重复的身份映射使所属空间与总体不可测。其他证据完整的空间独立保留。

### 3.4 T3 互动（触达后；P4 前全部 DRAFT）

| ID | 指标 | 单位 | 分子 | 分母 | 排除项 | 窗口 | strata | 状态 | 目标/基准 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| T3-001 | `delivered_rate` | ratio | delivered（§1.4） | eligible_send_attempts | 见 §1.4 | 30 天滚动 | 默认 | DRAFT | ≥95% |
| T3-002 | `reply_rate_rr1` | ratio | unique human replies | eligible sends | 见 §1.4；成对报告 | 30 天滚动 | 默认 | DRAFT | 对照 0.45%（Belkins：https://belkins.io/blog/cold-email-response-rates ） |
| T3-003 | `reply_rate_rr3` | ratio | unique human replies | delivered + ê×unknown | 见 §1.4；成对报告 | 30 天滚动 | 默认 | DRAFT | 对照 2–4.5%（Smartlead：https://www.smartlead.ai/benchmarks/average-cold-email-reply-rate ） |
| T3-004 | `positive_reply_rate` | ratio | positive 回复（`OutreachReply.classification`，经金标校准） | 同 RR3 分母 | OOO/自动回复 | 30 天滚动 | 默认 | DRAFT | 报告 |
| T3-005 | `meeting_booked_rate` | ratio | 已预约会议（contact+日历事件 ID 去重） | 同 RR3 分母 | 重复会议 | 30 天滚动 | 默认 | DRAFT | 报告 |
| T3-006 | `meetings_per_1000_delivered` | count_per_1000 | held meetings | delivered/1000 | — | 月 | 默认 | DRAFT | 对照 3–10 |
| T3-007 | `reply_rate_per_contact` | ratio | unique human replies | 序列触达的联系人数 | 与 RR1/RR3 同回复定义 | 30 天滚动 | 默认 | DRAFT | 对照 Smartlead 中位 0.74%/联系人 |

### 3.5 T4 商业（P4 前全部 DRAFT）

| ID | 指标 | 单位 | 分子 | 分母 | 排除项 | 窗口 | strata | 状态 | 目标/基准 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| T4-001 | `meeting_held_rate` | ratio | held | booked | 取消/爽约单列 | 月 | 默认 | DRAFT | ≥60% |
| T4-002 | `opportunity_rate` | ratio | opportunity | held | 阶段须预先定义 | 月 | 默认 | DRAFT | 30–50% 锚点 |
| T4-003 | `pipeline_usd_per_1000_accounts` | usd_per_1000 | pipeline USD（去重） | ICP 账户/1000 | — | 季度 | 默认 | DRAFT | 报告 |
| T4-004 | `cost_per_meeting` | usd | 全载成本（工具+人力） | held meetings | — | 月 | 默认 | DRAFT | 邮件 $150–400（Bridge Group 2025：https://blog.bridgegroupinc.com/hubfs/resources/TBG%202025%20Sales%20Development%20Report.pdf ） |
| T4-005 | `cost_per_opportunity` | usd | 全载成本 | opportunities | — | 季度 | 默认 | DRAFT | 报告 |

### 3.6 Guardrail（红线）

| ID | 指标 | 单位 | 分子 | 分母 | 排除项/说明 | 窗口 | strata | 状态 | 阈值 |
| --- | --- | --- | --- | --- | --- | --- | --- | --- | --- |
| G-001 | `bounce_rate_hard` | ratio | hard bounces | delivered+sent | 软退信连续 3 次按硬退 | 滚动 7 天 | 默认 | DRAFT（P4 接线） | <2% 目标；≥5% 停发 |
| G-002 | `spam_complaint_rate` | ratio | complaints | delivered | — | 滚动 7 天 | 默认 | DRAFT（P4 接线） | <0.1%；0.3% 硬线（SES：https://docs.aws.amazon.com/ses/latest/dg/faqs-enforcement.html ） |
| G-003 | `suppression_hit_rate` | ratio | 被 suppression 拦截的发送 | 命中 suppression 的名单 | — | 实时 | 默认 | DRAFT | 必须 100% |
| G-004 | `judge_human_agreement` | kappa | judge 与人工一致（Cohen's κ） | 人工标注样本 | 按任务分层；与每位标注者分别比较 | 月 | 默认+task | DRAFT | κ ≥0.6（目标 0.8） |
| G-005 | `annotation_kappa` | kappa | 双人一致 | 双标样本 | — | 每次标注 | 默认+field | DRAFT | ≥0.6 才发布金标 |
| G-006 | `psi_drift` | index | PSI（固定 10 等频箱） | — | 分箱固定 | 周 | 维度逐个 | DRAFT | >0.1 关注；>0.25 告警 |
| G-007 | `metric_freshness_hours` | hours | now − 最新 observation | — | — | 实时 | 默认 | DRAFT | ≤26h |
| G-008 | `event_backlog_seconds` | seconds | now − 最老未消费事件 | — | — | 实时 | 默认 | DRAFT | ≤900s |
| G-009 | `bounce_rate_total` | ratio | hard+soft bounces | delivered+sent | — | 滚动 7 天 | 默认 | DRAFT | 报告（辅助 G-001） |
| G-010 | `golden_gate_status` | status | 最近一次 `golden_eval_run.gates` 全绿=GREEN | — | 任一 gate 红即 RED | 每次跑批 | 金标集 | DRAFT | 红即阻断发布 |

**状态说明**：ACTIVE＝本版已有只读 SQL 实现或在现有表上可直接算；标「引擎侧」的指标只实现了本库可验部分（suppression/合法依据等 SaaS 侧条件见 §5）；DRAFT＝口径已定义但数据/采集未就位（P4 前 T3/T4 全部 DRAFT，P4 接线后转 ACTIVE）。

---

## 5. 已知口径限制（必须随报告披露）

1. **本次触达须核对完整回执**。引擎可读队列与企业禁联信号。个人渠道退订、制裁结果有效性及具体用途等仍须以同次动作的执行证据核对。
2. **国家别名**。2026-11-09 盘点有 DE 846、德国 72。引擎的 `metric-queries.ts` 和脚本的 `metric-filters.mjs` 共用 `apps/api/src/measurement/country-aliases.json`，在 API 分层、快照、漏斗与 `capture-recapture.mjs` 中合并常见国名与 ISO-3 别名，漏斗另列非空且未用两位大写字母的原始行数。格式检查不能确认 ISO 注册有效性或所有入库入口与历史存量已归一。
3. **来源归因单一化**：`identity_link` 当前每公司恰 1 个 provider；多源同公司会退化为任意一条。source_unique_contribution 在 P2 帧矩阵接入前只作近似。
4. **初次盘点时的「已尝试验证」分母极薄**：274 条邮箱中仅 24 条有 `verification_method='pattern_guess'`（非真实验证）、250 条从无验证记录；T2-002/003/004 当时读数不具统计意义（n<30 规则适用）。
5. **`contact_point.value` 是加密列**：本字典所有读数只用元数据列，不解密、不输出任何地址明文。
6. **测试租户污染**：全库指标必须与主租户并列报告；仅主租户读数可用于业务结论。
7. **验证方式以实际写入器为准。** 旧数据保留 smtp_rcpt、provider_reported、operator。第三方邮箱验证器写入 third_party_api，需同时满足状态与四态判定均为 VALID、非通配、个人邮箱及时效条件。岗位证据另用于本次核验。导入与模式猜测不能直接计入。仅按当前行计算的历史结果不能还原过去所有状态。

---

## 6. capture-recapture（T1-001/T1-003）口径补充

- 两源（Lincoln-Petersen/Chapman）仅作 sanity check，**不单独出结论**；`m11<5` 不报 N̂；`m11<25` 时 CV>20%，只报量级。
- 三源及以上用 log-linear（两两交互起步，G²/AIC/BIC 选型）或 LCMCR；缺失格（未被任何 frame 捕获）的拟合值即 N̂₀。
- 必须同时报告：每 frame 的 n、两两交集、模型选择、N̂、bootstrap 95% CI、CV、敏感性（去任一 frame 后 N̂ 变化）。
- **实现（v1.1 起）**：`scripts/metrics/capture-recapture.mjs`
  - 两 frame：确定性键匹配 + Chapman（`--a/--b`）。`m11<5` 不出 N̂；`m11<25` 只报量级。
  - 三 frame 使用 `--frame A=a.csv --frame B=b.csv --frame C=c.csv` 构建键簇捕获矩阵。8 个候选 log-linear 模型（独立/单交互×3/双交互×3/饱和）按 G²+2p（AIC）选型，饱和模型因 df=0 不可估而单列。观测实体 <10 或最小两两交集 <5 阻断，交集 <25 警告，模型间跨度 >30% 只报范围。
  - 按 §1.7 计算 N̂ 区间时加 `--bootstrap-method entity`。去重和跨源匹配后，每个实体贡献一条完整捕获历史。每轮从这些历史中等概率有放回抽取 N_obs 条，保留重复抽中的次数，按原选定模型重新拟合缺失格，计算 N_obs + N̂₀。兼容默认值 `parametric` 仍按拟合格独立做泊松抽样，观测总数随抽样变化，仅供对照。
  - 两种方法均固定匹配结果和模型，`--bootstrap` 为 1,000–10,000 次尝试（默认 1,000），`--seed` 默认 `20261108`。JSON 的 `bootstrap` 记录 `method`、`seed`、尝试次数 `attempts` 和有效次数 `reps`。按有效 N̂ 样本线性插值，`ci95` 取第 2.5 和 97.5 百分位，`median` 取第 50 百分位，`iqr` 为第 75 与第 25 百分位之差。CV 为标准差除以均值。
  - 实体法遇到模型项的零边际、拟合未收敛或缺失格估计无效时，原样本不报告，重采样则跳过该次并提示可能的偏差。无有效抽样或有效估计全部相同也不报告 N̂ 和区间，不自动切换到参数化法。
  - **第二段概率匹配（v1.3 起）**：`--probabilistic` 启用 Splink 式两段式的简化第二段——blocking（姓名首 token+国家 / 邮编前缀+国家）→ 固定权重 Fellegi–Sunter 形状评分（domain/registry 硬键 ±6、name Jaro–Winkler 0–5、国家/城市/邮编 ±），阈值 auto ≥8 / review 4–8 / reject <4；已由确定性硬键合并的对不重复评分；review 队列供人工复核并计 match precision（ch01 要求 ≥95%）。阈值经 `probabilisticThresholds` 可调，EM 训练属后续。
  - **Chao 下界与留一法敏感性（v1.3 起）**：`N̂_chao = D + f1²/(2·f2)` 作异质性保守下界；三 frame 自动输出留一法表（剔除每个 frame 后的 N̂，k=2 子集用 Chapman），跨度 >40% 降置信（ch01 §3.4.7）。
  - 局限：固定权重非 EM；k>3 与 LCMCR 未实现；bootstrap 未覆盖模型选择不确定性——报告必须携带这些限制。

---

## 7. 版本与变更流程

1. 指标是一等公民：唯一 ID 不复用；删除指标用 `status: RETIRED`，不删行。
2. 任何口径变更（分子/分母/排除项/窗口/分层）必须升 `version` 并在机器字典 changelog 记录 `breaking: true|false`；breaking 变更须附新旧口径 ≥30 天重叠对比。
3. 变更流程：提出 → 数据工程评审 → 产品确认 → 按工作区规则合入。
4. 「为提升指标而放宽验证口径」一律按 breaking 变更处理并用人工裁决样本复核；未走流程的口径修改视为缺陷。
5. **机器化**：`docs/metrics/dictionary/*.json`（`metric-definition/v1`，按 tier 分文件）+ `docs/metrics/schemas/metric-definition.v1.schema.json` + `docs/metrics/schemas/sources.v1.json`；本地校验命令为 `node scripts/metrics/metrics-lint.mjs`（检查字段词表、ID/名称唯一、tier 与 ID 前缀一致、来源登记、changelog 连续性、非「待核」基准必带 https URL 以及 `docs/metrics/alerts/rules.v1.json`）。同一命令还离线核对真实合同：`sources.v1.json` 各级别与迁移回放后的现存表一致，`reject-reasons.v1.json` 与 `RawSourceDispositionCode`、数据库回执函数一致，`metric-queries.ts` / `metrics-snapshot.mjs` 的 ID、版本、窗口、CI、分层与字典一致且每个 ACTIVE 指标有未跳过的实现，度量代码不读 `contact_point.value`。合并前加 `--base <基线提交>` 校验不删行、RETIRED 不复用、口径字段变更必升版本、已发布 changelog 只增不改。已知但待决策的漂移登记在 `docs/metrics/schemas/lint-waivers.v1.json`，修复后必须删除对应豁免。查询表达式检查状态以 `exprStatus` 字段为准。
6. 本 markdown 与机器字典必须同步修改：口径变更同时改两处并升版本；`node scripts/metrics/metrics-lint.mjs` 校验 §3 表格与 JSON 的 ID、名称、单位、版本、状态和指标总数一致；窗口与 strata 列仍是自由文本，以 JSON 为准，人工版负责解释与上下文。

---

## 9. 外部基准来源（本版引用）

- Clay waterfall enrichment：https://www.clay.com/guides/waterfall-enrichment
- Explorium match-rate benchmarks：https://www.explorium.ai/blog/data-for-gtm/b2b-data-api-match-rate-benchmarks/
- BounceZero provider study：https://bouncezero.io/b2b-contact-database-provider
- AWS SES enforcement FAQ：https://docs.aws.amazon.com/ses/latest/dg/faqs-enforcement.html
- Belkins cold email response rates：https://belkins.io/blog/cold-email-response-rates
- Smartlead reply-rate benchmarks：https://www.smartlead.ai/benchmarks/average-cold-email-reply-rate
- Bridge Group 2025 SDR report：https://blog.bridgegroupinc.com/hubfs/resources/TBG%202025%20Sales%20Development%20Report.pdf
- Wilson score interval：https://en.wikipedia.org/wiki/Wilson_score_interval
- AAPOR response-rate overview（RR1/RR3 思想来源）：https://aapor.org/wp-content/uploads/2022/12/Response-Rates-Overview-508.pdf
- 仓内配套：[frame-registry.md](frame-registry.md)、[scripts/metrics/README.md](../../scripts/metrics/README.md)
