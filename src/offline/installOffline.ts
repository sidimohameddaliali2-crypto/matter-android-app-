import { AppState } from 'react-native';
import NetInfo from '@react-native-community/netinfo';
import logger from '../utils/logger';
import { OFFLINE_SQLITE } from '../config/featureFlags';
import { offlineSyncService } from '../services/offlineSyncService';
import { isRunActive, resumeRunIfNeeded } from '../location/runTracking';
import { getRepository } from './db';
import { createOutboxQueueStorage } from './queueStorage';
import { hasMigratedActionQueue } from './migrateAsyncQueue';
import { setPhotoEnqueuedHook } from './photoPipeline';
import { flush, scheduleFlush, getGpsSyncStatus } from './syncEngine';
import { createActionSyncScheduler } from '../services/actionSyncScheduler';
import { store } from '../store';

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
  createActionSyncScheduler({ publish: ({ queue, error, generation }: { queue?: unknown[]; error?: string; generation: number }) => {
    if (generation !== offlineSyncService.getSessionGeneration()) return;
    store.dispatch({ type: 'deliveries/queueReconciled', payload: { queue, error } });
  } });
  setPhotoEnqueuedHook(() => scheduleFlush());
  AppState.addEventListener('change', state => {
    if (state === 'active') void safeFlush();
  });
  let reachable = false;
  NetInfo.addEventListener(state => {
    const online = state.isConnected !== false && state.isInternetReachable !== false;
    if (online && !reachable && AppState.currentState === 'active') void safeFlush();
    reachable = online;
  });
  setInterval(() => {
    if (!reachable || AppState.currentState !== 'active') return;
    // Ending a run must not strand more than one bounded GPS batch. Drain its
    // saved history while foregrounded, respecting the sender's own backoff.
    void Promise.all([isRunActive(), getGpsSyncStatus()])
      .then(([active, status]) => { if (active || status.pendingPoints > 0) return safeFlush(); return undefined; })
      .catch(error => logger.warn('Run check failed:', (error as { message?: string })?.message || error));
  }, FLUSH_INTERVAL_MS);
  void restoreOfflineState();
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

export async function restoreOfflineState(): Promise<void> {
  await Promise.all([
    initializeActionQueue().catch(error => logger.warn('Could not restore the offline action queue:', error?.message)),
    resumeRunIfNeeded().catch(error => logger.warn('Could not restore route tracking:', error?.message)),
  ]);
  await safeFlush();
}
