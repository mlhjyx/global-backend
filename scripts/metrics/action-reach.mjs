#!/usr/bin/env node
// Offline aggregate of a trusted export from one action's final checks.
// No addresses, free text, network requests or authorization side effects.
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const ACTION = ["workspaceId", "actorId", "actionId", "contentVersion", "purpose", "checkedAt"];
const SUBJECT = ["companyId", "leadId", "icpId", "contactId", "contactPointId", "channel"];
const nonempty = (value) => typeof value === "string" && value.trim().length > 0;

function classify(target, item) {
  const receipt = item.receipt;
  if (!receipt || !nonempty(receipt.receiptId) ||
      !ACTION.every((key) => receipt[key] === target[key]) ||
      !SUBJECT.every((key) => nonempty(item[key]) && receipt[key] === item[key])) return "PENDING";

  const controls = [receipt.workspaceDnc, receipt.globalSuppression, receipt.sanctions];
  const decisions = [receipt.purposeDecision, receipt.consentDecision, receipt.decision];
  if ([...controls, ...decisions].some((s) => s === "BLOCKED" || s === "DENIED")) return "BLOCKED";
  const role = receipt.role;
  if (receipt.stage !== "FINAL" || receipt.technical !== "VERIFIED" || !["email", "phone"].includes(item.channel) ||
      !controls.every((s) => s === "CLEAR") || !decisions.every((s) => s === "ALLOWED") ||
      !["legitimate_interest", "consent", "contract", "legal_obligation"].includes(receipt.legalBasis) ||
      !["c_level", "vp", "director", "manager"].includes(role?.seniority) ||
      role.current !== true || role.title !== true || role.department !== true || role.targetConfirmed !== true) return "PENDING";
  return "ALLOWED";
}

export function evaluateActionReach({ target, items }) {
  if (!target || !ACTION.every((key) => nonempty(target[key])) ||
      !Number.isFinite(Date.parse(target.checkedAt)) || !Array.isArray(items)) {
    throw new Error("A scoped action, check time and candidate list are required");
  }
  const people = new Map();
  for (const item of items) {
    if (!nonempty(item?.contactId)) throw new Error("Missing candidate identity");
    const state = classify(target, item);
    const previous = people.get(item.contactId);
    // Never let a duplicate or disputed result override a denial.
    if (previous !== "BLOCKED" && (previous !== "PENDING" || state === "BLOCKED")) people.set(item.contactId, state);
  }
  const counts = { ALLOWED: 0, PENDING: 0, BLOCKED: 0 };
  for (const state of people.values()) counts[state]++;
  const incomplete = !people.size || counts.PENDING > 0;
  return {
    schemaVersion: "action-reach/v1",
    status: incomplete ? "PENDING" : "VERIFIED",
    candidates: people.size,
    eligible: incomplete ? null : counts.ALLOWED,
    verifiedEligible: counts.ALLOWED,
    pending: counts.PENDING,
    blocked: counts.BLOCKED,
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    const result = evaluateActionReach(JSON.parse(readFileSync(0, "utf8")));
    console.log(JSON.stringify(result, null, 2));
  } catch {
    console.error("Invalid action evidence. See scripts/metrics/README.md.");
    process.exitCode = 1;
  }
}
