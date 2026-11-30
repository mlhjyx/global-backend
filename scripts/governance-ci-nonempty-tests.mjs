#!/usr/bin/env node
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPORTER_PATH = fileURLToPath(import.meta.url);

// Node runs each target file in its own process. A file that registers no
// tests is reported only as a synthetic file-level entry whose `name` is the
// path exactly as given on the command line (often repository-relative, e.g.
// `scripts/foo.spec.mjs`) while `file` is absolute, so the two are compared
// after resolving `name` against this reporter's working directory, which is
// the working directory of the `node --test` invocation.
function isFileLevelEntry(data) {
  return (
    typeof data.file === "string" &&
    typeof data.name === "string" &&
    resolve(data.name) === resolve(data.file)
  );
}

/**
 * Zero-dependency `node:test` stream reporter AND `run -- <cmd...>` CLI guard
 * that fails closed when a test invocation executes 0 real test cases or when
 * any target test file registers 0 tests / skips all of its tests.
 *
 * In `run` mode the wrapper injects this reporter through NODE_OPTIONS, so
 * every `node --test` / `tsx --test` / `node --import tsx --test` process the
 * wrapped package script starts applies the per-file check above. The text
 * check on the captured output remains for Vitest summaries.
 */
export default async function* nonemptyNodeTestReporter(source) {
  let realExecuted = 0;
  const fileSummaries = new Map();
  const topLevelPassFiles = new Set();

  for await (const event of source) {
    const data = event?.data;
    if (!data) continue;

    if (event.type === "test:pass" && !data.skip && !data.todo) {
      const isProcessWrapperPass =
        isFileLevelEntry(data) &&
        data.line === 1 &&
        data.column === 1 &&
        data.details?.type !== "suite";
      if (isProcessWrapperPass) {
        topLevelPassFiles.add(data.file);
      } else if (data.details?.type !== "suite") {
        realExecuted += 1;
      }
    } else if (event.type === "test:fail" && !data.skip && !data.todo) {
      const isProcessWrapperFail =
        isFileLevelEntry(data) &&
        data.line === 1 &&
        data.column === 1 &&
        data.details?.type !== "suite";
      if (!isProcessWrapperFail && data.details?.type !== "suite") {
        realExecuted += 1;
      }
    } else if (event.type === "test:summary" && typeof data.file === "string") {
      fileSummaries.set(data.file, data.counts ?? {});
    }
  }

  const emptyFiles = [...topLevelPassFiles].filter(
    (file) => !fileSummaries.has(file),
  );
  const zeroExecutedFiles = [...fileSummaries.entries()]
    .filter(([, counts]) => (counts.passed ?? 0) + (counts.failed ?? 0) === 0)
    .map(([file]) => file);

  if (
    realExecuted === 0 ||
    emptyFiles.length > 0 ||
    zeroExecutedFiles.length > 0
  ) {
    process.exitCode = 1;
    yield `[ZERO_TESTS_GUARD] node:test executed=${realExecuted}, emptyFiles=${JSON.stringify(emptyFiles)}, allSkippedFiles=${JSON.stringify(zeroExecutedFiles)}\n`;
  }
}

export function verifyCapturedRunnerOutput(combinedOutput) {
  const clean = String(combinedOutput ?? "").replace(
    // eslint-disable-next-line no-control-regex
    /\u001b\[[0-9;]*m/g,
    "",
  );
  let sawAnyCounts = false;

  for (const match of clean.matchAll(/^[#ℹ]\s+pass\s+(\d+)\s*$/gm)) {
    sawAnyCounts = true;
    if (Number(match[1]) <= 0) {
      return { ok: false, reason: `node:test reported pass=${match[1]}` };
    }
  }
  for (const match of clean.matchAll(/^\s*Tests\s+([^\n]+)$/gm)) {
    const summary = match[1];
    const passedMatch = summary.match(/(\d+)\s+passed/);
    sawAnyCounts = true;
    if (!passedMatch || Number(passedMatch[1]) <= 0) {
      return { ok: false, reason: `vitest reported Tests ${summary.trim()}` };
    }
  }
  for (const match of clean.matchAll(/^\s*(\d+)\s+passed\b/gm)) {
    sawAnyCounts = true;
    if (Number(match[1]) <= 0) {
      return { ok: false, reason: `runner reported ${match[0].trim()}` };
    }
  }

  if (!sawAnyCounts) {
    return { ok: false, reason: "no test runner pass count summary detected" };
  }
  return { ok: true, reason: null };
}

export function guardedNodeOptions(existing = "") {
  if (/["\\\s]/.test(REPORTER_PATH)) {
    throw new Error(
      `reporter path cannot be passed through NODE_OPTIONS: ${REPORTER_PATH}`,
    );
  }
  const guardFlags = [
    "--test-reporter=spec",
    "--test-reporter-destination=stdout",
    `--test-reporter=${REPORTER_PATH}`,
    "--test-reporter-destination=stderr",
  ].join(" ");
  return [String(existing ?? "").trim(), guardFlags].filter(Boolean).join(" ");
}

function runWrappedCommand(argv) {
  const sep = argv.indexOf("--");
  const cmdArgs = sep >= 0 ? argv.slice(sep + 1) : argv.slice(1);
  if (argv[0] !== "run" || cmdArgs.length === 0) {
    console.error(
      "usage: governance-ci-nonempty-tests.mjs run -- <command> [args...]",
    );
    return 1;
  }
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;
  childEnv.NODE_OPTIONS = guardedNodeOptions(childEnv.NODE_OPTIONS);
  const result = spawnSync(cmdArgs[0], cmdArgs.slice(1), {
    encoding: "utf8",
    env: childEnv,
    maxBuffer: 64 * 1024 * 1024,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.error) {
    console.error(`[ZERO_TESTS_GUARD] spawn failed: ${result.error.message}`);
    return 1;
  }
  if (result.status !== 0) {
    return result.status ?? 1;
  }
  const check = verifyCapturedRunnerOutput(
    `${result.stdout ?? ""}\n${result.stderr ?? ""}`,
  );
  if (!check.ok) {
    console.error(`[ZERO_TESTS_GUARD] ${check.reason}`);
    return 1;
  }
  return 0;
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href &&
  process.argv[2] === "run"
) {
  process.exitCode = runWrappedCommand(process.argv.slice(2));
}
