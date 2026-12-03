import AsyncStorage from '@react-native-async-storage/async-storage';

export let account = null;
export let generation = 0;
export const keyForAccount = () => account ? `delivery_sync_queue:${account}` : 'delivery_sync_queue';

// Accepted JPEGs can transfer from a draft to this queue. Keep changes to
// their ownership under the same lock as queue writes and account cleanup.
let storageLock = Promise.resolve();
const additions = new Set();
export const onQueueAdded = listener => { additions.add(listener); return () => additions.delete(listener); };
export const notifyQueueAdded = () => { for (const listener of additions) { try { listener(); } catch { /* Queue already committed. */ } } };
export function locked(operation) {
  const result = storageLock.then(operation);
  storageLock = result.catch(() => {});
  return result;
}

export async function readQueue(key) {
  const raw = await AsyncStorage.getItem(key);
  const queue = raw ? JSON.parse(raw) : [];
  if (!Array.isArray(queue)) throw new Error('Invalid offline queue. Saved actions have not been overwritten.');
  // Older versions marked an open collection synced. Recover surviving
  // entries before photo ownership and queue cleanup inspect their status.
  return queue.map(item => item.status === 'synced' && item.collectionOpen
    ? { ...item, status: 'needs_review', retryable: false } : item);
}

// Retain the unscoped legacy queue without assigning it to another login.
export async function configureAccount(id) {
  const nextAccount = id ? String(id) : null;
  if (nextAccount !== account) {
    account = nextAccount;
    generation += 1;
  }
  await storageLock;
}
