/** Technical investigation targets for new runs. Commercial and accepted quantities are separate. */
export const NEW_DISCOVERY_DELIVERY_TARGETS = [3, 5, 10, 20, 50, 100, 200, 500, 'all'] as const;
export const LEGACY_DISCOVERY_DELIVERY_TARGET = 1000;
export const DISCOVERY_DELIVERY_TARGETS = [...NEW_DISCOVERY_DELIVERY_TARGETS, LEGACY_DISCOVERY_DELIVERY_TARGET] as const;
export const DEFAULT_DISCOVERY_DELIVERY_TARGET = 100;
export type DiscoveryDeliveryTarget = typeof DISCOVERY_DELIVERY_TARGETS[number];

export const DISCOVERY_DELIVERY_MODES = ['STANDARD', 'SMALL_BATCH_PILOT', 'MANDATE_BOUND'] as const;
export const MAX_DISCOVERY_MANDATE_VERSION = 2_147_483_647;
export type DiscoveryDeliveryOptions = {
  deliveryMode?: typeof DISCOVERY_DELIVERY_MODES[number];
  mandateVersion?: number;
};

export function isDiscoveryDeliveryTarget(value: unknown): value is DiscoveryDeliveryTarget {
  return DISCOVERY_DELIVERY_TARGETS.includes(value as DiscoveryDeliveryTarget);
}
