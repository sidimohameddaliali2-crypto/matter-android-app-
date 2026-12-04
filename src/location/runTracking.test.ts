import AsyncStorage from '@react-native-async-storage/async-storage';
import * as Location from 'expo-location';
import * as TaskManager from 'expo-task-manager';
import { setRepositoryForTests, MemoryOfflineRepository } from '../offline/db';
import { driverOwnerKey, readDriverSession } from '../offline/driverSession';
import { restoreOfflineState } from '../offline/installOffline';
import { offlineSyncService } from '../services/offlineSyncService';
import { ACTIVE_RUN_META, endRun, isRunActive, reconcileTrackingSession, resumeRunIfNeeded, startRun } from './runTracking';

let mockNativeActive = false;
jest.mock('expo-location', () => ({
  requestForegroundPermissionsAsync: jest.fn(async () => ({status: 'granted'})),
  requestBackgroundPermissionsAsync: jest.fn(async () => ({status: 'granted'})),
  hasStartedLocationUpdatesAsync: jest.fn(async () => mockNativeActive),
  startLocationUpdatesAsync: jest.fn(async () => { mockNativeActive = true; }),
  stopLocationUpdatesAsync: jest.fn(async () => { mockNativeActive = false; }),
}));

const task = (TaskManager.defineTask as jest.Mock).mock.calls[0][1];
let repo: MemoryOfflineRepository;
const owner = (id: string) => driverOwnerKey(id, 'driver-' + id);
const login = async (id: string) => AsyncStorage.multiSet([
  ['token', 'token-' + id],
  ['authSession', JSON.stringify({token:'token-' + id, user:{id}, driverProfile:{id:'driver-' + id}})],
]);
const fix = (timestamp?: number) => ({timestamp, coords:{latitude:25, longitude:55, accuracy:8}});
beforeEach(async () => {
  mockNativeActive = false;
  repo = new MemoryOfflineRepository();
  setRepositoryForTests(repo);
  await login('a');
});
afterEach(() => setRepositoryForTests(null));

test('a full database cannot prevent stopping the native location service', async () => {
  await startRun('run', owner('a'), repo);
  const saved=await repo.getMeta(ACTIVE_RUN_META);
  const failure=jest.spyOn(repo,'setMeta').mockRejectedValueOnce(new Error('disk full'));
  await expect(endRun(repo)).rejects.toThrow('disk full');
  expect(mockNativeActive).toBe(false);
  expect(await repo.getMeta(ACTIVE_RUN_META)).toBe(saved);
  failure.mockRestore();
  await endRun(repo);
  expect(await repo.getMeta(ACTIVE_RUN_META)).toBeNull();
});

test('a rejected native start does not survive as an active run or resume at next launch', async () => {
  (Location.startLocationUpdatesAsync as jest.Mock).mockRejectedValueOnce(new Error('native start failed'));
  await expect(startRun('run', owner('a'), repo)).rejects.toThrow('native start failed');
  expect(await repo.getMeta(ACTIVE_RUN_META)).toBeNull();
  expect(await isRunActive(repo)).toBe(false);
  await resumeRunIfNeeded(repo);
  expect(mockNativeActive).toBe(false);
});

test('a native run persists for its owner, fences session changes and rejects late prior-account fixes', async () => {
  await startRun('same-run-id', owner('a'), repo);
  const runA = JSON.parse((await repo.getMeta(ACTIVE_RUN_META))!);
  await task({data:{locations:[fix(runA.startedAt + 1)]}});
  expect((await repo.getLatestGpsPoint(owner('a')))?.runId).toBe('same-run-id');
  mockNativeActive = false;
  expect(await isRunActive(repo)).toBe(false);
  await resumeRunIfNeeded(repo);
  expect(await isRunActive(repo)).toBe(true);
  await login('b');
  expect(await isRunActive(repo)).toBe(false);
  await task({data:{locations:[fix(Date.now())]}});
  expect(await repo.getLatestGpsPoint(owner('b'))).toBeNull();
  await reconcileTrackingSession(false, repo);
  expect(mockNativeActive).toBe(false);
  expect(await repo.getMeta(ACTIVE_RUN_META)).toBeNull();
  await startRun('same-run-id', owner('b'), repo);
  const runB = JSON.parse((await repo.getMeta(ACTIVE_RUN_META))!);
  await task({data:{locations:[fix(runB.startedAt - 1), fix()]}});
  expect(await repo.getLatestGpsPoint(owner('b'))).toBeNull();
  await AsyncStorage.removeItem('token');
  expect(await readDriverSession()).toBeNull();
  await reconcileTrackingSession(false, repo);
  expect(mockNativeActive).toBe(false);
});

test('unattributed old run registrations are stopped instead of adopted', async () => {
  await repo.setMeta(ACTIVE_RUN_META, 'legacy-run');
  mockNativeActive = true;
  await resumeRunIfNeeded(repo);
  expect(await repo.getMeta(ACTIVE_RUN_META)).toBeNull();
  expect(mockNativeActive).toBe(false);
  await endRun(repo);
});

test('restart restores the active driver’s run even when an action queue needs recovery', async () => {
  const queue = 'delivery_sync_queue:a';
  await AsyncStorage.setItem('offline_queue_migrated:' + queue, 'done');
  await AsyncStorage.setItem(queue, '{');
  await repo.setMeta(ACTIVE_RUN_META, JSON.stringify({ runId: 'run', ownerKey: owner('a'), startedAt: 1 }));
  try {
    await restoreOfflineState();
    expect(await isRunActive(repo)).toBe(true);
    expect(await AsyncStorage.getItem(queue)).toBe('{');
    await expect(offlineSyncService.getSyncQueue()).rejects.toThrow('Offline queue migration aborted');
  } finally {
    await offlineSyncService.adoptStorageAdapter(null);
    await AsyncStorage.multiRemove([queue, 'offline_queue_migrated:' + queue]);
  }
});

test('logout cancels a pending native start even if the same driver signs back in', async () => {
  let grant!: () => void;
  let prompted!: () => void;
  const didPrompt = new Promise<void>(resolve => { prompted = resolve; });
  (Location.requestBackgroundPermissionsAsync as jest.Mock).mockImplementationOnce(() => {
    prompted();
    return new Promise(resolve => { grant = () => resolve({status:'granted'}); });
  });
  const starting = startRun('old-run', owner('a'), repo);
  await didPrompt;
  const stopping = endRun(repo);
  await AsyncStorage.removeItem('token');
  await login('a');
  grant();
  await expect(starting).rejects.toThrow('interrupted');
  await stopping;
  expect(await isRunActive(repo)).toBe(false);
});
