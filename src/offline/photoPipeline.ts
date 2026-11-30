import * as FileSystem from 'expo-file-system';
import * as ImageManipulator from 'expo-image-manipulator';
import { deliveryService } from '../services/deliveryService';
import { backoffDelayMs, isRetryableSyncError } from './backoff';
import { getRepository } from './db';
import type { OfflineRepository } from './repository';
import type { PhotoRecord } from './types';
import { createClientId } from './uuid';

export const PHOTO_TARGET_MAX_BYTES = 400 * 1024;
export const PHOTO_START_WIDTH = 1024;
export const PHOTO_START_QUALITY = 0.6;
export const PHOTO_MAX_PASSES = 3;
export const PHOTO_CACHE_MAX_BYTES = 150 * 1024 * 1024;
export const PHOTO_CACHE_MAX_FILES = 300;

export type PhotoUploadOutcome = 'uploaded' | 'empty' | 'failed';

export type CompressDeps = {
  manipulateAsync: (
    uri: string,
    actions: Array<{ resize: { width: number } }>,
    save: { compress: number; format: string; base64: boolean }
  ) => Promise<{ uri: string }>;
  getInfoAsync: (uri: string) => Promise<{ exists: boolean; size?: number }>;
  deleteAsync?: (uri: string) => Promise<void>;
  jpegFormat?: string;
};

export type CompressResult = {
  uri: string;
  bytes: number;
  passes: number;
};

let afterEnqueued: () => void = () => {};
let photoChain: Promise<void> = Promise.resolve();

export function setPhotoEnqueuedHook(hook: () => void): void {
  afterEnqueued = hook;
}

export async function compressToTarget(uri: string, deps: CompressDeps): Promise<CompressResult> {
  let width = PHOTO_START_WIDTH;
  let quality = PHOTO_START_QUALITY;
  let source = uri;
  let resultUri = uri;
  let bytes = PHOTO_TARGET_MAX_BYTES + 1;
  let passes = 0;
  const generated: string[] = [];
  const format = deps.jpegFormat ?? 'jpeg';
  for (let pass = 0; pass < PHOTO_MAX_PASSES; pass += 1) {
    const manipulated = await deps.manipulateAsync(
      source,
      [{ resize: { width } }],
      { compress: quality, format, base64: false }
    );
    passes += 1;
    generated.push(manipulated.uri);
    const info = await deps.getInfoAsync(manipulated.uri);
    if (!info.exists) throw new Error('Compressed photo is missing on disk.');
    bytes = typeof info.size === 'number' ? info.size : PHOTO_TARGET_MAX_BYTES + 1;
    resultUri = manipulated.uri;
    if (bytes <= PHOTO_TARGET_MAX_BYTES) break;
    quality = Math.max(0.3, Number((quality - 0.15).toFixed(2)));
    width = Math.max(480, Math.round(width * 0.8));
    source = manipulated.uri;
  }
  if (deps.deleteAsync) {
    await Promise.all(generated.filter(extra => extra !== resultUri && extra !== uri).map(extra => deps.deleteAsync!(extra).catch(() => {})));
  }
  return { uri: resultUri, bytes, passes };
}

export async function trimPhotoCache(
  repo: OfflineRepository,
  deleteFile: (uri: string) => Promise<void>,
  limits: { maxBytes: number; maxFiles: number } = { maxBytes: PHOTO_CACHE_MAX_BYTES, maxFiles: PHOTO_CACHE_MAX_FILES }
): Promise<{ deleted: number }> {
  const photos = await repo.listPhotos();
  let totalBytes = photos.reduce((sum, photo) => sum + (photo.bytes || 0), 0);
  let totalFiles = photos.length;
  const synced = photos.filter(photo => photo.status === 'synced' && photo.serverUrl);
  let deleted = 0;
  for (const photo of synced) {
    if (totalBytes <= limits.maxBytes && totalFiles <= limits.maxFiles) break;
    if (photo.localUri) await deleteFile(photo.localUri).catch(() => {});
    await repo.deletePhoto(photo.clientId);
    totalBytes -= photo.bytes || 0;
    totalFiles -= 1;
    deleted += 1;
  }
  return { deleted };
}

export async function saveCompressedPhoto(
  deliveryId: string,
  sourceUri: string,
  deps: CompressDeps & { repo?: OfflineRepository; now?: string }
): Promise<PhotoRecord> {
  const compressed = await compressToTarget(sourceUri, deps);
  const repo = deps.repo ?? await getRepository();
  const record: PhotoRecord = {
    clientId: createClientId(),
    deliveryId,
    localUri: compressed.uri,
    bytes: compressed.bytes,
    status: 'pending',
    serverUrl: null,
    createdAt: deps.now ?? new Date().toISOString(),
  };
  await repo.insertPhoto(record);
  await trimPhotoCache(repo, async fileUri => {
    if (deps.deleteAsync) await deps.deleteAsync(fileUri);
  });
  afterEnqueued();
  return record;
}

export function uploadNextPendingPhoto(deps?: {
  repo?: OfflineRepository;
  upload?: (uri: string) => Promise<string>;
  deleteFile?: (uri: string) => Promise<void>;
}): Promise<PhotoUploadOutcome> {
  const run = photoChain.then(() => uploadUnlocked(deps));
  photoChain = run.then(() => undefined, () => undefined);
  return run;
}

const PHOTO_NEXT_KEY = 'photo_next_attempt_at';
const PHOTO_ATTEMPTS_KEY = 'photo_attempts';

async function uploadUnlocked(deps?: {
  repo?: OfflineRepository;
  upload?: (uri: string) => Promise<string>;
  deleteFile?: (uri: string) => Promise<void>;
  now?: number;
  random?: () => number;
}): Promise<PhotoUploadOutcome> {
  const repo = deps?.repo ?? await getRepository();
  const now = deps?.now ?? Date.now();
  const nextAt = await repo.getMeta(PHOTO_NEXT_KEY);
  if (nextAt && Date.parse(nextAt) > now) return 'failed';
  const pending = (await repo.listPhotos()).filter(photo => photo.status === 'pending' && photo.localUri);
  const next = pending[0];
  if (!next) return 'empty';
  await repo.updatePhoto(next.clientId, { status: 'syncing' });
  const upload = deps?.upload ?? (uri => deliveryService.uploadPhoto({ uri }));
  const deleteFile = deps?.deleteFile ?? (uri => FileSystem.deleteAsync(uri, { idempotent: true }));
  try {
    const url = await upload(next.localUri);
    if (typeof url !== 'string' || !url.trim()) {
      throw Object.assign(new Error('Photo upload returned no image URL.'), { retryable: false });
    }
    await repo.updatePhoto(next.clientId, { status: 'synced', serverUrl: url });
    await repo.setMeta(PHOTO_ATTEMPTS_KEY, null);
    await repo.setMeta(PHOTO_NEXT_KEY, null);
    try {
      await deleteFile(next.localUri);
    } catch {
      // The server already returned a URL. Cache trim can remove the file later.
    }
    return 'uploaded';
  } catch (error) {
    const retryable = isRetryableSyncError(error as { retryable?: boolean; response?: { status?: number }; status?: number });
    if (!retryable) {
      await repo.updatePhoto(next.clientId, { status: 'failed' });
      return 'failed';
    }
    const attempts = Number(await repo.getMeta(PHOTO_ATTEMPTS_KEY) || '0') + 1;
    await repo.setMeta(PHOTO_ATTEMPTS_KEY, String(attempts));
    const random = deps?.random ?? Math.random;
    await repo.setMeta(PHOTO_NEXT_KEY, new Date(now + backoffDelayMs(attempts, random())).toISOString());
    await repo.updatePhoto(next.clientId, { status: 'pending' });
    return 'failed';
  }
}

export function defaultCompressDeps(): CompressDeps {
  return {
    manipulateAsync: (uri, actions, save) => ImageManipulator.manipulateAsync(
      uri,
      actions,
      { compress: save.compress, format: ImageManipulator.SaveFormat.JPEG, base64: false }
    ),
    getInfoAsync: async uri => {
      const info = await FileSystem.getInfoAsync(uri);
      return { exists: info.exists, size: info.exists ? info.size : undefined };
    },
    deleteAsync: uri => FileSystem.deleteAsync(uri, { idempotent: true }),
    jpegFormat: ImageManipulator.SaveFormat.JPEG,
  };
}
