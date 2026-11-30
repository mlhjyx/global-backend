import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { validateReleaseBundle } from "./governance-delivery-contracts.mjs";
import { validateRuntimeEvidence } from "./governance-evidence-provider-contracts.mjs";
import { readRepoRegularFile } from "./governance-path-contracts.mjs";
import { validateReleaseAuthorization } from "./release-authorization.mjs";

// Validators consume files by path. Materialize only tracked bytes from the
// chosen commit, without switching the caller's checkout or running target code.
export async function withSnapshot(commit, paths, inspect) {
  assert.match(commit, /^[0-9a-f]{40}$/);
  const git = (args) =>
    execFileSync("git", ["--literal-pathspecs", ...args], {
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
    });
  const entries = git(["ls-tree", "-rz", commit, "--", ...paths])
    .split("\0")
    .filter(Boolean);
  assert.ok(
    entries.length &&
      entries.every((entry) => /^100(?:644|755) blob /.test(entry)),
    "expected tracked regular files",
  );
  const root = mkdtempSync(join(tmpdir(), "release-qualification-"));
  try {
    const archive = join(root, "snapshot.tar");
    git([
      "archive",
      "--format=tar",
      "--output=" + archive,
      commit,
      "--",
      ...paths,
    ]);
    execFileSync("tar", ["-xf", archive, "-C", root]);
    return await inspect(root);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

function indexBy(items, key) {
  const index = new Map(items.map((item) => [item[key], item]));
  assert.equal(index.size, items.length, "duplicate " + key);
  return index;
}

function records(root, path, suffix) {
  const directory = join(root, path);
  return readdirSync(directory)
    .filter((file) => file.endsWith(suffix))
    .map((file) => JSON.parse(readFileSync(join(directory, file), "utf8")));
}

export async function checkAuthorization(
  authoritySha,
  target,
  digest,
  contexts,
) {
  return withSnapshot(
    authoritySha,
    ["docs", ".github/required-contexts.json"],
    async (root) => {
      const bundles = records(root, "docs/releases", ".release.json").filter(
        (bundle) =>
          bundle.implementation_commit === target &&
          bundle.source?.repository === "mlhjyx/global-backend" &&
          bundle.external_provenance?.status === "OWNER_SIGNED",
      );
      assert.equal(
        bundles.length,
        1,
        "missing or ambiguous OWNER_SIGNED release bundle for target",
      );
      const [bundle] = bundles;
      assert.ok(
        (bundle.release_status === "PILOT" && bundle.environment === "pilot") ||
          (bundle.release_status === "GA" &&
            bundle.environment === "production"),
        "invalid promotion state or environment",
      );
      assert.equal(bundle.merge_evidence?.method, "SQUASH");
      assert.equal(
        bundle.external_provenance.verification_ref,
        "docs/releases/authorizations/" +
          bundle.release_id +
          ".authorization.json",
      );
      const evidence = indexBy(
        records(root, "docs/evidence/runtime", ".json"),
        "evidence_id",
      );
      const trace = JSON.parse(
        readFileSync(
          join(root, "docs/governance/delivery-traceability.json"),
          "utf8",
        ),
      );
      const chains = indexBy(trace.chains, "chain_id");
      const now = new Date();
      const validation = validateReleaseBundle(bundle, {
        repo_root: root,
        evidence_by_id: evidence,
        traceability_by_id: chains,
        now,
      });
      assert.ok(
        !validation.issues.length,
        "release bundle invalid: " +
          validation.issues.map((i) => i.code).join(","),
      );
      const { issues, authorization } = validateReleaseAuthorization(bundle, {
        repoRoot: root,
        now,
      });
      assert.ok(
        !issues.length,
        "invalid signed authorization: " + issues.map((i) => i.code).join(","),
      );
      const signed = indexBy(authorization.machine_check.contexts, "name");
      assert.ok(
        contexts.length > 0 &&
          signed.size === contexts.length &&
          indexBy(contexts, "name").size === contexts.length,
        "missing live push checks",
      );
      for (const { name, run_id, url, conclusion } of contexts) {
        const receipt = signed.get(name);
        assert.ok(
          receipt &&
            receipt.run_id === run_id &&
            receipt.url === url &&
            receipt.conclusion === conclusion,
          "signed check differs from live push check " + name,
        );
      }
      for (const binding of bundle.traceability_bindings) {
        const kinds = binding.evidence_ids.map(
          (id) => evidence.get(id).evidence_kind,
        );
        assert.deepEqual(
          new Set(kinds),
          new Set(chains.get(binding.chain_id).required_evidence_kinds),
          "incomplete evidence kinds",
        );
      }
      for (const id of bundle.evidence_ids) {
        const item = evidence.get(id);
        assert.ok(
          validateRuntimeEvidence(item, { now }).eligible_for_promotion &&
            item.commit === target &&
            item.environment === bundle.environment &&
            item.artifact_digest === digest,
          "RuntimeEvidence binding or freshness invalid",
        );
        if (item.artifact_path) {
          await withSnapshot(
            authoritySha,
            [item.artifact_path],
            async (artifactRoot) => {
              const bytes = await readRepoRegularFile(
                artifactRoot,
                item.artifact_path,
              );
              assert.equal(
                "sha256:" + createHash("sha256").update(bytes).digest("hex"),
                item.artifact_digest,
                "artifact file digest mismatch",
              );
            },
          );
        }
      }
      return {
        release_id: bundle.release_id,
        authority_sha: authoritySha,
        implementation_commit: target,
      };
    },
  );
}
