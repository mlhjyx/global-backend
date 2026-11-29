#!/usr/bin/env node
/**
 * Render a standardized Chinese PR body draft (matching .github/pull_request_template.md)
 * from a validated docs/roadmap/changelog.d/<YYYY-MM-DD>-<slug>.md fragment.
 *
 * Unverified checks and conditional sections remain unchecked / marked 待填写
 * until the author confirms and completes them against actual evidence.
 *
 * Usage:
 *   node scripts/pr-body-from-changelog.mjs <fragment-path> [--base-sha <sha>] [--out <file>] [--metric-impact <text>] [--compliance <text>]
 */
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

import { createSafeGitEnvironment } from "./safe-git-environment.mjs";

const TOP_LEVEL_ITEM = /^- ([^：:\s][^：:]*?)[：:](.*)$/;

function unquote(value) {
  const trimmed = String(value ?? "").trim();
  return /^(["']).*\1$/.test(trimmed) && trimmed.length >= 2
    ? trimmed.slice(1, -1)
    : trimmed;
}

/**
 * Parse a changelog.d fragment into frontmatter fields and top-level Chinese sections
 * (起因 / 改动 / 测试 / 未做).
 */
export function parseChangelogFragment(markdown) {
  const lines = String(markdown).replace(/\r\n/g, "\n").split("\n");
  if (lines[0] !== "---") {
    throw new Error("CHANGELOG_FRAGMENT_MISSING_FRONTMATTER");
  }
  const end = lines.indexOf("---", 1);
  if (end === -1) {
    throw new Error("CHANGELOG_FRAGMENT_UNCLOSED_FRONTMATTER");
  }
  const frontmatter = {};
  for (const line of lines.slice(1, end)) {
    const match = line.match(/^([a-z]+):(?:\s+(.*))?$/);
    if (!match) continue;
    frontmatter[match[1]] = unquote(match[2] ?? "");
  }

  const sections = new Map();
  let currentKey = null;
  let currentLines = [];
  const flush = () => {
    if (!currentKey) return;
    const text = currentLines.join("\n").trim();
    sections.set(currentKey, text);
  };
  for (const line of lines.slice(end + 1)) {
    const match = line.match(TOP_LEVEL_ITEM);
    if (match) {
      flush();
      currentKey = match[1].trim();
      currentLines = match[2].trim() ? [match[2].trim()] : [];
    } else if (currentKey) {
      currentLines.push(line);
    }
  }
  flush();

  return {
    date: frontmatter.date ?? "",
    pr: frontmatter.pr ?? "",
    title: frontmatter.title ?? "",
    sections,
  };
}

function splitBullets(sectionText, fallback) {
  const trimmed = String(sectionText ?? "").trim();
  if (!trimmed) return [`- ${fallback}`];
  const rawLines = trimmed.split("\n").map((line) => line.trimEnd());
  if (rawLines.every((line) => line.trim() === "" || /^\s*-\s+/.test(line))) {
    return rawLines.filter((line) => line.trim() !== "").map((line) => line.replace(/^\s+/, ""));
  }
  return rawLines
    .filter((line) => line.trim() !== "")
    .map((line) => (/^-\s+/.test(line.trim()) ? line.trim() : `- ${line.trim()}`));
}

/**
 * Render a Markdown PR body draft matching .github/pull_request_template.md
 * with the product-owner summary at the top. Never marks unverified checks as
 * passed or asserts conditional sections as unaffected without explicit input.
 */
export function renderPrBodyFromFragment(markdown, options = {}) {
  const parsed = parseChangelogFragment(markdown);
  const baseSha = options.baseSha || "main";
  const fragmentPath = options.fragmentPath || "docs/roadmap/changelog.d/<YYYY-MM-DD>-<slug>.md";
  const why = parsed.sections.get("起因") || parsed.title || "待填写";
  const what = parsed.sections.get("改动") || "";
  const testsRaw = (parsed.sections.get("测试") || "").trim();
  const notDone = parsed.sections.get("未做") || "待填写";

  const benefit = options.benefit || `${parsed.title || why}`;
  const unchanged = options.unchanged || "待填写（明确本次没有改变的范围）";
  const risk = options.risk || "待填写（风险与回退方式）";
  const recommendation =
    options.recommendation ||
    "待填写（合并 / 暂缓 / 需要你决定 —— 理由：待核对当前 head 必需 CI 与审查结果）";
  const stageWriteback =
    options.stageWriteback || "待填写（否：原因 / 是：已更新文档）";
  const metricImpact =
    options.metricImpact ||
    "待填写（不涉及时写「不涉及：<一句原因>」；涉及时按 docs/metrics/metric-dictionary.md 填写指标 ID、口径是否升版本、是否重跑金标）";
  const compliance =
    options.compliance ||
    "待填写（不涉及时写「不涉及：<一句原因>」；涉及时说明数据分级、访问路径、robots/ToS 与再分发限制）";

  const changeLines = splitBullets(what, parsed.title || "详见改动 diff").join("\n");
  const riskLines = splitBullets(notDone, "待填写").join("\n");
  const testsSummary = testsRaw
    ? testsRaw.replace(/\n+/g, "；")
    : "待填写（片段未记录测试详情）";

  return [
    "## 给产品负责人的说明",
    "",
    `- 你会得到什么：${benefit}`,
    `- 明确没有改变什么：${unchanged}`,
    `- 风险与回退：${risk}`,
    `- 建议：${recommendation}`,
    "",
    "## 概述",
    "",
    why.split("\n")[0],
    "",
    "## 改动分组",
    "",
    changeLines,
    "",
    "## 文档与阶段回写",
    "",
    `- 本次事实基线：\`origin/main@${baseSha}\``,
    `- 是否触发阶段回写：${stageWriteback}`,
    "",
    "## 测试 / 验证",
    "",
    "<!-- 草稿由 changelog 片段生成：请按本次变更类型保留适用分组、删去无关分组，仅对已实测通过的项改为 [x]，并注明未验证项 -->",
    "",
    `- 片段记录的验证（来源：\`${fragmentPath}\`，待作者按实测核对并补全）：${testsSummary}`,
    "- 通用：",
    "  - [ ] `gitleaks` 无告警，当前 head 的 CI 必需检查全绿",
    "- 纯文档 / 规则（`docs/`、根 Markdown）：",
    "  - [ ] `pnpm docs:verify` 与 `node --test scripts/governance-document-drift.spec.mjs`",
    "- 常规代码（`apps/`、`packages/`、`scripts/`、`infra/` 或根构建/运行时文件）：",
    `  - [ ] 推送前文档与治理快门（按 \`/global/AGENTS.md\` §2）：\`pnpm docs:verify\`、\`node --test scripts/governance-document-drift.spec.mjs\`、changelog 片段（\`${fragmentPath}\`，需 \`node scripts/governance-changelog-fragments.mjs require --base origin/main --head HEAD\` 通过）；涉及治理、workflow 或政策时另跑 \`pnpm governance:verify\``,
    "  - [ ] 本地构建与单测：`pnpm --filter @global/api build`、`pnpm --filter @global/api test`，以及按 `/global/AGENTS.md` §2 与 `docs/shared/development-process.md` §2B-2 执行的 `gctl check`",
    "  - [ ] 涉及 provider / 采集 / 富集且获授权时：附真源 `verify-*.mts` 命令与结果（否则写明未运行原因）",
    "- 数据库 / 迁移（`packages/db/`）：",
    "  - [ ] `pnpm --filter @global/db exec prisma validate` 与 `pnpm --filter @global/db generate`",
    "  - [ ] `node scripts/run-db-tests.mjs --group service`（及受影响的 RLS 用例；仅对获批的一次性 PostgreSQL 运行，命令会按 `DATABASE_URL` 连管理员端建库并应用迁移，不得连共享库）",
    "- 合同变更（`packages/contracts/`）：",
    "  - [ ] `pnpm --filter @global/contracts build` 与 `pnpm contracts:lint`（OpenAPI 变更同步说明下游影响）",
    "",
    "## 指标影响（改动度量口径或数据链路时必填）",
    "",
    `- ${metricImpact}`,
    "",
    "## 合规（涉数据源 / 联系人 / 抓取时必填）",
    "",
    `- ${compliance}`,
    "",
    "## 待续 / 已知风险",
    "",
    riskLines,
    "",
  ].join("\n");
}

function detectOriginMainSha(cwd) {
  try {
    return execFileSync("git", ["rev-parse", "--short", "origin/main"], {
      cwd,
      encoding: "utf8",
      env: createSafeGitEnvironment(),
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "main";
  }
}

function main(argv) {
  let fragmentArg = "";
  let baseSha = "";
  let outFile = "";
  let metricImpact = "";
  let compliance = "";
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--base-sha") {
      baseSha = argv[++i] ?? "";
    } else if (arg === "--out") {
      outFile = argv[++i] ?? "";
    } else if (arg === "--metric-impact") {
      metricImpact = argv[++i] ?? "";
    } else if (arg === "--compliance") {
      compliance = argv[++i] ?? "";
    } else if (!arg.startsWith("-") && !fragmentArg) {
      fragmentArg = arg;
    } else {
      throw new Error(`UNKNOWN_ARGUMENT:${arg}`);
    }
  }
  if (!fragmentArg) {
    console.error(
      "Usage: node scripts/pr-body-from-changelog.mjs <fragment-path> [--base-sha <sha>] [--out <file>] [--metric-impact <text>] [--compliance <text>]",
    );
    process.exit(2);
  }
  const fullPath = resolve(process.cwd(), fragmentArg);
  const content = readFileSync(fullPath, "utf8");
  const rendered = renderPrBodyFromFragment(content, {
    baseSha: baseSha || detectOriginMainSha(process.cwd()),
    fragmentPath: fragmentArg.replace(/\\/g, "/"),
    ...(metricImpact ? { metricImpact } : {}),
    ...(compliance ? { compliance } : {}),
  });
  if (outFile) {
    writeFileSync(resolve(process.cwd(), outFile), rendered, "utf8");
  } else {
    process.stdout.write(rendered);
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(resolve(process.argv[1])).href
) {
  main(process.argv.slice(2));
}
