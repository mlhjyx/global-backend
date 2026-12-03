// Three early groups per Activity bound the extra quick-judge requests, and the
// worker-wide cap keeps the default four-Activity wave's model concurrency.
export const STREAMING_L1_EARLY_GROUPS = 3;
export const STREAMING_L1_READY_GROUP_SIZE = 4;
export const STREAMING_L1_READY_WAIT_MS = 1_000;
export const STREAMING_L1_QUICK_SLOTS = 4;
export const STREAMING_L1_OBJECTIVE_PRIMARY_MS = 14_000;
export const STREAMING_L1_OBJECTIVE_TOTAL_MS = 28_000;
export const STREAMING_L1_QUICK_PRIMARY_MS = 18_000;
export const STREAMING_L1_QUICK_TOTAL_MS = 34_000;
export const STREAMING_L1_STRONG_PRIMARY_MS = 17_000;
export const STREAMING_L1_STRONG_TOTAL_MS = 32_000;
export const STREAMING_L1_REGISTRY_DOMAIN_LOOKUP_MS = 12_000;
export const STREAMING_L1_REGISTRY_PROFILE_MS = 8_000;
