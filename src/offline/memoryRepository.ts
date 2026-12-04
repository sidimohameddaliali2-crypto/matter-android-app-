import { isLegacyQueueKind } from './legacyKinds';
import type { OfflineRepository } from './repository';
import type { GpsPoint, OutboxItem, PhotoRecord, RunStop } from './types';

function clone<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T;
}

export class MemoryOfflineRepository implements OfflineRepository {
  private gps = new Map<string, GpsPoint>();
  private outbox = new Map<string, OutboxItem>();
  private stops: RunStop[] = [];
  private photos = new Map<string, PhotoRecord>();
  private meta = new Map<string, string>();

  async migrate(): Promise<void> {}

  async insertGpsPoint(point: GpsPoint): Promise<void> {
    if (this.gps.has(point.clientId)) return;
    this.gps.set(point.clientId, clone(point));
  }

  async getLatestGpsPoint(ownerKey: string, runId?: string): Promise<GpsPoint | null> {
    const points = [...this.gps.values()].filter(point => point.ownerKey === ownerKey && (runId === undefined || point.runId === runId));
    points.sort(compareRecorded);
    const latest = points[points.length - 1];
    return latest ? clone(latest) : null;
  }

  async pruneSyncedGps(olderThanIso: string): Promise<number> {
    let removed = 0;
    for (const [clientId, point] of this.gps) {
      if (point.ownerKey != null && point.synced === 1 && point.recordedAt < olderThanIso) {
        this.gps.delete(clientId);
        removed += 1;
      }
    }
    return removed;
  }

  async listPendingGps(ownerKey: string, limit: number): Promise<GpsPoint[]> {
    return [...this.gps.values()].filter(point => point.ownerKey === ownerKey && point.synced === 0)
      .sort(compareRecorded).slice(0, Math.max(1, Math.min(100, Math.floor(limit) || 1))).map(clone);
  }

  async countPendingGps(ownerKey: string): Promise<number> {
    return [...this.gps.values()].filter(point => point.ownerKey === ownerKey && point.synced === 0).length;
  }

  async acknowledgeGps(ownerKey: string, clientIds: string[]): Promise<number> {
    let changed = 0;
    for (const id of new Set(clientIds.slice(0, 100))) {
      const point = this.gps.get(id);
      if (point?.ownerKey === ownerKey && point.synced === 0) { point.synced = 1; changed += 1; }
    }
    return changed;
  }

  async enqueueOutbox(item: OutboxItem): Promise<{ item: OutboxItem; created: boolean }> {
    const existing = this.outbox.get(item.clientId);
    if (existing) return { item: clone(existing), created: false };
    this.outbox.set(item.clientId, clone(item));
    return { item: clone(item), created: true };
  }

  async getOutbox(clientId: string): Promise<OutboxItem | null> {
    const item = this.outbox.get(clientId);
    return item ? clone(item) : null;
  }

  async updateOutbox(clientId: string, patch: Partial<OutboxItem>): Promise<void> {
    const item = this.outbox.get(clientId);
    if (!item) return;
    Object.assign(item, patch, { clientId: item.clientId });
  }

  async listReadyOutbox(nowIso: string, limit: number): Promise<OutboxItem[]> {
    return [...this.outbox.values()]
      .filter(item => !isLegacyQueueKind(item.kind))
      .filter(item => item.status === 'pending')
      .filter(item => !item.nextAttemptAt || item.nextAttemptAt <= nowIso)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
      .slice(0, limit)
      .map(clone);
  }

  async replaceAccountOutbox(accountKey: string, rows: OutboxItem[]): Promise<void> {
    const next = new Map(this.outbox);
    for (const [clientId, row] of next) {
      if (isLegacyQueueKind(row.kind) && row.payload.accountKey === accountKey) next.delete(clientId);
    }
    for (const row of rows) {
      if (next.has(row.clientId)) throw new Error('Duplicate outbox client ID');
      next.set(row.clientId, clone(row));
    }
    this.outbox = next;
  }

  async hasAccountOutbox(): Promise<boolean> {
    return [...this.outbox.values()].some(row => isLegacyQueueKind(row.kind) && typeof row.payload.accountKey === 'string');
  }

  async listAccountOutboxKeys(): Promise<string[]> {
    const keys = [...this.outbox.values()].filter(row => isLegacyQueueKind(row.kind)).map(row => row.payload.accountKey);
    if (keys.some(key => typeof key !== 'string' || !key)) throw new Error('Saved photo ownership could not be checked. Original files were kept.');
    return [...new Set(keys as string[])];
  }

  async listAccountOutbox(accountKey: string): Promise<OutboxItem[]> {
    return [...this.outbox.values()]
      .filter(row => isLegacyQueueKind(row.kind) && row.payload.accountKey === accountKey)
      .sort((a, b) => Number(a.payload.ordinal ?? 0) - Number(b.payload.ordinal ?? 0))
      .map(clone);
  }

  async requeueStaleSyncing(): Promise<number> {
    let count = 0;
    for (const item of this.outbox.values()) {
      if (item.status === 'syncing' && !isLegacyQueueKind(item.kind)) {
        item.status = 'pending';
        count += 1;
      }
    }
    return count;
  }

  async replaceRunStops(runId: string, stops: Array<{ deliveryId: string; payload: unknown }>, fetchedAt: string): Promise<void> {
    this.stops = this.stops.filter(stop => stop.runId !== runId);
    for (const stop of stops) {
      this.stops.push({ runId, deliveryId: stop.deliveryId, payload: clone(stop.payload), fetchedAt });
    }
  }

  async getRunStops(runId: string): Promise<RunStop[]> {
    return this.stops.filter(stop => stop.runId === runId).map(clone);
  }

  async insertPhoto(photo: PhotoRecord): Promise<void> {
    if (this.photos.has(photo.clientId)) return;
    this.photos.set(photo.clientId, clone(photo));
  }

  async getPhoto(clientId: string): Promise<PhotoRecord | null> {
    const photo = this.photos.get(clientId);
    return photo ? clone(photo) : null;
  }

  async getNextPendingPhoto(ownerAccount: string): Promise<PhotoRecord | null> {
    return (await this.listPhotos()).find(photo => photo.ownerAccount === ownerAccount &&
      ['pending', 'syncing'].includes(photo.status) && photo.localUri && !photo.serverUrl) ?? null;
  }

  async updatePhoto(clientId: string, patch: Partial<PhotoRecord>): Promise<void> {
    const photo = this.photos.get(clientId);
    if (!photo) return;
    Object.assign(photo, patch, { clientId: photo.clientId });
  }

  async listPhotos(): Promise<PhotoRecord[]> {
    return [...this.photos.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt)).map(clone);
  }

  async deletePhoto(clientId: string): Promise<void> {
    this.photos.delete(clientId);
  }

  async getMeta(key: string): Promise<string | null> {
    return this.meta.get(key) ?? null;
  }

  async setMeta(key: string, value: string | null): Promise<void> {
    if (value == null || value === '') this.meta.delete(key);
    else this.meta.set(key, value);
  }
}

function compareRecorded(a: { recordedAt: string; clientId: string }, b: { recordedAt: string; clientId: string }): number {
  const byTime = a.recordedAt.localeCompare(b.recordedAt);
  return byTime === 0 ? a.clientId.localeCompare(b.clientId) : byTime;
}
