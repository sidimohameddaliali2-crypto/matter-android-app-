import * as FileSystem from 'expo-file-system/legacy';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { account, generation, keyForAccount, locked, readQueue, visitStoredQueues } from './deliveryQueueStorage';
import { doorVisitTime } from './cameraProof';
import { createClientId } from '../offline/uuid';
import { ensureProofStorageSpace } from '../offline/storageHealth';

// Keep URI-only proof photos out of the cache so offline delivery sync can
// still upload them after the OS evicts camera/manipulator temporary files.
const directory = FileSystem.documentDirectory ? `${FileSystem.documentDirectory}delivery-photos/` : null;
export async function persistProofPhoto(uri, { expectedBytes } = {}) {
  if (!directory) throw new Error('Private photo storage is unavailable.');
  const source = await FileSystem.getInfoAsync(uri, { md5: true });
  if (!source.exists || source.isDirectory || !source.size || (expectedBytes != null && source.size !== expectedBytes)) {
    throw new Error('The proof photo could not be verified before saving.');
  }
  await ensureProofStorageSpace(source.size);
  await FileSystem.makeDirectoryAsync(directory, { intermediates: true });
  const clientId = createClientId();
  const destination = `${directory}${Date.now()}-${clientId}.jpg`;
  try {
    await FileSystem.copyAsync({ from: uri, to: destination });
    const saved = await FileSystem.getInfoAsync(destination, { md5: true });
    if (!saved.exists || saved.isDirectory || saved.size !== source.size || (source.md5 && saved.md5 && source.md5 !== saved.md5)) {
      throw new Error('The saved proof photo is incomplete.');
    }
  } catch (error) {
    await deletePhotoFile(destination);
    throw error;
  }
  return { uri: destination, clientId, bytes: source.size };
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
const validClientId = id => typeof id === 'string' && /^[a-zA-Z0-9:._-]{1,160}$/.test(id);
const identityFor = (photo, fileName) => validClientId(photo?.clientId) ? photo.clientId : 'legacy-proof:' + fileName;

function managedFileName(uri) {
  const name = directory && typeof uri === 'string' && uri.startsWith(directory) && uri.slice(directory.length);
  return validName(name) ? name : null;
}

function bindingMatches(evidence, actorId, orderId, purpose) {
  if (!evidence || typeof evidence !== 'object' || Array.isArray(evidence)) return false;
  if (!Object.keys(evidence).length) return true; // A JPEG can have no usable EXIF clock.
  if (evidence.cameraCaptureInterval) return purpose === 'collection-door' && Boolean(doorVisitTime(evidence, orderId, actorId));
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
      !validName(record.fileName) || !bindingMatches(record.evidence, actorId, orderId, record.purpose)) {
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

async function photoOwnership() {
  const queued=new Set(),pending=new Set(),selections=new Map();
  await visitStoredQueues(queue=>{
    for(const item of queue){
      const uri=queuePhotoUri(item);
      if(uri){queued.add(uri);if(item.status!=='synced'||item.collectionOpen)pending.add(uri);}
    }
  });
  const keys=(await AsyncStorage.getAllKeys()).filter(key=>key.startsWith('delivery_photo_selection:'));
  for(const key of keys){
    const raw=await AsyncStorage.getItem(key);
    if(raw===null)continue;
    let selection;
    try{selection=JSON.parse(raw);}catch{throw new Error('Saved photo ownership could not be checked. Original files were kept.');}
    if(!validName(selection?.fileName))throw new Error('Saved photo ownership could not be checked. Original files were kept.');
    selections.set(key,directory+selection.fileName);
  }
  return {queued,pending,selections};
}

async function photoHasOtherOwner(uri,ownSelectionKey){
  const ownership=await photoOwnership();
  return ownership.queued.has(uri)||[...ownership.selections].some(([key,value])=>key!==ownSelectionKey&&value===uri);
}

// Called under the queue lock before acknowledged rows are removed. If disk
// cleanup fails, the synced rows remain and can retry without another POST.
export async function releaseSyncedPhotos(queue, owner) {
  const eligible=queue.filter(item=>item.status==='synced'&&managedFileName(queuePhotoUri(item)));
  if(!eligible.length)return;
  // A URI may survive in a legacy queue or draft belonging to another login.
  // Read every reference before deleting any file; unreadable metadata blocks
  // cleanup rather than converting unknown ownership into permission to erase.
  const ownership=await photoOwnership();
  const deleted=new Set();
  for (const item of eligible) {
    const uri = queuePhotoUri(item);
    const fileName = managedFileName(uri);
    const record = await readSelection(owner, item.deliveryId);
    const selectionKey=keyFor(owner,item.deliveryId);
    if (record?.fileName === fileName) {
      await AsyncStorage.removeItem(selectionKey);
      ownership.selections.delete(selectionKey);
    }
    if(ownership.pending.has(uri)||[...ownership.selections.values()].includes(uri)||deleted.has(uri))continue;
    await FileSystem.deleteAsync(uri, { idempotent: true });
    deleted.add(uri);
  }
}

export function acceptProofPhoto(photo) {
  return locked(async () => {
    const { actorId, orderId, evidence, session } = photo?.capture || {};
    const fileName = managedFileName(photo?.uri);
    if (!actorId || !orderId || !sameSession(actorId, session) || !fileName ||
        !bindingMatches(evidence, actorId, orderId, photo.capture.purpose) || !await fileIsPresent(photo.uri)) {
      throw new Error('Unable to save this photo for the current driver and delivery.');
    }
    const previous = await readSelection(actorId, orderId);
    const replacedUri = previous && previous.fileName !== fileName && directory + previous.fileName;
    // A crash after enqueue and before release can leave both references.
    const removePrevious = replacedUri && !await photoHasOtherOwner(replacedUri,keyFor(actorId,orderId));
    if (!sameSession(actorId, session)) throw new Error('Driver changed before saving the photo.');
    await AsyncStorage.setItem(keyFor(actorId, orderId), JSON.stringify({
      version: 1, actorId, orderId, fileName, evidence,
      ...(photo.capture.purpose === 'collection-door' && {purpose:'collection-door', expectedScheduledTime:photo.capture.expectedScheduledTime}),
      clientId: identityFor(photo, fileName), ...(Number.isFinite(photo.bytes) && { bytes: photo.bytes }),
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
    return { uri, clientId: identityFor(record, record.fileName), ...(Number.isFinite(record.bytes) && { bytes: record.bytes }),
      capture: { actorId, orderId, session, evidence: record.evidence,
        ...(record.purpose === 'collection-door' && {purpose:record.purpose, expectedScheduledTime:record.expectedScheduledTime}) } };
  });
}

export function releaseProofPhoto(photo, { keepFile = false } = {}) {
  return locked(async () => {
    const { actorId, orderId, session } = photo?.capture || {};
    if (!actorId || !orderId || !sameSession(actorId, session)) return;
    const record = await readSelection(actorId, orderId);
    if (!record || directory + record.fileName !== photo.uri) return;
    const removeFile = !keepFile && !await photoHasOtherOwner(photo.uri,keyFor(actorId,orderId));
    if (!sameSession(actorId, session)) return;
    await AsyncStorage.removeItem(keyFor(actorId, orderId));
    if (removeFile) await deletePhotoFile(photo.uri);
  });
}
