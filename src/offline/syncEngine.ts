import { readDriverSession, type DriverSession } from './driverSession';
import api from '../services/api';
import { backoffDelayMs, isRetryableSyncError } from './backoff';
import { getRepository } from './db';
import type { OfflineRepository } from './repository';
import type { GpsPoint, OutboxItem } from './types';
import { uploadNextPendingPhoto, type PhotoUploadOutcome } from './photoPipeline';
import { readFreeStorageBytes, MIN_FREE_STORAGE_BYTES } from './storageHealth';

export const GPS_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
const OUTBOX_BATCH = 20;
export const GPS_HISTORY_BATCH = 100;
export const GPS_HISTORY_BATCHES_PER_FLUSH = 3;
export const GPS_BACKLOG_WARNING_POINTS = 10_000;
const UNSUPPORTED_HISTORY_RETRY_MS = 15 * 60_000;

export type FlushOverrides = {
  repo?: OfflineRepository;
  now?: number;
  random?: () => number;
  getSession?: () => Promise<DriverSession | null>;
  putLocation?: (session: DriverSession, point: GpsPoint) => Promise<void>;
  postLocations?: (session: DriverSession, points: GpsPoint[]) => Promise<string[]>;
  send?: (item: OutboxItem) => Promise<void>;
  uploadNextPhoto?: () => Promise<PhotoUploadOutcome>;
};

export type FlushResult = {
  outboxSent: number;
  outboxFailed: number;
  gpsSent: boolean;
  gpsAcknowledged: number;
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
  const gpsAcknowledged = await syncGpsHistory(repo, now, random, overrides);
  const pruned = await repo.pruneSyncedGps(new Date(now - GPS_RETENTION_MS).toISOString());
  const photosUploaded = await drainPhotos(overrides.uploadNextPhoto);
  return { ...outbox, gpsSent, gpsAcknowledged, pruned, photosUploaded };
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
  const state = readState(await repo.getMeta(stateKey)) as {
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

function readState(raw: string | null): Record<string, unknown> {
  try {
    const parsed = JSON.parse(raw ?? '{}');
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {};
  } catch { return {}; }
}

async function syncGpsHistory(repo: OfflineRepository, now: number, random: () => number, overrides: FlushOverrides): Promise<number> {
  const getSession = overrides.getSession ?? readDriverSession;
  const session = await getSession();
  if (!session) return 0;
  const stateKey = 'gps_history:' + session.ownerKey;
  const state = readState(await repo.getMeta(stateKey));
  if (Number(state.nextAttemptAt || 0) > now) return 0;
  let acknowledged = 0;
  for (let batch = 0; batch < GPS_HISTORY_BATCHES_PER_FLUSH; batch += 1) {
    const points = await repo.listPendingGps(session.ownerKey, GPS_HISTORY_BATCH);
    if (!points.length) { await repo.setMeta(stateKey, null); break; }
    const current = await getSession();
    if (current?.ownerKey !== session.ownerKey || current.token !== session.token) break;
    try {
      const ids = await (overrides.postLocations ?? defaultPostLocations)(session, points);
      if (!Array.isArray(ids) || ids.some(id => typeof id !== 'string')) throw new Error('Invalid GPS history acknowledgement.');
      const sentIds = new Set(points.map(point => point.clientId));
      const accepted = [...new Set(ids.filter(id => sentIds.has(id)))];
      // The receipt belongs to the credentials used for this request. A later
      // login cannot claim these rows or cause another account to be pruned.
      acknowledged += await repo.acknowledgeGps(session.ownerKey, accepted);
      if (accepted.length < points.length) throw new Error('Some route points are still awaiting server confirmation.');
      await repo.setMeta(stateKey, null);
    } catch (error) {
      const status = (error as { response?: { status?: number }; status?: number })?.response?.status
        ?? (error as { status?: number })?.status;
      const unsupported = status === 404 || status === 405 || status === 501;
      const attempts = Number(state.attempts || 0) + 1;
      await repo.setMeta(stateKey, JSON.stringify({
        attempts,
        nextAttemptAt: now + (unsupported ? UNSUPPORTED_HISTORY_RETRY_MS : backoffDelayMs(attempts, random())),
        blocked: unsupported || (status != null && status >= 400 && status < 500 && ![401, 408, 429].includes(status)),
        message: unsupported ? 'The server needs the route-history update. Your route points are kept on this phone.'
          : error instanceof Error ? error.message : 'Route history could not sync.',
      }));
      break;
    }
  }
  return acknowledged;
}

export async function defaultPostLocations(session: DriverSession, points: GpsPoint[]): Promise<string[]> {
  const response = await api.post(`/drivers/${session.driverId}/locations`, { points: points.map(point => ({
    clientId: point.clientId, runId: point.runId, latitude: point.lat, longitude: point.lng,
    accuracy: point.accuracy, speed: point.speed, heading: point.heading, recordedAt: point.recordedAt,
  })) }, { headers: { Authorization: `Bearer ${session.token}` } });
  return response.data?.data?.acknowledgedClientIds;
}

export async function getGpsSyncStatus(repo?: OfflineRepository): Promise<{ pendingPoints: number; blocked: boolean; message: string | null }> {
  const session = await readDriverSession();
  if (!session) return { pendingPoints: 0, blocked: false, message: null };
  const store = repo ?? await getRepository();
  const [pendingPoints, raw, free, recordingError] = await Promise.all([
    store.countPendingGps(session.ownerKey), store.getMeta('gps_history:' + session.ownerKey),
    readFreeStorageBytes(), store.getMeta('gps_recording_error:' + session.ownerKey),
  ]);
  const state = readState(raw);
  if (recordingError) return { pendingPoints, blocked: true, message: recordingError };
  if (free != null && free < MIN_FREE_STORAGE_BYTES) return { pendingPoints, blocked: true,
    message: 'Phone storage is low. Sync your saved work and free space before continuing. Unsent evidence has not been deleted.' };
  if (state.blocked) return { pendingPoints, blocked: true, message: String(state.message || 'Route history needs attention. Your saved points are kept on this phone.') };
  if (pendingPoints >= GPS_BACKLOG_WARNING_POINTS) return { pendingPoints, blocked: false,
    message: 'A large route history is waiting to sync. Connect to the internet and keep Matter open until it is sent.' };
  return { pendingPoints, blocked: false, message: null };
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
    recordedAt: point.recordedAt,
    // Older servers read timestamp; both values are the same original fix.
    timestamp: point.recordedAt,
  }, { headers: { Authorization: `Bearer ${session.token}` } });
}

export async function enqueueWork(item: OutboxItem, repo?: OfflineRepository): Promise<{ item: OutboxItem; created: boolean }> {
  const store = repo ?? await getRepository();
  const result = await store.enqueueOutbox(item);
  if (result.created) scheduleFlush();
  return result;
}
