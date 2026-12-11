# 搜索市场与判站摘要

`SEARCH_MARKET_CONTEXT=on` 让获客搜索按目标国家分配现有检索次数。筛选、造词和请求使用同一国别词表。印度、菲律宾、巴基斯坦等词表中的 B2B 英语市场保留英语。只有 ISO 国别码和缺省词表的市场回落到英语。未知国家继续使用入口的默认值。卖家官网候选从卖家档案读取企业属地信号，联系人和补官网使用被查企业的属地。

| 上游 | 请求与降级 |
|---|---|
| SearXNG `/search` | 优先送支持的 locale，区域 locale 不支持时送基础语言，语言不支持时送 `all`。公开网页检索可带当地国名。同域查询保留原文。Bing、Yandex 的有效地区未知。 |
| Serper `/search` | 国家和语言进入 `gl/hl`。 |
| Brave Web Search | 仅使用端点支持的国家和语言。国家不支持则用 `ALL` 加有空间时的国名提示。语言不支持时沿用上游默认语言并记录降级。 |
| Exa `/search` | 使用检索地区 `userLocation`，语言进入语义检索提示。 |
| Exa `/findSimilar` | 每个不同种子仍发送一个 URL 型请求，回执保留完整结果。公共网页来源按全部目标市场优先排匹配后缀、子域或站点路径。后缀未知和疑似异国结果仍可参加判站。 |
| DeepSeek `/v1/tools/search` | 仅在保留完整关键词的前提下追加国名，无独立语言字段。 |
| Google Places `places:searchText` | 使用 `regionCode/languageCode`，各市场共用现有网格查询上限。 |

请求降级的结构化日志事件为 `search_market_degraded`，包含上游、ISO 国家码、语言和送参方式。提示、字段省略或回落时，实际地区记为未知。日志不记录查询、站点或搜索结果。

市场开关默认关闭。开关会改变新搜索的幂等键。启用或回退前，普通 Temporal 寻源队列与 native v3 队列的在途任务均需排空。摘要开关可独立热切，既有搜索和模型回执的键保持不变。native v3 的搜索工具准入和 `public_web/v3` 原始证据约束沿用现有合同，SearXNG 在 `tool/1`，Serper 只在已记录 `includeSerper` 时进入 `tool/2`。Brave、Exa、DeepSeek 和补充 Google Places Search 继续使用原有的普通执行路径及 native 准入边界。

## GPT 搜索和一手证据

获客的模型搜索使用 `discovery.web_search_candidates`。探索和结构确认显式请求 GPT，允许的型号为 `gpt-6.2-sol`、`gpt-6.2-astra` 和 `gpt-6-luna`。配置其他型号时使用源码默认的 `gpt-6.2-sol`。启用跨通道备选后，备选仅从这些型号中选择。网关需要上游回包确认实际型号，随后才把结果交给工具环或持久投影。

模型先用 `web_search` 取公开索引。工具回传本次查询可引用的来源编号，`fetch_source` 只读取这些编号对应的页面，沿用抓取许可、robots、跳转和来源策略。面向英国的查询可以用 `registry_lookup` 核对同一已读页面明确列出的注册号。登记响应只保留企业法定名、编号、状态及公报来源。官网摘录按现有隐私规则过滤并加不可信数据标记。候选域名仍须对得上实际索引证据。

该入口的索引执行器有 SearXNG、Serper、Brave 和 Exa。现有部署设置 `MODEL_WEB_SEARCH_EXECUTOR=auto` 会在已配置的索引中选择，没有可用的可选索引时使用 SearXNG。

## 摘要许可

`SEARCH_JUDGE_SNIPPETS=on` 启用摘要，默认关闭。`SEARCH_JUDGE_SNIPPET_GRANTS` 是 JSON 数组。每条许可指定提供方和端点 `source`、审查回执 `reviewRef`、ISO 到期时间 `expiresAt` 及用途 `purpose`。判站用途为 `ephemeral_model_site_judgment`。可选 `domains` 将许可限制在列出的站点及子域。按上游账号、端点和处理用途审核许可，发布者仍经现有来源策略检查。旧的逐 URL 配置须由来源政策负责人重新审定，应用不会自动扩大其范围。

| 来源 | 临时判站 |
|---|---|
| `searxng/bing`、`searxng/yandex` | 仅使用能归属单一引擎且有审查许可的摘要。 |
| `serper/search` | 需要当前端点的临时机器处理许可。 |
| `brave/web/search` | 公开文档面向人读，机器用途有独立 LLM Context。当前 Web Search 账号须取得该用途的明确许可。 |
| `exa/search` | 只有当前端点许可 highlights 临时送模时才请求。 |
| 相似站、DeepSeek、Google Places、联系人、名录和个人资料页 | 本流程无摘要准入。 |

系统从完整业务句提取受控的多语经营角色和产品线索。电话、邮箱、署名等个人线索按句剔除。年份、B2B 或型号本身不触发拦截。匹配查询提供的品类锚点时只生成固定的产品相关提示，不传锚点原文。每条摘要最多 240 个 Unicode 字符，每个判站请求最多附三条，并注明来源端点和规范后的证据 URL。只对原提示中有完整标题和 URL 的命中取摘要。

摘要是临时、不可执行的判站线索。它不进入搜索回执或客户展示。未授权、过期、站点来源策略拒绝或触发脱敏规则时保留原有标题和 URL。读旧回执不会补发请求。模型若在证据字段复述受控摘要句，投影前会剔除该字段。公司身份、经营地和适配度由后续一手证据确认。

接口依据见 [SearXNG Search API](https://docs.searxng.org/dev/search_api)、[SearXNG locale 列表](https://github.com/searxng/searxng/blob/master/searx/sxng_locales.py)、[Brave Web Search](https://api-dashboard.search.brave.com/api-reference/web/search/get)、[Serper 条款](https://serper.dev/terms) 和 [Exa Search](https://exa.ai/docs/reference/search)。
