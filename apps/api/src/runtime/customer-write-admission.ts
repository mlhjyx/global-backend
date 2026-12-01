import type { ComponentStatus, RuntimeReadinessReport } from "../health/runtime-readiness.service";

type HardComponent = keyof RuntimeReadinessReport["components"];
type ComponentFailure = Readonly<{ component: string; code: string }>;

const CUSTOMER_WRITE_COMPONENTS = {
  database: true,
  migration: true,
  temporal_control_plane: true,
  worker: true,
  platform_worker: false,
  outbox_relay: true,
  api_runtime: true,
  generic_artifact_storage: true,
  redis: true,
  model_gateway: true,
  auth_jwks: true,
  admission: true,
} as const satisfies Readonly<Record<HardComponent, boolean>>;

export type CustomerWriteAdmission = Readonly<{
  open: boolean;
  blocking: readonly ComponentFailure[];
}>;

const OPEN: CustomerWriteAdmission = Object.freeze({
  open: true,
  blocking: Object.freeze([]),
});

function closed(blocking: readonly ComponentFailure[]): CustomerWriteAdmission {
  return Object.freeze({ open: false, blocking: Object.freeze([...blocking]) });
}

export function customerWriteAdmission(
  report: Pick<RuntimeReadinessReport, "status" | "components"> | undefined,
): CustomerWriteAdmission {
  if (
    (report?.status !== "ready" && report?.status !== "not_ready") ||
    !report.components ||
    typeof report.components !== "object"
  ) {
    return closed([{ component: "snapshot", code: "RUNTIME_READINESS_SNAPSHOT_INVALID" }]);
  }

  const components: Readonly<Record<string, Partial<ComponentStatus> | null | undefined>> = report.components;
  const blocking: ComponentFailure[] = [];
  for (const [name, enabled] of Object.entries(CUSTOMER_WRITE_COMPONENTS)) {
    if (!enabled) continue;
    const component = components[name];
    if (component?.status === "ok") continue;
    blocking.push({
      component: name,
      code: !Object.hasOwn(components, name)
        ? "RUNTIME_READINESS_COMPONENT_MISSING"
        : typeof component?.code === "string"
          ? component.code
          : "RUNTIME_READINESS_COMPONENT_INVALID",
    });
  }
  return blocking.length === 0 ? OPEN : closed(blocking);
}
