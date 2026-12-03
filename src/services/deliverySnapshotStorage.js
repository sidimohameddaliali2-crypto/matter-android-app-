import AsyncStorage from '@react-native-async-storage/async-storage';
import { account, generation, locked } from './deliveryQueueStorage';

const keyFor = id => `delivery_snapshot:v1:${id}`;
const current = (id, session) => !!id && String(id) === account && session === generation;
// One Android AsyncStorage row must fit its CursorWindow. Bound UTF-16 length
// conservatively (at most three UTF-8 bytes per code unit) and retain the last
// good snapshot if a route or disk exceeds the limit.
const maxLength = 500000;

export function saveDeliverySnapshot(id, deliveries, meta, session, expectedRevision) {
  return locked(async () => {
    if (!current(id, session)) throw new Error('Session changed. Please refresh.');
    const previousRaw = await AsyncStorage.getItem(keyFor(id));
    let previous;
    try { previous = previousRaw && JSON.parse(previousRaw); } catch { /* An authoritative fetch can repair this cache. */ }
    const revision = previous?.actorId === String(id) && Number.isSafeInteger(previous.revision) ? previous.revision : 0;
    // A write/ACK arrived after this GET started. Preserve that newer snapshot.
    if (expectedRevision !== undefined && revision !== expectedRevision && previous?.version === 1 && previous.actorId === String(id)) {
      return { ...previous, superseded: true };
    }
    const snapshot = { version: 1, actorId: String(id), revision: revision + 1, savedAt: new Date().toISOString(), deliveries, meta };
    const raw = JSON.stringify(snapshot);
    if (raw.length > maxLength) throw new Error('Route is too large to save offline.');
    await AsyncStorage.setItem(keyFor(id), raw);
    return snapshot;
  });
}

// Caller holds the queue lock. Persist ACKs before removing synced rows/JPEGs.
// If the cache write fails, keep the queue and photo for a later cleanup retry.
export async function persistSyncedDeliveryStatuses(queue, owner) {
  const raw = await AsyncStorage.getItem(keyFor(owner));
  if (!raw) return;
  const snapshot = JSON.parse(raw);
  if (snapshot?.version !== 1 || snapshot.actorId !== owner || !Array.isArray(snapshot.deliveries)) throw new Error('Saved route is unreadable. Synced evidence was retained.');
  let changed = false;
  for (const item of queue) {
    if (item.status !== 'synced') continue;
    const delivery = snapshot.deliveries.find(d => (d._id || d.id) === item.deliveryId);
    if (!delivery) continue;
    let status;
    if (item.action === 'completeDelivery' || item.action === 'completeDeliveryWithPhoto') {
      status = item.data?.proof?.type === 'bag_collection' ? 'collected' : delivery.type === 'Task' ? 'completed' : 'delivered';
    } else if (item.action === 'updateStatus') status = item.data?.status;
    if (status && delivery.status !== status) { delivery.status = status; changed = true; }
  }
  if (changed) {
    snapshot.revision = (snapshot.revision || 0) + 1;
    const updated = JSON.stringify(snapshot);
    if(updated.length > maxLength) throw new Error('Saved route is too large. Synced evidence was retained.');
    await AsyncStorage.setItem(keyFor(owner), updated);
  }
}

export function readDeliverySnapshot(id, session) {
  return locked(async () => {
    if (!current(id, session)) return null;
    const raw = await AsyncStorage.getItem(keyFor(id));
    if (!raw) return null;
    if (raw.length > maxLength) throw new Error('Saved route is unreadable. Connect to reload it.');
    const saved = JSON.parse(raw);
    if (!current(id, session)) return null;
    if (saved?.version !== 1 || saved.actorId !== String(id) || !Number.isFinite(Date.parse(saved.savedAt)) ||
        !Array.isArray(saved.deliveries) || saved.deliveries.some(d => !d || !(d._id || d.id))) {
      throw new Error('Saved route is unreadable. Connect to reload it.');
    }
    return saved;
  });
}
