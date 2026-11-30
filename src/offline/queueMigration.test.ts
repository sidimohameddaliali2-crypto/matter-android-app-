import AsyncStorage from '@react-native-async-storage/async-storage';
import api from '../services/api';
import { deliveryService } from '../services/deliveryService';
import { offlineSyncService } from '../services/offlineSyncService';
import { initializeActionQueue } from './installOffline';
import { MemoryOfflineRepository } from './memoryRepository';
import { createOutboxQueueStorage } from './queueStorage';

beforeEach(async () => {
  await offlineSyncService.adoptStorageAdapter(null);
  await offlineSyncService.configureAccount(null);
  await AsyncStorage.clear();
});

afterEach(async () => {
  await offlineSyncService.adoptStorageAdapter(null);
});

test('copies an AsyncStorage queue into the outbox once and then removes it', async () => {
  await offlineSyncService.configureAccount('driver-9');
  const item = await offlineSyncService.addToSyncQueue('del-1', 'completeDelivery', { note: 'keep' });
  const repo = new MemoryOfflineRepository();
  const adapter = createOutboxQueueStorage(repo);
  const first = await offlineSyncService.adoptStorageAdapter(adapter);
  expect(first.migratedKeys).toEqual(['delivery_sync_queue:driver-9']);
  expect(await AsyncStorage.getItem('delivery_sync_queue:driver-9')).toBeNull();
  expect(await AsyncStorage.getItem('offline_queue_migrated:delivery_sync_queue:driver-9')).toBe('done');
  const queue = await offlineSyncService.getSyncQueue();
  expect(queue).toHaveLength(1);
  expect(queue[0]).toEqual(expect.objectContaining({ id: item.id, data: { note: 'keep' } }));
  expect(await repo.listAccountOutbox('delivery_sync_queue:driver-9')).toHaveLength(1);

  await offlineSyncService.addToSyncQueue('del-1', 'completeDelivery', { note: 'keep' });
  await offlineSyncService.adoptStorageAdapter(adapter);
  expect(await repo.listAccountOutbox('delivery_sync_queue:driver-9')).toHaveLength(1);
});

test('a failed copy leaves the AsyncStorage queue in place', async () => {
  await offlineSyncService.addToSyncQueue('del-1', 'updateStatus', { status: 'pending' });
  const adapter = {
    read: jest.fn(async () => []),
    write: jest.fn(async () => {}),
    remove: jest.fn(async () => {}),
  };
  await expect(offlineSyncService.adoptStorageAdapter(adapter)).rejects.toThrow(/left in AsyncStorage/);
  expect(await AsyncStorage.getItem('delivery_sync_queue')).toEqual(expect.any(String));
  expect(await offlineSyncService.getSyncQueue()).toHaveLength(1);
});

test('invalid queue json is not overwritten', async () => {
  await AsyncStorage.setItem('delivery_sync_queue', '{');
  const repo = new MemoryOfflineRepository();
  await expect(offlineSyncService.adoptStorageAdapter(createOutboxQueueStorage(repo))).rejects.toThrow(/left in AsyncStorage/);
  expect(await AsyncStorage.getItem('delivery_sync_queue')).toBe('{');
  expect(await repo.listAccountOutbox('delivery_sync_queue')).toHaveLength(0);
});

test('a flag-off cold start uses previously migrated storage before the first UI action', async () => {
  const repo = new MemoryOfflineRepository();
  const open = async () => repo;
  await offlineSyncService.configureAccount('driver-9');
  const first = await offlineSyncService.addToSyncQueue('del-1', 'updateStatus', { status: 'delivered' });
  await initializeActionQueue(true, open);
  await offlineSyncService.adoptStorageAdapter(null); // Fresh process, same persisted stores.
  const startup = initializeActionQueue(false, open);
  const readOnLaunch = offlineSyncService.getSyncQueue();
  const writeOnLaunch = offlineSyncService.addToSyncQueue('del-2', 'returnBag', { bagId: 'bag-1' });
  await startup;
  expect(await readOnLaunch).toEqual([first]);
  const added = await writeOnLaunch;
  expect((await repo.listAccountOutbox('delivery_sync_queue:driver-9')).map(row => row.clientId)).toEqual([first.id, added.id]);
  expect(await AsyncStorage.getItem('delivery_sync_queue:driver-9')).toBeNull();
});

test('a flag-off upgrade discovers SQLite-only work from a build without migration markers', async () => {
  const repo = new MemoryOfflineRepository();
  const storage = createOutboxQueueStorage(repo);
  await offlineSyncService.configureAccount('owner');
  const fromLegacy = await offlineSyncService.addToSyncQueue('legacy', 'completeDelivery', {});
  const fromSqlite = { ...fromLegacy, id: 'sqlite-id', deliveryId: 'other' };
  await storage.write('delivery_sync_queue:owner', [fromSqlite]);
  await initializeActionQueue(false, async () => repo);
  expect((await offlineSyncService.getSyncQueue()).map(item => item.id)).toEqual([fromSqlite.id, fromLegacy.id]);
  expect(await AsyncStorage.getItem('delivery_sync_queue:owner')).toBeNull();
  await offlineSyncService.configureAccount('another-owner');
  expect(await offlineSyncService.getSyncQueue()).toEqual([]);
});

test('a flag-off first install keeps new actions in AsyncStorage', async () => {
  const repo = new MemoryOfflineRepository();
  await initializeActionQueue(false, async () => repo);
  await offlineSyncService.configureAccount('owner');
  const item = await offlineSyncService.addToSyncQueue('del-1', 'updateStatus', {});
  expect(JSON.parse((await AsyncStorage.getItem('delivery_sync_queue:owner'))!)).toEqual([item]);
  expect(await repo.hasAccountOutbox()).toBe(false);
});

test('retry after interrupted cleanup preserves both accounts and their exact queue items', async () => {
  const repo = new MemoryOfflineRepository();
  await offlineSyncService.configureAccount('first');
  const first = await offlineSyncService.addToSyncQueue('del-1', 'updateStatus', {});
  await offlineSyncService.configureAccount('second');
  const second = await offlineSyncService.addToSyncQueue('del-2', 'completeDelivery', {});
  jest.mocked(AsyncStorage.removeItem)
    .mockImplementationOnce(key => AsyncStorage.multiRemove([key]))
    .mockRejectedValueOnce(new Error('interrupted'));
  await expect(initializeActionQueue(true, async () => repo)).rejects.toThrow('interrupted');
  await initializeActionQueue(false, async () => repo);
  expect(await offlineSyncService.getSyncQueue()).toEqual([second]);
  await offlineSyncService.configureAccount('first');
  expect(await offlineSyncService.getSyncQueue()).toEqual([first]);
  expect(await AsyncStorage.getItem('delivery_sync_queue:second')).toBeNull();
});

test('a conflicting client ID cannot overwrite another account during migration', async () => {
  const repo = new MemoryOfflineRepository();
  const key = 'delivery_sync_queue:first';
  await offlineSyncService.configureAccount('first');
  const item = await offlineSyncService.addToSyncQueue('del-1', 'updateStatus', {});
  const other = { ...item, deliveryId: 'other' };
  const storage = createOutboxQueueStorage(repo);
  await storage.write('delivery_sync_queue:second', [other]);
  await expect(initializeActionQueue(true, async () => repo)).rejects.toThrow();
  expect(await storage.read('delivery_sync_queue:second')).toEqual([other]);
  expect(JSON.parse((await AsyncStorage.getItem(key))!)).toEqual([item]);
  expect(await storage.read(key)).toEqual([]);
});

test('an old migration marker and a stale pending copy cannot undo an acknowledged action', async () => {
  const repo = new MemoryOfflineRepository();
  const key = 'delivery_sync_queue:owner';
  await offlineSyncService.configureAccount('owner');
  const pending = await offlineSyncService.addToSyncQueue('del-1', 'updateStatus', {});
  const accepted = { ...pending, status: 'synced', lastAttempt: new Date().toISOString() };
  await createOutboxQueueStorage(repo).write(key, [accepted]);
  await AsyncStorage.setItem('offline_queue_migrated:' + key, 'done');
  await initializeActionQueue(false, async () => repo);
  expect(await offlineSyncService.getSyncQueue()).toEqual([accepted]);
  expect(await AsyncStorage.getItem(key)).toBeNull();
});

test('a flag-off restart retries photo completion with the saved upload receipt', async () => {
  const repo = new MemoryOfflineRepository();
  const key = 'delivery_sync_queue:owner';
  const photoUrl = 'https://example.test/photo/uploaded.jpg';
  await offlineSyncService.configureAccount('owner');
  const data = { photo: { uri: 'file:///delivery.jpg' }, proof: { note: 'original' } };
  const pending = await offlineSyncService.addToSyncQueue('del-1', 'completeDeliveryWithPhoto', data);
  await createOutboxQueueStorage(repo).write(key, [{
    ...pending, status: 'syncing', lastAttempt: pending.timestamp, data: { ...data, photoUrl },
  }]);
  await AsyncStorage.setItem('offline_queue_migrated:' + key, 'done');
  await initializeActionQueue(false, async () => repo);
  const upload = jest.spyOn(deliveryService, 'uploadPhoto').mockRejectedValue(new Error('duplicate upload'));
  const complete = jest.spyOn(api, 'post').mockResolvedValue({ data: {} });
  try {
    const [processed] = await offlineSyncService.processSyncQueue();
    expect(complete).toHaveBeenCalledWith('/deliveries/del-1/complete', expect.objectContaining({ photoUrl }));
    expect(upload).not.toHaveBeenCalled();
    expect(processed).toEqual(expect.objectContaining({ id: pending.id, status: 'synced', data: { ...data, photoUrl } }));
    expect(await AsyncStorage.getItem(key)).toBeNull();
  } finally {
    complete.mockRestore();
    upload.mockRestore();
  }
});

test('distinct receipts for one photo action retain both originals for reconciliation', async () => {
  const repo = new MemoryOfflineRepository();
  const key = 'delivery_sync_queue:owner';
  await offlineSyncService.configureAccount('owner');
  const original = { photo: { uri: 'file:///delivery.jpg' }, photoUrl: 'https://example.test/photo/one' };
  const legacy = await offlineSyncService.addToSyncQueue('del-1', 'completeDeliveryWithPhoto', original);
  const saved = { ...legacy, data: { ...original, photoUrl: 'https://example.test/photo/two' }, status: 'synced' };
  const storage = createOutboxQueueStorage(repo);
  await storage.write(key, [saved]);
  await AsyncStorage.setItem('offline_queue_migrated:' + key, 'done');
  await expect(initializeActionQueue(false, async () => repo)).rejects.toThrow(/left in AsyncStorage/);
  expect(await storage.read(key)).toEqual([saved]);
  expect(JSON.parse((await AsyncStorage.getItem(key))!)).toEqual([legacy]);
});
