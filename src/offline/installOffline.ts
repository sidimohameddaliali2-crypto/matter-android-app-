import { AppState } from 'react-native';
import logger from '../utils/logger';
import { OFFLINE_SQLITE } from '../config/featureFlags';
import { offlineSyncService } from '../services/offlineSyncService';
import { isRunActive, resumeRunIfNeeded } from '../location/runTracking';
import { getRepository } from './db';
import { createOutboxQueueStorage } from './queueStorage';
import { hasMigratedActionQueue } from './migrateAsyncQueue';
import { setPhotoEnqueuedHook } from './photoPipeline';
import { flush, scheduleFlush } from './syncEngine';

const FLUSH_INTERVAL_MS = 60_000;
let installed = false;

function isTestRuntime(): boolean {
  const proc = (globalThis as { process?: { env?: { NODE_ENV?: string } } }).process;
  return proc?.env?.NODE_ENV === 'test';
}

async function safeFlush(): Promise<void> {
  try {
    await flush();
  } catch (error) {
    logger.warn('Offline sync flush failed:', (error as { message?: string })?.message || error);
  }
}

export function installOfflineFirst(): void {
  if (installed || isTestRuntime()) return;
  installed = true;
  setPhotoEnqueuedHook(() => scheduleFlush());
  AppState.addEventListener('change', state => {
    if (state === 'active') void safeFlush();
  });
  setInterval(() => {
    void isRunActive()
      .then(active => { if (active) return safeFlush(); return undefined; })
      .catch(error => logger.warn('Run check failed:', (error as { message?: string })?.message || error));
  }, FLUSH_INTERVAL_MS);
  void bootstrap();
}

export function initializeActionQueue(enabled = OFFLINE_SQLITE, open = getRepository) {
  // Register selection before the UI can read or write pending actions.
  return offlineSyncService.initializeStorage(async () => {
    const repo = await open();
    if (enabled || await hasMigratedActionQueue() || await repo.hasAccountOutbox()) {
      return createOutboxQueueStorage(repo);
    }
    return null;
  });
}

async function bootstrap(): Promise<void> {
  try {
    await initializeActionQueue();
    const repo = await getRepository();
    await resumeRunIfNeeded(repo);
    await safeFlush();
  } catch (error) {
    logger.warn('Offline-first startup failed:', (error as { message?: string })?.message || error);
  }
}
