/** User-selected Wave2 delivery target. It bounds work within the confirmed plan. */
export const DISCOVERY_DELIVERY_TARGETS = [100, 200, 500, 1000, 'all'] as const;
export type DiscoveryDeliveryTarget = typeof DISCOVERY_DELIVERY_TARGETS[number];

export function isDiscoveryDeliveryTarget(value: unknown): value is DiscoveryDeliveryTarget {
  return DISCOVERY_DELIVERY_TARGETS.includes(value as DiscoveryDeliveryTarget);
}
