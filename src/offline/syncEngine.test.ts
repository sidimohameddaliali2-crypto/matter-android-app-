import { MemoryOfflineRepository } from './memoryRepository';
import { flush, resetSyncStateForTests, GPS_RETENTION_MS } from './syncEngine';
import type { GpsPoint, OutboxItem } from './types';

const now = Date.parse('2026-06-01T12:00:00.000Z');

function point(clientId: string, recordedAt: string, synced = 0): GpsPoint {
  return {
    clientId,
    runId: 'run-1',
    lat: clientId === 'latest' ? 25.2 : 25.1,
    lng: 55.2,
    accuracy: 12,
    speed: 4,
    heading: 90,
    recordedAt,
    synced,
  };
}

function note(clientId: string, createdAt = '2026-06-01T11:00:00.000Z'): OutboxItem {
  return {
    clientId,
    kind: 'note',
    resourceId: 'stop-1',
    payload: { clientId },
    status: 'pending',
    attempts: 0,
    nextAttemptAt: null,
    lastError: null,
    createdAt,
  };
}

beforeEach(() => resetSyncStateForTests());

test('flush is single-flight', async () => {
  const repo = new MemoryOfflineRepository();
  await repo.enqueueOutbox(note('one'));
  let release: () => void = () => {};
  const gate = new Promise<void>(resolve => { release = resolve; });
  let calls = 0;
  const send = jest.fn(async () => {
    calls += 1;
    await gate;
  });
  const first = flush({
    repo,
    now,
    random: () => 1,
    send,
    getDriverId: async () => null,
    uploadNextPhoto: async () => 'empty',
  });
  const second = flush({ repo, now, send });
  expect(second).toBe(first);
  release();
  await first;
  expect(calls).toBe(1);
});

test('a non-retryable 4xx is marked failed and is not sent again', async () => {
  const repo = new MemoryOfflineRepository();
  await repo.enqueueOutbox(note('bad'));
  const send = jest.fn(async () => {
    throw Object.assign(new Error('rejected'), { response: { status: 422 } });
  });
  const shared = { repo, now, random: () => 1, send, getDriverId: async () => null, uploadNextPhoto: async () => 'empty' as const };
  await flush(shared);
  expect((await repo.getOutbox('bad'))?.status).toBe('failed');
  await flush(shared);
  expect(send).toHaveBeenCalledTimes(1);
});

test('retryable failures wait for backoff and a dead network stops the batch', async () => {
  const repo = new MemoryOfflineRepository();
  await repo.enqueueOutbox(note('first', '2026-06-01T10:00:00.000Z'));
  await repo.enqueueOutbox(note('second', '2026-06-01T10:01:00.000Z'));
  const send = jest.fn(async () => { throw new Error('offline'); });
  await flush({ repo, now, random: () => 1, send, getDriverId: async () => null, uploadNextPhoto: async () => 'empty' });
  const first = await repo.getOutbox('first');
  const second = await repo.getOutbox('second');
  expect(first?.status).toBe('pending');
  expect(first?.attempts).toBe(1);
  expect(Date.parse(first?.nextAttemptAt || '')).toBe(now + 5000);
  expect(second?.attempts).toBe(0);
  expect(send).toHaveBeenCalledTimes(1);
  await flush({ repo, now: now + 1000, random: () => 1, send, getDriverId: async () => null, uploadNextPhoto: async () => 'empty' });
  expect((await repo.getOutbox('first'))?.attempts).toBe(1);
  expect((await repo.getOutbox('second'))?.attempts).toBe(1);
  expect(send).toHaveBeenCalledTimes(2);
});

test('gps sync uploads only the newest point and prunes old synced points', async () => {
  const repo = new MemoryOfflineRepository();
  await repo.insertGpsPoint(point('older', '2026-06-01T11:00:00.000Z'));
  await repo.insertGpsPoint(point('latest', '2026-06-01T11:05:00.000Z'));
  await repo.insertGpsPoint(point('ancient', new Date(now - GPS_RETENTION_MS - 1000).toISOString(), 1));
  const putLocation = jest.fn(async () => {});
  const result = await flush({
    repo,
    now,
    random: () => 1,
    putLocation,
    getDriverId: async () => 'driver-7',
    uploadNextPhoto: async () => 'empty',
  });
  expect(putLocation).toHaveBeenCalledWith('driver-7', expect.objectContaining({
    clientId: 'latest',
    lat: 25.2,
    lng: 55.2,
  }));
  expect((await repo.getLatestGpsPoint('run-1'))?.clientId).toBe('latest');
  expect((await repo.listUnsyncedGps())).toHaveLength(0);
  const kept = await repo.getLatestGpsPoint('run-1');
  expect(kept?.synced).toBe(1);
  expect(result.gpsSent).toBe(true);
  expect(result.pruned).toBe(1);
});
