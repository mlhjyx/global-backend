// Owner-side tool. Run the trusted main checkout on the signing machine.
import { execFileSync, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { backend, saas, digest, namespace, validity } from "./governance-ci-relaxation.mjs";
import { verifySshSignature } from "./governance-ssh-signature.mjs";

function github(path) {
  return JSON.parse(execFileSync("gh", ["api", "--method", "GET", path], { encoding: "utf8" }));
}

function collect(repo, cwd, base, merge) {
  const detector = repo === backend ? "governance-ci-downgrade.mjs" : "ci_integrity.py";
  const dir = mkdtempSync(join(tmpdir(), "owner-base-detector-"));
  const env = Object.fromEntries(Object.entries(process.env).filter(([k]) =>
    !k.startsWith("GIT_") && !k.startsWith("GITHUB_") && !["NODE_OPTIONS", "NODE_PATH"].includes(k)));
  try {
    writeFileSync(join(dir, detector), execFileSync("git", ["show", base + ":scripts/" + detector], { cwd, env }));
    const [binary, args] = repo === backend ? [process.execPath, []] : ["/usr/bin/python3", ["-I"]];
    const run = spawnSync(binary, [...args, join(dir, detector), base, merge, "--print-findings"],
      { cwd, env, encoding: "utf8", stdio: ["ignore", "pipe", "inherit"] });
    if (![0, 1].includes(run.status)) throw new Error("base detector failed");
    return JSON.parse(run.stdout);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

function sign() {
  const names = ["repository", "pr", "reason", "expires-at", "key", "key-id", "checkout", "findings-file", "review-ref"];
  const { values: v } = parseArgs({ options: Object.fromEntries(names.map(k => [k, { type: "string" }])) });
  for (const k of ["repository", "pr", "reason", "expires-at", "key", "review-ref"])
    if (!v[k]?.trim()) throw new Error("missing --" + k);
  const repository = v.repository;
  const number = Number(v.pr);
  if (![backend, saas].includes(repository) || !Number.isSafeInteger(number) || number < 1)
    throw new Error("unsupported repository or PR");
  const api = "repos/" + repository;
  const pr = github(api + "/pulls/" + number);
  if (pr.base.repo.full_name !== repository || pr.number !== number || pr.base.ref !== "main" || pr.state !== "open")
    throw new Error("expected an open PR into repository main");
  const base = pr.base.sha, head = pr.head.sha, merge = pr.merge_commit_sha;
  if (![base, head, merge].every(s => typeof s === "string" && /^[0-9a-f]{40}$/.test(s)))
    throw new Error("GitHub has no test merge for this PR");
  const commit = github(api + "/git/commits/" + merge);
  if (commit.parents.map(p => p.sha).join(" ") !== base + " " + head)
    throw new Error("stale test merge, refresh the PR and retry");
  const findings = v["findings-file"] ? JSON.parse(readFileSync(v["findings-file"], "utf8"))
    : collect(repository, resolve(v.checkout || "."), base, merge);
  const issued = new Date().toISOString();
  validity(issued, v["expires-at"]);
  const checksum = digest(findings);
  const receipt = { schema_version: "ci-gate-relaxation/v1", repository, pull_request: number,
    pr_head_sha: head, base_sha: base, result_tree: commit.tree.sha, findings, findings_sha256: checksum,
    reason: v.reason, review_ref: v["review-ref"], issued_at: issued, expires_at: v["expires-at"],
    key_id: v["key-id"] || "owner-release-2026-11", nonce: randomUUID() };
  const registry = repository === backend ? "release-authority-keys.json" : "ci-relaxation-keys.json";
  const blob = github(api + "/contents/docs/governance/" + registry + "?ref=" + base);
  const keys = JSON.parse(Buffer.from(blob.content, "base64")).keys.filter(k => k.key_id === receipt.key_id);
  if (keys.length !== 1 || keys[0].revoked_at !== null) throw new Error("unknown or revoked signing identity");

  const dir = mkdtempSync(join(tmpdir(), "ci-relaxation-"));
  const path = `receipts/${base}/${checksum}.json`;
  const file = join(dir, path);
  try {
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify(receipt, null, 2) + "\n");
    console.log(readFileSync(file, "utf8"));
    execFileSync("ssh-keygen", ["-Y", "sign", "-n", namespace, "-f", resolve(v.key), file], { stdio: "inherit" });
    if (!verifySshSignature({ authorizationPath: file, signaturePath: file + ".sig", namespace,
      principal: keys[0].principal, publicKey: keys[0].public_key }).ok) throw new Error("key does not match base registry");
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  }
  const quote = s => "'" + s.replaceAll("'", "'\\''") + "'";
  console.log(`# In a separate checkout of ${repository}, on ci-relaxation-receipts:
test "$(git branch --show-current)" = ci-relaxation-receipts &&
mkdir -p ${dirname(path)} &&
cp -- ${quote(file)} ${quote(file + ".sig")} ${dirname(path)}/ &&
git add -- ${path} ${path}.sig &&
git commit -m 'Authorize CI findings for PR #${number}' &&
git push origin HEAD:refs/heads/ci-relaxation-receipts`);
}

try { sign(); } catch (error) {
  console.error(error.message);
  process.exitCode = 1;
}
