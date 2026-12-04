import * as FileSystem from 'expo-file-system';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { account, generation, keyForAccount, locked, readQueue } from './deliveryQueueStorage';

// Keep URI-only proof photos out of the cache so offline delivery sync can
// still upload them after the OS evicts camera/manipulator temporary files.
const directory = FileSystem.documentDirectory ? `${FileSystem.documentDirectory}delivery-photos/` : null;
export async function persistProofPhoto(uri) {
  if (!directory) throw new Error('Private photo storage is unavailable.');
  await FileSystem.makeDirectoryAsync(directory, { intermediates: true });
  const destination = `${directory}${Date.now()}-${Math.random().toString(36).slice(2)}.jpg`;
  try {
    await FileSystem.copyAsync({ from: uri, to: destination });
  } catch (error) {
    await deletePhotoFile(destination);
    throw error;
  }
  return { uri: destination };
}

export async function deletePhotoFile(uri) {
  if (!uri) return;
  await FileSystem.deleteAsync(uri, { idempotent: true }).catch(() => {});
}

// A pending QR step owns one accepted JPEG per driver and delivery. Replacing
// its pointer is a single storage write, after the new file exists. The sync
// queue remains the owner of uploads once a completion has been queued.
const keyFor = (actorId, orderId) => 'delivery_photo_selection:' + JSON.stringify([actorId, orderId]);
const validName = name => typeof name === 'string' && /^[a-zA-Z0-9_-]+\.jpg$/.test(name);
const sameSession = (actorId, session) => actorId === account && session === generation;

function managedFileName(uri) {
  const name = directory && typeof uri === 'string' && uri.startsWith(directory) && uri.slice(directory.length);
  return validName(name) ? name : null;
}

function bindingMatches(evidence, actorId, orderId) {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return false;
  if (!Object.keys(evidence).length) return true; // A JPEG can have no usable EXIF clock.
  const binding = evidence.cameraBinding;
  return binding?.actorId === actorId && binding.orderId === orderId &&
    typeof evidence.photoCapturedAt === 'string' && binding.capturedAt === evidence.photoCapturedAt;
}

async function readSelection(actorId, orderId) {
  const raw = await AsyncStorage.getItem(keyFor(actorId, orderId));
  if (!raw) return null;
  let record;
  try {
    record = JSON.parse(raw);
  } catch {
    return null;
  }
  if (record?.version !== 1 || record.actorId !== actorId || record.orderId !== orderId ||
      !validName(record.fileName) || !bindingMatches(record.evidence, actorId, orderId)) {
    // Keep the files intact. An explicit retake can replace an unreadable pointer.
    return null;
  }
  return record;
}

async function fileIsPresent(uri) {
  const info = await FileSystem.getInfoAsync(uri);
  return info.exists && !info.isDirectory && info.size > 0;
}

function queuePhotoUri(item) {
  if (item.action !== 'completeDeliveryWithPhoto') return null;
  return item.data?.photo?.uri || item.data?.photo;
}

async function queuedUploadOwns(uri, orderId) {
  const queue = await readQueue(keyForAccount());
  return queue.some(item => (!orderId || item.deliveryId === orderId) && queuePhotoUri(item) === uri);
}

// Called under the queue lock before acknowledged rows are removed. If disk
// cleanup fails, the synced rows remain and can retry without another POST.
export async function releaseSyncedPhotos(queue, owner) {
  const pendingPhotos = new Set(queue.filter(item => item.status !== 'synced').map(queuePhotoUri));
  for (const item of queue) {
    const uri = queuePhotoUri(item);
    const fileName = managedFileName(uri);
    if (item.status !== 'synced' || !fileName || pendingPhotos.has(uri)) continue;
    const record = await readSelection(owner, item.deliveryId);
    if (record?.fileName === fileName) await AsyncStorage.removeItem(keyFor(owner, item.deliveryId));
    await FileSystem.deleteAsync(uri, { idempotent: true });
  }
}

export function acceptProofPhoto(photo) {
  return locked(async () => {
    const { actorId, orderId, evidence, session } = photo?.capture || {};
    const fileName = managedFileName(photo?.uri);
    if (!actorId || !orderId || !sameSession(actorId, session) || !fileName ||
        !bindingMatches(evidence, actorId, orderId) || !await fileIsPresent(photo.uri)) {
      throw new Error('Unable to save this photo for the current driver and delivery.');
    }
    const previous = await readSelection(actorId, orderId);
    const replacedUri = previous && previous.fileName !== fileName && directory + previous.fileName;
    // A crash after enqueue and before release can leave both references.
    const removePrevious = replacedUri && !await queuedUploadOwns(replacedUri);
    if (!sameSession(actorId, session)) throw new Error('Driver changed before saving the photo.');
    await AsyncStorage.setItem(keyFor(actorId, orderId), JSON.stringify({
      version: 1, actorId, orderId, fileName, evidence,
    }));
    if (removePrevious) await deletePhotoFile(replacedUri);
  });
}

export function restoreProofPhoto(actorId, orderId) {
  const session = generation;
  return locked(async () => {
    if (!directory || !actorId || !orderId || !sameSession(actorId, session)) return null;
    const record = await readSelection(actorId, orderId);
    if (!record) return null;
    const uri = directory + record.fileName;
    if (!await fileIsPresent(uri)) return null;
    const handedOff = await queuedUploadOwns(uri, orderId);
    if (!sameSession(actorId, session)) return null;
    if (handedOff) {
      await AsyncStorage.removeItem(keyFor(actorId, orderId));
      return null;
    }
    return { uri, capture: { actorId, orderId, session, evidence: record.evidence } };
  });
}

export function releaseProofPhoto(photo, { keepFile = false } = {}) {
  return locked(async () => {
    const { actorId, orderId, session } = photo?.capture || {};
    if (!actorId || !orderId || !sameSession(actorId, session)) return;
    const record = await readSelection(actorId, orderId);
    if (!record || directory + record.fileName !== photo.uri) return;
    const removeFile = !keepFile && !await queuedUploadOwns(photo.uri);
    if (!sameSession(actorId, session)) return;
    await AsyncStorage.removeItem(keyFor(actorId, orderId));
    if (removeFile) await deletePhotoFile(photo.uri);
  });
}
