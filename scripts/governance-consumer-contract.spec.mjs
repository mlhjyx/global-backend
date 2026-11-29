import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { createSafeGitEnvironment } from "./safe-git-environment.mjs";
import {
  compareContracts,
  compatibility,
  digest,
  verifyManifest,
} from "./governance-consumer-contract.mjs";

const usedPath = "/api/v1/widgets/{id}";
const sources = ["apps/server/src/bff/routes.ts"];
const used = { method: "POST", path: usedPath, sources };
const op = {
  operationId: "createWidget",
  requestBody: {
    required: true,
    content: {
      "application/json": { schema: { $ref: "#/components/schemas/Input" } },
    },
  },
  responses: {
    200: {
      description: "Widget",
      content: {
        "application/json": { schema: { $ref: "#/components/schemas/Output" } },
      },
    },
  },
};
const base = {
  openapi: "3.0.0",
  info: { title: "Test", version: "1" },
  paths: {
    [usedPath]: {
      parameters: [
        { in: "path", name: "id", required: true, schema: { type: "string" } },
      ],
      post: op,
    },
  },
  components: {
    schemas: {
      Input: { type: "object", properties: { name: { type: "string" } } },
      Output: {
        type: "object",
        properties: { id: { type: "string" } },
        required: ["id"],
      },
    },
  },
};

test("exact path and method are mandatory, even if an endpoint is renamed", () => {
  const candidate = structuredClone(base);
  candidate.paths[usedPath].get = candidate.paths[usedPath].post;
  delete candidate.paths[usedPath].post;
  const result = compareContracts(base, candidate, [used]);
  assert.deepEqual(result.missing, [used]);
  assert.equal(
    result.changes.find((change) => change.method === "POST").kind,
    "removed",
  );
  assert.equal(compatibility(result, "success", true, false), "breaking");
});

test("new unused operations are reported without adding methods to the consumer comparison", () => {
  const candidate = structuredClone(base);
  candidate.paths[usedPath].get = {
    operationId: "getWidget",
    responses: op.responses,
  };
  const result = compareContracts(base, candidate, [used]);
  assert.equal(result.compare, false);
  assert.equal(result.revision.paths[usedPath].get, undefined);
  assert.deepEqual(
    result.changes.map(({ kind, method, operationId, sources }) => ({
      kind,
      method,
      operationId,
      sources,
    })),
    [{ kind: "added", method: "GET", operationId: "getWidget", sources: [] }],
  );
  assert.equal(compatibility(result, "skipped", false, false), "compatible");
});

test("shared request and response schemas are attributed to the calling operation", () => {
  const candidate = structuredClone(base);
  candidate.components.schemas.Input.required = ["name"];
  candidate.components.schemas.Output.properties.id.type = "integer";
  const result = compareContracts(base, candidate, [used]);
  assert.equal(result.compare, true);
  const [change] = result.changes;
  assert.deepEqual(change.sources, sources);
  assert.ok(
    change.fields.some(
      ({ path, after }) =>
        path.includes("/requestBody/") &&
        path.endsWith("/required") &&
        after.includes("name"),
    ),
  );
  assert.ok(
    change.fields.some(
      ({ path, after }) =>
        path.includes("/responses/200/") &&
        path.endsWith("/properties/id/type") &&
        after === "integer",
    ),
  );
});

test("digest mismatch and invalid manifest fail closed", () => {
  const bytes = JSON.stringify({ schemaVersion: 1, operations: [used] });
  assert.deepEqual(verifyManifest(bytes, digest(bytes)), [used]);
  assert.throws(() => verifyManifest(bytes + " ", digest(bytes)), /SHA-256/);
  for (const operations of [
    [],
    [used, used],
    [{ ...used, sources: ["../secret"] }],
    [{ ...used, method: "post" }],
    [{ ...used, path: "/api/v1/widgets?id=7" }],
  ]) {
    const invalid = JSON.stringify({ schemaVersion: 1, operations });
    assert.throws(() => verifyManifest(invalid, digest(invalid)), /manifest/i);
  }
});

test("only confirmed breaking can be waived, and the comparison must still finish", () => {
  const candidate = structuredClone(base);
  candidate.components.schemas.Input.required = ["name"];
  const result = compareContracts(base, candidate, [used]);
  assert.equal(compatibility(result, "failure", true, false), "breaking");
  assert.equal(
    compatibility(result, "failure", true, true),
    "breaking-approved",
  );
  assert.equal(
    compatibility(result, "failure", false, true),
    "comparison-failed",
  );
  assert.equal(
    compatibility(result, "skipped", false, true),
    "comparison-failed",
  );
  assert.equal(compatibility(result, "success", true, true), "compatible");
});

test(
  "real oasdiff distinguishes required request changes, response types and additive operations",
  {
    skip: !process.env.OASDIFF_BIN,
  },
  () => {
    const directory = mkdtempSync(join(tmpdir(), "consumer-contract-"));
    try {
      for (const [name, mutate, expected] of [
        [
          "deleted consumed operation",
          (candidate) => delete candidate.paths[usedPath],
          1,
        ],
        [
          "new required request field",
          (candidate) => {
            candidate.components.schemas.Input.required = ["name"];
          },
          1,
        ],
        [
          "changed response type",
          (candidate) => {
            candidate.components.schemas.Output.properties.id.type = "integer";
          },
          1,
        ],
        [
          "added unused operation",
          (candidate) => {
            candidate.paths[usedPath].get = {
              operationId: "getWidget",
              responses: op.responses,
            };
          },
          0,
        ],
      ]) {
        const candidate = structuredClone(base);
        mutate(candidate);
        const { baseline, revision } = compareContracts(base, candidate, [
          used,
        ]);
        const before = join(directory, "before.json");
        const after = join(directory, "after.json");
        writeFileSync(before, JSON.stringify(baseline));
        writeFileSync(after, JSON.stringify(revision));
        const result = spawnSync(
          process.env.OASDIFF_BIN,
          [
            "breaking",
            before,
            after,
            "--fail-on",
            "ERR",
            "--allow-external-refs=false",
          ],
          {
            cwd: directory,
            encoding: "utf8",
            env: { ...process.env, OASDIFF_INTERNAL: "1" },
          },
        );
        assert.ifError(result.error);
        assert.equal(
          result.status,
          expected,
          name + "\n" + result.stdout + result.stderr,
        );
      }
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  },
);

test("CLI binds the report to the merge tree and rejects a tampered or unavailable pin", () => {
  const directory = mkdtempSync(join(tmpdir(), "consumer-cli-"));
  const git = (...args) =>
    execFileSync("git", args, {
      cwd: directory,
      encoding: "utf8",
      env: createSafeGitEnvironment(),
    }).trim();
  try {
    for (const subdir of [
      "packages/contracts/openapi",
      "packages/contracts/consumers",
      "bin",
    ]) {
      mkdirSync(join(directory, subdir), { recursive: true });
    }
    const spec = "packages/contracts/openapi/openapi.json";
    const pin = "packages/contracts/consumers/gain-saas.json";
    const manifest = JSON.stringify({ schemaVersion: 1, operations: [used] });
    const save = (path, data) =>
      writeFileSync(join(directory, path), JSON.stringify(data));
    const report = (file) =>
      JSON.parse(readFileSync(join(directory, "report", file), "utf8"));
    save(spec, base);
    save(pin, {
      repository: "mlhjyx/gain-saas",
      manifest: "packages/engine-client/used-operations.json",
      commit: "1".repeat(40),
      sha256: digest(manifest),
      retrievedAt: "2026-11-30T00:00:00Z",
    });
    writeFileSync(join(directory, "manifest.json"), manifest);
    writeFileSync(
      join(directory, "bin/curl"),
      "#!/bin/sh\nexec cat manifest.json\n",
      { mode: 0o755 },
    );

    git("init", "-q");
    git("config", "user.name", "Contract fixture");
    git("config", "user.email", "fixture@example.invalid");
    git("add", "packages");
    git("commit", "-qm", "base");
    const baseSha = git("rev-parse", "HEAD");
    git("checkout", "-qb", "pr");
    writeFileSync(join(directory, "docs.md"), "docs-only PR");
    git("add", "docs.md");
    git("commit", "-qm", "PR");
    const head = git("rev-parse", "HEAD");
    git("checkout", "-q", "--detach", baseSha);
    git("merge", "-q", "--no-ff", "--no-edit", head);
    const merge = git("rev-parse", "HEAD");
    const script = fileURLToPath(
      new URL("./governance-consumer-contract.mjs", import.meta.url),
    );
    const invoke = (command, env = {}) =>
      spawnSync(process.execPath, [script, command, "report"], {
        cwd: directory,
        encoding: "utf8",
        env: {
          ...process.env,
          BASE_SHA: baseSha,
          HEAD_SHA: head,
          GITHUB_SHA: merge,
          RUN_CODE: "false",
          GITHUB_OUTPUT: "output.txt",
          GITHUB_STEP_SUMMARY: "summary.md",
          PATH: join(directory, "bin") + ":" + process.env.PATH,
          ...env,
        },
      });

    const prepared = invoke("prepare");
    assert.equal(prepared.status, 0, prepared.stderr);
    assert.equal(invoke("finish").status, 0);
    assert.equal(report("report.json").conclusion, "compatible");
    assert.equal(report("report.json").candidate.merge, merge);
    assert.equal(report("report.json").consumer.operationCount, 1);
    assert.match(
      readFileSync(join(directory, "summary.md"), "utf8"),
      /更改的操作数 0/u,
    );

    const comparison = { ...report("report.json"), compare: true };
    for (const [outcome, output, status, conclusion] of [
      [
        "success",
        "1 changes: 1 error, 0 warning, 0 info\n",
        0,
        "breaking-approved",
      ],
      ["success", "1 changes: 0 error, 1 warning, 0 info\n", 0, "compatible"],
      ["success", "No breaking changes\n", 0, "compatible"],
      ["success", "unexpected output\n", 1, "comparison-failed"],
      [
        "failure",
        "1 changes: 1 error, 0 warning, 0 info\n",
        1,
        "comparison-failed",
      ],
      ["skipped", "No breaking changes\n", 1, "comparison-failed"],
    ]) {
      save("report/report.json", comparison);
      writeFileSync(join(directory, "report", "oasdiff.txt"), output);
      const finished = invoke("finish", {
        OASDIFF_OUTCOME: "skipped",
        OASDIFF_WAIVED_OUTCOME: outcome,
        WAIVER_APPROVER: "fixture-owner",
      });
      assert.equal(finished.status, status, finished.stderr);
      assert.equal(report("report.json").conclusion, conclusion);
    }

    assert.equal(invoke("prepare", { HEAD_SHA: baseSha }).status, 1);
    assert.match(report("failure.json").error, /event base and head/u);
    writeFileSync(join(directory, "manifest.json"), manifest + " ");
    assert.equal(invoke("prepare").status, 1);
    assert.match(report("failure.json").error, /SHA-256 mismatch/u);
    rmSync(join(directory, "manifest.json"));
    assert.equal(invoke("prepare").status, 1);
    assert.equal(report("failure.json").conclusion, "input-failed");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
