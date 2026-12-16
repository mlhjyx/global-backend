#!/usr/bin/env node
// frame registry — validate the machine-readable frame matrix (ch01 §3.3 / PR-10).
//
//   node scripts/metrics/frame-registry.mjs                      # summary + validation
//   node scripts/metrics/frame-registry.mjs --json               # machine-readable
//   node scripts/metrics/frame-registry.mjs --base origin/main   # + no-deletion gate vs a git ref
//   node scripts/metrics/frame-registry.mjs --registry <path> [--markdown <path>] [--root <repo>]
//
// The registry is the source of truth for "which frame covers which
// jurisdiction, under which licence, fetched how often". A frame may only be
// ACTIVE when its licence and source URL are recorded (ch01 PR-10 requirement:
// 缺 license/toS 不许 ACTIVE). Unknown fields are rejected (typo guard), the
// overview table in docs/metrics/frame-registry.md must list exactly the same
// frame_key/jurisdiction/priority, and with --base a frame row may never be
// deleted (frame-registry.md §5: use status=RETIRED) nor move to another
// jurisdiction. Pure Node built-ins.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseArgs } from "./lib/psql.mjs";

const DEFAULT_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const REGISTRY_PATH = "docs/metrics/frames/frame-registry.v1.json";
const MARKDOWN_PATH = "docs/metrics/frame-registry.md";
const DEFAULT_REGISTRY = new URL(`../../${REGISTRY_PATH}`, import.meta.url);

const ACCESS_MODES = new Set(["bulk", "api", "crawl", "import", "paid"]);
const CADENCES = new Set(["daily", "weekly", "monthly", "quarterly", "annual", "irregular", "realtime"]);
const REDISTRIBUTION = new Set(["allowed", "restricted", "prohibited", "unknown"]);
const STATUSES = new Set(["ACTIVE", "PAUSED", "RETIRED", "DRAFT"]);
const FRAME_KEY = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const JURISDICTION = /^[A-Z]{2}(?:-[A-Z0-9]{1,3})?$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;
const REGISTRY_FIELDS = new Set(["schemaVersion", "source", "asOf", "notes", "frames"]);
const FRAME_FIELDS = new Set([
  "frameKey",
  "jurisdiction",
  "name",
  "sourceUrl",
  "accessMode",
  "licenseId",
  "licenseUrl",
  "redistribution",
  "updateCadence",
  "recordCountNote",
  "fieldsNote",
  "priority",
  "status",
  "pitfalls",
]);

function issue(code, path, message) {
  return { code, path, message };
}

function validDate(value) {
  if (!DATE_PATTERN.test(value ?? "")) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

/** Validate a parsed frame-registry/v1 document. Returns { issues, summary }. */
export function validateFrameRegistry(registry) {
  const issues = [];
  if (registry?.schemaVersion !== "frame-registry/v1") {
    issues.push(issue("SCHEMA_VERSION", "$.schemaVersion", "must be frame-registry/v1"));
  }
  for (const field of Object.keys(registry ?? {})) {
    if (!REGISTRY_FIELDS.has(field)) issues.push(issue("UNKNOWN_FIELD", `$.${field}`, `unknown field "${field}"`));
  }
  if (!validDate(registry?.asOf)) {
    issues.push(issue("AS_OF_INVALID", "$.asOf", "asOf must be a real YYYY-MM-DD"));
  }
  const frames = Array.isArray(registry?.frames) ? registry.frames : [];
  if (frames.length === 0) {
    issues.push(issue("FRAMES_EMPTY", "$.frames", "registry must contain at least one frame"));
  }
  const seenKeys = new Set();
  const seenJurisdictionKeys = new Set();
  frames.forEach((frame, index) => {
    const path = `$.frames[${index}]`;
    for (const field of Object.keys(frame ?? {})) {
      if (!FRAME_FIELDS.has(field)) issues.push(issue("UNKNOWN_FIELD", `${path}.${field}`, `unknown field "${field}"`));
    }
    if (!FRAME_KEY.test(frame?.frameKey ?? "")) {
      issues.push(issue("FRAME_KEY_INVALID", `${path}.frameKey`, `invalid frame_key: ${frame?.frameKey}`));
    }
    if (seenKeys.has(frame?.frameKey)) {
      issues.push(issue("FRAME_KEY_DUPLICATE", `${path}.frameKey`, `duplicate frame_key: ${frame?.frameKey}`));
    }
    seenKeys.add(frame?.frameKey);
    if (!JURISDICTION.test(frame?.jurisdiction ?? "")) {
      issues.push(
        issue("JURISDICTION_INVALID", `${path}.jurisdiction`, `expected ISO-2 or CC-XXX: ${frame?.jurisdiction}`),
      );
    }
    const jurisdictionKey = `${frame?.jurisdiction}::${frame?.frameKey}`;
    if (seenJurisdictionKeys.has(jurisdictionKey)) {
      issues.push(issue("FRAME_DUPLICATE", path, `duplicate jurisdiction+frame_key: ${jurisdictionKey}`));
    }
    seenJurisdictionKeys.add(jurisdictionKey);
    if (!frame?.name || String(frame.name).trim() === "") {
      issues.push(issue("NAME_MISSING", `${path}.name`, "name is required"));
    }
    if (!/^https:\/\//.test(frame?.sourceUrl ?? "")) {
      issues.push(issue("SOURCE_URL_INVALID", `${path}.sourceUrl`, "sourceUrl must be https://"));
    }
    if (!ACCESS_MODES.has(frame?.accessMode)) {
      issues.push(issue("ACCESS_MODE_INVALID", `${path}.accessMode`, `unknown accessMode: ${frame?.accessMode}`));
    }
    if (!CADENCES.has(frame?.updateCadence)) {
      issues.push(
        issue("CADENCE_INVALID", `${path}.updateCadence`, `unknown updateCadence: ${frame?.updateCadence}`),
      );
    }
    if (!REDISTRIBUTION.has(frame?.redistribution)) {
      issues.push(
        issue("REDISTRIBUTION_INVALID", `${path}.redistribution`, `unknown redistribution: ${frame?.redistribution}`),
      );
    }
    if (!STATUSES.has(frame?.status)) {
      issues.push(issue("STATUS_INVALID", `${path}.status`, `unknown status: ${frame?.status}`));
    }
    if (![1, 2, 3].includes(frame?.priority)) {
      issues.push(issue("PRIORITY_INVALID", `${path}.priority`, "priority must be 1, 2 or 3"));
    }
    if (
      !Array.isArray(frame?.pitfalls) ||
      frame.pitfalls.length === 0 ||
      frame.pitfalls.some((entry) => typeof entry !== "string" || entry.trim() === "")
    ) {
      issues.push(issue("PITFALLS_MISSING", `${path}.pitfalls`, "at least one non-empty pitfall entry is required"));
    }
    if (frame?.status === "ACTIVE" && !(frame?.licenseId && frame?.licenseUrl)) {
      issues.push(
        issue("ACTIVE_WITHOUT_LICENSE", path, "a frame may only be ACTIVE with licenseId and licenseUrl recorded"),
      );
    }
    if (frame?.licenseUrl && !/^https:\/\//.test(frame.licenseUrl)) {
      issues.push(issue("LICENSE_URL_INVALID", `${path}.licenseUrl`, "licenseUrl must be https://"));
    }
  });

  const summary = {
    total: frames.length,
    byStatus: Object.fromEntries(
      [...STATUSES].map((status) => [status, frames.filter((frame) => frame.status === status).length]),
    ),
    byPriority: Object.fromEntries(
      [1, 2, 3].map((priority) => [priority, frames.filter((frame) => frame.priority === priority).length]),
    ),
    jurisdictions: [...new Set(frames.map((frame) => frame.jurisdiction))].sort(),
  };
  return { issues, summary };
}

/** The §1 overview table of frame-registry.md vs the machine registry. */
export function lintFrameMarkdown(markdown, registry) {
  const issues = [];
  const rows = new Map();
  for (const line of markdown.split(/\r?\n/)) {
    const row = line.match(/^\|\s*\d+\s*\|\s*([A-Z]{2}(?:-[A-Z0-9]{1,3})?)\s*\|\s*`([^`]+)`\s*\|.*\|\s*([123])\s*\|\s*$/);
    if (!row) continue;
    if (rows.has(row[2])) issues.push(issue("FRAME_MD_DUPLICATE", `md:${row[2]}`, "frame listed twice in frame-registry.md"));
    rows.set(row[2], { jurisdiction: row[1], priority: Number(row[3]) });
  }
  const frames = Array.isArray(registry?.frames) ? registry.frames : [];
  const declared = markdown.match(/^#\s[^\n]*?(\d+)\s*法域/m);
  if (declared && Number(declared[1]) !== frames.length) {
    issues.push(issue("FRAME_MD_COUNT_MISMATCH", "md:title", `title declares ${declared[1]} jurisdictions, registry has ${frames.length} frames`));
  }
  const keys = new Set();
  for (const frame of frames) {
    keys.add(frame?.frameKey);
    const row = rows.get(frame?.frameKey);
    const path = `md:${frame?.frameKey}`;
    if (!row) {
      issues.push(issue("FRAME_MD_MISSING", path, "frame is in the registry JSON but not in frame-registry.md §1"));
      continue;
    }
    if (row.jurisdiction !== frame.jurisdiction) {
      issues.push(issue("FRAME_MD_MISMATCH", `${path}.jurisdiction`, `md ${row.jurisdiction} != json ${frame.jurisdiction}`));
    }
    if (row.priority !== frame.priority) {
      issues.push(issue("FRAME_MD_MISMATCH", `${path}.priority`, `md ${row.priority} != json ${frame.priority}`));
    }
  }
  for (const key of rows.keys()) {
    if (!keys.has(key)) issues.push(issue("FRAME_MD_UNKNOWN", `md:${key}`, "frame is in frame-registry.md but not in the registry JSON"));
  }
  return issues;
}

/** Diff gate: frames are retired, never deleted, and a frame_key never changes jurisdiction. */
export function lintFramesAgainstBase(registry, baseRegistry) {
  const issues = [];
  const head = new Map((registry?.frames ?? []).map((frame) => [frame?.frameKey, frame]));
  for (const before of baseRegistry?.frames ?? []) {
    const after = head.get(before?.frameKey);
    const path = `frame:${before?.frameKey}`;
    if (!after) {
      issues.push(issue("FRAME_REMOVED", path, "frame rows are never deleted; set status RETIRED instead"));
    } else if (after.jurisdiction !== before.jurisdiction) {
      issues.push(issue("FRAME_KEY_REUSED", `${path}.jurisdiction`, `frame_key moved from ${before.jurisdiction} to ${after.jurisdiction}; register a new frame_key`));
    }
  }
  return issues;
}

export function loadBaseRegistry(root, ref, path = REGISTRY_PATH) {
  return JSON.parse(
    execFileSync("git", ["-C", root, "show", `${ref}:${path}`], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }),
  );
}

export function loadFrameRegistry(path = DEFAULT_REGISTRY) {
  const registry = JSON.parse(readFileSync(path, "utf8"));
  return { registry, ...validateFrameRegistry(registry) };
}

function renderMarkdown({ registry, summary, issues, checks }) {
  const out = [];
  out.push("# frame registry 校验");
  out.push("");
  out.push(`> 来源：${registry.source ?? "(未标注)"}；asOf：${registry.asOf ?? "(未标注)"}`);
  out.push("");
  out.push("| 指标 | 值 |");
  out.push("| --- | --- |");
  out.push(`| frame 总数 | ${summary.total} |`);
  out.push(`| 法域数 | ${summary.jurisdictions.length}（${summary.jurisdictions.join(", ")}） |`);
  out.push(
    `| 按状态 | ${Object.entries(summary.byStatus)
      .filter(([, count]) => count > 0)
      .map(([status, count]) => `${status} ${count}`)
      .join(" / ")} |`,
  );
  out.push(
    `| 按优先级 | ${Object.entries(summary.byPriority)
      .map(([priority, count]) => `P${priority} ${count}`)
      .join(" / ")} |`,
  );
  out.push(`| Markdown 总览比对 | ${checks.markdown ? "已执行" : "未执行（--no-markdown）"} |`);
  out.push(`| 基线比对 | ${checks.base ? `已执行（${checks.base}）` : "未执行（未传 --base）"} |`);
  out.push("");
  if (issues.length > 0) {
    out.push("## 校验失败");
    out.push("");
    out.push("| 代码 | 路径 | 说明 |");
    out.push("| --- | --- | --- |");
    for (const item of issues) out.push(`| ${item.code} | ${item.path} | ${item.message} |`);
  } else {
    out.push("校验通过：0 个问题。");
  }
  return out.join("\n");
}

const USAGE = `usage: node scripts/metrics/frame-registry.mjs [--json] [--root <repo>] [--registry <path>]
         [--markdown <path> | --no-markdown] [--base <git-ref>]
exit 0 = valid, 1 = issues, 2 = usage error`;

function main() {
  let flags;
  try {
    flags = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : error}\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (flags.help) {
    console.log(USAGE);
    return;
  }
  for (const name of ["root", "registry", "markdown", "base"]) {
    if (flags[name] === true) {
      console.error(`--${name} needs a value\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
  }
  const root = flags.root ?? DEFAULT_ROOT;
  const result = loadFrameRegistry(flags.registry ?? join(root, REGISTRY_PATH));
  result.checks = { markdown: !flags["no-markdown"], base: flags.base ?? null };
  if (result.checks.markdown) {
    const markdownPath = flags.markdown ?? join(root, MARKDOWN_PATH);
    try {
      result.issues.push(...lintFrameMarkdown(readFileSync(markdownPath, "utf8"), result.registry));
    } catch (error) {
      result.issues.push(issue("MARKDOWN_UNREADABLE", markdownPath, error instanceof Error ? error.message : String(error)));
    }
  }
  if (flags.base) {
    try {
      result.issues.push(...lintFramesAgainstBase(result.registry, loadBaseRegistry(root, flags.base)));
    } catch (error) {
      const detail = error?.stderr ? String(error.stderr).trim() : error instanceof Error ? error.message : String(error);
      result.issues.push(issue("BASE_UNREADABLE", `base:${flags.base}`, `cannot read ${REGISTRY_PATH} at ${flags.base}: ${detail}`));
    }
  }
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(renderMarkdown(result));
  }
  if (result.issues.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
