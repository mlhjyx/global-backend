# Frame 装载、查询与召回审计脚本

本目录用于清洗官方免费企业登记册、装载到平台表、预览 `registry_frame` 查询契约以及计算寻源召回审计。市场分母登记信息见 [Frame 登记表](../../docs/metrics/frame-registry.md)，核心实现在 [apps/api/src/registry/](../../apps/api/src/registry/)。

## 目录内容

- `frames/<frameKey>.json`：帧定义与列映射（`registry-frame/v1`，由 `parseFrameConfig` 校验）；[frames/catalog.json](frames/catalog.json) 汇总现有帧配置及编号体系。
- `prepare-open-data.mts`：官方免费全量压缩包（UK Companies House / AU ABR ABN / BR RFB CNPJ）流式解压清洗 CLI，直接经 `unzip -p` 流式过滤并输出无个人敏感信息的标准 CSV（不整包解压，跳过自然人、个体户、MEI 与 Socios）。
- `import-frame.mts`：CSV / JSON 登记册装载 CLI（属主连接写平台表）。
- `query-preview.mts`：`registry_frame` 查询预览（只读，验证过滤条件与输出形状）。
- `recall-frame-export.mts`：把数据库里某 frame 最新 `PARSED` 快照导出为冻结分母文件（`recall-frame-export/v1`，带可复算 SHA-256）。
- `recall-pool-export.mts`：把指定工作空间与寻源 run 的物化产出导出为审计池文件（`recall-pool-export/v1`，注册号键按 `registry_frame` 提供者的 `scheme:number` 解析）。
- `recall-audit.mjs`：召回审计 CLI（Node 22 原生执行，无需先构建），输出固定模板 Markdown 与 JSON（Wilson 95% 置信区间）。

## 官方开放数据清洗与装载

原始压缩包存放在工作区外（如 `/global/data/registry-imports/<source>/<date>/`，不提交入库）。先经 `prepare-open-data.mts` 清洗，确认分布无误后再用 `import-frame.mts` 装载（严禁整包解压或导入自然人姓名、个人街道地址、个人邮箱或电话）：

```bash
# 1. 先抽 1 万行样本核对清洗分布
pnpm exec tsx scripts/frames/prepare-open-data.mts \
  --source au --input /global/data/registry-imports/au/2026-11-27 \
  --out /global/data/registry-imports/au/2026-11-27/cleaned-sample.csv --max-rows 10000

# 2. 全量流式清洗
pnpm exec tsx scripts/frames/prepare-open-data.mts \
  --source au --input /global/data/registry-imports/au/2026-11-27 \
  --out /global/data/registry-imports/au/2026-11-27/cleaned.csv

# 3. 离线 dry-run 核对列映射（不连库、不出网）
pnpm exec tsx scripts/frames/import-frame.mts \
  --frame scripts/frames/frames/au-abr-abn.json \
  --file /global/data/registry-imports/au/2026-11-27/cleaned.csv --dry-run

# 4. 正式装载（DATABASE_URL 缺省读 packages/db/.env 属主连接；可追加 --propose-links 生成链接提案）
pnpm exec tsx scripts/frames/import-frame.mts \
  --frame scripts/frames/frames/au-abr-abn.json \
  --file /global/data/registry-imports/au/2026-11-27/cleaned.csv
```

装载行为幂等：相同文件摘要且 `parserVersion` 一致会复用既有 `PARSED` 快照，实体按 `(scheme, reg_number)` upsert；处于 `PAUSED` 或 `ARCHIVED` 状态的 frame 会拒绝装载。

已登记开放数据集与许可要求：

| `frameKey` | 国家 / 编号体系 | 许可 | 署名与隐私约束 |
| --- | --- | --- | --- |
| `gb_companies_house` | GB / `gb_crn` | `OGL-UK-3.0` | 保留 OGL v3.0 与 Crown copyright 署名；不导 `CareOf` 和街道门牌地址；UK SIC 2007 映射到 NACE Rev.2 |
| `au_abr_abn` | AU / `au_abn` | `CC-BY-3.0-AU` | 保留 Commonwealth of Australia CC BY 3.0 AU 署名；跳过自然人个体户、家庭信托与养老金，仅留法人事实与州/邮编 |
| `br_rfb_cnpj` | BR / `br_cnpj` | `CC-BY-ND-3.0` | 保留 RFB 开放数据署名；跳过 MEI、个体户（`2135`）与 `Socios*.zip`，不导街道门牌、电话和邮箱；CNAE 2.0 映射到 NACE Rev.2 |

## 查询预览与 `registry_frame` 发现源

```bash
pnpm exec tsx scripts/frames/query-preview.mts \
  --country FR --nace 28 --band 10-49,50-249 --limit 20
```

过滤规则见 [apps/api/src/registry/query.ts](../../apps/api/src/registry/query.ts)：`country`（ISO2）必填、未知过滤键拒绝、仅查询 `withdrawn_at IS NULL` 且最新快照为 `PARSED` 的实体；行业词与 ISIC 码经 [industry-map.ts](../../apps/api/src/registry/industry-map.ts) 映射到 NACE 前缀；源特有属性（如法国 `diffusionCommerciale=false`）原样带到 `attributes.registry.sourceAttributes` 供下游触达拦截使用。

[registry-frame.provider.ts](../../apps/api/src/discovery/providers/registry-frame.provider.ts) 默认关闭（`REGISTRY_FRAME_PROVIDER` 未开启时返回 `SOURCE_LINEAGE_UNAVAILABLE`）；设为 `on` 且 `data_provider` 启用后，适配器按 `local_query` 血缘构造可复算的确定性本地查询回执，关闭开关即可回滚。

## 域名解析、校验与人工复核模型

`apps/api/src/registry/domain/` 包含配套领域逻辑：

- [domain-resolver.ts](../../apps/api/src/registry/domain/domain-resolver.ts)：合并 search、CT、CC 与 `wikidata_p856`（标签相似度 `>= 0.85`，最多查 3 个实体，单路失败隔离）产出候选域名。
- [domain-verifier.ts](../../apps/api/src/registry/domain/domain-verifier.ts)：对候选域名与法律页文本做确定性打分（注册号精确 `+55`、VAT 精确且 VIES 通过 `+35`、邮编与城市 `+20`、名称相似 `+15/+8`、域名词元 `+5`；`VERIFIED >= 90`、`AMBIGUOUS 55–89`、`< 55` 或负证据 `REJECTED`；两个以上候选达 55 分判为 `AMBIGUOUS`），支持 DE/FR/GB/IT/ES/NL/BE/CH 法律锚点抽取。
- [domain-review.ts](../../apps/api/src/registry/domain/domain-review.ts)：为 `AMBIGUOUS` 与抽样 5% 的 `VERIFIED` 生成复核任务模型与 SLA 统计（3 个工作日；状态 `OPEN → APPROVED / REJECTED / NOT_FOUND / EXPIRED`，超期只告警不自动改判）。

## 召回审计

先从数据库导出冻结分母和寻源结果池，再运行召回审计（使用已获授权的样本工作空间和 run ID）：

```bash
pnpm exec tsx scripts/frames/recall-frame-export.mts --frame fr_sirene --out /tmp/fr-frame.json
pnpm exec tsx scripts/frames/recall-pool-export.mts \
  --workspace "$RECALL_WORKSPACE_ID" --run "$RECALL_RUN_ID" --out /tmp/run-pool.json

node scripts/frames/recall-audit.mjs \
  --frame /tmp/fr-frame.json \
  --pool /tmp/run-pool.json \
  --period 2026-11 --sample 384 --seed 2026-11 \
  --out /tmp/recall-audit
```

可选参数 `--baseline <上期报告.json>` 输出逐层环比（变化绝对值 `>= 5pp` 标记告警），`--verdicts <裁决.json>`（元素形如 `{ scheme, regNumber, missReason }`）统计漏召原因 Top-5 与未归因条数。

## 批量核对企业登记身份

销售线索和专利持权人需要核对登记号时，可直接查经过复核的本机 SQLite 索引。运行环境需要 Python 3.11 以上和标准库 sqlite3。一次打开一批来源，逐行读写 JSONL，不连接业务库。每行只传两位大写国家代码和企业查询条件。

```sh
python3 scripts/frames/identity-lookup.py "$REGISTRY_CATALOG" < queries.jsonl > results.jsonl
```

- 按登记号传 `{"country":"GB","scheme":"gb_crn","regNumber":"00123456"}`，保留前导零。按名称传 `{"country":"GB","name":"Example Ltd"}`，可选指定 scheme。名称只做 NFC、大小写折叠与空白归一。
- 每行输出 status 和 matches，保留来源、署名、快照日期和内容摘要。登记号命中为 number_found，唯一同名为 name_candidate，多条为 ambiguous，查无结果为 not_found。未收录不代表企业不存在。同名不证明同一法人、集团控制、经营状态或采购意向。输出不自动改写记录或授予联系许可。
- 运维管理独立只读目录。清单是以 scheme 为键的 JSON 对象，每项含 directory（不可变版本目录）、snapshot（日期）、source（HTTPS 数据集地址）、attribution（含必要署名）、sha256（索引输入摘要）、indexSha256（索引文件摘要）、checked 和 correct（按登记表完成独立复核后的抽查数与正确数）。只发布完成抽查的版本，先校验再原子替换清单，回退时切回原清单。不得用查询输入指定索引路径或自行填报抽查结果。
- 每个目录下 companies.sqlite 的 metadata(k,v) 保存 input_sha256，company 表提供 country、scheme、reg_number、legal_name、legal_form、city、name_key，主键为 (scheme,reg_number)，按 (country,name_key) 建索引。运行前核对两个摘要及抽查数，拒绝未发布的登记体系。批处理中途报错时丢弃部分输出，修正输入后重跑。
