import AsyncStorage from '@react-native-async-storage/async-storage';
import { isLegacyQueueKind } from './legacyKinds';
import type { QueueStorage } from './queueStorage';
import type { LegacyQueueItem } from './types';

export const QUEUE_KEY = 'delivery_sync_queue';
const STORAGE_MARKER = 'offline_action_queue_storage';
const QUEUE_MARKER_PREFIX = 'offline_queue_migrated:';

type StorageLike = Pick<typeof AsyncStorage, 'getAllKeys' | 'getItem' | 'setItem' | 'removeItem'>;

export function isQueueStorageKey(key: string): boolean {
  return key === QUEUE_KEY || key.startsWith(`${QUEUE_KEY}:`);
}

export function migrationMarkerKey(key: string): string {
  return QUEUE_MARKER_PREFIX + key;
}

export async function hasMigratedActionQueue(): Promise<boolean> {
  const keys = await AsyncStorage.getAllKeys();
  return keys.includes(STORAGE_MARKER) || keys.some(key =>
    key.startsWith(QUEUE_MARKER_PREFIX) && isQueueStorageKey(key.slice(QUEUE_MARKER_PREFIX.length))
  );
}

const ABORT = 'Offline queue migration aborted; the existing queue was left in AsyncStorage.';

function parseQueue(raw: string): LegacyQueueItem[] {
  let items: unknown;
  try {
    items = JSON.parse(raw);
  } catch {
    throw new Error(ABORT);
  }
  if (!Array.isArray(items) || items.some(item => !item || typeof item.id !== 'string' || !item.id || !isLegacyQueueKind(item.action))) {
    throw new Error(ABORT);
  }
  if (new Set(items.map(item => item.id)).size !== items.length) throw new Error(ABORT);
  return items;
}

// Older builds can leave the original copy after a crash between writing its
// marker and deleting it. Keep the last recorded attempt for the same action.
function mergeCopy(prior: LegacyQueueItem, incoming: LegacyQueueItem): LegacyQueueItem {
  if (JSON.stringify(prior) === JSON.stringify(incoming)) return prior;
  if (prior.deliveryId !== incoming.deliveryId || prior.action !== incoming.action ||
      prior.timestamp !== incoming.timestamp) throw new Error(ABORT);
  const samePayload = JSON.stringify(prior.data) === JSON.stringify(incoming.data);
  if (samePayload) {
    if (prior.status === 'synced') return prior;
    if (incoming.status === 'synced') return incoming;
    const previousAttempt = Date.parse(prior.lastAttempt ?? prior.timestamp);
    const incomingAttempt = Date.parse(incoming.lastAttempt ?? incoming.timestamp);
    if (previousAttempt > incomingAttempt) return prior;
    if (incomingAttempt > previousAttempt) return incoming;
  }
  throw new Error(ABORT);
}

export async function migrateAsyncQueuesInto({
  adapter,
  asyncStorage = AsyncStorage,
}: {
  adapter: QueueStorage;
  asyncStorage?: StorageLike;
}): Promise<{ migratedKeys: string[] }> {
  const keys = (await asyncStorage.getAllKeys()).filter(isQueueStorageKey);
  const migratedKeys: string[] = [];
  for (const key of keys) {
    const raw = await asyncStorage.getItem(key);
    if (raw === null) continue;
    const incoming = parseQueue(raw);
    const existing = await adapter.read(key);
    const merged = new Map(existing.map(item => [item.id, item]));
    for (const item of incoming) {
      const prior = merged.get(item.id);
      merged.set(item.id, prior ? mergeCopy(prior, item) : item);
    }
    const queue = [...merged.values()];
    await adapter.write(key, queue);
    if (JSON.stringify(await adapter.read(key)) !== JSON.stringify(queue)) throw new Error(ABORT);
    migratedKeys.push(key);
  }
  // All original queues remain available until every copy verifies. Persist
  // the backing store even if there were no pending actions at first launch.
  await asyncStorage.setItem(STORAGE_MARKER, 'sqlite');
  for (const key of migratedKeys) {
    await asyncStorage.setItem(migrationMarkerKey(key), 'done');
    await asyncStorage.removeItem(key);
  }
  return { migratedKeys };
}
