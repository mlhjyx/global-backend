#!/usr/bin/env node
// check-catalog — registry frame configs vs scripts/frames/frames/catalog.json.
//
//   node --import tsx scripts/metrics/check-catalog.mjs           # summary + issues
//   node --import tsx scripts/metrics/check-catalog.mjs --json
//   node --import tsx scripts/metrics/check-catalog.mjs --dir <frames-dir> [--root <repo>]
//
// scripts/frames/README.md: every frames/<frameKey>.json is a `registry-frame/v1`
// config validated by parseFrameConfig, and catalog.json lists the existing
// configs. This gate makes that executable without the (out-of-repo) spec:
//   - every config parses with the real parseFrameConfig (apps/api/src/registry/frame-types.ts)
//   - catalog entries and config files correspond one-to-one, frameKey matches the config
//   - expectedSchemes contains the frame scheme and only schemes the config produces
// Fixture paths point at test data that this repository does not store; they are
// reported as warnings, not failures. Needs the tsx loader (repo devDependency)
// to import the TypeScript validator; no database, network or build output.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseArgs } from "./lib/psql.mjs";

const DEFAULT_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const FRAMES_DIR = "scripts/frames/frames";
const FRAME_TYPES = "apps/api/src/registry/frame-types.ts";
const CATALOG_FILE = "catalog.json";
const CATALOG_FIELDS = new Set(["schemaVersion", "note", "frames"]);
const ENTRY_FIELDS = new Set(["frameKey", "config", "fixture", "expectedRows", "expectedSchemes"]);

function issue(code, path, message) {
  return { code, path, message };
}

/**
 * Pure check. `configs` maps file name -> parsed JSON (or { error }),
 * `parseFrameConfig` is the engine validator, `fixtureExists(relPath)` reports
 * whether a fixture path resolves.
 */
export function lintFrameCatalog({ catalog, configs, parseFrameConfig, fixtureExists }) {
  const issues = [];
  const warnings = [];
  if (catalog?.schemaVersion !== "registry-frames-catalog/v1") {
    issues.push(issue("CATALOG_SCHEMA_VERSION", "catalog.schemaVersion", "must be registry-frames-catalog/v1"));
  }
  for (const field of Object.keys(catalog ?? {})) {
    if (!CATALOG_FIELDS.has(field)) issues.push(issue("UNKNOWN_FIELD", `catalog.${field}`, `unknown field "${field}"`));
  }
  const entries = Array.isArray(catalog?.frames) ? catalog.frames : [];
  if (entries.length === 0) issues.push(issue("CATALOG_EMPTY", "catalog.frames", "catalog must list at least one frame"));
  const seenKeys = new Set();
  const seenConfigs = new Set();
  const parsed = new Map();
  for (const [name, document] of configs) {
    if (document?.error) {
      issues.push(issue("FRAME_CONFIG_INVALID", name, `not valid JSON: ${document.error}`));
      continue;
    }
    try {
      parsed.set(name, parseFrameConfig(document));
    } catch (error) {
      const detail = Array.isArray(error?.issues) && error.issues.length > 0 ? error.issues.join("; ") : error?.message;
      issues.push(issue("FRAME_CONFIG_INVALID", name, `parseFrameConfig rejected the config: ${detail}`));
    }
  }
  entries.forEach((entry, index) => {
    const path = `catalog.frames[${index}]`;
    for (const field of Object.keys(entry ?? {})) {
      if (!ENTRY_FIELDS.has(field)) issues.push(issue("UNKNOWN_FIELD", `${path}.${field}`, `unknown field "${field}"`));
    }
    if (typeof entry?.frameKey !== "string" || entry.frameKey.trim() === "") {
      issues.push(issue("CATALOG_ENTRY_INVALID", `${path}.frameKey`, "frameKey must be a non-empty string"));
    } else if (seenKeys.has(entry.frameKey)) {
      issues.push(issue("CATALOG_DUPLICATE", `${path}.frameKey`, `frameKey ${entry.frameKey} listed twice`));
    }
    seenKeys.add(entry?.frameKey);
    if (typeof entry?.config !== "string" || !/^[a-z0-9][a-z0-9-]*\.json$/.test(entry.config) || entry.config === CATALOG_FILE) {
      issues.push(issue("CATALOG_ENTRY_INVALID", `${path}.config`, "config must be a <name>.json file in the frames directory"));
      return;
    }
    if (seenConfigs.has(entry.config)) {
      issues.push(issue("CATALOG_DUPLICATE", `${path}.config`, `config ${entry.config} listed twice`));
    }
    seenConfigs.add(entry.config);
    if (
      !Array.isArray(entry.expectedSchemes) ||
      entry.expectedSchemes.length === 0 ||
      entry.expectedSchemes.some((scheme) => typeof scheme !== "string" || scheme.trim() === "")
    ) {
      issues.push(issue("CATALOG_ENTRY_INVALID", `${path}.expectedSchemes`, "expectedSchemes must be a non-empty string array"));
    }
    if (entry.expectedRows !== undefined && !(Number.isInteger(entry.expectedRows) && entry.expectedRows > 0)) {
      issues.push(issue("CATALOG_ENTRY_INVALID", `${path}.expectedRows`, "expectedRows must be a positive integer"));
    }
    if (entry.fixture !== undefined) {
      if (typeof entry.fixture !== "string" || entry.fixture.trim() === "") {
        issues.push(issue("CATALOG_ENTRY_INVALID", `${path}.fixture`, "fixture must be a non-empty relative path"));
      } else if (!fixtureExists(entry.fixture)) {
        warnings.push(issue("FIXTURE_ABSENT", `${path}.fixture`, `${entry.fixture} is not stored in this repository`));
      }
    }
    if (!configs.has(entry.config)) {
      issues.push(issue("CATALOG_CONFIG_MISSING", `${path}.config`, `${entry.config} does not exist`));
      return;
    }
    const config = parsed.get(entry.config);
    if (!config) return; // already reported as FRAME_CONFIG_INVALID
    if (config.frame.frameKey !== entry.frameKey) {
      issues.push(issue("CATALOG_FRAMEKEY_MISMATCH", `${path}.frameKey`, `catalog ${entry.frameKey} != config ${config.frame.frameKey}`));
    }
    if (Array.isArray(entry.expectedSchemes)) {
      const produced = new Set([config.frame.scheme, ...(config.mapping?.fields?.identifiers ?? []).map((item) => item.scheme)]);
      if (!entry.expectedSchemes.includes(config.frame.scheme)) {
        issues.push(issue("CATALOG_SCHEME_MISMATCH", `${path}.expectedSchemes`, `must include the frame scheme ${config.frame.scheme}`));
      }
      const foreign = entry.expectedSchemes.filter((scheme) => !produced.has(scheme));
      if (foreign.length > 0) {
        issues.push(issue("CATALOG_SCHEME_MISMATCH", `${path}.expectedSchemes`, `config never produces: ${foreign.join(", ")}`));
      }
    }
  });
  for (const name of configs.keys()) {
    if (!seenConfigs.has(name)) issues.push(issue("CATALOG_CONFIG_UNLISTED", name, "frame config is not listed in catalog.json"));
  }
  return { issues, warnings, summary: { catalogEntries: entries.length, configFiles: configs.size, parsed: parsed.size } };
}

function readConfigs(dir) {
  const configs = new Map();
  for (const name of readdirSync(dir).filter((file) => file.endsWith(".json") && file !== CATALOG_FILE).sort()) {
    try {
      configs.set(name, JSON.parse(readFileSync(join(dir, name), "utf8")));
    } catch (error) {
      configs.set(name, { error: error instanceof Error ? error.message : String(error) });
    }
  }
  return configs;
}

function render({ issues, warnings, summary }) {
  const out = ["# frame catalog 校验", "", "| 指标 | 值 |", "| --- | --- |"];
  out.push(`| catalog 条目 | ${summary.catalogEntries} |`);
  out.push(`| 帧配置文件 | ${summary.configFiles}（parseFrameConfig 通过 ${summary.parsed}） |`);
  out.push(`| 警告 | ${warnings.length} |`, "");
  if (issues.length === 0) {
    out.push("校验通过：0 个问题。");
  } else {
    out.push(`校验失败：${issues.length} 个问题`, "", "| 代码 | 路径 | 说明 |", "| --- | --- | --- |");
    for (const item of issues) out.push(`| ${item.code} | ${item.path} | ${item.message} |`);
  }
  if (warnings.length > 0) {
    out.push("", "## 警告（不阻断）", "", "| 代码 | 路径 | 说明 |", "| --- | --- | --- |");
    for (const item of warnings) out.push(`| ${item.code} | ${item.path} | ${item.message} |`);
  }
  return out.join("\n");
}

const USAGE = `usage: node --import tsx scripts/metrics/check-catalog.mjs [--json] [--root <repo>] [--dir <frames-dir>]
exit 0 = valid, 1 = issues, 2 = usage / loader error`;

async function main() {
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
  if (flags.root === true || flags.dir === true) {
    console.error(USAGE);
    process.exitCode = 2;
    return;
  }
  const root = flags.root ?? DEFAULT_ROOT;
  const dir = resolve(flags.dir ?? join(root, FRAMES_DIR));
  let parseFrameConfig;
  try {
    ({ parseFrameConfig } = await import(pathToFileURL(join(root, FRAME_TYPES)).href));
  } catch (error) {
    console.error(`cannot load ${FRAME_TYPES} (run with: node --import tsx ...): ${error instanceof Error ? error.message : error}`);
    process.exitCode = 2;
    return;
  }
  if (typeof parseFrameConfig !== "function") {
    console.error(`${FRAME_TYPES} does not export parseFrameConfig`);
    process.exitCode = 2;
    return;
  }
  const catalogPath = join(dir, CATALOG_FILE);
  let catalog;
  try {
    catalog = JSON.parse(readFileSync(catalogPath, "utf8"));
  } catch (error) {
    catalog = null;
    console.error(`cannot read ${catalogPath}: ${error instanceof Error ? error.message : error}`);
  }
  const result = lintFrameCatalog({
    catalog,
    configs: readConfigs(dir),
    parseFrameConfig,
    fixtureExists: (relativePath) => existsSync(resolve(dirname(catalogPath), relativePath)),
  });
  console.log(flags.json ? JSON.stringify(result, null, 2) : render(result));
  if (result.issues.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  await main();
}
