#!/usr/bin/env node
/**
 * Trusted-base CI & test gate downgrade detector (PR 4a foundation).
 *
 * Self-contained Node 22 ESM module with zero non-builtin imports so it can be
 * extracted from `base.sha` into `$RUNNER_TEMP/governance-ci-downgrade.mjs` and
 * executed before `pnpm install` without touching candidate `node_modules`.
 *
 * Every parsed workflow is cross-checked against the system PyYAML
 * (`/usr/bin/python3 -I`, the same interpreter the SaaS gate uses on hosted
 * runners): any field the detector compares must equal PyYAML's reading, and
 * YAML that PyYAML rejects (including duplicate keys) fails closed.
 */
import { execFileSync, spawnSync } from "node:child_process";
import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";

const SHA_40 = /^[0-9a-f]{40}$/;
const ZERO_SHA = "0000000000000000000000000000000000000000";

const TEST_FILE_PATTERN =
  /(?:\.(?:spec|test)\.[cm]?[jt]sx?$|_test\.go$|(?:^|\/)test_[^/]+\.py$|(?:^|\/)(?:tests?|__tests__)\/.*\.(?:[cm]?[jt]sx?|py|go)$)/;

const GATE_GUARD_SCRIPT_PATTERN =
  /^scripts\/(?:governance-[^/]+|verify-[^/]+|supply-chain-[^/]+|release-authorization|release-qualification[^/]*|ghcr-runtime-publication|temporal-native-publication|environment-parity-[^/]+|check-file-budgets)\.mjs$/;

const CI_WORKFLOW = ".github/workflows/ci.yml";
const REQUIRED_LEAF_STEPS = "scripts/fixtures/ci-required-leaf-steps.json";
const PLAYWRIGHT_CONFIG = "apps/site-renderer/playwright.config.ts";
const VITEST_CONFIG_PATH = /^(?:(?:apps\/(?:api|site-renderer))\/)?(?:vite|vitest)\.config\.[cm]?[jt]s$/;

const PROTECTED_WORKFLOW_JOBS = new Map([
  [
    ".github/workflows/ci.yml",
    new Set([
      "renderer-visual-scope",
      "build-test-oci",
      "build-test-renderer",
      "build-test-temporal-go",
      "build-test-core",
      "build-test-unit",
      "build-test-pg",
      "build-test-pg-disposable",
      "build-test-manufacturer",
      "db-tests-service",
      "db-tests-isolated",
      "build-test",
      "contracts",
    ]),
  ],
  [".github/workflows/security.yml", new Set(["secret-scan"])],
  [".github/workflows/governance.yml", new Set(["governance"])],
]);

export function isGateGuardScript(path) {
  return path === "docs/governance/release-authority-keys.json" || path === "scripts/sign-ci-relaxation.mjs" ||
    (GATE_GUARD_SCRIPT_PATTERN.test(path) && !isTestFilePath(path));
}

function createCleanGitEnv(baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!key.startsWith("GIT_") && value !== undefined) {
      env[key] = value;
    }
  }
  return env;
}

// Linear-time helpers: regexes such as /\s+#.*$/ or /(.*?)\s*$/ backtrack
// quadratically on long runs of blanks, so trailing blanks and comments are
// removed by scanning instead.
function trimTrailingBlanks(value) {
  let end = value.length;
  while (end > 0 && (value[end - 1] === " " || value[end - 1] === "\t")) end -= 1;
  return value.slice(0, end);
}

function stripPlainComment(value) {
  if (value.startsWith("#")) return "";
  const at = value.search(/[ \t]#/);
  return trimTrailingBlanks(at === -1 ? value : value.slice(0, at));
}

function isBlockIndicator(value) {
  return /^[|>](?:[1-9][+-]?|[+-][1-9]?)?(?:\s+#.*)?$/.test(String(value ?? "").trim());
}

// Renders a block scalar exactly as YAML does: indentation taken from the
// first content line, literal (`|`) keeps line breaks, folded (`>`) joins
// adjacent unindented lines with a space and keeps breaks around blank or more
// indented lines, and chomping (`-` strip, default clip, `+` keep) decides the
// trailing line breaks. Explicit indentation indicators are rejected.
function renderBlockScalar(indicator, rawLines, where, hasFinalBreak = true) {
  const header = String(indicator ?? "")
    .trim()
    .match(/^([|>])([+-]?)(?:\s+#.*)?$/);
  if (!header) {
    throw new Error(
      `unparseable workflow block scalar for ${where}: explicit indentation indicators are not supported (${String(indicator ?? "").trim()})`,
    );
  }
  const [, style, chomp] = header;
  const first = rawLines.find((line) => line.trim() !== "");
  const base = first === undefined ? 0 : first.match(/^ */)[0].length;
  const content = rawLines.map((line) => {
    if (line.trim() === "") {
      return first !== undefined && line.length > base ? line.slice(base) : null;
    }
    if (line.match(/^ */)[0].length < base) {
      throw new Error(
        `unparseable workflow block scalar for ${where}: a line is less indented than the first content line`,
      );
    }
    return line.slice(base);
  });
  let end = content.length;
  while (end > 0 && content[end - 1] === null) end -= 1;
  const trailing = content.length - end;
  const body = content.slice(0, end);
  // Line breaks after the last content line: one per trailing empty line, plus
  // the content line's own break unless the file ends right after it.
  const breaksAfter = hasFinalBreak ? trailing + 1 : trailing;
  if (body.length === 0) {
    return chomp === "+" ? "\n".repeat(Math.max(0, hasFinalBreak ? trailing : trailing - 1)) : "";
  }

  let text = "";
  if (style === "|") {
    text = body.map((line) => line ?? "").join("\n");
  } else {
    let previous = null;
    let empties = 0;
    let started = false;
    for (const line of body) {
      if (line === null) {
        empties += 1;
        continue;
      }
      if (!started) {
        text += "\n".repeat(empties);
        started = true;
      } else {
        const bothPlain = !/^[ \t]/.test(previous) && !/^[ \t]/.test(line);
        if (empties === 0) text += bothPlain ? " " : "\n";
        else text += "\n".repeat(bothPlain ? empties : empties + 1);
      }
      text += line;
      previous = line;
      empties = 0;
    }
  }
  if (chomp === "-") return text;
  if (chomp === "+") return `${text}${"\n".repeat(breaksAfter)}`;
  return breaksAfter > 0 ? `${text}\n` : text;
}

const YAML_DOUBLE_QUOTED_ESCAPES = Object.freeze({
  0: "\0",
  a: "\x07",
  b: "\b",
  t: "\t",
  "\t": "\t",
  n: "\n",
  v: "\v",
  f: "\f",
  r: "\r",
  e: "\x1b",
  " ": " ",
  '"': '"',
  "/": "/",
  "\\": "\\",
  N: "\u0085",
  _: "\u00a0",
  L: "\u2028",
  P: "\u2029",
});

function decodeDoubleQuoted(body) {
  return body.replace(/\\(x[0-9A-Fa-f]{2}|u[0-9A-Fa-f]{4}|U[0-9A-Fa-f]{8}|[\s\S])/g, (match, escape) => {
    if (escape.length > 1) return String.fromCodePoint(Number.parseInt(escape.slice(1), 16));
    if (Object.hasOwn(YAML_DOUBLE_QUOTED_ESCAPES, escape)) return YAML_DOUBLE_QUOTED_ESCAPES[escape];
    throw new Error(`unparseable workflow value: unsupported escape \\${escape}`);
  });
}

function yamlScalar(value) {
  const raw = String(value ?? "").trim();
  if (isBlockIndicator(raw)) {
    throw new Error(
      `unparseable workflow value: block scalar "${raw}" is only supported for run, if and with entries`,
    );
  }
  if (raw.startsWith('"')) {
    const quoted = raw.match(/^"((?:[^"\\]|\\.)*)"\s*(?:#.*)?$/);
    if (!quoted) throw new Error(`unparseable workflow value: ${raw}`);
    return decodeDoubleQuoted(quoted[1]);
  }
  if (raw.startsWith("'")) {
    const quoted = raw.match(/^'((?:[^']|'')*)'\s*(?:#.*)?$/);
    if (!quoted) throw new Error(`unparseable workflow value: ${raw}`);
    return quoted[1].replace(/''/g, "'");
  }
  return stripPlainComment(raw).trim();
}
function yamlInlineList(value) {
  const scalar = yamlScalar(value);
  if (!scalar) return [];
  if (scalar.startsWith("[") && scalar.endsWith("]")) {
    return scalar
      .slice(1, -1)
      .split(",")
      .map(yamlScalar)
      .filter(Boolean);
  }
  return [scalar];
}

/**
 * Strip comments and string literals from JS/TS/Go/Python test files so
 * modifier and assertion detection inspects actual code tokens rather than
 * comments or test fixture strings. Template expressions `${...}` remain visible.
 */
// Mapping keys may be plain or quoted in YAML (`if:`, `"if":`, `'if':` are the
// same key). Every key-position regex below accepts all three spellings, and
// lines in the job/step structure that fit none of the supported shapes throw
// instead of being skipped, so an equivalent spelling can never hide a field.
const YAML_KEY_SOURCE = String.raw`(?:([A-Za-z0-9_-]+)|"([A-Za-z0-9_-]+)"|'([A-Za-z0-9_-]+)')`;

function keyLinePattern(prefix) {
  return new RegExp(`^${prefix}${YAML_KEY_SOURCE}:[ \\t]*(.*)$`);
}

function matchKeyLine(pattern, line) {
  const match = trimTrailingBlanks(line).match(pattern);
  if (!match) return null;
  return [match[1] ?? match[2] ?? match[3], match[4] ?? ""];
}

const TOP_KEY_LINE = keyLinePattern("");
const KEY_LINE_2 = keyLinePattern(" {2}");
const KEY_LINE_4 = keyLinePattern(" {4}");
const KEY_LINE_6 = keyLinePattern(" {6}");
const KEY_LINE_8 = keyLinePattern(" {8}");
const KEY_LINE_10 = keyLinePattern(" {10}");
const STEP_START_LINE = keyLinePattern(String.raw` {6}-\s*`);

function unparseableWorkflowLine(index, line, where) {
  return new Error(
    `unparseable workflow ${where} at line ${index + 1}: ${line.trim()} (only plain or quoted scalar keys are supported)`,
  );
}

export function stripCommentsAndStrings(source, path = "") {
  const text = String(source ?? "");
  if (path.endsWith(".py")) {
    return text
      .split(/\r?\n/)
      .map((line) => line.replace(/#.*$/, ""))
      .join("\n")
      .replace(/"""[\s\S]*?"""|'''[\s\S]*?'''|"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'/g, '""');
  }

  let out = "";
  let i = 0;
  const stack = [];
  while (i < text.length) {
    const ch = text[i];
    const next = text[i + 1];
    const mode = stack.at(-1) ?? "code";

    if (mode === "code" || mode === "template_expr") {
      if (ch === "/" && next === "/") {
        while (i < text.length && text[i] !== "\n") i += 1;
        continue;
      }
      if (ch === "/" && next === "*") {
        i += 2;
        while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) {
          if (text[i] === "\n") out += "\n";
          i += 1;
        }
        i += 2;
        continue;
      }
      if (ch === "'" || ch === '"') {
        out += '""';
        const quote = ch;
        i += 1;
        while (i < text.length && text[i] !== quote) {
          if (text[i] === "\\") i += 1;
          if (text[i] === "\n") out += "\n";
          i += 1;
        }
        i += 1;
        continue;
      }
      if (ch === "`") {
        out += "``";
        if (path.endsWith(".go")) {
          i += 1;
          while (i < text.length && text[i] !== "`") {
            if (text[i] === "\n") out += "\n";
            i += 1;
          }
          i += 1;
          continue;
        }
        stack.push("template");
        i += 1;
        continue;
      }
      if (mode === "template_expr") {
        if (ch === "{") {
          stack.push("template_expr");
        } else if (ch === "}") {
          stack.pop();
          i += 1;
          continue;
        }
      }
      out += ch;
      i += 1;
      continue;
    }

    if (mode === "template") {
      if (ch === "\\") {
        i += 2;
        continue;
      }
      if (ch === "$" && next === "{") {
        out += " ";
        stack.push("template_expr");
        i += 2;
        continue;
      }
      if (ch === "`") {
        stack.pop();
        i += 1;
        continue;
      }
      if (ch === "\n") out += "\n";
      i += 1;
    }
  }
  return out;
}

const MODIFIER_PATTERNS = Object.freeze([
  [".skip", /\.\s*skip\s*(?:\(|\.|``)/g],
  [".only", /\.\s*only\s*(?:\(|\.|``)/g],
  ["skipIf", /(?:\.\s*skipIf|\bskipIf)\s*\(/g],
  ["fixme", /\.\s*fixme\s*\(/g],
  ["x-disabled", /\b(?:xit|xdescribe|xtest)\s*\(/g],
  ["f-focused", /\b(?:fit|fdescribe)\s*\(/g],
  ["py-skip", /(?:@(?:unittest|pytest\.mark)\.skip(?:If|Unless)?\b|\bskipTest\s*\()/g],
]);

function countModifiers(source, path) {
  const stripped = stripCommentsAndStrings(source, path);
  const counts = new Map();
  for (const [label, regex] of MODIFIER_PATTERNS) {
    const matches = stripped.match(regex);
    counts.set(label, matches ? matches.length : 0);
  }
  return counts;
}

export function countAssertions(source, path = "") {
  const stripped = stripCommentsAndStrings(source, path);
  if (path.endsWith(".py")) {
    const matches = stripped.match(
      /\bself\.assert[A-Za-z0-9_]*\s*\(|\bpytest\.raises\s*\(|\bassert\b/g,
    );
    return matches ? matches.length : 0;
  }
  if (path.endsWith(".go")) {
    const matches = stripped.match(
      /\b(?:t|b)\s*\.\s*(?:Fatal|Fatalf|Error|Errorf|Fail|FailNow)\s*\(|\b(?:assert|require)\s*\.\s*[A-Za-z0-9_]+\s*\(/g,
    );
    return matches ? matches.length : 0;
  }
  const matches = stripped.match(
    /\bexpect(?:\s*\.\s*(?:soft|poll))?\s*\(|\bassert\s*(?:\(|\.\s*[A-Za-z_$][A-Za-z0-9_$]*\s*\()/g,
  );
  return matches ? matches.length : 0;
}

export function isTestFilePath(path) {
  return TEST_FILE_PATTERN.test(path);
}

export function detectTestChanges(path, oldSource, newSource) {
  if (!isTestFilePath(path)) return [];
  if (newSource === null || newSource === undefined) {
    return ["test file deleted"];
  }
  const before = countModifiers(oldSource ?? "", path);
  const after = countModifiers(newSource, path);
  const findings = [];
  for (const [label, newCount] of after.entries()) {
    const oldCount = before.get(label) ?? 0;
    if (newCount > oldCount) {
      findings.push(`new test modifier ${label} (${oldCount} -> ${newCount})`);
    }
  }
  return findings;
}

export function detectTestAdvisories(path, oldSource, newSource) {
  if (!isTestFilePath(path)) return [];
  if (
    oldSource === null ||
    oldSource === undefined ||
    newSource === null ||
    newSource === undefined
  ) {
    return [];
  }
  const beforeCount = countAssertions(oldSource, path);
  const afterCount = countAssertions(newSource, path);
  if (afterCount < beforeCount) {
    return [`net assertion count decreased (${beforeCount} -> ${afterCount})`];
  }
  return [];
}

function isApprovedAggregatorUpgrade(oldCond, newCond) {
  return oldCond === "${{ !cancelled() }}" && newCond === "${{ always() }}";
}

function isApprovedDbScopeHardening(jobId, oldCond, newCond) {
  return (
    (jobId === "db-tests-service" ||
      jobId === "db-tests-isolated" ||
      jobId === "postgres-migration-smoke") &&
    oldCond === "${{ !cancelled() && needs.renderer-visual-scope.outputs.run_db_tests == 'true' }}" &&
    newCond === "${{ !cancelled() && needs.renderer-visual-scope.outputs.run_db_tests != 'false' }}"
  );
}

export function detectPolicyChanges(before, after) {
  if (!before || typeof before !== "object") return [];
  if (!after || typeof after !== "object") {
    return ["required-contexts.json deleted or invalid"];
  }
  const findings = [];
  const afterRequired = new Set(after.required_contexts ?? []);
  for (const name of before.required_contexts ?? []) {
    if (!afterRequired.has(name)) {
      findings.push(`required context removed: ${name}`);
    }
  }

  const afterImpls = new Map(
    (after.context_implementations ?? []).map((item) => [item.name, item]),
  );
  for (const prior of before.context_implementations ?? []) {
    const next = afterImpls.get(prior.name);
    if (!next) {
      findings.push(`context implementation removed: ${prior.name}`);
      continue;
    }
    for (const key of ["event", "workflow"]) {
      if ((prior[key] ?? null) !== (next[key] ?? null)) {
        findings.push(`${prior.name} changed ${key}`);
      }
    }
    const oldIf = prior.allowed_job_if ?? null;
    const newIf = next.allowed_job_if ?? null;
    if (oldIf !== newIf && !isApprovedAggregatorUpgrade(oldIf, newIf)) {
      findings.push(`${prior.name} changed allowed_job_if (${oldIf} -> ${newIf})`);
    }
    const nextNeeds = new Set(next.allowed_internal_needs ?? []);
    for (const dep of prior.allowed_internal_needs ?? []) {
      if (!nextNeeds.has(dep)) {
        findings.push(`${prior.name} removed internal need: ${dep}`);
      }
    }
  }

  const nextPatterns = new Set(
    after.codeowner_requirements?.terminal_patterns ?? [],
  );
  for (const pattern of before.codeowner_requirements?.terminal_patterns ?? []) {
    if (!nextPatterns.has(pattern)) {
      findings.push(`CODEOWNERS terminal pattern removed: ${pattern}`);
    }
  }

  const oldRuleset = before.external_ruleset_requirements;
  const newRuleset = after.external_ruleset_requirements;
  if (oldRuleset && typeof oldRuleset === "object") {
    if (
      !newRuleset ||
      typeof newRuleset !== "object" ||
      (oldRuleset.dismiss_stale_reviews === true &&
        newRuleset.dismiss_stale_reviews !== true) ||
      (oldRuleset.require_conversation_resolution === true &&
        newRuleset.require_conversation_resolution !== true) ||
      (oldRuleset.allow_force_push === false &&
        newRuleset.allow_force_push !== false) ||
      (oldRuleset.allow_deletion === false &&
        newRuleset.allow_deletion !== false) ||
      Number(newRuleset.required_approving_reviews ?? -1) <
        Number(oldRuleset.required_approving_reviews ?? 0) ||
      (oldRuleset.require_code_owner_review === true &&
        newRuleset.require_code_owner_review !== true)
    ) {
      findings.push("external_ruleset_requirements weakened");
    }
  }

  return findings;
}

// The detector reads workflows with a line parser, so it first proves that the
// file stays inside the YAML subset that parser reads completely: block
// mappings and sequences nested by exactly two spaces, single-line plain or
// quoted scalars, single-line flow sequences, block scalars (`|`, `>` with
// optional chomping/indent indicators and a trailing comment) and comments.
// Anything else (multi-line plain or quoted scalars, other child
// indentation, compact sequences, flow mappings, anchors, aliases, tags,
// merge or explicit keys, spaces before a key's colon, tab indentation,
// multiple documents) throws before any field is compared.
const VALIDATOR_KEY_LINE =
  /^(?:[A-Za-z0-9_][A-Za-z0-9_.-]*|"[A-Za-z0-9_.-]+"|'[A-Za-z0-9_.-]+'):(?:$|[ \t]+(.*)$)/;

function classifyYamlValue(value, fail) {
  const v = String(value ?? "").trim();
  if (v === "" || v.startsWith("#")) return "empty";
  if (isBlockIndicator(v)) return "block";
  if (/^\{\s*\}(?:\s+#.*)?$/.test(v)) return "scalar"; // empty mapping, e.g. `permissions: {}`
  if (v.startsWith("[")) {
    const flow = v.match(/^\[([^[\]{}]*)\](?:\s+#.*)?$/);
    if (!flow) throw fail("unsupported flow sequence");
    const items = flow[1].split(",");
    items.forEach((item, index) => {
      const trimmed = item.trim();
      if (trimmed === "" && index === items.length - 1) return;
      if (
        trimmed === "" ||
        !(/^"(?:[^"\\]|\\.)*"$/.test(trimmed) || /^'(?:[^']|'')*'$/.test(trimmed) ||
          (!/^["'&*!{|>%@`#]/.test(trimmed) && !/^[-?:](?:\s|$)/.test(trimmed) && !/:\s|:$/.test(trimmed)))
      ) {
        throw fail("flow sequence items must be single-line scalars without commas inside quotes");
      }
    });
    return "scalar";
  }
  if (v.startsWith('"')) {
    if (/^"(?:[^"\\]|\\.)*"(?:\s+#.*)?$/.test(v)) return "scalar";
    throw fail("multi-line or malformed double-quoted scalar");
  }
  if (v.startsWith("'")) {
    if (/^'(?:[^']|'')*'(?:\s+#.*)?$/.test(v)) return "scalar";
    throw fail("multi-line or malformed single-quoted scalar");
  }
  if (/^[&*!{|>%@`]/.test(v) || /^[-?:](?:\s|$)/.test(v)) {
    throw fail("anchor, alias, tag, flow mapping or indicator at value start");
  }
  const commentAt = v.search(/[ \t]#/);
  const plain = commentAt === -1 ? v : v.slice(0, commentAt);
  if (/:\s/.test(plain) || plain.endsWith(":")) {
    throw fail("mapping indicator inside a plain scalar");
  }
  return "scalar";
}

export function assertSupportedWorkflowYaml(text) {
  const lines = String(text ?? "").split(/\r?\n/);
  const levels = [0];
  let pendingChildOf = null; // key indent after `key:` with an empty value
  let scalarKeyIndent = null; // key indent after a single-line scalar value
  let blockOwnerIndent = null; // key indent owning an open block scalar
  let sawContent = false;
  let ended = false;

  for (let i = 0; i < lines.length; i += 1) {
    const line = trimTrailingBlanks(lines[i]);
    const fail = (reason) =>
      new Error(`unparseable workflow YAML at line ${i + 1}: ${reason}: ${line.trim()}`);
    if (blockOwnerIndent !== null) {
      const lead = line.match(/^ */)[0].length;
      if (line === "" || lead > blockOwnerIndent) continue;
      blockOwnerIndent = null;
    }
    if (line === "" || /^\s*#/.test(line)) continue;
    if (/^[ ]*\t/.test(line)) throw fail("tab indentation");
    if (ended) throw fail("content after document end marker");
    if (line === "---") {
      if (sawContent) throw fail("multiple YAML documents");
      continue;
    }
    if (line === "...") {
      ended = true;
      continue;
    }
    sawContent = true;

    const indent = line.match(/^ */)[0].length;
    const body = line.slice(indent);
    const isItem = body === "-" || body.startsWith("- ");
    if (pendingChildOf !== null) {
      if (indent === pendingChildOf + 2) {
        levels.push(indent);
      } else if (indent > pendingChildOf) {
        throw fail("child indentation must be exactly two spaces deeper");
      } else if (indent === pendingChildOf && isItem) {
        throw fail("compact sequence at its parent key's indentation");
      }
    } else if (scalarKeyIndent !== null && indent > scalarKeyIndent) {
      throw fail("continuation of a multi-line scalar");
    }
    pendingChildOf = null;
    scalarKeyIndent = null;
    while (levels.length > 1 && levels.at(-1) > indent) levels.pop();
    if (levels.at(-1) !== indent) throw fail("indentation does not match an open level");

    let content = body;
    let keyIndent = indent;
    if (isItem) {
      if (body === "-" || body.startsWith("-  ")) {
        throw fail("sequence item must have its content after a single space");
      }
      content = body.slice(2);
      keyIndent = indent + 2;
    }
    const keyMatch = content.match(VALIDATOR_KEY_LINE);
    if (keyMatch) {
      const kind = classifyYamlValue(keyMatch[1] ?? "", fail);
      if (isItem) levels.push(keyIndent);
      if (kind === "empty") pendingChildOf = keyIndent;
      else if (kind === "block") blockOwnerIndent = keyIndent;
      else scalarKeyIndent = keyIndent;
      continue;
    }
    if (isItem) {
      if (classifyYamlValue(content, fail) !== "scalar") {
        throw fail("sequence item must be a single-line scalar or a mapping");
      }
      scalarKeyIndent = indent;
      continue;
    }
    throw fail("not a supported key line or sequence item");
  }
}

function parseTopLevelSurface(lines, endIndex) {
  const surface = {
    triggers: new Map(),
    hasTopPermissions: false,
    topPermissionsScalar: null,
    topPermissions: new Map(),
    concurrencyGroup: null,
    concurrencyCancelInProgress: null,
    defaultRunShell: null,
  };

  let section = null; // "on" | "permissions" | "concurrency" | "defaults"
  let inDefaultsRun = false;
  let currentTrigger = null;
  let triggerListKey = null; // "types" | "branches"

  for (let i = 0; i < endIndex; i += 1) {
    const line = lines[i];
    if (/^\s*(?:#.*)?$/.test(line)) continue;

    const topMatch = matchKeyLine(TOP_KEY_LINE, line);
    if (topMatch) {
      const [key, rawVal] = topMatch;
      currentTrigger = null;
      triggerListKey = null;
      inDefaultsRun = false;
      if (key === "on") {
        section = "on";
        const scalar = yamlScalar(rawVal);
        if (scalar) {
          for (const ev of yamlInlineList(scalar)) {
            surface.triggers.set(ev, {
              types: null,
              branches: null,
              hasPathOrIgnoreFilter: false,
            });
          }
        }
      } else if (key === "permissions") {
        surface.hasTopPermissions = true;
        const scalar = yamlScalar(rawVal);
        if (scalar) {
          surface.topPermissionsScalar = /^\{\s*\}$/.test(scalar) ? "{}" : scalar;
          section = null;
        } else {
          section = "permissions";
        }
      } else if (key === "concurrency") {
        section = "concurrency";
      } else if (key === "defaults") {
        section = "defaults";
      } else {
        section = null;
      }
      continue;
    }
    if (!/^\s/.test(line)) {
      section = null;
      currentTrigger = null;
      triggerListKey = null;
      inDefaultsRun = false;
      continue;
    }

    if (section === "defaults") {
      const defProp = matchKeyLine(KEY_LINE_2, line);
      if (defProp) {
        inDefaultsRun = defProp[0] === "run";
        continue;
      }
      if (inDefaultsRun) {
        const shellMatch = matchKeyLine(KEY_LINE_4, line);
        if (shellMatch && shellMatch[0] === "shell") {
          surface.defaultRunShell = yamlScalar(shellMatch[1]);
        }
      }
      continue;
    }

    if (section === "permissions") {
      const permMatch = matchKeyLine(KEY_LINE_2, line);
      if (permMatch) {
        surface.topPermissions.set(permMatch[0], yamlScalar(permMatch[1]));
      }
      continue;
    }

    if (section === "concurrency") {
      const concMatch = matchKeyLine(KEY_LINE_2, line);
      if (concMatch) {
        if (concMatch[0] === "group") {
          surface.concurrencyGroup = yamlScalar(concMatch[1]);
        } else if (concMatch[0] === "cancel-in-progress") {
          surface.concurrencyCancelInProgress = yamlScalar(concMatch[1]);
        }
      }
      continue;
    }

    if (section === "on") {
      const evMatch = matchKeyLine(KEY_LINE_2, line);
      if (evMatch) {
        triggerListKey = null;
        currentTrigger = {
          types: null,
          branches: null,
          hasPathOrIgnoreFilter: false,
        };
        surface.triggers.set(evMatch[0], currentTrigger);
        continue;
      }
      if (!currentTrigger) continue;
      const subProp = matchKeyLine(KEY_LINE_4, line);
      if (subProp) {
        const [subKey, rawVal] = subProp;
        triggerListKey = null;
        if (
          subKey === "paths" ||
          subKey === "paths-ignore" ||
          subKey === "branches-ignore" ||
          subKey === "tags-ignore"
        ) {
          currentTrigger.hasPathOrIgnoreFilter = true;
        } else if (subKey === "types" || subKey === "branches") {
          if (yamlScalar(rawVal) !== "") {
            currentTrigger[subKey] = yamlInlineList(rawVal);
          } else {
            currentTrigger[subKey] = [];
            triggerListKey = subKey;
          }
        }
        continue;
      }
      if (triggerListKey) {
        const itemMatch = trimTrailingBlanks(line).match(/^ {6}-[ \t]*(.+)$/);
        if (itemMatch) {
          currentTrigger[triggerListKey].push(yamlScalar(itemMatch[1]));
        }
      }
    }
  }
  return surface;
}

const YAML_ORACLE_SCRIPT = [
  "import json, re, sys, yaml",
  "class UniqueLoader(yaml.BaseLoader):",
  "    pass",
  "def construct_mapping(loader, node):",
  "    seen = set()",
  "    for key_node, _ in node.value:",
  "        if not isinstance(key_node, yaml.ScalarNode):",
  "            raise yaml.constructor.ConstructorError(None, None, 'non-scalar mapping key', key_node.start_mark)",
  "        key = loader.construct_scalar(key_node)",
  "        if key in seen:",
  "            raise yaml.constructor.ConstructorError(None, None, 'duplicate mapping key %r' % key, key_node.start_mark)",
  "        seen.add(key)",
  "    return yaml.BaseLoader.construct_mapping(loader, node, deep=True)",
  "UniqueLoader.add_constructor(yaml.resolver.BaseResolver.DEFAULT_MAPPING_TAG, construct_mapping)",
  "class TypedLoader(UniqueLoader):",
  "    bool_values = yaml.constructor.SafeConstructor.bool_values",
  "for tag, pattern, first in [",
  "    ('bool', r'(?:true|True|TRUE|false|False|FALSE)\\Z', 'tTfF'),",
  "    ('null', r'(?:null|Null|NULL|~)?\\Z', 'nN~'),",
  "    ('int', r'[+-]?(?:[0-9]+|0o[0-7]+|0x[0-9a-fA-F]+)\\Z', '+-0123456789'),",
  "    ('float', r'[+-]?(?:[0-9]+(?:\\.[0-9]*)?|\\.[0-9]+)(?:[eE][+-]?[0-9]+)?\\Z', '+-0123456789.'),",
  "]:",
  "    uri = 'tag:yaml.org,2002:' + tag",
  "    TypedLoader.add_implicit_resolver(uri, re.compile(pattern), list(first))",
  "    constructor = getattr(yaml.constructor.SafeConstructor, 'construct_yaml_' + tag)",
  "    if tag == 'int':",
  "        constructor = lambda loader, node: int(node.value, 0 if node.value.lstrip('+-').startswith(('0x', '0o')) else 10)",
  "    if tag == 'float':",
  "        constructor = lambda loader, node: float(node.value)",
  "    TypedLoader.add_constructor(uri, constructor)",
  "loader = TypedLoader if sys.argv[1] == 'typed' else UniqueLoader",
  "result = []",
  "for text in json.load(sys.stdin):",
  "    try:",
  "        result.append({'ok': True, 'doc': yaml.load(text, Loader=loader)})",
  "    except Exception as error:",
  "        result.append({'ok': False, 'error': ('%s: %s' % (type(error).__name__, error))[:400]})",
  "json.dump(result, sys.stdout)",
].join("\n");

const yamlOracleCache = new Map();

function loadWithYamlOracle(text, typed) {
  const key = `${typed ? "typed" : "plain"}\0${text}`;
  if (!yamlOracleCache.has(key)) {
    let output;
    try {
      output = execFileSync("/usr/bin/python3", ["-I", "-c", YAML_ORACLE_SCRIPT, typed ? "typed" : "plain"], {
        input: JSON.stringify([text]),
        env: { PATH: "/usr/bin:/bin" },
        encoding: "utf8",
        maxBuffer: 256 * 1024 * 1024,
      });
    } catch (error) {
      const stderr = String(error.stderr ?? "").trim().split("\n").at(-1) ?? "";
      throw new Error(
        `unparseable workflow: YAML cross-check needs /usr/bin/python3 with PyYAML (${stderr || String(error.message).split("\n")[0]})`,
      );
    }
    let parsed;
    try {
      parsed = JSON.parse(output);
    } catch {
      throw new Error("unparseable workflow: YAML cross-check returned malformed output");
    }
    if (!Array.isArray(parsed) || parsed.length !== 1 || typeof parsed[0]?.ok !== "boolean") {
      throw new Error("unparseable workflow: YAML cross-check returned malformed output");
    }
    yamlOracleCache.set(key, parsed[0]);
  }
  return yamlOracleCache.get(key);
}

export function workflowCrossCheckDiffs(surface, doc) {
  const diffs = [];
  const str = (value) => (value === undefined || value === null ? null : value);
  const list = (value) =>
    value === undefined || value === null ? [] : Array.isArray(value) ? value : [value];
  const mapObject = (map) => Object.fromEntries(map ?? new Map());
  const same = (label, actual, expected) => {
    if (JSON.stringify(actual) !== JSON.stringify(expected)) {
      diffs.push(`${label}: parser=${JSON.stringify(actual)} yaml=${JSON.stringify(expected)}`);
    }
  };
  const isMapping = (value) => value !== null && typeof value === "object" && !Array.isArray(value);
  // BaseLoader reads an empty value (`workflow_dispatch:`, `env:`) as "".
  const orEmpty = (value) => (value === undefined || value === null || value === "" ? {} : value);
  const permissionsOf = (scalar, map, value, label) => {
    if (isMapping(value) && Object.keys(value).length === 0) {
      // `permissions: {}` is kept as the scalar "{}" so that it stays
      // distinguishable from an absent permissions block.
      same(`${label} permissions`, [scalar, mapObject(map)], ["{}", {}]);
    } else if (isMapping(value)) {
      same(`${label} permissions`, mapObject(map), value);
      same(`${label} permissions scalar`, scalar, null);
    } else {
      same(`${label} permissions`, [scalar, mapObject(map)], [str(value), {}]);
    }
  };
  if (doc === null || doc === undefined) {
    if (surface.jobs.size > 0) diffs.push("document is empty but jobs were parsed");
    return diffs;
  }
  if (!isMapping(doc)) return ["workflow document is not a mapping"];

  same("jobs key present", surface.hasJobsKey, doc.jobs !== undefined);
  same("workflow permissions present", surface.hasTopPermissions, doc.permissions !== undefined);
  const on = doc.on;
  if (on === undefined) {
    same("on events", [...surface.triggers.keys()], []);
  } else {
    const events = typeof on === "string" ? [on] : Array.isArray(on) ? on : Object.keys(on ?? {});
    same("on events", [...surface.triggers.keys()], events);
    if (isMapping(on)) {
      for (const [event, config] of Object.entries(on)) {
        const trigger = surface.triggers.get(event);
        if (!trigger) continue;
        const cfg = isMapping(config) ? config : {};
        if (!isMapping(config) && !Array.isArray(config) && config !== "" && config !== null) {
          diffs.push(`on.${event} is neither empty, a mapping nor a sequence`);
        }
        same(`on.${event}.types`, trigger.types, cfg.types === undefined ? null : list(cfg.types));
        same(`on.${event}.branches`, trigger.branches, cfg.branches === undefined ? null : list(cfg.branches));
        same(
          `on.${event} filters`,
          trigger.hasPathOrIgnoreFilter,
          ["paths", "paths-ignore", "branches-ignore", "tags-ignore"].some((key) => key in cfg),
        );
      }
    }
  }
  if (doc.permissions !== undefined) {
    permissionsOf(surface.topPermissionsScalar, surface.topPermissions, doc.permissions, "workflow");
  } else {
    same("workflow permissions", [surface.topPermissionsScalar, mapObject(surface.topPermissions)], [null, {}]);
  }
  if (doc.concurrency === undefined) {
    same("concurrency", [surface.concurrencyGroup, surface.concurrencyCancelInProgress], [null, null]);
  } else {
    if (!isMapping(doc.concurrency)) diffs.push("workflow concurrency is not a mapping");
    same("concurrency.group", surface.concurrencyGroup, str(doc.concurrency?.group));
    same("concurrency.cancel-in-progress", surface.concurrencyCancelInProgress, str(doc.concurrency?.["cancel-in-progress"]));
  }
  same("defaults.run.shell", surface.defaultRunShell, str(doc.defaults?.run?.shell));

  if (doc.jobs !== undefined && !isMapping(orEmpty(doc.jobs))) diffs.push("jobs is not a mapping");
  const jobs = isMapping(doc.jobs) ? doc.jobs : {};
  same("job ids", [...surface.jobs.keys()], Object.keys(jobs));
  for (const [id, job] of Object.entries(jobs)) {
    const parsed = surface.jobs.get(id);
    if (!parsed) continue;
    if (!isMapping(job)) {
      diffs.push(`job ${id} is not a mapping`);
      continue;
    }
    same(`${id}.name`, parsed.name, str(job.name));
    same(`${id}.if`, parsed.ifCondition, str(job.if));
    same(`${id}.needs`, parsed.needs, list(job.needs));
    same(`${id}.continue-on-error`, parsed.continueOnError, str(job["continue-on-error"]));
    same(
      `${id}.timeout-minutes`,
      parsed.timeoutMinutes === null ? null : String(parsed.timeoutMinutes),
      str(job["timeout-minutes"]),
    );
    same(`${id}.env`, mapObject(parsed.env), orEmpty(job.env));
    if (job.permissions !== undefined) {
      permissionsOf(parsed.permissionsScalar, parsed.permissions, job.permissions, id);
    } else {
      same(`${id}.permissions`, [parsed.permissionsScalar, mapObject(parsed.permissions)], [null, {}]);
    }
    same(`${id}.defaults.run.shell`, parsed.defaultRunShell, str(job.defaults?.run?.shell));
    same(`${id}.strategy.fail-fast`, parsed.failFast, str(job.strategy?.["fail-fast"]));
    const matrix = job.strategy?.matrix;
    same(`${id}.matrix.shard`, parsed.matrixShards, matrix?.shard === undefined ? null : list(matrix.shard));
    same(`${id}.matrix.exclude`, parsed.hasMatrixExclude, isMapping(matrix) && "exclude" in matrix);
    const steps = job.steps === undefined || job.steps === "" ? [] : job.steps;
    if (!Array.isArray(steps)) {
      diffs.push(`${id}.steps is not a sequence`);
      continue;
    }
    same(`${id}.steps.length`, parsed.steps.length, steps.length);
    steps.forEach((step, index) => {
      const ps = parsed.steps[index];
      if (!ps) return;
      if (!isMapping(step)) {
        diffs.push(`${id}[${index}] is not a mapping`);
        return;
      }
      same(`${id}[${index}].name`, ps.name, str(step.name));
      same(`${id}[${index}].uses`, ps.uses, str(step.uses));
      same(`${id}[${index}].if`, ps.ifCondition, str(step.if));
      same(`${id}[${index}].shell`, ps.shell, str(step.shell));
      same(`${id}[${index}].continue-on-error`, ps.continueOnError, str(step["continue-on-error"]));
      same(`${id}[${index}].run`, ps.run, step.run === undefined ? "" : step.run);
      same(`${id}[${index}].env`, mapObject(ps.env), orEmpty(step.env));
      same(`${id}[${index}].with`, mapObject(ps.withArgs), orEmpty(step.with));
    });
  }
  return diffs;
}

export function readWorkflowYaml(text, { typed = false } = {}) {
  const oracle = loadWithYamlOracle(text, typed);
  if (!oracle.ok) {
    throw new Error(`unparseable workflow: PyYAML rejected the workflow (${oracle.error})`);
  }
  return oracle.doc;
}

function assertWorkflowSurfaceMatchesYaml(doc, surface) {
  const diffs = workflowCrossCheckDiffs(surface, doc);
  if (diffs.length > 0) {
    throw new Error(
      `unparseable workflow: line parser disagrees with PyYAML on ${diffs.length} field(s): ${diffs.slice(0, 5).join("; ")}`,
    );
  }
}

export function parseWorkflowSurface(text) {
  const surface = parseWorkflowSurfaceUnchecked(text);
  const doc = readWorkflowYaml(String(text ?? ""));
  assertWorkflowSurfaceMatchesYaml(doc, surface);
  // The oracle owns these fields. Keep the existing independent checks for
  // fields the line parser already reads.
  surface.env = doc?.env ?? null;
  surface.defaultsRun = doc?.defaults?.run ?? null;
  for (const [id, job] of surface.jobs) {
    const yamlJob = doc.jobs[id];
    job.defaultsRun = yamlJob.defaults?.run ?? null;
    job.outputs = yamlJob.outputs ?? null;
    job.steps.forEach((step, index) => {
      const yamlStep = yamlJob.steps[index];
      step.id = yamlStep.id ?? null;
      step.workingDirectory = yamlStep["working-directory"] ?? null;
    });
  }
  return surface;
}

function parseWorkflowSurfaceUnchecked(text) {
  assertSupportedWorkflowYaml(text);
  const lines = String(text ?? "").split(/\r?\n/);
  // A final newline terminates the last line; it does not start an empty one.
  if (lines.length > 1 && lines.at(-1) === "") lines.pop();
  const jobs = new Map();
  const jobsIndex = lines.findIndex((line) =>
    /^(?:jobs|"jobs"|'jobs'):\s*(?:\{\s*\}\s*)?(?:#.*)?$/.test(line),
  );
  // Top-level keys may appear before or after `jobs:`; read both regions.
  let jobsEnd = lines.length;
  if (jobsIndex >= 0) {
    const next = lines.findIndex(
      (line, index) => index > jobsIndex && line !== "" && !/^\s/.test(line) && !line.startsWith("#"),
    );
    if (next !== -1) jobsEnd = next;
  }
  const topLines =
    jobsIndex >= 0 ? [...lines.slice(0, jobsIndex), ...lines.slice(jobsEnd)] : lines;
  const top = parseTopLevelSurface(topLines, topLines.length);
  if (jobsIndex < 0) return { ...top, hasJobsKey: false, jobs };

  let currentJob = null;
  let mode = null; // "needs" | "job_env" | "job_permissions" | "job_defaults" | "strategy" | "steps"
  let inJobDefaultsRun = false;
  let inMatrix = false;
  let matrixShardList = false;
  let currentStep = null;
  let stepBlockKey = null; // "env" | "with" mapping under the current step
  // Open block scalar (`run`, `if`, a `with` entry, a job `if`): its content
  // lines, the owning key's indentation and where to store the rendered value.
  let scalarBlock = null;
  const endsWithNewline = /\n$/.test(String(text ?? ""));
  const closeScalarBlock = (hasFinalBreak = true) => {
    if (!scalarBlock) return;
    const { indicator, lines: blockLines, where, apply } = scalarBlock;
    scalarBlock = null;
    apply(renderBlockScalar(indicator, blockLines, where, hasFinalBreak));
  };
  const startScalarBlock = (ownerIndent, indicator, where, apply) => {
    closeScalarBlock();
    renderBlockScalar(indicator, [], where); // rejects unsupported headers early
    scalarBlock = { ownerIndent, indicator, where, lines: [], apply };
  };

  const flushStep = () => {
    if (currentJob && currentStep) {
      currentJob.steps.push(currentStep);
      currentStep = null;
      stepBlockKey = null;
    }
  };

  for (let i = jobsIndex + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line && !/^\s/.test(line) && !line.startsWith("#")) {
      closeScalarBlock();
      break;
    }
    // Every line indented deeper than the owning key, and every blank line,
    // belongs to an open block scalar; `#` lines there are content (shell
    // comments, heredoc text), not YAML comments.
    if (scalarBlock) {
      if (line.trim() === "" || line.match(/^ */)[0].length > scalarBlock.ownerIndent) {
        scalarBlock.lines.push(line);
        continue;
      }
      closeScalarBlock();
    }
    if (/^\s*(?:#.*)?$/.test(line)) continue;

    const jobKey = /^ {2}\S/.test(line) ? matchKeyLine(KEY_LINE_2, line) : null;
    if (/^ {2}\S/.test(line) && (!jobKey || (jobKey[1] && !jobKey[1].startsWith("#")))) {
      throw unparseableWorkflowLine(i, line, "job id");
    }
    if (jobKey) {
      flushStep();
      currentJob = {
        id: jobKey[0],
        name: null,
        ifCondition: null,
        continueOnError: null,
        timeoutMinutes: null,
        defaultRunShell: null,
        permissionsScalar: null,
        permissions: new Map(),
        failFast: null,
        matrixShards: null,
        hasMatrixExclude: false,
        needs: [],
        env: new Map(),
        steps: [],
      };
      jobs.set(currentJob.id, currentJob);
      mode = null;
      inJobDefaultsRun = false;
      inMatrix = false;
      matrixShardList = false;
      continue;
    }
    if (!currentJob) continue;

    const jobProp = /^ {4}\S/.test(line) ? matchKeyLine(KEY_LINE_4, line) : null;
    if (/^ {4}\S/.test(line) && !jobProp) {
      throw unparseableWorkflowLine(i, line, `job ${currentJob.id} property`);
    }
    if (jobProp) {
      flushStep();
      const [key, rawValue] = jobProp;
      mode = null;
      inJobDefaultsRun = false;
      inMatrix = false;
      matrixShardList = false;
      if (key === "name") {
        currentJob.name = yamlScalar(rawValue);
      } else if (key === "if") {
        if (isBlockIndicator(rawValue)) {
          const job = currentJob;
          startScalarBlock(4, rawValue, `job ${job.id} if`, (value) => {
            job.ifCondition = value;
          });
        } else {
          currentJob.ifCondition = yamlScalar(rawValue);
        }
      } else if (key === "continue-on-error") {
        currentJob.continueOnError = yamlScalar(rawValue);
      } else if (key === "timeout-minutes") {
        const parsedTimeout = Number(yamlScalar(rawValue));
        currentJob.timeoutMinutes = Number.isFinite(parsedTimeout)
          ? parsedTimeout
          : NaN;
      } else if (key === "defaults") {
        mode = "job_defaults";
      } else if (key === "permissions") {
        const scalar = yamlScalar(rawValue);
        if (scalar) {
          currentJob.permissionsScalar = /^\{\s*\}$/.test(scalar) ? "{}" : scalar;
        } else {
          mode = "job_permissions";
        }
      } else if (key === "strategy") {
        mode = "strategy";
      } else if (key === "needs") {
        if (yamlScalar(rawValue) !== "") {
          currentJob.needs = yamlInlineList(rawValue);
        } else {
          mode = "needs";
        }
      } else if (key === "env") {
        mode = "job_env";
      } else if (key === "steps") {
        mode = "steps";
      }
      continue;
    }

    if (mode === "job_defaults") {
      const defProp = matchKeyLine(KEY_LINE_6, line);
      if (defProp) {
        inJobDefaultsRun = defProp[0] === "run";
        continue;
      }
      if (/^ {6}\S/.test(line)) {
        throw unparseableWorkflowLine(i, line, `job ${currentJob.id} defaults`);
      }
      if (inJobDefaultsRun) {
        const shellMatch = matchKeyLine(KEY_LINE_8, line);
        if (shellMatch && shellMatch[0] === "shell") {
          currentJob.defaultRunShell = yamlScalar(shellMatch[1]);
        }
      }
      continue;
    }

    if (mode === "needs") {
      const needItem = trimTrailingBlanks(line).match(/^ {6}-[ \t]*(.+)$/);
      if (needItem) {
        currentJob.needs.push(yamlScalar(needItem[1]));
      }
      continue;
    }

    if (mode === "job_env") {
      const envMatch = matchKeyLine(KEY_LINE_6, line);
      if (envMatch) {
        currentJob.env.set(envMatch[0], yamlScalar(envMatch[1]));
      } else if (/^ {6}\S/.test(line)) {
        throw unparseableWorkflowLine(i, line, `job ${currentJob.id} env`);
      }
      continue;
    }

    if (mode === "job_permissions") {
      const permMatch = matchKeyLine(KEY_LINE_6, line);
      if (permMatch) {
        currentJob.permissions.set(permMatch[0], yamlScalar(permMatch[1]));
      } else if (/^ {6}\S/.test(line)) {
        throw unparseableWorkflowLine(i, line, `job ${currentJob.id} permissions`);
      }
      continue;
    }

    if (mode === "strategy") {
      const stratProp = matchKeyLine(KEY_LINE_6, line);
      if (!stratProp && /^ {6}\S/.test(line)) {
        throw unparseableWorkflowLine(i, line, `job ${currentJob.id} strategy`);
      }
      if (stratProp) {
        const [sKey, sVal] = stratProp;
        matrixShardList = false;
        if (sKey === "fail-fast") {
          currentJob.failFast = yamlScalar(sVal);
          inMatrix = false;
        } else if (sKey === "matrix") {
          inMatrix = true;
        } else {
          inMatrix = false;
        }
        continue;
      }
      if (inMatrix) {
        const matProp = matchKeyLine(KEY_LINE_8, line);
        if (matProp) {
          const [mKey, mVal] = matProp;
          matrixShardList = false;
          if (mKey === "exclude") {
            currentJob.hasMatrixExclude = true;
          } else if (mKey === "shard") {
            if (yamlScalar(mVal) !== "") {
              currentJob.matrixShards = yamlInlineList(mVal);
            } else {
              currentJob.matrixShards = [];
              matrixShardList = true;
            }
          }
          continue;
        }
        if (matrixShardList) {
          const shardItem = trimTrailingBlanks(line).match(/^ {10}-[ \t]*(.+)$/);
          if (shardItem) {
            currentJob.matrixShards.push(yamlScalar(shardItem[1]));
          }
        }
      }
      continue;
    }

    if (mode === "steps") {
      const stepStart = matchKeyLine(STEP_START_LINE, line);
      if (!stepStart && /^ {6}\S/.test(line)) {
        throw unparseableWorkflowLine(i, line, `job ${currentJob.id} step`);
      }
      if (stepStart) {
        flushStep();
        currentStep = {
          name: null,
          uses: null,
          shell: null,
          ifCondition: null,
          continueOnError: null,
          env: new Map(),
          withArgs: new Map(),
          run: "",
        };
        const [key, rawValue] = stepStart;
        const step = currentStep;
        applyStepField(step, key, rawValue, (block) => {
          stepBlockKey = block;
        }, (field, indicator, apply) => {
          startScalarBlock(8, indicator, `job ${currentJob.id} step ${field}`, apply);
        });
        continue;
      }
      if (!currentStep) {
        throw unparseableWorkflowLine(i, line, `job ${currentJob.id} steps`);
      }
      if (stepBlockKey && /^ {10,}\S/.test(line)) {
        if (stepBlockKey === "env") {
          const envEntry = matchKeyLine(KEY_LINE_10, line);
          if (envEntry) {
            currentStep.env.set(envEntry[0], yamlScalar(envEntry[1]));
          } else if (/^ {10}\S/.test(line)) {
            throw unparseableWorkflowLine(i, line, `job ${currentJob.id} step env`);
          }
        } else if (stepBlockKey === "with") {
          const withEntry = matchKeyLine(KEY_LINE_10, line);
          if (withEntry) {
            if (isBlockIndicator(withEntry[1])) {
              const step = currentStep;
              const withKey = withEntry[0];
              startScalarBlock(10, withEntry[1], `job ${currentJob.id} step with ${withKey}`, (value) => {
                step.withArgs.set(withKey, value);
              });
            } else {
              currentStep.withArgs.set(withEntry[0], yamlScalar(withEntry[1]));
            }
          } else if (/^ {10}\S/.test(line)) {
            throw unparseableWorkflowLine(i, line, `job ${currentJob.id} step with`);
          }
        }
        continue;
      }
      const stepProp = matchKeyLine(KEY_LINE_8, line);
      if (stepProp) {
        stepBlockKey = null;
        const [key, rawValue] = stepProp;
        applyStepField(currentStep, key, rawValue, (block) => {
          stepBlockKey = block;
        }, (field, indicator, apply) => {
          startScalarBlock(8, indicator, `job ${currentJob.id} step ${field}`, apply);
        });
        continue;
      }
      throw unparseableWorkflowLine(i, line, `job ${currentJob.id} step property`);
    }
  }
  closeScalarBlock(endsWithNewline);
  flushStep();
  return { ...top, hasJobsKey: true, jobs };
}

function applyStepField(step, key, rawValue, setBlock, startBlock) {
  if (key === "name") {
    step.name = yamlScalar(rawValue);
  } else if (key === "uses") {
    step.uses = yamlScalar(rawValue);
  } else if (key === "shell") {
    step.shell = yamlScalar(rawValue);
  } else if (key === "continue-on-error") {
    step.continueOnError = yamlScalar(rawValue);
  } else if (key === "if") {
    if (isBlockIndicator(rawValue)) {
      startBlock("if", rawValue, (value) => {
        step.ifCondition = value;
      });
    } else {
      step.ifCondition = yamlScalar(rawValue);
    }
  } else if (key === "run") {
    if (isBlockIndicator(rawValue)) {
      startBlock("run", rawValue, (value) => {
        step.run = value;
      });
    } else {
      step.run = yamlScalar(rawValue);
    }
  } else if (key === "env") {
    setBlock("env");
  } else if (key === "with") {
    setBlock("with");
  }
}

function countSoftErrors(jobs) {
  let count = 0;
  for (const job of jobs.values()) {
    if (job.continueOnError !== null && job.continueOnError !== "false") {
      count += 1;
    }
    for (const step of job.steps) {
      if (step.continueOnError !== null && step.continueOnError !== "false") {
        count += 1;
      }
    }
  }
  return count;
}

function sameEnvMap(a, b) {
  if (a.size !== b.size) return false;
  for (const [key, value] of a.entries()) {
    if (b.get(key) !== value) return false;
  }
  return true;
}

function significantRunLines(run) {
  return normalizeRun(run)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("#"));
}

function normalizeRun(run) {
  return String(run ?? "")
    .replace(/\r\n/g, "\n")
    .trim();
}

function effectiveStepShell(surface, job, step) {
  return step?.shell ?? job?.defaultRunShell ?? surface?.defaultRunShell ?? null;
}

function shellWithoutStandaloneComments(run, shell) {
  if (shell !== null && !["bash", "sh"].includes(shell)) return run;
  let ambiguous = false;
  let continued = false;
  return run.split("\n").filter((line) => {
    // Keep shebangs, Actions expressions, and possible data lines (e.g.
    // heredoc bodies or multiline strings). Ignore ordinary shell comments.
    if (!ambiguous && !continued && /^\s*#(?!!)/.test(line) && !line.includes("${{")) return false;
    const unquoted = line.replace(/"(?:\\.|[^"\\])*"|'[^']*'/g, "");
    ambiguous ||= /['"`]|(?<!<)<<(?!<)/.test(unquoted);
    continued = /\\$/.test(line);
    return true;
  }).join("\n");
}

function sameLockedExecutionContext(before, after) {
  return isDeepStrictEqual(before.surface.defaultsRun, after.surface.defaultsRun) &&
    isDeepStrictEqual(before.surface.env, after.surface.env) &&
    isDeepStrictEqual(before.job.defaultsRun, after.job.defaultsRun) &&
    sameEnvMap(before.job.env, after.job.env);
}

function sameStepSurface(a, b, beforeCtx = null, afterCtx = null, { lockExecution = false } = {}) {
  if (
    beforeCtx &&
    afterCtx &&
    effectiveStepShell(beforeCtx.surface, beforeCtx.job, a) !==
      effectiveStepShell(afterCtx.surface, afterCtx.job, b)
  ) {
    return false;
  }
  if (lockExecution && !(
    a.id === b.id &&
    a.workingDirectory === b.workingDirectory &&
    a.continueOnError === b.continueOnError &&
    sameLockedExecutionContext(beforeCtx, afterCtx)
  )) return false;
  const sameRun = lockExecution
    ? shellWithoutStandaloneComments(a.run, effectiveStepShell(beforeCtx.surface, beforeCtx.job, a)) ===
      shellWithoutStandaloneComments(b.run, effectiveStepShell(afterCtx.surface, afterCtx.job, b))
    : JSON.stringify(significantRunLines(a.run)) === JSON.stringify(significantRunLines(b.run));
  return (
    (a.ifCondition ?? null) === (b.ifCondition ?? null) &&
    (a.uses ?? null) === (b.uses ?? null) &&
    (a.shell ?? null) === (b.shell ?? null) &&
    sameEnvMap(a.env, b.env) &&
    sameEnvMap(a.withArgs, b.withArgs) &&
    sameRun
  );
}

function runReferencesVar(runText, varName) {
  const escaped = varName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  return new RegExp(`\\$(?:\\{${escaped}(?:[:#%/-][^}]*)?\\}|${escaped}\\b)`).test(
    String(runText ?? ""),
  );
}

function extractNeedsResultRefs(steps) {
  const refs = new Set();
  for (const step of steps) {
    const envValues = [...(step.env?.values() ?? [])].join("\n");
    const combined = `${step.ifCondition ?? ""}\n${envValues}\n${step.run ?? ""}`;
    for (const match of combined.matchAll(/needs\.([A-Za-z0-9_-]+)\.result/g)) {
      refs.add(match[1]);
    }
  }
  return refs;
}

function isFailClosedStepName(name) {
  if (!name) return false;
  return name.startsWith("Fail closed ") || name === "Validate scope outputs";
}

function detectTopLevelAndJobMetadataRelaxations(before, after, findings) {
  const DEFAULT_PR_TYPES = ["opened", "synchronize", "reopened"];
  for (const [eventName, oldTrig] of before.triggers.entries()) {
    const newTrig = after.triggers.get(eventName);
    if (!newTrig) {
      findings.push(`workflow trigger removed: ${eventName}`);
      continue;
    }
    if (!oldTrig.hasPathOrIgnoreFilter && newTrig.hasPathOrIgnoreFilter) {
      findings.push(`workflow trigger ${eventName} added path or ignore filter`);
    }
    const isPrEvent =
      eventName === "pull_request" || eventName === "pull_request_target";
    const effectiveOldTypes =
      oldTrig.types ?? (isPrEvent ? DEFAULT_PR_TYPES : null);
    const effectiveNewTypes =
      newTrig.types ?? (isPrEvent ? DEFAULT_PR_TYPES : null);
    if (effectiveOldTypes !== null && effectiveNewTypes !== null) {
      for (const t of effectiveOldTypes) {
        if (!effectiveNewTypes.includes(t)) {
          findings.push(`workflow trigger ${eventName} removed event type: ${t}`);
        }
      }
    } else if (oldTrig.types !== null && newTrig.types === null) {
      findings.push(`workflow trigger ${eventName} removed explicit types list`);
    }
    if (oldTrig.branches !== null && newTrig.branches !== null) {
      for (const b of oldTrig.branches) {
        if (!newTrig.branches.includes(b)) {
          findings.push(`workflow trigger ${eventName} removed branch: ${b}`);
        }
      }
    }
  }

  if (
    before.concurrencyGroup?.includes("github.sha") &&
    !after.concurrencyGroup?.includes("github.sha")
  ) {
    findings.push("workflow concurrency group dropped per-SHA isolation");
  }
  if (
    before.concurrencyCancelInProgress?.includes("pull_request") &&
    !after.concurrencyCancelInProgress?.includes("pull_request")
  ) {
    findings.push("workflow concurrency cancel-in-progress widened beyond pull_request");
  }

  if (before.hasTopPermissions && !after.hasTopPermissions) {
    findings.push("top-level permissions block removed");
  }
  if (after.topPermissionsScalar === "write-all") {
    findings.push("top-level permissions set to write-all");
  }
  for (const [scope, val] of after.topPermissions.entries()) {
    if (val === "write" && before.topPermissions.get(scope) !== "write") {
      findings.push(`top-level permission widened to write: ${scope}`);
    }
  }

  for (const [jobId, newJob] of after.jobs.entries()) {
    const oldJob = before.jobs.get(jobId);
    if (newJob.permissionsScalar === "write-all") {
      findings.push(`job ${jobId} permissions set to write-all`);
    }
    const prUnreachable =
      /github\.event_name\s*!=\s*'pull_request'|github\.event_name\s*==\s*'(?:schedule|workflow_dispatch|push)'/.test(
        newJob.ifCondition ?? "",
      );
    for (const [scope, val] of newJob.permissions.entries()) {
      if (val === "write") {
        if (oldJob && oldJob.permissions.get(scope) !== "write") {
          findings.push(`job ${jobId} permission widened to write: ${scope}`);
        } else if (!oldJob && !prUnreachable) {
          findings.push(`PR-reachable job ${jobId} grants write permission: ${scope}`);
        }
      }
    }
    if (!oldJob) continue;
    if (oldJob.timeoutMinutes !== null) {
      if (
        newJob.timeoutMinutes === null ||
        !Number.isFinite(newJob.timeoutMinutes) ||
        newJob.timeoutMinutes <= 0 ||
        newJob.timeoutMinutes > oldJob.timeoutMinutes
      ) {
        findings.push(
          `job ${jobId} timeout-minutes relaxed or removed (${oldJob.timeoutMinutes} -> ${newJob.timeoutMinutes})`,
        );
      }
    }
    if (!oldJob.hasMatrixExclude && newJob.hasMatrixExclude) {
      findings.push(`job ${jobId} introduced strategy.matrix.exclude`);
    }
    if (oldJob.matrixShards !== null) {
      if (
        newJob.matrixShards === null ||
        oldJob.matrixShards.some((s) => !newJob.matrixShards.includes(s))
      ) {
        findings.push(`job ${jobId} reduced strategy.matrix.shard coverage`);
      }
    }
    if (oldJob.failFast === "false" && newJob.failFast !== "false") {
      findings.push(`job ${jobId} weakened strategy.fail-fast`);
    }
  }
}

function scopeOutputs(job) {
  return Object.entries(job?.outputs ?? {}).filter(([output]) => output.startsWith("run_"));
}

function detectScopeCommandChanges(before, after, findings) {
  for (const [id, job] of before.jobs) {
    const outputs = scopeOutputs(job);
    if (!outputs.length) continue;
    const next = after.jobs.get(id);
    const stepIds = new Set();
    for (const [key, value] of outputs) {
      const producer = /^\$\{\{\s*steps\.([\w-]+)\.outputs\.[\w-]+\s*\}\}$/.exec(value);
      if (!producer || value !== next?.outputs?.[key]) {
        findings.push(`scope classifier ${id} output binding unreadable or modified: ${key}`);
      }
      if (producer) stepIds.add(producer[1]);
    }

    const oldContext = { surface: before, job };
    const newContext = { surface: after, job: next };
    for (const stepId of stepIds) {
      const [prior, candidate] = [job, next].map((item) =>
        (item?.steps ?? []).filter((step) => step.id === stepId),
      );
      if (prior.length !== 1 || candidate.length !== 1 ||
          !sameStepSurface(prior[0], candidate[0], oldContext, newContext, { lockExecution: true })) {
        findings.push(`scope classifier ${id}/${stepId} execution modified, removed or ambiguous`);
        continue;
      }

      const prefix = job.steps.slice(0, job.steps.indexOf(prior[0]));
      if (next.steps.indexOf(candidate[0]) !== prefix.length || prefix.some((step, index) =>
        step.name !== next.steps[index].name ||
        !sameStepSurface(step, next.steps[index], oldContext, newContext, { lockExecution: true }),
      )) {
        findings.push(`scope classifier ${id}/${stepId} preceding steps modified or reordered`);
      }
    }
  }
}

function pinnedCommands(inventory) {
  return Object.entries(inventory?.jobs ?? {}).flatMap(([jobId, { steps }]) => steps
    .filter(({ lockRun }) => lockRun === true)
    .map(({ step }) => [jobId, step]));
}

function detectLeafCommandChanges(before, after, inventory, findings) {
  for (const [jobId, name] of pinnedCommands(inventory)) {
    const oldJob = before.jobs.get(jobId);
    const newJob = after.jobs.get(jobId);
    const [prior, candidate] = [oldJob, newJob].map((job) =>
      (job?.steps ?? []).filter((step) =>
        (step.name ?? `uses: ${step.uses?.split("@")[0]}`) === name,
      ),
    );
    if (prior.length !== 1 || candidate.length !== 1 ||
        !sameStepSurface(prior[0], candidate[0],
          { surface: before, job: oldJob }, { surface: after, job: newJob }, { lockExecution: true })) {
      findings.push(`required leaf ${jobId} step ${name} execution modified, removed or ambiguous`);
    }
  }
}

export function detectWorkflowChanges(beforeText, afterText, path = CI_WORKFLOW, inventory = null) {
  if (beforeText !== null && (afterText === null || afterText === undefined)) {
    return ["workflow deleted"];
  }
  const before = parseWorkflowSurface(beforeText ?? "");
  const after = parseWorkflowSurface(afterText ?? "");
  if (before.hasJobsKey && (!after.hasJobsKey || after.jobs.size === 0)) {
    return ["workflow jobs block removed or unreadable"];
  }

  const findings = [];
  if (countSoftErrors(after.jobs) > countSoftErrors(before.jobs)) {
    findings.push("new continue-on-error introduced");
  }
  detectTopLevelAndJobMetadataRelaxations(before, after, findings);

  const protectedIds = PROTECTED_WORKFLOW_JOBS.get(path) ?? new Set(["build-test"]);
  for (const jobId of protectedIds) {
    const oldJob = before.jobs.get(jobId);
    if (!oldJob) continue;
    const newJob = after.jobs.get(jobId);
    if (!newJob) {
      findings.push(`protected job removed: ${jobId}`);
      continue;
    }
    if (
      oldJob.ifCondition !== newJob.ifCondition &&
      !(
        (jobId === "build-test" &&
          isApprovedAggregatorUpgrade(oldJob.ifCondition, newJob.ifCondition)) ||
        isApprovedDbScopeHardening(jobId, oldJob.ifCondition, newJob.ifCondition)
      )
    ) {
      findings.push(
        `protected job ${jobId} condition changed (${oldJob.ifCondition} -> ${newJob.ifCondition})`,
      );
    }
    const newNeeds = new Set(newJob.needs);
    for (const dep of oldJob.needs) {
      if (!newNeeds.has(dep)) {
        findings.push(`protected job ${jobId} removed dependency: ${dep}`);
      }
    }

    if (jobId !== "build-test") {
      const newByName = new Map(
        newJob.steps.filter((s) => s.name).map((s) => [s.name, s]),
      );
      for (const oldStep of oldJob.steps) {
        if (!isFailClosedStepName(oldStep.name)) continue;
        const newStep = newByName.get(oldStep.name);
        if (!newStep) {
          findings.push(`protected job ${jobId} removed fail-closed step: ${oldStep.name}`);
          continue;
        }
        if ((oldStep.ifCondition ?? null) !== (newStep.ifCondition ?? null)) {
          findings.push(
            `protected job ${jobId} changed condition on fail-closed step: ${oldStep.name}`,
          );
        }
        if (
          (oldStep.shell ?? null) !== (newStep.shell ?? null) ||
          effectiveStepShell(before, oldJob, oldStep) !==
            effectiveStepShell(after, newJob, newStep)
        ) {
          findings.push(
            `protected job ${jobId} changed shell on fail-closed step: ${oldStep.name}`,
          );
        }
        for (const [envKey, envVal] of oldStep.env.entries()) {
          if (newStep.env.get(envKey) !== envVal) {
            findings.push(
              `protected job ${jobId} altered env ${envKey} on fail-closed step: ${oldStep.name}`,
            );
          }
          if (
            runReferencesVar(oldStep.run, envKey) &&
            !runReferencesVar(newStep.run, envKey)
          ) {
            findings.push(
              `protected job ${jobId} dropped $${envKey} check in fail-closed step: ${oldStep.name}`,
            );
          }
        }
        // Any change to the commands of a fail-closed step is a modification
        // (an added `exit 0` keeps every old line yet disables the guard);
        // only indentation and comment-only lines may differ.
        if (
          JSON.stringify(significantRunLines(oldStep.run)) !==
          JSON.stringify(significantRunLines(newStep.run))
        ) {
          findings.push(
            `protected job ${jobId} modified or weakened fail-closed step: ${oldStep.name}`,
          );
        }
        for (const envKey of newStep.env.keys()) {
          if (!oldStep.env.has(envKey)) {
            findings.push(
              `protected job ${jobId} added env ${envKey} on fail-closed step: ${oldStep.name}`,
            );
          }
        }
      }
    }
  }

  if (path === CI_WORKFLOW) {
    detectScopeCommandChanges(before, after, findings);
    detectLeafCommandChanges(before, after, inventory, findings);
  }

  const oldScope = before.jobs.get("renderer-visual-scope");
  const newScope = after.jobs.get("renderer-visual-scope");
  if (oldScope && newScope) {
    const oldScopeRun = oldScope.steps.map((s) => s.run).join("\n");
    const newScopeRun = newScope.steps.map((s) => s.run).join("\n");
    if (
      oldScopeRun.includes("Unregistered paths conservatively trigger") &&
      !newScopeRun.includes("Unregistered paths conservatively trigger")
    ) {
      findings.push("scope classifier dropped conservative full-run fallback for unregistered paths");
    }
  }

  const oldAgg = before.jobs.get("build-test");
  const newAgg = after.jobs.get("build-test");
  if (oldAgg && newAgg) {
    const upgradingAggregator = isApprovedAggregatorUpgrade(
      oldAgg.ifCondition,
      newAgg.ifCondition,
    );
    const newStepByName = new Map(
      newAgg.steps.filter((step) => step.name).map((step) => [step.name, step]),
    );
    for (const oldStep of oldAgg.steps) {
      if (!oldStep.name) continue;
      const newStep = newStepByName.get(oldStep.name);
      if (!newStep) {
        findings.push(`aggregate decision step removed: ${oldStep.name}`);
        continue;
      }
      for (const [envKey, envVal] of oldStep.env.entries()) {
        if (newStep.env.get(envKey) !== envVal) {
          findings.push(
            `aggregate step "${oldStep.name}" modified decision env variable ${envKey}`,
          );
        }
        if (
          runReferencesVar(oldStep.run, envKey) &&
          !runReferencesVar(newStep.run, envKey)
        ) {
          findings.push(
            `aggregate step "${oldStep.name}" dropped shell check on $${envKey}`,
          );
        }
      }
      if (
        (oldStep.shell ?? null) !== (newStep.shell ?? null) ||
        effectiveStepShell(before, oldAgg, oldStep) !==
          effectiveStepShell(after, newAgg, newStep)
      ) {
        findings.push(
          `aggregate step "${oldStep.name}" changed shell interpreter`,
        );
      }
      if (
        !upgradingAggregator &&
        !sameStepSurface(
          oldStep,
          newStep,
          { surface: before, job: oldAgg },
          { surface: after, job: newAgg },
        )
      ) {
        findings.push(`aggregate decision or guard step modified: ${oldStep.name}`);
      }
    }

    for (const newStep of newAgg.steps) {
      for (const [envKey, envVal] of newStep.env.entries()) {
        if (
          /needs\.[A-Za-z0-9_-]+\.(?:result|outputs\b)/.test(envVal) &&
          normalizeRun(newStep.run).length > 0 &&
          !newStep.run.includes("node history.mjs") &&
          !runReferencesVar(newStep.run, envKey)
        ) {
          findings.push(
            `aggregate step "${newStep.name ?? "<unnamed>"}" binds ${envKey} without evaluating it in run`,
          );
        }
      }
    }

    const oldRefs = extractNeedsResultRefs(oldAgg.steps);
    const newRefs = extractNeedsResultRefs(newAgg.steps);
    for (const ref of oldRefs) {
      if (!newRefs.has(ref)) {
        findings.push(`aggregate decision dropped needs.${ref}.result check`);
      }
    }
    const hadCancelStep = oldAgg.steps.some(
      (step) =>
        /\bcancelled\(\)/.test(step.ifCondition ?? "") &&
        step.run.includes("exit 1"),
    );
    const hasCancelStep = newAgg.steps.some(
      (step) =>
        /\bcancelled\(\)/.test(step.ifCondition ?? "") &&
        step.run.includes("exit 1"),
    );
    if ((hadCancelStep || upgradingAggregator) && !hasCancelStep) {
      findings.push("aggregate decision dropped cancellation check");
    }
    const oldRun = oldAgg.steps.map((step) => step.run).join("\n");
    const newRun = newAgg.steps.map((step) => step.run).join("\n");
    if (oldRun.includes("exit 1") && !newRun.includes("exit 1")) {
      findings.push("aggregate decision dropped non-zero failure exit");
    }
    if (
      oldRun.includes('!= "success"') &&
      !newRun.includes('!= "success"')
    ) {
      findings.push("aggregate decision dropped strict success predicate");
    }
  }

  if (path === ".github/workflows/governance.yml") {
    const oldGov = before.jobs.get("governance");
    const newGov = after.jobs.get("governance");
    if (oldGov && newGov) {
      const newByName = new Map(
        newGov.steps.filter((s) => s.name).map((s) => [s.name, s]),
      );
      for (const guardStepName of [
        "Compare candidate gates with the event base",
        "Verify gate decisions",
        "Verify governance contracts and mutation tests",
        "Changelog fragment for code changes",
      ]) {
        const oldStep = oldGov.steps.find((s) => s.name === guardStepName);
        if (!oldStep) continue;
        const newStep = newByName.get(guardStepName);
        if (
          !newStep ||
          !sameStepSurface(
            oldStep,
            newStep,
            { surface: before, job: oldGov },
            { surface: after, job: newGov },
          )
        ) {
          findings.push(`governance guard launch step modified or removed: ${guardStepName}`);
        }
      }
      const detectorIdx = newGov.steps.findIndex(
        (s) => s.name === "Compare candidate gates with the event base",
      );
      const installIdx = newGov.steps.findIndex((s) =>
        normalizeRun(s.run).includes("pnpm install"),
      );
      if (detectorIdx !== -1 && installIdx !== -1 && detectorIdx > installIdx) {
        findings.push("governance downgrade detector moved after pnpm install");
      }
    }
  }

  if (path === ".github/workflows/security.yml") {
    const oldScan = before.jobs.get("secret-scan");
    const newScan = after.jobs.get("secret-scan");
    if (oldScan && newScan) {
      const oldPrepIdx = oldScan.steps.findIndex(
        (s) => s.name === "Prepare trusted scanner policy",
      );
      const newPrepIdx = newScan.steps.findIndex(
        (s) => s.name === "Prepare trusted scanner policy",
      );
      const oldGitleaksIdx = oldScan.steps.findIndex((s) => s.name === "Gitleaks");
      const newGitleaksIdx = newScan.steps.findIndex((s) => s.name === "Gitleaks");

      if (oldPrepIdx !== -1) {
        const oldPrep = oldScan.steps[oldPrepIdx];
        const newPrep = newPrepIdx !== -1 ? newScan.steps[newPrepIdx] : null;
        if (
          !newPrep ||
          !sameStepSurface(
            oldPrep,
            newPrep,
            { surface: before, job: oldScan },
            { surface: after, job: newScan },
          )
        ) {
          findings.push("security trusted scanner policy launch step modified or removed");
        }
        if (newPrepIdx !== oldPrepIdx) {
          findings.push("security step inserted before Prepare trusted scanner policy");
        }
        if (
          oldPrepIdx === 1 &&
          oldScan.steps[0]?.uses &&
          (!newScan.steps[0] ||
            !sameStepSurface(
              oldScan.steps[0],
              newScan.steps[0],
              { surface: before, job: oldScan },
              { surface: after, job: newScan },
            ))
        ) {
          findings.push("security checkout step before scanner policy altered");
        }
      }
      if (oldGitleaksIdx !== -1) {
        const oldGitleaks = oldScan.steps[oldGitleaksIdx];
        const newGitleaks =
          newGitleaksIdx !== -1 ? newScan.steps[newGitleaksIdx] : null;
        if (
          !newGitleaks ||
          oldGitleaks.uses !== newGitleaks.uses ||
          (oldGitleaks.ifCondition ?? null) !== (newGitleaks.ifCondition ?? null)
        ) {
          findings.push("security Gitleaks step removed or altered");
        } else {
          for (const [k, v] of oldGitleaks.env.entries()) {
            if (newGitleaks.env.get(k) !== v) {
              findings.push(`security Gitleaks env ${k} modified`);
            }
          }
        }
        if (oldPrepIdx !== -1 && newPrepIdx !== -1 && newGitleaksIdx !== newPrepIdx + 1) {
          findings.push(
            "step inserted or reordered between Prepare trusted scanner policy and Gitleaks",
          );
        }
      }
    }
  }

  return findings;
}

// Compare supported TypeScript/JavaScript token streams without loading the
// candidate config. If a slash, template, or other token cannot be read
// unambiguously, a change to that file requires review.
function vitestConfigTokens(text) {
  const trivia = /(?:\s+|\/\/[^\r\n\u2028\u2029]*|\/\*[\s\S]*?\*\/)/y;
  const tokenPattern = new RegExp([
    /"(?:\\[\s\S]|[^"\\\r\n])*"|'(?:\\[\s\S]|[^'\\\r\n])*'|`(?:\\[\s\S]|[^\\`])*`/.source,
    /[$_\p{ID_Start}][$\p{ID_Continue}\u200c\u200d]*/u.source,
    /(?:0[xX][0-9a-fA-F_]+|0[bB][01_]+|0[oO][0-7_]+|(?:\d[\d_]*\.?[\d_]*|\.\d[\d_]*)(?:[eE][+-]?[\d_]+)?)n?/.source,
    /===|!==|>>>=|>>>|\.\.\.|&&=|\|\|=|\?\?=|\*\*=|<<=|>>=|==|!=|\?\.|=>|\*\*|\+\+|--|&&|\|\||\?\?|<<|>>/.source,
    /[+*%=&|^<>!-]=|[.;:{}(),\[\]?!+*%=&|^<>~-]/.source,
  ].join("|"), "uy");
  const regexLiteral = /\/(?:\\[^\r\n]|\[(?:\\[^\r\n]|[^\]\\\r\n])*\]|[^/\[\\\r\n])+\/[a-z]*/y;
  const regexPrefixes = new Set(["(", "[", ",", ":", "=", "return"]);
  const safeBefore = new Set([")", "]", ",", ";", ":"]);
  const safeAfter = new Set(["(", "[", "{", ",", ";", ":", "="]);
  const tokens = [];
  let previous = null;
  let lineBreak = false;

  for (let index = 0; index < text.length;) {
    trivia.lastIndex = index;
    const skipped = trivia.exec(text)?.[0];
    if (skipped) {
      // Compiler and bundler directives are not ordinary comments.
      if (/^(?:\/{3}|\/[/*]\s*[@#]|\/\*\*\s*@)/.test(skipped)) tokens.push(skipped);
      lineBreak ||= /[\r\n\u2028\u2029]/.test(skipped);
      index += skipped.length;
      continue;
    }

    let token;
    if (text[index] === "/") {
      if (!regexPrefixes.has(previous)) return null;
      regexLiteral.lastIndex = index;
      token = regexLiteral.exec(text)?.[0];
      if (token?.split("/").at(-1).includes("v")) return null;
    } else {
      tokenPattern.lastIndex = index;
      token = tokenPattern.exec(text)?.[0];
    }
    if (!token || (token.startsWith("`") && token.includes("${"))) return null;
    // Keep line boundaries where ASI or a restricted production could change
    // semantics. Ignore indentation and wrapping at unambiguous separators.
    if (lineBreak && previous !== null && !safeAfter.has(previous) && !safeBefore.has(token)) {
      tokens.push("\n");
    }
    tokens.push(token);
    index += token.length;
    previous = token;
    lineBreak = false;
  }
  return tokens;
}

function sameVitestConfiguration(before, after) {
  if (before === after) return true;
  if (before === null || after === null) return false;
  const prior = vitestConfigTokens(before);
  return prior !== null && isDeepStrictEqual(prior, vitestConfigTokens(after));
}

function readManifestScripts(text) {
  const manifest = JSON.parse(text);
  const scripts = manifest?.scripts;
  if (!scripts || typeof scripts !== "object" || Array.isArray(scripts) ||
      Object.values(scripts).some((command) => typeof command !== "string")) {
    throw new Error("expected a package scripts mapping");
  }
  return scripts;
}

function detectPackageScriptChanges(oldText, newText, names) {
  try {
    const prior = readManifestScripts(oldText);
    const next = readManifestScripts(newText);
    return names.filter((name) =>
      !Object.hasOwn(prior, name) || !Object.hasOwn(next, name) || prior[name] !== next[name],
    ).map((name) => `required package script ${name} modified, removed or missing`);
  } catch {
    return ["unparseable package manifest or scripts mapping"];
  }
}

function detectRequiredLeafInventoryChanges(before, afterText) {
  if (afterText === null) return ["required leaf step inventory deleted"];
  try {
    const after = JSON.parse(afterText);
    const commands = new Set(pinnedCommands(after).map((entry) => JSON.stringify(entry)));
    const removed = pinnedCommands(before).filter((entry) => !commands.has(JSON.stringify(entry)));
    const findings = removed.map(([jobId, name]) => `required leaf ${jobId} lost command lock: ${name}`);
    if (before?.source && before.source !== after.source) {
      findings.push("required leaf step inventory source changed");
    }
    for (const [jobId, job] of Object.entries(before?.jobs ?? {})) {
      const next = after.jobs?.[jobId];
      if (!next || job.if !== next.if) {
        findings.push(`required leaf ${jobId} job condition changed or removed from inventory`);
      }
      const steps = new Map((next?.steps ?? []).map((entry) => [entry.step, entry.if]));
      if (steps.size !== (next?.steps ?? []).length) {
        findings.push(`required leaf ${jobId} has ambiguous inventory steps`);
      }
      for (const entry of job.steps) {
        if (!steps.has(entry.step) || steps.get(entry.step) !== entry.if) {
          findings.push(`required leaf ${jobId} step ${entry.step} condition changed or removed from inventory`);
        }
      }
    }
    for (const [path, names] of Object.entries(before?.packageScripts ?? {})) {
      const retained = after.packageScripts?.[path];
      for (const name of names) {
        if (!Array.isArray(retained) || !retained.includes(name)) {
          findings.push(`required package script ${path}:${name} lost command lock`);
        }
      }
    }
    return findings;
  } catch {
    return ["unparseable required leaf step inventory"];
  }
}

export function compareGitTreesDetailed(base, head, { repoRoot = process.cwd() } = {}) {
  const cwd = resolve(repoRoot);
  const env = createCleanGitEnv();
  const git = (...args) =>
    execFileSync("git", args, {
      cwd,
      env,
      maxBuffer: 64 * 1024 * 1024,
    });

  for (const sha of [base, head]) {
    if (!SHA_40.test(sha ?? "") || sha === ZERO_SHA) {
      throw new Error(`expected non-zero 40-char Git commit SHA, got: ${sha}`);
    }
    git("cat-file", "-e", `${sha}^{commit}`);
  }

  const rawDiff = git(
    "diff",
    "--no-renames",
    "--name-status",
    "-z",
    base,
    head,
    "--",
  ).toString("utf8");
  const parts = rawDiff.split("\0");
  if (parts.at(-1) === "") parts.pop();

  const inventory = git("ls-tree", "--name-only", base, "--", REQUIRED_LEAF_STEPS).length
    ? JSON.parse(git("show", `${base}:${REQUIRED_LEAF_STEPS}`).toString("utf8"))
    : null;
  const findings = [];
  const advisories = [];
  for (let index = 0; index < parts.length; index += 2) {
    const status = parts[index];
    const path = parts[index + 1];
    if (!status || !path) {
      throw new Error("malformed git diff --name-status -z output");
    }
    const isWorkflow =
      path.startsWith(".github/workflows/") &&
      (path.endsWith(".yml") || path.endsWith(".yaml"));
    const isPolicy = path === ".github/required-contexts.json";
    const isGuardScript = isGateGuardScript(path);
    const isTest = isTestFilePath(path);
    const isLeafInventory = path === REQUIRED_LEAF_STEPS;
    const isVitestConfig = VITEST_CONFIG_PATH.test(path);
    const isPlaywrightConfig = path === PLAYWRIGHT_CONFIG;
    const packageScripts = inventory?.packageScripts?.[path];
    if (!isWorkflow && !isPolicy && !isGuardScript && !isTest &&
        !isLeafInventory && !isVitestConfig && !isPlaywrightConfig && !packageScripts) continue;

    if (status === "T") {
      findings.push(`${JSON.stringify(path)} file type changed (status=T)`);
      continue;
    }
    if (isGuardScript) {
      if (status === "D") {
        findings.push(`${JSON.stringify(path)} guard script deleted`);
      } else if (status === "M") {
        advisories.push(
          `${JSON.stringify(path)} [INDEPENDENT_REVIEW_REQUIRED] gate/guard script modified — independent reviewer must explicitly confirm in PR review`,
        );
      }
      continue;
    }

    const oldText =
      status !== "A" ? git("show", `${base}:${path}`).toString("utf8") : null;
    const newText =
      status !== "D" ? git("show", `${head}:${path}`).toString("utf8") : null;

    let fileIssues = [];
    let fileAdvisories = [];
    if (isPolicy) {
      try {
        fileIssues = detectPolicyChanges(
          oldText !== null ? JSON.parse(oldText) : null,
          newText !== null ? JSON.parse(newText) : null,
        );
      } catch {
        fileIssues = ["required-contexts.json deleted or invalid JSON"];
      }
    } else if (isWorkflow) {
      fileIssues = detectWorkflowChanges(oldText, newText, path, inventory);
    } else if (isLeafInventory) {
      fileIssues = detectRequiredLeafInventoryChanges(inventory, newText);
    } else if (isVitestConfig) {
      // A Vitest/Vite config is executable. Do not load candidate code or try
      // to prove its selection semantics equivalent using source heuristics.
      if (!sameVitestConfiguration(oldText, newText)) fileIssues = ["Vitest configuration changed"];
    } else if (isPlaywrightConfig) {
      if (oldText !== newText) fileIssues = ["Playwright configuration changed"];
    } else if (packageScripts) {
      fileIssues = detectPackageScriptChanges(oldText, newText, packageScripts);
    } else {
      fileIssues = detectTestChanges(path, oldText, newText);
      fileAdvisories = detectTestAdvisories(path, oldText, newText);
    }

    for (const detail of fileIssues) {
      findings.push(`${JSON.stringify(path)} ${detail}`);
    }
    for (const detail of fileAdvisories) {
      advisories.push(`${JSON.stringify(path)} ${detail}`);
    }
  }
  return { findings, advisories };
}

export function compareGitTrees(base, head, options = {}) {
  return compareGitTreesDetailed(base, head, options).findings;
}

// The workflow extracts this entry point alone. Load every executable dependency
// from the same immutable base, including when the candidate modifies them.
function checkReceipt(cwd, base, head, findings) {
  const dir = mkdtempSync(join(tmpdir(), "base-gate-"));
  const env = createCleanGitEnv();
  delete env.NODE_OPTIONS;
  delete env.NODE_PATH;
  try {
    for (const name of ["governance-ci-relaxation.mjs", "governance-ssh-signature.mjs"]) {
      const blob = execFileSync("git", ["show", base + ":scripts/" + name], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
      writeFileSync(join(dir, name), blob);
    }
    const result = spawnSync(process.execPath, [join(dir, "governance-ci-relaxation.mjs")], {
      cwd, env, input: JSON.stringify({ repository: "mlhjyx/global-backend", base, head, findings }), encoding: "utf8",
    });
    return { allowed: result.status === 0, message: result.stdout?.trim() || "receipt verifier failed" };
  } catch {
    return { allowed: false, message: "receipt denied: verifier unavailable from base" };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

export function main(argv = process.argv.slice(2)) {
  let base = null;
  let head = null;
  let repoRoot = process.cwd();
  let reportOnly = false;
  let printFindings = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--print-findings") {
      printFindings = true;
    } else if (arg === "--report-only") {
      reportOnly = true;
    } else if (arg === "--repo") {
      const val = argv[i + 1];
      if (!val) throw new Error("--repo requires a directory argument");
      repoRoot = val;
      i += 1;
    } else if (!arg.startsWith("--") && base === null) {
      base = arg;
    } else if (!arg.startsWith("--") && head === null) {
      head = arg;
    } else {
      throw new Error(`unknown argument: ${arg}`);
    }
  }

  if (!base || !head) {
    throw new Error(
      "usage: governance-ci-downgrade.mjs <base_sha> <head_sha> [--repo <dir>] [--report-only]",
    );
  }

  const { findings, advisories } = compareGitTreesDetailed(base, head, { repoRoot });
  if (printFindings) {
    console.log(JSON.stringify(findings));
    return findings.length ? 1 : 0;
  }
  const receipt = findings.length && !reportOnly ? checkReceipt(repoRoot, base, head, findings) : null;
  const header = `gate integrity ${base}..${head}, findings=${findings.length}, advisories=${advisories.length}${reportOnly ? " (report-only)" : ""}`;
  const outLines = [
    header,
    ...findings,
    ...(receipt ? [receipt.message] : []),
    ...advisories.map((item) => `[advisory] ${item}`),
  ];
  console.log(outLines.join("\n"));

  if (
    process.env.GITHUB_STEP_SUMMARY &&
    (findings.length > 0 || advisories.length > 0 || reportOnly)
  ) {
    const reviewReq = advisories.filter((a) =>
      a.includes("[INDEPENDENT_REVIEW_REQUIRED]"),
    );
    const summaryLines = [
      `### Gate Integrity (${reportOnly ? "report-only bootstrap" : "enforced"})`,
      `- range: \`${base}..${head}\``,
      `- blocking findings: \`${findings.length}\``,
      ...(receipt ? [receipt.message] : []),
      ...findings.map((item) => `  - ${item}`),
      `- advisories (report-only, non-blocking): \`${advisories.length}\``,
      ...advisories.map((item) => `  - ${item}`),
      ...(reviewReq.length > 0
        ? [
            "",
            "> [!IMPORTANT]",
            "> Gate/guard script modifications detected above (`INDEPENDENT_REVIEW_REQUIRED`). Non-author independent reviewer must explicitly verify and confirm these changes in the PR review.",
          ]
        : []),
      "",
    ];
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, summaryLines.join("\n"));
  }

  return findings.length > 0 && !reportOnly && !receipt?.allowed ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    process.exitCode = main(process.argv.slice(2));
  } catch (error) {
    console.error(error instanceof Error ? error.message : String(error));
    process.exitCode = 1;
  }
}
