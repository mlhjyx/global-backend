import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { verifyCapturedRunnerOutput } from "./governance-ci-nonempty-tests.mjs";
import NonEmptyVitestReporter from "./governance-vitest-nonempty-reporter.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const nodeReporterPath = join(root, "scripts/governance-ci-nonempty-tests.mjs");

test("node:test non-empty reporter fails closed on empty files, all-skipped files, and mixed batches with an empty file", () => {
  const dir = mkdtempSync(join(tmpdir(), "nonempty-node-test-"));
  try {
    const emptySpec = join(dir, "empty.spec.mjs");
    const skippedSpec = join(dir, "skipped.spec.mjs");
    const directSpec = join(dir, "direct.spec.mjs");
    const suiteSpec = join(dir, "suite.spec.mjs");

    writeFileSync(emptySpec, "export const placeholder = 1;\n", "utf8");
    writeFileSync(
      skippedSpec,
      'import test from "node:test";\ntest("skipped case", { skip: true }, () => {});\n',
      "utf8",
    );
    writeFileSync(
      directSpec,
      'import test from "node:test";\ntest("executes", () => {});\n',
      "utf8",
    );
    writeFileSync(
      suiteSpec,
      'import { describe, it } from "node:test";\ndescribe("suite", () => { it("nested case", () => {}); });\n',
      "utf8",
    );

    const cleanEnv = { ...process.env };
    delete cleanEnv.NODE_TEST_CONTEXT;

    const runWithGuard = (files) =>
      spawnSync(
        process.execPath,
        [
          "--test",
          "--test-reporter=spec",
          "--test-reporter-destination=stdout",
          `--test-reporter=${nodeReporterPath}`,
          "--test-reporter-destination=stderr",
          ...files,
        ],
        { encoding: "utf8", env: cleanEnv },
      );

    // Without guard, Node 22 exits 0 on both emptySpec and skippedSpec.
    assert.equal(
      spawnSync(process.execPath, ["--test", emptySpec], { env: cleanEnv }).status,
      0,
    );
    assert.equal(
      spawnSync(process.execPath, ["--test", skippedSpec], { env: cleanEnv }).status,
      0,
    );

    // With guard, empty file, all-skipped file, and mixed batch containing an empty or skipped file all exit 1.
    for (const [label, files] of [
      ["empty file", [emptySpec]],
      ["all-skipped file", [skippedSpec]],
      ["mixed valid + empty", [directSpec, emptySpec]],
      ["mixed valid + skipped", [directSpec, skippedSpec]],
    ]) {
      const res = runWithGuard(files);
      assert.equal(res.status, 1, `${label} must fail closed`);
      assert.match(res.stderr, /\[ZERO_TESTS_GUARD\]/, label);
    }

    // Valid direct test() and nested describe()/it() suites exit 0 with clean stderr.
    const okRes = runWithGuard([directSpec, suiteSpec]);
    assert.equal(okRes.status, 0, okRes.stderr);
    assert.equal(okRes.stderr, "");

    // CI passes repository-relative paths, so the synthetic file-level pass of
    // an empty file carries a relative name and an absolute file. The guard
    // must reject it exactly as for absolute paths.
    const runRelativeWithGuard = (files) =>
      spawnSync(
        process.execPath,
        [
          "--test",
          "--test-reporter=spec",
          "--test-reporter-destination=stdout",
          `--test-reporter=${nodeReporterPath}`,
          "--test-reporter-destination=stderr",
          ...files,
        ],
        { cwd: dir, encoding: "utf8", env: cleanEnv },
      );
    for (const [label, files] of [
      ["relative empty file", ["empty.spec.mjs"]],
      ["relative all-skipped file", ["skipped.spec.mjs"]],
      ["relative mixed valid + empty", ["direct.spec.mjs", "empty.spec.mjs"]],
      ["relative ./ empty file", ["./empty.spec.mjs"]],
    ]) {
      const res = runRelativeWithGuard(files);
      assert.equal(res.status, 1, `${label} must fail closed`);
      assert.match(res.stderr, /\[ZERO_TESTS_GUARD\]/, label);
    }
    const relativeOk = runRelativeWithGuard(["direct.spec.mjs", "suite.spec.mjs"]);
    assert.equal(relativeOk.status, 0, relativeOk.stderr);
    assert.equal(relativeOk.stderr, "");

    // An aggregate spec that only imports other spec modules (the
    // governance-contracts.spec.mjs pattern) reports its tests under the
    // imported files' paths; it executes real tests and must pass.
    writeFileSync(
      join(dir, "aggregate.spec.mjs"),
      'import "./direct.spec.mjs";\nimport "./suite.spec.mjs";\n',
      "utf8",
    );
    const aggregateOk = runRelativeWithGuard(["aggregate.spec.mjs"]);
    assert.equal(aggregateOk.status, 0, aggregateOk.stderr);
    assert.equal(aggregateOk.stderr, "");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Vitest non-empty reporter rejects 0-executed runs and skipped targeted modules while allowing mixed shards unless VITEST_REQUIRE_EVERY_FILE=1", () => {
  const makeModule = (moduleId, states) => ({
    moduleId,
    children: {
      allTests: () =>
        states.map((state) => ({
          result: () => ({ state }),
        })),
    },
  });

  const runReporter = (modules, requireEveryFile = false) => {
    const prevExit = process.exitCode;
    const prevEnv = process.env.VITEST_REQUIRE_EVERY_FILE;
    const errors = [];
    const origError = console.error;
    try {
      process.exitCode = 0;
      if (requireEveryFile) {
        process.env.VITEST_REQUIRE_EVERY_FILE = "1";
      } else {
        delete process.env.VITEST_REQUIRE_EVERY_FILE;
      }
      console.error = (...args) => errors.push(args.join(" "));
      new NonEmptyVitestReporter().onTestRunEnd(modules);
      return { exitCode: process.exitCode, errors };
    } finally {
      console.error = origError;
      process.exitCode = prevExit;
      if (prevEnv === undefined) {
        delete process.env.VITEST_REQUIRE_EVERY_FILE;
      } else {
        process.env.VITEST_REQUIRE_EVERY_FILE = prevEnv;
      }
    }
  };

  // 0 modules or all-skipped module alone -> fails closed.
  assert.equal(runReporter([]).exitCode, 1);
  assert.equal(
    runReporter([makeModule("a.postgres.spec.ts", ["skipped", "skipped"])]).exitCode,
    1,
  );

  // Unit shard: 1 executed unit file + 1 skipped postgres file -> allowed in shard mode, blocked when VITEST_REQUIRE_EVERY_FILE=1.
  const mixed = [
    makeModule("a.spec.ts", ["passed"]),
    makeModule("b.postgres.spec.ts", ["skipped"]),
  ];
  assert.equal(runReporter(mixed, false).exitCode, 0);
  const strictMixed = runReporter(mixed, true);
  assert.equal(strictMixed.exitCode, 1);
  assert.match(strictMixed.errors.join("\n"), /b\.postgres\.spec\.ts/);

  // Targeted suites all executing >= 1 test -> passes under VITEST_REQUIRE_EVERY_FILE=1.
  assert.equal(
    runReporter(
      [makeModule("a.postgres.spec.ts", ["passed"]), makeModule("b.postgres.spec.ts", ["passed"])],
      true,
    ).exitCode,
    0,
  );
});

test("CLI wrapper mode rejects zero-pass TAP/Vitest outputs and non-zero commands while passing real executed counts", () => {
  assert.equal(verifyCapturedRunnerOutput("").ok, false);
  assert.equal(
    verifyCapturedRunnerOutput("TAP version 13\n# tests 2\n# pass 0\n# skipped 2\n").ok,
    false,
  );
  assert.equal(
    verifyCapturedRunnerOutput(" Test Files  1 skipped (1)\n      Tests  37 skipped (37)\n").ok,
    false,
  );
  assert.equal(
    verifyCapturedRunnerOutput("TAP version 13\n# tests 3\n# pass 3\n# fail 0\n").ok,
    true,
  );
  assert.equal(
    verifyCapturedRunnerOutput(" Test Files  1 passed (1)\n      Tests  6 passed (6)\n").ok,
    true,
  );

  const cliPath = join(root, "scripts/governance-ci-nonempty-tests.mjs");
  const zeroCli = spawnSync(
    process.execPath,
    [cliPath, "run", "--", process.execPath, "-e", 'console.log("# pass 0")'],
    { encoding: "utf8" },
  );
  assert.equal(zeroCli.status, 1);
  assert.match(zeroCli.stderr, /\[ZERO_TESTS_GUARD\]/);

  const okCli = spawnSync(
    process.execPath,
    [cliPath, "run", "--", process.execPath, "-e", 'console.log("# pass 4")'],
    { encoding: "utf8" },
  );
  assert.equal(okCli.status, 0);
});

test("CLI wrapper injects the per-file guard into every node:test process the wrapped command starts", () => {
  const cliPath = join(root, "scripts/governance-ci-nonempty-tests.mjs");
  const dir = mkdtempSync(join(tmpdir(), "nonempty-cli-wrapper-"));
  try {
    writeFileSync(join(dir, "empty.spec.mjs"), "export const placeholder = 1;\n", "utf8");
    writeFileSync(
      join(dir, "skipped.spec.mjs"),
      'import test from "node:test";\ntest("skipped case", { skip: true }, () => {});\n',
      "utf8",
    );
    writeFileSync(
      join(dir, "direct.spec.mjs"),
      'import test from "node:test";\ntest("executes", () => {});\n',
      "utf8",
    );
    // Stand-in for `tsx --test`: a launcher process that starts `node --test`
    // with an extra loader flag and inherits NODE_OPTIONS, as tsx does.
    writeFileSync(
      join(dir, "launcher.mjs"),
      [
        'import { spawnSync } from "node:child_process";',
        "const res = spawnSync(process.execPath, [\"--import\", \"data:text/javascript,\", \"--test\", ...process.argv.slice(2)], { stdio: \"inherit\" });",
        "process.exit(res.status ?? 1);",
        "",
      ].join("\n"),
      "utf8",
    );

    const env = { ...process.env };
    delete env.NODE_TEST_CONTEXT;
    delete env.NODE_OPTIONS;
    const wrap = (...command) =>
      spawnSync(process.execPath, [cliPath, "run", "--", ...command], {
        cwd: dir,
        encoding: "utf8",
        env,
      });
    const node = process.execPath;

    for (const [label, command] of [
      ["node --test empty file", [node, "--test", "empty.spec.mjs"]],
      ["node --test all-skipped file", [node, "--test", "skipped.spec.mjs"]],
      ["node --test mixed valid + empty", [node, "--test", "direct.spec.mjs", "empty.spec.mjs"]],
      ["node --import loader --test empty file", [node, "--import", "data:text/javascript,", "--test", "empty.spec.mjs"]],
      ["launcher-started node --test empty file", [node, "launcher.mjs", "empty.spec.mjs"]],
      ["package-script shell running node --test empty file", ["sh", "-c", `"${node}" --test empty.spec.mjs`]],
      ["package-script shell chaining a valid run and an empty run", ["sh", "-c", `"${node}" --test direct.spec.mjs && "${node}" --test empty.spec.mjs`]],
    ]) {
      const res = wrap(...command);
      assert.notEqual(res.status, 0, `${label} must fail closed`);
      assert.match(res.stderr, /\[ZERO_TESTS_GUARD\]/, label);
    }

    for (const [label, command] of [
      ["node --test valid file", [node, "--test", "direct.spec.mjs"]],
      ["launcher-started node --test valid file", [node, "launcher.mjs", "direct.spec.mjs"]],
      ["package-script shell running node --test valid file", ["sh", "-c", `"${node}" --test direct.spec.mjs`]],
    ]) {
      const res = wrap(...command);
      assert.equal(res.status, 0, `${label}: ${res.stderr}`);
      assert.doesNotMatch(res.stderr, /\[ZERO_TESTS_GUARD\]/, label);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
