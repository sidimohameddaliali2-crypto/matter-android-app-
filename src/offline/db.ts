import * as SQLite from 'expo-sqlite';
import { isLegacyQueueKind } from './legacyKinds';
import { MemoryOfflineRepository } from './memoryRepository';
import type { OfflineRepository } from './repository';
import type { GpsPoint, OutboxItem, OutboxStatus, PhotoRecord, RunStop } from './types';

export { MemoryOfflineRepository } from './memoryRepository';
export type { OfflineRepository } from './repository';

const DATABASE_NAME = 'matter-offline.db';
const LEGACY_KIND_SQL = `'completeDelivery','completeDeliveryWithPhoto','updateStatus','returnBag','updateLocation'`;

export const MIGRATION_V1 = `
CREATE TABLE IF NOT EXISTS gps_points (
  client_id TEXT PRIMARY KEY NOT NULL,
  run_id TEXT NOT NULL,
  lat REAL NOT NULL,
  lng REAL NOT NULL,
  accuracy REAL,
  speed REAL,
  heading REAL,
  recorded_at TEXT NOT NULL,
  synced INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_gps_points_unsynced ON gps_points (synced, recorded_at);
CREATE INDEX IF NOT EXISTS idx_gps_points_run ON gps_points (run_id, recorded_at);
CREATE TABLE IF NOT EXISTS outbox (
  client_id TEXT PRIMARY KEY NOT NULL,
  kind TEXT NOT NULL,
  resource_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  status TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  next_attempt_at TEXT,
  last_error TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_outbox_ready ON outbox (status, next_attempt_at);
CREATE TABLE IF NOT EXISTS run_stops (
  run_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  payload TEXT NOT NULL,
  fetched_at TEXT NOT NULL,
  PRIMARY KEY (run_id, delivery_id)
);
CREATE TABLE IF NOT EXISTS photos (
  client_id TEXT PRIMARY KEY NOT NULL,
  delivery_id TEXT NOT NULL,
  local_uri TEXT NOT NULL,
  bytes INTEGER NOT NULL,
  status TEXT NOT NULL,
  server_url TEXT,
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_photos_created ON photos (created_at);
CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY NOT NULL,
  value TEXT NOT NULL
);
`;

export interface SqlDatabase {
  execAsync(source: string): Promise<void>;
  runAsync(source: string, ...params: Array<string | number | null>): Promise<{ changes: number }>;
  getAllAsync<T>(source: string, ...params: Array<string | number | null>): Promise<T[]>;
  getFirstAsync<T>(source: string, ...params: Array<string | number | null>): Promise<T | null>;
  withTransactionAsync(task: () => Promise<void>): Promise<void>;
}

type GpsRow = {
  client_id: string;
  run_id: string;
  lat: number;
  lng: number;
  accuracy: number | null;
  speed: number | null;
  heading: number | null;
  recorded_at: string;
  synced: number;
};

type OutboxRow = {
  client_id: string;
  kind: string;
  resource_id: string;
  payload: string;
  status: string;
  attempts: number;
  next_attempt_at: string | null;
  last_error: string | null;
  created_at: string;
};

type StopRow = { run_id: string; delivery_id: string; payload: string; fetched_at: string };
type PhotoRow = {
  client_id: string;
  delivery_id: string;
  local_uri: string;
  bytes: number;
  status: string;
  server_url: string | null;
  created_at: string;
};

export async function migrateDatabase(db: SqlDatabase): Promise<void> {
  await db.execAsync('PRAGMA journal_mode = WAL;');
  await db.execAsync('PRAGMA busy_timeout = 5000;');
  const current = await db.getFirstAsync<{ user_version: number }>('PRAGMA user_version');
  let version = Number(current?.user_version ?? 0);
  if (version < 1) {
    await db.withTransactionAsync(async () => {
      await db.execAsync(MIGRATION_V1);
    });
    await db.execAsync('PRAGMA user_version = 1');
    version = 1;
  }
  void version;
}

function asStatus(status: string): OutboxStatus {
  if (status === 'syncing' || status === 'synced' || status === 'failed' || status === 'pending') return status;
  return 'pending';
}

function mapGps(row: GpsRow): GpsPoint {
  return {
    clientId: row.client_id,
    runId: row.run_id,
    lat: row.lat,
    lng: row.lng,
    accuracy: row.accuracy,
    speed: row.speed,
    heading: row.heading,
    recordedAt: row.recorded_at,
    synced: row.synced,
  };
}

function mapOutbox(row: OutboxRow): OutboxItem {
  let payload: Record<string, unknown> = {};
  try {
    const parsed = JSON.parse(row.payload) as unknown;
    if (parsed && typeof parsed === 'object') payload = parsed as Record<string, unknown>;
  } catch {
    payload = {};
  }
  return {
    clientId: row.client_id,
    kind: row.kind,
    resourceId: row.resource_id,
    payload,
    status: asStatus(row.status),
    attempts: row.attempts,
    nextAttemptAt: row.next_attempt_at,
    lastError: row.last_error,
    createdAt: row.created_at,
  };
}

function mapStop(row: StopRow): RunStop {
  let payload: unknown = null;
  try { payload = JSON.parse(row.payload); } catch { payload = null; }
  return { runId: row.run_id, deliveryId: row.delivery_id, payload, fetchedAt: row.fetched_at };
}

function mapPhoto(row: PhotoRow): PhotoRecord {
  return {
    clientId: row.client_id,
    deliveryId: row.delivery_id,
    localUri: row.local_uri,
    bytes: row.bytes,
    status: row.status,
    serverUrl: row.server_url,
    createdAt: row.created_at,
  };
}

export class SqliteOfflineRepository implements OfflineRepository {
  constructor(private readonly db: SqlDatabase) {}

  async migrate(): Promise<void> {
    await migrateDatabase(this.db);
  }

  async insertGpsPoint(point: GpsPoint): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO gps_points (client_id, run_id, lat, lng, accuracy, speed, heading, recorded_at, synced)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_id) DO NOTHING`,
      point.clientId, point.runId, point.lat, point.lng, point.accuracy, point.speed, point.heading, point.recordedAt, point.synced
    );
  }

  async getLatestGpsPoint(runId: string): Promise<GpsPoint | null> {
    const row = await this.db.getFirstAsync<GpsRow>(
      'SELECT * FROM gps_points WHERE run_id = ? ORDER BY recorded_at DESC, client_id DESC LIMIT 1',
      runId
    );
    return row ? mapGps(row) : null;
  }

  async listUnsyncedGps(): Promise<GpsPoint[]> {
    const rows = await this.db.getAllAsync<GpsRow>(
      'SELECT * FROM gps_points WHERE synced = 0 ORDER BY recorded_at ASC, client_id ASC'
    );
    return rows.map(mapGps);
  }

  async markGpsSynced(clientIds: string[], synced: number): Promise<void> {
    if (!clientIds.length) return;
    await this.db.withTransactionAsync(async () => {
      for (const clientId of clientIds) {
        await this.db.runAsync('UPDATE gps_points SET synced = ? WHERE client_id = ?', synced, clientId);
      }
    });
  }

  async pruneSyncedGps(olderThanIso: string): Promise<number> {
    const result = await this.db.runAsync(
      'DELETE FROM gps_points WHERE synced != 0 AND recorded_at < ?',
      olderThanIso
    );
    return result.changes ?? 0;
  }

  async enqueueOutbox(item: OutboxItem): Promise<{ item: OutboxItem; created: boolean }> {
    const existing = await this.getOutbox(item.clientId);
    if (existing) return { item: existing, created: false };
    await this.insertOutbox(item);
    return { item, created: true };
  }

  async getOutbox(clientId: string): Promise<OutboxItem | null> {
    const row = await this.db.getFirstAsync<OutboxRow>('SELECT * FROM outbox WHERE client_id = ?', clientId);
    return row ? mapOutbox(row) : null;
  }

  async updateOutbox(clientId: string, patch: Partial<OutboxItem>): Promise<void> {
    const current = await this.getOutbox(clientId);
    if (!current) return;
    const next = { ...current, ...patch, clientId };
    await this.insertOutbox(next);
  }

  async listReadyOutbox(nowIso: string, limit: number): Promise<OutboxItem[]> {
    const rows = await this.db.getAllAsync<OutboxRow>(
      `SELECT * FROM outbox
       WHERE status = 'pending'
         AND kind NOT IN (${LEGACY_KIND_SQL})
         AND (next_attempt_at IS NULL OR next_attempt_at <= ?)
       ORDER BY created_at ASC
       LIMIT ?`,
      nowIso,
      limit
    );
    return rows.map(mapOutbox).filter(item => !isLegacyQueueKind(item.kind));
  }

  async replaceAccountOutbox(accountKey: string, rows: OutboxItem[]): Promise<void> {
    await this.db.withTransactionAsync(async () => {
      await this.db.runAsync(
        `DELETE FROM outbox
         WHERE json_extract(payload, '$.accountKey') = ?
           AND kind IN (${LEGACY_KIND_SQL})`,
        accountKey
      );
      for (const row of rows) await this.insertOutbox(row);
    });
  }

  async listAccountOutbox(accountKey: string): Promise<OutboxItem[]> {
    const rows = await this.db.getAllAsync<OutboxRow>(
      `SELECT * FROM outbox
       WHERE json_extract(payload, '$.accountKey') = ?
         AND kind IN (${LEGACY_KIND_SQL})
       ORDER BY CAST(json_extract(payload, '$.ordinal') AS INTEGER) ASC, created_at ASC`,
      accountKey
    );
    return rows.map(mapOutbox);
  }

  async requeueStaleSyncing(): Promise<number> {
    const result = await this.db.runAsync(
      `UPDATE outbox SET status = 'pending'
       WHERE status = 'syncing' AND kind NOT IN (${LEGACY_KIND_SQL})`
    );
    return result.changes ?? 0;
  }

  async replaceRunStops(runId: string, stops: Array<{ deliveryId: string; payload: unknown }>, fetchedAt: string): Promise<void> {
    await this.db.withTransactionAsync(async () => {
      await this.db.runAsync('DELETE FROM run_stops WHERE run_id = ?', runId);
      for (const stop of stops) {
        await this.db.runAsync(
          `INSERT INTO run_stops (run_id, delivery_id, payload, fetched_at) VALUES (?, ?, ?, ?)
           ON CONFLICT(run_id, delivery_id) DO UPDATE SET payload = excluded.payload, fetched_at = excluded.fetched_at`,
          runId, stop.deliveryId, JSON.stringify(stop.payload ?? null), fetchedAt
        );
      }
    });
  }

  async getRunStops(runId: string): Promise<RunStop[]> {
    const rows = await this.db.getAllAsync<StopRow>(
      'SELECT * FROM run_stops WHERE run_id = ? ORDER BY delivery_id ASC',
      runId
    );
    return rows.map(mapStop);
  }

  async insertPhoto(photo: PhotoRecord): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO photos (client_id, delivery_id, local_uri, bytes, status, server_url, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_id) DO NOTHING`,
      photo.clientId, photo.deliveryId, photo.localUri, photo.bytes, photo.status, photo.serverUrl, photo.createdAt
    );
  }

  async updatePhoto(clientId: string, patch: Partial<PhotoRecord>): Promise<void> {
    const current = (await this.listPhotos()).find(photo => photo.clientId === clientId);
    if (!current) return;
    const next = { ...current, ...patch, clientId };
    await this.db.runAsync(
      `INSERT INTO photos (client_id, delivery_id, local_uri, bytes, status, server_url, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_id) DO UPDATE SET
         delivery_id = excluded.delivery_id,
         local_uri = excluded.local_uri,
         bytes = excluded.bytes,
         status = excluded.status,
         server_url = excluded.server_url,
         created_at = excluded.created_at`,
      next.clientId, next.deliveryId, next.localUri, next.bytes, next.status, next.serverUrl, next.createdAt
    );
  }

  async listPhotos(): Promise<PhotoRecord[]> {
    const rows = await this.db.getAllAsync<PhotoRow>('SELECT * FROM photos ORDER BY created_at ASC');
    return rows.map(mapPhoto);
  }

  async deletePhoto(clientId: string): Promise<void> {
    await this.db.runAsync('DELETE FROM photos WHERE client_id = ?', clientId);
  }

  async getMeta(key: string): Promise<string | null> {
    const row = await this.db.getFirstAsync<{ value: string }>('SELECT value FROM app_meta WHERE key = ?', key);
    return row?.value ?? null;
  }

  async setMeta(key: string, value: string | null): Promise<void> {
    if (value == null || value === '') {
      await this.db.runAsync('DELETE FROM app_meta WHERE key = ?', key);
      return;
    }
    await this.db.runAsync(
      `INSERT INTO app_meta (key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
      key, value
    );
  }

  private async insertOutbox(item: OutboxItem): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO outbox (client_id, kind, resource_id, payload, status, attempts, next_attempt_at, last_error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_id) DO UPDATE SET
         kind = excluded.kind,
         resource_id = excluded.resource_id,
         payload = excluded.payload,
         status = excluded.status,
         attempts = excluded.attempts,
         next_attempt_at = excluded.next_attempt_at,
         last_error = excluded.last_error,
         created_at = excluded.created_at`,
      item.clientId,
      item.kind,
      item.resourceId,
      JSON.stringify(item.payload ?? {}),
      item.status,
      item.attempts,
      item.nextAttemptAt,
      item.lastError,
      item.createdAt
    );
  }
}

let singleton: Promise<OfflineRepository> | null = null;

export function setRepositoryForTests(repo: OfflineRepository | null): void {
  singleton = repo ? Promise.resolve(repo) : null;
}

export async function getRepository(): Promise<OfflineRepository> {
  if (!singleton) {
    singleton = openSqliteRepository().catch(error => {
      singleton = null;
      throw error;
    });
  }
  return singleton;
}

export async function openSqliteRepository(): Promise<SqliteOfflineRepository> {
  const db = await SQLite.openDatabaseAsync(DATABASE_NAME) as unknown as SqlDatabase;
  const repo = new SqliteOfflineRepository(db);
  await repo.migrate();
  return repo;
}
