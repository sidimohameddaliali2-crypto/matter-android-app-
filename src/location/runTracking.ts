import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { getRepository } from '../offline/db';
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

TaskManager.defineTask<{ locations?: LocationSample[] }>(RUN_LOCATION_TASK, async ({ data, error }) => {
  if (error) return;
  const locations = data?.locations ?? [];
  if (!locations.length) return;
  try {
    const repo = await getRepository();
    const runId = await repo.getMeta(ACTIVE_RUN_META);
    if (!runId) return;
    await ingestLocations(locations, runId, repo);
  } catch {
    // The next location batch retries. A throw here can crash the headless task.
  }
});

export async function startRun(runId: string, repo?: OfflineRepository): Promise<void> {
  if (!runId) throw new Error('A run id is required to start route tracking.');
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
  const store = repo ?? await getRepository();
  await store.setMeta(ACTIVE_RUN_META, runId);
  const started = typeof Location.hasStartedLocationUpdatesAsync === 'function'
    ? await Location.hasStartedLocationUpdatesAsync(RUN_LOCATION_TASK)
    : false;
  if (!started) await Location.startLocationUpdatesAsync(RUN_LOCATION_TASK, RUN_LOCATION_OPTIONS);
}

export async function endRun(repo?: OfflineRepository): Promise<void> {
  try {
    if (typeof Location.hasStartedLocationUpdatesAsync === 'function') {
      const started = await Location.hasStartedLocationUpdatesAsync(RUN_LOCATION_TASK);
      if (started && typeof Location.stopLocationUpdatesAsync === 'function') {
        await Location.stopLocationUpdatesAsync(RUN_LOCATION_TASK);
      }
    }
  } finally {
    const store = repo ?? await getRepository();
    await store.setMeta(ACTIVE_RUN_META, null);
  }
}

export async function isRunActive(repo?: OfflineRepository): Promise<boolean> {
  const store = repo ?? await getRepository();
  const runId = await store.getMeta(ACTIVE_RUN_META);
  return Boolean(runId);
}

export async function resumeRunIfNeeded(repo?: OfflineRepository): Promise<void> {
  const store = repo ?? await getRepository();
  const runId = await store.getMeta(ACTIVE_RUN_META);
  if (!runId) return;
  if (typeof Location.hasStartedLocationUpdatesAsync !== 'function' || typeof Location.startLocationUpdatesAsync !== 'function') return;
  const started = await Location.hasStartedLocationUpdatesAsync(RUN_LOCATION_TASK);
  if (!started) await Location.startLocationUpdatesAsync(RUN_LOCATION_TASK, RUN_LOCATION_OPTIONS);
}
