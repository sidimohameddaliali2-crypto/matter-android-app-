import * as FileSystem from 'expo-file-system';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { offlineSyncService } from './offlineSyncService';
import api from './api';
import { MemoryOfflineRepository } from '../offline/memoryRepository';
import { createOutboxQueueStorage } from '../offline/queueStorage';
import { persistProofPhoto, deletePhotoFile, acceptProofPhoto, restoreProofPhoto, releaseProofPhoto } from './photoStorage';
jest.mock('expo-file-system', () => ({
  documentDirectory: 'file://documents/', makeDirectoryAsync: jest.fn(),
  copyAsync: jest.fn(), deleteAsync: jest.fn(), getInfoAsync: jest.fn(),
}));
const actorId = 'a'.repeat(24);
const orderId = 'b'.repeat(24);
const otherId = 'c'.repeat(24);
const capturedAt = '2026-11-30T02:15:08.000Z';
const evidence = {
  photoSource: 'camera', photoCapturedAt: capturedAt, cameraBinding: { actorId, orderId, capturedAt },
  location: { lat: 25.12, lng: 55.18 }, handsetFix: { version: 1, observedAt: capturedAt, accuracyMetres: 7 },
};
function photo(name, original = evidence) {
  return {
    uri: 'file://documents/delivery-photos/' + name + '.jpg',
    clientId: 'proof:' + name,
    capture: { actorId, orderId, session: offlineSyncService.getSessionGeneration(), evidence: original },
  };
}
beforeEach(async () => {
  jest.clearAllMocks();
  await AsyncStorage.clear();
  await offlineSyncService.configureAccount(actorId);
  FileSystem.getInfoAsync.mockResolvedValue({ exists: true, isDirectory: false, size: 120 });
  FileSystem.deleteAsync.mockResolvedValue(undefined);
});
afterEach(() => offlineSyncService.adoptStorageAdapter(null));

test('persists a URI-only proof outside disposable cache', async () => {
  const photo = await persistProofPhoto('file://cache/proof.jpg');
  expect(photo).toEqual({ uri: expect.stringMatching(/^file:\/\/documents\/delivery-photos\/.+\.jpg$/), clientId: expect.any(String), bytes: 120 });
  expect(FileSystem.copyAsync).toHaveBeenCalledWith({ from: 'file://cache/proof.jpg', to: photo.uri });
  expect(FileSystem.makeDirectoryAsync).toHaveBeenCalledWith('file://documents/delivery-photos/', { intermediates: true });
});
test('cleanup is safe for missing temporary files', async () => {
  FileSystem.deleteAsync.mockRejectedValue(new Error('already gone'));
  await expect(deletePhotoFile('file://cache/missing.jpg')).resolves.toBeUndefined();
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith('file://cache/missing.jpg', { idempotent: true });
});

test('a partial private copy cannot be accepted and the source remains available', async () => {
  FileSystem.getInfoAsync.mockResolvedValueOnce({ exists: true, size: 120, md5: 'original' })
    .mockResolvedValueOnce({ exists: true, size: 20, md5: 'partial' });
  await expect(persistProofPhoto('file://cache/proof.jpg')).rejects.toThrow('incomplete');
  const destination = FileSystem.copyAsync.mock.calls[0][0].to;
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(destination, { idempotent: true });
  expect(FileSystem.deleteAsync).not.toHaveBeenCalledWith('file://cache/proof.jpg', expect.anything());
});

test('an old accepted selection restores a deterministic upload identity without changing original evidence', async () => {
  await acceptProofPhoto(photo('legacy'));
  const [key] = await AsyncStorage.getAllKeys();
  const record = JSON.parse(await AsyncStorage.getItem(key));
  delete record.clientId;
  await AsyncStorage.setItem(key, JSON.stringify(record));
  const one = await restoreProofPhoto(actorId, orderId);
  const two = await restoreProofPhoto(actorId, orderId);
  expect(one.clientId).toBe('legacy-proof:legacy.jpg');
  expect(two.clientId).toBe(one.clientId);
  expect(one.capture.evidence).toEqual(evidence);
});

test('a fresh reader restores original evidence only for the same delivery and signed-in driver', async () => {
  await offlineSyncService.configureAccount(null);
  await offlineSyncService.configureAccount(actorId);
  const original = photo('accepted');
  await acceptProofPhoto(original);
  const [key] = await AsyncStorage.getAllKeys();
  expect(JSON.parse(await AsyncStorage.getItem(key))).toEqual({
    version: 1, actorId, orderId, fileName: 'accepted.jpg', evidence, clientId: 'proof:accepted',
  });
  await expect(restoreProofPhoto(actorId, otherId)).resolves.toBeNull();
  await offlineSyncService.configureAccount(otherId);
  await expect(restoreProofPhoto(actorId, orderId)).resolves.toBeNull();
  await expect(restoreProofPhoto(otherId, orderId)).resolves.toBeNull();
  await releaseProofPhoto(original);

  let recoveredStore;
  let restartedSession;
  jest.isolateModules(() => {
    recoveredStore = require('./photoStorage');
    restartedSession = require('./offlineSyncService').offlineSyncService;
  });
  await restartedSession.configureAccount(actorId);
  expect(restartedSession.getSessionGeneration()).not.toBe(original.capture.session);
  const restored = await recoveredStore.restoreProofPhoto(actorId, orderId);
  expect(restored).toEqual({ uri: original.uri, clientId: original.clientId, capture: {
    actorId, orderId, evidence, session: restartedSession.getSessionGeneration(),
  } });
});

test('a failed retake save leaves the accepted proof intact and can be retried', async () => {
  const first = photo('first');
  const replacement = photo('second', {});
  await acceptProofPhoto(first);
  AsyncStorage.setItem.mockRejectedValueOnce(new Error('disk full'));
  await expect(acceptProofPhoto(replacement)).rejects.toThrow('disk full');
  await expect(restoreProofPhoto(actorId, orderId)).resolves.toEqual(first);
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
  await Promise.all([acceptProofPhoto(replacement), releaseProofPhoto(first)]);
  await expect(restoreProofPhoto(actorId, orderId)).resolves.toEqual(replacement);
  expect(FileSystem.deleteAsync.mock.calls.map(([uri]) => uri)).toEqual([first.uri]);
  await releaseProofPhoto(replacement);
  await expect(restoreProofPhoto(actorId, orderId)).resolves.toBeNull();
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(replacement.uri, { idempotent: true });
});

test('a missing JPEG, unrelated path or conflicting evidence binding cannot become a selection', async () => {
  const first = photo('first');
  FileSystem.getInfoAsync.mockResolvedValueOnce({ exists: false });
  await expect(acceptProofPhoto(first)).rejects.toThrow();
  await expect(acceptProofPhoto({ ...first, uri: 'file://documents/delivery-photos/../unrelated.jpg' })).rejects.toThrow();
  const wrongEvidence = { ...evidence, cameraBinding: { ...evidence.cameraBinding, actorId: otherId } };
  await expect(acceptProofPhoto(photo('wrong', wrongEvidence))).rejects.toThrow();
  await expect(restoreProofPhoto(actorId, orderId)).resolves.toBeNull();
  await acceptProofPhoto(first);
  FileSystem.getInfoAsync.mockResolvedValueOnce({ exists: true, size: 0 });
  await expect(restoreProofPhoto(actorId, orderId)).resolves.toBeNull();
});

test('a damaged pointer cannot expose another file or prevent a fresh acceptance', async () => {
  await acceptProofPhoto(photo('original'));
  const [key] = await AsyncStorage.getAllKeys();
  const record = JSON.parse(await AsyncStorage.getItem(key));
  await AsyncStorage.setItem(key, JSON.stringify({ ...record, fileName: '../unrelated.jpg' }));
  await expect(restoreProofPhoto(actorId, orderId)).resolves.toBeNull();
  await AsyncStorage.setItem(key, 'incomplete');
  const fresh = photo('fresh');
  await acceptProofPhoto(fresh);
  await expect(restoreProofPhoto(actorId, orderId)).resolves.toEqual(fresh);
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
});

test.each(['AsyncStorage', 'SQLite'])('%s: an interrupted handoff never restores or unlinks the queued JPEG', async storage => {
  const first = photo('queued');
  await acceptProofPhoto(first);
  await offlineSyncService.addToSyncQueue(orderId, 'completeDeliveryWithPhoto', {
    photo: { uri: first.uri }, proof: evidence,
  });
  if (storage === 'SQLite') {
    await offlineSyncService.adoptStorageAdapter(createOutboxQueueStorage(new MemoryOfflineRepository()));
    expect(await AsyncStorage.getItem('delivery_sync_queue:' + actorId)).toBeNull();
  }
  await expect(restoreProofPhoto(actorId, orderId)).resolves.toBeNull();
  const replacement = photo('retaken');
  await acceptProofPhoto(replacement);
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
  await releaseProofPhoto(replacement, { keepFile: true });
  await expect(restoreProofPhoto(actorId, orderId)).resolves.toBeNull();
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
});

test.each(['AsyncStorage', 'SQLite'])('%s: replay retains the JPEG after a failed POST and retries cleanup without posting again', async storage => {
  if (storage === 'SQLite') {
    await offlineSyncService.adoptStorageAdapter(createOutboxQueueStorage(new MemoryOfflineRepository()));
  }
  const original = photo('waiting');
  await acceptProofPhoto(original);
  await offlineSyncService.addToSyncQueue(orderId, 'completeDeliveryWithPhoto', {
    photo: { uri: original.uri }, proof: evidence, photoUrl: 'https://example.test/proof.jpg',
  });
  const post = jest.spyOn(api, 'post')
    .mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({ data: { success: true } });
  try {
    await offlineSyncService.processSyncQueue();
    await offlineSyncService.clearSyncedItems();
    expect((await offlineSyncService.getSyncQueue())[0].status).toBe('failed');
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
    await offlineSyncService.processSyncQueue();
    FileSystem.deleteAsync.mockRejectedValueOnce(new Error('busy'));
    await expect(offlineSyncService.clearSyncedItems()).rejects.toThrow('busy');
    expect((await offlineSyncService.getSyncQueue())[0].status).toBe('synced');
    await offlineSyncService.processSyncQueue();
    await offlineSyncService.clearSyncedItems();
    expect(post).toHaveBeenCalledTimes(2);
    expect(FileSystem.deleteAsync).toHaveBeenLastCalledWith(original.uri, { idempotent: true });
    await expect(offlineSyncService.getSyncQueue()).resolves.toEqual([]);
    await expect(restoreProofPhoto(actorId, orderId)).resolves.toBeNull();
  } finally {
    post.mockRestore();
  }
});

test('pruning acknowledged uploads preserves a newer draft, other pending references, and unmanaged legacy files', async () => {
  const old = photo('old');
  await acceptProofPhoto(old);
  const queued = await offlineSyncService.addToSyncQueue(orderId, 'completeDeliveryWithPhoto', { photo: old.uri });
  const next = photo('new');
  await acceptProofPhoto(next);
  const shared = await offlineSyncService.addToSyncQueue(otherId, 'completeDeliveryWithPhoto', { photo: { uri: old.uri } });
  const legacy = await offlineSyncService.addToSyncQueue('legacy', 'completeDeliveryWithPhoto', { photo: 'file://cache/other-app.jpg' });
  await offlineSyncService.updateSyncItemStatus(queued.id, 'synced');
  await offlineSyncService.updateSyncItemStatus(legacy.id, 'synced');
  await offlineSyncService.clearSyncedItems();
  expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
  await offlineSyncService.updateSyncItemStatus(shared.id, 'synced');
  await offlineSyncService.clearSyncedItems();
  expect(FileSystem.deleteAsync.mock.calls).toEqual([[old.uri, { idempotent: true }]]);
  await expect(restoreProofPhoto(actorId, orderId)).resolves.toEqual(next);
});
