#!/usr/bin/env node
// metrics-lint — validate the machine-readable metric dictionary (ch01 PR-01).
//
//   node scripts/metrics/metrics-lint.mjs                    # summary + issues
//   node scripts/metrics/metrics-lint.mjs --json             # machine-readable
//   node scripts/metrics/metrics-lint.mjs --base origin/main # + diff gate against a git ref
//   node scripts/metrics/metrics-lint.mjs --dir <dir> [--root <repo>] [--saas-schema <prisma>]
//
// Rules (ch01 §3.1.1, metric-dictionary.md §7):
//   - metric-definition/v1 shape, unknown fields rejected (typo guard)
//   - unique IDs/names; tier matches the ID prefix and the file's tier
//   - numerator/denominator reference registered sources (docs/metrics/schemas/sources.v1.json);
//     ACTIVE metrics may only use existing sources (planned/SaaS -> must be DRAFT); no metric may
//     use a retired source
//   - ratio metrics need a denominator; window/strata/ci vocabularies are closed
//   - changelog runs 1..version without gaps and the last entry equals `version`
//   - benchmarks carry an https URL unless the note marks the figure 「待核」
// Contract checks (offline, against files in this repository):
//   - sources.v1.json levels match the tables live after packages/db/prisma/migrations
//   - reject-reasons.v1.json keys/ingestStatus equal RawSourceDispositionCode and the latest
//     raw_source_nonaccepted_receipt_valid_v2 definition
//   - METRIC_QUERIES (metric-queries.ts) and METRIC_SPECS (metrics-snapshot.mjs) agree with the
//     dictionary on ID/version/window/ci/strata, every ACTIVE metric has a non-skipped query
//   - metric-dictionary.md §3 tables agree with the JSON on ID/name/unit/version/status/count
//   - measurement code never reads contact_point.value; measurement-alerts.mts stays read-only
//   - --base <ref>: metric rows are never deleted (use RETIRED), RETIRED IDs are not revived,
//     caliber changes (numerator/denominator/exclusions/window/strata) bump `version`, and
//     published changelog entries are append-only
// Known, already-decided drift is listed in docs/metrics/schemas/lint-waivers.v1.json; a waiver
// that no longer matches an issue fails the run (WAIVER_STALE) so the list can only shrink.
// Full EXPLAIN validation needs a database and is a follow-up.
import { execFileSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

import { parseArgs } from "./lib/psql.mjs";

const DEFAULT_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const DEFAULT_DIR = fileURLToPath(new URL("../../docs/metrics/dictionary", import.meta.url));
const DEFAULT_SOURCES = fileURLToPath(new URL("../../docs/metrics/schemas/sources.v1.json", import.meta.url));

/** Repository-relative locations of every contract the lint reads. */
export const CONTRACT_PATHS = Object.freeze({
  dictionary: "docs/metrics/dictionary",
  sources: "docs/metrics/schemas/sources.v1.json",
  alerts: "docs/metrics/alerts/rules.v1.json",
  rejectReasons: "docs/metrics/schemas/reject-reasons.v1.json",
  waivers: "docs/metrics/schemas/lint-waivers.v1.json",
  markdown: "docs/metrics/metric-dictionary.md",
  migrations: "packages/db/prisma/migrations",
  dispositionTs: "apps/api/src/discovery/raw-source-ingestion.ts",
  metricQueries: "apps/api/src/measurement/metric-queries.ts",
  metricSnapshot: "scripts/metrics/metrics-snapshot.mjs",
});
// Code that touches measurement data and must never read the encrypted contact value.
const SENSITIVE_SCAN_ROOTS = ["apps/api/src/measurement", "scripts/metrics"];
const SENSITIVE_SCAN_FILES = /^apps\/api\/scripts\/measurement-[a-z-]+\.mts$/;
const SENSITIVE_SCAN_EXT = /\.(?:ts|mts|mjs|js|sql)$/;
const SENSITIVE_SCAN_SELF = "scripts/metrics/metrics-lint.mjs";
// Scripts documented as read-only (alerts.md: 只读 SELECT) — no write statements allowed.
const READ_ONLY_SCRIPTS = ["apps/api/scripts/measurement-alerts.mts"];

const TIERS = new Set(["T0", "T1", "T2", "T3", "T4", "GUARDRAIL"]);
const UNITS = new Set([
  "ratio",
  "count",
  "count_per_1000",
  "usd",
  "usd_per_1000",
  "days",
  "hours",
  "seconds",
  "kappa",
  "index",
  "distribution",
  "status",
]);
const OWNERS = new Set(["data-eng", "backend", "gtm-ops", "product"]);
const STATUSES = new Set(["ACTIVE", "DRAFT", "DEPRECATED", "RETIRED"]);
const WINDOW_TYPES = new Set(["snapshot", "rolling", "cohort", "cumulative"]);
const CADENCES = new Set(["daily", "weekly", "monthly", "quarterly"]);
const STRATA = new Set([
  "country",
  "industry",
  "employee_band",
  "source_class",
  "provider_key",
  "channel",
  "verifier",
  "persona_role",
  "icp_id",
  "workspace_id",
  "week",
  "frame_key",
  "task",
  "field",
  "review_state",
  "disposition_code",
]);
const CI_METHODS = new Set(["wilson", "bootstrap", "none"]);
const METRIC_FIELDS = new Set([
  "schemaVersion",
  "id",
  "name",
  "tier",
  "unit",
  "owner",
  "status",
  "version",
  "effectiveFrom",
  "exprStatus",
  "definition",
  "numerator",
  "denominator",
  "exclusions",
  "window",
  "strata",
  "ci",
  "benchmark",
  "changelog",
]);
const SOURCE_LEVELS = new Set(["existing", "planned", "saas", "retired"]);
const CALIBER_FIELDS = ["numerator", "denominator", "exclusions", "window", "strata"];
const BENCHMARK_FIELDS = new Set(["note", "url"]);
const PENDING_BENCHMARK = /待核/;
const REJECT_REASON_FIELDS = new Set(["description", "owner", "action", "ingestStatus"]);
const REJECT_INGEST_STATUSES = new Set(["REJECTED", "QUARANTINED"]);
const WAIVER_FIELDS = new Set(["code", "path", "reason", "decisionOwner", "ref"]);
// Gates that protect history, privacy or read-only guarantees cannot be waived.
const NON_WAIVABLE = new Set([
  "METRIC_REMOVED",
  "METRIC_RETIRED_REVIVED",
  "VERSION_DECREASED",
  "CALIBER_CHANGED_WITHOUT_VERSION",
  "CHANGELOG_REWRITTEN",
  "BASE_UNREADABLE",
  "CONTRACT_UNREADABLE",
  "SENSITIVE_COLUMN_READ",
  "READONLY_SCRIPT_WRITE",
]);
const ID_PATTERN = /^(T[0-4]|G)-[0-9]{3}$/;
const NAME_PATTERN = /^[a-z][a-z0-9_]*$/;
const DATE_PATTERN = /^\d{4}-\d{2}-\d{2}$/;

// ch01 PR-05：告警规则（docs/metrics/alerts/rules.v1.json）与字典同门禁。
const DEFAULT_ALERTS = fileURLToPath(new URL("../../docs/metrics/alerts/rules.v1.json", import.meta.url));
const ALERT_SCHEMA = "measurement-alerts/v1";
const ALERT_ID_PATTERN = /^AL-[0-9]{3}$/;
const ALERT_SEVERITIES = new Set(["WARNING", "CRITICAL"]);
const ALERT_GRANULARITIES = new Set(["daily", "weekly"]);
const ALERT_AGGREGATIONS = new Set(["latest", "mean"]);
const ALERT_BASE_FIELDS = ["id", "metricId", "severity", "owner", "description", "kind"];
const ALERT_THRESHOLD_FIELDS = new Set([
  ...ALERT_BASE_FIELDS,
  "comparison",
  "bound",
  "granularity",
  "aggregation",
  "lookbackBuckets",
  "minSample",
  "stratumEquals",
]);
const ALERT_FRESHNESS_FIELDS = new Set([...ALERT_BASE_FIELDS, "source", "granularity", "maxAgeHours"]);

function issue(code, path, message) {
  return { code, path, message };
}

function validDate(value) {
  if (!DATE_PATTERN.test(value ?? "")) return false;
  const date = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(date.getTime()) && date.toISOString().startsWith(value);
}

function checkSource(entry, path, registry, status, issues) {
  if (!entry || typeof entry !== "object") {
    issues.push(issue("EXPR_MISSING", path, "expected {expr, source}"));
    return;
  }
  if (typeof entry.expr !== "string" || entry.expr.trim() === "") {
    issues.push(issue("EXPR_MISSING", `${path}.expr`, "expr must be a non-empty string"));
  }
  const source = entry.source;
  const level = registry.all.has(source) ? registry.level.get(source) : null;
  if (!level) {
    issues.push(issue("SOURCE_UNKNOWN", `${path}.source`, `source "${source}" is not registered in sources.v1.json`));
    return;
  }
  if (level === "retired") {
    issues.push(issue("SOURCE_RETIRED_REFERENCED", `${path}.source`, `source "${source}" was dropped by a migration (sources.v1.json retired)`));
    return;
  }
  if (status === "ACTIVE" && level !== "existing") {
    issues.push(
      issue("ACTIVE_SOURCE_NOT_EXISTING", `${path}.source`, `ACTIVE metrics may only use existing sources, "${source}" is ${level}`),
    );
  }
}

function validateChangelog(metric, issues, where) {
  const changelog = metric.changelog;
  if (!Array.isArray(changelog) || changelog.length === 0) {
    issues.push(issue("CHANGELOG_MISSING", `${where}.changelog`, "at least one changelog entry is required"));
    return;
  }
  const versions = [];
  changelog.forEach((entry, index) => {
    const path = `${where}.changelog[${index}]`;
    if (!Number.isInteger(entry?.version) || entry.version < 1) {
      issues.push(issue("CHANGELOG_VERSION_INVALID", `${path}.version`, "version must be a positive integer"));
      return;
    }
    versions.push(entry.version);
    if (!validDate(entry.at)) issues.push(issue("CHANGELOG_DATE_INVALID", `${path}.at`, "at must be a real YYYY-MM-DD"));
    if (typeof entry.breaking !== "boolean") {
      issues.push(issue("CHANGELOG_BREAKING_INVALID", `${path}.breaking`, "breaking must be boolean"));
    }
    if (typeof entry.note !== "string" || entry.note.trim() === "") {
      issues.push(issue("CHANGELOG_NOTE_MISSING", `${path}.note`, "note must be a non-empty string"));
    }
  });
  versions.forEach((value, index) => {
    if (value !== index + 1) {
      issues.push(issue("CHANGELOG_VERSION_GAP", `${where}.changelog`, `expected version ${index + 1}, got ${value}`));
    }
  });
  if (versions.length > 0 && versions[versions.length - 1] !== metric.version) {
    issues.push(
      issue("CHANGELOG_LATEST_MISMATCH", `${where}.changelog`, `latest changelog version ${versions[versions.length - 1]} != version ${metric.version}`),
    );
  }
}

/** Validate one metric definition. Returns issues. */
export function validateMetric(metric, { fileTier, registry }) {
  const issues = [];
  const where = `metric:${metric?.id ?? "?"}`;
  for (const field of Object.keys(metric ?? {})) {
    if (!METRIC_FIELDS.has(field)) {
      issues.push(issue("UNKNOWN_FIELD", `${where}.${field}`, `unknown field "${field}"`));
    }
  }
  if (metric?.schemaVersion !== "metric-definition/v1") {
    issues.push(issue("SCHEMA_VERSION", `${where}.schemaVersion`, "must be metric-definition/v1"));
  }
  if (!ID_PATTERN.test(metric?.id ?? "")) {
    issues.push(issue("ID_INVALID", `${where}.id`, `invalid id: ${metric?.id}`));
  } else {
    const prefix = metric.id.startsWith("G-") ? "GUARDRAIL" : metric.id.slice(0, 2);
    if (prefix !== metric.tier) {
      issues.push(issue("TIER_PREFIX_MISMATCH", `${where}.tier`, `id ${metric.id} implies tier ${prefix}, got ${metric.tier}`));
    }
  }
  if (fileTier && metric?.tier !== fileTier) {
    issues.push(issue("TIER_FILE_MISMATCH", `${where}.tier`, `file tier ${fileTier} != metric tier ${metric?.tier}`));
  }
  if (!TIERS.has(metric?.tier)) issues.push(issue("TIER_INVALID", `${where}.tier`, `unknown tier: ${metric?.tier}`));
  if (!NAME_PATTERN.test(metric?.name ?? "")) {
    issues.push(issue("NAME_INVALID", `${where}.name`, `name must be snake_case: ${metric?.name}`));
  }
  if (!UNITS.has(metric?.unit)) issues.push(issue("UNIT_INVALID", `${where}.unit`, `unknown unit: ${metric?.unit}`));
  if (!OWNERS.has(metric?.owner)) issues.push(issue("OWNER_INVALID", `${where}.owner`, `unknown owner: ${metric?.owner}`));
  if (!STATUSES.has(metric?.status)) issues.push(issue("STATUS_INVALID", `${where}.status`, `unknown status: ${metric?.status}`));
  if (!Number.isInteger(metric?.version) || metric.version < 1) {
    issues.push(issue("VERSION_INVALID", `${where}.version`, "version must be a positive integer"));
  }
  if (!validDate(metric?.effectiveFrom)) {
    issues.push(issue("EFFECTIVE_DATE_INVALID", `${where}.effectiveFrom`, "effectiveFrom must be a real YYYY-MM-DD"));
  }
  if (!new Set(["CHECKED", "PENDING"]).has(metric?.exprStatus)) {
    issues.push(
      issue("EXPR_STATUS_INVALID", `${where}.exprStatus`, "exprStatus must be CHECKED or PENDING (ch01 PR-01 acceptance)"),
    );
  }
  if (typeof metric?.definition !== "string" || metric.definition.trim().length < 10) {
    issues.push(issue("DEFINITION_MISSING", `${where}.definition`, "definition must be a non-trivial string"));
  }
  checkSource(metric?.numerator, `${where}.numerator`, registry, metric?.status, issues);
  if (metric?.unit === "ratio" || metric?.unit === "count_per_1000") {
    if (metric?.denominator === null || metric?.denominator === undefined) {
      issues.push(issue("DENOMINATOR_MISSING", `${where}.denominator`, `unit ${metric?.unit} requires a denominator`));
    } else {
      checkSource(metric.denominator, `${where}.denominator`, registry, metric?.status, issues);
    }
  } else if (metric?.denominator !== null && metric?.denominator !== undefined) {
    checkSource(metric.denominator, `${where}.denominator`, registry, metric?.status, issues);
  }
  if (!Array.isArray(metric?.exclusions)) {
    issues.push(issue("EXCLUSIONS_MISSING", `${where}.exclusions`, "exclusions must be an array"));
  } else if (metric.exclusions.some((entry) => typeof entry !== "string" || entry.trim() === "")) {
    issues.push(issue("EXCLUSION_INVALID", `${where}.exclusions`, "every exclusion must be a non-empty string"));
  }
  const window = metric?.window;
  if (!WINDOW_TYPES.has(window?.type)) {
    issues.push(issue("WINDOW_INVALID", `${where}.window.type`, `unknown window type: ${window?.type}`));
  } else if (window.type === "rolling" && !(Number.isInteger(window.days) && window.days > 0)) {
    issues.push(issue("WINDOW_INVALID", `${where}.window.days`, "rolling window requires days > 0"));
  } else if (window.type === "cohort" && !(Number.isInteger(window.days) && window.days > 0)) {
    issues.push(issue("WINDOW_INVALID", `${where}.window.days`, "cohort window requires days > 0"));
  } else if (window.type === "snapshot" && !CADENCES.has(window.cadence)) {
    issues.push(issue("WINDOW_INVALID", `${where}.window.cadence`, "snapshot window requires a cadence"));
  } else if (window.type === "cumulative" && !CADENCES.has(window.cadence)) {
    issues.push(issue("WINDOW_INVALID", `${where}.window.cadence`, "cumulative window requires a cadence"));
  }
  if (!Array.isArray(metric?.strata) || metric.strata.length === 0) {
    issues.push(issue("STRATA_INVALID", `${where}.strata`, "strata must be a non-empty array"));
  } else {
    for (const stratum of metric.strata) {
      if (!STRATA.has(stratum)) issues.push(issue("STRATA_INVALID", `${where}.strata`, `unknown stratum: ${stratum}`));
    }
  }
  const method = metric?.ci?.method;
  if (!CI_METHODS.has(method)) {
    issues.push(issue("CI_INVALID", `${where}.ci.method`, `unknown ci method: ${method}`));
  } else if (metric.unit === "count_per_1000") {
    // Density per 1,000 accounts can exceed 1,000; Wilson is only valid for [0, 1] proportions.
    if (method !== "bootstrap") {
      issues.push(
        issue("CI_INVALID", `${where}.ci.method`, "count_per_1000 density metrics must use bootstrap (wilson is invalid above 1.0)"),
      );
    }
  } else if (metric.unit === "ratio") {
    // Guardrail ratios like suppression_hit_rate are all-or-nothing checks, so
    // ci=none is allowed for GUARDRAIL tier only.
    if (method === "none" && metric.tier !== "GUARDRAIL") {
      issues.push(issue("CI_INVALID", `${where}.ci.method`, `${metric.unit} metrics need wilson or bootstrap`));
    }
  } else if (["index", "distribution", "status"].includes(metric.unit) && method !== "none") {
    issues.push(issue("CI_INVALID", `${where}.ci.method`, `${metric.unit} metrics must use ci=none`));
  }
  if (metric?.benchmark !== undefined && metric?.benchmark !== null) {
    const benchmark = metric.benchmark;
    if (typeof benchmark !== "object" || Array.isArray(benchmark)) {
      issues.push(issue("BENCHMARK_INVALID", `${where}.benchmark`, "benchmark must be an object {note, url}"));
    } else {
      for (const field of Object.keys(benchmark)) {
        if (!BENCHMARK_FIELDS.has(field)) {
          issues.push(issue("UNKNOWN_FIELD", `${where}.benchmark.${field}`, `unknown benchmark field "${field}"`));
        }
      }
      if (typeof benchmark.note !== "string" || benchmark.note.trim() === "") {
        issues.push(issue("BENCHMARK_NOTE_MISSING", `${where}.benchmark.note`, "benchmark note must be a non-empty string"));
      }
      if (benchmark.url !== undefined && !/^https:\/\/\S+$/.test(benchmark.url ?? "")) {
        issues.push(issue("BENCHMARK_URL_INVALID", `${where}.benchmark.url`, "benchmark url must be https://"));
      } else if (benchmark.url === undefined && !PENDING_BENCHMARK.test(benchmark.note ?? "")) {
        issues.push(
          issue("BENCHMARK_URL_MISSING", `${where}.benchmark.url`, "external benchmarks need an https URL unless the note is marked 「待核」"),
        );
      }
    }
  }
  validateChangelog(metric ?? {}, issues, where);
  return issues;
}

/** Validate a whole dictionary: wrapper files, cross-file uniqueness, registry. */
export function lintDictionary(files, { sources }) {
  const issues = [];
  const level = new Map();
  for (const [group, names] of Object.entries(sources.sources ?? {})) {
    if (!SOURCE_LEVELS.has(group)) {
      issues.push(issue("SOURCE_LEVEL_INVALID", `sources.${group}`, `unknown source level "${group}"`));
      continue;
    }
    if (!Array.isArray(names)) {
      issues.push(issue("SOURCE_LEVEL_INVALID", `sources.${group}`, "source level must be an array of table names"));
      continue;
    }
    for (const name of names) {
      if (level.has(name)) {
        issues.push(issue("SOURCE_DUPLICATE", `sources.${group}.${name}`, `also registered under ${level.get(name)}`));
        continue;
      }
      level.set(name, group);
    }
  }
  const registry = { all: new Set(level.keys()), level };
  const seenIds = new Map();
  const seenNames = new Map();
  let total = 0;
  for (const { path, document } of files) {
    if (document?.schemaVersion !== "metric-dictionary/v1") {
      issues.push(issue("FILE_SCHEMA_VERSION", path, "dictionary files must declare metric-dictionary/v1"));
      continue;
    }
    if (!TIERS.has(document?.tier)) {
      issues.push(issue("FILE_TIER_INVALID", `${path}.tier`, `unknown file tier: ${document?.tier}`));
    }
    if (!Array.isArray(document?.metrics) || document.metrics.length === 0) {
      issues.push(issue("FILE_METRICS_EMPTY", `${path}.metrics`, "dictionary file must contain metrics"));
      continue;
    }
    for (const metric of document.metrics) {
      total += 1;
      issues.push(...validateMetric(metric, { fileTier: document.tier, registry }));
      if (seenIds.has(metric?.id)) {
        issues.push(issue("ID_DUPLICATE", `metric:${metric?.id}`, `also defined in ${seenIds.get(metric?.id)} and ${path}`));
      } else {
        seenIds.set(metric?.id, path);
      }
      if (seenNames.has(metric?.name)) {
        issues.push(issue("NAME_DUPLICATE", `metric:${metric?.name}`, `also defined in ${seenNames.get(metric?.name)} and ${path}`));
      } else {
        seenNames.set(metric?.name, path);
      }
    }
  }
  const summary = {
    files: files.length,
    metrics: total,
    byTier: {},
    byStatus: {},
    bySourceLevel: { existing: 0, planned: 0, saas: 0, retired: 0 },
  };
  for (const { document } of files) {
    for (const metric of document.metrics ?? []) {
      summary.byTier[metric.tier] = (summary.byTier[metric.tier] ?? 0) + 1;
      summary.byStatus[metric.status] = (summary.byStatus[metric.status] ?? 0) + 1;
      const sourceLevel = registry.level.get(metric.numerator?.source);
      if (sourceLevel) summary.bySourceLevel[sourceLevel] += 1;
    }
  }
  return { issues, summary };
}

/**
 * Validate the alert rules document (ch01 PR-05). `metricIds` is the set of
 * ids defined by the dictionary — a rule pointing at an undefined metric is
 * dead weight that would silently never fire.
 */
export function lintAlerts(document, { metricIds }) {
  const issues = [];
  if (document?.schemaVersion !== ALERT_SCHEMA) {
    issues.push(issue("ALERT_SCHEMA_VERSION", "alerts.schemaVersion", `must be ${ALERT_SCHEMA}`));
  }
  const rules = document?.rules;
  if (!Array.isArray(rules) || rules.length === 0) {
    issues.push(issue("ALERT_RULES_MISSING", "alerts.rules", "rules must be a non-empty array"));
    return { issues, summary: { rules: 0, byKind: {}, bySeverity: {} } };
  }
  const seen = new Map();
  const summary = { rules: rules.length, byKind: {}, bySeverity: {} };
  rules.forEach((rule, index) => {
    const where = `alert:${rule?.id ?? `#${index}`}`;
    const kind = rule?.kind;
    if (!ALERT_ID_PATTERN.test(rule?.id ?? "")) {
      issues.push(issue("ALERT_ID_INVALID", `${where}.id`, `invalid id: ${rule?.id}`));
    } else if (seen.has(rule.id)) {
      issues.push(issue("ALERT_ID_DUPLICATE", where, `duplicate rule id ${rule.id}`));
    } else {
      seen.set(rule.id, index);
    }
    if (!metricIds.has(rule?.metricId)) {
      issues.push(issue("ALERT_METRIC_UNKNOWN", `${where}.metricId`, `metric "${rule?.metricId}" is not defined in the dictionary`));
    }
    if (!ALERT_SEVERITIES.has(rule?.severity)) {
      issues.push(issue("ALERT_SEVERITY_INVALID", `${where}.severity`, `unknown severity: ${rule?.severity}`));
    } else {
      summary.bySeverity[rule.severity] = (summary.bySeverity[rule.severity] ?? 0) + 1;
    }
    if (!OWNERS.has(rule?.owner)) {
      issues.push(issue("ALERT_OWNER_INVALID", `${where}.owner`, `unknown owner: ${rule?.owner}`));
    }
    if (typeof rule?.description !== "string" || rule.description.trim().length < 10) {
      issues.push(issue("ALERT_DESCRIPTION_MISSING", `${where}.description`, "description must be a non-trivial string"));
    }
    let allowed;
    if (kind === "threshold") {
      allowed = ALERT_THRESHOLD_FIELDS;
    } else if (kind === "freshness") {
      allowed = ALERT_FRESHNESS_FIELDS;
    } else {
      issues.push(issue("ALERT_KIND_INVALID", `${where}.kind`, `kind must be threshold or freshness: ${kind}`));
      allowed = new Set([...ALERT_THRESHOLD_FIELDS, ...ALERT_FRESHNESS_FIELDS]);
    }
    summary.byKind[kind] = (summary.byKind[kind] ?? 0) + 1;
    for (const field of Object.keys(rule ?? {})) {
      if (!allowed.has(field)) {
        issues.push(issue("ALERT_UNKNOWN_FIELD", `${where}.${field}`, `field "${field}" is not allowed for kind ${kind}`));
      }
    }
    if (kind === "threshold") {
      if (rule.comparison !== "below" && rule.comparison !== "above") {
        issues.push(issue("ALERT_COMPARISON_INVALID", `${where}.comparison`, "comparison must be below or above"));
      }
      if (typeof rule.bound !== "number" || !Number.isFinite(rule.bound)) {
        issues.push(issue("ALERT_BOUND_INVALID", `${where}.bound`, "bound must be a finite number"));
      }
      if (!ALERT_GRANULARITIES.has(rule.granularity)) {
        issues.push(issue("ALERT_GRANULARITY_INVALID", `${where}.granularity`, "granularity must be daily or weekly"));
      }
      if (rule.aggregation !== undefined && !ALERT_AGGREGATIONS.has(rule.aggregation)) {
        issues.push(issue("ALERT_AGGREGATION_INVALID", `${where}.aggregation`, "aggregation must be latest or mean"));
      }
      if (rule.aggregation === "mean" && rule.lookbackBuckets === undefined) {
        issues.push(issue("ALERT_LOOKBACK_INVALID", `${where}.lookbackBuckets`, "mean aggregation requires lookbackBuckets"));
      }
      if (
        rule.lookbackBuckets !== undefined &&
        (!Number.isInteger(rule.lookbackBuckets) || rule.lookbackBuckets < 1 || rule.lookbackBuckets > 90)
      ) {
        issues.push(issue("ALERT_LOOKBACK_INVALID", `${where}.lookbackBuckets`, "lookbackBuckets must be an integer in [1, 90]"));
      }
      if (rule.minSample !== undefined && (!Number.isInteger(rule.minSample) || rule.minSample < 1)) {
        issues.push(issue("ALERT_MINSAMPLE_INVALID", `${where}.minSample`, "minSample must be a positive integer"));
      }
      if (
        !rule.stratumEquals ||
        typeof rule.stratumEquals !== "object" ||
        Array.isArray(rule.stratumEquals) ||
        Object.keys(rule.stratumEquals).length === 0 ||
        Object.values(rule.stratumEquals).some((value) => typeof value !== "string")
      ) {
        issues.push(
          issue("ALERT_STRATUM_INVALID", `${where}.stratumEquals`, "threshold rules need a non-empty stratumEquals object of strings"),
        );
      }
    } else if (kind === "freshness") {
      if (rule.source !== "observation" && rule.source !== "rollup") {
        issues.push(issue("ALERT_SOURCE_INVALID", `${where}.source`, "source must be observation or rollup"));
      }
      if (rule.source === "rollup" && !ALERT_GRANULARITIES.has(rule.granularity)) {
        issues.push(issue("ALERT_GRANULARITY_INVALID", `${where}.granularity`, "rollup freshness rules require granularity daily or weekly"));
      }
      if (rule.source === "observation" && rule.granularity !== undefined) {
        issues.push(issue("ALERT_UNKNOWN_FIELD", `${where}.granularity`, "granularity is only meaningful for rollup freshness rules"));
      }
      if (!Number.isInteger(rule.maxAgeHours) || rule.maxAgeHours < 1 || rule.maxAgeHours > 8760) {
        issues.push(issue("ALERT_MAXAGE_INVALID", `${where}.maxAgeHours`, "maxAgeHours must be an integer in [1, 8760]"));
      }
    } else if (rule.granularity !== undefined && !ALERT_GRANULARITIES.has(rule.granularity)) {
      issues.push(issue("ALERT_GRANULARITY_INVALID", `${where}.granularity`, "granularity must be daily or weekly"));
    }
  });
  return { issues, summary };
}

// ---------------------------------------------------------------------------
// Contract helpers (pure functions over file contents; IO stays in main()).
// ---------------------------------------------------------------------------

function stripSqlComments(sql) {
  return sql.replace(/\/\*[\s\S]*?\*\//g, " ").replace(/--[^\n]*/g, " ");
}

function bareTableName(token) {
  const parts = token.replace(/"/g, "").trim().toLowerCase().split(".");
  if (parts.length > 2 || (parts.length === 2 && parts[0] !== "public")) return null;
  const name = parts[parts.length - 1];
  return /^[a-z_][a-z0-9_]*$/.test(name) ? name : null;
}

/**
 * Replay CREATE/DROP/RENAME TABLE statements of ordered migrations and return
 * the set of public tables that exist after the last one. `migrations` is
 * [{ name, sql }] in apply order.
 */
export function liveTablesFromMigrations(migrations) {
  const live = new Set();
  const name = String.raw`((?:"?[A-Za-z_][A-Za-z0-9_]*"?\.)?"?[A-Za-z_][A-Za-z0-9_]*"?)`;
  const patterns = [
    ["create", new RegExp(String.raw`\bcreate\s+(?:(?:global|local)\s+)?(temp\s+|temporary\s+|unlogged\s+)?table\s+(?:if\s+not\s+exists\s+)?${name}`, "gi")],
    ["drop", /\bdrop\s+table\s+(?:if\s+exists\s+)?([^;]+);/gi],
    ["rename", new RegExp(String.raw`\balter\s+table\s+(?:if\s+exists\s+)?(?:only\s+)?${name}\s+rename\s+to\s+${name}`, "gi")],
  ];
  for (const { sql } of migrations) {
    const text = stripSqlComments(sql);
    const events = [];
    for (const [kind, pattern] of patterns) {
      for (const match of text.matchAll(pattern)) events.push({ kind, index: match.index, match });
    }
    events.sort((left, right) => left.index - right.index);
    for (const { kind, match } of events) {
      if (kind === "create") {
        if (match[1] && !/unlogged/i.test(match[1])) continue; // temp tables never persist
        const table = bareTableName(match[2]);
        if (table) live.add(table);
      } else if (kind === "drop") {
        for (const token of match[1].replace(/\b(?:cascade|restrict)\b/gi, "").split(",")) {
          const table = bareTableName(token);
          if (table) live.delete(table);
        }
      } else {
        const from = bareTableName(match[1]);
        const to = bareTableName(match[2]);
        if (from && to && live.delete(from)) live.add(to);
      }
    }
  }
  return live;
}

/** Collect @@map("...") names attached to Prisma models (enums excluded). */
export function prismaModelTables(schema) {
  const tables = new Set();
  for (const block of schema.matchAll(/^model\s+\w+\s*\{([\s\S]*?)^\}/gm)) {
    const mapped = block[1].match(/@@map\("([^"]+)"\)/);
    if (mapped) tables.add(mapped[1]);
  }
  return tables;
}

/** sources.v1.json levels vs the engine tables that actually exist. */
export function lintSourceRegistry(sources, { liveTables, saasTables = null }) {
  const issues = [];
  for (const [group, names] of Object.entries(sources?.sources ?? {})) {
    if (!Array.isArray(names)) continue;
    for (const table of names) {
      const path = `sources.${group}.${table}`;
      const inEngine = liveTables.has(table);
      if (group === "existing" && !inEngine) {
        issues.push(issue("SOURCE_EXISTING_NOT_IN_DB", path, "registered as existing but no live table after packages/db/prisma/migrations"));
      } else if (group === "planned" && inEngine) {
        issues.push(issue("SOURCE_PLANNED_ALREADY_IN_DB", path, "registered as planned but the table already exists in the engine database"));
      } else if (group === "retired" && inEngine) {
        issues.push(issue("SOURCE_RETIRED_STILL_IN_DB", path, "registered as retired but the table still exists in the engine database"));
      } else if (group === "saas" && inEngine) {
        issues.push(issue("SOURCE_SAAS_IN_ENGINE", path, "registered as saas but the table exists in the engine database"));
      }
      if (group === "saas" && saasTables && !saasTables.has(table)) {
        issues.push(issue("SOURCE_SAAS_NOT_IN_SAAS", path, "registered as saas but no gain-saas Prisma model maps to this table"));
      }
    }
  }
  return issues;
}

/** RawSourceDispositionCode union members from raw-source-ingestion.ts. */
export function parseDispositionUnion(ts) {
  const match = ts.match(/export\s+type\s+RawSourceDispositionCode\s*=([^;]+);/);
  if (!match) return null;
  return [...match[1].matchAll(/["']([A-Z0-9_]+)["']/g)].map((entry) => entry[1]);
}

/**
 * Status -> disposition codes accepted by the latest definition of
 * public.raw_source_nonaccepted_receipt_valid_v2 (the DB-level contract).
 */
export function parseReceiptFunction(migrations) {
  let latest = null;
  for (const migration of migrations) {
    const text = stripSqlComments(migration.sql);
    const pattern = /create\s+(?:or\s+replace\s+)?function\s+(?:public\.)?raw_source_nonaccepted_receipt_valid_v2\s*\(/gi;
    for (const match of text.matchAll(pattern)) latest = { migration: migration.name, body: text.slice(match.index) };
  }
  if (!latest) return null;
  const tag = latest.body.match(/\bAS\s+(\$[A-Za-z_]*\$)/);
  const end = tag ? latest.body.indexOf(tag[1], latest.body.indexOf(tag[1]) + tag[1].length) : -1;
  const body = end > 0 ? latest.body.slice(0, end) : latest.body;
  const byStatus = {};
  for (const branch of body.matchAll(/p_status\s*=\s*'([A-Z_]+)'\s*THEN([\s\S]*?)(?=\bELSIF\b|\bEND\s+IF\b)/gi)) {
    const list = branch[2].match(/p_disposition\s+IN\s*\(([^)]*)\)/i);
    if (list) byStatus[branch[1]] = [...list[1].matchAll(/'([A-Z0-9_]+)'/g)].map((entry) => entry[1]);
  }
  return { migration: latest.migration, byStatus };
}

/** reject-reasons.v1.json vs the TypeScript union and the DB receipt function. */
export function lintRejectReasons(document, { unionCodes, receipt }) {
  const issues = [];
  if (document?.schemaVersion !== "reject-reasons/v1") {
    issues.push(issue("REJECT_REASONS_SCHEMA_VERSION", "rejectReasons.schemaVersion", "must be reject-reasons/v1"));
  }
  const reasons = document?.reasons && typeof document.reasons === "object" ? document.reasons : {};
  const dbStatus = new Map();
  for (const [status, codes] of Object.entries(receipt?.byStatus ?? {})) {
    for (const code of codes) dbStatus.set(code, status);
  }
  const union = new Set(unionCodes ?? []);
  for (const code of union) {
    if (!dbStatus.has(code)) {
      issues.push(issue("DISPOSITION_CONTRACT_DRIFT", `rejectReasons.${code}`, `in RawSourceDispositionCode but not accepted by ${receipt?.migration ?? "the receipt function"}`));
    }
  }
  for (const code of dbStatus.keys()) {
    if (!union.has(code)) {
      issues.push(issue("DISPOSITION_CONTRACT_DRIFT", `rejectReasons.${code}`, "accepted by the receipt function but missing from RawSourceDispositionCode"));
    }
  }
  for (const code of new Set([...union, ...dbStatus.keys()])) {
    if (!(code in reasons)) {
      issues.push(issue("REJECT_REASON_MISSING", `rejectReasons.${code}`, "disposition code is emitted by the engine but not registered"));
    }
  }
  for (const [code, entry] of Object.entries(reasons)) {
    const path = `rejectReasons.${code}`;
    if (!union.has(code) && !dbStatus.has(code)) {
      issues.push(issue("REJECT_REASON_UNKNOWN", path, "registered code is not a RawSourceDispositionCode"));
    }
    if (!entry || typeof entry !== "object") {
      issues.push(issue("REJECT_REASON_INVALID", path, "entry must be an object"));
      continue;
    }
    for (const field of Object.keys(entry)) {
      if (!REJECT_REASON_FIELDS.has(field)) issues.push(issue("UNKNOWN_FIELD", `${path}.${field}`, `unknown field "${field}"`));
    }
    for (const field of ["description", "action"]) {
      if (typeof entry[field] !== "string" || entry[field].trim() === "") {
        issues.push(issue("REJECT_REASON_INVALID", `${path}.${field}`, `${field} must be a non-empty string`));
      }
    }
    if (!OWNERS.has(entry.owner)) issues.push(issue("REJECT_REASON_INVALID", `${path}.owner`, `unknown owner: ${entry.owner}`));
    if (!REJECT_INGEST_STATUSES.has(entry.ingestStatus)) {
      issues.push(issue("REJECT_REASON_INVALID", `${path}.ingestStatus`, "ingestStatus must be REJECTED or QUARANTINED"));
    } else if (dbStatus.has(code) && dbStatus.get(code) !== entry.ingestStatus) {
      issues.push(issue("REJECT_REASON_STATUS_MISMATCH", `${path}.ingestStatus`, `DB receipt function writes ${dbStatus.get(code)}, registry says ${entry.ingestStatus}`));
    }
  }
  return issues;
}

function matchParen(text, open) {
  let depth = 0;
  let quote = null;
  for (let index = open; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if (char === "(") depth += 1;
    else if (char === ")" && --depth === 0) return index;
  }
  return -1;
}

function splitTopLevel(text) {
  const parts = [];
  let depth = 0;
  let quote = null;
  let start = 0;
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index];
    if (quote) {
      if (char === quote) quote = null;
      continue;
    }
    if (char === "'" || char === '"') quote = char;
    else if (char === "(") depth += 1;
    else if (char === ")") depth -= 1;
    else if (char === "," && depth === 0) {
      parts.push(text.slice(start, index).trim());
      start = index + 1;
    }
  }
  parts.push(text.slice(start).trim());
  return parts;
}

/** Keys of every `jsonb_build_object(...) stratum` expression in a SQL chunk. */
export function stratumKeys(sql) {
  const keys = new Set();
  for (const match of sql.matchAll(/jsonb_build_object\s*\(/gi)) {
    const open = match.index + match[0].length - 1;
    const close = matchParen(sql, open);
    if (close < 0 || !/^\s*(?:as\s+)?stratum\b/i.test(sql.slice(close + 1))) continue;
    splitTopLevel(sql.slice(open + 1, close)).forEach((arg, index) => {
      const key = arg.match(/^'([a-z0-9_]+)'$/);
      if (index % 2 === 0 && key) keys.add(key[1]);
    });
  }
  return [...keys];
}

/** Static parse of METRIC_QUERIES in metric-queries.ts (no TS toolchain needed). */
export function parseMetricQueries(ts) {
  const start = ts.indexOf("export const METRIC_QUERIES");
  if (start < 0) return null;
  const body = ts.slice(start);
  const heads = [...body.matchAll(/\bmetricId:\s*"([^"]+)"/g)];
  return heads.map((head, index) => {
    const chunk = body.slice(head.index, index + 1 < heads.length ? heads[index + 1].index : undefined);
    const field = (key, pattern) => chunk.match(new RegExp(String.raw`\b${key}:\s*${pattern}`))?.[1];
    const number = (key) => (field(key, "(\\d+)") === undefined ? undefined : Number(field(key, "(\\d+)")));
    return {
      metricId: head[1],
      metricVersion: number("metricVersion"),
      windowMode: field("windowMode", '"(\\w+)"'),
      rollingDays: number("rollingDays"),
      scale: number("scale") ?? 1,
      ciMethod: field("ciMethod", '"(\\w+)"'),
      skipReason: field("skipReason", '"([^"]+)"'),
      strata: stratumKeys(chunk),
    };
  });
}

/** Static parse of METRIC_SPECS in metrics-snapshot.mjs. */
export function parseSnapshotSpecs(source) {
  const start = source.indexOf("export const METRIC_SPECS");
  if (start < 0) return null;
  const block = source.slice(start, source.indexOf("});", start));
  const specs = new Map();
  for (const entry of block.matchAll(/"((?:T[0-4]|G)-\d{3})":\s*\{([^}]*)\}/g)) {
    const spec = {};
    for (const pair of entry[2].matchAll(/(\w+):\s*("[^"]*"|\d+)/g)) {
      spec[pair[1]] = pair[2].startsWith('"') ? pair[2].slice(1, -1) : Number(pair[2]);
    }
    specs.set(entry[1], spec);
  }
  return specs;
}

/** Dictionary vs implementation (runtime queries and the offline snapshot script). */
export function lintImplementation(metrics, { queries, specs }) {
  const issues = [];
  const byId = new Map(metrics.map((metric) => [metric.id, metric]));
  const queryById = new Map();
  for (const query of queries) {
    const where = `metric:${query.metricId}`;
    if (queryById.has(query.metricId)) {
      issues.push(issue("IMPL_DUPLICATE", `${where}.implementation`, "METRIC_QUERIES defines this metric twice"));
    }
    queryById.set(query.metricId, query);
    const metric = byId.get(query.metricId);
    if (!metric) {
      issues.push(issue("IMPL_METRIC_UNKNOWN", `${where}.implementation`, "METRIC_QUERIES references a metric missing from the dictionary"));
      continue;
    }
    if (query.metricVersion !== metric.version) {
      issues.push(issue("IMPL_VERSION_MISMATCH", `${where}.version`, `metric-queries.ts v${query.metricVersion} != dictionary v${metric.version}`));
    }
    if (metric.status !== "ACTIVE") {
      issues.push(issue("IMPL_NOT_ACTIVE", `${where}.status`, `METRIC_QUERIES computes a ${metric.status} metric`));
    }
    if (query.skipReason) {
      if (metric.status === "ACTIVE") {
        issues.push(issue("ACTIVE_IMPL_SKIPPED", `${where}.implementation`, `ACTIVE metric is registered but skipped (${query.skipReason})`));
      }
      continue;
    }
    if (query.windowMode !== metric.window?.type) {
      issues.push(issue("IMPL_WINDOW_MISMATCH", `${where}.window`, `metric-queries.ts ${query.windowMode} != dictionary ${metric.window?.type}`));
    } else if (query.windowMode === "rolling" && query.rollingDays !== metric.window.days) {
      issues.push(issue("IMPL_WINDOW_MISMATCH", `${where}.window`, `metric-queries.ts rolling ${query.rollingDays}d != dictionary ${metric.window.days}d`));
    }
    if (query.ciMethod !== metric.ci?.method) {
      issues.push(issue("IMPL_CI_MISMATCH", `${where}.ci`, `metric-queries.ts ${query.ciMethod} != dictionary ${metric.ci?.method}`));
    }
    if ((query.scale === 1000) !== (metric.unit === "count_per_1000")) {
      issues.push(issue("IMPL_SCALE_MISMATCH", `${where}.unit`, `scale ${query.scale} does not match unit ${metric.unit}`));
    }
    const declared = new Set(metric.strata ?? []);
    const undeclared = query.strata.filter((key) => !declared.has(key));
    if (query.strata.length === 0) {
      issues.push(issue("IMPL_STRATUM_UNPARSED", `${where}.strata`, "no jsonb_build_object(...) stratum found in the query"));
    } else if (undeclared.length > 0) {
      issues.push(issue("IMPL_STRATUM_UNDECLARED", `${where}.strata`, `query emits stratum keys not in dictionary strata: ${undeclared.join(", ")}`));
    }
  }
  for (const metric of metrics) {
    if (metric.status === "ACTIVE" && !queryById.has(metric.id)) {
      issues.push(issue("ACTIVE_NOT_IMPLEMENTED", `metric:${metric.id}.implementation`, "ACTIVE metric has no METRIC_QUERIES entry"));
    }
  }
  for (const query of queries) {
    if (query.skipReason) continue;
    const spec = specs.get(query.metricId);
    const where = `metric:${query.metricId}.snapshot`;
    if (!spec) {
      issues.push(issue("SNAPSHOT_PARITY", where, "computed by metric-queries.ts but missing from metrics-snapshot.mjs METRIC_SPECS"));
      continue;
    }
    const drift = [];
    if (spec.version !== query.metricVersion) drift.push(`version ${spec.version}/${query.metricVersion}`);
    if (spec.windowType !== query.windowMode) drift.push(`window ${spec.windowType}/${query.windowMode}`);
    if ((spec.rollingDays ?? null) !== (query.rollingDays ?? null)) drift.push(`rollingDays ${spec.rollingDays}/${query.rollingDays}`);
    if (spec.ciMethod !== query.ciMethod) drift.push(`ci ${spec.ciMethod}/${query.ciMethod}`);
    if ((spec.scale ?? 1) !== query.scale) drift.push(`scale ${spec.scale}/${query.scale}`);
    if (spec.dimensionKey && !query.strata.includes(spec.dimensionKey)) drift.push(`dimension ${spec.dimensionKey}`);
    if (drift.length > 0) issues.push(issue("SNAPSHOT_PARITY", where, `metrics-snapshot.mjs vs metric-queries.ts: ${drift.join("; ")}`));
  }
  for (const id of specs.keys()) {
    const query = queryById.get(id);
    if (!query || query.skipReason) {
      issues.push(issue("SNAPSHOT_PARITY", `metric:${id}.snapshot`, "metrics-snapshot.mjs computes a metric that metric-queries.ts does not"));
    }
  }
  return issues;
}

/** metric-dictionary.md §3 tables vs the machine dictionary. */
export function lintMarkdownDictionary(markdown, metrics) {
  const issues = [];
  const rows = new Map();
  for (const line of markdown.split(/\r?\n/)) {
    const row = line.match(/^\|\s*((?:T[0-4]|G)-\d{3})(?:\s*\(v(\d+)\))?\s*\|\s*`([^`]+)`\s*\|\s*([a-z_0-9]+)\s*\|(.*)\|\s*$/);
    if (!row) continue;
    const cells = row[5].split("|").map((cell) => cell.trim());
    const status = cells[cells.length - 2]?.match(/^(ACTIVE|DRAFT|DEPRECATED|RETIRED)/)?.[1] ?? null;
    if (rows.has(row[1])) issues.push(issue("MD_METRIC_DUPLICATE", `md:${row[1]}`, "metric listed twice in metric-dictionary.md"));
    rows.set(row[1], { version: row[2] ? Number(row[2]) : 1, name: row[3], unit: row[4], status });
  }
  const declared = markdown.match(/^##\s*3\.[^\n]*?(\d+)\s*个/m);
  if (declared && Number(declared[1]) !== metrics.length) {
    issues.push(issue("MD_COUNT_MISMATCH", "md:\u00a73", `heading declares ${declared[1]} metrics, dictionary has ${metrics.length}`));
  }
  const ids = new Set(metrics.map((metric) => metric.id));
  for (const metric of metrics) {
    const row = rows.get(metric.id);
    const path = `md:${metric.id}`;
    if (!row) {
      issues.push(issue("MD_METRIC_MISSING", path, "metric is in the JSON dictionary but not in metric-dictionary.md \u00a73"));
      continue;
    }
    if (row.name !== metric.name) issues.push(issue("MD_NAME_MISMATCH", path, `md \`${row.name}\` != json \`${metric.name}\``));
    if (row.unit !== metric.unit) issues.push(issue("MD_UNIT_MISMATCH", path, `md ${row.unit} != json ${metric.unit}`));
    if (row.version !== metric.version) issues.push(issue("MD_VERSION_MISMATCH", path, `md v${row.version} != json v${metric.version}`));
    if (row.status !== metric.status) issues.push(issue("MD_STATUS_MISMATCH", path, `md ${row.status ?? "?"} != json ${metric.status}`));
  }
  for (const id of rows.keys()) {
    if (!ids.has(id)) issues.push(issue("MD_METRIC_UNKNOWN", `md:${id}`, "metric is in metric-dictionary.md but not in the JSON dictionary"));
  }
  return issues;
}

/** Reads of the encrypted contact_point.value column from measurement code. */
export function scanSensitiveColumn(files) {
  const issues = [];
  const keywords = new Set(["where", "on", "join", "left", "right", "inner", "outer", "cross", "full", "group", "order", "limit", "union", "using", "natural", "set", "and", "or", "as", "lateral", "for"]);
  for (const { path, text } of files) {
    const code = text
      .replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, " "))
      .replace(/(^|[^:\\])\/\/[^\n]*/g, (line, lead) => lead + " ".repeat(line.length - lead.length))
      .replace(/--[^\n]*/g, (line) => " ".repeat(line.length));
    const aliases = new Set();
    for (const match of code.matchAll(/\b(?:from|join)\s+(?:"?public"?\.)?"?contact_point"?\s+(?:as\s+)?([a-z_][a-z0-9_]*)/gi)) {
      if (!keywords.has(match[1].toLowerCase())) aliases.add(match[1]);
    }
    const patterns = [/(^|[^`\w])"?contact_point"?\s*\.\s*"?value"?\b/g];
    for (const alias of aliases) patterns.push(new RegExp(String.raw`(^|[^\w.])"?${alias}"?\s*\.\s*"?value"?\b`, "g"));
    for (const pattern of patterns) {
      for (const match of code.matchAll(pattern)) {
        const line = code.slice(0, match.index).split("\n").length;
        issues.push(issue("SENSITIVE_COLUMN_READ", `${path}:${line}`, "measurement code must not read the encrypted contact_point.value column"));
      }
    }
  }
  return issues;
}

/** Write statements inside scripts that are documented as read-only. */
export function scanReadOnlyScripts(files) {
  const issues = [];
  const forbidden = [
    /\$executeRaw(?:Unsafe)?\b/g,
    /\$queryRawUnsafe\b/g,
    /\.(?:create|createMany|update|updateMany|upsert|delete|deleteMany)\s*\(/g,
    /\b(?:insert\s+into|delete\s+from|truncate\s+table|alter\s+table|drop\s+table|update\s+"?[a-z_][a-z0-9_]*"?\s+set)\b/gi,
  ];
  for (const { path, text } of files) {
    for (const pattern of forbidden) {
      for (const match of text.matchAll(pattern)) {
        // Only the literal transaction safety statement is permitted. Interpolated SQL is not.
        if (match[0] === '$executeRaw' &&
            /^\$executeRaw`SET TRANSACTION READ ONLY`/.test(text.slice(match.index))) continue;
        const line = text.slice(0, match.index).split("\n").length;
        issues.push(issue("READONLY_SCRIPT_WRITE", `${path}:${line}`, `read-only script contains a write: ${match[0].trim()}`));
      }
    }
  }
  return issues;
}

function stableStringify(value) {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "undefined";
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(",")}]`;
  return `{${Object.keys(value)
    .sort()
    .map((key) => `${JSON.stringify(key)}:${stableStringify(value[key])}`)
    .join(",")}}`;
}

/** Diff gate: the head dictionary against a base revision of itself. */
export function lintAgainstBase(headMetrics, baseMetrics) {
  const issues = [];
  const head = new Map(headMetrics.map((metric) => [metric.id, metric]));
  for (const before of baseMetrics) {
    const where = `metric:${before.id}`;
    const after = head.get(before.id);
    if (!after) {
      issues.push(issue("METRIC_REMOVED", where, "metric rows are never deleted; set status RETIRED instead"));
      continue;
    }
    if (before.status === "RETIRED" && after.status !== "RETIRED") {
      issues.push(issue("METRIC_RETIRED_REVIVED", `${where}.status`, "a RETIRED id cannot be reused; register a new id"));
    }
    if (!(Number.isInteger(after.version) && after.version >= before.version)) {
      issues.push(issue("VERSION_DECREASED", `${where}.version`, `version went from ${before.version} to ${after.version}`));
    }
    const changed = CALIBER_FIELDS.filter((field) => stableStringify(before[field] ?? null) !== stableStringify(after[field] ?? null));
    if (changed.length > 0 && after.version === before.version) {
      issues.push(
        issue("CALIBER_CHANGED_WITHOUT_VERSION", `${where}.version`, `${changed.join(", ")} changed without bumping version (still v${before.version})`),
      );
    }
    const kept = Array.isArray(after.changelog) ? after.changelog : [];
    (Array.isArray(before.changelog) ? before.changelog : []).forEach((entry, index) => {
      if (stableStringify(entry) !== stableStringify(kept[index])) {
        issues.push(issue("CHANGELOG_REWRITTEN", `${where}.changelog[${index}]`, "published changelog entries are append-only"));
      }
    });
  }
  return issues;
}

/** Load dictionary metrics from a git revision (`git show <ref>:<path>`). */
export function loadBaseMetrics(root, ref, dictionaryPath = CONTRACT_PATHS.dictionary) {
  const git = (args) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const names = git(["ls-tree", "--name-only", `${ref}:${dictionaryPath}`])
    .split("\n")
    .filter((name) => name.endsWith(".json"));
  if (names.length === 0) throw new Error(`no dictionary files at ${ref}:${dictionaryPath}`);
  return names.flatMap((name) => JSON.parse(git(["show", `${ref}:${dictionaryPath}/${name}`])).metrics ?? []);
}

export function validateWaivers(document) {
  const issues = [];
  if (document?.schemaVersion !== "metrics-lint-waivers/v1") {
    issues.push(issue("WAIVER_INVALID", "waivers.schemaVersion", "must be metrics-lint-waivers/v1"));
  }
  const waivers = Array.isArray(document?.waivers) ? document.waivers : [];
  const seen = new Set();
  waivers.forEach((waiver, index) => {
    const path = `waivers[${index}]`;
    for (const field of Object.keys(waiver ?? {})) {
      if (!WAIVER_FIELDS.has(field)) issues.push(issue("WAIVER_INVALID", `${path}.${field}`, `unknown field "${field}"`));
    }
    for (const field of ["code", "path", "reason", "ref"]) {
      if (typeof waiver?.[field] !== "string" || waiver[field].trim() === "") {
        issues.push(issue("WAIVER_INVALID", `${path}.${field}`, `${field} must be a non-empty string`));
      }
    }
    if (!OWNERS.has(waiver?.decisionOwner)) {
      issues.push(issue("WAIVER_INVALID", `${path}.decisionOwner`, `unknown owner: ${waiver?.decisionOwner}`));
    }
    if (NON_WAIVABLE.has(waiver?.code)) {
      issues.push(issue("WAIVER_NOT_ALLOWED", `${path}.code`, `${waiver.code} cannot be waived`));
    }
    const key = `${waiver?.code}@${waiver?.path}`;
    if (seen.has(key)) issues.push(issue("WAIVER_INVALID", path, `duplicate waiver ${key}`));
    seen.add(key);
  });
  return { issues, waivers };
}

/** Split issues into failing and waived; unmatched waivers become WAIVER_STALE. */
export function applyWaivers(issues, waivers) {
  const usable = new Map();
  for (const waiver of waivers) {
    if (!NON_WAIVABLE.has(waiver?.code)) usable.set(`${waiver.code}@${waiver.path}`, waiver);
  }
  const used = new Set();
  const failing = [];
  const waived = [];
  for (const item of issues) {
    const key = `${item.code}@${item.path}`;
    if (usable.has(key)) {
      used.add(key);
      waived.push({ ...item, waiver: usable.get(key) });
    } else {
      failing.push(item);
    }
  }
  for (const [key, waiver] of usable) {
    if (!used.has(key)) {
      failing.push(issue("WAIVER_STALE", `waiver:${key}`, `no matching issue any more; remove the waiver (${waiver.ref})`));
    }
  }
  return { failing, waived };
}

function readMigrations(root) {
  const dir = join(root, CONTRACT_PATHS.migrations);
  return readdirSync(dir)
    .filter((name) => existsSync(join(dir, name, "migration.sql")))
    .sort()
    .map((name) => ({ name, sql: readFileSync(join(dir, name, "migration.sql"), "utf8") }));
}

function listFiles(root, relativeDir) {
  const out = [];
  const walk = (dir) => {
    if (!existsSync(dir)) return;
    for (const name of readdirSync(dir)) {
      const full = join(dir, name);
      if (statSync(full).isDirectory()) walk(full);
      else out.push(relative(root, full).split("\\").join("/"));
    }
  };
  walk(join(root, relativeDir));
  return out;
}

/** Run every contract check against a repository checkout. */
export function lintContracts(root, { metrics, sources, saasSchema = null }) {
  const issues = [];
  const read = (path) => readFileSync(join(root, path), "utf8");
  const guard = (label, fn) => {
    try {
      fn();
    } catch (error) {
      issues.push(issue("CONTRACT_UNREADABLE", label, error instanceof Error ? error.message : String(error)));
    }
  };
  let migrations = [];
  guard(CONTRACT_PATHS.migrations, () => {
    migrations = readMigrations(root);
    if (migrations.length === 0) throw new Error("no migrations found");
    const saasTables = saasSchema ? prismaModelTables(readFileSync(saasSchema, "utf8")) : null;
    issues.push(...lintSourceRegistry(sources, { liveTables: liveTablesFromMigrations(migrations), saasTables }));
  });
  guard(CONTRACT_PATHS.rejectReasons, () => {
    const unionCodes = parseDispositionUnion(read(CONTRACT_PATHS.dispositionTs));
    if (!unionCodes) throw new Error(`RawSourceDispositionCode not found in ${CONTRACT_PATHS.dispositionTs}`);
    const receipt = parseReceiptFunction(migrations);
    if (!receipt || Object.keys(receipt.byStatus).length === 0) throw new Error("raw_source_nonaccepted_receipt_valid_v2 not found in migrations");
    issues.push(...lintRejectReasons(JSON.parse(read(CONTRACT_PATHS.rejectReasons)), { unionCodes, receipt }));
  });
  guard(CONTRACT_PATHS.metricQueries, () => {
    const queries = parseMetricQueries(read(CONTRACT_PATHS.metricQueries));
    if (!queries || queries.length === 0) throw new Error("METRIC_QUERIES not found");
    const specs = parseSnapshotSpecs(read(CONTRACT_PATHS.metricSnapshot));
    if (!specs || specs.size === 0) throw new Error(`METRIC_SPECS not found in ${CONTRACT_PATHS.metricSnapshot}`);
    issues.push(...lintImplementation(metrics, { queries, specs }));
  });
  guard(CONTRACT_PATHS.markdown, () => {
    issues.push(...lintMarkdownDictionary(read(CONTRACT_PATHS.markdown), metrics));
  });
  guard("sensitive-scan", () => {
    const paths = [
      ...SENSITIVE_SCAN_ROOTS.flatMap((dir) => listFiles(root, dir)),
      ...listFiles(root, "apps/api/scripts").filter((path) => SENSITIVE_SCAN_FILES.test(path)),
    ].filter((path) => SENSITIVE_SCAN_EXT.test(path) && path !== SENSITIVE_SCAN_SELF);
    if (paths.length === 0) throw new Error("no measurement sources found to scan");
    issues.push(...scanSensitiveColumn(paths.map((path) => ({ path, text: read(path) }))));
  });
  guard("read-only-scripts", () => {
    issues.push(...scanReadOnlyScripts(READ_ONLY_SCRIPTS.map((path) => ({ path, text: read(path) }))));
  });
  return issues;
}

export function loadAlertRulesFile(path = DEFAULT_ALERTS) {
  return JSON.parse(readFileSync(path, "utf8"));
}

export function loadDictionaryDirectory(dir = DEFAULT_DIR, sourcesPath = DEFAULT_SOURCES) {
  const sources = JSON.parse(readFileSync(sourcesPath, "utf8"));
  const files = readdirSync(dir)
    .filter((name) => name.endsWith(".json"))
    .sort()
    .map((name) => ({ path: join(dir, name), document: JSON.parse(readFileSync(join(dir, name), "utf8")) }));
  return { sources, files };
}

function renderMarkdown({ issues, waived = [], summary }) {
  const out = [];
  out.push("# metrics:lint");
  out.push("");
  out.push("| 指标 | 值 |");
  out.push("| --- | --- |");
  out.push(`| 字典文件 | ${summary.files} |`);
  out.push(`| 指标总数 | ${summary.metrics} |`);
  out.push(
    `| 按 tier | ${Object.entries(summary.byTier)
      .map(([tier, count]) => `${tier} ${count}`)
      .join(" / ")} |`,
  );
  out.push(
    `| 按状态 | ${Object.entries(summary.byStatus)
      .map(([status, count]) => `${status} ${count}`)
      .join(" / ")} |`,
  );
  out.push(
    `| 分子来源级别 | existing ${summary.bySourceLevel.existing} / planned ${summary.bySourceLevel.planned} / saas ${summary.bySourceLevel.saas} / retired ${summary.bySourceLevel.retired} |`,
  );
  if (summary.alerts) {
    out.push(`| 告警规则 | ${summary.alerts.rules}（${Object.entries(summary.alerts.bySeverity ?? {}).map(([severity, count]) => `${severity} ${count}`).join(" / ") || "—"}） |`);
  }
  out.push(`| 契约校验 | ${summary.contracts ? "已执行" : "未执行（--no-contracts）"} |`);
  out.push(`| 基线比对 | ${summary.base ? `已执行（${summary.base}）` : "未执行（未传 --base）"} |`);
  out.push(`| 已登记豁免 | ${waived.length} |`);
  out.push("");
  if (issues.length === 0) {
    out.push("校验通过：0 个问题。");
  } else {
    out.push(`校验失败：${issues.length} 个问题`);
    out.push("");
    out.push("| 代码 | 路径 | 说明 |");
    out.push("| --- | --- | --- |");
    for (const item of issues) out.push(`| ${item.code} | ${item.path} | ${item.message} |`);
  }
  if (waived.length > 0) {
    out.push("");
    out.push("## 已登记豁免（待决策，不阻断；修复后须删除豁免）");
    out.push("");
    out.push("| 代码 | 路径 | 说明 | 决策方 |");
    out.push("| --- | --- | --- | --- |");
    for (const item of waived) out.push(`| ${item.code} | ${item.path} | ${item.message} | ${item.waiver.decisionOwner} |`);
  }
  return out.join("\n");
}

const USAGE = `usage: node scripts/metrics/metrics-lint.mjs [--json] [--root <repo>] [--dir <dictionary-dir>]
         [--sources <file>] [--alerts <rules-file>] [--waivers <file> | --no-waivers]
         [--base <git-ref>] [--saas-schema <gain-saas schema.prisma>] [--no-contracts]
exit 0 = no failing issue (waived drift is listed separately), 1 = issues, 2 = usage error`;

function main() {
  let flags;
  try {
    flags = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : error}\n${USAGE}`);
    process.exitCode = 2;
    return;
  }
  if (flags.help) {
    console.log(USAGE);
    return;
  }
  for (const name of ["root", "dir", "sources", "alerts", "waivers", "base", "saas-schema"]) {
    if (flags[name] === true) {
      console.error(`--${name} needs a value\n${USAGE}`);
      process.exitCode = 2;
      return;
    }
  }
  const root = flags.root ?? DEFAULT_ROOT;
  const { sources, files } = loadDictionaryDirectory(
    flags.dir ?? join(root, CONTRACT_PATHS.dictionary),
    flags.sources ?? join(root, CONTRACT_PATHS.sources),
  );
  const result = lintDictionary(files, { sources });
  const metrics = files.flatMap((file) => file.document.metrics ?? []);
  const metricIds = new Set(metrics.map((metric) => metric.id));
  try {
    const alertResult = lintAlerts(loadAlertRulesFile(flags.alerts ?? join(root, CONTRACT_PATHS.alerts)), { metricIds });
    result.issues.push(...alertResult.issues);
    result.summary.alerts = alertResult.summary;
  } catch (error) {
    result.issues.push(
      issue("ALERTS_UNREADABLE", "alerts", `cannot load rules file: ${error instanceof Error ? error.message : error}`),
    );
    result.summary.alerts = { rules: 0, byKind: {}, bySeverity: {} };
  }
  result.summary.contracts = !flags["no-contracts"];
  if (result.summary.contracts) {
    result.issues.push(...lintContracts(root, { metrics, sources, saasSchema: flags["saas-schema"] ?? null }));
  }
  if (flags.base) {
    result.summary.base = flags.base;
    try {
      result.issues.push(...lintAgainstBase(metrics, loadBaseMetrics(root, flags.base)));
    } catch (error) {
      const detail = error?.stderr ? String(error.stderr).trim() : error instanceof Error ? error.message : String(error);
      result.issues.push(issue("BASE_UNREADABLE", `base:${flags.base}`, `cannot read the dictionary at ${flags.base}: ${detail}`));
    }
  }
  let waivers = [];
  if (!flags["no-waivers"]) {
    const waiverPath = flags.waivers ?? join(root, CONTRACT_PATHS.waivers);
    try {
      const checked = validateWaivers(JSON.parse(readFileSync(waiverPath, "utf8")));
      result.issues.push(...checked.issues);
      waivers = checked.waivers;
    } catch (error) {
      result.issues.push(issue("WAIVER_INVALID", "waivers", `cannot load ${waiverPath}: ${error instanceof Error ? error.message : error}`));
    }
  }
  const { failing, waived } = applyWaivers(result.issues, waivers);
  result.issues = failing;
  result.waived = waived;
  result.summary.waived = waived.length;
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(renderMarkdown(result));
  }
  if (result.issues.length > 0) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
