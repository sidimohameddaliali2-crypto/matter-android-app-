import AsyncStorage from '@react-native-async-storage/async-storage';
import { configureStore } from '@reduxjs/toolkit';
import api from './api';
import { deliveryService } from './deliveryService';
import { offlineSyncService as sync } from './offlineSyncService';
import { createActionSyncScheduler } from './actionSyncScheduler';
import { loadBagDraft, updateBagDraft } from './bagReturnDraft';
import { loadWorklist, saveWorklist, recentCollectionReceipts } from './worklistCache';
import * as worklistCache from './worklistCache';
import deliveriesReducer, { fetchDriverDeliveries, refreshDriverWorklist, returnBag, completeDelivery, WORKLIST_REQUEST_SUPERSEDED } from '../store/deliveriesSlice';
import { createOutboxQueueStorage } from '../offline/queueStorage';
import { MemoryOfflineRepository } from '../offline/memoryRepository';
import { bagAcquisition, returnEvidence } from '../utils/bagId';

jest.mock('./api', () => ({ __esModule: true, default: {
  get: jest.fn(), post: jest.fn(), put: jest.fn(), patch: jest.fn(), defaults: { baseURL: 'https://test.invalid/api' },
} }));
jest.mock('@react-native-community/netinfo', () => ({ __esModule: true, default: { addEventListener: jest.fn(() => () => {}) } }));
jest.mock('../utils/logger', () => ({ __esModule: true, default: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
const store = () => configureStore({ reducer: { deliveries: deliveriesReducer } });
const error = status => Object.assign(new Error(`HTTP ${status}`), { response: { status, data: { message: `HTTP ${status}` } } });
const evidence = { bagId: 'BAG-0042', eventId: 'original-scan', acquisition: { method: 'qr', scannedAt: '2026-12-04T02:10:00.000Z' }, notes: '', photoUrl: null };
const deferred = () => {
  let resolve;
  const promise = new Promise(done => { resolve = done; });
  return { promise, resolve };
};
beforeEach(async () => {
  jest.clearAllMocks();
  for (const mock of [api.get, api.post, api.put, api.patch]) mock.mockReset();
  await sync.configureAccount(null);
  await sync.adoptStorageAdapter(null);
  await AsyncStorage.clear();
  await sync.configureAccount('driver-a');
  await AsyncStorage.setItem('token', 'token-a');
});
afterEach(async () => { await sync.adoptStorageAdapter(null); jest.useRealTimers(); jest.restoreAllMocks(); });

test('online worklist cold-reopens offline with exact IDs and unfinished previous-day collections', async () => {
  const rows = [
    { _id: 'carry-over', user_id: '000012345678901234567890', type: 'Collection', scheduledTime: '2026-12-03T03:00:00+04:00', status: 'assigned' },
    { _id: 'today', user_id: 'opaque-id/2', type: 'Delivery', scheduledTime: new Date().toISOString(), status: 'assigned' },
  ];
  api.get.mockResolvedValue({ data: { deliveries: rows } });
  const original = store();
  await original.dispatch(fetchDriverDeliveries('driver-profile-a')).unwrap();
  api.get.mockRejectedValue(new Error('offline'));
  const reopened = store();
  const result = await reopened.dispatch(fetchDriverDeliveries('driver-profile-a')).unwrap();
  expect(result.deliveries.map(row => [row._id, row.user_id, row.scheduledTime])).toEqual(rows.map(row => [row._id, row.user_id, row.scheduledTime]));
  expect(result.worklistStatus).toMatchObject({ source: 'cache', stale: true });
});

async function seedLegacyNoBag(deliveryId, timestamp = '2026-12-04T02:10:00.000Z') {
  const entry = { id: 'legacy:' + deliveryId, operationId: 'mobile:legacy:' + deliveryId, deliveryId,
    action: 'completeDelivery', status: 'pending', retries: 0, timestamp,
    data: { stopType: 'Collection', noBagsAvailable: true, expectedScheduledTime: '2026-12-03T03:00:00Z',
      proof: { type: 'bag_collection', timestamp } } };
  await AsyncStorage.setItem('delivery_sync_queue:driver-a', JSON.stringify([entry]));
  return entry;
}

test('overlapping same-account refreshes keep the newer offline roster and exact pending evidence', async () => {
  await saveWorklist('driver-a', 'profile', [{ _id: 'kept-stop', type: 'Collection', status: 'assigned' }], {});
  const pending = await seedLegacyNoBag('kept-stop');
  api.get.mockRejectedValue(new Error('offline'));
  const s = store();
  const older = s.dispatch(fetchDriverDeliveries('profile'));
  const newer = s.dispatch(fetchDriverDeliveries('profile'));
  await expect(older.unwrap()).rejects.toMatchObject({ code: WORKLIST_REQUEST_SUPERSEDED });
  const restored = await newer.unwrap();
  expect(restored.worklistStatus.source).toBe('cache');
  expect(s.getState().deliveries.deliveries.map(item => item._id)).toEqual(['kept-stop']);
  expect(s.getState().deliveries.error).toBeNull();
  expect(await sync.getSyncQueue()).toEqual([pending]);
});

test.each(['response', 'permission error'])('a superseded in-flight %s cannot replace or invalidate the newer roster', async completion => {
  let resolveOld;
  let rejectOld;
  api.get.mockImplementationOnce(() => new Promise((resolve, reject) => { resolveOld = resolve; rejectOld = reject; }))
    .mockResolvedValue({ data: { deliveries: [{ _id: 'newer-stop', status: 'assigned' }] } });
  const s = store();
  const older = s.dispatch(fetchDriverDeliveries('profile'));
  while (!resolveOld) await Promise.resolve();
  await s.dispatch(fetchDriverDeliveries('profile')).unwrap();
  if (completion === 'response') resolveOld({ data: { deliveries: [{ _id: 'obsolete-stop', status: 'assigned' }] } });
  else rejectOld(error(403));
  await expect(older.unwrap()).rejects.toMatchObject({ code: WORKLIST_REQUEST_SUPERSEDED });
  expect(s.getState().deliveries.deliveries.map(item => item._id)).toEqual(['newer-stop']);
  expect(s.getState().deliveries.error).toBeNull();
  expect((await loadWorklist('driver-a', 'profile')).deliveries.map(item => item._id)).toEqual(['newer-stop']);
});

test('account switch still rejects the original request without exposing or saving its late response', async () => {
  await saveWorklist('driver-a', 'profile-a', [{ _id: 'original-cache', status: 'assigned' }], {});
  let resolveOld;
  api.get.mockImplementationOnce(() => new Promise(resolve => { resolveOld = resolve; }))
    .mockResolvedValue({ data: { deliveries: [{ _id: 'new-owner-stop', status: 'assigned' }] } });
  const s = store();
  const older = s.dispatch(fetchDriverDeliveries('profile-a'));
  while (!resolveOld) await Promise.resolve();
  await sync.configureAccount('driver-b');
  s.dispatch({ type: 'session/reset' });
  await s.dispatch(fetchDriverDeliveries('profile-b')).unwrap();
  resolveOld({ data: { deliveries: [{ _id: 'late-private-stop', status: 'assigned' }] } });
  await expect(older.unwrap()).rejects.toMatchObject({ code: 'WORKLIST_ACCOUNT_CHANGED' });
  expect(s.getState().deliveries.deliveries.map(item => item._id)).toEqual(['new-owner-stop']);
  expect((await loadWorklist('driver-a', 'profile-a')).deliveries.map(item => item._id)).toEqual(['original-cache']);
  expect((await loadWorklist('driver-b', 'profile-b')).deliveries.map(item => item._id)).toEqual(['new-owner-stop']);
});

test.each(['initial queue', 'revision', 'cache write', 'final queue', 'fallback queue', 'fallback cache'].flatMap(boundary =>
  ['account switch', 'newer request'].map(change => [boundary, change])
))('%s IO cannot restore, request or succeed after %s', async (boundary, change) => {
  await saveWorklist('driver-a', 'profile', [{ _id: 'private-cached-stop', status: 'assigned' }], {});
  if (boundary.startsWith('fallback')) api.get.mockRejectedValue(new Error('offline'));
  else api.get.mockResolvedValue({ data: { deliveries: [{ _id: 'server-stop', status: 'assigned' }] } });
  const started = deferred();
  const release = deferred();
  const [object, method, selectedCall] = {
    'initial queue': [sync, 'getSyncQueue', 1],
    revision: [worklistCache, 'worklistRevision', 1],
    'cache write': [worklistCache, 'saveWorklist', 1],
    'final queue': [sync, 'getSyncQueue', 2],
    'fallback queue': [sync, 'getSyncQueue', 2],
    'fallback cache': [worklistCache, 'loadWorklist', 2],
  }[boundary];
  const original = object[method].bind(object);
  let calls = 0;
  jest.spyOn(object, method).mockImplementation(async (...args) => {
    const pause = ++calls === selectedCall;
    const value = await original(...args);
    if (pause) { started.resolve(); await release.promise; }
    return value;
  });
  const actions = [];
  const s = configureStore({ reducer: { deliveries: deliveriesReducer }, middleware: getDefault =>
    getDefault().concat(() => next => action => { actions.push(action); return next(action); }),
  });
  const older = s.dispatch(fetchDriverDeliveries('profile'));
  await started.promise;
  if (change === 'account switch') {
    await sync.configureAccount('driver-b');
    // Deliberately delay session/reset: the thunk must itself fence IO, even
    // before the auth effect has reset the old request ID in Redux.
  } else await s.dispatch(fetchDriverDeliveries('profile')).unwrap();
  const afterChange = actions.length;
  const beforeRelease = s.getState().deliveries.deliveries;
  release.resolve();
  await expect(older.unwrap()).rejects.toMatchObject({ code: change === 'account switch'
    ? 'WORKLIST_ACCOUNT_CHANGED' : WORKLIST_REQUEST_SUPERSEDED });
  expect(actions.slice(afterChange).filter(action => [
    'deliveries/worklistRestored', fetchDriverDeliveries.fulfilled.type,
  ].includes(action.type))).toEqual([]);
  expect(s.getState().deliveries.deliveries).toEqual(beforeRelease);
  if (change === 'account switch' && ['initial queue', 'revision'].includes(boundary)) {
    expect(api.get).not.toHaveBeenCalled();
  }
  expect(await loadWorklist('driver-b', 'profile')).toBeNull();
});

test('the same driver profile under another signed-in owner cannot read the saved worklist', async () => {
  await saveWorklist('driver-a', 'profile', [{ _id: 'private-stop' }], {});
  await sync.configureAccount('driver-b');
  api.get.mockRejectedValue(new Error('offline'));
  const other = store();
  await other.dispatch(fetchDriverDeliveries('profile'));
  expect(other.getState().deliveries.deliveries).toEqual([]);
});

test('previous-day snapshot is visibly stale without discarding the server carry-over roster', async () => {
  const time = Date.parse('2026-12-03T19:59:00Z');
  await saveWorklist('driver-a', 'profile', [{ _id: 'carry', status: 'assigned', type: 'Collection' }], {}, time);
  const restored = await loadWorklist('driver-a', 'profile', time + 120000);
  expect(restored.deliveries).toHaveLength(1);
  expect(restored.worklistStatus).toMatchObject({ serviceDate: '2026-12-03', stale: true });
  expect(restored.worklistStatus.warning).toContain("confirm today's work");
});

test('an unavailable canonical worklist uses its saved carry-over jobs instead of a narrower date fallback', async () => {
  await saveWorklist('driver-a', 'profile', [{ _id: 'carry', status: 'assigned', type: 'Collection' }], {});
  api.get.mockRejectedValueOnce(error(503)).mockResolvedValue({ data: { deliveries: [] } });
  const result = await store().dispatch(fetchDriverDeliveries('profile')).unwrap();
  expect(api.get).toHaveBeenCalledTimes(1);
  expect(result.deliveries[0]._id).toBe('carry');
  expect(result.worklistStatus.source).toBe('cache');
});

test.each([401, 403])('current HTTP%s permission denial clears a previously restored cache view', async status => {
  await saveWorklist('driver-a', 'profile', [{ _id: 'private-stop' }], {});
  api.get.mockRejectedValue(error(status));
  const s = store();
  await s.dispatch(fetchDriverDeliveries('profile'));
  expect(s.getState().deliveries.deliveries).toEqual([]);
});

test('bag batch is durable before network and does not wait for an unreachable server', async () => {
  api.patch.mockImplementation(() => new Promise(() => {}));
  const s = store();
  const started = performance.now();
  for (let i = 1; i <= 20; i++) await s.dispatch(returnBag({ ...evidence, bagId: `BAG-${String(i).padStart(4, '0')}`, eventId: `scan-${i}`, background: true })).unwrap();
  const elapsed = performance.now() - started;
  expect(api.patch).not.toHaveBeenCalled();
  expect(await sync.getSyncQueue()).toHaveLength(20);
  expect(elapsed).toBeLessThan(1000);
  console.log(`20 local bag writes accepted in ${elapsed.toFixed(2)} ms; zero network waits.`);
});

test('storage failure sends nothing and never claims the collection was saved', async () => {
  AsyncStorage.setItem.mockRejectedValueOnce(new Error('disk full'));
  await expect(store().dispatch(returnBag({ ...evidence, background: true })).unwrap()).rejects.toContain('disk full');
  expect(api.patch).not.toHaveBeenCalled();
  expect(await sync.getSyncQueue()).toEqual([]);
});

test.each(['AsyncStorage', 'SQLite adapter'])('manual entry ID and clock survive %s restart and an ambiguous replay failure', async storage => {
  if (storage === 'SQLite adapter') await sync.adoptStorageAdapter(createOutboxQueueStorage(new MemoryOfflineRepository()));
  jest.useFakeTimers().setSystemTime(new Date('2026-12-04T08:00:00.000Z'));
  const original = returnEvidence(bagAcquisition('manual'));
  jest.setSystemTime(new Date('2026-12-04T08:01:00.000Z'));
  const saved = await store().dispatch(returnBag({ bagId: 'BAG_00523', ...original, background: true })).unwrap();
  api.patch.mockRejectedValueOnce(new Error('response lost')).mockResolvedValueOnce({ data: { success: true } });
  await sync.processSyncQueue();
  await sync.configureAccount(null);
  await sync.configureAccount('driver-a');
  jest.setSystemTime(new Date('2026-12-04T09:00:00.000Z'));
  await sync.processSyncQueue();
  expect(api.patch).toHaveBeenCalledTimes(2);
  for (const [path, payload] of api.patch.mock.calls) {
    expect(path).toBe('/bags/BAG-00523/return');
    expect(payload).toMatchObject({ ...original, bagId: 'BAG-00523' });
    expect(payload.acquisition.scannedAt).toBeUndefined();
  }
  const persisted = (await sync.getSyncQueue())[0];
  expect(persisted).toMatchObject({ id: saved.queueItem.id, status: 'synced', timestamp: '2026-12-04T08:01:00.000Z' });
  expect(persisted.data).toEqual(saved.queueItem.data);
});

test.each(['qr', 'manual'])('legacy %s replay preserves its known clock without changing saved payload evidence', async method => {
  jest.useFakeTimers().setSystemTime(new Date('2026-12-04T08:01:00.000Z'));
  const data = { bagId: 'BAG-00523', eventId: `old-${method}`, acquisition: method === 'qr'
    ? { method, scannedAt: '2026-12-04T08:00:00.000Z' } : { method } };
  const saved = await sync.addToSyncQueue(data.bagId, 'returnBag', data);
  await sync.configureAccount(null);
  await sync.configureAccount('driver-a');
  jest.setSystemTime(new Date('2026-12-04T09:00:00.000Z'));
  api.patch.mockResolvedValue({ data: { success: true } });
  await sync.processSyncQueue();
  expect(api.patch.mock.calls[0][1]).toMatchObject({ ...data,
    occurredAt: method === 'qr' ? data.acquisition.scannedAt : saved.timestamp,
    occurredAtSource: method === 'qr' ? 'qr_scan' : 'queue_submission' });
  expect((await sync.getSyncQueue())[0].data).toEqual(data);
});

test('a full disk before replay stops the sender without losing or transmitting the saved action', async () => {
  const saved = await sync.addToSyncQueue(evidence.bagId, 'returnBag', evidence);
  AsyncStorage.setItem.mockRejectedValueOnce(new Error('disk full'));
  await expect(sync.processSyncQueue({ automatic: true })).rejects.toThrow('disk full');
  expect(api.patch).not.toHaveBeenCalled();
  expect((await sync.getSyncQueue())[0]).toMatchObject({ id: saved.id, status: 'pending', data: evidence });
});

test('401 waits for successful original-owner login, then sends the original event once', async () => {
  await store().dispatch(returnBag({ ...evidence, background: true })).unwrap();
  api.patch.mockRejectedValueOnce(error(401)).mockResolvedValue({ data: { success: true } });
  await sync.processSyncQueue();
  expect((await sync.getSyncQueue())[0]).toMatchObject({ status: 'waiting_auth', data: { eventId: 'original-scan' } });
  await sync.configureAccount('driver-b');
  await sync.resumeAfterAuthentication('driver-b');
  await sync.processSyncQueue();
  expect(api.patch).toHaveBeenCalledTimes(1);
  await sync.configureAccount('driver-a');
  await AsyncStorage.setItem('token', 'fresh-token-a');
  await sync.resumeAfterAuthentication('driver-a');
  await sync.processSyncQueue();
  expect(api.patch).toHaveBeenCalledTimes(2);
  expect(api.patch.mock.calls[1][1]).toMatchObject(evidence);
  expect(api.patch.mock.calls[1][2].headers.Authorization).toBe('Bearer fresh-token-a');
  expect((await sync.getSyncQueue())[0].status).toBe('synced');
});

test('403 is held for correction and a new login does not replay it blindly', async () => {
  await store().dispatch(returnBag({ ...evidence, background: true })).unwrap();
  api.patch.mockRejectedValue(error(403));
  await sync.processSyncQueue();
  await sync.resumeAfterAuthentication('driver-a');
  await sync.processSyncQueue();
  expect(api.patch).toHaveBeenCalledTimes(1);
  expect((await sync.getSyncQueue())[0]).toMatchObject({ status: 'failed', retryable: false });
});

test('429 Retry-After is respected even by manual replay, while 500 recovers with the same operation', async () => {
  jest.useFakeTimers().setSystemTime(new Date('2026-12-04T02:00:00Z'));
  await sync.addToSyncQueue('delivery-a', 'completeDelivery', { status: 'delivered', proof: {} });
  const limited = error(429); limited.response.headers = { 'retry-after': '60' };
  api.post.mockRejectedValueOnce(limited).mockRejectedValueOnce(error(500)).mockResolvedValue({ data: { success: true } });
  await sync.processSyncQueue();
  await sync.processSyncQueue();
  expect(api.post).toHaveBeenCalledTimes(1);
  jest.advanceTimersByTime(60001);
  await sync.processSyncQueue({ automatic: true });
  jest.advanceTimersByTime(15000);
  await sync.processSyncQueue({ automatic: true });
  expect(api.post).toHaveBeenCalledTimes(3);
  expect(new Set(api.post.mock.calls.map(call => call[1].operationId)).size).toBe(1);
  expect((await sync.getSyncQueue())[0].status).toBe('synced');
});

test('changed evidence creates a separate event and preserves the first original proof', async () => {
  const first = await sync.addToSyncQueue('a', 'completeDelivery', { proof: { bagId: 'BAG_0042' } });
  const second = await sync.addToSyncQueue('a', 'completeDelivery', { proof: { bagId: 'BAG_0043' } });
  expect(second.operationId).not.toBe(first.operationId);
  expect((await sync.getSyncQueue()).map(item => item.data.proof.bagId)).toEqual(['BAG_0042', 'BAG_0043']);
});

test('reconnection automatically sends a SQLite-backed bag collection without visiting Deliveries', async () => {
  const repo = new MemoryOfflineRepository();
  await sync.adoptStorageAdapter(createOutboxQueueStorage(repo));
  let onNetwork;
  let scheduled;
  const publish = jest.fn();
  const scheduler = createActionSyncScheduler({
    publish, appState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    network: { addEventListener: cb => { onNetwork = cb; cb({ isConnected: false }); return () => {}; } },
    setTimer: cb => { scheduled = cb; return 1; }, clearTimer: () => { scheduled = null; },
  });
  try {
    await store().dispatch(returnBag({ ...evidence, background: true })).unwrap();
    expect(api.patch).not.toHaveBeenCalled();
    api.patch.mockResolvedValue({ data: { success: true } });
    onNetwork({ isConnected: true, isInternetReachable: true });
    expect(scheduled).toBeInstanceOf(Function);
    scheduled();
    await scheduler.run();
    expect(api.patch).toHaveBeenCalledTimes(1);
    expect(publish).toHaveBeenCalledWith(expect.objectContaining({ ownerId: 'driver-a', queue: [expect.objectContaining({ status: 'synced' })] }));
    expect(await sync.getSyncQueue()).toEqual([]);
  } finally { scheduler.dispose(); }
});

test('canonical Collection sends original capture, labels and time to /collect with one stable receipt ID', async () => {
  const proof = { timestamp: '2026-12-04T02:10:00Z', type: 'bag_collection', scannedBags: ['BAG_0042'],
    bagAcquisitions: [{ orderId: 'collection-a', bagId: 'BAG_0042', method: 'qr', scannedAt: '2026-12-04T02:10:00Z' }] };
  await store().dispatch(completeDelivery({ deliveryId: 'collection-a', stopType: 'Collection', expectedScheduledTime: '2026-12-03T03:00:00Z',
    proof, photoUrl: 'https://test.invalid/photo.jpg', background: true })).unwrap();
  api.post.mockResolvedValue({ data: { success: true, data: { status: 'collected' } } });
  await sync.processSyncQueue();
  expect(api.post).toHaveBeenCalledWith('/deliveries/collection-a/collect', expect.objectContaining({
    proof: expect.objectContaining(proof), eventId: expect.any(String), operationId: expect.any(String), occurredAt: proof.timestamp,
    expectedScheduledTime: '2026-12-03T03:00:00Z', bagIds: ['BAG_0042'],
  }), expect.anything());
  const payload = api.post.mock.calls[0][1];
  expect(payload.eventId).toBe(payload.operationId);
  expect((await sync.getSyncQueue())[0].confirmedStatus).toBe('collected');
});

test('a pre-upgrade no-bag attempt retries its original time and receipt without inventing a door photo', async () => {
  const timestamp = '2026-12-04T02:10:00.000Z';
  await seedLegacyNoBag('collection-a', timestamp);
  expect(api.post).not.toHaveBeenCalled();
  api.post.mockRejectedValueOnce(error(500)).mockResolvedValue({ data: { success: true, data: { delivery: { status: 'completed' } } } });
  await sync.processSyncQueue();
  await sync.processSyncQueue();
  expect(api.post).toHaveBeenCalledTimes(2);
  const payload = api.post.mock.calls[0][1];
  expect(payload).toMatchObject({ noBagsAvailable: true, occurredAt: timestamp, expectedScheduledTime: '2026-12-03T03:00:00Z',
    bagIds: [], scannedBags: [], bagAcquisitions: [], eventId: expect.any(String) });
  expect(payload.photoUrl).toBeUndefined();
  expect(payload.proof.cameraBinding).toBeUndefined();
  expect(api.post.mock.calls[1][1]).toEqual(payload);
  expect((await sync.getSyncQueue())[0]).toMatchObject({ status: 'synced', confirmedStatus: 'completed' });
});

test.each([
  { stopType: 'Task' }, { stopType: 'Delivery' },
  { stopType: 'Collection', proof: { scannedBags: ['BAG_0042'] } },
])('incompatible no-bag input is rejected before any local or server mutation: %j', async data => {
  await expect(store().dispatch(completeDelivery({ deliveryId: 'a', noBagsAvailable: true, background: true, ...data })).unwrap()).rejects.toMatch(/no-bag|No-bag/);
  expect(await sync.getSyncQueue()).toEqual([]);
  expect(api.post).not.toHaveBeenCalled();
});

test('unsubmitted bag scans survive reload under their original owner with their original event IDs', async () => {
  const draft = { id: evidence.bagId, eventId: evidence.eventId, acquisition: evidence.acquisition };
  await updateBagDraft('driver-a', rows => [...rows, draft]);
  expect(await loadBagDraft('driver-b')).toEqual([]);
  expect(await loadBagDraft('driver-a')).toEqual([draft]);
  await updateBagDraft('driver-a', rows => rows.filter(row => row.eventId !== draft.eventId));
  expect(await loadBagDraft('driver-a')).toEqual([]);
});

test('the last acknowledged stop event survives cleanup and offline restart', async () => {
  await saveWorklist('driver-a', 'profile', [{ _id: 'a', status: 'assigned' }], {});
  await sync.addToSyncQueue('a', 'updateStatus', { status: 'cancelled' });
  await sync.addToSyncQueue('a', 'updateStatus', { status: 'pending' });
  await sync.addToSyncQueue('a', 'completeDelivery', { status: 'delivered', proof: {} });
  api.patch.mockResolvedValue({ data: { success: true } });
  api.post.mockResolvedValue({ data: { success: true } });
  await sync.processSyncQueue();
  await sync.clearSyncedItems();
  expect(await sync.getSyncQueue()).toEqual([]);
  api.get.mockRejectedValue(new Error('offline'));
  const result = await store().dispatch(fetchDriverDeliveries('profile')).unwrap();
  expect(result.deliveries[0]).toMatchObject({ _id: 'a', status: 'delivered', displayStatus: 'delivered' });
  expect(api.patch.mock.calls.map(call => [call[0], call[1].status])).toEqual([
    ['/deliveries/a/status', 'cancelled'], ['/deliveries/a/status', 'pending'],
  ]);
  expect(api.put).not.toHaveBeenCalled();
});

test('a slow old worklist GET cannot erase a newer acknowledgement after queue cleanup', async () => {
  const assigned = { _id: 'a', status: 'assigned' };
  await saveWorklist('driver-a', 'profile', [assigned], {});
  let finishGet;
  api.get.mockImplementation(() => new Promise(resolve => { finishGet = resolve; }));
  const s = store();
  const fetch = s.dispatch(fetchDriverDeliveries('profile'));
  while (!finishGet) await Promise.resolve();
  await s.dispatch(completeDelivery({ deliveryId: 'a', proof: {}, background: true })).unwrap();
  api.post.mockResolvedValue({ data: { success: true } });
  await sync.processSyncQueue();
  await sync.clearSyncedItems();
  finishGet({ data: { deliveries: [assigned] } });
  await fetch.unwrap();
  expect(s.getState().deliveries.deliveries[0].status).toBe('delivered');
  expect((await loadWorklist('driver-a', 'profile')).deliveries[0].status).toBe('delivered');
});

test('a transient failure cannot send a later state change ahead of the same stop event', async () => {
  await sync.addToSyncQueue('a', 'updateStatus', { status: 'cancelled' });
  await sync.addToSyncQueue('a', 'updateStatus', { status: 'pending' });
  await sync.addToSyncQueue('b', 'updateStatus', { status: 'cancelled' });
  api.patch.mockRejectedValueOnce(error(500)).mockResolvedValue({ data: { success: true } });
  await sync.processSyncQueue();
  expect(api.patch.mock.calls.map(call => [call[0], call[1].status])).toEqual([
    ['/deliveries/a/status', 'cancelled'], ['/deliveries/b/status', 'cancelled'],
  ]);
  await sync.processSyncQueue();
  expect(api.patch.mock.calls.slice(2).map(call => call[1].status)).toEqual(['cancelled', 'pending']);
});

test('an old in-flight 401 cannot strand a freshly authenticated original driver', async () => {
  await sync.addToSyncQueue(evidence.bagId, 'returnBag', evidence);
  let rejectOld;
  api.patch.mockImplementationOnce(() => new Promise((resolve, reject) => { rejectOld = reject; }))
    .mockResolvedValue({ data: { success: true } });
  const oldFlight = sync.processSyncQueue();
  while (!rejectOld) await Promise.resolve();
  await sync.configureAccount(null);
  await AsyncStorage.setItem('token', 'new-token-a');
  await sync.configureAccount('driver-a');
  await sync.resumeAfterAuthentication('driver-a');
  rejectOld(error(401));
  await oldFlight;
  expect((await sync.getSyncQueue())[0].status).toBe('pending');
  await sync.processSyncQueue();
  expect(api.patch.mock.calls[1][2].headers.Authorization).toBe('Bearer new-token-a');
  expect((await sync.getSyncQueue())[0].status).toBe('synced');
});

test.each(['AsyncStorage', 'SQLite adapter'])('a lost server response and interrupted send preserve one event through %s restart', async storage => {
  if (storage === 'SQLite adapter') await sync.adoptStorageAdapter(createOutboxQueueStorage(new MemoryOfflineRepository()));
  const saved = await sync.addToSyncQueue(evidence.bagId, 'returnBag', evidence);
  const accepted = new Set();
  api.patch.mockImplementation(async (_url, payload) => {
    if (!accepted.has(payload.eventId)) {
      accepted.add(payload.eventId);
      throw new Error('connection lost after server commit');
    }
    return { data: { success: true, replayed: true } };
  });
  await sync.processSyncQueue();
  await sync.updateSyncItemStatus(saved.id, 'syncing');
  await sync.configureAccount(null);
  await sync.configureAccount('driver-a');
  await sync.processSyncQueue();
  expect(accepted.size).toBe(1);
  expect(api.patch.mock.calls.map(call => call[1].eventId)).toEqual(['original-scan', 'original-scan']);
  expect((await sync.getSyncQueue())[0]).toMatchObject({ id: saved.id, status: 'synced' });
});

test('a failed draft write preserves the prior accepted scans', async () => {
  const first = { id: evidence.bagId, eventId: evidence.eventId, acquisition: evidence.acquisition };
  await updateBagDraft('driver-a', () => [first]);
  AsyncStorage.setItem.mockRejectedValueOnce(new Error('disk full'));
  await expect(updateBagDraft('driver-a', rows => [...rows, { ...first, id: 'BAG-0043', eventId: 'second' }])).rejects.toThrow('disk full');
  expect(await loadBagDraft('driver-a')).toEqual([first]);
});


test.each(['async', 'outbox'])('retained multi-label review preserves the original pickup on the %s adapter', async adapter => {
  if (adapter === 'outbox') await sync.adoptStorageAdapter(createOutboxQueueStorage(new MemoryOfflineRepository()));
  const operationId = 'mobile:synthetic-pickup-action';
  const labels = ['BAG_0011', 'BAG_0012'];
  const timestamp = '2026-12-04T02:00:00Z';
  const proof = { type: 'bag_collection', scannedBags: labels, timestamp, bagAcquisitions: [
    { orderId: 'stop', bagId: labels[0], method: 'qr', scannedAt: timestamp },
    { orderId: 'stop', bagId: labels[1], method: 'manual', enteredAt: timestamp },
  ] };
  const input = { deliveryId: 'stop', stopType: 'Collection', operationId, proof, reportedQuantity: 3,
    incompleteIdentification: true, expectedScheduledTime: '2026-12-03T20:00:00Z', photoUrl: 'https://test.invalid/photo.jpg', background: true };
  await store().dispatch(completeDelivery(input)).unwrap();
  const receipt = { collectionOpen: true, bagExceptions: [], data: { delivery: { collectionDetails: { syncReview: { eventId: operationId } } } } };
  api.post.mockRejectedValueOnce(error(500)).mockRejectedValueOnce({ response: { status: 409, data: receipt } });
  await sync.processSyncQueue();
  await sync.processSyncQueue();
  await sync.processSyncQueue();
  expect(api.post).toHaveBeenCalledTimes(2);
  expect(api.post.mock.calls.map(([url]) => url)).toEqual(['/deliveries/stop/collect/v2', '/deliveries/stop/collect/v2']);
  const payload = api.post.mock.calls[0][1];
  expect(payload).toEqual(api.post.mock.calls[1][1]);
  expect(payload).toMatchObject({ operationId, eventId: operationId, proof, bagIds: labels, occurredAt: timestamp,
    reportedQuantity: 3, incompleteIdentification: true, expectedScheduledTime: input.expectedScheduledTime });
  expect((await sync.getSyncQueue())[0]).toMatchObject({ operationId, status: 'needs_review', retryable: false, reviewReceipt: receipt });
});

test('concurrent focus reads join one request and an invalidation during it schedules one more', async () => {
  let finish;
  api.get.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
    .mockResolvedValue({ data: { deliveries: [{ _id: 'new-assignment', status: 'assigned' }] } });
  const s = store();
  const active = s.dispatch(refreshDriverWorklist('profile'));
  while (!finish) await Promise.resolve();
  const joined = s.dispatch(refreshDriverWorklist('profile'));
  for (let i = 0; i < 12; i++) s.dispatch(refreshDriverWorklist('profile', true));
  expect(api.get).toHaveBeenCalledTimes(1);
  finish({ data: { deliveries: [] } });
  await Promise.all([active, joined]);
  expect(api.get).toHaveBeenCalledTimes(2);
  expect(s.getState().deliveries.deliveries[0]._id).toBe('new-assignment');
});


test.each(['async', 'outbox'])('server rollback holds quantity evidence until the v2 route returns on %s', async adapter => {
  if (adapter === 'outbox') await sync.adoptStorageAdapter(createOutboxQueueStorage(new MemoryOfflineRepository()));
  const operationId = 'mobile:original-stop';
  const proof = { type: 'bag_collection', timestamp: '2026-12-04T02:00:00Z', scannedBags: ['BAG_0012'] };
  await store().dispatch(completeDelivery({ deliveryId: 'stop', stopType: 'Collection', operationId, proof,
    photoUrl: 'https://test.invalid/proof.jpg', reportedQuantity: 1, incompleteIdentification: false, background: true })).unwrap();
  api.post.mockRejectedValueOnce(error(404));
  await sync.processSyncQueue();
  await sync.processSyncQueue({ automatic: true });
  expect(api.post).toHaveBeenCalledTimes(1);
  expect((await sync.getSyncQueue())[0]).toMatchObject({ status: 'failed', retryable: true, operationId, data: { proof, reportedQuantity: 1 } });
  await sync.clearSyncedItems();
  const details = { reportedQuantity: 1, bagIds: ['BAG-0012'], completionReceipt: { eventId: operationId, occurredAt: proof.timestamp } };
  api.post.mockResolvedValue({ data: { success: true, data: { delivery: { status: 'collected', collectionDetails: details } } } });
  await sync.processSyncQueue();
  expect(api.post.mock.calls.map(call => call[0])).toEqual(['/deliveries/stop/collect/v2', '/deliveries/stop/collect/v2']);
  expect(api.post.mock.calls[1][1]).toEqual(api.post.mock.calls[0][1]);
  await sync.clearSyncedItems();
  expect((await recentCollectionReceipts('driver-a'))[0].collectionDetails).toEqual(details);
});

const doorClock = '2026-12-04T02:02:00Z';
const doorTimestamp = '2026-12-04T02:03:00Z';
const doorPhoto = { uri:'file://synthetic/door.jpg', clientId:'original-door-image', orderId:'collection-a' };
const doorProof = { type:'bag_collection', timestamp:doorTimestamp, photoSource:'camera', photoCapturedAt:doorClock,
  cameraBinding:{ actorId:'driver-a', orderId:'collection-a', capturedAt:doorClock } };
const intervalProof = { type:'bag_collection', timestamp:doorTimestamp, photoSource:'camera',
  cameraCaptureInterval:{ orderId:'collection-a', actorId:'driver-a', startedAt:doorClock, finishedAt:doorTimestamp } };
const doorInput = { deliveryId:'collection-a', stopType:'Collection', noBagsAvailable:true, expectedScheduledTime:'2026-12-03T03:00:00Z',
  photo:doorPhoto, proof:doorProof, operationId:'mobile:original-door-visit', background:true };

test.each([
  { proof:{...intervalProof, cameraCaptureInterval:{...intervalProof.cameraCaptureInterval, actorId:'other-driver'}} },
  { proof:{...intervalProof, cameraCaptureInterval:{...intervalProof.cameraCaptureInterval, orderId:'other-stop'}} },
  { proof:{...intervalProof, cameraCaptureInterval:{...intervalProof.cameraCaptureInterval, startedAt:'2026-12-04T02:01:59Z'}} },
  { proof:{...intervalProof, photoCapturedAt:doorClock} }, { proof:{...intervalProof, timestamp:doorClock} },
  { proof:intervalProof, location:{lat:12,lng:20} },
  { photo:undefined }, { photo:{ ...doorPhoto, orderId:'other-stop' } },
  { photoUrl:'https://example.invalid/old.jpg' }, { proof:{...doorProof,photoSource:'upload'} },
  { proof:{...doorProof,cameraBinding:{...doorProof.cameraBinding,actorId:'driver-b'}} },
  { proof:{...doorProof,cameraBinding:{...doorProof.cameraBinding,capturedAt:doorTimestamp}} },
  { proof:{...doorProof,bagId:'BAG-0042'} },
])('a new no-bag event refuses missing or mismatched camera evidence: %j', async change => {
  await expect(store().dispatch(completeDelivery({...doorInput,...change})).unwrap()).rejects.toMatch(/no-bag/i);
  expect(await sync.getSyncQueue()).toEqual([]);
  expect(api.post).not.toHaveBeenCalled();
});

test.each([['async',doorProof], ['outbox',doorProof], ['outbox',intervalProof]])(
  'door evidence survives restart, unsupported API and a lost response on %s (%j)', async (adapter, proof) => {
  if (adapter === 'outbox') await sync.adoptStorageAdapter(createOutboxQueueStorage(new MemoryOfflineRepository()));
  const url = 'https://photos.example.invalid/door.jpg';
  const upload = jest.spyOn(deliveryService, 'uploadPhoto').mockResolvedValue(url);
  const { queueItem } = await store().dispatch(completeDelivery({...doorInput, proof})).unwrap();
  expect(upload).not.toHaveBeenCalled();
  await sync.configureAccount(null);
  await sync.configureAccount('driver-b');
  await sync.processSyncQueue();
  expect(upload).not.toHaveBeenCalled();
  await sync.configureAccount('driver-a');
  const acknowledged = { headers:{'x-matter-collection-contract':'3'}, data:{success:true,data:{delivery:{
    _id:'collection-a',status:'completed',collectionDetails:{collectedPhotoUrl:url,completionReceipt:{actor:'driver-a',eventId:queueItem.operationId,noBagsAvailable:true,
      ...(proof.cameraCaptureInterval && { occurredAt:proof.timestamp })}},
  }}}};
  const delivery = acknowledged.data.data.delivery;
  const details = delivery.collectionDetails;
  const invalid = [
    { ...delivery, _id:'other-stop' },
    ...[{actor:'other-driver'}, {eventId:'other-action'}, {noBagsAvailable:false},
      ...(proof.cameraCaptureInterval ? [{occurredAt:doorClock}] : [])].map(change => ({
      ...delivery, collectionDetails:{...details, completionReceipt:{...details.completionReceipt, ...change}},
    })),
    { ...delivery, collectionDetails:{...details,collectedPhotoUrl:'https://photos.example.invalid/other.jpg'} },
  ];
  api.post.mockRejectedValueOnce(error(404)).mockRejectedValueOnce(new Error('connection lost after commit'))
    .mockResolvedValueOnce({...acknowledged,headers:{}});
  for (const wrong of invalid) {
    api.post.mockResolvedValueOnce({...acknowledged,data:{success:true,data:{delivery:wrong}}});
  }
  api.post.mockResolvedValueOnce(acknowledged);
  for (let i=0; i<3+invalid.length; i++) {
    await sync.processSyncQueue();
    await sync.clearSyncedItems();
    expect((await sync.getSyncQueue())[0]).toMatchObject({id:queueItem.id,status:'failed',retryable:true,
      data:{photo:doorPhoto,photoUrl:url,proof,noBagPhotoContract:3}});
  }
  await sync.processSyncQueue();
  expect((await sync.getSyncQueue())[0]).toMatchObject({id:queueItem.id,status:'synced',confirmedStatus:'completed'});
  expect(upload).toHaveBeenCalledTimes(1);
  expect(upload).toHaveBeenCalledWith(doorPhoto,'token-a');
  const payload = api.post.mock.calls[0][1];
  expect(payload).toMatchObject({eventId:queueItem.operationId,operationId:queueItem.operationId,reportedQuantity:0,
    noBagsAvailable:true,photoClientId:doorPhoto.clientId,occurredAt:doorTimestamp,bagIds:[],proof:{...proof,photoUrl:url,images:[url]}});
  for (const [path, body] of api.post.mock.calls) {
    expect(path).toBe('/deliveries/collection-a/collect/v3');
    expect(body).toEqual(payload);
  }
});

test('a late v3 receipt after sign-out can only confirm the original account queue', async () => {
  const url = 'https://photos.example.invalid/delayed.jpg';
  jest.spyOn(deliveryService, 'uploadPhoto').mockResolvedValue(url);
  const { queueItem } = await store().dispatch(completeDelivery(doorInput)).unwrap();
  const sent = deferred();
  const reply = deferred();
  api.post.mockImplementationOnce(() => { sent.resolve(); return reply.promise; });
  const flight = sync.processSyncQueue();
  await sent.promise;
  await sync.configureAccount('driver-b');
  reply.resolve({
    headers: { 'x-matter-collection-contract': '3' },
    data: { success: true, data: { delivery: {
      _id: doorInput.deliveryId,
      status: 'completed',
      collectionDetails: {
        collectedPhotoUrl: url,
        completionReceipt: { eventId: queueItem.operationId, actor: 'driver-a', noBagsAvailable: true },
      },
    } } },
  });
  await flight;
  expect(await sync.getSyncQueue()).toEqual([]);
  await sync.configureAccount('driver-a');
  expect((await sync.getSyncQueue())[0]).toMatchObject({ id: queueItem.id, status: 'synced', confirmedStatus: 'completed' });
});

test('a completion whose response was lost is resent after an app restart with the original operation only', async () => {
  const repo = new MemoryOfflineRepository();
  await sync.adoptStorageAdapter(createOutboxQueueStorage(repo));
  const queued = await sync.addToSyncQueue('stop-a', 'completeDelivery', { status: 'delivered', proof: { bagId: 'BAG-0042' } });
  const lost = Object.assign(new Error('Network Error'), { code: 'ERR_NETWORK' });
  api.post.mockRejectedValueOnce(lost);
  await sync.processSyncQueue();
  expect(api.post).toHaveBeenCalledTimes(1);
  expect((await sync.getSyncQueue()).map(item => item.status)).not.toContain('synced');

  await sync.adoptStorageAdapter(null);
  await sync.configureAccount(null);
  await sync.configureAccount('driver-a');
  await sync.adoptStorageAdapter(createOutboxQueueStorage(repo));
  api.post.mockResolvedValue({ data: { success: true, delivery: { _id: 'stop-a', status: 'delivered' } } });
  await sync.processSyncQueue();

  expect(api.post).toHaveBeenCalledTimes(2);
  const sent = api.post.mock.calls.map(call => call[1].operationId);
  expect(sent).toEqual([queued.operationId, queued.operationId]);
  const rows = await sync.getSyncQueue();
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ operationId: queued.operationId, status: 'synced' });
  await sync.processSyncQueue();
  expect(api.post).toHaveBeenCalledTimes(2);
});
