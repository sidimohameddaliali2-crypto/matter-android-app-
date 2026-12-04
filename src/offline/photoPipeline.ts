import * as FileSystem from 'expo-file-system/legacy';
import * as ImageManipulator from 'expo-image-manipulator';
import { deliveryService } from '../services/deliveryService';
import { persistProofPhoto } from '../services/photoStorage';
import { backoffDelayMs, isRetryableSyncError } from './backoff';
import { getRepository } from './db';
import { readDriverSession } from './driverSession';
import type { OfflineRepository } from './repository';
import type { PhotoRecord } from './types';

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
  sourceWidth?: number;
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
  const sourceWidth = typeof deps.sourceWidth === 'number' && deps.sourceWidth > 0 ? deps.sourceWidth : null;
  let width = sourceWidth ? Math.min(PHOTO_START_WIDTH, sourceWidth) : PHOTO_START_WIDTH;
  let quality = PHOTO_START_QUALITY;
  let source = uri;
  let resultUri = uri;
  let bytes = PHOTO_TARGET_MAX_BYTES + 1;
  let passes = 0;
  const generated: string[] = [];
  const format = deps.jpegFormat ?? 'jpeg';
  let accepted = false;
  try {
    for (let pass = 0; pass < PHOTO_MAX_PASSES; pass += 1) {
      const manipulated = await deps.manipulateAsync(
        source,
        pass === 0 && sourceWidth === width ? [] : [{ resize: { width } }],
        { compress: quality, format, base64: false }
      );
      passes += 1;
      generated.push(manipulated.uri);
      const info = await deps.getInfoAsync(manipulated.uri);
      if (!info.exists || !Number.isFinite(info.size) || (info.size ?? 0) <= 0) throw new Error('The compressed photo could not be verified. Take the photo again.');
      bytes = info.size!;
      resultUri = manipulated.uri;
      if (bytes <= PHOTO_TARGET_MAX_BYTES) { accepted = true; break; }
      quality = Math.max(0.3, Number((quality - 0.15).toFixed(2)));
      width = Math.min(sourceWidth ?? PHOTO_START_WIDTH, Math.max(480, Math.round(width * 0.8)));
      source = manipulated.uri;
    }
    if (!accepted) throw new Error('The photo is too large to save safely. Take it again with the delivery clearly in view.');
    return { uri: resultUri, bytes, passes };
  } finally {
    if (deps.deleteAsync) {
      await Promise.all(generated.filter(extra => extra !== uri && (!accepted || extra !== resultUri))
        .map(extra => deps.deleteAsync!(extra).catch(() => {})));
    }
  }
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
    if (photo.localUri) {
      try { await deleteFile(photo.localUri); } catch { continue; }
    }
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
  const owner = await readDriverSession();
  if (!owner) throw new Error('Sign in before accepting a delivery photo.');
  const repo = deps.repo ?? await getRepository();
  const compressed = await compressToTarget(sourceUri, deps);
  const deleteFile = deps.deleteAsync ?? (uri => FileSystem.deleteAsync(uri, { idempotent: true }));
  let durableUri: string | undefined;
  let record: PhotoRecord;
  try {
    const copy = await persistProofPhoto(compressed.uri, { expectedBytes: compressed.bytes });
    durableUri = copy.uri;
    const info = await deps.getInfoAsync(copy.uri);
    if (!info.exists || !info.size || info.size !== compressed.bytes) {
      throw new Error('The saved proof photo is incomplete.');
    }
    record = {
      clientId: copy.clientId,
      ownerAccount: owner.ownerKey,
      deliveryId,
      localUri: copy.uri,
      bytes: info.size,
      status: 'pending',
      serverUrl: null,
      createdAt: deps.now ?? new Date().toISOString(),
    };
    await repo.insertPhoto(record);
  } catch (error) {
    if (durableUri) await deleteFile(durableUri).catch(() => {});
    throw error;
  } finally {
    if (compressed.uri !== sourceUri) await deleteFile(compressed.uri).catch(() => {});
  }
  // The photo has already been accepted even if old-file cleanup is interrupted.
  await trimPhotoCache(repo, deleteFile).catch(() => {});
  afterEnqueued();
  return record;
}

type PhotoUploadDeps = {
  repo?: OfflineRepository;
  upload?: (uri: string, clientId: string, sessionToken: string) => Promise<string>;
  deleteFile?: (uri: string) => Promise<void>;
  now?: number;
  random?: () => number;
};

export function uploadNextPendingPhoto(deps?: PhotoUploadDeps): Promise<PhotoUploadOutcome> {
  const run = photoChain.then(() => uploadUnlocked(deps));
  photoChain = run.then(() => undefined, () => undefined);
  return run;
}

async function uploadUnlocked(deps?: PhotoUploadDeps): Promise<PhotoUploadOutcome> {
  const repo = deps?.repo ?? await getRepository();
  const now = deps?.now ?? Date.now();
  const owner = await readDriverSession();
  if (!owner) return 'empty';
  const nextKey = 'photo_next_attempt_at:' + owner.ownerKey;
  const attemptsKey = 'photo_attempts:' + owner.ownerKey;
  const nextAt = await repo.getMeta(nextKey);
  if (nextAt && Date.parse(nextAt) > now) return 'failed';
  // photoChain owns the active upload. A persisted syncing row here survived an interruption.
  const next = await repo.getNextPendingPhoto(owner.ownerKey);
  if (!next) return 'empty';
  await repo.updatePhoto(next.clientId, { status: 'syncing' });
  const session = await readDriverSession();
  if (session?.ownerKey !== owner.ownerKey) return 'empty';
  const upload = deps?.upload ?? ((uri, clientId, token) =>
    deliveryService.uploadPhoto({ uri, clientId, orderId: next.deliveryId }, token));
  const deleteFile = deps?.deleteFile ?? (uri => FileSystem.deleteAsync(uri, { idempotent: true }));
  let url: string;
  try {
    url = await upload(next.localUri, next.clientId, session.token);
    if (typeof url !== 'string' || !url.trim()) {
      throw Object.assign(new Error('Photo upload returned no image URL.'), { retryable: false });
    }
  } catch (error) {
    const failure = error as { retryable?: boolean; response?: { status?: number }; status?: number };
    const retryable = failure?.status === 401 || isRetryableSyncError(failure);
    if (!retryable) {
      await repo.updatePhoto(next.clientId, { status: 'failed' });
      return 'failed';
    }
    const attempts = Number(await repo.getMeta(attemptsKey) || '0') + 1;
    await repo.setMeta(attemptsKey, String(attempts));
    const random = deps?.random ?? Math.random;
    await repo.setMeta(nextKey, new Date(now + backoffDelayMs(attempts, random())).toISOString());
    await repo.updatePhoto(next.clientId, { status: 'pending' });
    return 'failed';
  }

  // Once the URL is durable, cleanup errors must never requeue an acknowledged upload.
  await repo.updatePhoto(next.clientId, { status: 'synced', serverUrl: url });
  await repo.setMeta(attemptsKey, null);
  await repo.setMeta(nextKey, null);
  await deleteFile(next.localUri).catch(() => {});
  return 'uploaded';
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
