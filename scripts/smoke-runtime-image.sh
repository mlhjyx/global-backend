#!/usr/bin/env bash
# Offline image check used by pull request CI and by the publisher before push.
set -euo pipefail

image="${1:?image reference required}"
build_sha="${2:?build SHA required}"
image_digest="${3:?image digest required}"
[[ "$build_sha" =~ ^[0-9a-f]{40}$ ]]
[[ "$image_digest" =~ ^sha256:[0-9a-f]{64}$ ]]
test "$(docker image inspect --format '{{.Config.User}}' "$image")" = global
test "$(docker image inspect --format '{{json .Config.Entrypoint}}' "$image")" = '["node","/app/runtime-entrypoint.mjs"]'
test "$(docker image inspect --format '{{index .Config.Labels "org.opencontainers.image.revision"}}' "$image")" = "$build_sha"

runtime_image_reference="ghcr.io/mlhjyx/global-backend@$image_digest"
sandbox=(--network none --read-only --cap-drop ALL
  --security-opt no-new-privileges:true --pids-limit 256
  --env "RUNTIME_IMAGE_REFERENCE=$runtime_image_reference")
docker run --rm "${sandbox[@]}" --entrypoint node "$image" -e '
  const assert = require("node:assert/strict");
  const { loadRuntimeReleaseIdentity } = require("/app/apps/api/dist/runtime/runtime-release-identity.js");
  loadRuntimeReleaseIdentity({ mode: "development", artifactRoot: "/app/apps/api/dist" })
    .then((identity) => {
      assert.equal(identity.attested, true, identity.code);
      assert.equal(identity.build_sha, process.argv[1]);
      assert.equal(identity.image_digest, process.argv[2]);
      assert.match(identity.migration_revision, /^\d{14}_[a-z0-9_]+$/);
      console.log("Verified runtime build identity:", identity.build_sha, identity.migration_revision);
    })
    .catch((error) => {
      console.error(error);
      process.exitCode = 1;
    });
' "$build_sha" "$image_digest"

worker_log="$(mktemp)"
container="runtime-smoke-${worker_log##*.}"
cleanup() {
  docker rm -f "$container" >/dev/null 2>&1 || true
  rm -f "$worker_log"
}
trap cleanup EXIT
docker run --detach "${sandbox[@]}" --name "$container" \
  --tmpfs /tmp:rw,noexec,nosuid,nodev,size=128m,uid=10001,gid=10001 \
  --tmpfs /home/global/.cache:rw,noexec,nosuid,nodev,size=64m,uid=10001,gid=10001 \
  --env NODE_ENV=production --env APP_ENVIRONMENT=development \
  "$image" customer-worker >/dev/null

# Allow time for the entrypoint to verify the packaged filesystem before boot.
for ((attempt = 0; attempt < 40; attempt++)); do
  docker logs "$container" >"$worker_log" 2>&1
  if grep -Fq 'Temporal polling remains disabled' "$worker_log" ||
    [[ "$(docker inspect --format '{{.State.Running}}' "$container")" != true ]]; then
    break
  fi
  sleep 1
done

if [[ "$(docker inspect --format '{{.State.Running}}' "$container")" != true ]] ||
  ! grep -Fq 'Temporal polling remains disabled' "$worker_log" ||
  grep -Fq 'understanding worker up' "$worker_log"; then
  cat "$worker_log"
  echo 'Isolated worker did not reach the fail-closed startup state.' >&2
  exit 1
fi
grep -F 'Temporal polling remains disabled' "$worker_log"
