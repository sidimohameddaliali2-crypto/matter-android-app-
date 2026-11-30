import { readDriverSession, type DriverSession } from './driverSession';
import api from '../services/api';
import { backoffDelayMs, isRetryableSyncError } from './backoff';
import { getRepository } from './db';
import type { OfflineRepository } from './repository';
import type { GpsPoint, OutboxItem } from './types';
import { uploadNextPendingPhoto, type PhotoUploadOutcome } from './photoPipeline';

export const GPS_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const OUTBOX_BATCH = 20;

export type FlushOverrides = {
  repo?: OfflineRepository;
  now?: number;
  random?: () => number;
  getSession?: () => Promise<DriverSession | null>;
  putLocation?: (session: DriverSession, point: GpsPoint) => Promise<void>;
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
  const getSession = overrides.getSession ?? readDriverSession;
  const session = await getSession();
  if (!session) return false;
  const latest = await repo.getLatestGpsPoint(session.ownerKey);
  if (!latest) return false;

  const stateKey = 'gps_position:' + session.ownerKey;
  const state = JSON.parse(await repo.getMeta(stateKey) ?? '{}') as {
    finishedId?: string; attempts?: number; nextAttemptAt?: number;
  };
  if (state.finishedId === latest.clientId || (state.nextAttemptAt ?? 0) > now) return false;

  // A logout while the DB was being read must not dispatch queued work.
  const current = await getSession();
  if (current?.ownerKey !== session.ownerKey || current.token !== session.token) return false;
  try {
    await (overrides.putLocation ?? defaultPutLocation)(session, latest);
  } catch (error) {
    const failure = error as { retryable?: boolean; response?: { status?: number }; status?: number };
    const status = failure?.response?.status ?? failure?.status;
    if (status === 401 || status === 403 || isRetryableSyncError(failure)) {
      const attempts = (state.attempts ?? 0) + 1;
      await repo.setMeta(stateKey, JSON.stringify({ attempts, nextAttemptAt: now + backoffDelayMs(attempts, random()) }));
    } else {
      await repo.setMeta(stateKey, JSON.stringify({ finishedId: latest.clientId }));
    }
    return false;
  }
  // The live-position endpoint has no history acknowledgement. Remember this
  // dispatch across restarts, leaving every unacknowledged fix in the trail.
  await repo.setMeta(stateKey, JSON.stringify({ finishedId: latest.clientId }));
  return true;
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

export async function defaultPutLocation(session: DriverSession, point: GpsPoint): Promise<void> {
  await api.put(`/drivers/${session.driverId}/location`, {
    latitude: point.lat,
    longitude: point.lng,
    timestamp: point.recordedAt,
    clientId: point.clientId,
    ...(point.accuracy != null ? { accuracy: point.accuracy } : {}),
  }, { headers: { Authorization: `Bearer ${session.token}` } });
}

export async function enqueueWork(item: OutboxItem, repo?: OfflineRepository): Promise<{ item: OutboxItem; created: boolean }> {
  const store = repo ?? await getRepository();
  const result = await store.enqueueOutbox(item);
  if (result.created) scheduleFlush();
  return result;
}
