# 官网证据块与建档首稿

在引擎进程设置 `EVIDENCE_BLOCKS_VERSION=1`，流式寻源的企业事实提取、快判和强判采用带出处的网页证据，建档将首页可复核的引文先写入草稿。变量缺省时继续使用现行网页抓取、提示词正文和缓存键。建档活动会把版本选择记入工作流历史，后续活动按当前命令选定的版本运行。`s2-home-checkpoint-v1` 保留旧历史的执行顺序。

## S6 服务端接口

`readAdmittedPage(url, admit, { evidenceBlocks: true, inspectDocument })` 返回卡③的判别联合类型。调用方的 `admit` 负责当前工作空间、来源用途和 robots 审核，跳转和会员外链照各自的 URL 重新准入。目录可在同步回调里捕获卡片及会员导航，再在返回为 `page` 时消费同一次响应的块。

```ts
const hints: { sourceUrl: string; targetUrl: string }[] = [];
const result = await readAdmittedPage(url, admit, {
  evidenceBlocks: true,
  inspectDocument(document, canonicalUrl, hintFor) {
    for (const anchor of selectDirectoryMemberAnchors(document, canonicalUrl)) {
      const hint = hintFor(anchor);
      if (hint && hints.length < 100) hints.push(hint);
    }
  },
});
if (result.kind === 'page') {
  consume(result.canonicalUrl, result.page.evidence, hints);
}
```

`selectDirectoryMemberAnchors` 和 `consume` 由名录实现方提供。回调只在已准入响应的 DOM 生命周期内读取节点。会员外链作为独立的导航线索传递，外链跟随后仍需准入。HTML `page` 的 `parserVersion` 为 `http-first/6`，`page.evidence` 含 `blocks`、四类超额条数 `omitted` 和有界正文 `body`。页面无匹配时该类没有块。证据块面向单主体页面，采用全页同句去重和分类上限。名录列表页的会员标题、链接和卡内短证据在 `inspectDocument` 中按卡片容器读取。单会员页和官网页可以直接消费 `page.evidence.blocks`。

| 字段 | 含义 |
| --- | --- |
| `kind` | `product` 产品品类或型号、`distribution` 分销/经营角色、`legal` 法人名或登记线索、`contact` 同站职能邮箱或询盘表单线索 |
| `text` | 清理空白后的原句，或经现有角色邮箱校验后生成的公司联系说明 |
| `sourceUrl` | 该响应的引用 URL，移除查询串和片段，校验编码路径。准入与导航使用取页合同的实际 URL |
| `locator` | 原始 DOM 的 CSS 位置。结构化字段用 `选择器#JSON Pointer` |
| `sourceHash` | 块文字的 SHA-256 |
| `id` | SHA-256，输入为 JSON 数组 `[kind, sourceUrl, locator, sourceHash]` |
| `language`、`capturedAt` | 页面声明的语言或 `null`，以及解析时的 UTC ISO 时间 |

取页结果示例。

| `kind` | 示例 |
| --- | --- |
| `page` | `{kind: 'page', canonicalUrl: 'https://directory.example/members', page: {parserVersion: 'http-first/6', …}}` |
| `empty` | `{kind: 'empty', canonicalUrl: 'https://directory.example/members', reason: 'not_found', status: 404}` |
| `denied` | `{kind: 'denied', canonicalUrl: 'https://directory.example/members', reason: 'robots'}` |
| `cancelled` | `{kind: 'cancelled', canonicalUrl: 'https://directory.example/members'}` |
| `error` | `{kind: 'error', canonicalUrl: 'https://directory.example/members', reason: 'timeout'}` |

优先处理完整的 DOM 短句和非 Person 的本地 JSON-LD，压缩时每类独立留额。联系块只输出企业渠道类型及位置。卖家抓取工件的组织渠道段独立保留经校验的职能邮箱、总机和企业主页，供确定性持久化；模型只接收证据正文。姓名可能与法定代表人或董事头衔同句，整句从证据块中剔除。网站证据是页面自述，经营主体、登记状态和客户资质继续使用各自的核验规则。

DOM 回调读取绕开纯文本缓存。通用证据和卖家建档在工作空间内使用不同的[缓存版本](../../apps/api/src/adapters/company-navigation.ts)，当前分别为 `page-evidence/v6` 和 `seller-website-evidence/v7`。缓存键保留请求参数的哈希以区分分页，持久 URL 则剔除查询串；建档使用版本化工具幂等键。独立抓取器用 `http-first/6` 作为新判定指纹的一部分。建档复用已绑定卖家 subject 的抓取产物，正文供模型使用，导航供子页选择使用。

## 名录会员官网与页回执

Worker 设置 `DIRECTORY_CARD_EVIDENCE_ENABLED=1` 才启用会员卡和拒收诊断。它同时要求本次名录请求经过逐页回执的来源准入。关闭此变量后，逐页回执仍由 `DIRECTORY_PAGE_RECEIPTS_ENABLED` 独立控制。

名录在同一次已准入响应的 `inspectDocument` 中确定卡片边界，使用 `hintFor(anchor)` 观察卡内明确标注的官网和公司名链接。只保留企业官网 origin 和所见协议。若同卡出现多个候选域，记录歧义并省略官网。列表模型提出的链接须经当前页证据核对。不得把另一家会员的链接用作本家官网。旧 Markdown 缓存不参与这条读取。

结构明确的重复企业卡片由 `directory.parse_cards` 生成 `directory-listing/v1` 页产物，卡内提取名称、显式国家和类别。常规列表模型按唯一名称关联同页卡片。启用逐字核对的[模型回退](../../apps/api/src/discovery/directory-model-fallback.ts)时，还会结合域名或联系方式核对所属卡片。现有 Raw 的域名字段继续交付给公司发现。来源、页和卡摘要随执行回执持久化，V4 查询 ACK 在同一事务核对确定性卡片与新写入 Raw 的绑定。

名录拒收诊断保留实际失败子句、页和可选卡键，以及由当前来源政策识别的可信来源。Raw 最小回执及其哈希沿用原合同。已进入 Raw 的诊断和 Raw 同事务提交，Raw 前的筛除写在页回执。诊断使用原有的租户隔离和到期清理，保留期取来源政策和原诊断窗口的较短值；自 2026-12-07 精简个人级合规起不再执行主体擦除，数据不删，删除请求当成本空间退订处理（PR-B 实现）。回执只保存受控失败码、经净化的来源和企业字段。

目录诊断项有可核对的 Raw ID。重复结果继续绑定原 Raw。卡片筛除、Raw 前整批失败或事务回滚通过页回执查询，这些情况不生成没有 Raw ID 的新诊断项。禁联触发器可清除诊断项的 Raw ID 和企业字段并写入受控标记。数据不按主体擦除，删除请求当成本空间退订处理（PR-B 实现），诊断记录按原诊断保留期到期清理。

同页单卡只消费一次。模型回退也核对同卡的名称与官网，结构化抽取另外核对来源页指纹和解析版本。已准入的确定性列表按查询剩余额度读取卡片并跟随同 origin 的明确下一页，单条记录的业务资格仍由后续证据判断。优先使用显式国家及地址证据。仅标为单国的名录允许按目录补国别。BCAS 允许国际会员，缺证时不能仅凭英国目录填 GB。历史哈希回执通过诊断读取显示为 `legacy_detail_unavailable`，存量没有回填。

## 建档首稿

首页返回可定位的产品、分销或法人引文时，工作流先把 URL 与原句写成 `NEEDS_REVIEW` 事实，再安排模型和子页。首页预留 7 秒写入与调度余量，后续步骤使用同一个命令截止时间。命令校验与写入在租户事务中执行，并锁定公司行核对最新命令。草稿与正式抽取共用事实和原句查重路径。每个命令记录对现有证据的引用，人工拒绝的事实保持拒绝，正式结果可补充尚未审批的草稿。提前写入发生瞬时超时后，当前命令可继续走正式写入。已选产品、人工补录字段及已有行业和简介保留当前值。

`GET /companies/:companyId/understanding-preview` 可返回 `websiteDraft`，回退开关后仍可读运行中或待审档案的已保存首稿。其中 `quotes` 提供引文和来源 URL，`selected`、`fetched`、`withEvidence`、`unfinished` 是当前命令的四项页面计数。首页已保存但补页仍运行时，预览可给出已观察到的首页读数，其余返回 `null`。人工确认仍走原来的 `REVIEW` 审批。

回退时清除 `EVIDENCE_BLOCKS_VERSION`。已开始的新版本建档继续完成当前命令，旧缓存和已写下的引文保留。
