import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";

import {
  parseChangelogFragment,
  renderPrBodyFromFragment,
} from "./pr-body-from-changelog.mjs";

const __dirname = dirname(fileURLToPath(import.meta.url));
const TEMPLATE_PATH = resolve(__dirname, "../.github/pull_request_template.md");

const EXPECTED_HEADINGS = [
  "## 给产品负责人的说明",
  "## 概述",
  "## 改动分组",
  "## 文档与阶段回写",
  "## 测试 / 验证",
  "## 指标影响（改动度量口径或数据链路时必填）",
  "## 合规（涉数据源 / 联系人 / 抓取时必填）",
  "## 待续 / 已知风险",
];

function extractH2Headings(markdown) {
  return String(markdown)
    .replace(/\r\n/g, "\n")
    .split("\n")
    .filter((line) => line.startsWith("## "));
}

const SAMPLE_FRAGMENT = `---
date: 2026-11-24
pr: 1088
title: Parallelize CI lanes and standardize PR body generation
---

- 起因：单 job 串行执行导致 PR 门禁耗时 ~15 分钟，且缺少从 changelog 片段生成中文 PR 正文的自动化工具。
- 改动：
  - 将 vitest 纯单测拆为 4 分片矩阵并行。
  - 拆分 PostgreSQL 语义门与 Manufacturer MinIO 契约测试并接入 GHCR 缓存。
- 测试：\`pnpm governance:verify\` 与 \`pnpm docs:verify\` 全绿。
- 未做：不改 GitHub ruleset 必需检查清单。
`;

const DOCS_ONLY_FRAGMENT = `---
date: 2026-11-30
pr: 1186
title: Streamline Backend PR template
---

- 起因：精简 PR 模板与流程规则。
- 改动：
  - 更新 PR 模板与开发流程文档。
- 测试：仅运行 \`pnpm docs:verify\`，CI 尚在运行。
- 未做：未改业务代码。
`;

const METRIC_AND_COMPLIANCE_FRAGMENT = `---
date: 2026-11-30
pr: 1200
title: Add new contact enrichment metric and external source
---

- 起因：新增联系人富集指标与外部数据源接入。
- 改动：
  - 调整指标口径并接入外部联系人抓取通道。
- 测试：\`pnpm --filter @global/api test\` 通过，CI 待运行。
- 未做：待补合规审查记录。
`;

test("parseChangelogFragment extracts frontmatter and required Chinese sections", () => {
  const parsed = parseChangelogFragment(SAMPLE_FRAGMENT);
  assert.equal(parsed.date, "2026-11-24");
  assert.equal(parsed.pr, "1088");
  assert.equal(
    parsed.title,
    "Parallelize CI lanes and standardize PR body generation",
  );
  assert.match(parsed.sections.get("起因") ?? "", /单 job 串行/);
  assert.match(parsed.sections.get("改动") ?? "", /4 分片矩阵/);
  assert.match(parsed.sections.get("测试") ?? "", /governance:verify/);
  assert.match(parsed.sections.get("未做") ?? "", /ruleset/);
});

test("renderPrBodyFromFragment matches template H2 headings exactly in count, text, and order", () => {
  const templateMarkdown = readFileSync(TEMPLATE_PATH, "utf8");
  const templateHeadings = extractH2Headings(templateMarkdown);
  const body = renderPrBodyFromFragment(SAMPLE_FRAGMENT, {
    baseSha: "68ed2e9b",
    fragmentPath: "docs/roadmap/changelog.d/2026-11-24-ci-speedup.md",
  });
  const renderedHeadings = extractH2Headings(body);

  assert.deepEqual(templateHeadings, EXPECTED_HEADINGS);
  assert.deepEqual(renderedHeadings, templateHeadings);
  assert.match(body, /origin\/main@68ed2e9b/);
  assert.match(
    body,
    /docs\/roadmap\/changelog\.d\/2026-11-24-ci-speedup\.md/,
  );
  assert.match(body, /- 将 vitest 纯单测拆为 4 分片矩阵并行。/);
});

test("renderPrBodyFromFragment never fabricates checked boxes, CI pass, or unaffected conditional assertions", () => {
  const body = renderPrBodyFromFragment(DOCS_ONLY_FRAGMENT, {
    baseSha: "80b508ef",
    fragmentPath: "docs/roadmap/changelog.d/2026-11-30-pr-delivery-rules.md",
  });

  // Never pre-check any checklist item without proof
  assert.doesNotMatch(body, /- \[x\]/i);
  // Never falsely claim CI passed or recommend merge
  assert.doesNotMatch(body, /全部必需 CI 检查.*通过/);
  assert.match(body, /- 建议：待填写/);
  assert.match(body, /- 明确没有改变什么：待填写/);
  assert.match(body, /- 风险与回退：待填写/);
  assert.match(body, /- 是否触发阶段回写：待填写/);
  // Preserves recorded fragment test info while leaving verification checkboxes unchecked
  assert.match(body, /片段记录的验证.*仅运行 `pnpm docs:verify`，CI 尚在运行/);
  assert.match(body, /- \[ \] `gitleaks` 无告警，当前 head 的 CI 必需检查全绿/);
  assert.match(body, /- \[ \] 推送前文档与治理快门.*pnpm docs:verify.*pnpm governance:verify/);
  assert.match(body, /- \[ \] 本地构建与单测：`pnpm --filter @global\/api build`/);
  assert.match(body, /- \[ \] `node scripts\/run-db-tests\.mjs --group service`.*一次性 PostgreSQL.*不得连共享库/);
  // Conditional sections stay pending author confirmation instead of asserting 不涉及
  assert.doesNotMatch(body, /- 不涉及：未改动度量口径或数据链路/);
  assert.doesNotMatch(body, /- 不涉及：未涉及新增数据源、联系人或抓取/);
  assert.match(body, /## 指标影响（改动度量口径或数据链路时必填）\n\n- 待填写/);
  assert.match(body, /## 合规（涉数据源 \/ 联系人 \/ 抓取时必填）\n\n- 待填写/);
});

test("renderPrBodyFromFragment handles missing test section and explicit conditional overrides", () => {
  const missingTestFragment = `---
date: 2026-11-30
pr: 1201
title: Fragment without tests
---

- 起因：测试缺失字段处理。
- 改动：
  - 仅演示缺失测试字段。
`;
  const missingBody = renderPrBodyFromFragment(missingTestFragment, {
    baseSha: "12345678",
  });
  assert.doesNotMatch(missingBody, /- \[x\]/i);
  assert.match(missingBody, /待填写（片段未记录测试详情）/);

  // Without explicit override, even a metric/compliance-touching fragment stays 待填写
  const defaultMetricBody = renderPrBodyFromFragment(
    METRIC_AND_COMPLIANCE_FRAGMENT,
    { baseSha: "12345678" },
  );
  assert.match(
    defaultMetricBody,
    /## 指标影响（改动度量口径或数据链路时必填）\n\n- 待填写/,
  );
  assert.match(
    defaultMetricBody,
    /## 合规（涉数据源 \/ 联系人 \/ 抓取时必填）\n\n- 待填写/,
  );

  // Explicit author-supplied overrides are rendered verbatim
  const overrideBody = renderPrBodyFromFragment(
    METRIC_AND_COMPLIANCE_FRAGMENT,
    {
      baseSha: "12345678",
      metricImpact: "涉及指标 M-042（口径升至 v2，需重跑金标）。",
      compliance: "涉及人名联系人与外部公开源，已走 ToolBroker 与 robots/ToS 校验。",
    },
  );
  assert.match(overrideBody, /- 涉及指标 M-042（口径升至 v2，需重跑金标）。/);
  assert.match(
    overrideBody,
    /- 涉及人名联系人与外部公开源，已走 ToolBroker 与 robots\/ToS 校验。/,
  );
});

test("parseChangelogFragment rejects missing frontmatter", () => {
  assert.throws(
    () => parseChangelogFragment("- 起因：无 frontmatter\n"),
    /CHANGELOG_FRAGMENT_MISSING_FRONTMATTER/,
  );
});
