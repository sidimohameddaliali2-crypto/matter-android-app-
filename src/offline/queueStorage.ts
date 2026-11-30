import type { OfflineRepository } from './repository';
import type { LegacyQueueItem, OutboxItem, OutboxStatus } from './types';

export type QueueStorage = {
  read(key: string): Promise<LegacyQueueItem[]>;
  write(key: string, queue: LegacyQueueItem[]): Promise<void>;
  remove(key: string): Promise<void>;
};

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
  return {
    async read(key) {
      const rows = await repo.listAccountOutbox(key);
      return rows.map(row => row.payload.item as LegacyQueueItem).filter(item => item && item.id);
    },
    async write(key, queue) {
      const rows = (Array.isArray(queue) ? queue : [])
        .filter(item => item && item.id && item.action)
        .map((item, ordinal) => toRow(key, item, ordinal));
      await repo.replaceAccountOutbox(key, rows);
    },
    async remove(key) {
      await repo.replaceAccountOutbox(key, []);
    },
  };
}
