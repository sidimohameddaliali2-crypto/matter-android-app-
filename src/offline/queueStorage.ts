import type { OfflineRepository } from './repository';
import type { LegacyQueueItem, OutboxItem, OutboxStatus } from './types';
import { isLegacyQueueKind } from './legacyKinds';

export type QueueStorage = {
  read(key: string): Promise<LegacyQueueItem[]>;
  write(key: string, queue: LegacyQueueItem[]): Promise<void>;
  remove(key: string): Promise<void>;
  keys(): Promise<string[]>;
};

const invalidQueue = () => new Error('Saved offline actions could not be read safely. Your original data was kept.');
export function validateQueueItems(value: unknown): LegacyQueueItem[] {
  if (!Array.isArray(value) || value.some(item => !item || typeof item !== 'object' || Array.isArray(item) ||
      typeof item.id !== 'string' || !item.id || !isLegacyQueueKind(item.action) ||
      typeof item.deliveryId !== 'string' || !item.data || typeof item.data !== 'object' || Array.isArray(item.data))) throw invalidQueue();
  if (new Set(value.map(item => item.id)).size !== value.length) throw invalidQueue();
  return value;
}

function asStatus(status: unknown): OutboxStatus {
  if (status === 'syncing' || status === 'synced' || status === 'failed' || status === 'pending') return status;
  return 'pending';
}

function toRow(accountKey: string, item: LegacyQueueItem, ordinal: number): OutboxItem {
  return {
    clientId: String(item.id),
    kind: String(item.action),
    resourceId: String(item.deliveryId ?? ''),
    payload: { accountKey, ordinal, item },
    status: asStatus(item.status),
    attempts: item.retries || 0,
    nextAttemptAt: null,
    lastError: item.error ?? null,
    createdAt: item.timestamp || new Date(0).toISOString(),
  };
}

export function createOutboxQueueStorage(repo: OfflineRepository): QueueStorage {
  const read = async (key: string) => {
    const rows = await repo.listAccountOutbox(key);
    const queue = validateQueueItems(rows.map(row => row.payload.item));
    if (rows.some((row, i) => row.payload.accountKey !== key || row.clientId !== queue[i].id ||
      row.kind !== queue[i].action || row.resourceId !== queue[i].deliveryId)) throw invalidQueue();
    return queue;
  };
  return {
    read,
    async write(key, queue) {
      const rows = validateQueueItems(queue).map((item, ordinal) => toRow(key, item, ordinal));
      await read(key);
      await repo.replaceAccountOutbox(key, rows);
    },
    async remove(key) {
      await read(key);
      await repo.replaceAccountOutbox(key, []);
    },
    keys: () => repo.listAccountOutboxKeys(),
  };
}
