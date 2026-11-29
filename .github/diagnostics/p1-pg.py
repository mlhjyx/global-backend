"""Branch-only experiment. Reuse the frozen CI step, including its fail-fast behavior."""
import argparse
import json
import os
import subprocess
from pathlib import Path
from textwrap import dedent

WORKFLOW = Path(".github/workflows/ci.yml")
DISCOVERY = Path("apps/api/src/discovery")


def split_once(text, marker):
    if text.count(marker) != 1:
        raise ValueError(f"expected one {marker!r} in source")
    return text.split(marker, 1)


def step_parts():
    _, step = split_once(WORKFLOW.read_text(), "      - name: Runtime lease principal PostgreSQL permissions\n")
    _, shell = step.split("        run: |\n", 1)
    shell = dedent(shell.split("\n      - name:", 1)[0]).strip() + "\n"
    before, focus = split_once(shell, 'DISCOVERY_V3_TEST_ADMIN_URL=')
    focus, after = split_once(focus, '\n(\n')
    target = "DISCOVERY_V3_TEST_ADMIN_URL=" + focus + "\n"
    if target.count(".postgres.spec.ts") != 7:
        raise ValueError("expected seven discovery files")
    return before, target, "(\n" + after


def pin_domain_input(shape):
    # Only the eight synthetic domain characters vary. IDs, clocks, policies,
    # provider doubles and test assertions keep their original values/behavior.
    prefix = {"digits": "12345", "mixed": "123a5"}[shape]
    for name, source in [
        ("discovery-v3-public-web", "workspaceId"),
        ("manufacturer-network-v3", "randomUUID()"),
        ("discovery-v3-operations", "command.workspaceId"),
    ]:
        path = DISCOVERY / f"{name}.postgres.spec.ts"
        left, right = split_once(path.read_text(), source + ".slice(0, 8)")
        replacement = f"('{prefix}' + String(++fixtureSequence).padStart(3, '0'))"
        path.write_text("let fixtureSequence = 0;\n" + left + replacement + right)


def script(arm):
    before, target, after = step_parts()
    migrate = "pnpm --filter @global/db exec prisma migrate deploy\n"
    setup, rest = split_once(before, migrate)
    service = 'export RUNTIME_SERVICE_PROVISION_DATABASE_URL='
    _, principal_commands = split_once(rest, service)
    report = ' --reporter=default --reporter=json --outputFile.json="$RUNNER_TEMP/discovery.json"'
    target = target.replace("vitest run", "vitest run" + report)
    if arm == "A":
        return before + target + after
    if arm == "B":
        return setup + migrate + service + principal_commands + target
    # Several specs require the literal database name "global_test". Keep that
    # name and restore a freshly migrated copy immediately before discovery.
    admin = 'psql "${DATABASE_URL%/global_test}/postgres" -X -v ON_ERROR_STOP=1 -c '
    clone = admin + "'CREATE DATABASE p1_fresh TEMPLATE global_test'\n"
    swap = (admin + "'ALTER DATABASE global_test RENAME TO p1_used'\n"
            + admin + "'ALTER DATABASE p1_fresh RENAME TO global_test'\n")
    return (setup + migrate + clone + rest + swap
            + "bash infra/postgres/provision-runtime-service-principals.sh\n" + target)


def main():
    parser = argparse.ArgumentParser()
    parser.add_argument("arm", choices="ABC")
    parser.add_argument("shape", choices=["natural", "digits", "mixed"])
    args = parser.parse_args()
    if os.environ.get("GITHUB_ACTIONS") != "true" or os.environ.get("GITHUB_HEAD_REF") != "ci/p1-pg-flake-diagnosis":
        raise SystemExit("requires diagnostic PR runner")
    if args.shape != "natural":
        pin_domain_input(args.shape)
    status = subprocess.run(["bash", "-euo", "pipefail"], input=script(args.arm), text=True)
    report = Path(os.environ["RUNNER_TEMP"]) / "discovery.json"
    if report.exists():
        suites = json.loads(report.read_text())["testResults"]
        for suite in suites:
            for case in suite["assertionResults"]:
                print("PG_CASE " + json.dumps([Path(suite["name"]).name, case["fullName"], case["status"]]))
        if len(suites) != 7 or not all(s["assertionResults"] for s in suites):
            raise SystemExit("incomplete discovery report")
    elif status.returncode == 0:
        raise SystemExit("missing discovery report")
    raise SystemExit(status.returncode)


if __name__ == "__main__":
    main()
