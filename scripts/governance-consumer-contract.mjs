import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  appendFileSync,
  mkdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { isDeepStrictEqual } from "node:util";
import { createSafeGitEnvironment } from "./safe-git-environment.mjs";

const repository = "mlhjyx/gain-saas";
const manifestPath = "packages/engine-client/used-operations.json";
const pinPath = "packages/contracts/consumers/gain-saas.json";
const openapiPath = "packages/contracts/openapi/openapi.json";
const eventsPath = "packages/contracts/events";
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
const approvalLabel = "breaking-change-approved";

const object = (value) =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const key = (method, path) => method.toUpperCase() + " " + path;
const escapePointer = (part) =>
  part.replaceAll("~", "~0").replaceAll("/", "~1");
const readJson = (file) => JSON.parse(readFileSync(file, "utf8"));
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

function readManifest(commit) {
  assert.match(commit, shaPattern, "A full SaaS commit SHA is required");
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
      "https://raw.githubusercontent.com/" +
        repository +
        "/" +
        commit +
        "/" +
        manifestPath,
    ],
    { maxBuffer: 1048576, timeout: 35000 },
  );
}

function readPin() {
  const pin = readJson(pinPath);
  assert.ok(
    pin.repository === repository &&
      pin.manifest === manifestPath &&
      typeof pin.retrievedAt === "string" &&
      Number.isFinite(Date.parse(pin.retrievedAt)),
    "Invalid SaaS consumer pin",
  );
  return pin;
}

// Resolve local JSON pointers once per section. Keeping references keyed by pointer
// preserves recursive schemas and lets the report show which endpoints share a change.
function referencedValues(value, spec) {
  const references = new Map();
  function visit(node) {
    if (Array.isArray(node)) {
      node.forEach(visit);
      return;
    }
    if (!object(node)) return;
    for (const [name, entry] of Object.entries(node)) {
      if (name !== "$ref" || typeof entry !== "string") {
        visit(entry);
        continue;
      }
      if (references.has(entry)) continue;
      assert.ok(
        entry.startsWith("#/"),
        "Only local OpenAPI references can be reported",
      );
      const resolved = decodeURIComponent(entry.slice(2))
        .split("/")
        .map((part) => part.replaceAll("~1", "/").replaceAll("~0", "~"))
        .reduce(
          (target, part) =>
            target && Object.hasOwn(target, part) ? target[part] : undefined,
          spec,
        );
      assert.ok(
        resolved !== undefined,
        "Unresolved local OpenAPI reference: " + entry,
      );
      references.set(entry, resolved);
      visit(resolved);
    }
  }
  visit(value);
  return { value, references: Object.fromEntries(references) };
}

function operationsIn(spec) {
  assert.ok(
    /^3\.[01]\./u.test(spec.openapi) && object(spec.paths),
    "Invalid OpenAPI document",
  );
  const entries = new Map();
  for (const [path, item] of Object.entries(spec.paths)) {
    assert.ok(
      object(item) && !Object.hasOwn(item, "$ref"),
      "Expected inline OpenAPI path item",
    );
    const { parameters, servers, ...methodsAndMetadata } = item;
    for (const method of methods) {
      const operation = methodsAndMetadata[method];
      if (!Object.hasOwn(methodsAndMetadata, method)) continue;
      assert.ok(object(operation), "Invalid OpenAPI operation");
      const {
        requestBody,
        parameters: operationParameters,
        responses,
        ...metadata
      } = operation;
      entries.set(key(method, path), {
        path,
        method: method.toUpperCase(),
        operationId: operation.operationId,
        fields: {
          pathParameters: referencedValues(parameters, spec),
          parameters: referencedValues(operationParameters, spec),
          requestBody: referencedValues(requestBody, spec),
          responses: Object.fromEntries(
            Object.entries(responses ?? {}).map(([status, response]) => [
              status,
              referencedValues(response, spec),
            ]),
          ),
          operation: referencedValues(metadata, spec),
          servers: operation.servers ?? servers ?? spec.servers,
          security: operation.security ?? spec.security,
        },
      });
    }
  }
  return entries;
}

function fieldChanges(before, after, path = "") {
  if (isDeepStrictEqual(before, after)) return [];
  if (object(before) && object(after)) {
    return [...new Set([...Object.keys(before), ...Object.keys(after)])]
      .sort()
      .flatMap((part) =>
        fieldChanges(
          Object.hasOwn(before, part) ? before[part] : undefined,
          Object.hasOwn(after, part) ? after[part] : undefined,
          path + "/" + escapePointer(part),
        ),
      );
  }
  return [{ path, before, after }];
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

export function compareContracts(base, candidate, manifest) {
  const used = new Map(
    manifest.map((operation) => [
      key(operation.method, operation.path),
      operation,
    ]),
  );
  const previous = operationsIn(base);
  const current = operationsIn(candidate);
  const missing = manifest.filter(
    ({ method, path }) => !current.has(key(method, path)),
  );
  const changes = [];
  for (const id of [
    ...new Set([...previous.keys(), ...current.keys()]),
  ].sort()) {
    const before = previous.get(id);
    const after = current.get(id);
    const fields = fieldChanges(before?.fields ?? {}, after?.fields ?? {});
    if (before && after && fields.length === 0) continue;
    const { method, path, operationId } = after ?? before;
    changes.push({
      kind: !before ? "added" : !after ? "removed" : "changed",
      method,
      path,
      operationId,
      previousOperationId: before?.operationId,
      sources: used.get(id)?.sources ?? [],
      fields,
    });
  }

  const baseline = selectOperations(base, used);
  const revision = selectOperations(candidate, used);
  return {
    changes,
    missing,
    baseline,
    revision,
    compare: !isDeepStrictEqual(baseline, revision),
  };
}

export function compatibility(result, outcome, completed, approved) {
  if (
    result.compare &&
    (!completed || !["success", "failure"].includes(outcome))
  ) {
    return "comparison-failed";
  }
  if (result.missing.length || (result.compare && outcome === "failure")) {
    return approved ? "breaking-approved" : "breaking";
  }
  return "compatible";
}

function git(args) {
  return execFileSync("git", args, {
    env: createSafeGitEnvironment(),
    maxBuffer: 16 * 1024 * 1024,
    timeout: 60000,
  });
}

function eventSchemas(commit) {
  return Object.fromEntries(
    git(["ls-tree", "-rz", "--name-only", commit, "--", eventsPath])
      .toString()
      .split("\0")
      .filter((file) => file.endsWith(".schema.json"))
      .map((file) => {
        const bytes = git(["show", commit + ":" + file]);
        return [file, { sha256: digest(bytes), schema: JSON.parse(bytes) }];
      }),
  );
}

function prepare(directory) {
  const {
    BASE_SHA: base,
    HEAD_SHA: head,
    GITHUB_SHA: merge,
    EXPORT_OUTCOME: exported,
    RUN_CODE: runCode,
  } = process.env;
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
  if (runCode === "false") {
    assert.ok(
      after.equals(committed) && before.equals(committed),
      "Docs-only OpenAPI must match the event base",
    );
  } else {
    assert.equal(exported, "success", "Missing code-first candidate export");
    assert.ok(
      after.equals(committed),
      "Candidate export differs from the committed OpenAPI",
    );
  }

  const pin = readPin();
  const manifest = verifyManifest(readManifest(pin.commit), pin.sha256);
  const { changes, missing, baseline, revision, compare } = compareContracts(
    JSON.parse(before),
    JSON.parse(after),
    manifest,
  );
  const oldEvents = eventSchemas(base);
  const newEvents = eventSchemas(merge);
  const eventDigests = (schemas) =>
    Object.fromEntries(
      Object.entries(schemas).map(([file, value]) => [file, value.sha256]),
    );

  writeJson(join(directory, "base.json"), baseline);
  writeJson(join(directory, "revision.json"), revision);
  writeJson(join(directory, "report.json"), {
    base: {
      commit: base,
      openapiSha256: digest(before),
      events: eventDigests(oldEvents),
    },
    candidate: {
      head,
      merge,
      openapiSha256: digest(after),
      events: eventDigests(newEvents),
    },
    consumer: { ...pin, operationCount: manifest.length },
    changes,
    missing,
    events: [...new Set([...Object.keys(oldEvents), ...Object.keys(newEvents)])]
      .filter((file) => oldEvents[file]?.sha256 !== newEvents[file]?.sha256)
      .map((file) => ({
        file,
        fields: fieldChanges(
          oldEvents[file]?.schema ?? {},
          newEvents[file]?.schema ?? {},
        ),
      })),
    compare,
    conclusion: "comparison-pending",
  });

  if (process.env.GITHUB_OUTPUT) {
    appendFileSync(process.env.GITHUB_OUTPUT, "compare=" + compare + "\n");
  }
}

const markdown = (value) =>
  String(value ?? "—").replace(
    /[&<>`|\r\n]/gu,
    (char) => "&#" + char.charCodeAt(0) + ";",
  );

function summary(report) {
  const lines = [
    "### 生产者合同差异（SaaS 消费面）",
    "",
    "- 兼容性结论 **" + report.conclusion + "**",
  ];
  if (report.error)
    return [...lines, "- " + markdown(report.error), ""].join("\n");
  lines.push(
    "- Backend base `" +
      report.base.commit +
      "` · merge `" +
      report.candidate.merge +
      "`",
    "- OpenAPI SHA-256（base → merge）`" +
      report.base.openapiSha256 +
      "` → `" +
      report.candidate.openapiSha256 +
      "`",
    "- SaaS `" +
      report.consumer.commit +
      "` · " +
      report.consumer.operationCount +
      " 项调用 · 清单 SHA-256 `" +
      report.consumer.sha256 +
      "`",
  );
  if (report.approver) {
    lines.push(
      "- 例外 `" +
        approvalLabel +
        "` · @" +
        markdown(report.approver) +
        " · 迁移顺序见 PR 正文",
    );
  }
  for (const missing of report.missing) {
    lines.push(
      "- 候选缺少 `" +
        markdown(key(missing.method, missing.path)) +
        "` · " +
        missing.sources.map(markdown).join(", "),
    );
  }
  lines.push(
    "",
    "更改的操作数 " +
      report.changes.length +
      "，事件 schema 文件数 " +
      report.events.length,
    "",
  );
  if (report.changes.length) {
    lines.push(
      "| 操作 | operationId | SaaS 源文件 | 字段变化（最多展示 6 项） |",
      "| --- | --- | --- | --- |",
    );
    for (const change of report.changes) {
      const paths = change.fields.slice(0, 6).map(({ path }) => markdown(path));
      lines.push(
        "| " +
          change.kind +
          " `" +
          markdown(key(change.method, change.path)) +
          "` | " +
          markdown(change.operationId) +
          " | " +
          (change.sources.map(markdown).join(", ") || "未使用") +
          " | " +
          paths.join("<br>") +
          " |",
      );
    }
  }
  for (const { file } of report.events)
    lines.push("", "- 事件 schema 变化 `" + markdown(file) + "`");
  lines.push(
    "",
    "完整字段前后值及 oasdiff 比较见 `producer-contract-diff` artifact。",
    "",
  );
  return lines.join("\n");
}

function finish(directory) {
  const reportPath = join(directory, "report.json");
  const report = readJson(reportPath);
  const { OASDIFF_OUTCOME, OASDIFF_WAIVED_OUTCOME, WAIVER_APPROVER } =
    process.env;
  const waived = Boolean(WAIVER_APPROVER);
  const outcome = waived ? OASDIFF_WAIVED_OUTCOME : OASDIFF_OUTCOME;
  let comparisonOutput = "";
  if (report.compare && ["success", "failure"].includes(outcome)) {
    try {
      comparisonOutput = readFileSync(
        join(directory, "oasdiff.txt"),
        "utf8",
      ).trim();
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  let verdictOutcome = outcome;
  if (report.compare && waived) {
    // The pinned action omits --fail-on for approved comparisons. Read the
    // default report's error count only after the comparison succeeds.
    const count = /^\d+ changes: (\d+) error, \d+ warning, \d+ info$/u.exec(
      comparisonOutput.split("\n", 1)[0],
    );
    if (
      outcome !== "success" ||
      (!count && comparisonOutput !== "No breaking changes")
    ) {
      verdictOutcome = "invalid-waived-comparison";
    } else if (count && Number(count[1]) > 0) {
      verdictOutcome = "failure";
    }
  }
  const completed =
    comparisonOutput.length > 0 &&
    verdictOutcome !== "invalid-waived-comparison";
  report.approver = WAIVER_APPROVER || null;
  report.approvalLabel = waived ? approvalLabel : null;
  report.oasdiff = report.compare
    ? { outcome, completed, mode: waived ? "waived" : "enforced" }
    : { outcome: "unchanged" };
  report.conclusion = compatibility(report, verdictOutcome, completed, waived);
  writeJson(reportPath, report);
  const markdownReport = summary(report);
  writeFileSync(join(directory, "summary.md"), markdownReport);
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(process.env.GITHUB_STEP_SUMMARY, markdownReport);
  if (!["compatible", "breaking-approved"].includes(report.conclusion))
    process.exitCode = 1;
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
    argument && ["prepare", "finish"].includes(command),
    "Expected prepare, finish or update-pin",
  );
  mkdirSync(argument, { recursive: true });
  try {
    if (command === "prepare") prepare(argument);
    else finish(argument);
  } catch (error) {
    const report = {
      conclusion: command === "prepare" ? "input-failed" : "report-failed",
      error: error.message.split("\n")[0],
    };
    writeJson(join(argument, "failure.json"), report);
    if (process.env.GITHUB_STEP_SUMMARY)
      appendFileSync(process.env.GITHUB_STEP_SUMMARY, summary(report));
    throw error;
  }
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main(process.argv.slice(2));
}
