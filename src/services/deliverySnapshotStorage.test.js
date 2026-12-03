import AsyncStorage from '@react-native-async-storage/async-storage';
import { configureStore } from '@reduxjs/toolkit';
import reducer, { fetchDriverDeliveries } from '../store/deliveriesSlice';
import { driverService } from './driverService';
import { offlineSyncService as sync } from './offlineSyncService';
import { readDeliverySnapshot, saveDeliverySnapshot } from './deliverySnapshotStorage';
import { updateNetworkStatus } from './networkStatus';
import api from './api';
jest.mock('./driverService', () => ({ driverService: { getTodayDeliveries: jest.fn() } }));
jest.mock('./api', () => ({ post: jest.fn(), get: jest.fn(), put: jest.fn(), patch: jest.fn() }));
jest.mock('expo-file-system', () => ({ documentDirectory: 'file://documents/', deleteAsync: jest.fn() }));
const actor = 'driver-a';
const stops = [{ _id: 'food', status: 'assigned', type: 'Delivery' }, { _id: 'collection', status: 'assigned', type: 'Collection' }];
const store = () => configureStore({ reducer: { deliveries: reducer } });
beforeEach(async () => {
  jest.clearAllMocks();
  await AsyncStorage.clear(); await sync.configureAccount(actor);
  updateNetworkStatus(null);
  driverService.getTodayDeliveries.mockResolvedValue(stops);
});
afterEach(() => updateNetworkStatus(null));

test('cold offline start restores assigned stops and pending actions without a network request', async () => {
  await store().dispatch(fetchDriverDeliveries(actor)).unwrap();
  await sync.addToSyncQueue('food', 'completeDeliveryWithPhoto', { photo: { uri: 'file://saved.jpg' }, proof: {} });
  await sync.addToSyncQueue('collection', 'completeDelivery', { proof: { type: 'bag_collection' } });
  await sync.configureAccount(null); await sync.configureAccount(actor);
  driverService.getTodayDeliveries.mockClear();
  updateNetworkStatus({ isConnected: false });
  const restarted = store(); await restarted.dispatch(fetchDriverDeliveries(actor)).unwrap();
  const state = restarted.getState().deliveries;
  expect(state.dataSource).toBe('saved'); expect(state.savedAt).toBeTruthy();
  expect(state.deliveries.map(d => d.displayStatus)).toEqual(['delivered', 'pending']);
  expect(state.syncQueue).toHaveLength(2);
  expect(driverService.getTodayDeliveries).not.toHaveBeenCalled();
  expect((await readDeliverySnapshot(actor, sync.getSessionGeneration())).deliveries[0].status).toBe('assigned');
});

test('cached stops appear before an online refresh has finished', async () => {
  await store().dispatch(fetchDriverDeliveries(actor)).unwrap();
  let finish, started;
  const ready = new Promise(resolve => { started = resolve; });
  driverService.getTodayDeliveries.mockImplementationOnce(() => { started(); return new Promise(resolve => { finish = resolve; }); });
  const restarted = store(), request = restarted.dispatch(fetchDriverDeliveries(actor));
  await ready;
  expect(restarted.getState().deliveries.deliveries).toHaveLength(2);
  expect(restarted.getState().deliveries.dataSource).toBe('saved');
  finish([]); await request.unwrap();
  expect(restarted.getState().deliveries.deliveries).toEqual([]);
  expect(restarted.getState().deliveries.dataSource).toBe('live');
});

test('a late response cannot write or display another account route', async () => {
  let finish, started;
  const ready = new Promise(resolve => { started = resolve; });
  driverService.getTodayDeliveries.mockImplementationOnce(() => { started(); return new Promise(resolve => { finish = resolve; }); });
  const app = store(), request = app.dispatch(fetchDriverDeliveries(actor));
  await ready; await sync.configureAccount('driver-b'); app.dispatch({ type: 'session/reset' });
  finish(stops); await request;
  expect(app.getState().deliveries.deliveries).toEqual([]);
  expect(await readDeliverySnapshot('driver-b', sync.getSessionGeneration())).toBeNull();
  await sync.configureAccount(actor);
  expect(await readDeliverySnapshot(actor, sync.getSessionGeneration())).toBeNull();
});

test('disk failure keeps the previous readable snapshot and exposes a warning', async () => {
  await store().dispatch(fetchDriverDeliveries(actor)).unwrap();
  driverService.getTodayDeliveries.mockResolvedValue([{ _id: 'new', status: 'assigned' }]);
  AsyncStorage.setItem.mockRejectedValueOnce(new Error('disk full'));
  const online = store(); await online.dispatch(fetchDriverDeliveries(actor)).unwrap();
  expect(online.getState().deliveries.deliveries[0]._id).toBe('new');
  expect(online.getState().deliveries.cacheWarning).toMatch(/could not be saved/);
  updateNetworkStatus({ isConnected: false });
  const offline = store(); await offline.dispatch(fetchDriverDeliveries(actor)).unwrap();
  expect(offline.getState().deliveries.deliveries).toHaveLength(2);
});

test('authorization failures do not fall back to a saved route as a successful request', async () => {
  await store().dispatch(fetchDriverDeliveries(actor)).unwrap();
  driverService.getTodayDeliveries.mockRejectedValue({ response: { status: 403, data: { message: 'Revoked' } } });
  await expect(store().dispatch(fetchDriverDeliveries(actor)).unwrap()).rejects.toBe('Revoked');
});

test('oversized and foreign-account snapshots are rejected without deleting saved data', async () => {
  const session = sync.getSessionGeneration();
  await saveDeliverySnapshot(actor, stops, null, session);
  await expect(saveDeliverySnapshot(actor, [{ _id: 'huge', notes: 'x'.repeat(500001) }], null, session)).rejects.toThrow(/too large/);
  expect((await readDeliverySnapshot(actor, session)).deliveries).toEqual(stops);
  await AsyncStorage.setItem(`delivery_snapshot:v1:${actor}`, JSON.stringify({ version: 1, actorId: 'driver-b', savedAt: new Date().toISOString(), deliveries: stops }));
  await expect(readDeliverySnapshot(actor, session)).rejects.toThrow(/unreadable/);
  expect(await AsyncStorage.getItem(`delivery_snapshot:v1:${actor}`)).toBeTruthy();
});

test('an upload ACK survives offline cold start even before any fresh server list was fetched', async () => {
  await store().dispatch(fetchDriverDeliveries(actor)).unwrap();
  await sync.addToSyncQueue('food', 'completeDelivery', { proof: {} });
  api.post.mockResolvedValue({ data: { success: true } });
  await sync.processSyncQueue(); await sync.clearSyncedItems();
  expect(await sync.getSyncQueue()).toEqual([]);
  updateNetworkStatus({ isConnected: false });
  const restarted = store(); await restarted.dispatch(fetchDriverDeliveries(actor)).unwrap();
  expect(restarted.getState().deliveries.deliveries[0].displayStatus).toBe('delivered');
});

test('a GET begun before an ACK cannot put the stop back in pending', async () => {
  await store().dispatch(fetchDriverDeliveries(actor)).unwrap();
  let finish, started;
  const ready = new Promise(resolve => { started = resolve; });
  driverService.getTodayDeliveries.mockImplementationOnce(() => { started(); return new Promise(resolve => { finish = resolve; }); });
  const app = store(), request = app.dispatch(fetchDriverDeliveries(actor)); await ready;
  await sync.addToSyncQueue('food', 'completeDelivery', { proof: {} });
  api.post.mockResolvedValue({ data: { success: true } });
  await sync.processSyncQueue(); await sync.clearSyncedItems();
  finish(stops); await request.unwrap();
  expect(app.getState().deliveries.deliveries[0].displayStatus).toBe('delivered');
  expect(app.getState().deliveries.dataSource).toBe('saved');
});

test('failed ACK persistence retains the synced action and retries cleanup without another POST', async () => {
  await store().dispatch(fetchDriverDeliveries(actor)).unwrap();
  await sync.addToSyncQueue('food', 'completeDelivery', { proof: {} });
  api.post.mockResolvedValue({ data: { success: true } }); await sync.processSyncQueue();
  AsyncStorage.setItem.mockRejectedValueOnce(new Error('disk full'));
  await expect(sync.clearSyncedItems()).rejects.toThrow('disk full');
  expect((await sync.getSyncQueue())[0].status).toBe('synced');
  await sync.processSyncQueue(); await sync.clearSyncedItems();
  expect(api.post).toHaveBeenCalledTimes(1); expect(await sync.getSyncQueue()).toEqual([]);
  expect((await readDeliverySnapshot(actor, sync.getSessionGeneration())).deliveries[0].status).toBe('delivered');
});
