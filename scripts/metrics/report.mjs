#!/usr/bin/env node
// report — render the mandated weekly/monthly GainOS report from metric
// observations (ch01 §3.6.7 / PR-15, template side).
//
//   node scripts/metrics/metrics-snapshot.mjs --out snapshot.json
//   node scripts/metrics/report.mjs --kind weekly --snapshot snapshot.json [--period 2026-W45]
//   node scripts/metrics/report.mjs --kind monthly --snapshot a.json --snapshot b.json --out report.md --out-json report.json
//
// Reads metric-observation/v1 rows (the snapshot runner's output) and renders
// the fixed report template: north star → coverage → reachability → quality
// gates → sources → risks. Metrics that are not wired yet (recall, golden
// precision, PSI, cost) are rendered as explicit "未接线" placeholders with
// the planned data source — never as fake numbers. Sections beyond the
// snapshot data (risks, next actions) stay as "（人工填写）".
//
// Wiring the engine's weekly-report service to these metric implementations
// still depends on the measurement API (ch01 PR-03/04) and stays out of this
// script on purpose.
import { utcDate } from "./lib/utc-date.mjs";
import { HIDDEN_SAMPLE, hideSample, sampleNote } from "./lib/sample-display.mjs";
import { readFileSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { formatReplyStatement, summarizeReplyCounts, validateReplyStatement } from "./reply-rate.mjs";
import { parseArgs, utcStamp } from "./lib/psql.mjs";

const REPORT_VERSION = "report-template/v1";

function percent(value, digits = 1) {
  return value === null || value === undefined ? "—" : `${(value * 100).toFixed(digits)}%`;
}

function interval(row, formatter = percent) {
  if (sampleNote(row)) return "";
  const ci = row.ci;
  if (!ci || ci.low === undefined) return "95% CI —；";
  return `95% CI [${formatter(ci.low)}, ${formatter(ci.high)}]；`;
}

function formatDate(date, timeZone) {
  // Use the local civil date, including Berlin's daylight-saving transitions.
  const parts = new Intl.DateTimeFormat("en", {
    timeZone, year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date);
  const fields = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
  return `${fields.year}-${fields.month}-${fields.day}`;
}

export function isoWeekLabel(date = new Date()) {
  const target = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
  const day = target.getUTCDay() || 7;
  target.setUTCDate(target.getUTCDate() + 4 - day);
  const yearStart = new Date(Date.UTC(target.getUTCFullYear(), 0, 1));
  const week = Math.ceil(((target - yearStart) / 86400000 + 1) / 7);
  return `${target.getUTCFullYear()}-W${String(week).padStart(2, "0")}`;
}

// Separate inputs can both use the ALL label at the same instant. Preserve
// the original groups without modifying observations or adding metric keys.
const groupsByIndex = new WeakMap();

/** Load snapshot documents and index observations by metric id. */
export function indexObservations(snapshots) {
  const byMetric = new Map();
  const groups = [];
  for (const snapshot of snapshots) {
    // Older snapshots may contain both failed and successful rows for one metric.
    const failed = new Set((snapshot.failed ?? []).map((row) => row.metricId));
    const rows = (snapshot.observations ?? []).filter((row) => !failed.has(row.metricId));
    groups.push({
      ...snapshot,
      observations: rows,
      skipped: (snapshot.skipped ?? []).filter((row) => !failed.has(row.metricId)),
      emailDiagnostics: failed.has("T2-002") ? [] : snapshot.emailDiagnostics,
    });
    for (const row of rows) {
      const list = byMetric.get(row.metricId) ?? [];
      list.push(row);
      byMetric.set(row.metricId, list);
    }
  }
  groupsByIndex.set(byMetric, groups);
  return byMetric;
}

function stratumValue(row) {
  return Object.values(row.stratum ?? {})[0];
}

/** The ALL/aggregate row of a metric (dimension value "ALL", without channel split), else first row. */
export function aggregateRow(rows) {
  if (!rows || rows.length === 0) return null;
  return (
    rows.find(
      (row) => stratumValue(row) === "ALL" && !("channel" in (row.stratum ?? {})),
    ) ??
    rows.find((row) => stratumValue(row) === "ALL") ??
    rows[0]
  );
}

const PLUS_CHANNELS = ["email_only", "phone_only", "both"];

// Compare the snapshot window and all non-channel dimensions. Different
// versions and strata must never supply missing components of the total.
function plusBreakdown(rows, total) {
  const dimensions = (row) => Object.keys(row.stratum ?? {}).filter((key) => key !== "channel");
  const keys = dimensions(total);
  const group = rows.filter((row) =>
    row.metricId === total.metricId &&
    row.metricVersion === total.metricVersion &&
    ["type", "cadence", "asOf", "start", "end"].every((key) => row.window?.[key] === total.window?.[key]) &&
    dimensions(row).length === keys.length &&
    keys.every((key) => row.stratum[key] === total.stratum[key]),
  );
  const incomplete = "PLUS 口径不全，通道拆分缺失或不一致，待核。";
  if (group.length !== PLUS_CHANNELS.length + 1) return incomplete;
  const counts = [];
  for (const channel of PLUS_CHANNELS) {
    const part = group.find((row) => row.stratum?.channel === channel);
    if (!part || part.denominator !== total.denominator || !Number.isFinite(part.value) ||
        (part.status && !["OK", "MEASURED"].includes(part.status)) ||
        !Number.isSafeInteger(part.numerator) || part.numerator < 0) return incomplete;
    counts.push(part.numerator);
  }
  if (counts.reduce((sum, n) => sum + n, 0) !== total.numerator) return incomplete;
  return `PLUS 通道拆分（人数）为 ${PLUS_CHANNELS.map((key, i) => `${key} ${counts[i]}`).join(" / ")}。`;
}

// UTC data windows and the local publication date are separate. Missing or
// conflicting observation dates cannot be replaced with the rendering time.
function observationDate(row) {
  return utcDate(row.window?.asOf ?? row.window?.end)?.toISOString().slice(0, 10) ?? null;
}

function strictDisclosure(row, validInterval) {
  const version = typeof row.verifierVersion === "string" && /^[\w.+:/-]+$/.test(row.verifierVersion)
    ? row.verifierVersion : null;
  const precision = row.email_valid_precision;
  const validPrecision = Number.isFinite(precision) && precision >= 0 && precision <= 1;
  const date = observationDate(row);
  const fields = [
    date ? `数据日期 ${date}（UTC）` : "数据日期缺失",
    version ? `验证器版本 ${version}` : "验证器版本缺失",
    validPrecision ? `金标 email_valid_precision ${precision}` : "金标精度缺失或无效",
  ];
  const scale = row.metricVersion >= 2 ? 1000 : 1;
  const countsAgree = Number.isSafeInteger(row.numerator) && row.numerator >= 0 &&
    Number.isSafeInteger(row.denominator) && row.denominator > 0 &&
    row.value === (row.numerator / row.denominator) * scale;
  const complete = date && version && validPrecision && validInterval && countsAgree &&
    [1, 2, 3].includes(row.metricVersion) && (!row.status || ["OK", "MEASURED"].includes(row.status));
  const estimate = validPrecision && precision < 0.95;
  if (!complete) fields.push("披露不全或数值不符，不可对外引用");
  if (estimate) fields.push("估计值，不得用于合同或 SLA");
  return {
    status: !complete ? "INCOMPLETE" : estimate ? "ESTIMATE" : "DISCLOSED",
    text: fields.join("，"),
  };
}

function replyRateLine(index) {
  const rr1 = index.get("T3-002") ?? [];
  const rr3 = index.get("T3-003") ?? [];
  const unknown = "- 回复率 RR1 与 RR3 不可测，缺少可核对的同窗口计数或投递明细。";
  if (rr1.length !== 1 || rr3.length !== 1) return unknown;
  const a = rr1[0], b = rr3[0];
  const snapshot = groupsByIndex.get(index)?.find((item) => item.observations?.includes(a));
  if (!snapshot?.observations.includes(b) || !snapshot.replyRates) return unknown;
  const details = snapshot.replyRates;
  if (details.workspaceId !== undefined && details.workspaceId !== a.stratum?.workspace_id) return unknown;
  const keys = Object.keys(a.stratum ?? {});
  if (!keys.length || keys.length !== Object.keys(b.stratum ?? {}).length ||
      !keys.every((key) => a.stratum[key] === b.stratum[key]) ||
      ![a, b].every((row) => row.metricVersion === 1 && (!row.status || ["OK", "MEASURED"].includes(row.status)))) return unknown;
  const windows = [a.window, b.window, details.window];
  const hasWindow = windows.some(Boolean);
  if (hasWindow) {
    if (!windows.every((w) => w && w.start === a.window?.start && w.end === a.window?.end &&
        (w.type === undefined || w.type === "rolling") && (w.days === undefined || w.days === 30))) return unknown;
    const start = utcDate(a.window.start);
    const end = utcDate(a.window.end);
    if (!start || !end) return unknown;
    const duration = end.getTime() - start.getTime();
    // Accept a half-open interval or the engine's inclusive day-end timestamp.
    const thirtyDays = 30 * 86_400_000;
    if (duration !== thirtyDays && duration !== thirtyDays - 1) return unknown;
  }

  let pair;
  try {
    pair = summarizeReplyCounts(details);
  } catch {
    return unknown;
  }
  if (a.numerator !== pair.uniqueHumanReplies || b.numerator !== pair.uniqueHumanReplies ||
      a.denominator !== pair.eligibleSends || b.denominator !== pair.delivered + pair.adjustedUnknown ||
      a.value !== pair.rr1 || b.value !== pair.rr3 || details.rr1 !== pair.rr1 || details.rr3 !== pair.rr3) return unknown;
  if (hideSample(a) || hideSample(b)) return `- 回复率 RR1 与 RR3：${HIDDEN_SAMPLE}`;
  // Never echo a supplied statement or intervals. Render from checked counts.
  const statement = formatReplyStatement(pair);
  if (!validateReplyStatement(statement).ok) return unknown;
  const note = hasWindow ? "" : "（未提供归因窗口，仅供内部核对）";
  return `- ${statement}${note}`;
}

function actionReviewLine(index, plus) {
  const pending = "- 本次可触达人数待核，缺少绑定具体动作的完整核验回执。";
  if (plus?.metricVersion !== 3 || !Number.isFinite(plus.value) ||
      !Number.isSafeInteger(plus.denominator) || plus.denominator < 10 ||
      !plus.stratum?.workspace_id || Object.keys(plus.stratum).length !== 1 ||
      !plus.window?.asOf || plus.window.type !== "snapshot" || !observationDate(plus) ||
      (plus.status && !["OK", "MEASURED"].includes(plus.status))) return pending;
  const group = groupsByIndex.get(index)?.find((s) => s.observations?.includes(plus))?.observations ?? [];
  const rows = group.filter((r) => r.metricId === "T0-005" && r.metricVersion === 1 &&
    r.stratum?.workspace_id === plus.stratum.workspace_id && Object.keys(r.stratum).length === 2 &&
    r.value === r.numerator && r.denominator === null &&
    (!r.status || ["OK", "MEASURED"].includes(r.status)) &&
    ["type", "cadence", "asOf", "start", "end"].every((key) => r.window?.[key] === plus.window[key]));
  const states = ["held", "missing_role", "missing_basis", "pending_checks"];
  const counts = states.map((key) => rows.find((r) => r.stratum.review_state === key)?.numerator);
  if (rows.length !== states.length || counts.some((n) => !Number.isSafeInteger(n) || n < 0) ||
      counts.reduce((sum, n) => sum + n, 0) !== plus.numerator) return pending;
  return `${pending} 暂停信号 ${counts[0]} 人，角色待核 ${counts[1]} 人，依据待核 ${counts[2]} 人，其余待核 ${counts[3]} 人。`;
}

function topBy(rows, pick, direction = "desc", count = 3) {
  return rows
    .filter((row) => stratumValue(row) !== "ALL" && row.value !== null && !hideSample(row))
    .sort((left, right) => (direction === "desc" ? pick(right) - pick(left) : pick(left) - pick(right)))
    .slice(0, count);
}

/**
 * Build the structured report (sections of lines). Pure function of the
 * inputs; the cron wrapper only adds timestamps.
 */
export function buildReport({ observations, skipped = [], kind = "weekly", period, generatedAt = null }) {
  const timestamp = generatedAt ?? utcStamp();
  const displayTimeZone = kind === "weekly" ? "Europe/Berlin" : "UTC";
  const instant = utcDate(timestamp);
  if (!instant) throw new Error("Invalid report timestamp or missing timezone");
  const reportDate = formatDate(instant, displayTimeZone);
  const index = observations instanceof Map ? observations : indexObservations(observations);
  const dates = new Set([...index.values()].flatMap((rows) => rows.map(observationDate)));
  const dataDate = dates.size === 1 ? [...dates][0] : null;
  const periodDate = dataDate ?? reportDate;
  const linesFor = (metricId) => index.get(metricId) ?? [];
  const sections = [];
  const missing = [];

  // 1. North star (density count_per_1000 vs company coverage ratio vs valid personal points)
  const allDensities = [...linesFor("T0-001"), ...linesFor("T0-002")];
  const versions = [...new Set(allDensities.map((row) => row.metricVersion))].sort((a, b) => b - a);
  const version = versions[0];
  const strict = aggregateRow(linesFor("T0-001").filter((row) => row.metricVersion === version));
  const plusRows = linesFor("T0-002").filter((row) => row.metricVersion === version);
  const plus = aggregateRow(plusRows.filter((row) => !("channel" in (row.stratum ?? {}))));
  const coverageFor = (id) => aggregateRow(linesFor(id).filter((row) =>
    version === undefined || (version >= 2 && row.metricVersion === version - 1)));
  const strictCov = coverageFor("T0-003");
  const plusCov = coverageFor("T0-004");
  const validPoints = aggregateRow(linesFor("T2-011"));
  const vricScale = (row) => (row.metricVersion >= 2 ? 1 : 1000);
  const northStar = [];
  if (version !== undefined) {
    northStar.push(`- ${version === 3 ? "技术可达" : "历史口径"} v${version}。渠道验证不能代替决策角色和本次用途核验。`);
    if (versions.length > 1) northStar.push("- 输入含不同版本，本节仅展示最新口径，未与历史数据合并。");
  }
  let vricDisclosureStatus = "INCOMPLETE";
  if (strict) {
    if (strict.value === null) {
      northStar.push(
        `- VRIC_1000_STRICT：${strict.status === "NO_DENOMINATOR" ? "无分母（不记为 0）" : "未接线"}（metric v${strict.metricVersion}）`,
      );
    } else if (hideSample(strict)) {
      vricDisclosureStatus = "HIDDEN";
      northStar.push(`- VRIC_1000_STRICT：${HIDDEN_SAMPLE}`);
    } else {
      const k = vricScale(strict);
      const validInterval = Number.isFinite(strict.ci?.low) && Number.isFinite(strict.ci?.high) &&
        strict.ci.low >= 0 && strict.ci.high >= strict.ci.low;
      const ciText = validInterval
        ? `[${(strict.ci.low * k).toFixed(1)}, ${(strict.ci.high * k).toFixed(1)}]`
        : "—";
      const disclosure = strictDisclosure(strict, validInterval && !sampleNote(strict));
      vricDisclosureStatus = disclosure.status;
      northStar.push(
        `- VRIC_1000_STRICT（每千家公司人数密度）= ${(strict.value * k).toFixed(1)}（${sampleNote(strict) ? "" : `95% CI ${ciText}；`}分子 ${strict.numerator} 人 / 账户 ${strict.denominator} 家；metric v${strict.metricVersion}）${sampleNote(strict)}。${disclosure.text}。`,
      );
    }
  } else {
    missing.push("T0-001");
    northStar.push("- VRIC_1000_STRICT：未接线（缺少 T0-001 观测）");
  }
  if (plus) {
    if (plus.value === null) {
      northStar.push(
        `- VRIC_1000_PLUS：${plus.status === "NO_DENOMINATOR" ? "无分母（不记为 0）" : "未接线"}（metric v${plus.metricVersion}）`,
      );
    } else if (hideSample(plus)) {
      northStar.push(`- VRIC_1000_PLUS：${HIDDEN_SAMPLE}`);
    } else {
      const k = vricScale(plus);
      northStar.push(
        `- VRIC_1000_PLUS（每千家公司人数密度）= ${(plus.value * k).toFixed(1)}（分子 ${plus.numerator} 人 / 账户 ${plus.denominator} 家；PLUS 为引擎侧上界，仅供内部核对，尚未接入季度抽呼校准；metric v${plus.metricVersion}）${sampleNote(plus)}`,
      );
      const source = groupsByIndex.get(index)?.find((item) => item.observations?.includes(plus))?.observations ?? plusRows;
      northStar.push(`  - ${plusBreakdown(source, plus)}`);
    }
  } else if (plusRows.length > 0) {
    northStar.push("- VRIC_1000_PLUS 口径不全，缺少汇总行，待核。");
  } else {
    missing.push("T0-002");
    northStar.push("- VRIC_1000_PLUS：未接线（缺少 T0-002 观测）");
  }
  if (strictCov) {
    northStar.push(
      strictCov.value === null
        ? "- 覆盖公司比例 STRICT（T0-003）：无分母"
        : hideSample(strictCov)
          ? `- 覆盖公司比例 STRICT（T0-003）：${HIDDEN_SAMPLE}`
          : `- 覆盖公司比例 STRICT（T0-003）= ${percent(strictCov.value)}（${interval(strictCov)}覆盖 ${strictCov.numerator} 家 / 匹配 ${strictCov.denominator} 家；metric v${strictCov.metricVersion}）${sampleNote(strictCov)}`,
    );
  }
  if (plusCov) {
    northStar.push(
      plusCov.value === null
        ? "- 覆盖公司比例 PLUS（T0-004）：无分母"
        : hideSample(plusCov)
          ? `- 覆盖公司比例 PLUS（T0-004）：${HIDDEN_SAMPLE}`
          : `- 覆盖公司比例 PLUS（T0-004）= ${percent(plusCov.value)}（${interval(plusCov)}覆盖 ${plusCov.numerator} 家 / 匹配 ${plusCov.denominator} 家；metric v${plusCov.metricVersion}）${sampleNote(plusCov)}`,
    );
  }
  if (validPoints) {
    northStar.push(
      `- 有效个人点数（T2-011）= ${validPoints.value ?? "—"}（点级去重计数；metric v${validPoints.metricVersion}）`,
    );
  }
  northStar.push(actionReviewLine(index, plus));
  sections.push({ title: "1. 北极星", lines: northStar });

  // 2. Coverage
  const coverage = [
    "- 召回率 company_recall_vs_frame：未测（frame 抽样依赖 PR-11/12 帧接入）",
    "- fit precision/recall（金标口径）：未接线",
  ];
  sections.push({ title: "2. 覆盖", lines: coverage });

  // 3. Reachability
  const reachability = [];
  const inputs = groupsByIndex.get(index) ?? [];
  const failedMetricIds = new Set(
    inputs.flatMap((input) => (input.failed ?? []).map((row) => row.metricId)),
  );
  const effectiveSkipped = skipped.filter(
    (row) => !failedMetricIds.has(row.metricId) || linesFor(row.metricId).length > 0,
  );
  const skippedById = new Map(effectiveSkipped.map((row) => [row.metricId, row]));
  const mixedScopes = new Set(inputs.filter((input) =>
    input.observations?.some((row) => row.metricVersion === 2 && /^T2-00[1234578]$/.test(row.metricId)) ||
    input.emailDiagnostics?.length).map((input) => input.workspace ?? "ALL")).size > 1;
  if (mixedScopes) reachability.push("- 快照的工作空间范围不一致，不能展示同一条趋势。");
  // One UTC close per day. Never substitute a country or workspace for the total.
  const dailyRows = (metricId) => {
    if (mixedScopes) return [];
    const days = new Map();
    for (const row of linesFor(metricId)) {
      const day = observationDate(row);
      if (row.metricVersion !== 2 || !day || stratumValue(row) !== "ALL") continue;
      const time = Date.parse(row.window.asOf ?? row.window.end);
      const prior = days.get(day);
      if (!prior || time > prior.time) days.set(day, { time, row });
      else if (time === prior.time && (prior.row.numerator !== row.numerator ||
        prior.row.denominator !== row.denominator || prior.row.value !== row.value)) prior.conflict = true;
    }
    return [...days].sort(([left], [right]) => left.localeCompare(right));
  };
  const reach = (metricId, label, scale = percent) => {
    const days = dailyRows(metricId);
    if (!days.length) {
      const skip = skippedById.get(metricId);
      if (!skip) missing.push(metricId);
      reachability.push(`- ${label} v2：不可测（${skip?.reason ?? "缺少同版本总体观测"}）`);
    }
    for (const [day, { row, conflict }] of days) {
      const prefix = `- ${day} ${label} v2`;
      if (conflict || row.status === "SKIPPED" || row.value == null) {
        reachability.push(`${prefix}：不可测（${conflict ? "同一时点观测冲突" : row.reason ?? "分母为空"}）`);
      } else if (hideSample(row)) {
        reachability.push(`${prefix}：${HIDDEN_SAMPLE}`);
      } else {
        reachability.push(`${prefix} = ${scale(row.value)}（${interval(row, scale)}${row.numerator}/${row.denominator}${sampleNote(row)}）`);
      }
    }
  };
  reach("T2-001", "email 覆盖率（match 账户，任意状态）");
  reach("T2-002", "email VALID 率（已尝试验证）");
  reach("T2-003", "catch-all 率");
  reach("T2-004", "UNKNOWN 率");
  reach("T2-005", "phone 覆盖率");
  reach("T2-007", "决策角色证据覆盖率");
  reach("T2-008", "contacts / match 账户", (value) => value.toFixed(2));
  if (!mixedScopes) {
    const diagnostics = new Set();
    for (const input of inputs) {
      const total = input.emailDiagnostics?.find((row) => row.workspace === "ALL");
      const day = observationDate({ window: { asOf: input.asOf } });
      if (!day || !total) continue;
      const count = Number.isSafeInteger(total.unverified) && total.unverified >= 0 ? total.unverified : "不可测";
      diagnostics.add(`- ${day} 近 30 日未尝试验证的邮箱数（不计 UNKNOWN）：${count}${total.reason ? `，总体不可测（${total.reason}）` : ""}`);
    }
    reachability.push(...diagnostics);
  }
  const reachedIds = new Set(["T2-001", "T2-002", "T2-003", "T2-004", "T2-005", "T2-007", "T2-008"]);
  for (const row of effectiveSkipped) {
    if (!reachedIds.has(row.metricId)) {
      reachability.push(`- ${row.metricId}：不可测（${row.reason}：${row.detail}）`);
    }
  }
  const latestEmail = dailyRows("T2-001").at(-1)?.[1];
  const countries = linesFor("T2-001").filter((row) => row.metricVersion === 2 && latestEmail &&
    !latestEmail.conflict && row.window?.asOf === latestEmail.row.window.asOf);
  const emailByCountry = topBy([...new Map(countries.map((row) => [stratumValue(row), row])).values()], (row) => row.denominator, "desc", 4);
  if (emailByCountry.length > 0) {
    reachability.push(
      `- email 覆盖率按国家（Top ${emailByCountry.length}，按账户数）：${emailByCountry
        .map((row) => `${stratumValue(row)} ${percent(row.value)}（${row.denominator}）${sampleNote(row)}`)
        .join(" / ")}`,
    );
  }
  for (const metricId of ["T3-002", "T3-003"]) {
    if (!linesFor(metricId).length) missing.push(metricId);
  }
  reachability.push(replyRateLine(index));
  sections.push({ title: "3. 可触达", lines: reachability });

  // 4. Quality gates
  const gates = [
    "- 金标 gates（G1–G6）：未接线（golden_eval_run 待 PR-07/08）",
    "- PSI 漂移：未接线（PR-09）",
    "- 失败分类 Top5：未接线（P3 失败分类学）",
    "- event backlog / metric freshness：未接线（measurement API，PR-03/04）",
  ];
  sections.push({ title: "4. 质量门", lines: gates });

  // 5. Sources (T1-008 rolling 7d separated from T1-011 cumulative)
  const sourceLines = [];
  const acceptRows = linesFor("T1-008").filter((row) => stratumValue(row) !== "ALL" && row.value !== null);
  if (acceptRows.length > 0 && acceptRows.every(hideSample)) {
    sourceLines.push(`- 7 日滚动源接受率（T1-008）：${HIDDEN_SAMPLE}`);
  } else if (acceptRows.length > 0) {
    const worst = topBy(acceptRows, (row) => row.value, "asc", 3);
    const best = topBy(acceptRows, (row) => row.value, "desc", 3);
    sourceLines.push(
      `- 7 日滚动源接受率最好（T1-008）：${best.map((row) => `${stratumValue(row)} ${percent(row.value)}（${row.numerator}/${row.denominator}）${sampleNote(row)}`).join(" / ")}`,
    );
    sourceLines.push(
      `- 7 日滚动源接受率最差（T1-008）：${worst.map((row) => `${stratumValue(row)} ${percent(row.value)}（${row.numerator}/${row.denominator}）${sampleNote(row)}`).join(" / ")}`,
    );
  } else {
    missing.push("T1-008");
    sourceLines.push("- 7 日滚动源接受率（T1-008）：未接线或窗口内无分母");
  }
  const cumAll = aggregateRow(linesFor("T1-011"));
  if (cumAll && hideSample(cumAll)) {
    sourceLines.push(`- 全历史累计源接受率（T1-011）：${HIDDEN_SAMPLE}`);
  } else if (cumAll && cumAll.value !== null) {
    sourceLines.push(
      `- 全历史累计源接受率（T1-011）：${percent(cumAll.value)}（${cumAll.numerator}/${cumAll.denominator}；独立累计口径，不与 T1-008 混用）${sampleNote(cumAll)}`,
    );
  }
  // Provider-specific distributions have their own denominator. Rank only totals.
  const reasonRows = linesFor("T1-009").filter((row) => !("provider_key" in (row.stratum ?? {})));
  const reasonVersion = Math.max(...reasonRows.map((row) => row.metricVersion));
  const rejection = reasonRows.filter(
    (row) => row.metricVersion === reasonVersion && stratumValue(row) !== "ALL" && row.value !== null,
  );
  if (rejection.length > 0 && rejection.every(hideSample)) {
    sourceLines.push(`- 拒收原因（T1-009）：${HIDDEN_SAMPLE}`);
  } else if (rejection.length > 0) {
    const top = topBy(rejection, (row) => row.value, "desc", 3);
    sourceLines.push(
      `- 拒收原因 Top3：${top.map((row) => `${stratumValue(row)} ${percent(row.value)}（${row.numerator}）${sampleNote(row)}`).join(" / ")}`,
    );
  } else {
    missing.push("T1-009");
    sourceLines.push("- 拒收原因：未接线（缺少 T1-009 观测）");
  }
  sections.push({ title: "5. 源", lines: sourceLines });

  // 6. Monthly-only sections
  if (kind === "monthly") {
    sections.push({
      title: "6. 召回与金标（月度）",
      lines: [
        "- 召回报告（frame 抽样 / CR）：未测（PR-11/12/13 试点）",
        "- 金标重标 30–50 条与 κ：未执行（PR-08）",
        "- 竞品对照复测：未执行（PR-14，需采购授权）",
      ],
    });
    sections.push({
      title: "7. 成本对账（月度）",
      lines: [
        "- 供应商账单 vs UsageLedger/CostLedger：未接线（差异 >5% 必须解释）",
        "- cost_per_valid_contact 尚未核对同窗口成本与有效点数",
      ],
    });
  }

  // Risks
  sections.push({
    title: `${kind === "monthly" ? "8" : "6"}. 风险与下期动作`,
    lines: ["- （人工填写：本周阻塞、下期动作、需要产品负责人决策的事项）"],
  });

  const failures = inputs.flatMap((input) => input.failed ?? []);
  if (failures.length) {
    sections.push({
      title: "单项计算失败",
      lines: failures.map((row) =>
        `- 计算失败：${row.metricId} v${row.metricVersion}（${row.failedAt ?? "时间未知"}），已排除该快照中此指标的观测。`),
    });
  }

  return {
    schemaVersion: REPORT_VERSION,
    kind,
    period: period ?? (kind === "monthly" ? periodDate.slice(0, 7) : isoWeekLabel(new Date(`${periodDate}T00:00:00Z`))),
    generatedAt: timestamp,
    displayTimeZone,
    dataDate,
    reportDate,
    dictionaryVersion: "v1.4",
    vricDisclosureStatus,
    sections,
    missingMetrics: [...new Set(missing)],
  };
}

/** Render the structured report as the fixed markdown template. */
export function renderMarkdown(report) {
  const out = [];
  out.push(`# GainOS ${report.kind === "monthly" ? "月报" : "周报"} ${report.period}`);
  out.push("");
  out.push(
    `> 模板：\`${report.schemaVersion}\`；数据日期（UTC）${report.dataDate ?? "缺失或跨日期"}；报告日期 ${report.reportDate ?? "—"}；口径：指标字典 ${report.dictionaryVersion}（docs/metrics/metric-dictionary.md）；生成：\`scripts/metrics/report.mjs\``,
  );
  out.push("> 纪律：所有数字由 metric-observation 快照生成，禁止手写；未接线指标显示为「未接线/不可测」，不得用 0 或估计值冒充。");
  out.push("");
  for (const section of report.sections) {
    out.push(`## ${section.title}`);
    out.push("");
    for (const line of section.lines) out.push(line);
    out.push("");
  }
  if (report.missingMetrics.length > 0) {
    out.push("## 附：缺失观测");
    out.push("");
    const isReplyMetric = (id) => id === "T3-002" || id === "T3-003";
    const missingReplies = report.missingMetrics.filter(isReplyMetric);
    const otherMissing = report.missingMetrics.filter((id) => !isReplyMetric(id));
    if (missingReplies.length) {
      out.push(`回复率缺少观测（${missingReplies.join("、")}），需补齐同窗口回复归因和投递明细。`);
    }
    if (otherMissing.length) {
      out.push(`本报告缺少以下指标的观测（运行 \`scripts/metrics/metrics-snapshot.mjs\` 补齐）：${otherMissing.join("、")}。`);
    }
    out.push("");
  }
  out.push("---");
  out.push("");
  out.push(`计算时区 UTC，展示时区 ${report.displayTimeZone ?? "UTC"}。`);
  out.push("");
  out.push("口径与变更流程见 `docs/metrics/metric-dictionary.md`；报告节奏见 `docs/metrics/reporting.md`。");
  return out.join("\n");
}

/** Extract repeated --snapshot flags; parseArgs keeps only the last one. */
function extractSnapshots(argv) {
  const snapshots = [];
  const rest = [];
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === "--snapshot") {
      if (argv[index + 1] === undefined) throw new Error("--snapshot requires a path");
      snapshots.push(argv[index + 1]);
      index += 1;
    } else if (token.startsWith("--snapshot=")) {
      snapshots.push(token.slice("--snapshot=".length));
    } else {
      rest.push(token);
    }
  }
  return { snapshots, rest };
}

function main() {
  const { snapshots: snapshotPaths, rest } = extractSnapshots(process.argv.slice(2));
  const flags = parseArgs(rest);
  if (flags.help || snapshotPaths.length === 0) {
    console.error(
      "usage: node scripts/metrics/report.mjs --kind weekly|monthly --snapshot <file> [--snapshot <file2>] [--period <label>] [--out <md>] [--out-json <json>] [--json] [--check-vric]",
    );
    process.exit(flags.help ? 0 : 2);
  }
  const snapshots = snapshotPaths.map((path) => JSON.parse(readFileSync(path, "utf8")));
  const observations = indexObservations(snapshots);
  const skipped = snapshots.flatMap((snapshot) => {
    const failed = new Set((snapshot.failed ?? []).map((row) => row.metricId));
    return (snapshot.skipped ?? []).filter((row) => !failed.has(row.metricId));
  });
  const report = buildReport({
    observations,
    skipped,
    kind: flags.kind === "monthly" ? "monthly" : "weekly",
    period: flags.period,
  });
  const markdown = renderMarkdown(report);
  if (flags.out) writeFileSync(flags.out, `${markdown}\n`);
  if (flags["out-json"]) writeFileSync(flags["out-json"], `${JSON.stringify(report, null, 2)}\n`);
  console.log(flags.json ? JSON.stringify(report, null, 2) : markdown);
  if (flags["check-vric"] && report.vricDisclosureStatus !== "DISCLOSED") {
    console.error(`VRIC_1000_STRICT disclosure: ${report.vricDisclosureStatus}`);
    process.exitCode = 1;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
