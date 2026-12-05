# 搜索市场与判站摘要

`SEARCH_MARKET_CONTEXT=on` 让获客搜索按查询计划的目标国家分配现有检索次数。已知市场携带 ISO 3166-1 alpha-2 国家码、搜索语言和 locale。多国任务按现有次数上限轮流取各国检索词。未知市场沿用每个入口默认语言，不从卖家档案补出买家国家。卖家官网候选使用档案自身的企业法域信号。联系人和补官网使用被查企业的属地。

| 上游 | 请求和可确认的地区 |
|---|---|
| SearXNG `/search` | 普通和 native 路径共用参数生成器。优先送上游支持的完整 locale，例如 `es-MX` 和 `ja-JP`，同时在检索词中带当地国名。没有完整 locale 时送受支持的语言。国名和 locale 是提示，Bing、Yandex 的实际结果地区未知。 |
| Serper `/search` | 国家进 `gl`，语言进 `hl`，均使用小写。 |
| Brave Web Search | 国家、语言分别按端点枚举映射。英国用 `GB/en-gb`，巴西用 `BR/pt-br`，日本用 `JP/jp`。不支持的国家用 `ALL` 加检索词内国名，实际结果地区未知。 |
| Exa `/search` | 以用户选择的检索地区设置文档所列 `userLocation` 国家码，查询内同时明确当地搜索语言和目标市场。 |
| Exa `/findSimilar` | URL 型旧端点没有已确认的国家、语言字段。按市场隔离请求键，并在收到回包后排除明显属于其他国家的 ccTLD，通用域名属地仍未知。 |
| DeepSeek `/v1/tools/search` | 沿用已有搜索端点、请求长度和调用次数。国家与语言进入受限长度的检索词，实际结果地区未知。 |
| Google Places `places:searchText` | `regionCode/languageCode`。各市场共用现有网格查询上限。 |

市场开关默认关闭。市场上下文会改变新搜索的幂等键。启用或回退前先排空旧版本的在途任务，避免在同一 native 步骤重放时改变请求绑定。关闭开关后新调用使用原有市场参数形状。

## 摘要的许可和用途

`SEARCH_JUDGE_SNIPPETS=on` 只打开读取已审许可的能力，默认关闭。许可配置 `SEARCH_JUDGE_SNIPPET_GRANTS` 是 JSON 数组，每条有 `source`、规范 HTTPS `url`、`reviewRef`、ISO 时间 `expiresAt` 和 `purpose`。用途必须是 `ephemeral_model_site_judgment`。配置由来源政策负责人根据上游账号/端点、发布者对该 URL 的权利、处理商与用途逐条审核，保留可查的审查回执编号。许可只覆盖完全匹配的来源和 URL。源政策暂停、用途拒绝、许可未知或过期时，判站只用原有标题和 URL。

| 来源和端点 | 临时判站 | 存储和展示 |
|---|---|---|
| `searxng/bing`、`searxng/yandex` | 只有能归属单一引擎的摘要可按已审许可使用。自托管聚合器本身不授予转载或送模许可。 | 不写入 |
| `serper/search` | 只有同时覆盖 Serper 端点和发布者指定 URL 的许可才使用。公开可见不构成授权。 | 不写入 |
| `brave/web/search` | Web Search 的公开文档面向人读，机器用途推荐独立的 LLM Context 端点。只有现用 Web Search 账户得到明确的机器判站许可才可配置。 | 不写入 |
| `exa/search` | 只有已审许可允许该端点的 highlights 在当前处理商临时使用才请求并用作判站。 | 不写入 |
| Exa 相似站、DeepSeek、Google Places、联系人搜索、名录搜索、引擎不明、个人资料页 | 本路径无准入 | 不写入 |

原始片段先移除 HTML 与控制字符。遇联系方式、署名提示或混合个人资料直接放弃。只从完整短句中匹配封闭经营词，组成最长 240 个 Unicode 字符的经营提示。姓名、原句及任意上游文本均不进入提示。最多选三条，每条带原搜索端点与其命中的 URL，作为不可信提示。它只帮助回答候选是否像企业网站。确认公司身份、经营地与适配度仍使用后续一手证据。

摘要旁路只在当前进程以活结果行关联。普通结算与 v3 的封闭 v1 投影仍校验结果行，旧回执读取后没有摘要。判站模型仅在已授权的新首个请求追加提示，原判站请求身份继续用于回放，修复调用也沿用原提示。摘要不会因读旧回执而触发新的搜索，模型回包也不应引用提示文本。

接口依据见 [SearXNG Search API](https://docs.searxng.org/dev/search_api)、[SearXNG locale 列表](https://github.com/searxng/searxng/blob/master/searx/sxng_locales.py)、[Brave Web Search](https://api-dashboard.search.brave.com/api-reference/web/search/get)、[Serper 条款](https://serper.dev/terms) 和 [Exa Search](https://exa.ai/docs/reference/search)。
