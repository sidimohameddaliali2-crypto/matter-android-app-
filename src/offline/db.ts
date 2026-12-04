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
  owner_key: string | null;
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
  owner_account: string | null;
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
  if (version < 2) {
    await db.withTransactionAsync(async () => {
      // Existing fixes have no attributable driver. Keep them local.
      await db.execAsync('ALTER TABLE gps_points ADD COLUMN owner_key TEXT');
      await db.execAsync('ALTER TABLE photos ADD COLUMN owner_account TEXT');
      await db.execAsync('CREATE INDEX idx_gps_owner_latest ON gps_points (owner_key, recorded_at, client_id)');
      await db.execAsync('PRAGMA user_version = 2');
    });
    version = 2;
  }
  if (version < 3) {
    await db.withTransactionAsync(async () => {
      await db.execAsync('CREATE INDEX IF NOT EXISTS idx_gps_owner_pending ON gps_points (owner_key, synced, recorded_at, client_id)');
      await db.execAsync('CREATE INDEX IF NOT EXISTS idx_photos_owner_pending ON photos (owner_account, status, created_at)');
      await db.execAsync(`CREATE INDEX IF NOT EXISTS idx_outbox_account ON outbox (json_extract(payload, '$.accountKey')) WHERE kind IN (${LEGACY_KIND_SQL})`);
      await db.execAsync('PRAGMA user_version = 3');
    });
  }
}

function asStatus(status: string): OutboxStatus {
  if (status === 'syncing' || status === 'synced' || status === 'failed' || status === 'pending') return status;
  return 'pending';
}

function mapGps(row: GpsRow): GpsPoint {
  return {
    clientId: row.client_id,
    ownerKey: row.owner_key,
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
  let payload: Record<string, unknown>;
  try {
    const parsed = JSON.parse(row.payload) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('Invalid payload');
    payload = parsed as Record<string, unknown>;
  } catch {
    throw new Error('Saved offline actions could not be read safely. Your original data was kept.');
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
    ownerAccount: row.owner_account,
    deliveryId: row.delivery_id,
    localUri: row.local_uri,
    bytes: row.bytes,
    status: row.status,
    serverUrl: row.server_url,
    createdAt: row.created_at,
  };
}

export class SqliteOfflineRepository implements OfflineRepository {
  private readonly db: SqlDatabase;
  private pending = Promise.resolve();

  constructor(private readonly connection: SqlDatabase) {
    // Expo's non-exclusive transaction covers the whole connection. Hold the
    // queue until it commits or rolls back so unrelated statements stay out.
    this.db = {
      execAsync: sql => this.serialize(() => connection.execAsync(sql)),
      runAsync: (sql, ...params) => this.serialize(() => connection.runAsync(sql, ...params)),
      getAllAsync: <T>(sql: string, ...params: Array<string | number | null>) =>
        this.serialize(() => connection.getAllAsync<T>(sql, ...params)),
      getFirstAsync: <T>(sql: string, ...params: Array<string | number | null>) =>
        this.serialize(() => connection.getFirstAsync<T>(sql, ...params)),
      withTransactionAsync: task => this.serialize(() => connection.withTransactionAsync(task)),
    };
  }

  private serialize<T>(operation: () => Promise<T>): Promise<T> {
    const result = this.pending.then(operation);
    this.pending = result.then(() => {}, () => {});
    return result;
  }

  async migrate(): Promise<void> {
    await this.serialize(() => migrateDatabase(this.connection));
  }

  async insertGpsPoint(point: GpsPoint): Promise<void> {
    await this.db.runAsync(
      `INSERT INTO gps_points (client_id, owner_key, run_id, lat, lng, accuracy, speed, heading, recorded_at, synced)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_id) DO NOTHING`,
      point.clientId, point.ownerKey, point.runId, point.lat, point.lng, point.accuracy, point.speed, point.heading, point.recordedAt, point.synced
    );
  }

  async getLatestGpsPoint(ownerKey: string, runId?: string): Promise<GpsPoint | null> {
    const filter = runId === undefined ? '' : ' AND run_id = ?';
    const row = await this.db.getFirstAsync<GpsRow>(
      'SELECT * FROM gps_points WHERE owner_key = ?' + filter + ' ORDER BY recorded_at DESC, client_id DESC LIMIT 1',
      ownerKey, ...(runId === undefined ? [] : [runId])
    );
    return row ? mapGps(row) : null;
  }

  async pruneSyncedGps(olderThanIso: string): Promise<number> {
    // On v1, synced=1 only acknowledged the live position. Preserve that
    // transport record alongside the other unattributed historical evidence.
    const result = await this.db.runAsync(
      'DELETE FROM gps_points WHERE owner_key IS NOT NULL AND synced = 1 AND recorded_at < ?',
      olderThanIso
    );
    return result.changes ?? 0;
  }

  async listPendingGps(ownerKey: string, limit: number): Promise<GpsPoint[]> {
    const rows = await this.db.getAllAsync<GpsRow>(
      'SELECT * FROM gps_points WHERE owner_key = ? AND synced = 0 ORDER BY recorded_at, client_id LIMIT ?',
      ownerKey, Math.max(1, Math.min(100, Math.floor(limit) || 1))
    );
    return rows.map(mapGps);
  }

  async countPendingGps(ownerKey: string): Promise<number> {
    const row = await this.db.getFirstAsync<{ total: number }>(
      'SELECT COUNT(*) AS total FROM gps_points WHERE owner_key = ? AND synced = 0', ownerKey
    );
    return Number(row?.total ?? 0);
  }

  async acknowledgeGps(ownerKey: string, clientIds: string[]): Promise<number> {
    const ids = [...new Set(clientIds.filter(id => typeof id === 'string').slice(0, 100))];
    if (!ids.length) return 0;
    const result = await this.db.runAsync(
      `UPDATE gps_points SET synced = 1 WHERE owner_key = ? AND synced = 0 AND client_id IN (${ids.map(() => '?').join(',')})`,
      ownerKey, ...ids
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
      const previous = await this.connection.getAllAsync<OutboxRow>(
        `SELECT * FROM outbox WHERE json_extract(payload, '$.accountKey') = ? AND kind IN (${LEGACY_KIND_SQL})`, accountKey);
      const existing = new Map(previous.map(row => [row.client_id, mapOutbox(row)]));
      const seen = new Set<string>();
      for (const row of rows) {
        if (seen.has(row.clientId)) throw new Error('Duplicate outbox client ID');
        seen.add(row.clientId);
        const before = existing.get(row.clientId);
        // New identities use INSERT so a conflicting identity in another
        // account can never be overwritten. Unchanged rows incur no write.
        if (!before || JSON.stringify(before) !== JSON.stringify(row)) {
          await this.insertOutbox(row, !!before, this.connection);
        }
      }
      for (const id of existing.keys()) {
        if (!seen.has(id)) await this.connection.runAsync('DELETE FROM outbox WHERE client_id = ?', id);
      }
    });
  }

  async hasAccountOutbox(): Promise<boolean> {
    const row = await this.db.getFirstAsync(
      `SELECT 1 FROM outbox WHERE kind IN (${LEGACY_KIND_SQL})
       AND json_type(payload, '$.accountKey') = 'text' LIMIT 1`
    );
    return row != null;
  }

  async listAccountOutboxKeys(): Promise<string[]> {
    const rows = await this.db.getAllAsync<{ account_key: unknown }>(
      `SELECT DISTINCT json_extract(payload, '$.accountKey') AS account_key FROM outbox WHERE kind IN (${LEGACY_KIND_SQL})`);
    if (rows.some(row => typeof row.account_key !== 'string' || !row.account_key)) {
      throw new Error('Saved photo ownership could not be checked. Original files were kept.');
    }
    return rows.map(row => row.account_key as string);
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
      await this.connection.runAsync('DELETE FROM run_stops WHERE run_id = ?', runId);
      for (const stop of stops) {
        await this.connection.runAsync(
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
      `INSERT INTO photos (client_id, owner_account, delivery_id, local_uri, bytes, status, server_url, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(client_id) DO NOTHING`,
      photo.clientId, photo.ownerAccount, photo.deliveryId, photo.localUri, photo.bytes, photo.status, photo.serverUrl, photo.createdAt
    );
  }

  async updatePhoto(clientId: string, patch: Partial<PhotoRecord>): Promise<void> {
    const current = await this.getPhoto(clientId);
    if (!current) return;
    const next = { ...current, ...patch, clientId };
    await this.db.runAsync(
      `UPDATE photos SET delivery_id = ?, local_uri = ?, bytes = ?, status = ?, server_url = ?, created_at = ?
       WHERE client_id = ?`,
      next.deliveryId, next.localUri, next.bytes, next.status, next.serverUrl, next.createdAt, clientId
    );
  }

  async getPhoto(clientId: string): Promise<PhotoRecord | null> {
    const row = await this.db.getFirstAsync<PhotoRow>('SELECT * FROM photos WHERE client_id = ?', clientId);
    return row ? mapPhoto(row) : null;
  }

  async getNextPendingPhoto(ownerAccount: string): Promise<PhotoRecord | null> {
    const row = await this.db.getFirstAsync<PhotoRow>(
      `SELECT * FROM photos WHERE owner_account = ? AND status IN ('pending', 'syncing')
       AND local_uri != '' AND (server_url IS NULL OR server_url = '') ORDER BY created_at, client_id LIMIT 1`, ownerAccount);
    return row ? mapPhoto(row) : null;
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

  private async insertOutbox(item: OutboxItem, updateExisting = true, db = this.db): Promise<void> {
    await db.runAsync(
      `INSERT INTO outbox (client_id, kind, resource_id, payload, status, attempts, next_attempt_at, last_error, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ${updateExisting ? `ON CONFLICT(client_id) DO UPDATE SET
         kind = excluded.kind,
         resource_id = excluded.resource_id,
         payload = excluded.payload,
         status = excluded.status,
         attempts = excluded.attempts,
         next_attempt_at = excluded.next_attempt_at,
         last_error = excluded.last_error,
         created_at = excluded.created_at` : ''}`,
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
