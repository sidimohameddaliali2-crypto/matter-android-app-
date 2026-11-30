import { MemoryOfflineRepository } from './memoryRepository';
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

function photo(clientId: string, createdAt: string, status = 'synced', bytes = 1000): PhotoRecord {
  return {
    clientId,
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
  expect(notified).toBe(1);
  expect(await repo.listPhotos()).toHaveLength(1);
  setPhotoEnqueuedHook(() => {});
});
