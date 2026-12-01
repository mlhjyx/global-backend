import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { createSafeGitEnvironment } from "./safe-git-environment.mjs";

const repository = "mlhjyx/gain-saas";
const manifestPath = "packages/engine-client/used-operations.json";
const pinPath = "packages/contracts/consumers/gain-saas.json";
const openapiPath = "packages/contracts/openapi/openapi.json";
const methods = [
  "get",
  "put",
  "post",
  "delete",
  "options",
  "head",
  "patch",
  "trace",
];
const shaPattern = /^(?!0{40}$)[a-f0-9]{40}$/u;

const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const key = (method, path) => method.toUpperCase() + " " + path;
const writeJson = (file, value) =>
  writeFileSync(file, JSON.stringify(value, null, 2) + "\n");

export function digest(bytes) {
  return createHash("sha256").update(bytes).digest("hex");
}

export function verifyManifest(bytes, expected) {
  assert.match(expected, /^[a-f0-9]{64}$/u, "Invalid manifest SHA-256 pin");
  assert.equal(digest(bytes), expected, "SaaS manifest SHA-256 mismatch");
  const { schemaVersion, operations } = JSON.parse(bytes);
  assert.ok(
    schemaVersion === 1 && Array.isArray(operations) && operations.length > 0,
    "Unsupported or empty SaaS manifest",
  );
  const seen = new Set();
  for (const entry of operations) {
    assert.ok(
      object(entry) &&
        typeof entry.method === "string" &&
        methods.includes(entry.method.toLowerCase()) &&
        entry.method === entry.method.toUpperCase() &&
        typeof entry.path === "string" &&
        /^\/(?:[\w.-]+|\{[\w.-]+\})(?:\/(?:[\w.-]+|\{[\w.-]+\}))*$/u.test(
          entry.path,
        ) &&
        Array.isArray(entry.sources) &&
        entry.sources.length > 0 &&
        entry.sources.every(
          (file) =>
            typeof file === "string" &&
            /^(?:[\w.-]+\/)+[\w.-]+$/u.test(file) &&
            !file.split("/").some((part) => part === ".." || part === "."),
        ),
      "Invalid operation or source in SaaS manifest",
    );
    const id = key(entry.method, entry.path);
    assert.ok(!seen.has(id), "Duplicate operation in SaaS manifest");
    seen.add(id);
  }
  return operations;
}

function readPublicGitHubFile(url, token) {
  return execFileSync(
    "curl",
    [
      "--disable",
      "--fail",
      "--silent",
      "--show-error",
      "--proto",
      "=https",
      "--connect-timeout",
      "10",
      "--max-time",
      "30",
      "--max-filesize",
      "1048576",
      ...(token ? ["--header", "@-"] : []),
      url,
    ],
    {
      input: token ? `Authorization: Bearer ${token}\n` : undefined,
      maxBuffer: 1048576,
      timeout: 35000,
    },
  );
}

function readManifest(commit) {
  assert.match(commit, shaPattern, "A full SaaS commit SHA is required");
  return readPublicGitHubFile(
    "https://raw.githubusercontent.com/" +
      repository +
      "/" +
      commit +
      "/" +
      manifestPath,
  );
}

function assertSaasAncestor(commit, descendant) {
  assert.match(commit, shaPattern, "A full SaaS commit SHA is required");
  assert.ok(descendant === "main" || shaPattern.test(descendant));
  // GitHub only returns changed files and patches on the first comparison page.
  const comparison = JSON.parse(
    readPublicGitHubFile(
      "https://api.github.com/repos/" +
        repository +
        "/compare/" +
        commit +
        "..." + descendant + "?per_page=1&page=2",
      process.env.GITHUB_TOKEN,
    ),
  );
  assert.ok(
    ["ahead", "identical"].includes(comparison.status) &&
      comparison.base_commit?.sha === commit &&
      comparison.merge_base_commit?.sha === commit,
    "SaaS pin " + commit + " is not an ancestor of " + descendant,
  );
}

function readPin(bytes) {
  const pin = JSON.parse(bytes);
  assert.ok(
    pin.repository === repository &&
      pin.manifest === manifestPath &&
      typeof pin.retrievedAt === "string" &&
      Number.isFinite(Date.parse(pin.retrievedAt)),
    "Invalid SaaS consumer pin",
  );
  return pin;
}

function selectOperations(spec, used) {
  const paths = Object.fromEntries(
    Object.entries(spec.paths).flatMap(([path, item]) => {
      const entries = Object.entries(item).filter(
        ([method]) => methods.includes(method) && used.has(key(method, path)),
      );
      if (!entries.length) return [];
      const pathMetadata = Object.entries(item).filter(
        ([name]) => !methods.includes(name),
      );
      return [[path, Object.fromEntries([...pathMetadata, ...entries])]];
    }),
  );
  return { ...spec, paths };
}

function git(args) {
  return execFileSync("git", args, {
    env: createSafeGitEnvironment(),
    maxBuffer: 16 * 1024 * 1024,
    timeout: 60000,
  });
}

function readConsumer(base, merge) {
  const hasBasePin =
    git(["ls-tree", "-z", "--name-only", base, "--", pinPath]).length > 0;
  const candidateBytes = git(["show", merge + ":" + pinPath]);
  const baseBytes = hasBasePin
    ? git(["show", base + ":" + pinPath])
    : candidateBytes;
  const pin = readPin(baseBytes);
  if (!hasBasePin) assertSaasAncestor(pin.commit, "main");
  const manifest = verifyManifest(readManifest(pin.commit), pin.sha256);
  if (baseBytes.equals(candidateBytes)) return manifest;

  const updated = readPin(candidateBytes);
  assertSaasAncestor(updated.commit, "main");
  if (pin.commit !== updated.commit) {
    assertSaasAncestor(pin.commit, updated.commit);
  }
  // The newer, merged consumer manifest is the compatibility boundary. It can
  // release operations SaaS has retired, while every operation it still uses
  // must exist in the candidate and is still covered by the producer diff.
  return verifyManifest(
    readManifest(updated.commit),
    updated.sha256,
  );
}

function prepare(directory) {
  const { BASE_SHA: base, HEAD_SHA: head, GITHUB_SHA: merge } = process.env;
  for (const commit of [base, head, merge])
    assert.match(commit, shaPattern, "Missing immutable PR identity");
  assert.equal(
    git(["rev-parse", "HEAD"]).toString().trim(),
    merge,
    "Expected the PR merge checkout",
  );
  const parents = git(["cat-file", "commit", merge])
    .toString()
    .split("\n\n", 1)[0]
    .split("\n")
    .filter((line) => line.startsWith("parent "))
    .map((line) => line.slice(7));
  assert.deepEqual(
    parents,
    [base, head],
    "PR merge checkout does not match event base and head",
  );

  // On the shallow checkout, fetch only the exact event base if it is absent.
  try {
    git(["cat-file", "-e", base + "^{commit}"]);
  } catch {
    git(["fetch", "--depth=1", "--no-tags", "origin", base]);
  }
  const before = git(["show", base + ":" + openapiPath]);
  const committed = git(["show", merge + ":" + openapiPath]);
  const after = readFileSync(openapiPath);
  assert.ok(
    after.equals(committed),
    "Candidate export differs from the committed OpenAPI",
  );

  const candidate = JSON.parse(after);
  const manifest = readConsumer(base, merge);
  const used = new Set();
  for (const { method, path } of manifest) {
    assert.ok(
      Object.hasOwn(candidate.paths[path] ?? {}, method.toLowerCase()),
      "Candidate is missing an operation used by SaaS: " + key(method, path),
    );
    used.add(key(method, path));
  }
  mkdirSync(directory, { recursive: true });
  writeJson(
    join(directory, "base.json"),
    selectOperations(JSON.parse(before), used),
  );
  writeJson(
    join(directory, "revision.json"),
    selectOperations(candidate, used),
  );
}

function main([command, argument]) {
  if (command === "update-pin") {
    const bytes = readManifest(argument);
    const sha256 = digest(bytes);
    const operations = verifyManifest(bytes, sha256);
    writeJson(pinPath, {
      repository,
      commit: argument,
      manifest: manifestPath,
      sha256,
      retrievedAt: new Date().toISOString(),
    });
    console.log(
      "Pinned " + operations.length + " SaaS operations at " + argument,
    );
    return;
  }

  assert.ok(
    argument && command === "prepare",
    "Expected prepare or update-pin",
  );
  prepare(argument);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main(process.argv.slice(2));
}
