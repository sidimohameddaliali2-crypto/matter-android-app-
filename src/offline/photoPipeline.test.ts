import AsyncStorage from '@react-native-async-storage/async-storage';
import * as FileSystem from 'expo-file-system/legacy';
import { File } from 'expo-file-system';
import { MemoryOfflineRepository } from './memoryRepository';
import { deliveryService } from '../services/deliveryService';
import {
  compressToTarget,
  PHOTO_START_QUALITY,
  PHOTO_START_WIDTH,
  saveCompressedPhoto,
  setPhotoEnqueuedHook,
  trimPhotoCache,
  uploadNextPendingPhoto,
} from './photoPipeline';
import type { PhotoRecord } from './types';

jest.mock('expo-file-system', () => ({
  UploadType: {MULTIPART: 1},
  File: class {
    constructor(value: string) { Object.assign(this, {uri: value}); }
    upload() { throw new Error('Provide the synthetic native file uploader.'); }
  },
}));

jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file://documents/',
  makeDirectoryAsync: jest.fn().mockResolvedValue(undefined),
  copyAsync: jest.fn().mockResolvedValue(undefined),
  deleteAsync: jest.fn().mockResolvedValue(undefined),
  getInfoAsync: jest.fn(),
  getFreeDiskStorageAsync: jest.fn(),
}));

const ownerKey = (id: string) => JSON.stringify([id, 'driver-' + id]);
async function signIn(id: string) {
  const session = {token: 'token-' + id, user: {id}, driverProfile: {id: 'driver-' + id}};
  await AsyncStorage.multiSet([['token', session.token], ['authSession', JSON.stringify(session)]]);
}

beforeEach(async () => {
  jest.clearAllMocks();
  (FileSystem.getInfoAsync as jest.Mock).mockResolvedValue({exists: true, size: 220 * 1024});
  (FileSystem.getFreeDiskStorageAsync as jest.Mock).mockResolvedValue(1024 * 1024 * 1024);
  await AsyncStorage.clear();
  await signIn('A');
});
afterEach(() => setPhotoEnqueuedHook(() => {}));

function photo(clientId: string, createdAt: string, status = 'synced', bytes = 1000): PhotoRecord {
  return {
    clientId,
    ownerAccount: ownerKey('A'),
    deliveryId: 'del',
    localUri: `file://${clientId}.jpg`,
    bytes,
    status,
    serverUrl: status === 'synced' ? `https://cdn/${clientId}.jpg` : null,
    createdAt,
  };
}

test('compression steps width and quality down until the file is under 400KB', async () => {
  const sizes = [800 * 1024, 500 * 1024, 300 * 1024];
  let pass = 0;
  const manipulateAsync = jest.fn(async (_uri: string, actions: Array<{ resize: { width: number } }>, save: { compress: number }) => {
    const current = pass;
    return { uri: `file://pass-${current}.jpg`, width: actions[0].resize.width, quality: save.compress };
  });
  const getInfoAsync = jest.fn(async () => ({ exists: true, size: sizes[pass++] }));
  const deleted: string[] = [];
  const result = await compressToTarget('file://raw.jpg', {
    manipulateAsync,
    getInfoAsync,
    deleteAsync: async uri => { deleted.push(uri); },
  });
  expect(result).toEqual({ uri: 'file://pass-2.jpg', bytes: 300 * 1024, passes: 3 });
  expect(manipulateAsync.mock.calls.map(call => [call[1][0].resize.width, call[2].compress])).toEqual([
    [PHOTO_START_WIDTH, PHOTO_START_QUALITY],
    [819, 0.45],
    [655, 0.3],
  ]);
  expect(deleted).toEqual(['file://pass-0.jpg', 'file://pass-1.jpg']);
});

test('compression stops on the first result that is already small enough', async () => {
  const manipulateAsync = jest.fn(async () => ({ uri: 'file://small.jpg' }));
  const result = await compressToTarget('file://raw.jpg', {
    manipulateAsync,
    getInfoAsync: async () => ({ exists: true, size: 350 * 1024 }),
  });
  expect(result.passes).toBe(1);
  expect(manipulateAsync).toHaveBeenCalledTimes(1);
});

test('oversized or interrupted compression removes only its generated temporary files', async () => {
  let n = 0;
  const deleted: string[] = [];
  const deps = {
    manipulateAsync: async () => ({uri: 'file://pass-' + (++n)}),
    getInfoAsync: async () => ({exists: true, size: 500 * 1024}),
    deleteAsync: async (uri: string) => { deleted.push(uri); },
  };
  await expect(compressToTarget('file://original', deps)).rejects.toThrow('too large');
  expect(deleted).toEqual(['file://pass-1', 'file://pass-2', 'file://pass-3']);
  expect(deleted).not.toContain('file://original');
});

test('the local file is deleted only after the server returns a url', async () => {
  const repo = new MemoryOfflineRepository();
  await repo.insertPhoto(photo('proof', '2026-06-01T10:00:00.000Z', 'pending'));
  const deleted: string[] = [];
  const failed = await uploadNextPendingPhoto({
    repo,
    now: Date.parse('2026-06-01T10:00:00.000Z'),
    random: () => 1,
    upload: async () => { throw new Error('offline'); },
    deleteFile: async uri => { deleted.push(uri); },
  });
  expect(failed).toBe('failed');
  expect(deleted).toEqual([]);
  expect((await repo.listPhotos())[0].status).toBe('pending');
  expect((await repo.listPhotos())[0].localUri).toBe('file://proof.jpg');

  const uploaded = await uploadNextPendingPhoto({
    repo,
    now: Date.parse('2026-06-01T10:10:00.000Z'),
    upload: async () => 'https://cdn/proof.jpg',
    deleteFile: async uri => { deleted.push(uri); },
  });
  expect(uploaded).toBe('uploaded');
  expect(deleted).toEqual(['file://proof.jpg']);
  expect((await repo.listPhotos())[0]).toEqual(expect.objectContaining({
    status: 'synced',
    serverUrl: 'https://cdn/proof.jpg',
  }));
});

test('cache trim deletes the oldest synced photos first and keeps unsent proof', async () => {
  const repo = new MemoryOfflineRepository();
  await repo.insertPhoto(photo('old', '2026-06-01T08:00:00.000Z', 'synced', 80));
  await repo.insertPhoto(photo('new', '2026-06-01T09:00:00.000Z', 'synced', 80));
  await repo.insertPhoto(photo('pending', '2026-06-01T07:00:00.000Z', 'pending', 80));
  const deleted: string[] = [];
  const result = await trimPhotoCache(repo, async uri => { deleted.push(uri); }, { maxBytes: 100, maxFiles: 2 });
  expect(result.deleted).toBe(2);
  expect(deleted).toEqual(['file://old.jpg', 'file://new.jpg']);
  const left = await repo.listPhotos();
  expect(left.map(row => row.clientId)).toEqual(['pending']);
});

test('saving a photo records it and notifies the sync hook', async () => {
  const repo = new MemoryOfflineRepository();
  let notified = 0;
  setPhotoEnqueuedHook(() => { notified += 1; });
  const saved = await saveCompressedPhoto('del-1', 'file://raw.jpg', {
    repo,
    now: '2026-06-01T12:00:00.000Z',
    manipulateAsync: async () => ({ uri: 'file://compressed.jpg' }),
    getInfoAsync: async () => ({ exists: true, size: 220 * 1024 }),
  });
  expect(saved.deliveryId).toBe('del-1');
  expect(saved.bytes).toBe(220 * 1024);
  expect(saved.ownerAccount).toBe(ownerKey('A'));
  expect(saved.localUri).toMatch(/^file:\/\/documents\/delivery-photos\/.+\.jpg$/);
  expect(FileSystem.copyAsync).toHaveBeenCalledWith({ from: 'file://compressed.jpg', to: saved.localUri });
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith('file://compressed.jpg', {idempotent: true});
  expect(FileSystem.deleteAsync).not.toHaveBeenCalledWith('file://raw.jpg', expect.anything());
  expect(notified).toBe(1);
  expect(await repo.listPhotos()).toHaveLength(1);
  setPhotoEnqueuedHook(() => {});
});

test('a truncated durable copy is rejected before acceptance and the camera original survives', async () => {
  const repo = new MemoryOfflineRepository();
  const notify = jest.fn();
  (FileSystem.getInfoAsync as jest.Mock).mockResolvedValueOnce({exists: true, size: 500}).mockResolvedValueOnce({exists: true, size: 100});
  setPhotoEnqueuedHook(notify);
  await expect(saveCompressedPhoto('del', 'file://camera.jpg', {
    repo,
    manipulateAsync: async () => ({uri: 'file://cache.jpg'}),
    getInfoAsync: async uri => ({exists: true, size: uri === 'file://cache.jpg' ? 500 : 100}),
  })).rejects.toThrow('incomplete');
  expect(await repo.listPhotos()).toHaveLength(0);
  expect(notify).not.toHaveBeenCalled();
  const destination = (FileSystem.copyAsync as jest.Mock).mock.calls[0][0].to;
  expect(FileSystem.deleteAsync).toHaveBeenCalledWith(destination, {idempotent: true});
  expect(FileSystem.deleteAsync).not.toHaveBeenCalledWith('file://camera.jpg', expect.anything());
});

test('an interrupted row is retried with the same identity and only one concurrent upload', async () => {
  const repo = new MemoryOfflineRepository();
  const interrupted = photo('original-id', '2026-06-01T10:00:00Z', 'syncing');
  await repo.insertPhoto(interrupted);
  const upload = jest.fn(async () => 'https://cdn/accepted.jpg');
  const deps = {repo, upload};
  await expect(Promise.all([uploadNextPendingPhoto(deps), uploadNextPendingPhoto(deps)])).resolves.toEqual(['uploaded', 'empty']);
  expect(upload.mock.calls).toEqual([[interrupted.localUri, interrupted.clientId, 'token-A']]);
  expect((await repo.listPhotos())[0]).toMatchObject({clientId: interrupted.clientId, status: 'synced', serverUrl: 'https://cdn/accepted.jpg'});
});

test('switching accounts preserves orphaned and foreign photos, including interrupted uploads', async () => {
  const repo = new MemoryOfflineRepository();
  const pending = photo('pending-A', '2026-06-01T10:00:00Z', 'pending');
  await repo.insertPhoto(pending);
  await repo.insertPhoto({...photo('unowned', pending.createdAt, 'pending'), ownerAccount: null});
  const foreign = {...photo('pending-B', pending.createdAt, 'pending'), ownerAccount: ownerKey('B')};
  await repo.insertPhoto(foreign);
  const update = repo.updatePhoto.bind(repo);
  jest.spyOn(repo, 'updatePhoto').mockImplementationOnce(async (id, patch) => {
    await signIn('B');
    await update(id, patch);
  });
  const upload = jest.fn(async () => 'https://cdn/accepted.jpg');
  await expect(uploadNextPendingPhoto({repo, upload})).resolves.toBe('empty');
  expect(upload).not.toHaveBeenCalled();
  await expect(uploadNextPendingPhoto({repo, upload})).resolves.toBe('uploaded');
  expect(upload).toHaveBeenLastCalledWith(foreign.localUri, 'pending-B', 'token-B');
  await signIn('A');
  await expect(uploadNextPendingPhoto({repo, upload})).resolves.toBe('uploaded');
  expect(upload).toHaveBeenLastCalledWith(pending.localUri, 'pending-A', 'token-A');
  await expect(uploadNextPendingPhoto({repo, upload})).resolves.toBe('empty');
  expect((await repo.listPhotos()).find(row => row.clientId === 'unowned')?.status).toBe('pending');
});

test('the real upload request carries the persisted proof ID and owner credential on every retry', async () => {
  const repo = new MemoryOfflineRepository();
  const interrupted = photo('proof-id', '2026-06-01T10:00:00Z', 'syncing');
  await repo.insertPhoto(interrupted);
  const upload = jest.spyOn(File.prototype, 'upload');
  try {
    upload.mockRejectedValueOnce(new Error('connection interrupted'));
    upload.mockResolvedValueOnce({status: 200, headers: {}, body: '{"url":"https://cdn/ack.jpg"}'});
    await expect(uploadNextPendingPhoto({repo, now: 0})).resolves.toBe('failed');
    expect(FileSystem.deleteAsync).not.toHaveBeenCalled();
    expect((await repo.listPhotos())[0]).toMatchObject({...interrupted, status: 'pending'});
    await expect(uploadNextPendingPhoto({repo, now: 60_000})).resolves.toBe('uploaded');
    expect(upload).toHaveBeenCalledTimes(2);
    for (const [index, [url, options]] of upload.mock.calls.entries()) {
      expect(upload.mock.contexts[index]).toMatchObject({uri: interrupted.localUri});
      expect(url).toMatch(/\/upload\/delivery-photo$/);
      expect(options).toMatchObject({httpMethod: 'POST', fieldName: 'image', uploadType: 1, mimeType: 'image/jpeg',
        parameters: {clientId: interrupted.clientId, orderId: interrupted.deliveryId},
        headers: {Authorization: 'Bearer token-A'}});
    }
    expect((await repo.listPhotos())[0]).toMatchObject({...interrupted, status: 'synced', serverUrl: 'https://cdn/ack.jpg'});
  } finally {
    upload.mockRestore();
  }
});

test('queued proof upload includes its order binding alongside the stable client ID', async () => {
  const upload = jest.spyOn(File.prototype, 'upload').mockResolvedValue({
    status: 200, headers: {}, body: '{"url":"https://cdn/proof.jpg"}',
  });
  const uri = 'file://documents/delivery-photos/proof.jpg';
  try {
    await expect(deliveryService.uploadPhoto({uri, clientId: 'proof-stable', orderId: 'order-bound'}, 'original-token'))
      .resolves.toBe('https://cdn/proof.jpg');
    expect(upload.mock.contexts[0]).toMatchObject({uri});
    expect(upload).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
      fieldName: 'image', mimeType: 'image/jpeg', parameters: {clientId: 'proof-stable', orderId: 'order-bound'},
      headers: expect.objectContaining({Authorization: 'Bearer original-token'}),
    }));
  } finally {
    upload.mockRestore();
  }
});
