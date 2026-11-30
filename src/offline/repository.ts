import type { GpsPoint, OutboxItem, PhotoRecord, RunStop } from './types';

export interface OfflineRepository {
  migrate(): Promise<void>;
  insertGpsPoint(point: GpsPoint): Promise<void>;
  getLatestGpsPoint(runId: string): Promise<GpsPoint | null>;
  listUnsyncedGps(): Promise<GpsPoint[]>;
  markGpsSynced(clientIds: string[], synced: number): Promise<void>;
  pruneSyncedGps(olderThanIso: string): Promise<number>;
  enqueueOutbox(item: OutboxItem): Promise<{ item: OutboxItem; created: boolean }>;
  getOutbox(clientId: string): Promise<OutboxItem | null>;
  updateOutbox(clientId: string, patch: Partial<OutboxItem>): Promise<void>;
  listReadyOutbox(nowIso: string, limit: number): Promise<OutboxItem[]>;
  replaceAccountOutbox(accountKey: string, rows: OutboxItem[]): Promise<void>;
  listAccountOutbox(accountKey: string): Promise<OutboxItem[]>;
  requeueStaleSyncing(): Promise<number>;
  replaceRunStops(runId: string, stops: Array<{ deliveryId: string; payload: unknown }>, fetchedAt: string): Promise<void>;
  getRunStops(runId: string): Promise<RunStop[]>;
  insertPhoto(photo: PhotoRecord): Promise<void>;
  updatePhoto(clientId: string, patch: Partial<PhotoRecord>): Promise<void>;
  listPhotos(): Promise<PhotoRecord[]>;
  deletePhoto(clientId: string): Promise<void>;
  getMeta(key: string): Promise<string | null>;
  setMeta(key: string, value: string | null): Promise<void>;
}
