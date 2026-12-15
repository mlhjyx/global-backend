# 模型任务登记与改动规则

[模型任务台账](../governance/model-task-registry.json) 是引擎的机器可读登记。每个 [`AI_TASKS` 契约](../../apps/api/src/ai-tasks/task-registry.ts) 在 `registrations` 中有一项。一个任务可以对应多条 `calls`，例如文本分析和视觉识图各占一条。台账覆盖 23 个注册任务及 53 条调用明细，含共用 JSON 修复和向量化。回信意图分类目前仅登记。路由字段写源码默认值和可覆盖的变量名。默认关闭跨通道兜底，启用时才按主模型查源码兜底表，并应用资格判定白名单、视觉传输等限制。

## 新增或修改

1. 在契约中给出任务 ID、用途、模型和时限、缓存策略以及显式的 `promptVersion`。新任务使用 `prompt-v1`。只有经同题评测批准的新档位才声明 `reasoningEffort`。
2. 登记任务及全部独立用途或执行分支，记录代码位置、用途、源码模型和兜底顺序、推理档位、时限、输入数据类别与缓存。把实际参与构造提示词的常量、函数和共用模板列进 `promptSources`，格式为仓库相对路径或 `路径#符号`。符号有同名方法时可以用 `路径#var:名称` 指定变量。向量化的 `promptVersion` 为 `null`。
3. 修改 system 提示、用户模板、共用包装或提示所用规则时，将受影响任务的 `promptVersion` 由 `prompt-vN` 升到 `prompt-v(N+1)`，同步更新调用明细。共用 JSON 修复模板单独登记版本。受开关控制并继续使用同一任务的提示分支单列调用明细，用 `promptVersionSource` 指向高于默认的版本常量。开关关闭时继续使用默认版本、模板和请求键。更新登记哈希并在 PR 说明里附旧版和新版、涉及任务及回退方式。
4. 换模型、改提示词、改推理档、改主备路由或改缓存时，先用相同的固定留出样本和同一份输入对比旧版与新版。记录主指标、硬错误、完成率和兜底情况。缓存改动另做冷、热、跨租户和失效验证。主控在门槛达标、硬错误为零且主要指标未退步后放行。证据不足时沿用旧配置。

在引擎仓根目录运行以下命令。作者或主控手动执行。

```sh
node scripts/check-model-task-registry.mjs
node scripts/check-model-task-registry.mjs --update-hashes
node scripts/check-model-task-registry.mjs --base <基线提交>
```

脚本核对注册项、默认模型、超时、缓存、推理档、兜底表、调用文件与模板 SHA-256。模板改动须升版，版本号须单调递增。默认用本地 `origin/main` 的登记比对模板变更和版本变化。评审时可用 `--base` 额外对照前一版本的固定提交。已确认变更并更新版本后，用 `--update-hashes` 刷新登记值。检查按声明或文件的语法标记计算，文档注释和模板外的排版可独立调整。涵盖某个符号中的其他执行逻辑时，脚本会保守地要求作者判断影响范围。把模板移到新位置时，同一改动内更新来源定位。把传给网关的外部 Schema 常量、枚举和模板依赖一起登记。

## 运行记录

`ai_trace.meta` 中的四项用于复核一次网关尝试。

| 字段 | 值 |
| --- | --- |
| `promptVersion` | 契约声明的任务版本。 |
| `promptHash` | 终判 v2 复用静态 `PROMPT_HASH`，采购场景复用相应变体。其他任务租户内使用独立用途的带密钥 HMAC-SHA256，计算 system 和渲染后的用户提示，工具对话使用当轮消息。没有合法租户密钥时记 `null`。动态摘要受租户和密钥轮换影响，源码版本比对使用台账里的静态 `promptTemplateHash`。 |
| `reasoningEffort` | 请求声明的档位，默认省略时记 `null`。视觉路径沿用各传输现有参数。 |
| `fallbackIndex` | 主选为 `0`，第一和第二兜底依次为 `1` 和 `2`。同模型重试和同路由修复沿用原位次。产生 trace 的缓存结算记 `null`。 |

四项只保存版本、摘要、档位和位次。Native Discovery 将这四项写入原有操作结算 trace。延迟对账和恢复结算保留已记的提示元数据。共用结构修复在普通网关路径沿用调用汇总 trace，在 Native Discovery 的修复结算行记录当次修复提示的摘要。

### 协议与推理档位

`none` 只在确认支持该值的 OpenAI 模型上写入请求。在其他模型上省略推理控制字段，由上游采用默认值。配置为 `xhigh` 时，支持该档位的 OpenAI 和 Claude 模型使用原值。已知支持 `max` 的 Claude 4.6 路径将 `xhigh` 映射为 `max`。能力未经确认的模型和 Chat Completions 工具对话会在发请求前拒绝 `xhigh`。评测须覆盖实际主选与兜底协议。 [OpenAI 推理档位](https://developers.openai.com/api/docs/guides/reasoning) · [Claude 推理档位](https://platform.claude.com/docs/en/build-with-claude/effort)

## 提示词与路由变更记录

| 变更 | 涉及任务与版本 | 路由与档位 | 验证与回退 |
| --- | --- | --- | --- |
| 跨国公司经营地（B2-2b 审查修订） | `discovery.classify_trade_role` 从 `prompt-v5` 升至 `prompt-v6`，在流式画像的同一次调用中提取子公司、实体地址和登记依据，同页原文核对后供 L1 使用。 | 保留模型、发送上限、时限与原有备用路由。 | 用德文子公司、英文列表、地址、登记号与仅提办公室、仓库、客户或市场的反例回放。回退同时恢复输出结构、提示、台账与市场判定。 |
| 买家联系渠道（B2-2b） | `contact.find_decision_makers` 由 `prompt-v2` 升至 `prompt-v3`，按岗位原文区分采购、技术选型和经营管理，明确新供应商申请与采购联系的方向。 | 保留原模型、时限、输出上限与备用配置。 | 公开网页派生样本按同一网关回放，核对登录、条款、客户报价、非采购岗与正例。回退需同步撤销提示、登记与读取新证据的判断。 |
| 官网联系方式小图（B1-12 PR-2） | 新增 `contact.read_image`（`prompt-v1`），只接收单张裁边 PNG。 | 主用 `gpt-6.2-sol`，启用跨通道备用时单图 15 秒内可转 `gemini-3.8-flash`，每家公司合计 25 秒。 | 只采纳同域或子域邮箱及通过国别校验的电话，实时联系页仅记录图片年龄，未确认前不计可达性、不提供直跳、不自动付费验邮。默认关闭，回退关闭 `CONTACT_IMAGE_OCR_ENABLED`。 |
| 官网决策人直出带引文结果与单遍确定性核对（B2-2 第三、四轮） | `contact.find_decision_makers` 由 `prompt-v1` 升至 `prompt-v2`，精简系统与用户提示重复规则、明确要求 `employment_quote` 必须包含页面上该人全名且允许同卡渠道复用 `employment_quote`，在现有一次官网调用中直接输出每人任职状态与原句、业务范围、物料组/产品线、地点/分支、语言、汇报关系、个人社媒链接、分机号、任期日期原句、每条渠道的归属/用途/原文片段，以及公司级采购入口（严禁含个人信息，仅收页面真实链接）与页面更新日期；社媒路径同步支持从 `channels[]` 兜底读取个人邮箱与电话。代码改为单遍页面快照（完整还原 CF/CSS/TYPO3/Joomla/EAE/EEB/内嵌 JSON 邮箱、完整 SHA-256 缓存键、可见正文语义摘要）+ 全页确定性核对（邮箱、电话、WhatsApp 与社媒全页唯一归属与共享降级、他人邮箱否决与职能箱入公司渠道、公司入口个人信息清洗、任职含姓名与封闭年份区间拦截、给模型与核对块统一剥离属于 `snapshot.pageHrefs` 的内联 `(https://...)` 并按单卡整体对齐 `<p>` 拆卡、去重按条目语义、离任重抓降级旧记录不新建重名）；`decision_maker` 最多 4 页人员子页改为并发上限 4 的并行抽取，来源时钟放宽至 `150s`/`210s` 且超时保留已完成页结果。 | 默认首选显式定型为 `gpt-6.2-sol`（`DECISION_MAKERS_MODEL`，`primaryAttemptTimeoutMs=90s`、`timeoutMs=120s`、`cacheable: false`，不设推理档，不受通用 `MODEL_ACQUISITION_MODEL` 影响；支持 `MODEL_DECISION_MAKERS_MODEL` 或 `MODEL_ACQUISITION_TASK_MODELS` 单独覆盖）；允许跨通道且开启兜底时，本任务的 `gpt-6.2-sol` 仅使用经同输入比对的 `deepseek-flash` 作为备用（优先于 `gpt-6.2-sol` 通用备用表）。选型依据为第四轮 `gctl model-run` 同输入 52 页三方实测（37 公开页 + 15 R3 反例，120s、关兜底）：`gpt-6-luna` 仅 32/52 成功（20/37 公开页输出截断失败、$0.0172 含放弃估算），`deepseek-flash` 52/52 成功但原始误判 7 处（$0.0115），`gpt-6.2-sol` 52/52 成功且原始渠道错绑 0、原始非现任仅 1 处（$0.0419）；按质量优先选定 `gpt-6.2-sol` 首选 + `deepseek-flash` 备用。 | 经 `gctl model-run` 隔离容器按最终配置（开跨通道兜底、90s/120s）实测同输入 52 页 + 1 社媒探针：实际作答模型 `gpt-6.2-sol` 52/52（备用触发 0 次、无效输出 0、超时 0），现任找回 26/26（`P19` 与 `P22` 均找回）、E/ET 参照邮箱 17/17、R3 15/15（TYPO3/Joomla 2/2、公司零 PII）、邮箱/电话/WhatsApp/LinkedIn/职能箱错绑 0→0、非现任误判 1（P34）→0，全 52 页中位 24.51s / P90 69.51s / 最长 80.45s（公开 37 页中位 34.46s），总实账 $0.0339（放弃 $0），社媒探针通过（`gpt-6.2-sol` 8.49s，`channels[]` 命中）；另经 `gctl model-run` 走完整 `DecisionMakerProvider.findDecisionMakers` 实测 4 页真实公司（`industrialforniture.it`）：4/4 页全部抽完（并发峰值 4、`gpt-6.2-sol` 4/4、单页累计 89.96s 并行压缩至 70.46s 总耗时、150s 时钟未超时、$0.0028）。离线审查 15+14 反例、三套原有回归、vCard 与并行超时回归、B2-1 47 家离线回放（17/17 邮箱、11/17 选页回退）、3MB 单页（2.47s）及一次性隔离 PostgreSQL 16（345 份迁移 + 强制 RLS + `app_user`）五项真库验证全部通过；`check-model-task-registry.mjs` 与 `gctl check` 通过。回退可撤销本 PR 提交或通过 `MODEL_DECISION_MAKERS_MODEL` 覆盖。 |
| 写信前门槛与预览放宽（L-E1 D/O 组） | `market.candidates.generate` 由 `prompt-v1` 升至 `prompt-v2`（新增 `PREVIEW_NOTE` 供无落库预览）；`icp.design` 由 `prompt-v2` 升至 `prompt-v3`（0 条已批事实时允许带待审标注生成 `HYPOTHESIS` 预览，并排除未审上传文档事实、记录 `preview_claim_ids`）；`discovery.query_plan` 由 `prompt-v3` 升至 `prompt-v4`（允许对未激活 ICP 生成 `[hypothesis_preview]` `DRAFT` 预览计划）；`outreach.first_contact_draft` 由 `prompt-v1` 升至 `prompt-v2`（新增单条无落库预览、所用事实更新后允许重拟，以及译文缺失时经 `outreachTranslationRetryPrompt` + `OUTREACH_TRANSLATION_RETRY_SCHEMA` 最多重译一次，仍失败保留正文待审）。正式激活、确认计划、执行寻源与正式采纳生成门禁保持不变。 | 沿用现有默认模型、路由、时限与推理档位 | 一次性隔离 PG16 全链路验证（含 RLS 与反例）+ 生产路由真实网关验证全部 5 次调用通过（`market.candidates.generate` 走 `gpt-6.2-sol` 74.0s、`icp.design` 走 `gpt-6.2-sol` 45.7s、`discovery.query_plan` 走 `gpt-6.2-sol` 26.1s、`outreach.first_contact_draft` 走 `claude-sonnet-5-5` 7.6s、E-186 经 `OutreachDraftService.retryTranslationOnce` 走 `claude-sonnet-5-5` 3.1s）+ `check-model-task-registry.mjs` 通过。回退可撤销本 PR 提交。 |
| 标准码应空拦截与跨通道备用升级（B1-15） | `taxonomy.normalize` 由 `prompt-v4` 升至 `prompt-v5`，同步 4 条调用明细与模板哈希；持久投影由 `taxonomy-code/v1` 升至 `taxonomy-code/v2`（保留 `["taxonomy-code/v2","taxonomy-code/v1"]` 历史兼容，`taxonomy.refine_naics` 沿用 `taxonomy-code/v1`）。输出改为五字段（`basis`、`official_code`、`match_type`、`decision`、`code`），显式区分 `match` 与 `no_applicable_code`；候选表改为按码排序的逐行前缀展示，FDA 仅展示官方英文名与 21 CFR 法规号（去掉会与 CT 混淆的 `IZF` 中文释义）；CPV 规则按 (EC) 213/2008 写明 42514000（气体过滤）与 42912000/42913000/42931000（429 分支）及 50/45 大类分界（FDA 规则对应当前 RA 候选码，词表扩充时须同步复核）；后处理（`resolveVerifiedTaxonomyCode`）确定性拦截显式拒答、FDA 非精确匹配、国家 ISO 3166-1/2 不一致、无真实前缀祖先的挂靠及模型自选码与自报官方码矛盾（一律失败留空，绝不替模型换码）。 | 首选维持 `gpt-6.2-sol`（`primaryAttemptTimeoutMs=60s`，`timeoutMs=120s`，5 美分上限，不设推理档）；允许跨通道且开启兜底时，`taxonomy.normalize` 的 `gpt-6.2-sol` 备用由 `deepseek-flash` 切换为经同口径比对的 `gemini-3.8-flash`（Google 跨通道，Chat Completions，并发实测 368 次中位 4.2s、P95 27.5s、P99 83s、最大 106s，120s 时限覆盖全部实测尾延迟）。同步按 314 条 `global-new-api` 实账校准 `model-token-cost.ts` 中 `gemini-3.8-flash` 单价（$0.3646/$1.8231/M，原价低估约 11 倍）。其余任务与覆盖优先级不变。 | 已见 200 题 + 合成 80 题（含 54 道应空题）同生产词表快照真实网关回放（生产语义，属样本内结论，正式结论以独立留出集复测为准）：主用 `gpt-6.2-sol` 可答正确 111/112（99.1%）→109/112（97.3%，各路 >=93.3%）、语义错选 1→2（1.8%）、应空误选 5/154→0/154（FDA 仅专科 0/14）、挂错码合计 6→2、无效码 0，单次实账约翻倍（211 次 $0.0519→$0.1006）；升级备用 `gemini-3.8-flash` 应空误选 0/154（FDA 仅专科 0/14）、可答 111/112（99.1%，各路 >=97.1%）、语义错选 0.0%、无效码 0；CPV 纠偏后两模型重跑 71 题 CPV 零回退且审查 5 道题外 CPV 探针 10/10 全过；经真实 `RouterModelGateway` 实测 429 兜底结算误差 <=0.1%、62s 慢备用成功、60s 主用超时切换备用。回退可撤销本提交，或仅通过 `MODEL_TAXONOMY_NORMALIZE_MODEL` 覆盖首选。 |
| 知识检索原问核对 | `retrieval.answerability` 从 prompt-v1 升至 prompt-v2，保留每块匹配的型号及复合问题的补充证据。卖家资料和公司池显式问题分开登记。核对窗口为请求条数的三倍，最少 20 条、最多 50 条，核对后再截断。正文共 24,000 字符，每条至多 4,000 字符。普通 ICP 不调用。 | 默认 `gpt-6.2-sol`，任务级覆盖优先于 `MODEL_RETRIEVAL_MODEL`。每次检索独立 runId，模型时限 18 秒，512 输出 token，3 美分上限，不缓存，不使用工具，不跨通道兜底。 | 真实网关同题对照，另测同一空间连续 1,100 次检索。无证据返回空列表。模型故障时人工资料检索返回标有 `answerabilityVerified: false` 的合格原文。向量不可用时卖家返回 503。公司池问答遇到两类故障均返回空列表并标记降级。回退时一并撤销检索接入和模型登记。 |
| 回信意图分类 | `engage.reply_classify` 由 `prompt-v1` 经开发版 `prompt-v2` 升至 `prompt-v3`，仅要求删除资料交人工判断，同信明确退订优先，区分采购请求、商业拒绝和转介，区分机器投诉、投递报告和普通休假回复。仍为登记任务，不驱动 SaaS 发信。 | 沿用原主备、时限和档位 | 同一批开发回信按七枚举回放。回退同时恢复原提示、版本、登记与摘要。 |
| 卖家官网两段式建档编排与路由（B1-7 PR-E2） | `company_understanding.extract_claims` / `extract_profile` / `extract_offerings` 提示词内容未改，沿用 `prompt-v3`；主注册项与调用明细 id=1–3 如实保留开关默认关闭时的单段路由（跟随 `MODEL_ACQUISITION_MODEL`，18s 首尝试），另行登记开关开启后的 5 条调用明细：首屏快抽 id=49–50（`route: "stage-fast"`）与后台深度及首屏简介 id=51–53（`route: "stage-deep"`）。工作流在最新分支末尾挂补丁 `understanding-two-stage-sol-v1`，开关 `UNDERSTANDING_TWO_STAGE_ENABLED` 在活动内读取并记入历史，代码默认关闭。注：B1-7S 已删去同页事实归一化与相似度匹配模块（`website-claim-matching.ts`），终稿仅做原文一致匹配并保留 `rivalClaims` 冲突检测，提示词与路由不变。 | 开关关闭（默认）：沿用原单段路由（`MODEL_ACQUISITION_MODEL`，线上为 `gpt-6-luna`）及原 18s 首尝试与 luna 预判跳过（含直跳 flash 分支显式保留 18s 首尝试）。开启两段式后：改用独立常量 `WEBSITE_UNDERSTANDING_MODEL`（默认 `gpt-6.2-sol`，可由 `MODEL_WEBSITE_UNDERSTANDING_MODEL` 覆盖，开兜底时备 `claude-sonnet-5-5`）与 `WEBSITE_UNDERSTANDING_FAST_MODEL`（默认 `deepseek-flash`，可由 `MODEL_WEBSITE_UNDERSTANDING_FAST_MODEL` 覆盖），不受 `MODEL_ACQUISITION_MODEL` 影响；首屏简介走 `gpt-6.2-sol`（20s/35s），首屏产品与事实走 `deepseek-flash`（22s/44s），后台深度单槽批处理（站内并发 4、每 10s 心跳、185s 软截止停止派新页、205s 硬返回已完成页、活动上限 220s/240s、工作流总限 240s）三任务全走 `gpt-6.2-sol`（facts/offerings 125s/180s，profile 30s/120s），且仅重试深度路径（`stage='deep'`）受开关控制并有 60s 装载总预算（总计 <=480s < 540s 看门狗）。 | 已见 12 家（60 页）B1-1 `deepseek_flash` 首屏 + `gpt_6_2_sol` 终稿全流程真库回放（含库内终态产品召回评分）、题包外 23 条反例 0/23 误并、真实超时路径记 `failed` 且可重试、开关关闭态官网回放与 main 一致、全代 Temporal 历史确定性重放、一次性 PG16 真库验证及 `check-model-task-registry.mjs` 全部通过。回退只需置 `UNDERSTANDING_TWO_STAGE_ENABLED=off`（或保持默认关闭），等待在途后台任务排空即可。 |
| 卖家画册单次结构化识图与网页 PDF（B1-12） | `seller_document.analyze` 由 `prompt-v2` 升至 `prompt-v4`。卖家 PDF 改为每页一次识图直接输出 6 类结构化 JSON（文档信息、产品表、公司事实、找买家线索、质量标记、页主题与无文字层页 <=300 字检索摘要），不再逐页转写 Markdown 或再调文字模型；强制保留文档原文语言（英文册不翻译中文属性值），严禁补加原表未印单位；单页超 30 行标准件料号表按系列汇总生成待审，精确料号继续由 `pdftotext` 分块入检索；有文字层的页按行对齐到真实 `pdftotext -layout` 原文（型号、数值、单位与非数值词全部须落到真实行并经 `isClaimGroundedInQuote` 复核，引文直接指向真实原文行，未命中一律降为 `vision_ocr`「识图」待审且置信度上限 0.75，移除接地失败拼接陈述兜底）；同系列不同子型号按区分列拆开合并键，仅同一具体型号数值不一致时标 `[冲突待核]`；「该页需人工抽检」仅记为文档级状态（`parsedMeta` 与 `failedPages`），不建待审事实且下游排除；已就绪 PDF 重新解析按 `(pageImageSha256, promptVersion)` 复用逐页结果（页面未变零重复付费）、整体替换检索分块（含旧 Docling 分块）并拒绝在途并发重试；仅拒收需要打开密码的 PDF，放行权限加密 PDF。Office 及纯文本文件沿用原 `deepseek-flash` 文本分析。 | 默认主选 `gpt-6.2-sol`，自动备用 `gemini-3.8-flash`（可通过 `SELLER_DOCUMENTS_VISION_MODEL` / `SELLER_DOCUMENTS_VISION_FALLBACK_MODEL` / `SELLER_DOCUMENTS_VISION_CONCURRENCY` 覆盖）。渲染并发 3、识图默认并发 8；PDF 普通页 75s、超密页（>=6000 字符）90s，Office 60s；429 立即切备用并冷却 10s；主模型超时或备用返回非 JSON 时将页面图像与对应文字层切上下两半（10% 重叠）各调一次再合并，只重试一次，仍失败仅在文档级 `failedPages` / `parsedMeta` 标「该页需人工抽检」并保留文字层入检索；补齐错误分支 token 用量回执。 | 审查反例（行互换、虚构型号、编造单位、无数字虚构属性与 `manual_spot_check`）全部拦截或降级；经 `gctl model-run` 隔离容器按线上路由重跑全部 8 份样本（含 2 份权限加密与 126 页 `d11`，验证 `d11` 中文属性值清零、报告每份「已核对/识图」比例与 100 项抽查及 d11/Danfoss 抽核）、Temporal 9/9 重放、一次性 PG16+RLS 真库验证（含已就绪重解析缓存零重费、旧 Docling 分块整体替换与在途并发拒绝）及 `check-model-task-registry.mjs` 全部通过。回退可撤销本 PR 提交（未停用 `global-docling`，且保留 Office 文本分析路径）。 |
| 网页证据块短型号行保留台账同步（#1429） | `company_understanding.extract_claims` / `extract_profile` / `extract_offerings` 由 `prompt-v2` 升为 `prompt-v3`；`discovery.classify_trade_role` 由 `prompt-v4` 升为 `prompt-v5`；`discovery.quick_judge` 由 `prompt-v2` 升为 `prompt-v3`；`discovery.qualify_fit` 由 `prompt-v3` 升为 `prompt-v4`，同步 12 条调用明细与模板哈希。起因是 #1429 修改了 `apps/api/src/adapters/page-evidence-blocks.ts`（在产品页保留短于 8 字符的字母数字型号编码与短型号标题），触发依赖该文件的 6 个任务指纹变化。系统/用户提示词正文未改；当前生产 `global-api` 未设置 `EVIDENCE_BLOCKS_VERSION`（证据块 v1 默认关闭），这 6 个任务运行时不调用 `extractPageEvidenceBlocks`，实际发送的提示词不变，且 `getTask` 会将这 6 个任务的 `promptVersion` 统一回落到 `prompt-v1`，24 小时结果缓存（`llm_extraction_cache`）键不变、不会引发缓存失效。仅在开启 `EVIDENCE_BLOCKS_VERSION=1`（或建档命令锁定 `websiteEvidenceVersion=1`）时才会走新版证据块并按新 `promptVersion` 切换 24 小时缓存键（旧版缓存自然跳过不再复用，到期清理）。 | 默认模型、路由和推理档位均不变 | 运行 `check-model-task-registry.mjs`（对照 `origin/main` 与 `b49fa63a1`）、API 编译与改动文件 ESLint 均通过。回退可撤销本提交（若连同恢复短型号行逻辑，需同步回退 #1429 对 `page-evidence-blocks.ts` 的改动）。 |
| 结构化任务跨通道兜底 | 市场候选、画像、资格判断、查询计划与 Campaign 计划沿用原提示版本。 | 开启兜底时，gpt-6.2-sol 的通用备用仅保留 claude-sonnet-5-5。联网搜索沿用原链，视觉及任务特例不变。 | 模拟主模型 429，真实网关回放合成资格与画像各 3 条，Schema 通过从 0/6 到 6/6。Fable 5.2 的 Chat 请求被拒，Messages 试跑有超时。回退可撤销本提交。 |
| 标准码首选模型 | taxonomy.normalize 沿用 prompt-v4，首选 gpt-6.2-sol。任务级覆盖优先使用 MODEL_ACQUISITION_TASK_MODELS，其次为 MODEL_TAXONOMY_NORMALIZE_MODEL。 | 允许跨通道且开启兜底时，该任务的 gpt-6.2-sol 只使用 deepseek-flash 备用，优先于按模型设置的通用列表。原生发现操作作用域和平台出网围栏沿用现有限制。 | 固定生产词表回放中，可答正确从 65/83 提升到 82/83，应空误选均为 5/103。回退可将本任务首选覆盖为 deepseek-flash 或撤销本次合并。 |
| 标准码层级选择 | taxonomy.normalize 更新为 prompt-v4。优先匹配准确细类，缺少细类时选最近且语义适用的祖先，排除兄弟类和同专科的其他器械。 | 保留现有模型和路由 | 已见样本的生产语义回放中，186 道可比较题救回 7 道、改坏 4 道。应空误选从 6 道降至 5 道，语义错选从 13 道增至 14 道。另 14 道仅有 FDA 专科父码，单列核对。回退可撤销对应合并提交。 |
| 标准码完整候选行 | taxonomy.normalize 更新为 prompt-v3。用有限行数的完整码表构建输入和输出枚举。FDA 计划同时记录产品精修选择和专科宽网回退。 | 沿用已有模型和路由 | 同一生产词表快照回放，比较候选覆盖、请求长度、费用和产品留空。回退可撤销对应合并提交。 |
| 官网登记冲突回调（#1413） | `discovery.classify_trade_role` 登记为 `prompt-v4`。画像方法在返回空结果前通知调用方登记号冲突，方法指纹随之改变。模型请求和提示文本未改。 | 默认路由和档位不变 | 复验混合登记号与跨域画像，冲突时不送入精判。回退时同步恢复画像方法、任务版本和台账。 |
| 既有登记校准（#1345、#1356） | `discovery.classify_trade_role` 和 `discovery.qualify_fit` 的证据块路径登记为 `prompt-v3`，同步 7 个调用条目。默认关闭证据块时继续用 `prompt-v1`。 | 采用已有提示、模型和路由 | 用固定 Git 对象重算两个符号的哈希，并复查旧版与候选的登记检查结果。证据块路径的缓存按新版本区分。 |
| M1 建账（PR #1299） | 18 个注册任务建立 `prompt-v1` 基线 | 沿用源码默认路由，当前任务仍省略推理档位 | 隔离模拟网关比对请求与结算记录。回退可撤销该 PR 的合并提交。 |
| S2-① 搜索市场与判站摘要（PR #1298） | `discovery.web_search_candidates` 探索轮带市场时用 `prompt-v2`，`discovery.extract_company` 真实首个请求带临时摘要时用 `prompt-v2`。默认仍用 `prompt-v1`。 | 沿用主线模型、档位及路由 | 固定 60 题的隔离回放比较请求。关闭相应开关恢复默认版本。 |
| S2-④ 网页证据块和建档首稿 | 企业事实提取、快判、深判及建档三项任务登记为 `prompt-v2`。关闭时新命令使用原提示词内容、版本和模型结果缓存键，已开始的建档沿用命令选定的版本。 | 沿用主线模型、档位及路由 | 使用冻结网页离线回放，生产启用依据四类证据与完整模型输入验收。清除 `EVIDENCE_BLOCKS_VERSION` 回退。 |
| S6-B2 名录卡片 | 启用 `DIRECTORY_CARD_EVIDENCE_ENABLED=1` 时，先只读 DOM 判定整条查询：每页名录正文的外站域名至少 90% 落在识别出的卡里、且有卡绑定官网，才按段提交成员文本及经检查的同卡官网链接，结构完整的段不调模型；任一页不满足时，整条查询沿用关闭开关时的整页输入。 | 使用现有 `prompt-v1` 模板与路由 | 固定名录页离线回放。关闭开关恢复整页输入。 |
| S6-⑧ 方案 B 基础件（PR-B1） | 新登记 `discovery.extract_directory_members`（`prompt-v1`，投影 `discovery-extract-directory-members/v1`，`PERSONAL_DATA`，`cacheable: false`），投影仅接收逐字校验通过的成员结果与无明文丢弃摘要（对未校验原始输出 fail-closed）；当前仅登记，未接入 `directory.provider.ts`，多分块投影的 DSR 擦除与主体绑定强制检查列为 PR-B3 接线前置条件。 | 推理档可配置路由（候选 `gpt-6.2-sol` / `claude-sonnet-5-5`，PR-B3 录制对比后显式定型主选模型，不依赖默认 `deepseek-flash`），显式 `reasoningEffort: 'low'` | 离线对抗验证（含审查回归与 ReDoS）及 `devset-v5` 62 页真值模拟校验，未发起真实模型调用。未接线状态下回退只需撤销本 PR。 |
| S6-⑧ 方案 B 接线（PR-B3） | 在 `directory.provider.ts` 接入 `discovery.extract_directory_members`（由默认关闭开关 `DIRECTORY_MEMBER_MODEL_FALLBACK_ENABLED` 控制），经 `transformOutput` 在持久投影前强制执行 `buildVerifiedDirectoryMembersModelResult` 逐字校验（首轮 schema 失败仅留内存修复、持久层只写 SHA-256 与长度摘要，禁止原文明文落库），支持按页混合判定、同名严格去重与可靠卡片规则优先合并、多页名录翻页与探测异常回退、传真图标与上下文校验，以及全块失败单页降级回旧路径（部分块失败保留成功块并标记 `truncated`）；单分块收紧至 `<=10,000` 字符与 `<=25` 成员，单页硬上限 8 分块（并发 2）、单查询硬上限 16 分块（并发 4），按 token 用量与单价累计触达单页 200¢ / 单查询 400¢ 时停发后续波次，开开关时查询时间窗 600s（4 波次 × P95 136.2s + 抓取/探测余量，位于 Temporal 15m `startToCloseTimeout` 与 30s 活动心跳内；关开关维持 45s 不变），不改全局 `MODEL_GATEWAY_STREAM_CHAT_COMPLETIONS`。 | 沿用 `prompt-v1`，默认主模型定型为 `gpt-6.2-sol`（`reasoningEffort: 'low'`，专属超时 `primaryAttemptTimeoutMs=260s` / `timeoutMs=290s`，覆盖实测最长 224.5s 且 `<=300s`），本 PR 禁用跨通道自动回退到 Claude（Anthropic `output_config.format` 迁移单列后续 PR）。 | 62 页 devset-v5 同代码版本 v1/v2 离线回放对照、116 页关闭态逐字节一致、多页翻页/探测异常/费用波次熔断/对抗合成用例及一次性 PG16 端到端物化与修复无明文落库验证。关闭环境变量开关即可一键回退。 |
| N2M 官网人员联系方式模型识别 | 新登记并接入 `discovery.extract_page_person_contacts`（`prompt-v1`，投影 `discovery-extract-page-person-contacts/v1`，`PERSONAL_DATA`，`cacheable: false`），由默认关闭开关 `PERSON_CONTACT_MODEL_EXTRACT_ENABLED` 控制，接入官网 `public-web` 与 `decision-maker`（名录路径保持现状留作后续）。提示词与输出结构按 2026-12-10 口径编写（单人归属+`also_company_hotline` 标记、6 类派生 IM 一致性、多人页面按行/列/卡严格隔离、员工直线归属、个体户/法定代表人与作者简介个人社媒）；采用规则 DOM 切块（`<=3,600` 字符 / `<=16` 原子块，支持两列竖排 KV 表格按人拆分与 CSS 传真标记）、模型识别、只否决不升级的确定性核对（R0 同原子块共现 + 跨他人信息块否决 + 跨切块同号主归属与 6 类派生 IM 跟随合并 + 公司渠道规范键全量扣减）与方式 A 组装；关闭、未触发或网关失败时退回 5 类白名单安全态（人级电话与 IM 为 0）；同步收紧 L1 流式白名单并补强 `#1350` 同名防误并。 | 默认主模型 `gpt-6.2-sol`（`reasoningEffort: 'low'`，专属超时 `primaryAttemptTimeoutMs=120s` / `timeoutMs=150s`，单块 `maxCostCents=15`），禁用跨通道自动切 Claude，支持 `MODEL_PERSON_CONTACTS_EXTRACT_MODEL` / `MODEL_ACQUISITION_TASK_MODELS` 覆盖；单页 `6` 块（并发 `2`）/`90¢`、单公司 `10` 块/`4` 页/`150¢`、单运行 `120` 块/`1,500¢`；开开关时官网单源时钟放宽至 `150s`/`210s`（关闭维持 `90s`/`180s`）。 | 旧缓存离线复测（`dev/dev2/dev3` 180 页 + `dev5` 60 页）、对抗用例、开关关闭与网关失败回退验证及一次性 PG16 端到端加密落库/零缓存/同名不误并验证；新提示词需经全部 5 个开发集（300 页）真实调用评测与主控终验后开开关。将 `PERSON_CONTACT_MODEL_EXTRACT_ENABLED` 置回 `false` 重启 Worker 即可秒级回退。 |
| NAICS 官方原始码精修 | 新登记 `taxonomy.refine_naics`（`prompt-v1`，投影沿用 `taxonomy-code/v1`，`cacheable: false`），唯一调用方是查询计划生成后的附注（[naics-plan-refinement.ts](../../apps/api/src/discovery/naics-plan-refinement.ts)），只写本空间这份 DRAFT 计划。工作空间白名单 `TAXONOMY_NAICS_PLAN_REFINE_WORKSPACES` 默认为空，即关闭。调用前提：白名单内、美国市场、SAM.gov 已启用、产品取服务端冻结的单一确认产品（多产品拒绝，不拼接数组）、行业能确定性落到 NAICS 子树、平台别名未命中。行业与别名只走确定性路径，不触发其他任务的模型调用。模型从 [NAICS 2022 制造业对照投影](../../apps/api/src/discovery/naics-2022-reference.ts)（63 个四位行业组加 332/333/334/3391 下 99 个六位细类，来源为美国人口普查局 2022 NAICS Structure）选原始码，取其在子树内的最长现存平台祖先，子树外或无法核实为空。结果只记在计划上（`naics_refinement`），不写平台别名。当前租户通路无持久回执和 Domain ACK，去重靠本空间 `execution_operation`：成功复用，在途不重发，最多 3 次。外部意图定时任务仍固定 `allowLlm=false`，SAM.gov 开启时才核对最新已确认计划；核对项为冻结产品别名、ICP 与版本、产品摘要、方法版本、来源、行业子树与最长现存祖先。`taxonomy.normalize` 的 NAICS 路由与别名、行业、CPV、FDA 路由不变。 | 源码默认 `claude-opus-5-5`（Anthropic Messages），不设推理档，`maxOutputTokens` 8192 与比对时一致。可用 `MODEL_TAXONOMY_NAICS_REFINE_MODEL` 或 `MODEL_ACQUISITION_TASK_MODELS` 单独覆盖本任务，换模型须先重新比对。不接受替身模型，跨通道兜底对本任务硬关闭。内置计费表没有该模型，未配 `MODEL_TOKEN_COST_OVERRIDES_JSON` 时 ai_trace 按 $1/M 兜底价记录，低于实际费用。 | 2026-12-13 同版本请求经真实网关比对：开发 50 题全部正确（5 题由别名直接命中）；独立新 65 题中，45 题可选全部选对，20 题应空全部为空。接线后请求与比对存档逐字节一致。用真实代码离线核对计划到后台全链路、多租户隔离与独立审查反例，并在一次性 PostgreSQL 上跑通真库链路，未发起模型调用。清空白名单并重建 API 与 Worker 即回退。 |

决策人任务停用明文结果缓存，联系人投影的租户加密、重放与存量回填见 [V3 联系人结果](operation-result-pii.md)。

### 本机 Harrier 向量模型

`EMBEDDINGS_BACKEND=local` 时可通过本机 New API 与专用令牌使用 `EMBEDDINGS_MODEL=microsoft/harrier-oss-v1-0.6b`。配置须提供对应模型制品的 `EMBEDDINGS_VERSION`，输出维度为 1024。[向量客户端](../../apps/api/src/infra-clients/embeddings.client.ts) 在找买家和查画册时使用各自的 Harrier 查询指令，入库原文直接编码。共享公司库和卖方资料库按 `embed_model` 与 `embed_version` 匹配向量。

Harrier 在共享库对满足既有产品条件的候选排序。产品仅有上位品类信号，或缓存记录与官网经营地信号冲突时，候选排在证据充分的公司之后，并在 L1 重新读取官网。校准集没有支持向量独立放宽产品条件的额外正例。

先恢复卖方资料时，可设 `SHARED_POOL_EMBEDDINGS_ENABLED=false`，让共享公司库中的关键词及结构化召回继续工作。这个开关控制共享公司向量查询和异步写入，卖方资料的向量化仍按本机 Harrier 配置运行。

切换前保留已有向量和版本标签。共享公司库用[现有回填工具](../../scripts/embed-platform-entity-graph.mts)按当前行数重算，卖方资料用[分块重嵌工具](../../apps/api/scripts/reembed-seller-document-chunks.mts)逐工作空间更新。启用前核对实际路由、候选和可检索资料的待更新数。启用后回退需一起恢复网关配置、运行时模型配置和旧向量。

## 数据去向索引

表中号码对应台账 `calls[].id`。模型调用统一经 New API 网关，实际出口由配置决定。

| 数据类别 | 对应明细 | 执行去向 |
| --- | --- | --- |
| 卖方公司资料与业务策略 | 1–4、6–13、29、31、48–53 | 模型网关。结构化修复沿用父任务路由。 |
| 卖方私有文件与整页图片 | 5 | 图像分析经模型网关。Poppler 本地读取文字层并渲染 JPEG，卖家 PDF 每页识图，Office 直接读取结构并转写内嵌图片。 |
| 买方公司资料与公开整页 | 14–26、31、42–44 | 文本任务经模型网关，探索轮的搜索工具由 ToolBroker 调用，公开 PDF 只读前 15 页，文字稀疏时允许同一工作空间与运行在 Redis 中共享最多 3 次识图尝试，7 天无活动后失效，每次预留 2 美分。 |
| 具名联系人与个人数据 | 27、28、31、45、46 | 公司网站、公开社媒与名录公开页取证经模型网关。27、28 按任务策略使用租户缓存；45、46 固定关闭结果缓存（`cacheable=false`），分别由默认关闭开关 `DIRECTORY_MEMBER_MODEL_FALLBACK_ENABLED` 与 `PERSON_CONTACT_MODEL_EXTRACT_ENABLED` 控制。 |
| 买方回信原文 | 30 | 当前仅登记，启用时须重新核对输入和出口。 |
| 向量化文本分块与检索词 | 32–38、47 | 源码默认经本机模型网关请求本地嵌入模型。第 38 项传固定探活文本。第 47 项按工作空间更新可检索的画册分块。 |

## 不该用模型的六条规矩

1. **确定性计算、清洗与校验用代码。** 域名规范化与去重、单位和规格区间换算、标准码查表、邮箱核验、邮件头和明确退订识别、发信时区和频控，用规则表、约束或算术。模型可提取带原文依据的字段。
2. **合规放行用正式规则。** 制裁和出口管制、各地触达限制、强制准入认证、退订压制和数据权利处理，用已核对的名单、法务规则和确定性门禁。模型可以协助整理材料，放行由授权规则和人员决定。
3. **外部动作和永久状态要有确认。** 发信、回复、承诺价格或交期、解除禁联、永久拉黑、写学习记忆或提交外部表单，须有确定性门禁或人工确认。学习材料以核实的回执或明确的人审结论为准。
4. **保留最终人工审批。** 卖家事实和档案修改、初始 ICP 生效、营销计划执行、线索交付及低置信回信，继续走现有人工审批或复核队列。
5. **粗筛只负责分流。** 对证据不足、冲突或边界样本输出 `UNKNOWN` 或 `weak`，交给强判或人工复核。将满足、未知和冲突分别处理。
6. **先修取证和产品规则。** 缺产品页、名录丢官网、画像遗漏买家角色、租户上下文绑定有误时，先修数据来源、规则或绑定，再用固定样本评估模型替换。外部网页、PDF 和来信须隔离为不可信输入，并核验原文证据。
