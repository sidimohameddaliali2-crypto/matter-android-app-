import { shouldStoreGpsPoint } from '../offline/gpsFilter';
import { MemoryOfflineRepository } from '../offline/memoryRepository';
import { ingestLocations } from './gpsIngest';
import { RUN_LOCATION_OPTIONS } from './runTracking';

test('drops inaccurate fixes and stationary duplicates', () => {
  const first = { lat: 25, lng: 55, accuracy: 20, recordedAt: '2026-06-01T11:00:00.000Z' };
  expect(shouldStoreGpsPoint({ ...first, accuracy: 150 }, null)).toBe(false);
  expect(shouldStoreGpsPoint({ ...first, accuracy: 100 }, null)).toBe(true);
  expect(shouldStoreGpsPoint({ ...first, accuracy: null }, null)).toBe(true);
  expect(shouldStoreGpsPoint({ ...first, recordedAt: '2026-06-01T11:00:30.000Z' }, first)).toBe(false);
  expect(shouldStoreGpsPoint({ ...first, recordedAt: '2026-06-01T11:01:01.000Z' }, first)).toBe(true);
  expect(shouldStoreGpsPoint({ ...first, lat: 25.001, recordedAt: '2026-06-01T11:00:10.000Z' }, first)).toBe(true);
});

test('ingest writes kept points straight to the repository', async () => {
  const repo = new MemoryOfflineRepository();
  const ids = ['a', 'b', 'c'];
  const stored = await ingestLocations([
    { coords: { latitude: 25, longitude: 55, accuracy: 200 }, timestamp: Date.parse('2026-06-01T11:00:00.000Z') },
    { coords: { latitude: 25, longitude: 55, accuracy: 8, speed: 3, heading: 10 }, timestamp: Date.parse('2026-06-01T11:00:10.000Z') },
    { coords: { latitude: 25.00001, longitude: 55, accuracy: 8 }, timestamp: Date.parse('2026-06-01T11:00:20.000Z') },
  ], {runId: 'run-9', ownerKey: 'a', startedAt: Date.parse('2026-06-01T10:00:00Z')}, repo, () => ids.shift() || 'x');
  expect(stored).toBe(1);
  const latest = await repo.getLatestGpsPoint('a', 'run-9');
  expect(latest?.clientId).toBe('b');
  expect(latest?.accuracy).toBe(8);
});

test('background updates stay coarse enough for a full shift', () => {
  expect(RUN_LOCATION_OPTIONS).toEqual(expect.objectContaining({
    timeInterval: 20000,
    distanceInterval: 35,
    deferredUpdatesDistance: 100,
    deferredUpdatesInterval: 60000,
    pausesUpdatesAutomatically: true,
    showsBackgroundLocationIndicator: true,
    foregroundService: {
      notificationTitle: 'Run in progress',
      notificationBody: 'Matter is recording your route',
      killServiceOnDestroy: false,
    },
  }));
});
