#!/usr/bin/env node
// reply-rate — compute the mandated paired RR1 + RR3 statement (ch01 §1.4).
//
//   node scripts/metrics/reply-rate.mjs --input counts.json [--json]
//   node scripts/metrics/reply-rate.mjs --check statement.txt
//
// counts.json:
// {
//   "window": {"start": "2026-10-09", "end": "2026-11-08"},
//   "strata": [
//     {"key": "DE|zerobounce|google", "sent": 1000, "skipped": 10, "internal": 5,
//      "duplicateRetries": 3, "delivered": 950, "unknown": 20, "replies": 5, "eHat": 0.98}
//   ]
// }
//
// RR1 = unique_human_replies / eligible_send_attempts
//   eligible = sent − skipped − internal − duplicate retries (ch01 §1.4)
// RR3 = unique_human_replies / (delivered + Σ eHat × unknown)
//   eHat = 1 − hard_bounce_rate for the same country × verifier × MX stratum.
//
// Reports use both rates together. The caller supplies attributed counts;
// this calculator has no access to delivery events.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

import { HIDDEN_SAMPLE, hideSample, sampleNote } from "./lib/sample-display.mjs";
import { parseArgs, pctInterval, utcStamp } from "./lib/psql.mjs";

const COUNT_FIELDS = ["sent", "skipped", "internal", "duplicateRetries", "delivered", "unknown", "replies"];

function requireInteger(value, label) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new Error(`${label} must be a non-negative integer, got: ${value}`);
  }
}

/** Compute RR1/RR3 (and Wilson CIs) from a validated counts document. */
export function computeReplyRates(document) {
  const strata = document?.strata;
  if (!Array.isArray(strata) || strata.length === 0) {
    throw new Error("strata must be a non-empty array");
  }
  let eligible = 0;
  let delivered = 0;
  let adjustedUnknown = 0;
  let replies = 0;
  strata.forEach((stratum, index) => {
    for (const field of COUNT_FIELDS) {
      requireInteger(stratum[field], `strata[${index}].${field}`);
    }
    let adjustment = 0;
    if (stratum.unknown > 0) {
      const eHat = stratum.eHat;
      if (!Number.isFinite(eHat) || eHat < 0 || eHat > 1) {
        throw new Error(
          `strata[${index}] (${stratum.key}) has unknown deliveries but no eHat in [0,1]; RR3 cannot be computed without ê`,
        );
      }
      adjustment = eHat * stratum.unknown;
      adjustedUnknown += adjustment;
    }
    const stratumEligible =
      stratum.sent - stratum.skipped - stratum.internal - stratum.duplicateRetries;
    if (stratumEligible < 0) {
      throw new Error(`strata[${index}] (${stratum.key}): exclusions exceed sent`);
    }
    if (stratum.replies > stratumEligible) {
      throw new Error(`strata[${index}] (${stratum.key}): replies exceed eligible sends`);
    }
    if (stratum.delivered + stratum.unknown > stratumEligible) {
      throw new Error(`strata[${index}]: delivered and unknown exceed eligible sends`);
    }
    if (stratum.replies > stratum.delivered + adjustment) {
      throw new Error(`strata[${index}]: replies exceed adjusted deliveries`);
    }
    eligible += stratumEligible;
    delivered += stratum.delivered;
    replies += stratum.replies;
  });
  return {
    generatedAt: utcStamp(),
    window: document.window ?? null,
    strataCount: strata.length,
    ...summarizeReplyCounts({ eligibleSends: eligible, delivered, adjustedUnknown, uniqueHumanReplies: replies }),
  };
}

/** Reconstruct the paired statement from the same denominators as computeReplyRates. */
export function summarizeReplyCounts({ eligibleSends: eligible, delivered, adjustedUnknown, uniqueHumanReplies: replies }) {
  requireInteger(eligible, "eligibleSends");
  requireInteger(delivered, "delivered");
  requireInteger(replies, "uniqueHumanReplies");
  if (!Number.isFinite(adjustedUnknown) || adjustedUnknown < 0) throw new Error("invalid adjustedUnknown");
  if (eligible === 0) {
    throw new Error("eligible send attempts is 0; nothing to report");
  }
  const rr3Denominator = delivered + adjustedUnknown;
  if (rr3Denominator <= 0) {
    throw new Error("RR3 denominator (delivered + ê×unknown) is 0; nothing to report");
  }
  if (rr3Denominator > eligible || replies > rr3Denominator) {
    throw new Error("reply counts and denominators are inconsistent");
  }
  return {
    eligibleSends: eligible,
    delivered,
    adjustedUnknown,
    uniqueHumanReplies: replies,
    rr1: replies / eligible,
    rr3: replies / rr3Denominator,
    rr1Ci: pctInterval(replies, eligible),
    rr3Ci: pctInterval(replies, rr3Denominator),
  };
}

/** The one-line statement every report must carry (ch01 §1.4 成对报告). */
export function formatReplyStatement(result) {
  const pair = summarizeReplyCounts(result);
  const denominator = pair.delivered + pair.adjustedUnknown;
  if (hideSample({ denominator })) return `回复率 RR1 与 RR3：${HIDDEN_SAMPLE}`;
  const note = sampleNote({ denominator });
  const ci = (value) => note ? "" : `，Wilson 95% CI ${value}`;
  const unknownPart = pair.adjustedUnknown > 0 ? ` + ê×未知 ${pair.adjustedUnknown}` : "";
  return `回复率：RR1 ${percent(pair.rr1)}（${pair.uniqueHumanReplies}/${pair.eligibleSends} 发送${ci(pair.rr1Ci)}）；RR3 ${percent(pair.rr3)}（${pair.uniqueHumanReplies}/${pair.delivered} 投递${unknownPart}${ci(pair.rr3Ci)}）${note}`;
}

function percent(value) {
  return `${(value * 100).toFixed(2)}%`;
}

/**
 * Validate a human-written reply-rate statement: both RR1 and RR3 must appear,
 * each with a numerator/denominator fraction. Single-caliber statements fail.
 */
export function validateReplyStatement(text) {
  const source = String(text ?? "").trim();
  const errors = [];
  for (const label of ["RR1", "RR3"]) {
    if (!source.includes(label)) errors.push(`${label}_MISSING_OR_BARE`);
  }
  if (errors.length) return { ok: false, errors };
  // Accept one complete pair. Reconstruct the fractions, rates and optional
  // Wilson intervals so a plausible-looking typo cannot pass the check.
  const match = /^(?:回复率[：:]\s*)?RR1\s+([\d.]+)%\s*[（(](\d+)\/(\d+)(?: 发送)?(?:，Wilson 95% CI (\[[^\]]+\]))?[）)]\s*[；;]\s*RR3\s+([\d.]+)%\s*[（(](\d+)\/(\d+)(?: 投递)?(?: \+ ê×未知 ([\d.e+-]+))?(?:，Wilson 95% CI (\[[^\]]+\]))?[）)](（样本不足 n<30）)?$/u.exec(source);
  if (match) {
    const [, rate1, n1, sent, ci1, rate3, n3, delivered, adjustment, ci3, note] = match;
    try {
      const pair = summarizeReplyCounts({
        uniqueHumanReplies: Number(n1), eligibleSends: Number(sent),
        delivered: Number(delivered), adjustedUnknown: Number(adjustment ?? 0),
      });
      const row = { denominator: pair.delivered + pair.adjustedUnknown };
      if (n1 === n3 && !hideSample(row) && (note ?? "") === sampleNote(row) &&
          Number(rate1) === Number(percent(pair.rr1).slice(0, -1)) &&
          Number(rate3) === Number(percent(pair.rr3).slice(0, -1)) &&
          ((!ci1 && !ci3) || (!note && ci1 === pair.rr1Ci && ci3 === pair.rr3Ci))) {
        return { ok: true, errors: [] };
      }
    } catch {
      // Invalid counts are a failed check, not a CLI crash.
    }
  }
  return { ok: false, errors: ["INVALID_REPLY_PAIR"] };
}

export { percent };

function main() {
  const flags = parseArgs(process.argv.slice(2));
  if (flags.help || (!flags.input && !flags.check)) {
    console.error("usage: node scripts/metrics/reply-rate.mjs --input <counts.json> [--json] | --check <statement.txt>");
    process.exit(flags.help ? 0 : 2);
  }
  if (flags.check) {
    const result = validateReplyStatement(readFileSync(flags.check, "utf8"));
    console.log(JSON.stringify(result, null, 2));
    if (!result.ok) process.exitCode = 1;
    return;
  }
  const document = JSON.parse(readFileSync(flags.input, "utf8"));
  const result = computeReplyRates(document);
  if (flags.json) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log(formatReplyStatement(result));
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main();
}
