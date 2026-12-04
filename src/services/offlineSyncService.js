import AsyncStorage from '@react-native-async-storage/async-storage';
import { nanoid } from '@reduxjs/toolkit';
import { backoffDelayMs } from '../offline/backoff';
import { acknowledgeWorklist } from './worklistCache';
import api from './api';
import { deliveryService } from './deliveryService';
import { completionRequestForServer, doorVisitTime } from './cameraProof';
import {
  account, generation, configureAccount, keyForAccount, locked, readQueue,
  writeQueue, removeQueue, initializeStorage, adoptStorageAdapter,
} from './deliveryQueueStorage';
import { releaseSyncedPhotos } from './photoStorage';
import { isBagCollectionStop } from './deliveryParser';
import { toBagResourceId, bagReviewResponse, hasBagExceptions, returnClockForReplay } from '../utils/bagId';

const processors = new Map();
let sequence = 0;
const listeners = new Set();
const notify = type => { for (const listener of listeners) listener({ type, account, generation }); };
const errorStatus = error => error?.response?.status || error?.status;
const operationIdFor = item => item.operationId || item.id;
const confirmedStatus = (item, receipt) => receipt?.data?.delivery?.status || receipt?.data?.status || receipt?.delivery?.status ||
  (item.action === 'updateStatus' ? item.data.status : ['completeDelivery', 'completeDeliveryWithPhoto'].includes(item.action)
    ? item.data.stopType === 'Collection' ? item.data.noBagsAvailable === true ? 'completed' : 'collected' : 'delivered' : null);
function retryAt(error, attempts) {
  const raw = error?.response?.headers?.['retry-after'];
  const seconds = Number(raw);
  const retryAfter = raw == null ? 0 : Number.isFinite(seconds) ? Date.now() + Math.max(0, seconds) * 1000 : Date.parse(raw);
  return new Date(Math.max(Date.now() + backoffDelayMs(attempts, Math.random()), retryAfter || 0)).toISOString();
}
function completionPayload(item, photoUrl) {
  const payload = completionForReplay(item.data);
  const { photo, stopType, expectedScheduledTime, occurredAt, ...data } = payload;
  const proof = photoUrl ? { ...data.proof, images: [photoUrl], photoUrl } : data.proof;
  const operationId = operationIdFor(item);
  if (stopType === 'Collection') return {
    eventId: operationId, operationId, proof,
    ...(data.noBagPhotoContract === 3 && { photoClientId: photo.clientId }),
    ...(data.reportedQuantity !== undefined && { reportedQuantity: data.reportedQuantity }),
    ...(data.incompleteIdentification !== undefined && { incompleteIdentification: data.incompleteIdentification }),
    photoUrl: photoUrl || data.photoUrl || proof?.photoUrl,
    bagIds: proof?.scannedBags || [], scannedBags: proof?.scannedBags || [], bagAcquisitions: proof?.bagAcquisitions || [],
    occurredAt: occurredAt || proof?.timestamp || item.timestamp, expectedScheduledTime,
    notes: proof?.notes || '', ...(data.location && { location: data.location }),
    ...(data.noBagsAvailable === true && { noBagsAvailable: true }),
  };
  return { ...data, operationId, proof, ...(photoUrl && { photoUrl }) };
}
function collectionContract(item) {
  if (item.data.stopType !== 'Collection') return null;
  if (item.data.noBagPhotoContract === 3) return 3;
  if (item.data.noBagsAvailable !== true &&
      (item.data.reportedQuantity !== undefined || item.data.incompleteIdentification !== undefined)) return 2;
  return 1;
}

function noBagCapture(data, deliveryId) {
  const { proof, photo } = data;
  const visitTime = doorVisitTime(proof, deliveryId, account);
  const interval = proof?.cameraCaptureInterval;
  if (data.bagId || proof?.bagId || proof?.scannedBags?.length || proof?.bagAcquisitions?.length ||
      proof?.bagIds?.length || proof?.returnedBags?.length) {
    throw new Error('A no-bag report cannot include collected bag labels. Keep the original scan for review.');
  }
  if (!account || !deliveryId || typeof photo?.uri !== 'string' || !photo.uri.startsWith('file://') ||
      typeof photo.clientId !== 'string' || !photo.clientId.trim() || photo.orderId !== deliveryId ||
      data.photoUrl || proof?.photoUrl || proof?.images?.length || proof?.photoSource !== 'camera' ||
      !visitTime || (interval && (data.location || proof.timestamp !== visitTime || (data.occurredAt && data.occurredAt !== visitTime)))) {
    throw new Error('A no-bag report needs the original door photo taken for this driver and collection.');
  }
  if (data.location && !proof.handsetFix) {
    throw new Error('The no-bag photo cannot use a location recorded after capture.');
  }
  if (data.incompleteIdentification || (data.reportedQuantity != null && data.reportedQuantity !== 0)) {
    throw new Error('A no-bag report must record zero bags.');
  }
  return { ...data, ...(interval && { occurredAt: visitTime }), noBagPhotoContract: 3, reportedQuantity: 0, incompleteIdentification: false };
}

const collectionReview = receipt => ({
  status: 'needs_review', collectionOpen: true, bagUnderReview: true, retryable: false, reviewReceipt: receipt,
});
export const isRetryableError = error => {
  if (error?.retryable === false) return false;
  const status = error?.response?.status || error?.status;
  return !status || status === 408 || status === 429 || status >= 500;
};

// Old queues recorded a typed label as QR-verified. Deliver the original
// label for review without inventing a new acquisition time or method.
const completionForReplay = data => {
  const request = completionRequestForServer(data);
  const proof = request.proof;
  if (!(data.bagId || proof?.bagId) || !proof || proof.bagAcquisitions?.length) return request;
  return { ...request, proof: {
    ...proof, verified: false,
    type: proof.type === 'qr_and_photo' ? 'photo_only' : proof.type,
    deliveryMethod: proof.deliveryMethod === 'qr_verified' ? 'photo_only' : proof.deliveryMethod,
    notes: proof.notes === 'Delivery verified with QR code' ? 'Bag ID submitted without camera verification' : proof.notes,
  } };
};

export const offlineSyncService = {
  SYNC_QUEUE_KEY: 'delivery_sync_queue',
  MAX_SYNC_RETRIES: 5,
  getSessionGeneration: () => generation,
  getAccountId: () => account,
  subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
  async configureAccount(id) {
    await configureAccount(id);
    notify('account');
  },
  async resumeAfterAuthentication(id) {
    if (!id || String(id) !== account) return;
    const key = keyForAccount();
    await locked(async () => {
      const queue = await readQueue(key);
      let changed = false;
      for (const item of queue) {
        if (item.status === 'waiting_auth' || (item.status === 'failed' && item.error === 'Request failed with status code 401')) {
          Object.assign(item, { status: 'pending', retryable: true, error: null, nextAttemptAt: null });
          changed = true;
        }
      }
      if (changed) await writeQueue(key, queue);
    });
    notify('enqueue');
  },
  async addToSyncQueue(deliveryId, action, data, expectedGeneration = generation, reviewReceipt = null) {
    const key = keyForAccount();
    let normalized = action === 'returnBag' ? { ...data, bagId: toBagResourceId(data.bagId) } : data;
    if (data.stopType === 'Collection' && data.noBagsAvailable === true) {
      if (action !== 'completeDeliveryWithPhoto') throw new Error('A no-bag report requires a door photo.');
      normalized = noBagCapture(data, deliveryId);
    }
    const captureId = normalized.stopType === 'Collection' ? normalized.operationId : null;
    const resourceId = action === 'returnBag' ? normalized.bagId : deliveryId;
    const saved = await locked(async () => {
      if (expectedGeneration !== generation) throw Object.assign(new Error('Session changed. Please try again.'), { retryable: false });
      const queue = await readQueue(key);
      // A changed proof/status is a separate event. Never overwrite original
      // acquisitions simply because an earlier request has not reached ops yet.
      const existing = !reviewReceipt && queue.find(item => item.deliveryId === resourceId && item.action === action &&
        ['pending', 'failed', 'syncing', 'waiting_auth', 'needs_review', 'synced'].includes(item.status) &&
        ((captureId && item.operationId === captureId) || JSON.stringify(item.data) === JSON.stringify(normalized)));
      if (existing) return existing;
      const item = { id: `${resourceId}_${action}_${Date.now()}_${++sequence}`, deliveryId: resourceId, action, data: normalized, timestamp: new Date().toISOString(), operationId: captureId || `mobile:${nanoid()}`, status: 'pending', retries: 0,
        ...(reviewReceipt && collectionReview(reviewReceipt)) };
      queue.push(item);
      await writeQueue(key, queue);
      return item;
    });
    notify('enqueue');
    return saved;
  },
  async submitQueued(item, { background = false } = {}) {
    if (item.retryable === false && !['waiting_auth', 'needs_review'].includes(item.status)) throw new Error(item.error || 'This action needs correction.');
    if (item.status === 'synced') return { ...(item.serverReceipt || {}), queueItem: item };
    if (item.status === 'needs_review') return { ...(item.reviewReceipt || {}), collectionOpen: !!item.collectionOpen, queueItem: item };
    if (background) return { queued: true, queueItem: item };
    await this.processSyncQueue({ onlyId: item.id });
    const current = (await this.getSyncQueue()).find(entry => entry.id === item.id) || item;
    if (current.status === 'synced') return { ...(current.serverReceipt || {}), queueItem: current };
    if (current.status === 'needs_review') return { ...(current.reviewReceipt || {}), collectionOpen: !!current.collectionOpen, queueItem: current };
    if (current.retryable === false && current.status !== 'waiting_auth') throw new Error(current.error || 'This action needs correction.');
    return { queued: true, queueItem: current };
  },
  async getSyncQueue() {
    const key = keyForAccount();
    return locked(() => readQueue(key));
  },
  processSyncQueue({ automatic = false, onlyId = null } = {}) {
    const key = keyForAccount();
    if (processors.has(key)) return processors.get(key);
    const currentGeneration = generation;
    const run = (async () => {
      const queue = await locked(() => readQueue(key));
      // A persisted 'syncing' item is an interrupted attempt. One processor
      // prevents overlapping replay; transient failures remain retryable.
      let attempted = 0;
      const waitingResources = new Set();
      const selectedResource = onlyId && queue.find(item => item.id === onlyId)?.deliveryId;
      for (const item of queue) {
        if (automatic && attempted >= 20) break;
        if (currentGeneration !== generation) break;
        if (onlyId && item.deliveryId !== selectedResource) continue;
        if (waitingResources.has(item.deliveryId)) continue;
        if (['synced', 'needs_review', 'collection_closed', 'waiting_auth'].includes(item.status) || item.retryable === false) continue;
        if ((automatic || item.lastErrorStatus === 429) && Date.parse(item.nextAttemptAt || '') > Date.now()) { waitingResources.add(item.deliveryId); continue; }
        attempted += 1;
        try { await this.syncItem(item, key, currentGeneration); } catch (error) {
          if (error?.queueStorageFailure) throw error;
          waitingResources.add(item.deliveryId);
          // One dead connection is enough evidence. Keep the remaining batch on disk.
          if (!errorStatus(error) || errorStatus(error) === 401) break;
        }
      }
      const result = await locked(() => readQueue(key));
      if (currentGeneration === generation) notify('processed');
      return result;
    })();
    processors.set(key, run);
    run.finally(() => { if (processors.get(key) === run) processors.delete(key); }).catch(() => {});
    return run;
  },
  async syncItem(item, key = keyForAccount(), currentGeneration = generation) {
    if (currentGeneration !== generation) return;
    await this.updateSyncItemStatus(item.id, 'syncing', null, { key });
    const submittingDriver = account;
    let attemptToken = null;
    try {
      const token = await AsyncStorage.getItem('token');
      attemptToken = token;
      const options = token ? { headers: { Authorization: `Bearer ${token}` } } : undefined;
      if (currentGeneration !== generation) return;
      const interval = item.data?.proof?.cameraCaptureInterval;
      if (interval && (collectionContract(item) !== 3 || item.data.noBagsAvailable !== true ||
          !doorVisitTime(item.data.proof, item.deliveryId, account) || interval.finishedAt !== item.data.occurredAt ||
          interval.finishedAt !== item.data.proof.timestamp || item.data.location)) {
        throw Object.assign(new Error('The saved door photo does not match this visit or account.'), { retryable: false });
      }
      const binding = item.data?.proof?.cameraBinding;
      if (binding && (binding.orderId !== item.deliveryId || binding.actorId !== account)) {
        throw Object.assign(new Error('Photo belongs to another delivery or account.'), { retryable: false });
      }
      let response;
      switch (item.action) {
        case 'completeDelivery':
        case 'completeDeliveryWithPhoto': {
          let photoUrl = item.data.photoUrl || null;
          if (!photoUrl && item.action === 'completeDeliveryWithPhoto' && item.data.photo) {
            const originalPhoto = typeof item.data.photo === 'string' ? { uri: item.data.photo } : item.data.photo;
            photoUrl = await deliveryService.uploadPhoto({ ...originalPhoto, clientId: originalPhoto.clientId || `photo:${operationIdFor(item)}`, orderId: item.deliveryId }, token);
            if (currentGeneration !== generation) return;
            await locked(async () => {
              const queue = await readQueue(key);
              const saved = queue.find(i => i.id === item.id);
              if (saved) saved.data.photoUrl = photoUrl;
              await writeQueue(key, queue);
            });
          }
          if (currentGeneration !== generation) return;
          const payload = completionPayload(item, photoUrl);
          const contract = collectionContract(item);
          const endpoint = contract > 1 ? `collect/v${contract}` : contract === 1 ? 'collect' : 'complete';
          response = options ? await api.post(`/deliveries/${item.deliveryId}/${endpoint}`, payload, options) : await api.post(`/deliveries/${item.deliveryId}/${endpoint}`, payload);
          const delivery = response.data?.data?.delivery;
          const receipt = delivery?.collectionDetails?.completionReceipt;
          if (contract === 3 && (String(response.headers?.['x-matter-collection-contract']) !== '3' ||
              delivery?._id !== item.deliveryId || !submittingDriver || receipt?.actor !== submittingDriver ||
              receipt.noBagsAvailable !== true || receipt.eventId !== operationIdFor(item) ||
              !photoUrl || delivery.collectionDetails.collectedPhotoUrl !== photoUrl ||
              (interval && Date.parse(receipt.occurredAt) !== Date.parse(interval.finishedAt)))) {
            throw new Error('The server did not confirm the original door photo and visit. The evidence is still saved on this phone.');
          }
          if (contract === 2 && receipt?.eventId !== operationIdFor(item)) {
            throw new Error('The server did not confirm the original pickup receipt. The evidence is still saved on this phone.');
          }
          break;
        }
        case 'updateStatus': {
          const payload = { ...item.data, operationId: operationIdFor(item) };
          response = options ? await api.patch(`/deliveries/${item.deliveryId}/status`, payload, options) : await api.patch(`/deliveries/${item.deliveryId}/status`, payload);
          break;
        }
        case 'returnBag': {
          const bagId = toBagResourceId(item.data.bagId);
          const payload = { ...item.data, ...returnClockForReplay(item.data, item.timestamp),
            bagId, eventId: item.data.eventId || operationIdFor(item) };
          response = options ? await api.patch(`/bags/${bagId}/return`, payload, options) : await api.patch(`/bags/${bagId}/return`, payload);
          break;
        }
        case 'updateLocation': response = options ? await api.put(`/drivers/${item.data.driverId}/location`, item.data, options) : await api.put(`/drivers/${item.data.driverId}/location`, item.data); break;
        default: throw Object.assign(new Error(`Unknown sync action: ${item.action}`), { retryable: false });
      }
      if (item.action === 'returnBag' && hasBagExceptions(response.data)) {
        await this.updateSyncItemStatus(item.id, 'needs_review', null, { key, reviewReceipt: response.data, collectionOpen: false });
      } else {
        await this.updateSyncItemStatus(item.id, 'synced', null, { key, review: hasBagExceptions(response.data), serverReceipt: response.data, confirmedStatus: confirmedStatus(item, response.data), nextAttemptAt: null });
      }
      return response.data;
    } catch (error) {
      if (error?.queueStorageFailure) throw error;
      const status = errorStatus(error);
      const contract = collectionContract(item);
      const unsupportedRoute = status === 404 || (contract === 3 && status === 405);
      if (contract > 1 && unsupportedRoute && String(error.response?.headers?.['x-matter-collection-contract']) !== String(contract)) {
        await this.updateSyncItemStatus(item.id, 'failed', 'Pickup evidence is saved. Waiting for server support for this capture.', {
          key, retryable: true, lastErrorStatus: status, incrementRetry: true,
          nextAttemptAt: new Date(Date.now() + 5 * 60_000).toISOString(),
        });
        throw error;
      }
      const review = bagReviewResponse(error);
      if (review && contract !== 3 && (contract !== 2 || review.data?.delivery?.collectionDetails?.syncReview?.eventId === operationIdFor(item)) &&
          ['returnBag', 'completeDelivery', 'completeDeliveryWithPhoto'].includes(item.action)) {
        if (item.action === 'returnBag') {
          await this.updateSyncItemStatus(item.id, 'needs_review', null, { key, reviewReceipt: review, collectionOpen: false });
        } else {
          await this.updateSyncItemStatus(item.id, 'needs_review', null, { key, reviewReceipt: review });
        }
        return review;
      }
      const currentToken = status === 401 ? await AsyncStorage.getItem('token') : null;
      const newerAuthentication = status === 401 && currentGeneration !== generation && key === keyForAccount() &&
        !!currentToken && currentToken !== attemptToken;
      const retryable = newerAuthentication || isRetryableError(error);
      await this.updateSyncItemStatus(item.id, newerAuthentication ? 'pending' : status === 401 ? 'waiting_auth' : 'failed', error?.response?.data?.message || error.message || 'Request rejected', {
        key, incrementRetry: true, retryable, lastErrorStatus: status || null,
        nextAttemptAt: newerAuthentication ? null : retryable ? retryAt(error, (item.retries || 0) + 1) : null,
      });
      throw error;
    }
  },
  async updateSyncItemStatus(itemId, status, error = null, { incrementRetry = false, retryable, review, reviewReceipt, collectionOpen = true, serverReceipt, confirmedStatus, nextAttemptAt, lastErrorStatus, key = keyForAccount() } = {}) {
    return locked(async () => {
      const queue = await readQueue(key);
      const item = queue.find(i => i.id === itemId);
      if (!item) return;
      item.status = status;
      item.revision = (item.revision || 0) + 1;
      item.error = error;
      if (incrementRetry) item.retries = (item.retries || 0) + 1;
      if (retryable !== undefined) item.retryable = retryable;
      if (review) item.bagUnderReview = true;
      if (reviewReceipt) Object.assign(item, collectionReview(reviewReceipt), { collectionOpen });
      if (serverReceipt !== undefined) item.serverReceipt = serverReceipt;
      if (confirmedStatus) item.confirmedStatus = confirmedStatus;
      if (nextAttemptAt !== undefined) item.nextAttemptAt = nextAttemptAt;
      if (lastErrorStatus !== undefined) item.lastErrorStatus = lastErrorStatus;
      item.lastAttempt = new Date().toISOString();
      await writeQueue(key, queue);
    }).catch(error => { throw Object.assign(error, { queueStorageFailure: true }); });
  },
  async getSyncStatus(deliveryId) {
    const items = (await this.getSyncQueue()).filter(item => item.deliveryId === deliveryId);
    const status = ['needs_review', 'waiting_auth', 'failed', 'syncing', 'pending'].find(s => items.some(item => item.status === s)) || 'synced';
    return { status, items };
  },
  async checkCollectionReview(itemId) {
    const key = keyForAccount();
    const session = generation;
    const items = await locked(() => readQueue(key));
    const item = items.find(entry => entry.id === itemId && entry.status === 'needs_review');
    if (!item || session !== generation) throw new Error('This review is no longer available.');
    const delivery = await deliveryService.getDelivery(item.deliveryId);
    return locked(async () => {
      if (session !== generation) throw new Error('Session changed. Please refresh.');
      if ((delivery?._id || delivery?.id) !== item.deliveryId || !isBagCollectionStop(delivery)) throw new Error('Could not verify this collection.');
      if (!['collected', 'delivered', 'completed'].includes(delivery.status)) return null;
      const queue = await readQueue(key);
      const record = queue.find(entry => entry.id === item.id);
      if (!record) throw new Error('This review is no longer available.');
      // The stop and the warehouse's bag exception can close independently.
      // Archive the evidence even after the driver verifies the stop closed.
      Object.assign(record, { status: 'collection_closed', collectionOpen: false, confirmedCollectionStatus: delivery.status });
      await writeQueue(key, queue);
      return record;
    });
  },
  async clearSyncedItems() {
    const key = keyForAccount();
    const owner = account;
    return locked(async () => {
      const queue = await readQueue(key);
      if (owner) {
        await acknowledgeWorklist(owner, queue);
        await releaseSyncedPhotos(queue, owner);
      }
      await writeQueue(key, queue.filter(item => item.status !== 'synced'));
    });
  },
  async clearAll() {
    const key = keyForAccount();
    return locked(() => removeQueue(key));
  },
  getAccount: () => account,
  initializeStorage,
  adoptStorageAdapter,
};
