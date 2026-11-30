import AsyncStorage from '@react-native-async-storage/async-storage';
import type { QueueStorage } from './queueStorage';
import type { LegacyQueueItem } from './types';

export const QUEUE_KEY = 'delivery_sync_queue';

type StorageLike = {
  getAllKeys: () => Promise<readonly string[]>;
  getItem: (key: string) => Promise<string | null>;
  setItem: (key: string, value: string) => Promise<void>;
  removeItem: (key: string) => Promise<void>;
};

export function isQueueStorageKey(key: string): boolean {
  return key === QUEUE_KEY || key.startsWith(`${QUEUE_KEY}:`);
}

export function migrationMarkerKey(key: string): string {
  return `offline_queue_migrated:${key}`;
}

const ABORT = 'Offline queue migration aborted; the existing queue was left in AsyncStorage.';

export async function migrateAsyncQueuesInto({
  adapter,
  asyncStorage = AsyncStorage as unknown as StorageLike,
}: {
  adapter: QueueStorage;
  asyncStorage?: StorageLike;
}): Promise<{ migratedKeys: string[] }> {
  const keys = (await asyncStorage.getAllKeys()).filter(isQueueStorageKey);
  const migratedKeys: string[] = [];
  for (const key of keys) {
    const marker = migrationMarkerKey(key);
    if ((await asyncStorage.getItem(marker)) === 'done') continue;
    const raw = await asyncStorage.getItem(key);
    if (raw == null) {
      await asyncStorage.setItem(marker, 'done');
      migratedKeys.push(key);
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(ABORT);
    }
    if (!Array.isArray(parsed)) throw new Error(ABORT);
    await adapter.write(key, parsed as LegacyQueueItem[]);
    const copied = await adapter.read(key);
    if (!Array.isArray(copied)) throw new Error(ABORT);
    const copiedIds = new Set(copied.map(item => item?.id));
    const missing = parsed.some(item => item && (item as { id?: string }).id && !copiedIds.has((item as { id: string }).id));
    if (missing) throw new Error(ABORT);
    await asyncStorage.setItem(marker, 'done');
    await asyncStorage.removeItem(key);
    migratedKeys.push(key);
  }
  return { migratedKeys };
}
