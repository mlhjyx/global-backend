#!/bin/bash
set -euo pipefail
export COMPOSE_IGNORE_ORPHANS=true
export DOCKER_CONTEXT=default

SCRIPT_DIR=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
PLATFORM_DIR=$(cd -- "${SCRIPT_DIR}/.." && pwd)
REPOSITORY_ROOT=$(cd -- "${PLATFORM_DIR}/../.." && pwd)
COMPOSE_FILE=${SCRIPT_DIR}/compose.disposable.yml
AUDIENCE=global-backend:platform-temporal-test
COMMON_GIT_DIRECTORY=$(git -C "${REPOSITORY_ROOT}" rev-parse --path-format=absolute --git-common-dir)
DEFAULT_LOCK_FILE=${COMMON_GIT_DIRECTORY}/codex-task4c-platform-temporal.lock
LOCK_FILE=${TEMPORAL_PLATFORM_TEST_LOCK_FILE:-${DEFAULT_LOCK_FILE}}
resolve_strict_dir() {
  local raw=$1
  local trimmed=${raw}
  local resolved
  [[ -n "${raw}" && "${raw}" == /* ]] || return 1
  while [[ "${trimmed}" != "/" && "${trimmed}" == */ ]]; do
    trimmed=${trimmed%/}
  done
  [[ -n "${trimmed}" ]] || return 1
  resolved=$(realpath -e -- "${trimmed}" 2>/dev/null) || return 1
  [[ -n "${resolved}" && "${resolved}" != "/" && -d "${resolved}" ]] || return 1
  [[ "${trimmed}" == "${resolved}" && ! -L "${trimmed}" ]] || return 1
  printf '%s\n' "${resolved}"
}
is_valid_test_lock_file() {
  local candidate=$1
  local lock_dir lock_base lock_parent lock_dir_base
  local raw_temp_root=${TMPDIR:-${TMP:-${TEMP:-/tmp}}}
  local real_lock_parent real_lock_dir real_slash_tmp real_temp_root
  [[ "${candidate}" == /* && "${candidate}" != */ ]] || return 1
  lock_base=$(basename -- "${candidate}")
  lock_dir=$(dirname -- "${candidate}")
  lock_dir_base=$(basename -- "${lock_dir}")
  lock_parent=$(dirname -- "${lock_dir}")
  [[ "${lock_base}" == "lifecycle.lock" ]] || return 1
  [[ "${lock_dir_base}" =~ ^codex-task4c-platform-temporal-lock-test\.[A-Za-z0-9._-]+$ ]] || return 1
  [[ "${candidate}" == "${lock_parent}/${lock_dir_base}/lifecycle.lock" ]] || return 1
  real_lock_parent=$(resolve_strict_dir "${lock_parent}") || return 1
  real_lock_dir=$(resolve_strict_dir "${lock_dir}") || return 1
  [[ "${real_lock_dir}" == "${real_lock_parent}/${lock_dir_base}" ]] || return 1
  if real_slash_tmp=$(resolve_strict_dir "/tmp") && [[ "${real_lock_parent}" == "${real_slash_tmp}" ]]; then
    return 0
  fi
  if real_temp_root=$(resolve_strict_dir "${raw_temp_root}") && [[ "${real_lock_parent}" == "${real_temp_root}" ]]; then
    return 0
  fi
  return 1
}
if [[ "${LOCK_FILE}" != "${DEFAULT_LOCK_FILE}" ]] && ! is_valid_test_lock_file "${LOCK_FILE}"; then
  echo "platform Temporal disposable lock path is invalid" >&2
  exit 1
fi
LOCK_DIRECTORY=$(dirname -- "${LOCK_FILE}")
if ! REAL_LOCK_DIRECTORY=$(resolve_strict_dir "${LOCK_DIRECTORY}") || [[ -L "${LOCK_FILE}" || ( -e "${LOCK_FILE}" && ! -f "${LOCK_FILE}" ) ]]; then
  echo "platform Temporal disposable lock directory is invalid" >&2
  exit 1
fi
LOCK_FILE="${REAL_LOCK_DIRECTORY}/$(basename -- "${LOCK_FILE}")"
exec {LIFECYCLE_LOCK_FD}>>"${LOCK_FILE}"
if ! flock -n "${LIFECYCLE_LOCK_FD}"; then
  echo "platform Temporal disposable lifecycle is busy" >&2
  exit 73
fi

RUN_ID=${TEMPORAL_PLATFORM_TEST_RUN_ID:-$(openssl rand -hex 8)}
if [[ ! ${RUN_ID} =~ ^[a-z0-9]{8,32}$ ]]; then
  echo "disposable run id is invalid" >&2
  exit 1
fi

CONTAINER_INVENTORY=$(docker container ls -a --format '{{.Names}}') || {
  echo "disposable container inventory is unavailable" >&2
  exit 1
}
VOLUME_INVENTORY=$(docker volume ls --format '{{.Name}}') || {
  echo "disposable volume inventory is unavailable" >&2
  exit 1
}
NETWORK_INVENTORY=$(docker network ls --format '{{.Name}}') || {
  echo "disposable network inventory is unavailable" >&2
  exit 1
}
if printf '%s\n%s\n%s\n' \
  "${CONTAINER_INVENTORY}" "${VOLUME_INVENTORY}" "${NETWORK_INVENTORY}" |
  grep -Eq '(^|-)codex-task4c-platform-temporal-'; then
  echo "stale platform Temporal disposable resources require manual review" >&2
  exit 74
fi

FIXTURE_DIRECTORY=$(mktemp -d "/tmp/codex-task4c-platform-temporal-${RUN_ID}.XXXXXX")
case "${FIXTURE_DIRECTORY}" in
  /tmp/codex-task4c-platform-temporal-${RUN_ID}.*) ;;
  *)
    echo "disposable fixture directory is invalid" >&2
    exit 1
    ;;
esac
AUTHORITY_DIRECTORY=${FIXTURE_DIRECTORY}/authority
SERVER_SECRET_DIRECTORY=${FIXTURE_DIRECTORY}/server
JWKS_DIRECTORY=${FIXTURE_DIRECTORY}/jwks
JWKS_TLS_DIRECTORY=${FIXTURE_DIRECTORY}/jwks-tls
CLIENT_SECRET_DIRECTORY=${FIXTURE_DIRECTORY}/client
READER_CLIENT_DIRECTORY=${FIXTURE_DIRECTORY}/reader-client
NODE_OVERLAY_DIRECTORY=${FIXTURE_DIRECTORY}/node-overlay
NATIVE_SERVER_DIRECTORY=${FIXTURE_DIRECTORY}/native-server
mkdir -m 0700 \
  "${AUTHORITY_DIRECTORY}" \
  "${SERVER_SECRET_DIRECTORY}" \
  "${JWKS_DIRECTORY}" \
  "${JWKS_TLS_DIRECTORY}" \
  "${CLIENT_SECRET_DIRECTORY}" \
  "${READER_CLIENT_DIRECTORY}" \
  "${NODE_OVERLAY_DIRECTORY}" \
  "${NATIVE_SERVER_DIRECTORY}"

if [[ $(id -u) -eq 0 ]]; then
  TEST_UID=1000
  TEST_GID=1000
else
  TEST_UID=$(id -u)
  TEST_GID=$(id -g)
fi

export TEMPORAL_PLATFORM_TEST_RUN_ID=${RUN_ID}
export TEMPORAL_PLATFORM_TEST_SERVER_SECRET_DIRECTORY=${SERVER_SECRET_DIRECTORY}
export TEMPORAL_PLATFORM_TEST_JWKS_DIRECTORY=${JWKS_DIRECTORY}
export TEMPORAL_PLATFORM_TEST_JWKS_TLS_DIRECTORY=${JWKS_TLS_DIRECTORY}
export TEMPORAL_PLATFORM_TEST_CLIENT_SECRET_DIRECTORY=${CLIENT_SECRET_DIRECTORY}
export TEMPORAL_PLATFORM_TEST_READER_CLIENT_DIRECTORY=${READER_CLIENT_DIRECTORY}
export TEMPORAL_PLATFORM_TEST_NODE_OVERLAY_DIRECTORY=${NODE_OVERLAY_DIRECTORY}
export TEMPORAL_PLATFORM_TEST_NATIVE_SERVER_DIRECTORY=${NATIVE_SERVER_DIRECTORY}
if [[ -n ${TEMPORAL_PLATFORM_NATIVE_SERVER_BINARY:-} ]]; then
  case "${TEMPORAL_PLATFORM_NATIVE_SERVER_BINARY}" in
    /*) ;;
    *) echo "native Temporal server binary must be an absolute path" >&2; exit 1 ;;
  esac
  if [[ ! -f ${TEMPORAL_PLATFORM_NATIVE_SERVER_BINARY} || -L ${TEMPORAL_PLATFORM_NATIVE_SERVER_BINARY} || ! -x ${TEMPORAL_PLATFORM_NATIVE_SERVER_BINARY} ]]; then
    echo "native Temporal server binary is unavailable or not executable" >&2
    exit 1
  fi
  install -m 0755 "${TEMPORAL_PLATFORM_NATIVE_SERVER_BINARY}" "${NATIVE_SERVER_DIRECTORY}/temporal-server"
fi
if [[ -n ${TEMPORAL_PLATFORM_TEST_CONFIG_PATH:-} ]]; then
  case "${TEMPORAL_PLATFORM_TEST_CONFIG_PATH}" in
    /*) ;;
    *) echo "Temporal disposable config path must be absolute" >&2; exit 1 ;;
  esac
  if [[ ! -f ${TEMPORAL_PLATFORM_TEST_CONFIG_PATH} || -L ${TEMPORAL_PLATFORM_TEST_CONFIG_PATH} ]]; then
    echo "Temporal disposable config path is unavailable" >&2
    exit 1
  fi
fi
export TEMPORAL_PLATFORM_TEST_REPOSITORY_ROOT=${REPOSITORY_ROOT}
export TEMPORAL_PLATFORM_TEST_UID=${TEST_UID}
export TEMPORAL_PLATFORM_TEST_GID=${TEST_GID}
export TEMPORAL_PLATFORM_POSTGRES_PASSWORD
TEMPORAL_PLATFORM_POSTGRES_PASSWORD=$(openssl rand -hex 24)
export TEMPORAL_PLATFORM_JWT_AUDIENCE=${AUDIENCE}
export TEMPORAL_PLATFORM_CLIENT_SECRET_DIRECTORY=${CLIENT_SECRET_DIRECTORY}
export TEMPORAL_PLATFORM_ADMIN_SERVICE=codex-task4c-platform-temporal-admin
export TEMPORAL_PLATFORM_SERVER_SERVICE=codex-task4c-platform-temporal-server
export TEMPORAL_PLATFORM_COMPOSE_FILE=${COMPOSE_FILE}

compose=(docker compose -p global -f "${COMPOSE_FILE}")
cleanup() {
  exit_status=$?
  trap - EXIT
  set +e
  cleanup_status=0
  scope_label=io.growthos.task4c.scope
  run_label=io.growthos.task4c.run-id
  scope_value=platform-temporal-disposable

  container_owned() {
    metadata=$(docker container inspect --format \
      '{{index .Config.Labels "io.growthos.task4c.scope"}} {{index .Config.Labels "io.growthos.task4c.run-id"}} {{index .Config.Labels "com.docker.compose.project"}} {{index .Config.Labels "com.docker.compose.service"}}' \
      "$1" 2>/dev/null) || return 1
    case "${metadata}" in
      "${scope_value} ${RUN_ID} global codex-task4c-platform-temporal-postgres" | \
        "${scope_value} ${RUN_ID} global codex-task4c-platform-temporal-schema" | \
        "${scope_value} ${RUN_ID} global codex-task4c-platform-temporal-jwks" | \
        "${scope_value} ${RUN_ID} global codex-task4c-platform-temporal-server" | \
        "${scope_value} ${RUN_ID} global codex-task4c-platform-temporal-ingress" | \
        "${scope_value} ${RUN_ID} global codex-task4c-platform-temporal-admin" | \
        "${scope_value} ${RUN_ID} global codex-task4c-platform-temporal-worker-probe" | \
        "${scope_value} ${RUN_ID} global codex-task4c-platform-temporal-host-probe") return 0 ;;
      *) return 2 ;;
    esac
  }

  diagnose_owned_container() {
    name=$1
    lines=$2
    label=$3
    if container_owned "${name}"; then
      echo "bounded disposable ${label} diagnostics:" >&2
      docker logs --tail "${lines}" "${name}" >&2
    fi
  }

  if (( exit_status != 0 )); then
    diagnose_owned_container \
      "codex-task4c-platform-temporal-${RUN_ID}-jwks" 80 JWKS
    diagnose_owned_container \
      "codex-task4c-platform-temporal-${RUN_ID}-schema" 120 schema
    diagnose_owned_container \
      "codex-task4c-platform-temporal-${RUN_ID}-server" 200 "Temporal server"
    diagnose_owned_container \
      "codex-task4c-platform-temporal-${RUN_ID}-ingress" 60 "loopback ingress"
  fi

  container_ids=$(docker container ls -aq \
    --filter "label=${scope_label}=${scope_value}" \
    --filter "label=${run_label}=${RUN_ID}") || cleanup_status=1
  for container_id in ${container_ids}; do
    if container_owned "${container_id}"; then
      docker container rm -f "${container_id}" >/dev/null 2>&1 || cleanup_status=1
    else
      echo "refusing to remove disposable container with mismatched labels" >&2
      cleanup_status=1
    fi
  done

  remaining_containers=$(docker container ls -aq \
    --filter "label=${scope_label}=${scope_value}" \
    --filter "label=${run_label}=${RUN_ID}") || cleanup_status=1
  if [[ -n ${remaining_containers} ]]; then
    echo "disposable containers remain after bounded cleanup" >&2
    cleanup_status=1
  fi
  for container_suffix in postgres schema jwks server ingress admin worker-probe host-probe; do
    expected_name=codex-task4c-platform-temporal-${RUN_ID}-${container_suffix}
    if docker container inspect "${expected_name}" >/dev/null 2>&1; then
      echo "refusing mismatched disposable container left at expected name" >&2
      cleanup_status=1
    fi
  done

  volume_name=codex-task4c-platform-temporal-${RUN_ID}-postgres-data
  if volume_metadata=$(docker volume inspect --format \
    '{{index .Labels "io.growthos.task4c.scope"}} {{index .Labels "io.growthos.task4c.run-id"}} {{index .Labels "com.docker.compose.project"}}' \
    "${volume_name}" 2>/dev/null); then
    if [[ ${volume_metadata} == "${scope_value} ${RUN_ID} global" ]]; then
      docker volume rm "${volume_name}" >/dev/null 2>&1 || cleanup_status=1
    else
      echo "refusing to remove disposable volume with mismatched labels" >&2
      cleanup_status=1
    fi
  fi

  for network_name in \
    "codex-task4c-platform-temporal-${RUN_ID}-network" \
    "codex-task4c-platform-temporal-${RUN_ID}-ingress-network"; do
    if network_metadata=$(docker network inspect --format \
      '{{index .Labels "io.growthos.task4c.scope"}} {{index .Labels "io.growthos.task4c.run-id"}} {{index .Labels "com.docker.compose.project"}}' \
      "${network_name}" 2>/dev/null); then
      if [[ ${network_metadata} == "${scope_value} ${RUN_ID} global" ]]; then
        docker network rm "${network_name}" >/dev/null 2>&1 || cleanup_status=1
      else
        echo "refusing to remove disposable network with mismatched labels" >&2
        cleanup_status=1
      fi
    fi
  done

  rm -rf -- "${FIXTURE_DIRECTORY}"
  if (( exit_status != 0 )); then
    exit "${exit_status}"
  fi
  exit "${cleanup_status}"
}
trap cleanup EXIT

openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 1 \
  -subj "/CN=Task4C Disposable Frontend CA" \
  -keyout "${AUTHORITY_DIRECTORY}/frontend-ca.key" \
  -out "${AUTHORITY_DIRECTORY}/frontend-ca.crt" >/dev/null 2>&1
openssl req -newkey rsa:2048 -sha256 -nodes \
  -subj "/CN=task4c-temporal" \
  -addext "subjectAltName=DNS:task4c-temporal,DNS:temporal-platform,DNS:task4c-reader" \
  -addext "extendedKeyUsage=serverAuth" \
  -keyout "${AUTHORITY_DIRECTORY}/frontend.key" \
  -out "${AUTHORITY_DIRECTORY}/frontend.csr" >/dev/null 2>&1
openssl x509 -req -sha256 -days 1 \
  -in "${AUTHORITY_DIRECTORY}/frontend.csr" \
  -CA "${AUTHORITY_DIRECTORY}/frontend-ca.crt" \
  -CAkey "${AUTHORITY_DIRECTORY}/frontend-ca.key" \
  -CAcreateserial -copy_extensions copy \
  -out "${AUTHORITY_DIRECTORY}/frontend.crt" >/dev/null 2>&1
openssl req -newkey rsa:2048 -sha256 -nodes \
  -subj "/CN=task4c-jwks" \
  -addext "subjectAltName=DNS:task4c-jwks" \
  -addext "extendedKeyUsage=serverAuth" \
  -keyout "${AUTHORITY_DIRECTORY}/jwks.key" \
  -out "${AUTHORITY_DIRECTORY}/jwks.csr" >/dev/null 2>&1
openssl x509 -req -sha256 -days 1 \
  -in "${AUTHORITY_DIRECTORY}/jwks.csr" \
  -CA "${AUTHORITY_DIRECTORY}/frontend-ca.crt" \
  -CAkey "${AUTHORITY_DIRECTORY}/frontend-ca.key" \
  -CAserial "${AUTHORITY_DIRECTORY}/frontend-ca.srl" -copy_extensions copy \
  -out "${AUTHORITY_DIRECTORY}/jwks.crt" >/dev/null 2>&1
openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 1 \
  -subj "/CN=Task4C Disposable Internode CA" \
  -keyout "${AUTHORITY_DIRECTORY}/internode-ca.key" \
  -out "${AUTHORITY_DIRECTORY}/internode-ca.crt" >/dev/null 2>&1
openssl req -newkey rsa:2048 -sha256 -nodes \
  -subj "/CN=task4c-temporal-internode" \
  -addext "subjectAltName=DNS:task4c-temporal,DNS:temporal-platform" \
  -addext "extendedKeyUsage=serverAuth,clientAuth" \
  -keyout "${AUTHORITY_DIRECTORY}/internode.key" \
  -out "${AUTHORITY_DIRECTORY}/internode.csr" >/dev/null 2>&1
openssl x509 -req -sha256 -days 1 \
  -in "${AUTHORITY_DIRECTORY}/internode.csr" \
  -CA "${AUTHORITY_DIRECTORY}/internode-ca.crt" \
  -CAkey "${AUTHORITY_DIRECTORY}/internode-ca.key" \
  -CAcreateserial -copy_extensions copy \
  -out "${AUTHORITY_DIRECTORY}/internode.crt" >/dev/null 2>&1
cp "${AUTHORITY_DIRECTORY}/frontend.crt" \
  "${AUTHORITY_DIRECTORY}/frontend.key" \
  "${AUTHORITY_DIRECTORY}/internode.crt" \
  "${AUTHORITY_DIRECTORY}/internode.key" \
  "${SERVER_SECRET_DIRECTORY}/"
cp "${AUTHORITY_DIRECTORY}/frontend-ca.crt" \
  "${SERVER_SECRET_DIRECTORY}/frontend-ca.crt"
cp "${AUTHORITY_DIRECTORY}/internode-ca.crt" \
  "${SERVER_SECRET_DIRECTORY}/internode-ca.crt"
cp "${AUTHORITY_DIRECTORY}/frontend-ca.crt" \
  "${SERVER_SECRET_DIRECTORY}/jwks-ca-bundle.crt"
cp "${AUTHORITY_DIRECTORY}/jwks.crt" \
  "${JWKS_TLS_DIRECTORY}/server.crt"
cp "${AUTHORITY_DIRECTORY}/jwks.key" \
  "${JWKS_TLS_DIRECTORY}/server.key"
cp "${AUTHORITY_DIRECTORY}/frontend-ca.crt" \
  "${CLIENT_SECRET_DIRECTORY}/ca.crt"
openssl req -x509 -newkey rsa:2048 -sha256 -nodes -days 1 \
  -subj "/CN=Task4C Disposable Reader CA" \
  -keyout "${AUTHORITY_DIRECTORY}/reader-ca.key" \
  -out "${SERVER_SECRET_DIRECTORY}/reader-ca.crt" >/dev/null 2>&1
openssl req -newkey rsa:2048 -sha256 -nodes \
  -subj "/CN=task4c-growthos-reader" \
  -addext "extendedKeyUsage=clientAuth" -addext "keyUsage=digitalSignature" \
  -keyout "${READER_CLIENT_DIRECTORY}/reader.key" \
  -out "${AUTHORITY_DIRECTORY}/reader.csr" >/dev/null 2>&1
openssl x509 -req -sha256 -days 1 \
  -in "${AUTHORITY_DIRECTORY}/reader.csr" \
  -CA "${SERVER_SECRET_DIRECTORY}/reader-ca.crt" \
  -CAkey "${AUTHORITY_DIRECTORY}/reader-ca.key" \
  -CAcreateserial -copy_extensions copy \
  -out "${READER_CLIENT_DIRECTORY}/reader.crt" >/dev/null 2>&1
cp "${AUTHORITY_DIRECTORY}/internode-ca.crt" \
  "${CLIENT_SECRET_DIRECTORY}/internode-ca.crt"
if find "${CLIENT_SECRET_DIRECTORY}" -maxdepth 1 -type f \
  \( -name '*.key' -o -name 'internode.crt' \) -print -quit |
  grep -q .; then
  echo "ordinary client fixture contains an internode client credential" >&2
  exit 1
fi
node "${SCRIPT_DIR}/prepare-worker-dependencies.mjs" "${REPOSITORY_ROOT}" "${NODE_OVERLAY_DIRECTORY}"
node "${SCRIPT_DIR}/generate-fixtures.mjs" \
  "${JWKS_DIRECTORY}" "${CLIENT_SECRET_DIRECTORY}" "${AUDIENCE}" >/dev/null
chmod 0700 \
  "${FIXTURE_DIRECTORY}" \
  "${AUTHORITY_DIRECTORY}" \
  "${SERVER_SECRET_DIRECTORY}" \
  "${JWKS_DIRECTORY}" \
  "${JWKS_TLS_DIRECTORY}" \
  "${CLIENT_SECRET_DIRECTORY}"
chmod 0600 \
  "${AUTHORITY_DIRECTORY}"/*.key \
  "${SERVER_SECRET_DIRECTORY}"/*.key \
  "${JWKS_TLS_DIRECTORY}"/*.key \
  "${CLIENT_SECRET_DIRECTORY}"/*.jwt
chmod 0600 "${READER_CLIENT_DIRECTORY}/reader.key"
chmod 0644 "${READER_CLIENT_DIRECTORY}/reader.crt"
chmod 0644 \
  "${SERVER_SECRET_DIRECTORY}"/*.crt \
  "${JWKS_TLS_DIRECTORY}"/*.crt \
  "${JWKS_DIRECTORY}/jwks.json" \
  "${CLIENT_SECRET_DIRECTORY}"/*.crt
if [[ $(id -u) -eq 0 ]]; then
  chown -R "${TEST_UID}:${TEST_GID}" "${FIXTURE_DIRECTORY}"
fi

"${compose[@]}" config --quiet
"${PLATFORM_DIR}/test-support/provision-disposable.sh"
"${PLATFORM_DIR}/test-support/provision-disposable.sh"

change_namespace_fixture() {
  "${compose[@]}" run --rm --no-deps --entrypoint /bin/sh \
    codex-task4c-platform-temporal-admin -eu -c '
      token=$(cat /run/secrets/temporal-platform-client/admin.jwt)
      namespace=$1
      shift
      temporal operator namespace update --namespace "${namespace}" "$@" \
        --address "${TEMPORAL_PLATFORM_ADDRESS}" --tls \
        --tls-ca-path /run/secrets/temporal-platform-client/ca.crt \
        --tls-server-name "${TEMPORAL_PLATFORM_TLS_SERVER_NAME}" \
        --api-key "${token}" --command-timeout 15s --output none
    ' -- "$@"
}
assert_namespace_drift_rejected() {
  if "${PLATFORM_DIR}/test-support/provision-disposable.sh" >"${FIXTURE_DIRECTORY}/namespace-drift.log" 2>&1; then
    echo "namespace drift was accepted" >&2
    exit 1
  fi
  if ! grep -Fxq "$1" "${FIXTURE_DIRECTORY}/namespace-drift.log"; then
    echo "namespace drift did not fail with the expected contract reason" >&2
    exit 1
  fi
}
change_namespace_fixture platform-automation --retention 1d
assert_namespace_drift_rejected PLATFORM_TEMPORAL_NAMESPACE_DRIFT
change_namespace_fixture platform-automation --retention 7d
"${PLATFORM_DIR}/test-support/provision-disposable.sh"
change_namespace_fixture platform-automation --data platform_non_tenant=false
assert_namespace_drift_rejected PLATFORM_TEMPORAL_NAMESPACE_DRIFT
change_namespace_fixture platform-automation --data platform_non_tenant=true
"${PLATFORM_DIR}/test-support/provision-disposable.sh"
# The customer namespace is provisioned by the same core and is never repaired.
change_namespace_fixture default --retention 1d
assert_namespace_drift_rejected TEMPORAL_CUSTOMER_NAMESPACE_DRIFT
change_namespace_fixture default --retention 7d
"${PLATFORM_DIR}/test-support/provision-disposable.sh"
echo "namespace retention and ownership drift rejected"

SCHEDULE_ID=task4c-proof-${RUN_ID}
WORKFLOW_ID=task4c-proof-workflow-${RUN_ID}
TASK_QUEUE=understanding
ACTION_INPUT=$(printf \
  '{"executionContractVersion":1,"executionScope":{"purpose":"platform.acquisition","requestSha256":"%064d","scheduleId":"%s","subjectId":"%s","subjectType":"schedule"}}' \
  0 "${SCHEDULE_ID}" "${SCHEDULE_ID}")
if (( ${#ACTION_INPUT} > 4096 )); then
  echo "disposable Schedule input exceeds 4 KiB" >&2
  exit 1
fi

"${compose[@]}" run --rm --no-deps --entrypoint /bin/sh \
  codex-task4c-platform-temporal-admin -eu -c '
    token=$(cat "$1")
    shift
    temporal schedule create \
      --namespace "platform-automation" \
      --schedule-id "$1" \
      --interval 24h \
      --paused \
      --workflow-id "$2" \
      --task-queue "$3" \
      --type "PlatformAutomationProofWorkflow" \
      --input "$4" \
      --address "${TEMPORAL_PLATFORM_ADDRESS}" \
      --tls \
      --tls-ca-path /run/secrets/temporal-platform-client/ca.crt \
      --tls-server-name "${TEMPORAL_PLATFORM_TLS_SERVER_NAME}" \
      --api-key "${token}" \
      --command-timeout 15s \
      --output none
    temporal schedule trigger \
      --namespace "platform-automation" \
      --schedule-id "$1" \
      --address "${TEMPORAL_PLATFORM_ADDRESS}" \
      --tls \
      --tls-ca-path /run/secrets/temporal-platform-client/ca.crt \
      --tls-server-name "${TEMPORAL_PLATFORM_TLS_SERVER_NAME}" \
      --api-key "${token}" \
      --command-timeout 15s \
      --output none
  ' -- \
  /run/secrets/temporal-platform-client/writer.jwt \
  "${SCHEDULE_ID}" "${WORKFLOW_ID}" "${TASK_QUEUE}" "${ACTION_INPUT}"

SCHEDULE_JSON=$(
  "${compose[@]}" run --rm --no-deps --entrypoint /bin/sh \
    codex-task4c-platform-temporal-admin -eu -c '
      token=$(cat "$1")
      attempt=0
      while [ "${attempt}" -lt 30 ]; do
        attempt=$((attempt + 1))
        if temporal schedule describe \
          --namespace "platform-automation" --schedule-id "$2" \
          --address "${TEMPORAL_PLATFORM_ADDRESS}" \
          --tls \
          --tls-ca-path /run/secrets/temporal-platform-client/ca.crt \
          --tls-server-name "${TEMPORAL_PLATFORM_TLS_SERVER_NAME}" \
          --api-key "${token}" \
          --command-timeout 15s \
          --output json > /tmp/schedule.json 2>/tmp/schedule.error &&
          grep -q '"runId"' /tmp/schedule.json; then
          cat /tmp/schedule.json
          exit 0
        fi
        sleep 1
      done
      echo "triggered Schedule did not expose a recent action" >&2
      exit 1
    ' -- /run/secrets/temporal-platform-client/writer.jwt "${SCHEDULE_ID}"
)
ACTION_WORKFLOW_ID=$(printf '%s' "${SCHEDULE_JSON}" |
  jq -er 'first(.. | objects | select((.workflowId? | type) == "string" and (.runId? | type) == "string")) | .workflowId')
WORKFLOW_RUN_ID=$(printf '%s' "${SCHEDULE_JSON}" |
  jq -er 'first(.. | objects | select((.workflowId? | type) == "string" and (.runId? | type) == "string")) | .runId')
case "${ACTION_WORKFLOW_ID}" in
  ${WORKFLOW_ID}*) ;;
  *)
    echo "Schedule action Workflow id is not derived from the admitted base id" >&2
    exit 1
    ;;
esac
if [[ ! ${WORKFLOW_RUN_ID} =~ ^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$ ]]; then
  echo "disposable Workflow run id is invalid" >&2
  exit 1
fi

export TEMPORAL_PLATFORM_READER_TOKEN_FILE=/run/secrets/temporal-platform-client/reader.jwt
export TEMPORAL_PLATFORM_READER_PROBE_SERVICE=codex-task4c-platform-temporal-worker-probe
export TEMPORAL_PLATFORM_READER_PROBE_ADDRESS=task4c-temporal:7233
export TEMPORAL_PLATFORM_READER_PROBE_SERVER_NAME=task4c-reader
export TEMPORAL_PLATFORM_READER_PUBLIC_SERVER_NAME=task4c-temporal
export TEMPORAL_PLATFORM_READER_INTERNAL_PROBE_ADDRESS=task4c-temporal:7236
export TEMPORAL_PLATFORM_PROOF_SCHEDULE_ID=${SCHEDULE_ID}
export TEMPORAL_PLATFORM_PROOF_WORKFLOW_ID=${ACTION_WORKFLOW_ID}
export TEMPORAL_PLATFORM_PROOF_RUN_ID=${WORKFLOW_RUN_ID}
"${PLATFORM_DIR}/verify.sh"

# Host reachability: the managed Backend uses network_mode: host, and native
# Linux dockerd maps no host port for a container whose only network is
# internal. The server must publish nothing; the relay alone is reachable.
"${compose[@]}" up -d --wait --wait-timeout 120 --no-deps codex-task4c-platform-temporal-ingress
server_container=codex-task4c-platform-temporal-${RUN_ID}-server
ingress_container=codex-task4c-platform-temporal-${RUN_ID}-ingress
server_bindings=$(docker container inspect --format '{{json .HostConfig.PortBindings}}' "${server_container}")
if [[ ${server_bindings} != "{}" && ${server_bindings} != "null" ]]; then
  echo "Temporal server must not publish a host port" >&2
  exit 1
fi
ingress_network_flags=$(docker network inspect --format \
  '{{.Internal}} {{index .Options "com.docker.network.bridge.enable_ip_masquerade"}} {{index .Options "com.docker.network.bridge.enable_icc"}} {{.EnableIPv6}}' \
  "codex-task4c-platform-temporal-${RUN_ID}-ingress-network")
if [[ ${ingress_network_flags} != "false false false false" ]]; then
  echo "loopback ingress network must allow publication without NAT egress" >&2
  exit 1
fi
host_address=$(docker port "${ingress_container}" 7233/tcp)
if [[ ! ${host_address} =~ ^127\.0\.0\.1:[0-9]{4,5}$ ]]; then
  echo "loopback ingress is not published on 127.0.0.1 only" >&2
  exit 1
fi
"${compose[@]}" run --rm --no-deps --entrypoint node \
  codex-task4c-platform-temporal-host-probe \
  /repo/infra/temporal-platform/test-support/host-ingress-probe.mjs \
  /repo \
  /run/secrets/temporal-platform-client/writer.jwt \
  /run/secrets/temporal-platform-client/ca.crt \
  "${host_address}" task4c-temporal "${SCHEDULE_ID}"

"${compose[@]}" run --rm --no-deps --entrypoint node \
  codex-task4c-platform-temporal-worker-probe \
  /repo/infra/temporal-platform/test-support/internal-mtls-probe.mjs \
  /run/secrets/temporal-platform-client/internode-ca.crt \
  task4c-temporal:7236 task4c-temporal

"${compose[@]}" run --rm --no-deps --entrypoint node \
  codex-task4c-platform-temporal-worker-probe \
  /repo/infra/temporal-platform/test-support/worker-poll-probe.mjs \
  /repo \
  /run/secrets/temporal-platform-client/worker.jwt \
  /run/secrets/temporal-platform-client/ca.crt \
  task4c-temporal:7233 task4c-temporal \
  platform-automation "${TASK_QUEUE}"

"${compose[@]}" run --rm --no-deps --entrypoint node \
  codex-task4c-platform-temporal-worker-probe \
  /repo/infra/temporal-platform/test-support/machine-worker-probe.mjs

"${compose[@]}" run --rm --no-deps --entrypoint /bin/sh \
  codex-task4c-platform-temporal-admin -eu -c '
    expect_denied() {
      token_file=$1
      label=$2
      shift 2
      token=$(cat "${token_file}")
      error_file="/tmp/${label}.error"
      if temporal "$@" \
        --address "${TEMPORAL_PLATFORM_ADDRESS}" \
        --tls \
        --tls-ca-path /run/secrets/temporal-platform-client/ca.crt \
        --tls-server-name "${TEMPORAL_PLATFORM_TLS_SERVER_NAME}" \
        --api-key "${token}" \
        --command-timeout 15s \
        --output none >"${error_file}" 2>&1; then
        echo "role separation probe unexpectedly succeeded: ${label}" >&2
        exit 1
      fi
      grep -Eiq "permission.?denied|not authorized|unauthorized|unauthenticated|audience mismatch" "${error_file}" || {
        echo "role separation probe did not fail by authorization: ${label}" >&2
        exit 1
      }
      echo "PERMISSION_DENIED ${label}"
    }
    expect_denied \
      /run/secrets/temporal-platform-client/worker.jwt worker-cross-namespace-denied \
      workflow start \
        --namespace "platform-automation-denied" \
        --workflow-id "task4c-worker-cross-namespace-$2" \
        --task-queue "task4c-worker-cross-namespace" \
        --type "PlatformAutomationProofWorkflow"
    expect_denied \
      /run/secrets/temporal-platform-client/worker.jwt worker-admin-denied \
      operator namespace create \
        --namespace "task4c-worker-must-not-admin-$2" --retention 1d
    expect_denied \
      /run/secrets/temporal-platform-client/wrong-audience.jwt wrong-audience \
      schedule describe --namespace platform-automation --schedule-id "$1"
    expect_denied \
      /run/secrets/temporal-platform-client/writer.jwt writer-admin-denied \
      operator namespace create \
        --namespace "task4c-writer-must-not-admin-$2" --retention 1d
  ' -- "${SCHEDULE_ID}" "${RUN_ID}"

echo "disposable platform Temporal TLS/JWT/native-authorizer proof passed"
