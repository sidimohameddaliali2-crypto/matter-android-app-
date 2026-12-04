import { MemoryOfflineRepository } from './memoryRepository';
import { backoffDelayMs, BACKOFF_BASE_MS, BACKOFF_CAP_MS, isRetryableSyncError } from './backoff';
import { isRetryableError } from '../services/offlineSyncService';
import { resolveFlag } from '../config/featureFlags';
import { readSentryDsn } from '../config/sentry';
import { createClientId, rfc4122v4 } from './uuid';
import { migrateDatabase, MIGRATION_V1, SqliteOfflineRepository, type SqlDatabase } from './db';
import type { OutboxItem } from './types';

// This suite checks DSN parsing, not the native crash reporter. SDK 8 starts
// a navigation cleanup timer at import; keep native telemetry outside this
// storage/config unit boundary. Metro and the APK still compile the real SDK.
jest.mock('@sentry/react-native', () => ({ init: jest.fn() }));

const item = (clientId: string, kind = 'note'): OutboxItem => ({
  clientId,
  kind,
  resourceId: 'res',
  payload: { hello: true },
  status: 'pending',
  attempts: 0,
  nextAttemptAt: null,
  lastError: null,
  createdAt: '2026-01-01T00:00:00.000Z',
});

test('prune removes synced points older than the cutoff and keeps the unsynced trail', async () => {
  const repo = new MemoryOfflineRepository();
  const old = '2026-01-01T00:00:00.000Z';
  await repo.insertGpsPoint({ clientId: 'legacy-live-ack', ownerKey: null, runId: 'v1', lat: 1, lng: 1, accuracy: 5, speed: null, heading: null, recordedAt: old, synced: 1 });
  await repo.insertGpsPoint({ clientId: 'old-synced', ownerKey: 'a', runId: 'r', lat: 1, lng: 1, accuracy: 5, speed: null, heading: null, recordedAt: old, synced: 1 });
  await repo.insertGpsPoint({ clientId: 'old-local', ownerKey: 'a', runId: 'old-run', lat: 1, lng: 1, accuracy: 5, speed: null, heading: null, recordedAt: old, synced: 2 });
  await repo.insertGpsPoint({ clientId: 'old-unsynced', ownerKey: 'a', runId: 'offline-run', lat: 1, lng: 1, accuracy: 5, speed: null, heading: null, recordedAt: old, synced: 0 });
  await repo.insertGpsPoint({ clientId: 'fresh', ownerKey: 'a', runId: 'r', lat: 1, lng: 1, accuracy: 5, speed: null, heading: null, recordedAt: '2026-06-01T00:00:00.000Z', synced: 1 });
  expect(await repo.pruneSyncedGps('2026-05-01T00:00:00.000Z')).toBe(1);
  expect((await repo.getLatestGpsPoint('a', 'old-run'))?.clientId).toBe('old-local');
  expect((await repo.getLatestGpsPoint('a', 'offline-run'))?.clientId).toBe('old-unsynced');
  expect((await repo.getLatestGpsPoint('a', 'r'))?.clientId).toBe('fresh');
});

test('memory repository dedupes outbox rows by client id', async () => {
  const repo = new MemoryOfflineRepository();
  const first = await repo.enqueueOutbox(item('same'));
  const second = await repo.enqueueOutbox({ ...item('same'), payload: { hello: false } });
  expect(first.created).toBe(true);
  expect(second.created).toBe(false);
  expect(second.item.payload).toEqual({ hello: true });
  expect(await repo.listReadyOutbox('2026-01-02T00:00:00.000Z', 10)).toHaveLength(1);
});

test('legacy queue kinds stay out of the new sync batch', async () => {
  const repo = new MemoryOfflineRepository();
  await repo.enqueueOutbox(item('legacy', 'completeDelivery'));
  await repo.enqueueOutbox(item('fresh', 'note'));
  const ready = await repo.listReadyOutbox('2026-01-02T00:00:00.000Z', 10);
  expect(ready.map(row => row.clientId)).toEqual(['fresh']);
});

test('backoff doubles from 5s and never passes 15 minutes', () => {
  expect(backoffDelayMs(1, 1)).toBe(BACKOFF_BASE_MS);
  expect(backoffDelayMs(1, 0)).toBe(BACKOFF_BASE_MS / 2);
  expect(backoffDelayMs(2, 1)).toBe(BACKOFF_BASE_MS * 2);
  expect(backoffDelayMs(3, 1)).toBe(BACKOFF_BASE_MS * 4);
  expect(backoffDelayMs(20, 1)).toBe(BACKOFF_CAP_MS);
  expect(backoffDelayMs(20, 0)).toBe(BACKOFF_CAP_MS / 2);
  expect(backoffDelayMs(8, 0.25)).toBeLessThanOrEqual(BACKOFF_CAP_MS);
});

test('retry classification matches the existing offline queue', () => {
  const samples = [
    undefined,
    {},
    { status: 408 },
    { status: 429 },
    { response: { status: 500 } },
    { response: { status: 422 } },
    { status: 401 },
    { retryable: false, status: 503 },
  ];
  for (const sample of samples) {
    expect(isRetryableSyncError(sample)).toBe(isRetryableError(sample));
  }
});

test('feature flag defaults on in dev and off in release unless set', () => {
  expect(resolveFlag(undefined, true, true)).toBe(true);
  expect(resolveFlag(undefined, false, true)).toBe(false);
  expect(resolveFlag('false', true, true)).toBe(false);
  expect(resolveFlag('true', false, true)).toBe(true);
});

test('sentry dsn comes from env or extra and trims empty values', () => {
  expect(readSentryDsn({})).toBe('');
  expect(readSentryDsn({ EXPO_PUBLIC_SENTRY_DSN: '  https://example.ingest.sentry.io/1  ' })).toBe('https://example.ingest.sentry.io/1');
});

test('client ids are uuid v4 from expo-crypto or the fallback helper', () => {
  expect(createClientId(() => 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee')).toBe('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee');
  const fallback = rfc4122v4(new Uint8Array(16).fill(7));
  expect(fallback).toBe('07070707-0707-4707-8707-070707070707');
  expect(createClientId()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
});

test('sqlite migration enables wal and creates the offline tables once', async () => {
  const execs: string[] = [];
  let version = 0;
  const db: SqlDatabase = {
    async execAsync(sql) {
      execs.push(sql);
      const match = /PRAGMA user_version = (\d+)/.exec(sql);
      if (match) version = Number(match[1]);
    },
    async runAsync() { return { changes: 0 }; },
    async getAllAsync() { return []; },
    async getFirstAsync(sql) {
      return sql.includes('user_version') ? { user_version: version } as never : null;
    },
    async withTransactionAsync(task) { await task(); },
  };
  await migrateDatabase(db);
  await migrateDatabase(db);
  expect(execs.some(sql => sql.includes('journal_mode = WAL'))).toBe(true);
  expect(execs.filter(sql => sql === MIGRATION_V1)).toHaveLength(1);
  expect(MIGRATION_V1).toContain('CREATE TABLE IF NOT EXISTS gps_points');
  expect(MIGRATION_V1).toContain('CREATE TABLE IF NOT EXISTS outbox');
  expect(MIGRATION_V1).toContain('CREATE TABLE IF NOT EXISTS run_stops');
  expect(MIGRATION_V1).toContain('CREATE TABLE IF NOT EXISTS photos');
  expect(version).toBe(3);
});


test('queue rollback cannot absorb concurrent recording writes or start a nested transaction', async () => {
  let releaseDelete!: () => void;
  let startDelete!: () => void;
  const reachedDelete = new Promise<void>(resolve => { startDelete = resolve; });
  const holdDelete = new Promise<void>(resolve => { releaseDelete = resolve; });
  let inTransaction = false;
  const db: SqlDatabase = {
    async execAsync() {},
    async getFirstAsync() { return null; },
    async getAllAsync() { return []; },
    async withTransactionAsync(task) {
      expect(inTransaction).toBe(false);
      inTransaction = true;
      try { await task(); } finally { inTransaction = false; }
    },
    async runAsync(sql) {
      if (sql.includes('INSERT INTO outbox')) {
        startDelete();
        await holdDelete;
        throw new Error('Queue write failed');
      } else if (sql.includes('INSERT INTO gps_points')) {
        expect(inTransaction).toBe(false);
      }
      return { changes: 1 };
    },
  };
  const repo = new SqliteOfflineRepository(db);
  const replace = repo.replaceAccountOutbox('delivery_sync_queue:a', [item('action', 'completeDelivery')]);
  const rejected = expect(replace).rejects.toThrow('Queue write failed');
  await reachedDelete;
  const recording = repo.insertGpsPoint({
    clientId: 'fix', ownerKey: 'a', runId: 'run', lat: 25, lng: 55, accuracy: 8,
    speed: null, heading: null, recordedAt: '2026-01-01T00:00:00.000Z', synced: 0,
  });
  const cache = repo.replaceRunStops('run', [], '2026-01-01T00:00:00.000Z');
  releaseDelete();
  await Promise.all([rejected, recording, cache]);
});
