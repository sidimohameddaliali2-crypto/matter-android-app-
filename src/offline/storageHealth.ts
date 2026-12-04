import * as FileSystem from 'expo-file-system/legacy';

// Preserve room for database commits and photo processing. Never make space
// by deleting a photograph or route point that the server has not acknowledged.
export const MIN_FREE_STORAGE_BYTES = 20 * 1024 * 1024;

export async function readFreeStorageBytes(): Promise<number | null> {
  if (typeof FileSystem.getFreeDiskStorageAsync !== 'function') return null;
  try {
    const bytes = await FileSystem.getFreeDiskStorageAsync();
    return Number.isFinite(bytes) && bytes >= 0 ? bytes : null;
  } catch { return null; }
}

export async function ensureProofStorageSpace(requiredBytes = 0): Promise<void> {
  const free = await readFreeStorageBytes();
  if (free != null && free < MIN_FREE_STORAGE_BYTES + Math.max(0, requiredBytes)) {
    throw Object.assign(new Error('Phone storage is low. Your saved work is still on this phone. Sync it and free space, then take the photo again.'), { code: 'LOW_STORAGE' });
  }
}
