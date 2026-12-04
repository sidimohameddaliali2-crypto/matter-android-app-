import AsyncStorage from '@react-native-async-storage/async-storage';

export let account = null;
export let generation = 0;
export const keyForAccount = () => account ? `delivery_sync_queue:${account}` : 'delivery_sync_queue';

// Accepted JPEGs can transfer from a draft to this queue. Keep changes to
// their ownership under the same lock as queue writes and account cleanup.
let storageLock = Promise.resolve();
let queueStorage = null;
let initialStorage = null;
export function locked(operation) {
  const result = storageLock.then(operation);
  storageLock = result.catch(() => {});
  return result;
}

// Resolve the backing store under the same lock used by photo ownership checks.
// Keep a failed selection available for retry before any action reaches storage.
async function selectStorage() {
  if (initialStorage) {
    await adopt(await initialStorage());
    initialStorage = null;
  }
  return queueStorage;
}

async function adopt(adapter) {
  const { migrateAsyncQueuesInto } = require('../offline/migrateAsyncQueue');
  const result = adapter ? await migrateAsyncQueuesInto({ adapter, asyncStorage: AsyncStorage }) : { migratedKeys: [] };
  queueStorage = adapter;
  return result;
}

export function initializeStorage(resolveAdapter) {
  initialStorage = resolveAdapter;
  return locked(selectStorage);
}

export function adoptStorageAdapter(adapter) {
  return locked(async () => {
    initialStorage = null;
    return adopt(adapter);
  });
}

export async function readQueue(key) {
  const storage = await selectStorage();
  const queue = storage ? await storage.read(key) : JSON.parse((await AsyncStorage.getItem(key)) ?? '[]');
  if (!Array.isArray(queue)) throw new Error('Invalid offline queue. Saved actions have not been overwritten.');
  // Older versions marked an open collection synced. Recover surviving
  // entries before photo ownership and queue cleanup inspect their status.
  return queue.map(item => item.status === 'synced' && item.collectionOpen
    ? { ...item, status: 'needs_review', retryable: false } : item);
}

export async function writeQueue(key, queue) {
  const storage = await selectStorage();
  return storage ? storage.write(key, queue) : AsyncStorage.setItem(key, JSON.stringify(queue));
}

export async function removeQueue(key) {
  const storage = await selectStorage();
  return storage ? storage.remove(key) : AsyncStorage.removeItem(key);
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
