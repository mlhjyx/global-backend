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

`selectDirectoryMemberAnchors` 和 `consume` 由名录实现方提供。回调只在已准入响应的 DOM 生命周期内读取节点。会员外链作为独立的导航线索传递，外链跟随后仍需准入。HTML `page` 的 `parserVersion` 为 `http-first/5`，`page.evidence` 含 `blocks`、四类超额条数 `omitted` 和有界正文 `body`。页面无匹配时该类没有块。目录侧可在自己的明细解析器上记录更细的缺项原因。

| 字段 | 含义 |
| --- | --- |
| `kind` | `product` 产品品类或型号、`distribution` 分销/经营角色、`legal` 法人名或登记线索、`contact` 同站职能邮箱或询盘表单线索 |
| `text` | 清理空白后的原句，或经现有角色邮箱校验后生成的公司联系说明 |
| `sourceUrl` | 该响应的规范 URL，去掉片段。送模表示剔除查询参数 |
| `locator` | 原始 DOM 的 CSS 位置。结构化字段用 `选择器#JSON Pointer` |
| `sourceHash` | 块文字的 SHA-256 |
| `id` | SHA-256，输入为 JSON 数组 `[kind, sourceUrl, locator, sourceHash]` |
| `language`、`capturedAt` | 页面声明的语言或 `null`，以及解析时的 UTC ISO 时间 |

取页结果示例。

| `kind` | 示例 |
| --- | --- |
| `page` | `{kind: 'page', canonicalUrl: 'https://directory.example/members', page: {parserVersion: 'http-first/5', …}}` |
| `empty` | `{kind: 'empty', canonicalUrl: 'https://directory.example/members', reason: 'not_found', status: 404}` |
| `denied` | `{kind: 'denied', canonicalUrl: 'https://directory.example/members', reason: 'robots'}` |
| `cancelled` | `{kind: 'cancelled', canonicalUrl: 'https://directory.example/members'}` |
| `error` | `{kind: 'error', canonicalUrl: 'https://directory.example/members', reason: 'timeout'}` |

优先处理完整的 DOM 短句和非 Person 的本地 JSON-LD，压缩时每类独立留额。联系块只输出企业渠道类型及位置，人员标记、个人邮箱和电话由原有专用路径处理。网站证据是页面自述，经营主体、登记状态和客户资质继续使用各自的核验规则。

DOM 回调读取绕开纯文本缓存。建档走工作空间内 `seller-website-evidence/v5` 缓存和版本化工具幂等键。独立抓取器用 `http-first/5` 作为新判定指纹的一部分。建档复用已绑定卖家 subject 的抓取产物，正文供模型使用，导航供子页选择使用。

## 建档首稿

首页返回可定位的产品、分销或法人引文时，工作流先把 URL 与原句写成 `NEEDS_REVIEW` 事实，再安排模型和子页。首页预留 7 秒写入与调度余量，后续步骤使用同一个命令截止时间。命令校验与写入在租户事务中执行，并锁定公司行核对最新命令。命令内重试使用同一个首页草稿来源键，后续补页或模型超时后仍可回读该来源。已选产品、人工补录字段及已有行业和简介保留当前值。

`GET /companies/:companyId/understanding-preview` 在启用时可返回 `websiteDraft`。其中 `quotes` 提供引文和来源 URL，`selected`、`fetched`、`withEvidence`、`unfinished` 是当前命令的四项页面计数。首页已保存但补页仍运行时，预览可给出已观察到的首页读数，其余返回 `null`。人工确认仍走原来的 `REVIEW` 审批。

回退时清除 `EVIDENCE_BLOCKS_VERSION`。已开始的新版本建档继续完成当前命令，旧缓存和已写下的引文保留。
