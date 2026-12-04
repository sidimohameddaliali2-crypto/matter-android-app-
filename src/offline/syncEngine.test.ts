import api from '../services/api';
import { MemoryOfflineRepository } from './memoryRepository';
import { defaultPutLocation, defaultPostLocations, flush, resetSyncStateForTests, GPS_RETENTION_MS } from './syncEngine';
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

beforeEach(() => {
  resetSyncStateForTests();
  // Older-server scenarios are explicit. No test may use the deployed API.
  jest.spyOn(api, 'post').mockRejectedValue({ response: { status: 404 } });
});
afterEach(() => jest.restoreAllMocks());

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
    expect(put).toHaveBeenCalledWith('/drivers/driver-7/location', { latitude: 25.1, longitude: 55.2, recordedAt: new Date(now).toISOString(), timestamp: new Date(now).toISOString() },
      {headers:{Authorization:'Bearer ' + driverA.token}});
  } finally {
    put.mockRestore();
  }
});

test('a delayed live request sends the original fix clock instead of the retry clock', async () => {
  const original = '2026-06-01T05:01:00.000Z';
  const put = jest.spyOn(api, 'put').mockResolvedValue({data: {success: true, accepted: false}});
  jest.spyOn(Date, 'now').mockReturnValue(now + GPS_RETENTION_MS);
  await defaultPutLocation(driverA, point('offline-fix', original));
  expect(put).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({timestamp: original, recordedAt: original}), expect.any(Object));
});

test('history uploads are bounded and only individually acknowledged old points are pruned', async () => {
  const repo = new MemoryOfflineRepository();
  for (let i = 0; i < 350; i += 1) await repo.insertGpsPoint(point('fix-' + i, new Date(now - 2 * GPS_RETENTION_MS + i * 1000).toISOString()));
  const postLocations = jest.fn(async (_session, points: GpsPoint[]) => points.map(p => p.clientId));
  const first = await flush({ repo, now, getSession: async () => driverA, putLocation: async () => {}, postLocations, uploadNextPhoto: async () => 'empty' });
  expect(postLocations).toHaveBeenCalledTimes(3);
  expect(postLocations.mock.calls.map(call => call[1].length)).toEqual([100, 100, 100]);
  expect(first).toMatchObject({ gpsAcknowledged: 300, pruned: 300 });
  expect(await repo.countPendingGps(driverA.ownerKey)).toBe(50);
  const second = await flush({ repo, now, getSession: async () => driverA, putLocation: async () => {}, postLocations, uploadNextPhoto: async () => 'empty' });
  expect(second).toMatchObject({ gpsAcknowledged: 50, pruned: 50 });
});

test('partial and unrelated receipts retain all unacknowledged rows and back off through restart', async () => {
  const repo = new MemoryOfflineRepository();
  await repo.insertGpsPoint(point('one', new Date(now).toISOString()));
  await repo.insertGpsPoint(point('two', new Date(now + 1).toISOString()));
  const postLocations = jest.fn(async () => ['one', 'not-sent']);
  const options = { repo, now, random: () => 1, getSession: async () => driverA, putLocation: async () => {}, postLocations, uploadNextPhoto: async () => 'empty' as const };
  expect(await flush(options)).toMatchObject({ gpsAcknowledged: 1 });
  resetSyncStateForTests();
  await flush({ ...options, now: now + 1000 });
  expect(postLocations).toHaveBeenCalledTimes(1);
  expect((await repo.listPendingGps(driverA.ownerKey, 100)).map(p => p.clientId)).toEqual(['two']);
  postLocations.mockResolvedValue(['two']);
  expect(await flush({ ...options, now: now + 5000 })).toMatchObject({ gpsAcknowledged: 1 });
});

test('an old server cannot cause GPS deletion and is retried at most once per fifteen minutes', async () => {
  const repo = new MemoryOfflineRepository();
  await repo.insertGpsPoint(point('pending', new Date(now - 9 * GPS_RETENTION_MS).toISOString()));
  const postLocations = jest.fn(async () => { throw { response: { status: 404 } }; });
  const options = { repo, now, getSession: async () => driverA, putLocation: async () => {}, postLocations, uploadNextPhoto: async () => 'empty' as const };
  await flush(options);
  resetSyncStateForTests();
  await flush({ ...options, now: now + 60_000 });
  expect(postLocations).toHaveBeenCalledTimes(1);
  expect(await repo.countPendingGps(driverA.ownerKey)).toBe(1);
  expect(JSON.parse((await repo.getMeta('gps_history:' + driverA.ownerKey))!)).toMatchObject({ blocked: true, nextAttemptAt: now + 900_000 });
});

test('a reply after an account switch only acknowledges the original owner and request IDs', async () => {
  const repo = new MemoryOfflineRepository();
  await repo.insertGpsPoint(point('from-a', new Date(now).toISOString()));
  await repo.insertGpsPoint({ ...point('from-b', new Date(now).toISOString()), ownerKey: driverB.ownerKey });
  let current = driverA;
  await flush({ repo, now, getSession: async () => current, putLocation: async () => {}, uploadNextPhoto: async () => 'empty',
    postLocations: async (session, points) => {
      expect(session).toBe(driverA);
      expect(points.map(p => p.clientId)).toEqual(['from-a']);
      current = driverB;
      return ['from-a', 'from-b'];
    },
  });
  expect(await repo.countPendingGps(driverA.ownerKey)).toBe(0);
  expect(await repo.countPendingGps(driverB.ownerKey)).toBe(1);
});

test('history transport keeps original observation timestamps and original credentials', async () => {
  (api.post as jest.Mock).mockResolvedValue({ data: { success: true, data: { acknowledgedClientIds: ['gps-id'] } } });
  const fix = point('gps-id', '2026-06-01T09:12:00.000Z');
  await expect(defaultPostLocations(driverA, [fix])).resolves.toEqual(['gps-id']);
  expect(api.post).toHaveBeenCalledWith('/drivers/driver-7/locations', { points: [{
    clientId: 'gps-id', runId: fix.runId, latitude: fix.lat, longitude: fix.lng, accuracy: fix.accuracy,
    speed: fix.speed, heading: fix.heading, recordedAt: fix.recordedAt,
  }] }, { headers: { Authorization: 'Bearer test-a' } });
});
