import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { getRepository } from '../offline/db';
import { readDriverSession } from '../offline/driverSession';
import type { OfflineRepository } from '../offline/repository';
import { ingestLocations, type LocationSample } from './gpsIngest';

export const RUN_LOCATION_TASK = 'matter-run-location';
export const ACTIVE_RUN_META = 'active_run_id';

export const RUN_LOCATION_OPTIONS: Location.LocationTaskOptions = {
  accuracy: Location.Accuracy?.Balanced ?? 3,
  timeInterval: 20000,
  distanceInterval: 35,
  deferredUpdatesDistance: 100,
  deferredUpdatesInterval: 60000,
  pausesUpdatesAutomatically: true,
  activityType: Location.ActivityType?.AutomotiveNavigation ?? 2,
  showsBackgroundLocationIndicator: true,
  foregroundService: {
    notificationTitle: 'Run in progress',
    notificationBody: 'Matter is recording your route',
    killServiceOnDestroy: false,
  },
};

type ActiveRun = { runId: string; ownerKey: string; startedAt: number };

function readRun(raw: string | null): ActiveRun | null {
  try {
    const run = JSON.parse(raw ?? 'null');
    if (typeof run?.runId === 'string' && typeof run.ownerKey === 'string' && Number.isFinite(run.startedAt)) return run;
  } catch {
    // Older builds stored only the run ID and cannot identify its owner.
  }
  return null;
}

// Permission prompts, late native callbacks and auth changes may overlap.
let runGeneration = 0;
let transition: Promise<void> = Promise.resolve();
function inOrder<T>(action: () => Promise<T>): Promise<T> {
  const result = transition.then(action);
  transition = result.then(() => {}, () => {});
  return result;
}

TaskManager.defineTask<{ locations?: LocationSample[] }>(RUN_LOCATION_TASK, async ({ data, error }) => {
  if (!error && !data?.locations?.length) return;
  const locations = data?.locations ?? [];
  try {
    await inOrder(async () => {
      const repo = await getRepository();
      const run = readRun(await repo.getMeta(ACTIVE_RUN_META));
      if (run && run.ownerKey === (await readDriverSession())?.ownerKey) {
        try {
          if (error) throw error;
          await ingestLocations(locations, run, repo);
        } catch (failure) {
          await repo.setMeta('gps_recording_error:' + run.ownerKey,
            `Route recording could not save every point at ${new Date().toISOString()}. Check phone storage and location access, then restart recording.`).catch(() => {});
          throw failure;
        }
      }
    });
  } catch {
    // Isolate native task failures from the foreground app.
  }
});

async function stopTracking(store: OfflineRepository): Promise<void> {
  let storageError: unknown;
  try { await store.setMeta(ACTIVE_RUN_META, null); } catch (error) { storageError=error; }
  // A full database must not leave the native foreground service consuming
  // power after the driver stops or signs out. Still surface the failed save.
  try {
    if (typeof Location.hasStartedLocationUpdatesAsync === 'function' &&
        await Location.hasStartedLocationUpdatesAsync(RUN_LOCATION_TASK)) {
      await Location.stopLocationUpdatesAsync(RUN_LOCATION_TASK);
    }
  } finally {
    if(storageError)throw storageError;
  }
}

export function startRun(runId: string, ownerKey: string, repo?: OfflineRepository): Promise<void> {
  const generation = runGeneration;
  return inOrder(async () => {
    const session = await readDriverSession();
    if (!runId || !ownerKey || session?.ownerKey !== ownerKey) {
      throw new Error('Sign in to start route tracking.');
    }
    async function checkSession() {
      const current = await readDriverSession();
      if (generation !== runGeneration || current?.ownerKey !== ownerKey || current.token !== session!.token) {
        throw new Error('Route tracking was interrupted. Start the route again.');
      }
    }
    const foreground = await Location.requestForegroundPermissionsAsync();
    if (foreground.status !== 'granted') {
      throw new Error('Location permission is required to record your route. Enable location access for Matter in system settings.');
    }
    if (typeof Location.requestBackgroundPermissionsAsync !== 'function') {
      throw new Error('Background location is not available in this build. Update the app to record routes while the screen is off.');
    }
    const background = await Location.requestBackgroundPermissionsAsync();
    if (background.status !== 'granted') {
      throw new Error('Background location permission is required so the route keeps recording when the phone is locked. Set Matter location access to Allow all the time.');
    }
    await checkSession();
    const store = repo ?? await getRepository();
    await stopTracking(store);
    const startedAt = Date.now();
    try {
      await Location.startLocationUpdatesAsync(RUN_LOCATION_TASK, RUN_LOCATION_OPTIONS);
      await checkSession();
      await store.setMeta(ACTIVE_RUN_META, JSON.stringify({ runId, ownerKey, startedAt }));
      await store.setMeta('gps_recording_error:' + ownerKey, null);
    } catch (error) {
      await stopTracking(store);
      throw error;
    }
  });
}

export function endRun(repo?: OfflineRepository): Promise<void> {
  runGeneration += 1;
  return inOrder(async () => stopTracking(repo ?? await getRepository()));
}

export function getActiveRun(repo?: OfflineRepository): Promise<ActiveRun | null> {
  return inOrder(async () => {
    const run = readRun(await (repo ?? await getRepository()).getMeta(ACTIVE_RUN_META));
    if (!run || (await readDriverSession())?.ownerKey !== run.ownerKey) return null;
    return await Location.hasStartedLocationUpdatesAsync(RUN_LOCATION_TASK) ? run : null;
  });
}

export async function isRunActive(repo?: OfflineRepository): Promise<boolean> {
  return (await getActiveRun(repo)) !== null;
}

export function reconcileTrackingSession(resume = false, repo?: OfflineRepository): Promise<void> {
  return inOrder(async () => {
    const store = repo ?? await getRepository();
    const run = readRun(await store.getMeta(ACTIVE_RUN_META));
    if (!run || run.ownerKey !== (await readDriverSession())?.ownerKey) {
      // Also stop a registration left without a persisted owner by an interruption.
      await stopTracking(store);
    } else if (resume && !await Location.hasStartedLocationUpdatesAsync(RUN_LOCATION_TASK)) {
      try {
        await Location.startLocationUpdatesAsync(RUN_LOCATION_TASK, RUN_LOCATION_OPTIONS);
      } catch (error) {
        await stopTracking(store);
        throw error;
      }
    }
  });
}

export function resumeRunIfNeeded(repo?: OfflineRepository): Promise<void> {
  return reconcileTrackingSession(true, repo);
}
