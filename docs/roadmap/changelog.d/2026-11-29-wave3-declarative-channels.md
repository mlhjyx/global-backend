---
date: 2026-11-29
pr:
title: "feat(channels): 升级 channel-manifest/v1 五驱动、流式工商库导入、AI 一次建规则自愈与治理生命周期"
---

- 起因：Wave 3 支柱 4 要求告别一国一展会硬编码，把 `channel-manifest/v1` 升级为统一五协议驱动，补齐千万级政府公开工商库与 8 国协会底表的有界内存流式增量导入、零 LLM 成本 HTML 目录抽取与 AI 一次建规则自愈，并把 `DRAFT -> PROBE -> CANARY -> ACTIVE -> DEGRADED / SELF_HEALING` 治理生命周期固化为强制门禁。
- 改动：
  - `packages/contracts/src/channels/channel-manifest.ts` 与 `channel-manifest-drivers.ts`：向后兼容扩展 `channel-manifest/v1` JSON Schema 与类型，标准化五协议驱动（`rest_json_api`、`bulk_dump_stream`、`html_directory`、`federated_search_maps`、`sdk_plugin`）及 `lifecycle` 配置块。
  - `apps/api/src/channels/connector/channel-manifest-drivers.ts`、`channel-manifest.ts` 与 `html-manifest-adapter.ts`：补齐五驱动语义校验、SSRF 主机黑名单、安全 CSS/正则防护、ADR-003 禁 PII 列映射校验及 `source_channel` 无迁移列投影。
  - `apps/api/src/channels/drivers/`：落地统一零自然人 PII 的 `RawEntityEnvelope`（含 `registry_entity` 与 `platform_shared.company_fact` 投影桥）、真流式分块 `bulk_dump_stream` 驱动（CSV/TSV/JSONL/NDJSON/XML + gzip/zip、有界内存分批、断点续传 checkpoint/resume、去重、自然人过滤与 contentHash 增量 diff）、确定性零 LLM `html_directory` 抽取器（CSS/JSON-LD/Regex/Hybrid）以及 `rest_json_api` / `federated_search_maps` / `sdk_plugin` 驱动。
  - `apps/api/src/channels/channel-lifecycle.ts` 与 `apps/api/src/channels/synthesizer/`：落地 `DRAFT -> PROBE -> CANARY -> ACTIVE -> DEGRADED / SELF_HEALING` 不可变状态机、自动化 `PROBE` 四维门禁（robots/ToS/source_policy、5 条样本质量、完整度评分、严格零 PII）、`HtmlDirectoryManifestSynthesizer` 单次模型合成 + 立即确定性验证，以及 `ZeroResultSelfHealer` 连续掉零降级与有界自愈提案（严禁绕过 PROBE 与 Ops 审批自动上线）。
  - `apps/api/src/channels/catalogs/` 与 `scripts/import-bulk-registry-dump.mts`：新增欧亚及全球主流开放工商库声明式 `bulk_dump_stream` 清单（UK Companies House、FR SIRENE、AU ABR CSV/XML、BR CNPJ、GLEIF LEI、JP NTA 法人番号、US SAM、8 国协会 JSONL）、复用 `ASSOCIATION_DIRECTORY_CATALOG` 派生的 8 国 + 泛欧 32 个协会目录清单，以及默认 `--dry-run` 幂等流式导入 CLI 与测试样例。
- 测试：本地完成 `@global/contracts` 构建、`@global/api` `tsc -p tsconfig.build.json --noEmit`、全量 `src/channels/` Vitest 套件（含 10,000 行有界内存流压测、gzip/zip/XML/CSV/JSONL、断点续传、AI 单次合成与掉零自愈、生命周期与 PROBE 门禁、9 个工商库与 32 个协会清单测试）、CLI 实跑及全部静态/治理快门（G9/G16/G17、`execution-authority-policy`、`governance-changelog-fragments`、`governance-document-drift`、`pnpm docs:verify`、`gitleaks`）。
- 未做：零 Prisma 数据库迁移；未在现网数据库执行 `--execute` 批量写库，待 PR 合入并按独立运营授权分国导入。
