import http from 'node:http';
import { File } from 'expo-file-system';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { configureStore } from '@reduxjs/toolkit';
import api from './api';
import { authService } from './authService';
import { deliveryService } from './deliveryService';
import { offlineSyncService as sync } from './offlineSyncService';
import { createActionSyncScheduler } from './actionSyncScheduler';
import deliveriesReducer, { fetchDriverDeliveries, completeDelivery, updateDeliveryStatus, returnBag } from '../store/deliveriesSlice';
import { bagAcquisition, returnEvidence } from '../utils/bagId';
import { createOutboxQueueStorage } from '../offline/queueStorage';
import { MemoryOfflineRepository } from '../offline/memoryRepository';
import { loopbackUrl, requestLoopback, loopbackAxiosAdapter, loopbackPhotoUpload } from '../testing/loopbackTransport';

jest.mock('../utils/logger', () => ({ __esModule: true, default: { log: jest.fn(), warn: jest.fn(), error: jest.fn() } }));
jest.mock('@react-native-community/netinfo', () => ({ __esModule: true, default: { addEventListener: jest.fn(() => () => {}) } }));

const supplied = process.env.MATTER_DRIVER_E2E_URL;
const base = supplied ? loopbackUrl(supplied).origin : null;
const integration = base ? describe : describe.skip;
const transportTest = base || process.env.MATTER_DRIVER_TRANSPORT_SMOKE === '1' ? test : test.skip;
const makeStore = () => configureStore({ reducer: { deliveries: deliveriesReducer } });
jest.mock('expo-file-system', () => ({ UploadType: { MULTIPART: 1 }, File: class {
  constructor(uri) { this.uri = uri; }
  upload() { throw new Error('Synthetic native photo transport must be provided.'); }
} }));
const fixture = async (path, body) => {
  const result = await requestLoopback(base + '/__fixture__/' + path, body === undefined ? {} : {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  if (result.status !== 200) throw new Error(`Fixture ${path}: HTTP ${result.status}`);
  return JSON.parse(result.text);
};

transportTest('the native transport bridge can send real loopback HTTP and rejects external destinations', async () => {
  for (const url of ['https://127.0.0.1', 'http://matterapp.online', 'http://127.0.0.1.example.invalid', 'http://user@localhost']) {
    expect(() => loopbackUrl(url)).toThrow('loopback');
  }
  const server = http.createServer((req, res) => { let body = ''; req.on('data', chunk => { body += chunk; }); req.on('end', () => res.end(body)); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const result = await requestLoopback(`http://127.0.0.1:${server.address().port}/echo`, { method: 'POST', body: '{"synthetic":true}' });
    expect(JSON.parse(result.text)).toEqual({ synthetic: true });
  } finally { await new Promise(resolve => server.close(resolve)); }
});

transportTest('the production photo uploader sends its stable ID and order through the native transport bridge', async () => {
  let received;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => { received = { body: Buffer.concat(chunks), headers: req.headers, path: req.url }; res.setHeader('Content-Type', 'application/json'); res.end('{"url":"https://photos.example.invalid/synthetic.jpg"}'); });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const prior = api.defaults.baseURL;
  const upload = jest.spyOn(File.prototype, 'upload').mockImplementation(loopbackPhotoUpload);
  api.defaults.baseURL = `http://127.0.0.1:${server.address().port}/api`;
  try {
    const result = await deliveryService.uploadPhoto({ uri: 'file://synthetic/proof.jpg', clientId: 'original-photo-id', orderId: 'original-order' }, 'synthetic-token');
    expect(result).toBe('https://photos.example.invalid/synthetic.jpg');
    expect(received.path).toBe('/api/upload/delivery-photo');
    expect(received.body.includes(Buffer.from([0xff, 0xd8, 0x00, 0x80, 0xff, 0xd9]))).toBe(true);
    expect(received.body.toString('latin1')).toContain('Content-Type: image/jpeg');
    expect(received.headers.authorization).toBe('Bearer synthetic-token');
    expect(received.body.toString('latin1')).toContain('name="clientId"\r\n\r\noriginal-photo-id');
    expect(received.body.toString('latin1')).toContain('name="orderId"\r\n\r\noriginal-order');
  } finally { upload.mockRestore(); api.defaults.baseURL = prior; await new Promise(resolve => server.close(resolve)); }
});

// Requires the disposable fixture in Matter Admin. This suite never discovers
// credentials, uses production addresses, or treats skipped tests as acceptance.
integration('Android action queue against real Express routes and disposable Mongo', () => {
  let info;
  let offline = false;
  let previousAdapter;
  let previousBase;
  beforeAll(() => { previousAdapter = api.defaults.adapter; previousBase = api.defaults.baseURL; });
  beforeEach(async () => {
    info = await fixture('reset', {});
    await sync.configureAccount(null);
    await sync.adoptStorageAdapter(null);
    await AsyncStorage.clear();
    await sync.configureAccount(info.driverA.id);
    await AsyncStorage.setItem('token', info.driverA.token);
    offline = false;
    api.defaults.baseURL = base + '/api';
    api.defaults.adapter = config => offline ? Promise.reject(Object.assign(new Error('Synthetic airplane mode'), { config })) : loopbackAxiosAdapter(config);
    jest.spyOn(File.prototype, 'upload').mockImplementation(loopbackPhotoUpload);
  });
  afterEach(async () => { jest.restoreAllMocks(); await sync.adoptStorageAdapter(null); });
  afterAll(() => { api.defaults.adapter = previousAdapter; api.defaults.baseURL = previousBase; });

  const collection = (label = info.bagId, withPhoto = false) => ({
    deliveryId: info.collection.id, stopType: 'Collection', expectedScheduledTime: info.collection.scheduledTime,
    ...(withPhoto ? { photo: { uri: 'file://synthetic/proof.jpg', clientId: 'photo:android-fixture-original', orderId: info.collection.id } }
      : { photoUrl: 'https://photos.example.invalid/fixture.jpg' }),
    proof: { timestamp: info.occurredAt, type: 'bag_collection', photoSource: 'camera', photoCapturedAt: info.occurredAt,
      cameraBinding: { orderId: info.collection.id, actorId: info.driverA.id, capturedAt: info.occurredAt },
      location: { lat: 25.1, lng: 55.2 }, handsetFix: { version: 1, observedAt: info.occurredAt, accuracyMetres: 10 },
      scannedBags: [label], bagAcquisitions: [{ orderId: info.collection.id, bagId: label, method: 'qr', scannedAt: info.occurredAt }] },
    background: true,
  });
  const stateRow = state => state.deliveries.find(row => row._id === info.collection.id);
  const assertOneCollection = state => {
    expect(stateRow(state)).toMatchObject({ status: 'collected', customerId: 'fixture-customer-0007',
      collectionDetails: { collectedAt: info.occurredAt }, proof: { photoCapturedAt: info.occurredAt } });
    expect(state.bags[0]).toMatchObject({ lifecycleState: 'collected', location: 'driver' });
    expect(state.bags[0].returnedAt).toBeUndefined();
    expect(state.bags[0].history.filter(row => row.eventType === 'collect')).toHaveLength(1);
    expect(stateRow(state).timeline.filter(row => row.status === 'collected')).toHaveLength(1);
  };

  test('cold restart restores the server carry-over roster, then reconnect syncs the saved collection automatically', async () => {
    await makeStore().dispatch(fetchDriverDeliveries(info.driverA.id)).unwrap();
    offline = true;
    await makeStore().dispatch(completeDelivery(collection())).unwrap();
    await sync.configureAccount(null);
    await sync.configureAccount(info.driverA.id);
    const reopened = makeStore();
    const cached = await reopened.dispatch(fetchDriverDeliveries(info.driverA.id)).unwrap();
    expect(cached.deliveries).toEqual(expect.arrayContaining([expect.objectContaining({ _id: info.collection.id, scheduledTime: info.collection.scheduledTime })]));
    expect(cached.worklistStatus).toMatchObject({ source: 'cache', stale: true });
    expect(stateRow(await fixture('state')).status).toBe('assigned');
    let networkChanged;
    const scheduler = createActionSyncScheduler({
      appState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
      network: { addEventListener: cb => { networkChanged = cb; cb({ isConnected: false }); return () => {}; } },
      publish: payload => reopened.dispatch({ type: 'deliveries/queueReconciled', payload }),
    });
    try {
      offline = false;
      networkChanged({ isConnected: true, isInternetReachable: true });
      await scheduler.run();
      assertOneCollection(await fixture('state'));
      expect(await sync.getSyncQueue()).toEqual([]);
      expect(reopened.getState().deliveries.deliveries.find(row => row._id === info.collection.id).status).toBe('collected');
    } finally { scheduler.dispose(); }
  }, 30000);

  test('expired auth waits safely, another driver cannot drain it, and real login resumes the original event', async () => {
    const saved = await makeStore().dispatch(completeDelivery(collection())).unwrap();
    await AsyncStorage.setItem('token', info.driverA.expiredToken);
    await sync.processSyncQueue();
    expect((await sync.getSyncQueue())[0]).toMatchObject({ status: 'waiting_auth', operationId: saved.queueItem.operationId });
    await sync.configureAccount(info.driverB.id);
    await AsyncStorage.setItem('token', info.driverB.token);
    await sync.processSyncQueue();
    expect(stateRow(await fixture('state')).status).toBe('assigned');
    const login = await authService.login(info.driverA.email, info.driverA.password);
    const credentials = login.data || login;
    await sync.configureAccount(info.driverA.id);
    await AsyncStorage.setItem('token', credentials.token);
    await sync.resumeAfterAuthentication(info.driverA.id);
    await sync.processSyncQueue();
    expect((await sync.getSyncQueue())[0]).toMatchObject({ status: 'synced', operationId: saved.queueItem.operationId });
    assertOneCollection(await fixture('state'));
  }, 30000);

  test.each(['AsyncStorage', 'SQLite adapter'])('lost upload and completion responses recover across %s restart without duplicating photo or custody', async storage => {
    if (storage === 'SQLite adapter') await sync.adoptStorageAdapter(createOutboxQueueStorage(new MemoryOfflineRepository()));
    const saved = await makeStore().dispatch(completeDelivery(collection(info.bagId, true))).unwrap();
    await fixture('fault', { method: 'POST', path: '/api/upload/delivery-photo', kind: 'drop-response' });
    await sync.processSyncQueue();
    expect((await sync.getSyncQueue())[0]).toMatchObject({ status: 'failed', retryable: true });
    expect((await fixture('state')).uploadedObjects).toBe(1);
    await fixture('fault', { method: 'POST', path: `/api/deliveries/${info.collection.id}/collect`, kind: 'drop-response' });
    await sync.processSyncQueue();
    const original = await fixture('state');
    assertOneCollection(original);
    expect(original.photoReceipts).toHaveLength(1);
    expect((await sync.getSyncQueue())[0].data.photoUrl).toBe(stateRow(original).proof.photoUrl);
    await sync.updateSyncItemStatus(saved.queueItem.id, 'syncing');
    await sync.configureAccount(null);
    await sync.configureAccount(info.driverA.id);
    await sync.processSyncQueue();
    const replayed = await fixture('state');
    assertOneCollection(replayed);
    expect(replayed.uploadedObjects).toBe(1);
    expect(stateRow(replayed).collectionDetails.completionReceipt).toEqual(stateRow(original).collectionDetails.completionReceipt);
    expect(stateRow(replayed).proof.receivedAt).toBe(stateRow(original).proof.receivedAt);
    expect((await sync.getSyncQueue())[0]).toMatchObject({ id: saved.queueItem.id, status: 'synced' });
    await sync.clearSyncedItems();
    expect(await sync.getSyncQueue()).toEqual([]);
  }, 30000);

  test('a held collection preserves original evidence and a corrected scan creates a separate event', async () => {
    const first = await makeStore().dispatch(completeDelivery(collection('BAG-99999'))).unwrap();
    await sync.processSyncQueue();
    const held = (await sync.getSyncQueue())[0];
    expect(held).toMatchObject({ status: 'needs_review', collectionOpen: true, retryable: false });
    const initialState = await fixture('state');
    expect(initialState.reviews).toHaveLength(1);
    expect(stateRow(initialState).status).toBe('assigned');
    await sync.processSyncQueue();
    expect((await fixture('state')).requests).toEqual(initialState.requests);
    const corrected = await makeStore().dispatch(completeDelivery(collection())).unwrap();
    expect(corrected.queueItem.operationId).not.toBe(first.queueItem.operationId);
    await sync.processSyncQueue();
    expect((await sync.getSyncQueue()).find(row => row.id === held.id)).toEqual(held);
    assertOneCollection(await fixture('state'));
  }, 30000);

  test('queued stop-status changes use the canonical PATCH route', async () => {
    await makeStore().dispatch(updateDeliveryStatus({ deliveryId: info.meal.id, status: 'cancelled',
      proof: { timestamp: info.occurredAt, failReason: 'location', note: 'Synthetic fixture' }, background: true })).unwrap();
    await sync.processSyncQueue();
    const state = await fixture('state');
    expect(state.deliveries.find(row => row._id === info.meal.id).status).toBe('cancelled');
    expect(state.requests).toContainEqual({ method: 'PATCH', path: `/api/deliveries/${info.meal.id}/status` });
    expect((await sync.getSyncQueue())[0].status).toBe('synced');
  }, 30000);

  test('a camera-backed no-bag action keeps the original upload and event across offline restart and replay', async () => {
    const capture = collection(undefined, true);
    const { scannedBags, bagAcquisitions, ...proof } = capture.proof;
    offline = true;
    const saved = await makeStore().dispatch(completeDelivery({ ...capture, proof, noBagsAvailable: true })).unwrap();
    await sync.configureAccount(null);
    await sync.configureAccount(info.driverA.id);
    expect((await sync.getSyncQueue())[0]).toMatchObject({ id: saved.queueItem.id, data: { photo: capture.photo, proof } });
    const path = `/api/deliveries/${info.collection.id}/collect/v3`;
    offline = false;
    await fixture('fault', { method: 'POST', path, kind: 'drop-response' });
    await sync.processSyncQueue();
    expect((await sync.getSyncQueue())[0]).toMatchObject({ status: 'failed', retryable: true });
    await sync.processSyncQueue();
    const state = await fixture('state');
    const visit = stateRow(state);
    expect(visit).toMatchObject({ status: 'completed', customerId: 'fixture-customer-0007',
      collectionDetails: { noBagsAvailable: true, collectedAt: null, reportedQuantity: 0,
        completionReceipt: { eventId: saved.queueItem.operationId, occurredAt: info.occurredAt } },
      proof: { photoSource: 'camera', photoCapturedAt: info.occurredAt } });
    expect(visit.collectionDetails.collectedPhotoUrl).toBe(visit.proof.photoUrl);
    expect(visit.timeline.filter(entry => entry.operationId === saved.queueItem.operationId)).toHaveLength(1);
    expect(state.bags[0].custodyVersion).toBe(1);
    expect(state.bags[0].history).toEqual([]);
    expect(state.uploadedObjects).toBe(1);
    expect((await sync.getSyncQueue())[0]).toMatchObject({ status: 'synced', confirmedStatus: 'completed' });
  }, 30000);

  test('standalone manual collection preserves its original entry clock after restart and a lost server response', async () => {
    const original = returnEvidence(bagAcquisition('manual'));
    offline = true;
    const saved = await makeStore().dispatch(returnBag({ bagId: 'BAG_00523', ...original, background: true })).unwrap();
    await sync.configureAccount(null);
    await sync.configureAccount(info.driverA.id);
    expect((await sync.getSyncQueue())[0]).toMatchObject({ id: saved.queueItem.id, data: original });
    const untouched = await fixture('state');
    expect(untouched.bags[0]).toMatchObject({ lifecycleState: 'with_customer', location: 'customer', custodyVersion: 1, history: [] });
    offline = false;
    await fixture('fault', { method: 'PATCH', path: '/api/bags/BAG-00523/return', kind: 'drop-response' });
    await sync.processSyncQueue();
    const first = await fixture('state');
    expect((await sync.getSyncQueue())[0]).toMatchObject({ status: 'failed', retryable: true });
    expect(first.bags[0]).toMatchObject({ lifecycleState: 'collected', location: 'driver', custodyVersion: 2,
      assignedTo: { driver: info.driverA.id } });
    expect(first.bags[0].history).toHaveLength(1);
    const event = first.bags[0].history[0];
    expect(event).toMatchObject({ eventType: 'collect', eventId: original.eventId, occurredAt: original.occurredAt,
      occurredAtSource: 'manual_entry', acquisition: 'manual', physicalScan: false });
    expect(event.scannedAt).toBeUndefined();
    expect(Date.parse(event.timestamp)).toBeGreaterThanOrEqual(Date.parse(original.occurredAt));
    await sync.configureAccount(null);
    await sync.configureAccount(info.driverA.id);
    await sync.processSyncQueue();
    const replayed = await fixture('state');
    expect(replayed.bags[0].history).toEqual(first.bags[0].history);
    expect(replayed.bags[0].custodyVersion).toBe(2);
    expect(replayed.bags[0].returnedAt).toBeUndefined();
    expect(stateRow(replayed)).toEqual(stateRow(untouched));
    expect(stateRow(replayed).bagReturnReceipts || []).toEqual([]);
    expect(replayed.reviews).toEqual([]);
    expect(replayed.uploadedObjects).toBe(0);
    expect((await sync.getSyncQueue())[0]).toMatchObject({ id: saved.queueItem.id, status: 'synced' });
  }, 30000);
});
