import AsyncStorage from '@react-native-async-storage/async-storage';
import api from './api';
import { deliveryService } from './deliveryService';
import { isBagCollectionStop } from './deliveryParser';
import { toBagResourceId, bagReviewResponse, hasBagExceptions } from '../utils/bagId';

let storageLock = Promise.resolve();
let account = null;
let generation = 0;
const processors = new Map();
let sequence = 0;
const keyForAccount = () => account ? `delivery_sync_queue:${account}` : 'delivery_sync_queue';
// Serialize every read/modify/write, including clearing and status updates.
const locked = operation => {
  const result = storageLock.then(operation);
  storageLock = result.catch(() => {});
  return result;
};
const readQueue = async key => {
  const raw = await AsyncStorage.getItem(key);
  const queue = raw ? JSON.parse(raw) : [];
  if (!Array.isArray(queue)) throw new Error('Invalid offline queue. Saved actions have not been overwritten.');
  // Older versions marked an open collection synced. Recover any entries
  // that survived cleanup, even when the old app did not save the receipt.
  return queue.map(item => item.status === 'synced' && item.collectionOpen
    ? { ...item, status: 'needs_review', retryable: false } : item);
};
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
  const proof = data.proof;
  if (!(data.bagId || proof?.bagId) || !proof || proof.bagAcquisitions?.length) return data;
  return { ...data, proof: {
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
  // Keep unsent work for its owner. Retain the old unscoped queue without
  // assigning it to an arbitrary login, since its owner cannot be determined.
  async configureAccount(id) {
    const nextAccount = id ? String(id) : null;
    if (nextAccount === account) { await storageLock; return; }
    account = nextAccount;
    generation += 1;
    await storageLock;
  },
  async addToSyncQueue(deliveryId, action, data, expectedGeneration = generation, reviewReceipt = null) {
    const key = keyForAccount();
    const normalized = action === 'returnBag' ? { ...data, bagId: toBagResourceId(data.bagId) } : data;
    const resourceId = action === 'returnBag' ? normalized.bagId : deliveryId;
    return locked(async () => {
      if (expectedGeneration !== generation) throw Object.assign(new Error('Session changed. Please try again.'), { retryable: false });
      const queue = await readQueue(key);
      const existing = !reviewReceipt && queue.find(item => item.deliveryId === resourceId && item.action === action && ['pending', 'failed', 'syncing'].includes(item.status)
        && (action !== 'returnBag' || item.data.eventId === normalized.eventId));
      if (existing?.status === 'syncing' && JSON.stringify(existing.data) === JSON.stringify(normalized)) return existing;
      if (existing && existing.status !== 'syncing') {
        Object.assign(existing, { data: normalized, status: 'pending', error: null, retryable: true });
        await AsyncStorage.setItem(key, JSON.stringify(queue));
        return existing;
      }
      const item = { id: `${resourceId}_${action}_${Date.now()}_${++sequence}`, deliveryId: resourceId, action, data: normalized, timestamp: new Date().toISOString(), status: 'pending', retries: 0,
        ...(reviewReceipt && collectionReview(reviewReceipt)) };
      queue.push(item);
      await AsyncStorage.setItem(key, JSON.stringify(queue));
      return item;
    });
  },
  async getSyncQueue() {
    const key = keyForAccount();
    return locked(() => readQueue(key));
  },
  processSyncQueue() {
    const key = keyForAccount();
    if (processors.has(key)) return processors.get(key);
    const currentGeneration = generation;
    const run = (async () => {
      const queue = await locked(() => readQueue(key));
      // A persisted 'syncing' item is an interrupted attempt. One processor
      // prevents overlapping replay; transient failures remain retryable.
      for (const item of queue) {
        if (currentGeneration !== generation) break;
        if (item.status === 'synced' || item.status === 'needs_review' || item.retryable === false) continue;
        try { await this.syncItem(item, key, currentGeneration); } catch { /* Failure is persisted; continue the batch. */ }
      }
      return locked(() => readQueue(key));
    })();
    processors.set(key, run);
    run.finally(() => { if (processors.get(key) === run) processors.delete(key); }).catch(() => {});
    return run;
  },
  async syncItem(item, key = keyForAccount(), currentGeneration = generation) {
    if (currentGeneration !== generation) return;
    await this.updateSyncItemStatus(item.id, 'syncing', null, { key });
    try {
      const token = await AsyncStorage.getItem('token');
      const options = token ? { headers: { Authorization: `Bearer ${token}` } } : undefined;
      if (currentGeneration !== generation) return;
      let response;
      switch (item.action) {
        case 'completeDelivery': {
          const payload = completionForReplay(item.data);
          response = options ? await api.post(`/deliveries/${item.deliveryId}/complete`, payload, options) : await api.post(`/deliveries/${item.deliveryId}/complete`, payload);
          break;
        }
        case 'completeDeliveryWithPhoto': {
          const { photo, proof, bagId, location } = completionForReplay(item.data);
          const photoUrl = item.data.photoUrl || (photo ? await deliveryService.uploadPhoto(photo, token) : null);
          if (currentGeneration !== generation) return;
          if (photoUrl) await locked(async () => {
            const queue = await readQueue(key);
            const saved = queue.find(i => i.id === item.id);
            if (saved) saved.data.photoUrl = photoUrl;
            await AsyncStorage.setItem(key, JSON.stringify(queue));
          });
          const payload = {
            status: 'delivered',
            proof: { ...proof, images: photoUrl ? [photoUrl] : (proof?.images || []), photoUrl: photoUrl || proof?.photoUrl || null },
            ...(photoUrl && { photoUrl }), ...(bagId && { bagId }), ...(location && { location }),
          };
          response = options ? await api.post(`/deliveries/${item.deliveryId}/complete`, payload, options) : await api.post(`/deliveries/${item.deliveryId}/complete`, payload);
          break;
        }
        case 'updateStatus': response = options ? await api.put(`/deliveries/${item.deliveryId}/status`, item.data, options) : await api.put(`/deliveries/${item.deliveryId}/status`, item.data); break;
        case 'returnBag': {
          const bagId = toBagResourceId(item.data.bagId);
          response = options ? await api.patch(`/bags/${bagId}/return`, { ...item.data, bagId }, options) : await api.patch(`/bags/${bagId}/return`, { ...item.data, bagId });
          break;
        }
        case 'updateLocation': response = options ? await api.put(`/drivers/${item.data.driverId}/location`, item.data, options) : await api.put(`/drivers/${item.data.driverId}/location`, item.data); break;
        default: throw Object.assign(new Error(`Unknown sync action: ${item.action}`), { retryable: false });
      }
      await this.updateSyncItemStatus(item.id, 'synced', null, { key, review: hasBagExceptions(response.data) });
      return response.data;
    } catch (error) {
      const review = bagReviewResponse(error);
      if (review && ['returnBag', 'completeDelivery', 'completeDeliveryWithPhoto'].includes(item.action)) {
        if (item.action === 'returnBag') {
          await this.updateSyncItemStatus(item.id, 'synced', null, { key, review: true });
        } else {
          await this.updateSyncItemStatus(item.id, 'needs_review', null, { key, reviewReceipt: review });
        }
        return review;
      }
      await this.updateSyncItemStatus(item.id, 'failed', error.message, { key, incrementRetry: true, retryable: isRetryableError(error) });
      throw error;
    }
  },
  async updateSyncItemStatus(itemId, status, error = null, { incrementRetry = false, retryable, review, reviewReceipt, key = keyForAccount() } = {}) {
    return locked(async () => {
      const queue = await readQueue(key);
      const item = queue.find(i => i.id === itemId);
      if (!item) return;
      item.status = status;
      item.error = error;
      if (incrementRetry) item.retries = (item.retries || 0) + 1;
      if (retryable !== undefined) item.retryable = retryable;
      if (review) item.bagUnderReview = true;
      if (reviewReceipt) Object.assign(item, collectionReview(reviewReceipt));
      item.lastAttempt = new Date().toISOString();
      await AsyncStorage.setItem(key, JSON.stringify(queue));
    });
  },
  async getSyncStatus(deliveryId) {
    const items = (await this.getSyncQueue()).filter(item => item.deliveryId === deliveryId);
    const status = ['needs_review', 'failed', 'syncing', 'pending'].find(s => items.some(item => item.status === s)) || 'synced';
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
      await AsyncStorage.setItem(key, JSON.stringify(queue));
      return record;
    });
  },
  async clearSyncedItems() {
    const key = keyForAccount();
    return locked(async () => AsyncStorage.setItem(key, JSON.stringify((await readQueue(key)).filter(item => item.status !== 'synced'))));
  },
  async clearAll() {
    const key = keyForAccount();
    return locked(() => AsyncStorage.removeItem(key));
  },
};
