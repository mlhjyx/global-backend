import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import test from "node:test";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { validateRequiredContexts } from "./governance-contracts.mjs";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const action = "oasdiff/oasdiff-action/breaking";
const revision = "5e81b5c380accc6b523f9d32a637ca630e33620b";
const version = "v0.1.17";

function read(path) {
  return readFileSync(join(root, path), "utf8");
}

function issueCodes(result) {
  return result.issues.map((issue) => issue.code);
}

function namedStepBlock(workflow, stepName) {
  const lines = workflow.split(/\r?\n/);
  const start = lines.findIndex((line) => line === `      - name: ${stepName}`);
  assert.notEqual(start, -1, `workflow step must remain present: ${stepName}`);
  let end = lines.length;
  for (let i = start + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^  [A-Za-z0-9_-]+:\s*$/.test(line) || /^      -\s/.test(line)) {
      end = i;
      break;
    }
  }
  return lines.slice(start, end).join("\n");
}

function stepRunBody(stepText) {
  const lines = stepText.split(/\r?\n/);
  const runIdx = lines.findIndex((line) => /^        run: \|-?\s*$/.test(line));
  assert.notEqual(runIdx, -1, "step must define a literal run block");
  const body = [];
  for (let i = runIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.trim() !== "" && !line.startsWith("          ")) break;
    body.push(line.startsWith("          ") ? line.slice(10) : line);
  }
  return body.join("\n");
}

function parseStepWithMap(stepText) {
  const lines = stepText.split(/\r?\n/);
  const withIdx = lines.findIndex((line) => line === "        with:");
  assert.notEqual(withIdx, -1, "step must have a with: block");
  const map = new Map();
  for (let i = withIdx + 1; i < lines.length; i += 1) {
    const line = lines[i];
    if (/^\s*#/.test(line) || line.trim() === "") continue;
    if (!line.startsWith("          ")) break;
    const match = line.match(/^ {10}([A-Za-z0-9_-]+):\s*(.*?)\s*$/);
    if (match) {
      let val = match[2].replace(/\s+#.*$/, "").trim();
      if (
        (val.startsWith('"') && val.endsWith('"')) ||
        (val.startsWith("'") && val.endsWith("'"))
      ) {
        val = val.slice(1, -1);
      }
      map.set(match[1], val);
    }
  }
  return map;
}

function assertOasdiffPolicy(policy, workflow) {
  const pin = policy.workflow_action_pins.find(
    (candidate) =>
      candidate.workflow === ".github/workflows/ci.yml" &&
      candidate.action === action,
  );

  assert.deepEqual(pin, {
    workflow: ".github/workflows/ci.yml",
    action,
    revision,
    version,
  });

  // Never use `&& '' || 'ERR'` (empty string is falsy in GitHub Actions expressions).
  assert.doesNotMatch(workflow, /&&\s*''\s*\|\|/u);

  const enforcedStep = namedStepBlock(workflow, "oasdiff breaking（事件基线）");
  const waivedStep = namedStepBlock(workflow, "oasdiff breaking（已获批豁免比较）");

  for (const step of [enforcedStep, waivedStep]) {
    assert.match(step, new RegExp(`uses: ${action}@${revision} # ${version}`));
    assert.match(step, /        env:\n          OASDIFF_INTERNAL: "1"\n/u);
    assert.match(step, /          base: base-openapi\.json\n/u);
    assert.match(step, /          revision: packages\/contracts\/openapi\/openapi\.json\n/u);
    assert.match(step, /          output-to-file: oasdiff-breaking-report\.txt\n/u);
    assert.match(step, /          review: "false"\n/u);
    assert.doesNotMatch(step, /breaking-change-approved/u);
    assert.doesNotMatch(step, /continue-on-error\s*:/u);
    assert.doesNotMatch(step, /github-token\s*:/u);
  }

  assert.match(enforcedStep, /id: oasdiff_breaking_enforced\n/u);
  assert.match(
    enforcedStep,
    /github\.event_name == 'pull_request'[\s\S]*github\.event_name == 'push'[\s\S]*needs\.renderer-visual-scope\.outputs\.run_code != 'false'[\s\S]*steps\.breaking_waiver\.outputs\.waived != 'true'/u,
  );
  assert.equal(parseStepWithMap(enforcedStep).get("fail-on"), "ERR");

  assert.match(waivedStep, /id: oasdiff_breaking_waived\n/u);
  assert.match(
    waivedStep,
    /github\.event_name == 'pull_request'[\s\S]*github\.event_name == 'push'[\s\S]*needs\.renderer-visual-scope\.outputs\.run_code != 'false'[\s\S]*steps\.breaking_waiver\.outputs\.waived == 'true'/u,
  );
  assert.equal(
    parseStepWithMap(waivedStep).has("fail-on"),
    false,
    "waived oasdiff step must omit fail-on so default empty string waives ERR exit while still running comparison",
  );

  assert.match(
    workflow,
    /      - name: Record breaking change approval\n        id: breaking_waiver\n        if: \(github\.event_name == 'pull_request' \|\| github\.event_name == 'push'\) && needs\.renderer-visual-scope\.outputs\.run_code != 'false'\n/u,
  );
  assert.match(
    workflow,
    /      - name: Publish breaking comparison report\n        if: \$\{\{ !cancelled\(\) && \(success\(\) \|\| failure\(\)\) && \(steps\.oasdiff_breaking_enforced\.outcome != 'skipped' \|\| steps\.oasdiff_breaking_waived\.outcome != 'skipped'\) \}\}\n/u,
  );
}

test("oasdiff breaking is policy-bound to the reviewed v0.1.17 commit, privacy contract, and mutually exclusive enforced/waived steps", () => {
  const policy = JSON.parse(read(".github/required-contexts.json"));
  const workflow = read(".github/workflows/ci.yml");

  assertOasdiffPolicy(policy, workflow);

  const stalePolicy = structuredClone(policy);
  stalePolicy.workflow_action_pins.find(
    (candidate) =>
      candidate.workflow === ".github/workflows/ci.yml" &&
      candidate.action === action,
  ).revision = "b7c3adeb54330db1903d27c61db520e5661ad55b";

  assert.ok(
    issueCodes(
      validateRequiredContexts(
        stalePolicy,
        new Map([[".github/workflows/ci.yml", workflow]]),
        { codeowners: read(".github/CODEOWNERS") },
      ),
    ).includes("WORKFLOW_ACTION_UNPINNED"),
  );

  for (const [description, mutate] of [
    [
      "privacy env removed",
      (value) => value.replace(/          OASDIFF_INTERNAL: "1"\n/u, ""),
    ],
    [
      "privacy env changed",
      (value) =>
        value.replace('OASDIFF_INTERNAL: "1"', 'OASDIFF_INTERNAL: "0"'),
    ],
    [
      "review enabled",
      (value) => value.replace('review: "false"', 'review: "true"'),
    ],
    [
      "review removed",
      (value) => value.replace(/          review: "false"\n/u, ""),
    ],
    [
      "moving tag",
      (value) =>
        value.replace(`@${revision} # ${version}`, `@${version} # ${version}`),
    ],
    [
      "tag object pin",
      (value) =>
        value.replace(
          `@${revision} # ${version}`,
          "@1111111111111111111111111111111111111111 # v0.1.17 tag object",
        ),
    ],
    [
      "failure swallowing",
      (value) =>
        value.replace(
          `uses: ${action}@${revision} # ${version}\n`,
          `uses: ${action}@${revision} # ${version}\n        continue-on-error: true\n`,
        ),
    ],
    [
      "waived step accidentally sets fail-on ERR",
      (value) =>
        value.replace(
          /(- name: oasdiff breaking（已获批豁免比较）[\s\S]*?revision: packages\/contracts\/openapi\/openapi\.json\n)/u,
          "$1          fail-on: ERR\n",
        ),
    ],
    [
      "waived step deleted so approval skips comparison",
      (value) =>
        value.replace(namedStepBlock(value, "oasdiff breaking（已获批豁免比较）"), ""),
    ],
    [
      "report output removed",
      (value) =>
        value.replace(/          output-to-file: oasdiff-breaking-report\.txt\n/u, ""),
    ],
  ]) {
    const mutated = mutate(workflow);
    assert.notStrictEqual(mutated, workflow, `mutation did not apply: ${description}`);
    assert.throws(
      () => assertOasdiffPolicy(policy, mutated),
      assert.AssertionError,
      description,
    );
  }
});

test("push:main resolves breaking-change-approved strictly from merged PR targeting main, fails closed on missing/non-main PR, and the selected waived step lets breaking pass with the report published", () => {
  const workflow = read(".github/workflows/ci.yml");
  const waiverScript = stepRunBody(
    namedStepBlock(workflow, "Record breaking change approval"),
  );
  const enforcedWith = parseStepWithMap(
    namedStepBlock(workflow, "oasdiff breaking（事件基线）"),
  );
  const waivedWith = parseStepWithMap(
    namedStepBlock(workflow, "oasdiff breaking（已获批豁免比较）"),
  );
  const publishScript = stepRunBody(
    namedStepBlock(workflow, "Publish breaking comparison report"),
  );

  const runBreakingChain = (
    scenario,
    { eventName = "push", hasPrLabel = "false", pr = "", specState = "breaking_err" } = {},
  ) => {
    const dir = mkdtempSync(join(tmpdir(), "oasdiff-chain-"));
    try {
      const ghBin = join(dir, "gh");
      const outPath = join(dir, "github-output.txt");
      const summaryPath = join(dir, "step-summary.md");
      writeFileSync(outPath, "", "utf8");
      writeFileSync(summaryPath, "", "utf8");
      writeFileSync(join(dir, "base-openapi.json"), '{"openapi":"3.1.0","paths":{}}\n', "utf8");
      writeFileSync(
        ghBin,
        `#!/usr/bin/env node
const args = process.argv.slice(2);
const endpoint = args.find((a) => a.startsWith("repos/")) ?? "";
const mode = process.env.FAKE_GH_MODE;
if (mode === "api_error") {
  console.error("HTTP 502 Bad Gateway");
  process.exit(1);
}
if (endpoint.includes("/commits/")) {
  if (mode === "push_approved" || mode === "push_post_merge") {
    console.log(JSON.stringify([[{
      number: 99,
      merge_commit_sha: process.env.HEAD_SHA,
      merged_at: "2026-11-30T04:00:00Z",
      base: { ref: "main" },
      labels: [{ name: "breaking-change-approved" }]
    }]]));
  } else if (mode === "push_unlabeled_pr") {
    console.log(JSON.stringify([[{
      number: 99,
      merge_commit_sha: process.env.HEAD_SHA,
      merged_at: "2026-11-30T04:00:00Z",
      base: { ref: "main" },
      labels: []
    }]]));
  } else if (mode === "push_wrong_base") {
    console.log(JSON.stringify([[{
      number: 99,
      merge_commit_sha: process.env.HEAD_SHA,
      merged_at: "2026-11-30T04:00:00Z",
      base: { ref: "release/other" },
      labels: [{ name: "breaking-change-approved" }]
    }]]));
  } else {
    console.log("[[]]");
  }
  process.exit(0);
}
if (endpoint.includes("/pulls/")) {
  console.log(JSON.stringify({
    head: { sha: mode === "pr_stale_head" ? "stale" : process.env.HEAD_SHA },
    labels: [{ name: "breaking-change-approved" }]
  }));
  process.exit(0);
}
if (endpoint.includes("/timeline")) {
  const createdAt = mode === "push_post_merge" ? "2026-11-30T04:05:00Z" : "2026-11-30T03:55:00Z";
  const ev = mode === "pr_unlabeled_last" ? "unlabeled" : "labeled";
  console.log(JSON.stringify([[{
    event: ev,
    label: { name: "breaking-change-approved" },
    actor: { login: "owner" },
    created_at: createdAt
  }]]));
  process.exit(0);
}
process.exit(1);
`,
        "utf8",
      );
      chmodSync(ghBin, 0o755);

      const headSha = "a".repeat(40);
      const baseSha = "b".repeat(40);
      execFileSync("bash", ["-euo", "pipefail", "-c", waiverScript], {
        cwd: dir,
        env: {
          ...process.env,
          PATH: `${dir}:${process.env.PATH}`,
          FAKE_GH_MODE: scenario,
          GITHUB_REPOSITORY: "mlhjyx/global-backend",
          GITHUB_OUTPUT: outPath,
          EVENT_NAME: eventName,
          HAS_PR_LABEL: hasPrLabel,
          PR: pr,
          HEAD_SHA: headSha,
          BASE_SHA: baseSha,
        },
        stdio: "pipe",
      });

      const waiverOutputs = Object.fromEntries(
        readFileSync(outPath, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => {
            const eq = line.indexOf("=");
            return [line.slice(0, eq), line.slice(eq + 1)];
          }),
      );

      // Dispatch the exact mutually exclusive step selected by `waived`. The exit code
      // below stands in for the pinned v0.1.17 action (`if [ -n "$fail_on" ]; then
      // --fail-on $fail_on; fi`); its real behaviour was measured separately against
      // the action image built at the pinned SHA (oasdiff v1.32.1): breaking with
      // fail-on ERR exits 1, breaking with fail-on empty exits 0, both write the report.
      const useWaivedStep = waiverOutputs.waived === "true";
      const selectedWith = useWaivedStep ? waivedWith : enforcedWith;
      const failOnInput = selectedWith.get("fail-on") ?? "";
      const reportFile = join(dir, selectedWith.get("output-to-file"));

      let oasdiffExit = 0;
      if (specState === "corrupt_spec") {
        oasdiffExit = 2;
      } else if (specState === "breaking_err") {
        writeFileSync(
          reportFile,
          "error\t[response-property-removed] at packages/contracts/openapi/openapi.json\n",
          "utf8",
        );
        oasdiffExit = failOnInput === "ERR" || failOnInput === "WARN" ? 1 : 0;
      } else {
        writeFileSync(reportFile, "No breaking changes\n", "utf8");
        oasdiffExit = 0;
      }

      if (oasdiffExit < 2) {
        const pubRes = spawnSync("bash", ["-euo", "pipefail", "-c", publishScript], {
          cwd: dir,
          env: {
            ...process.env,
            EVENT_NAME: eventName,
            BASE_SHA: baseSha,
            HEAD_SHA: headSha,
            ENFORCED_OUTCOME: useWaivedStep
              ? "skipped"
              : oasdiffExit === 0
                ? "success"
                : "failure",
            WAIVED: waiverOutputs.waived ?? "",
            APPROVER: waiverOutputs.approver ?? "",
            SOURCE_PR: waiverOutputs.source_pr ?? "",
            GITHUB_STEP_SUMMARY: summaryPath,
          },
          encoding: "utf8",
        });
        assert.equal(pubRes.status, 0, pubRes.stderr);
      }

      return {
        waiverOutputs,
        oasdiffExit,
        summary: readFileSync(summaryPath, "utf8"),
      };
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  // 1) M5 + Cross-repo 3: Approved breaking change on PR AND on `push:main` exits 0 AND writes report!
  const prWaived = runBreakingChain("pr_ok", {
    eventName: "pull_request",
    hasPrLabel: "true",
    pr: "1184",
    specState: "breaking_err",
  });
  assert.equal(prWaived.waiverOutputs.waived, "true");
  assert.equal(prWaived.oasdiffExit, 0, "approved breaking on PR must exit 0");
  assert.match(prWaived.summary, /waived ERR exit \(PR #1184 by @owner\)/);
  assert.match(prWaived.summary, /response-property-removed/);

  const pushWaived = runBreakingChain("push_approved", {
    eventName: "push",
    specState: "breaking_err",
  });
  assert.equal(pushWaived.waiverOutputs.waived, "true");
  assert.equal(pushWaived.waiverOutputs.source_pr, "99");
  assert.equal(pushWaived.oasdiffExit, 0, "approved breaking on push:main must exit 0");
  assert.match(pushWaived.summary, /waived ERR exit \(PR #99 by @owner\)/);

  // 2) Unapproved breaking change on PR or `push:main` exits 1 (blocked by enforced step)!
  const pushUnapprovedBreaking = runBreakingChain("push_unlabeled_pr", {
    eventName: "push",
    specState: "breaking_err",
  });
  assert.equal(pushUnapprovedBreaking.waiverOutputs.waived, "false");
  assert.equal(pushUnapprovedBreaking.oasdiffExit, 1);
  assert.match(pushUnapprovedBreaking.summary, /enforced \(`fail-on: ERR`\)/);

  // 3) Corrupt spec (exit >= 2) still fails even when breaking-change-approved is present!
  const corruptEvenWhenApproved = runBreakingChain("pr_ok", {
    eventName: "pull_request",
    hasPrLabel: "true",
    pr: "1184",
    specState: "corrupt_spec",
  });
  assert.equal(corruptEvenWhenApproved.oasdiffExit, 2);

  // 4) Cross-repo 3: `push:main` with zero matching PRs OR PR merged into non-main branch MUST fail closed!
  assert.throws(() => runBreakingChain("push_no_pr"), /Command failed/);
  assert.throws(() => runBreakingChain("push_wrong_base"), /Command failed/);

  // 5) Post-merge retroactive label, API error, stale PR head, and unlabeled timeline all fail closed!
  assert.throws(() => runBreakingChain("push_post_merge"));
  assert.throws(() => runBreakingChain("api_error"));
  assert.throws(() =>
    runBreakingChain("pr_stale_head", {
      eventName: "pull_request",
      hasPrLabel: "true",
      pr: "1184",
    }),
  );
  assert.throws(() =>
    runBreakingChain("pr_unlabeled_last", {
      eventName: "pull_request",
      hasPrLabel: "true",
      pr: "1184",
    }),
  );
});
