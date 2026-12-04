import AsyncStorage from '@react-native-async-storage/async-storage';
import fixture from '../screens/__fixtures__/routeDirections.json';
import {
  beginRouteRequest, finishRouteRequest, readRouteDirections, saveRouteDirections,
  validDirections, routeWorklistKey, routeContextKey, dubaiServiceDate,
} from './routeDirections';

const stop = (id, latitude = 25.2) => ({
  delivery: { _id: id, scheduledTime: '2026-12-04T01:00:00.000Z', routeOrder: id === 'a' ? 0 : 1 },
  coords: { latitude, longitude: 55.3 },
});
const owner = JSON.stringify(['account', 'driver']);
const key = routeContextKey(routeWorklistKey(owner, '2026-12-04', [stop('a'), stop('b')]), 'run');
const position = { latitude: 25.2, longitude: 55.3 };

beforeEach(async () => { await AsyncStorage.clear(); jest.clearAllMocks(); });

test('saved directions require exact owner, service date, run, stop order, pin and schedule identity', async () => {
  await saveRouteDirections(key, fixture, 1000);
  expect((await readRouteDirections(key, 2000)).directions).toEqual(fixture);
  const alternatives = [
    routeContextKey(routeWorklistKey('another-owner', '2026-12-04', [stop('a'), stop('b')]), 'run'),
    routeContextKey(routeWorklistKey(owner, '2026-12-05', [stop('a'), stop('b')]), 'run'),
    routeContextKey(routeWorklistKey(owner, '2026-12-04', [stop('a'), stop('b')]), 'other-run'),
    routeContextKey(routeWorklistKey(owner, '2026-12-04', [stop('b'), stop('a')]), 'run'),
    routeContextKey(routeWorklistKey(owner, '2026-12-04', [stop('a', 25.21), stop('b')]), 'run'),
    routeContextKey(routeWorklistKey(owner, '2026-12-04', [stop('b')]), 'run'),
    routeContextKey(routeWorklistKey(owner, '2026-12-04', [
      { ...stop('a'), delivery: { ...stop('a').delivery, scheduledTime: '2026-12-04T02:00:00.000Z' } }, stop('b'),
    ]), 'run'),
  ];
  for (const other of alternatives) expect(await readRouteDirections(other, 2000)).toBeNull();
});

test('directions cache rejects corruption, stale/future receipts and incomplete response shapes', async () => {
  await saveRouteDirections(key, fixture, 1000);
  expect(await readRouteDirections(key, 999)).toBeNull();
  expect(await readRouteDirections(key, 1000 + 24 * 60 * 60 * 1000 + 1)).toBeNull();
  await AsyncStorage.setItem('matter.route-directions.v1', 'broken json');
  expect(await readRouteDirections(key, 2000)).toBeNull();
  const incomplete = { ...fixture, legs: [{ ...fixture.legs[0], steps: null }] };
  expect(validDirections(incomplete)).toBe(false);
  expect(await saveRouteDirections(key, incomplete)).toBe(false);
  expect(validDirections({ ...fixture, polyline: [{ latitude: NaN, longitude: 0 }, fixture.polyline[0]] })).toBe(false);
});

test('persistent cache is bounded to the last successful leg', async () => {
  await Promise.all([saveRouteDirections('old', fixture, 1000), saveRouteDirections('new', fixture, 2000)]);
  expect(await readRouteDirections('old', 3000)).toBeNull();
  expect((await readRouteDirections('new', 3000)).savedAt).toBe(2000);
  expect(await AsyncStorage.getAllKeys()).toEqual(['matter.route-directions.v1']);
});

test('pending request cannot be duplicated by movement or an explicit retry', () => {
  const pending = beginRouteRequest(null, key, position, 1000);
  expect(beginRouteRequest(pending, key, { ...position, latitude: 26 }, 100000)).toBeNull();
  expect(beginRouteRequest(pending, key, position, 100000, true)).toBeNull();
});

test('offline backoff bounds requests, movement cannot bypass it and a manual retry can', () => {
  let previous = null;
  let now = 1000;
  for (const interval of [30000, 60000, 120000, 240000, 300000, 300000]) {
    previous = beginRouteRequest(previous, key, position, now);
    finishRouteRequest(previous, new Error('offline'), now);
    expect(previous.retryAt).toBe(now + interval);
    expect(beginRouteRequest(previous, key, { ...position, latitude: 26 }, now + interval - 1)).toBeNull();
    expect(beginRouteRequest(previous, key, position, now + 1, true)).not.toBeNull();
    now += interval;
  }
  const success = beginRouteRequest(previous, key, position, now);
  finishRouteRequest(success, null, now);
  expect(success.failures).toBe(0);
});

test('permission and validation rejection do not retry automatically', () => {
  const request = beginRouteRequest(null, key, position, 1000);
  finishRouteRequest(request, { response: { status: 403 } }, 2000);
  expect(beginRouteRequest(request, key, position, 100000000)).toBeNull();
  expect(beginRouteRequest(request, key, position, 100000000, true)).not.toBeNull();
});

test('service day uses Dubai midnight independently of the phone timezone', () => {
  expect(dubaiServiceDate(Date.parse('2026-12-03T19:59:59Z'))).toBe('2026-12-03');
  expect(dubaiServiceDate(Date.parse('2026-12-03T20:00:00Z'))).toBe('2026-12-04');
});
