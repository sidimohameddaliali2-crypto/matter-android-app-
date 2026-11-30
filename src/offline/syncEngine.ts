import AsyncStorage from '@react-native-async-storage/async-storage';
import api from '../services/api';
import { backoffDelayMs, isRetryableSyncError } from './backoff';
import { getRepository } from './db';
import type { OfflineRepository } from './repository';
import type { GpsPoint, OutboxItem } from './types';
import { uploadNextPendingPhoto, type PhotoUploadOutcome } from './photoPipeline';

export const GPS_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const GPS_NEXT_KEY = 'gps_next_attempt_at';
const GPS_ATTEMPTS_KEY = 'gps_attempts';
const OUTBOX_BATCH = 20;

export type FlushOverrides = {
  repo?: OfflineRepository;
  now?: number;
  random?: () => number;
  getDriverId?: () => Promise<string | null>;
  putLocation?: (driverId: string, point: GpsPoint) => Promise<void>;
  send?: (item: OutboxItem) => Promise<void>;
  uploadNextPhoto?: () => Promise<PhotoUploadOutcome>;
};

export type FlushResult = {
  outboxSent: number;
  outboxFailed: number;
  gpsSent: boolean;
  photosUploaded: number;
  pruned: number;
};

let flight: Promise<FlushResult> | null = null;

export function resetSyncStateForTests(): void {
  flight = null;
}

export function flush(overrides: FlushOverrides = {}): Promise<FlushResult> {
  if (flight) return flight;
  const run = runFlush(overrides).finally(() => {
    if (flight === run) flight = null;
  });
  flight = run;
  return run;
}

export function scheduleFlush(): void {
  setTimeout(() => {
    void flush().catch(() => {});
  }, 0);
}

async function runFlush(overrides: FlushOverrides): Promise<FlushResult> {
  const repo = overrides.repo ?? await getRepository();
  const now = overrides.now ?? Date.now();
  const random = overrides.random ?? Math.random;
  const nowIso = new Date(now).toISOString();
  await repo.requeueStaleSyncing();
  const outbox = await processOutbox(repo, now, nowIso, random, overrides.send);
  const gpsSent = await syncLatestGps(repo, now, random, overrides);
  const pruned = await repo.pruneSyncedGps(new Date(now - GPS_RETENTION_MS).toISOString());
  const photosUploaded = await drainPhotos(overrides.uploadNextPhoto);
  return { ...outbox, gpsSent, pruned, photosUploaded };
}

async function processOutbox(
  repo: OfflineRepository,
  now: number,
  nowIso: string,
  random: () => number,
  send: FlushOverrides['send']
): Promise<{ outboxSent: number; outboxFailed: number }> {
  const ready = await repo.listReadyOutbox(nowIso, OUTBOX_BATCH);
  let outboxSent = 0;
  let outboxFailed = 0;
  for (const item of ready) {
    await repo.updateOutbox(item.clientId, { status: 'syncing' });
    try {
      await deliver(item, send);
      await repo.updateOutbox(item.clientId, { status: 'synced', lastError: null });
      outboxSent += 1;
    } catch (error) {
      const retryable = isRetryableSyncError(error as { retryable?: boolean; response?: { status?: number }; status?: number });
      const attempts = item.attempts + 1;
      const message = error instanceof Error ? error.message : 'Sync failed';
      outboxFailed += 1;
      if (!retryable) {
        await repo.updateOutbox(item.clientId, { status: 'failed', attempts, lastError: message, nextAttemptAt: null });
        continue;
      }
      await repo.updateOutbox(item.clientId, {
        status: 'pending',
        attempts,
        lastError: message,
        nextAttemptAt: new Date(now + backoffDelayMs(attempts, random())).toISOString(),
      });
      const status = (error as { response?: { status?: number }; status?: number })?.response?.status
        || (error as { status?: number })?.status;
      if (!status) break;
    }
  }
  return { outboxSent, outboxFailed };
}

async function deliver(item: OutboxItem, send: FlushOverrides['send']): Promise<void> {
  if (send) {
    await send(item);
    return;
  }
  throw Object.assign(new Error(`No sender registered for ${item.kind}`), { retryable: false });
}

async function syncLatestGps(repo: OfflineRepository, now: number, random: () => number, overrides: FlushOverrides): Promise<boolean> {
  const nextAt = await repo.getMeta(GPS_NEXT_KEY);
  if (nextAt && Date.parse(nextAt) > now) return false;
  const unsynced = await repo.listUnsyncedGps();
  if (!unsynced.length) return false;
  const getDriverId = overrides.getDriverId ?? resolveDriverId;
  const driverId = await getDriverId();
  if (!driverId) return false;
  const latest = unsynced[unsynced.length - 1];
  const older = unsynced.slice(0, -1);
  const putLocation = overrides.putLocation ?? defaultPutLocation;
  try {
    await putLocation(driverId, latest);
    if (older.length) await repo.markGpsSynced(older.map(point => point.clientId), 2);
    await repo.markGpsSynced([latest.clientId], 1);
    await repo.setMeta(GPS_ATTEMPTS_KEY, '0');
    await repo.setMeta(GPS_NEXT_KEY, null);
    return true;
  } catch (error) {
    const retryable = isRetryableSyncError(error as { retryable?: boolean; response?: { status?: number }; status?: number });
    if (!retryable) {
      await repo.markGpsSynced(unsynced.map(point => point.clientId), 2);
      await repo.setMeta('gps_last_error', error instanceof Error ? error.message : 'Location update was rejected');
      return false;
    }
    const attempts = Number(await repo.getMeta(GPS_ATTEMPTS_KEY) || '0') + 1;
    await repo.setMeta(GPS_ATTEMPTS_KEY, String(attempts));
    await repo.setMeta(GPS_NEXT_KEY, new Date(now + backoffDelayMs(attempts, random())).toISOString());
    return false;
  }
}

async function drainPhotos(uploadNextPhoto: FlushOverrides['uploadNextPhoto']): Promise<number> {
  const upload = uploadNextPhoto ?? (() => uploadNextPendingPhoto());
  let uploaded = 0;
  for (;;) {
    const outcome = await upload();
    if (outcome !== 'uploaded') break;
    uploaded += 1;
  }
  return uploaded;
}

export async function resolveDriverId(): Promise<string | null> {
  try {
    const raw = await AsyncStorage.getItem('authSession');
    if (!raw) return null;
    const session = JSON.parse(raw) as { driverProfile?: { id?: string }; user?: { id?: string; _id?: string } };
    const id = session.driverProfile?.id || session.user?.id || session.user?._id;
    return id ? String(id) : null;
  } catch {
    return null;
  }
}

export async function defaultPutLocation(driverId: string, point: GpsPoint): Promise<void> {
  await api.put(`/drivers/${driverId}/location`, {
    latitude: point.lat,
    longitude: point.lng,
    timestamp: point.recordedAt,
    clientId: point.clientId,
    ...(point.accuracy != null ? { accuracy: point.accuracy } : {}),
  });
}

export async function enqueueWork(item: OutboxItem, repo?: OfflineRepository): Promise<{ item: OutboxItem; created: boolean }> {
  const store = repo ?? await getRepository();
  const result = await store.enqueueOutbox(item);
  if (result.created) scheduleFlush();
  return result;
}
