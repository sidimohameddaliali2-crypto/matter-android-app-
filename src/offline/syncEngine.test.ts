import api from '../services/api';
import { MemoryOfflineRepository } from './memoryRepository';
import { defaultPutLocation, flush, resetSyncStateForTests, GPS_RETENTION_MS } from './syncEngine';
import type { GpsPoint, OutboxItem } from './types';

const now = Date.parse('2026-06-01T12:00:00.000Z');

function point(clientId: string, recordedAt: string, synced = 0): GpsPoint {
  return {
    ownerKey: 'owner-7',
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
    getSession: async () => null,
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
  const shared = { repo, now, random: () => 1, send, getSession: async () => null, uploadNextPhoto: async () => 'empty' as const };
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
  await flush({ repo, now, random: () => 1, send, getSession: async () => null, uploadNextPhoto: async () => 'empty' });
  const first = await repo.getOutbox('first');
  const second = await repo.getOutbox('second');
  expect(first?.status).toBe('pending');
  expect(first?.attempts).toBe(1);
  expect(Date.parse(first?.nextAttemptAt || '')).toBe(now + 5000);
  expect(second?.attempts).toBe(0);
  expect(send).toHaveBeenCalledTimes(1);
  await flush({ repo, now: now + 1000, random: () => 1, send, getSession: async () => null, uploadNextPhoto: async () => 'empty' });
  expect((await repo.getOutbox('first'))?.attempts).toBe(1);
  expect((await repo.getOutbox('second'))?.attempts).toBe(1);
  expect(send).toHaveBeenCalledTimes(2);
});

const driverA = { ownerKey: 'owner-7', driverId: 'driver-7', token: 'test-a' };
const driverB = { ownerKey: 'owner-8', driverId: 'driver-8', token: 'test-b' };

test('last-position updates preserve all unacknowledged history through pruning and restart', async () => {
  const repo = new MemoryOfflineRepository();
  const old = new Date(now - GPS_RETENTION_MS - 1000).toISOString();
  await repo.insertGpsPoint({ ...point('older', old), runId: 'earlier-run' });
  await repo.insertGpsPoint(point('latest', '2026-06-01T11:05:00.000Z'));
  await repo.insertGpsPoint(point('acknowledged', old, 1));
  const putLocation = jest.fn(async () => {});
  const options = { repo, now, putLocation, getSession: async () => driverA, uploadNextPhoto: async () => 'empty' as const };
  expect(await flush(options)).toMatchObject({ gpsSent: true, pruned: 1 });
  expect(putLocation).toHaveBeenCalledWith(driverA, expect.objectContaining({ clientId: 'latest' }));
  expect((await repo.getLatestGpsPoint(driverA.ownerKey, 'earlier-run'))?.synced).toBe(0);
  resetSyncStateForTests();
  expect(await flush({ ...options, now: now + 2 * GPS_RETENTION_MS })).toMatchObject({ gpsSent: false, pruned: 0 });
  expect(putLocation).toHaveBeenCalledTimes(1);
});

test('account switches leave other drivers and ownerless legacy evidence local', async () => {
  const repo = new MemoryOfflineRepository();
  await repo.insertGpsPoint(point('from-a', '2026-06-01T11:05:00.000Z'));
  await repo.insertGpsPoint({ ...point('legacy', '2026-06-01T11:06:00.000Z'), ownerKey: null });
  const putLocation = jest.fn(async () => {});
  const options = { repo, putLocation, uploadNextPhoto: async () => 'empty' as const };
  expect((await flush({...options, getSession: async () => driverB})).gpsSent).toBe(false);
  const switched = jest.fn().mockResolvedValueOnce(driverA).mockResolvedValueOnce(driverB);
  expect((await flush({...options, getSession: switched})).gpsSent).toBe(false);
  expect(putLocation).not.toHaveBeenCalled();
  expect((await flush({...options, getSession: async () => driverA})).gpsSent).toBe(true);
  expect(putLocation).toHaveBeenCalledWith(driverA, expect.objectContaining({ clientId: 'from-a' }));
});

test('rejected live GPS never deletes the historical fix or blocks the next driver', async () => {
  const repo = new MemoryOfflineRepository();
  await repo.insertGpsPoint(point('invalid-live', '2026-06-01T11:00:00.000Z'));
  await repo.insertGpsPoint({ ...point('other', '2026-06-01T12:00:00.000Z'), ownerKey: driverB.ownerKey });
  const putLocation = jest.fn().mockRejectedValueOnce({ status: 422 }).mockResolvedValue(undefined);
  const options = { repo, now: now + 2 * GPS_RETENTION_MS, putLocation, uploadNextPhoto: async () => 'empty' as const };
  expect((await flush({...options, getSession: async () => driverA})).gpsSent).toBe(false);
  expect((await flush({...options, getSession: async () => driverA})).gpsSent).toBe(false);
  expect((await repo.getLatestGpsPoint(driverA.ownerKey))?.synced).toBe(0);
  expect((await flush({...options, getSession: async () => driverB})).gpsSent).toBe(true);
  expect(putLocation).toHaveBeenCalledTimes(2);
});

test('an expired credential does not consume the last-position update', async () => {
  const repo = new MemoryOfflineRepository();
  await repo.insertGpsPoint(point('retry-on-login', new Date(now).toISOString()));
  const putLocation = jest.fn().mockRejectedValueOnce({ response: {status: 401} }).mockResolvedValue(undefined);
  const options = { repo, putLocation, random: () => 1, uploadNextPhoto: async () => 'empty' as const };
  expect((await flush({...options, now, getSession: async () => driverA})).gpsSent).toBe(false);
  const freshSession = {...driverA, token: 'test-new'};
  expect((await flush({...options, now: now + 5_000, getSession: async () => freshSession})).gpsSent).toBe(true);
  expect(putLocation).toHaveBeenLastCalledWith(freshSession, expect.objectContaining({clientId:'retry-on-login'}));
});

test('live GPS uses the captured account credentials for the HTTP request', async () => {
  const put = jest.spyOn(api, 'put').mockResolvedValue({});
  try {
    await defaultPutLocation(driverA, point('fix-a', new Date(now).toISOString()));
    expect(put).toHaveBeenCalledWith('/drivers/driver-7/location', { latitude: 25.1, longitude: 55.2, timestamp: new Date(now).toISOString() },
      {headers:{Authorization:'Bearer ' + driverA.token}});
  } finally {
    put.mockRestore();
  }
});
