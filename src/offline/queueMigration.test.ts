import AsyncStorage from '@react-native-async-storage/async-storage';
import { offlineSyncService } from '../services/offlineSyncService';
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
