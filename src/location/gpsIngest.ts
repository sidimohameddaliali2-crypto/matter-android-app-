import { shouldStoreGpsPoint } from '../offline/gpsFilter';
import type { OfflineRepository } from '../offline/repository';
import type { GpsPoint } from '../offline/types';
import { createClientId } from '../offline/uuid';

export type LocationSample = {
  coords: {
    latitude: number;
    longitude: number;
    accuracy?: number | null;
    speed?: number | null;
    heading?: number | null;
  };
  timestamp?: number;
};

function finiteOrNull(value: number | null | undefined): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

export async function ingestLocations(
  locations: LocationSample[],
  run: { runId: string; ownerKey: string; startedAt: number },
  repo: OfflineRepository,
  createId: () => string = () => createClientId()
): Promise<number> {
  let previous = await repo.getLatestGpsPoint(run.ownerKey, run.runId);
  let stored = 0;
  for (const location of locations) {
    const lat = location.coords?.latitude;
    const lng = location.coords?.longitude;
    if (typeof lat !== 'number' || typeof lng !== 'number' || !Number.isFinite(lat) || !Number.isFinite(lng) ||
        Math.abs(lat) > 90 || Math.abs(lng) > 180 || (lat === 0 && lng === 0)) continue;
    const recorded = location.timestamp;
    // Native batches can arrive after another driver starts a route.
    if (typeof recorded !== 'number' || !Number.isFinite(recorded) || recorded <= run.startedAt) continue;
    const point: GpsPoint = {
      clientId: createId(),
      runId: run.runId,
      ownerKey: run.ownerKey,
      lat,
      lng,
      accuracy: finiteOrNull(location.coords.accuracy) != null && location.coords.accuracy! >= 0 ? location.coords.accuracy! : null,
      speed: finiteOrNull(location.coords.speed) != null && location.coords.speed! >= 0 ? location.coords.speed! : null,
      heading: finiteOrNull(location.coords.heading) != null && location.coords.heading! >= 0 && location.coords.heading! < 360 ? location.coords.heading! : null,
      recordedAt: new Date(recorded).toISOString(),
      synced: 0,
    };
    if (!shouldStoreGpsPoint(point, previous)) continue;
    await repo.insertGpsPoint(point);
    previous = point;
    stored += 1;
  }
  return stored;
}
