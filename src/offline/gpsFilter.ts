const EARTH_RADIUS_M = 6371000;

export const MAX_ACCURACY_M = 100;
export const STATIONARY_DISTANCE_M = 10;
export const STATIONARY_WINDOW_MS = 60_000;

export type GpsSample = {
  lat: number;
  lng: number;
  accuracy?: number | null;
  recordedAt: string;
};

function toRad(degrees: number): number {
  return (degrees * Math.PI) / 180;
}

export function distanceMeters(a: { lat: number; lng: number }, b: { lat: number; lng: number }): number {
  const dLat = toRad(b.lat - a.lat);
  const dLng = toRad(b.lng - a.lng);
  const x = Math.sin(dLat / 2) ** 2
    + Math.cos(toRad(a.lat)) * Math.cos(toRad(b.lat)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(x));
}

export function shouldStoreGpsPoint(candidate: GpsSample, previous: GpsSample | null): boolean {
  if (typeof candidate.accuracy === 'number' && candidate.accuracy > MAX_ACCURACY_M) return false;
  if (!previous) return true;
  const moved = distanceMeters(previous, candidate);
  const elapsed = Math.abs(Date.parse(candidate.recordedAt) - Date.parse(previous.recordedAt));
  if (moved < STATIONARY_DISTANCE_M && elapsed < STATIONARY_WINDOW_MS) return false;
  return true;
}
