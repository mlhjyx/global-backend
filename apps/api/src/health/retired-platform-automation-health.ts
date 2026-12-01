// /health/ready retains the four retired schedule identities for existing readers.
const scheduleIdentities = [
  ["acq-sweep", "platform.acquisition", "acquisitionSweepWorkflow"],
  ["patents-cache-refresh", "platform.acquisition", "patentsCacheRefreshWorkflow"],
  ["intent-sweep", "platform.intent_watch", "intentSweepWorkflow"],
  ["sanctions-refresh", "platform.sanctions", "sanctionsRefreshWorkflow"],
] as const;

const disabled = "INTENTIONALLY_DISABLED_NO_EGRESS";

export const RETIRED_PLATFORM_AUTOMATION = Object.freeze({
  schemaVersion: "platform-automation-readiness/v1" as const,
  rows: Object.freeze(
    scheduleIdentities.map(([scheduleId, purpose, workflowType]) =>
      Object.freeze({
        identity: Object.freeze({
          temporalNamespace: "platform-automation",
          scheduleId,
          purpose,
          workflowType,
          taskQueue: "understanding",
        }),
        desiredMode: disabled,
        state: disabled,
        code: `PLATFORM_AUTOMATION_${scheduleId.replaceAll("-", "_").toUpperCase()}_${disabled}`,
      }),
    ),
  ),
});
