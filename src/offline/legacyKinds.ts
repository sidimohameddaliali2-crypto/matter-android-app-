export const LEGACY_QUEUE_KINDS = [
  'completeDelivery',
  'completeDeliveryWithPhoto',
  'updateStatus',
  'returnBag',
  'updateLocation',
] as const;

const LEGACY = new Set<string>(LEGACY_QUEUE_KINDS);

export function isLegacyQueueKind(kind: string): boolean {
  return LEGACY.has(kind);
}
