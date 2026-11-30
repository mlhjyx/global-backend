import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { parseWorkflowSurface } from "./governance-ci-downgrade.mjs";
import { createSafeGitEnvironment } from "./safe-git-environment.mjs";

const repositoryRoot = new URL("../", import.meta.url);

async function readRepositoryFile(path) {
  return readFile(new URL(path, repositoryRoot), "utf8");
}

function jobBlock(workflow, jobId) {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `  ${jobId}:`);
  assert.notEqual(start, -1, `workflow job is missing: ${jobId}`);
  const next = lines.findIndex(
    (line, index) => index > start && /^  [A-Za-z0-9_-]+:\s*$/.test(line),
  );
  return lines.slice(start, next === -1 ? undefined : next).join("\n");
}

function namedStepBlock(job, stepName) {
  const lines = job.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `      - name: ${stepName}`);
  assert.notEqual(start, -1, `workflow step is missing: ${stepName}`);
  const next = lines.findIndex(
    (line, index) => index > start && /^      - (?:name:|uses:)/.test(line),
  );
  return lines.slice(start, next === -1 ? undefined : next).join("\n");
}

test("renderer fast and scoped suites stay explicit and fail-closed", async () => {
  const [ciWorkflow, rendererPackageText] = await Promise.all([
    readRepositoryFile(".github/workflows/ci.yml"),
    readRepositoryFile("apps/site-renderer/package.json"),
  ]);
  const rendererPackage = JSON.parse(rendererPackageText);
  const buildJob = jobBlock(ciWorkflow, "build-test-renderer");

  assert.equal(
    rendererPackage.scripts.test,
    "vitest run --exclude scripts/run-with-temporary-cache.spec.mjs && node --test scripts/run-with-temporary-cache.spec.mjs",
  );
  assert.equal(
    rendererPackage.scripts["test:contracts"],
    "vitest run --exclude src/components/fixture-build.spec.ts --exclude scripts/run-with-temporary-cache.spec.mjs && node --test scripts/run-with-temporary-cache.spec.mjs",
  );
  assert.equal(
    rendererPackage.scripts["test:fixtures"],
    "vitest run src/components/fixture-build.spec.ts",
  );
  const contractStep = namedStepBlock(buildJob, "Renderer contract tests");
  assert.equal(
    contractStep.match(/^        if:/gm),
    null,
    "renderer contract tests must remain unconditional",
  );
  assert.match(
    contractStep,
    /^        run: node scripts\/governance-ci-nonempty-tests\.mjs run -- pnpm --filter @global\/site-renderer test:contracts$/m,
  );
  for (const [stepName, command] of [
    [
      "Renderer fixture Astro build matrix",
      "node scripts/governance-ci-nonempty-tests.mjs run -- pnpm --filter @global/site-renderer test:fixtures",
    ],
    [
      "Renderer qualified component visual regression（375 · 768 · 1440）",
      "pnpm --filter @global/site-renderer test:visual",
    ],
  ]) {
    const step = namedStepBlock(buildJob, stepName);
    assert.deepEqual(
      step.match(/^        if:.*$/gm),
      ["        if: needs.renderer-visual-scope.outputs.run_visual == 'true'"],
      `${stepName} must have exactly one renderer scope condition`,
    );
    assert.ok(
      step.includes(`        run: ${command}`),
      `${stepName} must run ${command}`,
    );
  }
  const multilingualStep = namedStepBlock(
    buildJob,
    "Renderer multilingual smoke build",
  );
  assert.deepEqual(multilingualStep.match(/^        if:.*$/gm), [
    "        if: needs.renderer-visual-scope.outputs.run_visual == 'true'",
  ]);
  assert.match(
    multilingualStep,
    /apps\/api\/dist\/site-builder\/renderer-build\.js/,
  );
  assert.match(multilingualStep, /multilingual-spec\.json/);
});

test("renderer scope changes and periodic runs execute every heavy renderer gate", async () => {
  const ciWorkflow = await readRepositoryFile(".github/workflows/ci.yml");
  const scopeJob = jobBlock(ciWorkflow, "renderer-visual-scope");

  assert.match(scopeJob, /EVENT_NAME.*schedule.*workflow_dispatch/s);
  assert.match(scopeJob, /-z "\$BASE_SHA"/);
  assert.match(scopeJob, /! git cat-file -e "\$\{BASE_SHA\}\^\{commit\}"/);
  for (const scopedPath of [
    "apps/site-renderer/*",
    "packages/contracts/src/index.ts",
    "packages/contracts/src/site-builder/*",
    "tsconfig.base.json",
    "package.json | pnpm-lock.yaml | pnpm-workspace.yaml",
    ".github/workflows/ci.yml",
  ]) {
    assert.ok(
      scopeJob.includes(scopedPath),
      `renderer scope must include ${scopedPath}`,
    );
  }
  assert.equal(
    scopeJob.split('echo "run_visual=true"').length - 1,
    3,
    "periodic/base, diff-failure, and matching-path branches must all force full renderer gates",
  );
  assert.match(
    scopeJob,
    /scope_paths="\$RUNNER_TEMP\/renderer-visual-scope-paths\.txt"/,
  );
  assert.match(
    scopeJob,
    /if ! git diff --no-renames --name-only -z "\$\{BASE_SHA\}\.\.\.\$\{HEAD_SHA\}" > "\$scope_paths"; then/,
  );
  assert.doesNotMatch(scopeJob, /< <\(git diff/);
  assert.match(scopeJob, /while IFS= read -r -d '' path; do/);
});

test("every live required build job fails when its scope dependency is not successful", async () => {
  const [ciWorkflow, policyText] = await Promise.all([
    readRepositoryFile(".github/workflows/ci.yml"),
    readRepositoryFile(".github/required-contexts.json"),
  ]);
  const policy = JSON.parse(policyText);
  const parallelLanes = [
    "build-test-core",
    "build-test-unit",
    "build-test-pg",
    "build-test-pg-disposable",
    "build-test-manufacturer",
  ];
  for (const [jobId, contextName] of [
    ["build-test", "build · typecheck · test"],
    ["build-test-oci", "OCI runtime image · smokes"],
    ["build-test-renderer", "renderer visual · qualified"],
    ["build-test-temporal-go", "temporal reader · Go race"],
  ]) {
    const buildJob = jobBlock(ciWorkflow, jobId);
    const firstStep = buildJob
      .split(/\r?\n/)
      .find((line) => /^      - (?:name:|uses:)/.test(line));
    const scopeGuardStep = namedStepBlock(
      buildJob,
      "Fail closed when renderer scope evaluation did not succeed",
    );
    const buildPolicy = policy.context_implementations.find(
      (item) => item.name === contextName,
    );

    const condition = jobId === "build-test" ? "${{ always() }}" : "${{ !cancelled() }}";
    assert.ok(buildJob.includes(`\n    if: ${condition}\n`));
    if (jobId === "build-test") {
      assert.match(buildJob, /\n {4}needs:\n {6}- renderer-visual-scope/);
      for (const laneId of [...parallelLanes, "db-tests-service", "db-tests-isolated"]) {
        assert.match(buildJob, new RegExp(`\\n {6}- ${laneId}\\b`));
      }
      const laneGuardStep = namedStepBlock(
        buildJob,
        "Fail closed when any parallel build or test lane did not succeed",
      );
      for (const laneId of [...parallelLanes, "db-tests-service", "db-tests-isolated"]) {
        assert.match(
          laneGuardStep,
          new RegExp(`needs\\.${laneId}\\.result`),
          `build-test aggregator must check needs.${laneId}.result`,
        );
      }
      assert.match(laneGuardStep, /if \[\[ "\$status" != "success" \]\]; then/);
      assert.match(laneGuardStep, /exit 1/);
      const cancelGuardStep = namedStepBlock(
        buildJob,
        "Fail closed when workflow run was cancelled",
      );
      assert.match(cancelGuardStep, /if: \$\{\{ cancelled\(\) \}\}/);
      assert.match(cancelGuardStep, /exit 1/);
    } else {
      assert.match(buildJob, /\n {4}needs: renderer-visual-scope/);
    }
    assert.equal(
      firstStep,
      "      - name: Fail closed when renderer scope evaluation did not succeed",
    );
    assert.match(
      scopeGuardStep,
      /SCOPE_RESULT: \$\{\{ needs\.renderer-visual-scope\.result \}\}/,
    );
    assert.match(
      scopeGuardStep,
      /if \[\[ "\$SCOPE_RESULT" != "success" \]\]; then/,
    );
    assert.match(scopeGuardStep, /^            exit 1$/m);
    assert.equal(buildPolicy?.allowed_job_if, condition);
  }
  for (const laneId of parallelLanes) {
    const laneJob = jobBlock(ciWorkflow, laneId);
    const firstStep = laneJob
      .split(/\r?\n/)
      .find((line) => /^      - (?:name:|uses:)/.test(line));
    assert.match(laneJob, /\n {4}needs: renderer-visual-scope/);
    assert.match(laneJob, /\n {4}if: \$\{\{ !cancelled\(\) \}\}/);
    assert.equal(
      firstStep,
      "      - name: Fail closed when renderer scope evaluation did not succeed",
    );
  }
});

function requiredLeafStepSurface(workflowText) {
  const surface = parseWorkflowSurface(workflowText);
  const aggregator = surface.jobs.get("build-test");
  assert.ok(aggregator, "build-test aggregator job is missing");
  const leafIds = aggregator.needs.filter((id) => id !== "renderer-visual-scope");
  const jobs = {};
  for (const id of leafIds) {
    const job = surface.jobs.get(id);
    assert.ok(job, `required leaf job is missing: ${id}`);
    jobs[id] = {
      if: job.ifCondition ?? null,
      steps: job.steps.map((step) => ({
        step: step.name ?? `uses: ${String(step.uses).split("@")[0]}`,
        if: step.ifCondition ?? null,
      })),
    };
  }
  return jobs;
}

test("required leaf jobs keep their pinned job and step conditions, including unconditional steps", async () => {
  const [ciWorkflow, pinnedText] = await Promise.all([
    readRepositoryFile(".github/workflows/ci.yml"),
    readRepositoryFile("scripts/fixtures/ci-required-leaf-steps.json"),
  ]);
  const pinned = JSON.parse(pinnedText);
  assert.equal(pinned.source, ".github/workflows/ci.yml");
  const actual = requiredLeafStepSurface(ciWorkflow);
  const expected = Object.fromEntries(Object.entries(pinned.jobs).map(([id, job]) => [
    id,
    { if: job.if, steps: job.steps.map(({ step, if: condition }) => ({ step, if: condition })) },
  ]));
  assert.deepEqual(actual, expected, "workflow leaf jobs and step conditions must match the inventory");

  // Review r3 counter-examples: each single edit must break the pin.
  const serviceStep = "      - name: Service-backed DB tests\n        run: node scripts/run-db-tests.mjs --group service\n";
  const contractGraphIf =
    "      - name: ContractGraph extractor tests and deterministic full-repository gate\n        if: needs.renderer-visual-scope.outputs.run_code != 'false'\n";
  for (const [description, mutate] of [
    [
      "schedule-only condition added to the unconditional service DB test step",
      (value) =>
        value.replace(
          serviceStep,
          "      - name: Service-backed DB tests\n        if: github.event_name == 'schedule'\n        run: node scripts/run-db-tests.mjs --group service\n",
        ),
    ],
    [
      "ContractGraph tests moved from the code scope to the visual scope",
      (value) =>
        value.replace(
          contractGraphIf,
          "      - name: ContractGraph extractor tests and deterministic full-repository gate\n        if: needs.renderer-visual-scope.outputs.run_visual == 'true'\n",
        ),
    ],
    [
      "plain-key condition added to the unconditional DB test manifest step",
      (value) =>
        value.replace(
          "      - name: DB test manifest spec\n",
          "      - name: DB test manifest spec\n        if: success()\n",
        ),
    ],
    [
      "quoted-key condition added to the unconditional DB test manifest step",
      (value) =>
        value.replace(
          "      - name: DB test manifest spec\n",
          '      - name: DB test manifest spec\n        "if": success()\n',
        ),
    ],
    [
      "unit test step loses its scope condition",
      (value) =>
        value.replace(
          "      - name: Test（vitest 纯单测）\n        if: needs.renderer-visual-scope.outputs.run_code != 'false'\n",
          "      - name: Test（vitest 纯单测）\n",
        ),
    ],
  ]) {
    const mutated = mutate(ciWorkflow);
    assert.notEqual(mutated, ciWorkflow, `mutation did not apply: ${description}`);
    const mutatedSurface = requiredLeafStepSurface(mutated);
    assert.notDeepEqual(mutatedSurface, actual, `parsed conditions did not change: ${description}`);
    assert.notDeepEqual(mutatedSurface, expected, `pinned conditions must reject: ${description}`);
  }
  // A step attribute spelled in syntax the parser cannot interpret fails the
  // pin instead of reading as "no condition".
  const unparseable = ciWorkflow.replace(
    "      - name: DB test manifest spec\n",
    "      - name: DB test manifest spec\n        ? if\n        : success()\n",
  );
  assert.notEqual(unparseable, ciWorkflow);
  assert.throws(() => requiredLeafStepSurface(unparseable), /unparseable workflow/);
});

test("the required step inventory covers workspace scripts called by locked gates", async () => {
  const inventory = JSON.parse(await readRepositoryFile("scripts/fixtures/ci-required-leaf-steps.json"));
  const { jobs } = parseWorkflowSurface(await readRepositoryFile(inventory.source));
  const manifests = new Map();
  const workspacePaths = new Map();
  for (const path of ["package.json", ...await localWorkspaceManifests()]) {
    const manifest = JSON.parse(await readRepositoryFile(path));
    manifests.set(path, manifest.scripts ?? {});
    if (manifest.name) workspacePaths.set(manifest.name, path);
  }

  for (const [path, names] of Object.entries(inventory.packageScripts)) {
    for (const name of names) {
      assert.ok(Object.hasOwn(manifests.get(path) ?? {}, name), `stale package-script lock: ${path}:${name}`);
    }
  }
  const sources = Object.entries(inventory.packageScripts).flatMap(([path, names]) =>
    names.map((name) => ({ path, label: name, command: manifests.get(path)[name] })),
  );
  for (const [jobId, job] of Object.entries(inventory.jobs)) {
    for (const { step: name, lockRun } of job.steps) {
      if (!lockRun) continue;
      const matches = jobs.get(jobId).steps.filter((step) =>
        (step.name ?? `uses: ${step.uses?.split("@")[0]}`) === name,
      );
      assert.equal(matches.length, 1, `expected one CI step for ${jobId}/${name}`);
      assert.ok(matches[0].run || matches[0].uses, `locked CI step must execute: ${jobId}/${name}`);
      sources.push({ path: "package.json", label: `${jobId}/${name}`, command: matches[0].run });
    }
  }

  // Recognize the literal pnpm forms used in this workflow, including
  // commands behind the nonempty reporter and transitive package scripts.
  const invocation = /\bpnpm[ \t]+(?:--filter[ \t]+(@[\w-]+\/[\w-]+)[ \t]+)?(?:(run)[ \t]+)?([\w:][\w:-]*)/g;
  for (const { path, label, command } of sources) {
    for (const [, filter, explicitRun, name] of command.matchAll(invocation)) {
      const target = filter ? workspacePaths.get(filter) : path;
      assert.ok(target, `unknown workspace ${filter} in ${label}`);
      if (!explicitRun && !Object.hasOwn(manifests.get(target), name)) continue;
      assert.ok(inventory.packageScripts[target]?.includes(name),
        `${label} invokes unregistered package script ${target}:${name}`);
    }
  }
});

async function localWorkspaceManifests() {
  const paths = [];
  for (const root of ["apps", "packages"]) {
    for (const item of await readdir(new URL(`${root}/`, repositoryRoot), { withFileTypes: true })) {
      if (!item.isDirectory()) continue;
      const directory = `${root}/${item.name}`;
      const entries = await readdir(new URL(`${directory}/`, repositoryRoot));
      if (entries.includes("package.json")) paths.push(`${directory}/package.json`);
    }
  }
  return paths;
}

function scopeScript(workflow) {
  const lines = jobBlock(workflow, "renderer-visual-scope").split(/\r?\n/);
  const start = lines.findIndex((line) => line === "        run: |");
  assert.notEqual(start, -1, "scope step must use a literal run block");
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && !line.startsWith("          ")) break;
    body.push(line.slice(10));
  }
  return body.join("\n");
}

function stepRunScript(job, stepName) {
  const lines = namedStepBlock(job, stepName).split(/\r?\n/);
  const start = lines.findIndex((line) => /^        run: \|-?\s*$/.test(line));
  assert.notEqual(start, -1, `${stepName} must use a literal run block`);
  const body = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && !line.startsWith("          ")) break;
    body.push(line.slice(10));
  }
  return body.join("\n");
}

async function runScope(script, changedPaths, event = "pull_request", extraEnv = {}) {
  const root = await mkdtemp(join(tmpdir(), "ci-scope-"));
  try {
    // Ignore the developer's global/system git config (signing, hooks) and any
    // GIT_DIR/GIT_* inherited from an enclosing git hook.
    const gitEnv = {
      ...createSafeGitEnvironment(),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const git = (...args) =>
      execFileSync("git", args, { cwd: root, encoding: "utf8", env: gitEnv }).trim();
    git("init", "-q");
    git("config", "user.email", "scope@example.test");
    git("config", "user.name", "scope");
    await mkdir(join(root, ".github/workflows"), { recursive: true });
    await writeFile(join(root, ".github/workflows/ci.yml"), "name: CI\n");
    await writeFile(join(root, ".github/required-contexts.json"), "{}\n");
    await writeFile(join(root, "seed"), "seed\n");
    git("add", "-A");
    git("commit", "-qm", "base");
    const base = git("rev-parse", "HEAD");
    for (const path of changedPaths) {
      await mkdir(join(root, dirname(path)), { recursive: true });
      await writeFile(join(root, path), "changed\n");
    }
    git("add", "-A");
    git("commit", "-qm", "change", "--allow-empty");
    const output = join(root, "github-output");
    await writeFile(output, "");
    execFileSync("bash", ["-euo", "pipefail", "-c", script], {
      cwd: root,
      env: {
        ...gitEnv,
        EVENT_NAME: event,
        BASE_SHA: base,
        HEAD_SHA: git("rev-parse", "HEAD"),
        GITHUB_OUTPUT: output,
        RUNNER_TEMP: root,
        ...extraEnv,
      },
    });
    return Object.fromEntries(
      (await readFile(output, "utf8"))
        .trim()
        .split("\n")
        .map((line) => line.split("=")),
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("heavy Temporal and OCI gates are path-scoped and fail closed", async () => {
  const ciWorkflow = await readRepositoryFile(".github/workflows/ci.yml");
  const scopeJob = jobBlock(ciWorkflow, "renderer-visual-scope");
  const buildJob = jobBlock(ciWorkflow, "build-test-core");
  const unitJob = jobBlock(ciWorkflow, "build-test-unit");
  const ociJob = jobBlock(ciWorkflow, "build-test-oci");
  const goJob = jobBlock(ciWorkflow, "build-test-temporal-go");
  for (const output of ["run_temporal_go", "run_oci", "run_db_tests", "run_code"]) {
    assert.match(
      scopeJob,
      new RegExp(`\\n      ${output}: \\$\\{\\{ steps\\.scope\\.outputs\\.${output} \\}\\}`),
    );
    assert.equal(
      scopeJob.split(`echo "${output}=true"`).length - 1,
      2,
      `periodic/base and diff-failure branches must force ${output}`,
    );
  }
  const conditions = [
    [goJob, "Native Temporal reader server（verified modules · offline race · build）", "run_temporal_go"],
    [ociJob, "Build and inspect immutable OCI runtime", "run_oci"],
    [ociJob, "Worker fail-closed runtime smoke", "run_oci"],
    [ociJob, "Renderer read-only OCI smoke", "run_oci"],
  ];
  for (const [job, stepName, output] of conditions) {
    assert.deepEqual(
      namedStepBlock(job, stepName).match(/^        if:.*$/gm),
      [`        if: needs.renderer-visual-scope.outputs.${output} == 'true'`],
      `${stepName} must have exactly one ${output} scope condition`,
    );
  }
  for (const heavyStep of [
    "Native Temporal reader server（verified modules · offline race · build）",
    "Build and inspect immutable OCI runtime",
    "Renderer qualified component visual regression（375 · 768 · 1440）",
  ]) {
    assert.ok(
      !buildJob.includes(`      - name: ${heavyStep}`),
      `${heavyStep} must run in its parallel job, not inside build-test`,
    );
  }

  assert.match(
    ciWorkflow,
    /^  cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}$/m,
    "main pushes must not cancel each other's verification",
  );
  assert.match(
    ciWorkflow,
    /^  group: ci-\$\{\{ github\.event_name \}\}-\$\{\{ github\.event_name == 'push' && github\.sha \|\| github\.ref \}\}$/m,
    "each main push needs its own group, or GitHub replaces queued main runs",
  );
  const cleanTree = namedStepBlock(
    buildJob,
    "Verify build and test steps left the tree clean",
  );
  assert.equal(cleanTree.match(/^        if:/gm), null, "tree-cleanliness check must stay unconditional");
  assert.match(cleanTree, /git diff --exit-code/);
  assert.match(cleanTree, /git ls-files --others --exclude-standard/);

  assert.match(
    ciWorkflow,
    /^on:\n  pull_request:\n    types: \[opened, synchronize, reopened, labeled, unlabeled\]$/m,
    "PR event types must not include edited or draft transitions: an edited run cannot be limited to base changes, so it would rerun and cancel CI on every title/body edit, and job-level skips report Success under the same check names, which risks showing a skipped result in place of the real one",
  );
  assert.doesNotMatch(
    jobBlock(ciWorkflow, "renderer-visual-scope"),
    /github\.event\.changes|PR_ACTION|BASE_SHA_FROM/,
    "scope classification must not depend on edited-event payloads that no longer trigger CI",
  );

  const script = scopeScript(ciWorkflow);
  const cases = [
    [["docs/status/current.md", "README.md", ".claude/skills/x/SKILL.md"], "false", "false", "false", "false", "false"],
    [["infra/temporal-platform/server/go.mod"], "false", "true", "true", "false", "true"],
    [["infra/postgres/roles/init.sql"], "false", "false", "true", "true", "true"],
    [["infra/postgres/provision-runtime-lease-principals.sh"], "false", "false", "true", "true", "true"],
    [["apps/api/src/main.ts"], "false", "false", "true", "true", "true"],
    [["pnpm-lock.yaml"], "true", "false", "true", "true", "true"],
    [["apps/site-renderer/src/index.ts"], "true", "false", "true", "false", "true"],
    [[".github/workflows/ci.yml"], "true", "true", "true", "true", "true"],
    [[".github/required-contexts.json"], "true", "true", "true", "true", "true"],
    [[".github/workflows/security.yml"], "false", "false", "false", "false", "true"],
    [[".gitleaks.toml"], "false", "false", "true", "false", "true"],
    [[".gitleaksignore"], "false", "false", "true", "false", "true"],
    [["brand-new-top-level-dir/file.txt"], "true", "true", "true", "true", "true"],
    [["unknown-root-file.xyz"], "true", "true", "true", "true", "true"],
    [["apps/api/src/prompts/notes.md"], "false", "false", "true", "true", "true"],
  ];
  for (const [paths, visual, temporal, oci, dbTests, code] of cases) {
    assert.deepEqual(
      await runScope(script, paths),
      { run_visual: visual, run_temporal_go: temporal, run_oci: oci, run_db_tests: dbTests, run_code: code },
      paths.join(", "),
    );
  }
  assert.deepEqual(await runScope(script, ["docs/a.md"], "schedule"), {
    run_visual: "true",
    run_temporal_go: "true",
    run_oci: "true",
    run_db_tests: "true",
    run_code: "true",
  });

  const testStep = namedStepBlock(unitJob, "Test（vitest 纯单测）");
  assert.deepEqual(
    testStep.match(/^        if:.*$/gm),
    ["        if: needs.renderer-visual-scope.outputs.run_code != 'false'"],
    "code steps must default to running unless the classifier explicitly says docs-only",
  );
  assert.match(unitJob, /shard: \[1, 2, 3, 4\]/);
  assert.match(
    testStep,
    /pnpm --filter @global\/api exec vitest run --shard=\$\{\{ matrix\.shard \}\}\/4 --reporter=default --reporter=\.\.\/\.\.\/scripts\/governance-vitest-nonempty-reporter\.mjs/,
  );
});

test("the retired Copy fixed-source impact gate is absent from required CI while trusted checkout stays intact", async () => {
  const ciWorkflow = await readRepositoryFile(".github/workflows/ci.yml");
  const buildJob = jobBlock(ciWorkflow, "build-test-core");

  assert.match(
    buildJob,
    /- uses: actions\/checkout@[0-9a-f]{40} # v7\n        with:\n          fetch-depth: 0\n          persist-credentials: false/,
    "build-test-core must keep a complete trusted checkout",
  );
  assert.doesNotMatch(
    buildJob,
    /copy-fixed-source-impact\.mjs|Evaluate Copy fixed-source impact|Copy Sonnet recovery fixed-source rebuild/,
    "retired Copy fixed-source impact and rebuild steps must not run in required CI",
  );
});

test("required contexts stay the exact declared set", async () => {
  const policy = JSON.parse(
    await readRepositoryFile(".github/required-contexts.json"),
  );
  assert.deepEqual(policy.required_contexts, [
    "renderer visual scope",
    "OCI runtime image · smokes",
    "renderer visual · qualified",
    "temporal reader · Go race",
    "build · typecheck · test",
    "contracts · drift · lint · breaking",
    "gitleaks 密钥扫描",
    "governance · traceability · release",
  ]);
});

test("the contracts gate follows the docs-only classifier and stays fail-closed", async () => {
  const ciWorkflow = await readRepositoryFile(".github/workflows/ci.yml");
  const contractsJob = jobBlock(ciWorkflow, "contracts");
  assert.match(contractsJob, /\n {4}needs: renderer-visual-scope/);
  assert.match(contractsJob, /\n {4}if: \$\{\{ !cancelled\(\) \}\}/);
  const firstStep = contractsJob
    .split(/\r?\n/)
    .find((line) => line.startsWith("      - "));
  assert.equal(
    firstStep,
    "      - name: Fail closed when renderer scope evaluation did not succeed",
  );
  const scopeGuard = namedStepBlock(
    contractsJob,
    "Fail closed when renderer scope evaluation did not succeed",
  );
  assert.match(
    scopeGuard,
    /SCOPE_RESULT: \$\{\{ needs\.renderer-visual-scope\.result \}\}/,
  );
  assert.match(scopeGuard, /if \[\[ "\$SCOPE_RESULT" != "success" \]\]; then/);
  const docsOnlyStep = namedStepBlock(
    contractsJob,
    "Docs-only fast path（契约面未变化）",
  );
  assert.deepEqual(docsOnlyStep.match(/^        if:.*$/gm), [
    "        if: needs.renderer-visual-scope.outputs.run_code == 'false'",
  ]);
  for (const stepName of [
    "Install (frozen lockfile)",
    "Prisma generate",
    "Build 契约包（@global/api 依赖其 dist d.ts，DQ-1）",
    "Build API",
    "Export OpenAPI（code-first 单一真值）",
    "Drift check（提交的 openapi.json 必须与代码一致且被跟踪）",
    "Spectral lint（error 级即失败）",
  ]) {
    assert.ok(
      namedStepBlock(contractsJob, stepName).includes(
        "needs.renderer-visual-scope.outputs.run_code != 'false'",
      ),
      `${stepName} must default to running unless the classifier says docs-only`,
    );
  }
  assert.match(
    namedStepBlock(contractsJob, "Read immutable base contract"),
    /github\.event_name == 'pull_request' \|\| github\.event_name == 'push'/,
  );
  assert.match(
    namedStepBlock(
      contractsJob,
      "oasdiff breaking（事件基线）",
    ),
    /needs\.renderer-visual-scope\.outputs\.run_code != 'false'/,
  );
  const policy = JSON.parse(
    await readRepositoryFile(".github/required-contexts.json"),
  );
  const contractsPolicy = policy.context_implementations.find(
    (item) => item.name === "contracts · drift · lint · breaking",
  );
  assert.equal(contractsPolicy.allowed_job_if, "${{ !cancelled() }}");
});

test("the topology suite uses the established governance entry without changing the root command", async () => {
  const [packageText, governanceContractsTest] = await Promise.all([
    readRepositoryFile("package.json"),
    readRepositoryFile("scripts/governance-contracts.spec.mjs"),
  ]);
  const repositoryPackage = JSON.parse(packageText);

  assert.equal(
    repositoryPackage.scripts["governance:test"],
    "node --test scripts/governance-contracts.spec.mjs scripts/governance-path-contracts.spec.mjs",
    "the root governance:test command must remain unchanged",
  );
  assert.match(
    governanceContractsTest,
    /^import "\.\/governance-ci-topology\.spec\.mjs";$/m,
    "the existing governance test entry must load the topology suite",
  );
});

test("retired Copy fixed-source gate rules are removed from CODEOWNERS and required-contexts", async () => {
  const [codeowners, requiredContextsText] = await Promise.all([
    readRepositoryFile(".github/CODEOWNERS"),
    readRepositoryFile(".github/required-contexts.json"),
  ]);
  const requiredContexts = JSON.parse(requiredContextsText);
  const retiredPatterns = [
    "/scripts/copy-fixed-source-impact*.mjs",
    "/docs/evidence/site-builder/copy-runtime-eligibility.json",
    "/docs/implementation-records/copy-fixed-source-impact-governance.md",
  ];
  for (const pattern of retiredPatterns) {
    assert.ok(
      !codeowners.split(/\r?\n/u).some((line) => line.startsWith(`${pattern} `)),
      `retired pattern should be removed from CODEOWNERS: ${pattern}`,
    );
    assert.ok(
      !requiredContexts.codeowner_requirements.terminal_patterns.includes(
        pattern,
      ),
      `retired pattern should be removed from required-contexts.json: ${pattern}`,
    );
  }
});

test("the required build emits an exact-SHA runtime attestation after the final API rebuild", async () => {
  const ciWorkflow = await readRepositoryFile(".github/workflows/ci.yml");
  const buildJob = jobBlock(ciWorkflow, "build-test-core");
  const apiBuildStep = namedStepBlock(
    buildJob,
    "Build（nest build = tsc 全量类型检查）",
  );
  const attestationStep = namedStepBlock(
    buildJob,
    "Generate and verify API build attestation",
  );

  assert.ok(
    buildJob.indexOf(attestationStep) > buildJob.indexOf(apiBuildStep),
    "attestation must bind the final API dist bytes after the API build",
  );
  assert.match(attestationStep, /BUILD_SHA: \$\{\{ github\.sha \}\}/);
  assert.match(attestationStep, /BUILT_AT="\$\(date -u/);
  assert.match(
    attestationStep,
    /node scripts\/prepare-site-renderer-runtime\.mjs/,
  );
  assert.match(
    attestationStep,
    /pnpm --filter @global\/api --filter @global\/site-renderer list --prod --depth Infinity --json/,
  );
  assert.match(attestationStep, /node scripts\/generate-runtime-sbom\.mjs/);
  assert.match(
    attestationStep,
    /node scripts\/generate-runtime-artifact-manifest\.mjs/,
  );
  assert.match(
    attestationStep,
    /node scripts\/verify-runtime-artifact\.mjs apps\/api\/dist/,
  );
  assert.match(
    attestationStep,
    /pnpm exec tsx apps\/api\/scripts\/generate-build-attestation\.mts/,
  );
  assert.ok(
    attestationStep.indexOf("generate-runtime-sbom.mjs") <
      attestationStep.indexOf("generate-runtime-artifact-manifest.mjs") &&
      attestationStep.indexOf("generate-runtime-artifact-manifest.mjs") <
        attestationStep.indexOf("generate-build-attestation.mts"),
    "SBOM and artifact manifest must be fixed before the attestation is emitted",
  );
  assert.doesNotMatch(attestationStep, /git rev-parse|git describe|git status/);
});

test("the required build runs only the isolated zero-dispatch evaluation runner suite", async () => {
  const ciWorkflow = await readRepositoryFile(".github/workflows/ci.yml");
  const buildJob = jobBlock(ciWorkflow, "build-test-core");
  const evalStep = namedStepBlock(
    buildJob,
    "Site Builder isolated zero-dispatch evaluation boundary",
  );

  assert.match(
    evalStep,
    /run: node scripts\/governance-ci-nonempty-tests\.mjs run -- pnpm --filter @global\/site-builder-eval-runner test\s*$/m,
  );
  assert.doesNotMatch(evalStep, /^\s+(?:env|with):/m);
});

test("the required OCI job executes and inspects the exact-SHA immutable OCI contract", async () => {
  const ciWorkflow = await readRepositoryFile(".github/workflows/ci.yml");
  const ciBuildJob = jobBlock(ciWorkflow, "build-test-core");
  const buildJob = jobBlock(ciWorkflow, "build-test-oci");
  assert.ok(
    ciBuildJob.includes("Generate and verify API build attestation"),
    "the attestation stays in the main build job",
  );
  assert.ok(
    !ciBuildJob.includes("      - name: Build and inspect immutable OCI runtime"),
    "the OCI image build must not also run inside the main build job",
  );
  const ociStep = namedStepBlock(
    buildJob,
    "Build and inspect immutable OCI runtime",
  );
  assert.match(ociStep, /BUILD_SHA: \$\{\{ github\.sha \}\}/);
  assert.match(ociStep, /git diff --exit-code/);
  assert.match(ociStep, /git ls-files --others --exclude-standard/);
  assert.match(ociStep, /docker build/);
  assert.match(ociStep, /--build-arg "BUILD_SHA=\$\{BUILD_SHA\}"/);
  assert.match(ociStep, /--build-arg "BUILT_AT=\$\{BUILT_AT\}"/);
  assert.match(ociStep, /docker image inspect/);
  assert.match(ociStep, /docker cp/);
  assert.match(ociStep, /verify-runtime-artifact\.mjs/);
  assert.match(ociStep, /runtime-image-verifier\.mjs \/app/);
  assert.match(ociStep, /--entrypoint openssl/);
  assert.match(ociStep, /--rm --init --network none --read-only --cap-drop ALL/);
  assert.match(ociStep, /timeout --signal=TERM --kill-after=10s 5m/);
  assert.match(ociStep, /--name "\$\{CONTAINER_ID\}-browser-probe"/);
  assert.match(ociStep, /docker rm -f "\$\{CONTAINER_ID\}-browser-probe"/);
  assert.match(ociStep, /scripts\/test-support\/browser-probe-oci-smoke\.cjs",dst=\/run\/browser-probe-oci-smoke\.cjs,readonly/);
  assert.match(ociStep, /--entrypoint node "\$\{OCI_IMAGE\}" \/run\/browser-probe-oci-smoke\.cjs/);
  const smoke = await readRepositoryFile("scripts/test-support/browser-probe-oci-smoke.cjs");
  assert.match(smoke, /require\('\/app\/apps\/api\/dist\/runtime\/browser-readiness-probe\.js'\)/);
  assert.match(smoke, /iteration <= 200/);
  assert.match(smoke, /await probe\('\/usr\/bin\/chromium'\)/);
  assert.match(smoke, /if \(roots\.length !== 0\) throw/);
  assert.doesNotMatch(ociStep, /docker push|buildx build.*--push/);
});

test("the required build verifies runtime lease roles against disposable PostgreSQL", async () => {
  const ciWorkflow = await readRepositoryFile(".github/workflows/ci.yml");
  const buildJob = jobBlock(ciWorkflow, "build-test-pg");
  const permissionStep = namedStepBlock(
    buildJob,
    "Runtime lease principal PostgreSQL permissions",
  );

  assert.match(buildJob, /pgvector\/pgvector@sha256:[0-9a-f]{64}/);
  assert.match(permissionStep, /prisma migrate deploy/);
  assert.match(
    permissionStep,
    /site-build-provider-transport\.rls\.spec\.mjs/,
  );
  assert.match(permissionStep, /provision-runtime-lease-principals\.sh/);
  assert.match(
    permissionStep,
    /provision-site-build-provider-wire-writer\.sh/,
  );
  assert.match(
    permissionStep,
    /provision-execution-budget-platform-writer\.sh/,
  );
  assert.match(
    permissionStep,
    /verify-runtime-lease-principal-permissions\.sh/,
  );
  assert.match(
    permissionStep,
    /verify-site-build-provider-wire-writer\.sh/,
  );
  assert.match(
    permissionStep,
    /verify-site-build-provider-wire-writer-disposable\.sh/,
  );
  assert.match(permissionStep, /verify-execution-budget-platform-writer\.sh/);
  assert.match(
    permissionStep,
    /verify-execution-budget-platform-writer-disposable-drift\.sh/,
  );
  assert.match(
    permissionStep,
    /verify-execution-budget-platform-writer-provision-safety-disposable\.sh/,
  );
  assert.match(permissionStep, /EXECUTION_BUDGET_PLATFORM_WRITER_DISPOSABLE_TEST=1/);
  assert.match(permissionStep, /EXECUTION_BUDGET_PLATFORM_WRITER_FAILURE_INJECT_AFTER_DRIFT=superuser/);
  assert.match(permissionStep, /failure_status=\$\?/);
  assert.match(permissionStep, /failure_status[^\n]*-ne 42/);
  assert.match(permissionStep, /PLATFORM_WRITER_FAILURE_INJECTED:superuser/);
  assert.match(permissionStep, /grep -Fxq/);
  assert.ok(
    permissionStep.match(/verify-execution-budget-platform-writer-disposable-drift\.sh/g)?.length >= 4,
  );
  assert.match(
    permissionStep,
    /verify-runtime-lease-prisma-compatibility\.mts/,
  );
  assert.match(permissionStep, /verify-app-database-principal\.mts/);
  assert.match(permissionStep, /ALTER ROLE app_user BYPASSRLS/);
  assert.match(permissionStep, /ALTER ROLE app_user NOBYPASSRLS/);
  assert.doesNotMatch(permissionStep, /production|global_dev/);
});

function evaluateServiceImageExpression(rawFieldValue, scopeNeeds) {
  const wrapper = rawFieldValue.match(/^"\$\{\{\s*([\s\S]+?)\s*\}\}"$/);
  assert.ok(wrapper, `expected double-quoted GitHub expression, got: ${rawFieldValue}`);
  const source = wrapper[1];
  const tokens = [];
  const tokenPattern =
    /\s+|(\|\||&&|==|!=|!|\(|\)|'[^']*'|needs\.renderer-visual-scope(?:\.result|\.outputs\.[A-Za-z0-9_]+))/gy;
  let cursor = 0;
  while (cursor < source.length) {
    tokenPattern.lastIndex = cursor;
    const match = tokenPattern.exec(source);
    assert.ok(match, `unsupported token in service image expression at ${source.slice(cursor)}`);
    cursor = tokenPattern.lastIndex;
    if (match[1]) tokens.push(match[1]);
  }
  let pos = 0;
  const truthy = (v) => v !== false && v !== "" && v !== 0 && v !== null && v !== undefined;
  const parseOr = () => {
    let left = parseAnd();
    while (tokens[pos] === "||") {
      pos += 1;
      const right = parseAnd();
      left = truthy(left) ? left : right;
    }
    return left;
  };
  const parseAnd = () => {
    let left = parseComparison();
    while (tokens[pos] === "&&") {
      pos += 1;
      const right = parseComparison();
      left = truthy(left) ? right : left;
    }
    return left;
  };
  const parseComparison = () => {
    let left = parseUnary();
    if (tokens[pos] === "==" || tokens[pos] === "!=") {
      const op = tokens[pos];
      pos += 1;
      const right = parseUnary();
      const eq = String(left).toLowerCase() === String(right).toLowerCase();
      left = op === "==" ? eq : !eq;
    }
    return left;
  };
  const parseUnary = () => {
    if (tokens[pos] === "!") {
      pos += 1;
      return !truthy(parseUnary());
    }
    if (tokens[pos] === "(") {
      pos += 1;
      const inner = parseOr();
      assert.equal(tokens[pos], ")");
      pos += 1;
      return inner;
    }
    const token = tokens[pos];
    assert.ok(token !== undefined, "unexpected end of service image expression");
    pos += 1;
    if (token.startsWith("'")) return token.slice(1, -1);
    if (token === "needs.renderer-visual-scope.result") {
      return scopeNeeds.result ?? "";
    }
    const outKey = token.replace("needs.renderer-visual-scope.outputs.", "");
    return scopeNeeds.outputs?.[outKey] ?? "";
  };
  const value = parseOr();
  assert.equal(pos, tokens.length, "unconsumed tokens in service image expression");
  return value === false || value === null || value === undefined ? "" : String(value);
}

test("build-test-pg service image skips PostgreSQL only when scope succeeded and both run_code and run_db_tests are explicitly false", async () => {
  const ciWorkflow = await readRepositoryFile(".github/workflows/ci.yml");
  const pgJob = jobBlock(ciWorkflow, "build-test-pg");
  const imageMatch = pgJob.match(
    /^ {4}services:\n {6}postgres:\n {8}image: (.+)$/m,
  );
  assert.ok(imageMatch, "build-test-pg must declare services.postgres.image");
  const rawImage = imageMatch[1];
  const pinnedDigestMatch = rawImage.match(
    /pgvector\/pgvector@sha256:[0-9a-f]{64}/,
  );
  assert.ok(pinnedDigestMatch, "postgres service image must stay digest-pinned");
  const pinnedImage = pinnedDigestMatch[0];

  assert.equal(
    evaluateServiceImageExpression(rawImage, {
      result: "success",
      outputs: { run_code: "false", run_db_tests: "false" },
    }),
    "",
    "docs-only scope success must evaluate to empty image",
  );

  for (const [label, scopeNeeds] of [
    ["code and db true", { result: "success", outputs: { run_code: "true", run_db_tests: "true" } }],
    ["code true, db false", { result: "success", outputs: { run_code: "true", run_db_tests: "false" } }],
    ["code false, db true", { result: "success", outputs: { run_code: "false", run_db_tests: "true" } }],
    ["missing run_db_tests with run_code=false", { result: "success", outputs: { run_code: "false" } }],
    ["missing run_code with run_db_tests=false", { result: "success", outputs: { run_db_tests: "false" } }],
    ["both outputs missing", { result: "success", outputs: {} }],
    ["unknown run_db_tests value", { result: "success", outputs: { run_code: "false", run_db_tests: "unknown" } }],
    ["unknown run_code value", { result: "success", outputs: { run_code: "unknown", run_db_tests: "false" } }],
    ["scope job failed after emitting false/false", { result: "failure", outputs: { run_code: "false", run_db_tests: "false" } }],
    ["scope job cancelled with false/false", { result: "cancelled", outputs: { run_code: "false", run_db_tests: "false" } }],
    ["scope job skipped with false/false", { result: "skipped", outputs: { run_code: "false", run_db_tests: "false" } }],
    ["missing scope result with false/false", { outputs: { run_code: "false", run_db_tests: "false" } }],
  ]) {
    assert.equal(
      evaluateServiceImageExpression(rawImage, scopeNeeds),
      pinnedImage,
      `${label} must fall back to the real digest-pinned PostgreSQL image`,
    );
  }

  // Counter-example: the pre-review expression wrongly selected "" on missing run_db_tests or failed scope.
  const preReviewImage =
    '"${{ (needs.renderer-visual-scope.outputs.run_code != \'false\' || needs.renderer-visual-scope.outputs.run_db_tests == \'true\') && \'' +
    pinnedImage +
    '\' || \'\' }}"';
  assert.equal(
    evaluateServiceImageExpression(preReviewImage, {
      result: "success",
      outputs: { run_code: "false" },
    }),
    "",
  );
  assert.equal(
    evaluateServiceImageExpression(preReviewImage, {
      result: "failure",
      outputs: { run_code: "false", run_db_tests: "false" },
    }),
    "",
  );
});

test("market candidate persistence runs explicitly with both restricted disposable database identities", async () => {
  const workflow = await readRepositoryFile(".github/workflows/ci.yml");
  const step = namedStepBlock(jobBlock(workflow, "build-test-pg"), "Market candidate persistence and feedback on PostgreSQL");
  assert.match(step, /MARKET_CANDIDATES_DATABASE_TEST: "1"/);
  assert.match(step, /MARKET_CANDIDATES_TEST_DATABASE_URL: postgresql:\/\/global:global-test-only@127\.0\.0\.1:5432\/global_test/);
  assert.match(step, /MARKET_CANDIDATES_TEST_APP_DATABASE_URL: postgresql:\/\/app_user:app_pw@127\.0\.0\.1:5432\/global_test/);
  assert.match(step, /APP_DATABASE_URL: postgresql:\/\/app_user:app_pw@127\.0\.0\.1:5432\/global_test/);
  assert.match(step, /pnpm --filter @global\/api exec vitest run src\/market-candidates\/market-candidate-sets\.postgres\.spec\.ts/);
  assert.match(step, /if: needs\.renderer-visual-scope\.outputs\.run_code != 'false'/);
  assert.doesNotMatch(step, /continue-on-error|global_dev|--passWithNoTests|--testNamePattern/);
});


test("market generation full protocol PG step is explicit and shares the disposable migrated test database",async()=>{
 const workflow=await readRepositoryFile(".github/workflows/ci.yml");
 const step=namedStepBlock(jobBlock(workflow,"build-test-pg"),"Market candidate generation controlled protocol on PostgreSQL");
 assert.match(step,/MARKET_CANDIDATE_GENERATION_DATABASE_TEST: "1"/);
 assert.match(step,/MARKET_CANDIDATE_GENERATION_TEST_DATABASE_URL: postgresql:\/\/global:global-test-only@127\.0\.0\.1:5432\/global_test/);
 assert.match(step,/MARKET_CANDIDATE_GENERATION_TEST_APP_DATABASE_URL: postgresql:\/\/app_user:app_pw@127\.0\.0\.1:5432\/global_test/);
 for(const suite of ["src/market-candidate-generation/generation.postgres.spec.ts","src/execution-budget/workspace-purpose-compatibility.postgres.spec.ts","src/tools/budget-operation-result.postgres.spec.ts"])assert.ok(step.includes(suite),suite);
 assert.match(step,/needs\.renderer-visual-scope\.outputs\.run_code != 'false'/);
 assert.doesNotMatch(step,/continue-on-error|global_dev|upstream|probe-provider/);
});

test("main canaries retain each SHA and PR scans have read-only access", async () => {
  for (const path of ["codeql-canary", "supply-chain"]) {
    const workflow = await readRepositoryFile(`.github/workflows/${path}.yml`);
    assert.match(workflow, /group: .+github.event_name == 'push' && github.sha \|\| github.ref/);
    assert.match(workflow, /cancel-in-progress: \$\{\{ github.event_name == 'pull_request' \}\}/);
  }
  const security = await readRepositoryFile(".github/workflows/security.yml");
  assert.match(security, /contents: read/);
  assert.match(security, /pull-requests: read/);
  assert.match(security, /GITLEAKS_ENABLE_COMMENTS: "false"/);
  assert.match(security, /GITLEAKS_ENABLE_SUMMARY: "true"/);
  assert.match(security, /GITLEAKS_CONFIG: \$\{\{ runner\.temp \}\}\/trusted-gitleaks\.toml/);
  assert.doesNotMatch(security, /continue-on-error:|pull-requests: write/);
  const policyStep = namedStepBlock(
    jobBlock(security, "secret-scan"),
    "Prepare trusted scanner policy",
  );
  assert.match(policyStep, /git show "\$PR_BASE_SHA:\.gitleaks\.toml" > "\$TRUSTED_CONFIG"/);
  assert.match(policyStep, /git show "\$PR_BASE_SHA:\.gitleaksignore" > \.gitleaksignore/);
  const selfTestStep = namedStepBlock(
    jobBlock(security, "secret-scan"),
    "Verify trusted scanner fails closed with comments disabled",
  );
  assert.match(selfTestStep, /GITLEAKS_ENABLE_COMMENTS: "false"/);
  assert.match(selfTestStep, /--exit-code 42/);

  const ci = await readRepositoryFile(".github/workflows/ci.yml");
  const expectedCacheRefs = [
    ["build-test-oci", "ghcr.io/${GITHUB_REPOSITORY}-buildcache:runtime-image-main"],
    ["build-test-manufacturer", "ghcr.io/${GITHUB_REPOSITORY}-buildcache:manufacturer-minio-main"],
  ];
  for (const [id, ref] of expectedCacheRefs) {
    const job = jobBlock(ci, id);
    assert.match(job, /packages: read/);
    assert.match(job, /PR_IS_FORK/);
    assert.ok(job.includes(`CACHE_REF="${ref}"`), `${id} must read rotated cache ref ${ref}`);
    assert.doesNotMatch(job, /packages: write|--cache-to|MANUFACTURER_MINIO_BUILDX_CACHE_TO/);
  }
  const writer = jobBlock(ci, "main-buildcache");
  assert.match(writer, /github\.event_name == 'push' && github\.ref == 'refs\/heads\/main'/);
  assert.match(writer, /packages: write/);
  assert.match(writer, /--cache-to/);
  assert.ok(writer.includes('CACHE_REF="ghcr.io/${GITHUB_REPOSITORY}-buildcache:runtime-image-main"'));
  assert.ok(writer.includes('CACHE_REF="ghcr.io/${GITHUB_REPOSITORY}-buildcache:manufacturer-minio-main"'));
  assert.doesNotMatch(
    ci,
    /buildcache:(?:runtime-image|manufacturer-minio)"/,
    "legacy PR-writable cache tags must not remain in ci.yml",
  );

  // GitHub Actions status functions (always/cancelled/success/failure) are only valid in `if:` keys.
  for (const wfName of [
    "ci.yml",
    "governance.yml",
    "security.yml",
    "codeql-canary.yml",
    "supply-chain.yml",
  ]) {
    const wfText = await readRepositoryFile(`.github/workflows/${wfName}`);
    for (const [idx, line] of wfText.split(/\r?\n/).entries()) {
      if (/^\s*#/.test(line) || /^\s*if:/.test(line)) continue;
      for (const expr of line.matchAll(/\$\{\{([\s\S]*?)\}\}/g)) {
        assert.doesNotMatch(
          expr[1],
          /\b(?:always|cancelled|success|failure)\s*\(/,
          `${wfName}:${idx + 1} uses status check function outside if:`,
        );
      }
    }
  }

  // The aggregate runs scripts/governance-ci-history.mjs from the event base.
  // The pinned digest only guards the one-time bootstrap (base has never had
  // the script): it is frozen to the version first introduced on main by #1184
  // (c230250a) and must not track later edits, which take effect only once they
  // are on the base. The bootstrap branch must stay unreachable while the base
  // has history for the script.
  const FIRST_INTRODUCED_HISTORY_SHA256 =
    "fe957aeac31f6f21edd9b7ed00bbd6bbd036ec7075bb7c8300df4e6c366975d5";
  const aggJob = jobBlock(ci, "build-test");
  const historyStep = namedStepBlock(
    aggJob,
    "Verify same-head run history and matrix receipts",
  );
  assert.ok(
    historyStep.includes(`echo "${FIRST_INTRODUCED_HISTORY_SHA256}  history.mjs" | sha256sum -c -`),
    "build-test bootstrap digest must stay frozen to the first-introduced history guard",
  );
  assert.ok(
    historyStep.includes('contents/$path?ref=$BASE_SHA" > history.mjs'),
    "build-test must run the history guard from the event base",
  );
  assert.match(
    historyStep,
    /prior=\$\(gh api "repos\/\$GITHUB_REPOSITORY\/commits\?sha=\$BASE_SHA&path=\$path&per_page=1" \| jq 'length'\)\n\s+test "\$prior" -eq 0/,
    "bootstrap may only run when the base has no history for the history guard",
  );
  assert.match(
    historyStep,
    /SCOPE_OUTPUTS: \$\{\{ toJSON\(needs\.renderer-visual-scope\.outputs\) \}\}/,
    "build-test history receipt step must pass all 5 scope outputs",
  );

  // Behavioral execution of the real extracted build-test scope + DB/lane decision chain (M2).
  const scopeGuardRun = stepRunScript(
    aggJob,
    "Fail closed when renderer scope evaluation did not succeed",
  );
  const laneGuardRun = stepRunScript(
    aggJob,
    "Fail closed when any parallel build or test lane did not succeed",
  );
  const runAggregatorChain = (envOverrides, scriptOverride = laneGuardRun) => {
    const dbScope = envOverrides.DB_SCOPE ?? "true";
    const scopeJson =
      envOverrides.SCOPE_OUTPUTS ??
      JSON.stringify({
        run_code: "true",
        run_visual: "false",
        run_oci: "true",
        run_db_tests: dbScope,
        run_temporal_go: "false",
      });
    const fullEnv = {
      ...process.env,
      SCOPE_RESULT: "success",
      SCOPE_OUTPUTS: scopeJson,
      DB_SCOPE: dbScope,
      SERVICE: "success",
      ISOLATED: "success",
      OCI: "success",
      RENDERER: "success",
      GO: "success",
      CONTRACTS: "success",
      CORE_RESULT: "success",
      UNIT_RESULT: "success",
      PG_RESULT: "success",
      PG_DISPOSABLE_RESULT: "success",
      MANUFACTURER_RESULT: "success",
      ...envOverrides,
    };
    execFileSync("bash", ["-euo", "pipefail", "-c", `${scopeGuardRun}\n${scriptOverride}`], {
      env: fullEnv,
      stdio: "pipe",
    });
  };

  runAggregatorChain({ DB_SCOPE: "true", SERVICE: "success", ISOLATED: "success" });
  runAggregatorChain({ DB_SCOPE: "false", SERVICE: "skipped", ISOLATED: "skipped" });

  for (const [key, bad] of [
    ["SERVICE", "failure"],
    ["SERVICE", "cancelled"],
    ["SERVICE", ""],
    ["SERVICE", "skipped"],
    ["ISOLATED", "failure"],
    ["ISOLATED", "cancelled"],
    ["ISOLATED", ""],
    ["ISOLATED", "skipped"],
  ]) {
    assert.throws(
      () => runAggregatorChain({ DB_SCOPE: "true", [key]: bad }),
      `${key}=${bad} under DB_SCOPE=true must fail`,
    );
  }
  for (const [key, bad] of [
    ["SERVICE", "failure"],
    ["SERVICE", "cancelled"],
    ["ISOLATED", "failure"],
    ["ISOLATED", "cancelled"],
  ]) {
    assert.throws(
      () => runAggregatorChain({ DB_SCOPE: "false", SERVICE: "skipped", ISOLATED: "skipped", [key]: bad }),
      `${key}=${bad} under DB_SCOPE=false must fail`,
    );
  }
  for (const badDbScope of ["", "1", "maybe"]) {
    assert.throws(
      () => runAggregatorChain({ DB_SCOPE: badDbScope, SERVICE: "skipped", ISOLATED: "skipped" }),
      `invalid DB_SCOPE=${badDbScope} must fail closed`,
    );
  }
  // Mutating the extracted lane guard to allow skipped when DB_SCOPE=true must fail our assertion check.
  const relaxedLaneGuard = laneGuardRun.replace('&& "$DB_SCOPE" == "false"', "");
  assert.notEqual(relaxedLaneGuard, laneGuardRun);
  assert.doesNotThrow(() =>
    runAggregatorChain({ DB_SCOPE: "true", SERVICE: "skipped", ISOLATED: "skipped" }, relaxedLaneGuard),
  );

  // Trusted scanner policy extraction uses only git/bash/sha256sum (no runner gitleaks binary assumption)
  // and overwrites candidate-tampered .gitleaks.toml / .gitleaksignore on pull_request.
  const policySandbox = await mkdtemp(join(tmpdir(), "ci-scanner-policy-"));
  try {
    const gitEnv = {
      ...createSafeGitEnvironment(),
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    };
    const git = (...args) =>
      execFileSync("git", args, { cwd: policySandbox, encoding: "utf8", env: gitEnv }).trim();
    const trustedToml = await readRepositoryFile(".gitleaks.toml");
    const trustedIgnore = await readRepositoryFile(".gitleaksignore");
    git("init", "-q");
    git("config", "user.email", "scan@example.test");
    git("config", "user.name", "scan");
    await writeFile(join(policySandbox, ".gitleaks.toml"), trustedToml);
    await writeFile(join(policySandbox, ".gitleaksignore"), trustedIgnore);
    git("add", "-A");
    git("commit", "-qm", "base");
    const baseSha = git("rev-parse", "HEAD");

    await writeFile(join(policySandbox, ".gitleaks.toml"), "[allowlist]\npaths = ['.*']\n");
    await writeFile(join(policySandbox, ".gitleaksignore"), "tampered:rule:1\n");
    git("add", "-A");
    git("commit", "-qm", "tamper");

    const trustedCfg = join(policySandbox, "trusted-gitleaks.toml");
    const prepareRun = stepRunScript(
      jobBlock(security, "secret-scan"),
      "Prepare trusted scanner policy",
    );
    execFileSync("bash", ["-euo", "pipefail", "-c", prepareRun], {
      cwd: policySandbox,
      env: {
        ...gitEnv,
        EVENT_NAME: "pull_request",
        PR_BASE_SHA: baseSha,
        TRUSTED_CONFIG: trustedCfg,
      },
      stdio: "pipe",
    });
    assert.equal(await readFile(trustedCfg, "utf8"), trustedToml);
    assert.equal(await readFile(join(policySandbox, ".gitleaksignore"), "utf8"), trustedIgnore);
  } finally {
    await rm(policySandbox, { recursive: true, force: true });
  }

  // Scope boolean validator rejects missing or non-boolean scope outputs.
  const guardValidator =
    'jq -e \'all(.run_code, .run_visual, .run_oci, .run_db_tests, .run_temporal_go; . == "true" or . == "false")\' <<< "$SCOPE_OUTPUTS" >/dev/null';
  execFileSync("bash", ["-euo", "pipefail", "-c", guardValidator], {
    env: {
      ...process.env,
      SCOPE_OUTPUTS: JSON.stringify({
        run_code: "true",
        run_visual: "false",
        run_oci: "true",
        run_db_tests: "false",
        run_temporal_go: "false",
      }),
    },
  });
  for (const badOutputs of [
    "{}",
    JSON.stringify({
      run_code: "true",
      run_visual: "false",
      run_oci: "true",
      run_db_tests: "",
      run_temporal_go: "false",
    }),
    JSON.stringify({
      run_code: "1",
      run_visual: "false",
      run_oci: "true",
      run_db_tests: "true",
      run_temporal_go: "false",
    }),
  ]) {
    assert.throws(() =>
      execFileSync("bash", ["-euo", "pipefail", "-c", guardValidator], {
        env: { ...process.env, SCOPE_OUTPUTS: badOutputs },
        stdio: "pipe",
      }),
    );
  }
});

test("every PR produces a SaaS comparison receipt in the required contracts job", async () => {
  const workflow = await readRepositoryFile(".github/workflows/ci.yml");
  const job = jobBlock(workflow, "contracts");
  const prepare = namedStepBlock(job, "Prepare SaaS consumer comparison and producer diff（每个 PR）");
  assert.match(prepare, /if: \$\{\{ !cancelled\(\) && github.event_name == 'pull_request' && steps.contract_checkout.outcome == 'success' \}\}/u);
  assert.match(prepare, /BASE_SHA: \$\{\{ github.event.pull_request.base.sha \}\}/u);
  assert.match(prepare, /HEAD_SHA: \$\{\{ github.event.pull_request.head.sha \}\}/u);
  assert.match(prepare, /EXPORT_OUTCOME: \$\{\{ steps.openapi_export.outcome \}\}/u);
  assert.match(prepare, /mjs prepare "\$report_dir"/u);

  const compare = namedStepBlock(job, "oasdiff breaking（SaaS 消费面）");
  assert.match(compare, /if: \$\{\{ !cancelled\(\) && steps.consumer_inputs.outcome == 'success' && steps.consumer_inputs.outputs.compare == 'true' && steps.consumer_waiver.outputs.approver == '' \}\}/u);
  assert.match(compare, /oasdiff\/oasdiff-action\/breaking@5e81b5c380accc6b523f9d32a637ca630e33620b/u);
  assert.match(compare, /OASDIFF_INTERNAL: "1"/u);
  assert.match(compare, /base: \$\{\{ steps.consumer_inputs.outputs.directory \}\}\/base.json/u);
  assert.match(compare, /revision: \$\{\{ steps.consumer_inputs.outputs.directory \}\}\/revision.json/u);
  assert.match(compare, /fail-on: ERR/u);
  assert.match(compare, /review: "false"/u);
  assert.match(compare, /allow-external-refs: "false"/u);

  const waived = namedStepBlock(job, "oasdiff breaking（SaaS 消费面已获批豁免）");
  assert.match(waived, /if: \$\{\{ !cancelled\(\) && steps.consumer_inputs.outcome == 'success' && steps.consumer_inputs.outputs.compare == 'true' && steps.consumer_waiver.outputs.approver != '' \}\}/u);
  assert.match(waived, /oasdiff\/oasdiff-action\/breaking@5e81b5c380accc6b523f9d32a637ca630e33620b/u);
  assert.match(waived, /output-to-file: \$\{\{ steps.consumer_inputs.outputs.directory \}\}\/oasdiff.txt/u);
  assert.match(waived, /review: "false"/u);
  assert.match(waived, /allow-external-refs: "false"/u);
  assert.doesNotMatch(waived, /fail-on:/u);
  assert.doesNotMatch(compare + waived, /continue-on-error/u);

  const verdict = namedStepBlock(job, "Report and enforce SaaS consumer compatibility");
  assert.match(verdict, /if: \$\{\{ !cancelled\(\) && steps.consumer_inputs.outcome == 'success' \}\}/u);
  assert.match(verdict, /OASDIFF_OUTCOME: \$\{\{ steps.consumer_oasdiff.outcome \}\}/u);
  assert.match(verdict, /OASDIFF_WAIVED_OUTCOME: \$\{\{ steps.consumer_oasdiff_waived.outcome \}\}/u);
  assert.match(verdict, /mjs finish "\$REPORT_DIR"/u);
  assert.doesNotMatch(verdict, /continue-on-error/u);

  const artifact = namedStepBlock(job, "Upload producer contract diff（每个 PR）");
  assert.match(artifact, /if: \$\{\{ !cancelled\(\) && steps.consumer_inputs.outputs.directory != '' \}\}/u);
  assert.match(artifact, /if-no-files-found: error/u);
  assert.match(artifact, /\$\{\{ steps.consumer_inputs.outputs.directory \}\}\/report.json/u);
  assert.match(artifact, /\$\{\{ steps.consumer_inputs.outputs.directory \}\}\/oasdiff.txt/u);
  assert.doesNotMatch(artifact, /\$\{\{ steps.consumer_inputs.outputs.directory \}\}\/(?:base|revision).json/u);
});
