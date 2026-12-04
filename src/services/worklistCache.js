import AsyncStorage from '@react-native-async-storage/async-storage';

const PREFIX = 'driver_worklist:v1:';
const ACK_PREFIX = 'driver_worklist_receipts:v1:';
const keyFor = (ownerId, driverId) => PREFIX + JSON.stringify([String(ownerId), String(driverId)]);
export const dubaiServiceDate = (now = Date.now()) => new Date(now + 240 * 60_000).toISOString().slice(0, 10);
let lock = Promise.resolve();
const serialized = work => { const result = lock.then(work); lock = result.catch(() => {}); return result; };
const ackKey = ownerId => ACK_PREFIX + JSON.stringify(String(ownerId));
async function readReceipts(ownerId) {
  const raw = await AsyncStorage.getItem(ackKey(ownerId));
  if (!raw) return { revision: 0, items: {} };
  const saved = JSON.parse(raw);
  if (!Number.isInteger(saved.revision) || !saved.items || typeof saved.items !== 'object') {
    throw new Error('Saved worklist receipts are unreadable. Keep this phone for recovery.');
  }
  return saved;
}
export async function recentCollectionReceipts(ownerId, now = Date.now()) {
  if (!ownerId) return [];
  await lock;
  const { items } = await readReceipts(ownerId);
  return Object.entries(items)
    .filter(([, receipt]) => receipt.collectionDetails?.completionReceipt?.eventId && Date.parse(receipt.confirmedAt) >= now - 2 * 86400_000)
    .map(([deliveryId, receipt]) => ({ deliveryId, ...receipt }))
    .sort((a, b) => Date.parse(b.confirmedAt) - Date.parse(a.confirmedAt));
}
export async function worklistRevision(ownerId) {
  if (!ownerId) return 0;
  await lock;
  return (await readReceipts(ownerId)).revision;
}
const applyReceipts = (deliveries, receipts, sinceRevision) => deliveries.map(delivery => {
  const receipt = receipts.items[delivery._id || delivery.id];
  return receipt && receipt.revision > sinceRevision ? { ...delivery, status: receipt.status, ...(receipt.collectionDetails && { collectionDetails: receipt.collectionDetails }) } : delivery;
});

function parse(raw, ownerId, driverId) {
  if (!raw) return null;
  const saved = JSON.parse(raw);
  if (saved?.version !== 1 || saved.ownerId !== String(ownerId) || saved.driverId !== String(driverId) ||
      !Array.isArray(saved.snapshots) || saved.snapshots.some(s => !Array.isArray(s.deliveries) || !s.fetchedAt || !s.serviceDate)) {
    throw new Error('Saved worklist is unreadable. Connect to reload it.');
  }
  return saved;
}

export async function loadWorklist(ownerId, driverId, now = Date.now()) {
  if (!ownerId || !driverId) return null;
  await lock;
  const saved = parse(await AsyncStorage.getItem(keyFor(ownerId, driverId)), ownerId, driverId);
  if (!saved) return null;
  const today = dubaiServiceDate(now);
  const snapshot = saved.snapshots.find(s => s.serviceDate === today) || saved.snapshots[0];
  if (!snapshot) return null;
  // Preserve the exact server roster, including earlier unfinished collections.
  // A previous day's snapshot is useful recovery evidence, never today's approval.
  return { ...snapshot, worklistStatus: {
    source: 'cache', fetchedAt: snapshot.fetchedAt, serviceDate: snapshot.serviceDate, stale: true,
    warning: snapshot.serviceDate === today ? 'Showing saved stops. New assignments and changes need internet.'
      : `Showing stops saved for ${snapshot.serviceDate}. Connect to confirm today's work.`,
  } };
}

export function saveWorklist(ownerId, driverId, deliveries, meta, now = Date.now(), sinceRevision = Infinity) {
  if (!ownerId || !driverId) return Promise.resolve(null);
  return serialized(async () => {
    const key = keyFor(ownerId, driverId);
    let previous;
    try { previous = parse(await AsyncStorage.getItem(key), ownerId, driverId); } catch { previous = null; }
    // A GET that started before a completion acknowledgement may return the old
    // status. Its result must not erase the receipt after the outbox is cleaned.
    const receipts = await readReceipts(ownerId);
    const snapshot = { serviceDate: dubaiServiceDate(now), fetchedAt: new Date(now).toISOString(),
      deliveries: applyReceipts(deliveries, receipts, sinceRevision), meta };
    const snapshots = [snapshot, ...(previous?.snapshots || []).filter(s => s.serviceDate !== snapshot.serviceDate)].slice(0, 2);
    await AsyncStorage.setItem(key, JSON.stringify({ version: 1, ownerId: String(ownerId), driverId: String(driverId), snapshots }));
    return snapshot;
  });
}

export function acknowledgeWorklist(ownerId, items) {
  if (!ownerId) return Promise.resolve();
  const changes = items.filter(item => item.status === 'synced' && item.confirmedStatus);
  if (!changes.length) return Promise.resolve();
  return serialized(async () => {
    const receipts = await readReceipts(ownerId);
    // Queue order is event order. The sender keeps events for each stop ordered.
    // The last successful event for a stop is its latest acknowledged status.
    for (const item of changes) receipts.items[item.deliveryId] = {
      status: item.confirmedStatus,
      ...(item.serverReceipt?.data?.delivery?.collectionDetails && { collectionDetails: item.serverReceipt.data.delivery.collectionDetails }),
      revision: ++receipts.revision, confirmedAt: item.lastAttempt || new Date().toISOString(),
    };
    // Only overlapping requests need this journal. Keep two days for recovery;
    // snapshots themselves retain their final acknowledged statuses.
    const cutoff = Date.now() - 2 * 86400_000;
    for (const [id, receipt] of Object.entries(receipts.items)) {
      if (Date.parse(receipt.confirmedAt) < cutoff) delete receipts.items[id];
    }
    await AsyncStorage.setItem(ackKey(ownerId), JSON.stringify(receipts));
    const keys = (await AsyncStorage.getAllKeys()).filter(key => key.startsWith(PREFIX));
    for (const key of keys) {
      let saved;
      try { saved = JSON.parse(await AsyncStorage.getItem(key)); } catch { continue; }
      if (saved?.ownerId !== String(ownerId) || !Array.isArray(saved.snapshots)) continue;
      let changed = false;
      for (const snapshot of saved.snapshots) {
        for (const delivery of snapshot.deliveries || []) {
          const match = receipts.items[delivery._id || delivery.id];
          if (match) {
            delivery.status = match.status;
            if (match.collectionDetails) delivery.collectionDetails = match.collectionDetails;
            changed = true;
          }
        }
      }
      if (changed) await AsyncStorage.setItem(key, JSON.stringify(saved));
    }
  });
}
