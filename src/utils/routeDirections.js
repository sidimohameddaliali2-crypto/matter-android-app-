import AsyncStorage from '@react-native-async-storage/async-storage';
import { distanceMeters } from './routeProgress';

const CACHE_KEY = 'matter.route-directions.v1';
const CACHE_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const CACHE_MAX_BYTES = 2 * 1024 * 1024;

export function dubaiServiceDate(now = Date.now()) {
  return new Date(now + 4 * 60 * 60 * 1000).toISOString().slice(0, 10);
}

// A route belongs to the signed-in driver, current run and exact ordered
// dispatch worklist. Pin, deadline, service-date and ordering changes invalidate
// it even when the next customer's ID happens to remain the same.
export function routeWorklistKey(ownerKey, serviceDate, stops) {
  if (!ownerKey || !serviceDate || !Array.isArray(stops) || !stops.length) return null;
  return JSON.stringify([ownerKey, serviceDate, stops.map(stop => [
    String(stop.delivery._id || stop.delivery.id),
    stop.delivery.scheduledTime ?? null,
    stop.delivery.deliveryDate ?? null,
    stop.delivery.timeWindow ?? null,
    stop.delivery.deliveryTimeWindow ?? null,
    stop.delivery.routeOrder ?? null,
    stop.coords.latitude,
    stop.coords.longitude,
  ])]);
}

export function routeContextKey(worklistKey, runId) {
  return worklistKey && runId ? JSON.stringify([worklistKey, runId]) : null;
}

const validCoordinate = point => Number.isFinite(point?.latitude) &&
  Number.isFinite(point?.longitude) && Math.abs(point.latitude) <= 90 && Math.abs(point.longitude) <= 180;

export function validDirections(value) {
  return Array.isArray(value?.polyline) && value.polyline.length >= 2 &&
    value.polyline.length <= 20000 && value.polyline.every(validCoordinate) &&
    Array.isArray(value.legs) && value.legs.length > 0 && value.legs.length <= 100 &&
    value.legs.every(leg => Number.isFinite(leg.distanceMeters) && leg.distanceMeters >= 0 &&
      Number.isFinite(leg.durationSeconds) && leg.durationSeconds >= 0 &&
      Array.isArray(leg.steps) && leg.steps.length <= 5000 &&
      leg.steps.every(step => Number.isFinite(step.distanceMeters) && step.distanceMeters >= 0 &&
        typeof step.text === 'string' && (step.maneuver == null || typeof step.maneuver === 'string')));
}

export async function readRouteDirections(key, now = Date.now()) {
  if (!key) return null;
  try {
    const raw = await AsyncStorage.getItem(CACHE_KEY);
    if (!raw || raw.length > CACHE_MAX_BYTES) return null;
    const record = JSON.parse(raw);
    if (record.key !== key || !Number.isFinite(record.savedAt) || record.savedAt > now ||
        now - record.savedAt > CACHE_MAX_AGE_MS || !validDirections(record.directions)) return null;
    return record;
  } catch {
    // A corrupt or unavailable directions cache must not block the worklist.
    return null;
  }
}

// Keep only the most recent leg, rather than accumulating customer routes.
let cacheWrite = Promise.resolve();
export function saveRouteDirections(key, directions, now = Date.now()) {
  if (!key || !validDirections(directions)) return Promise.resolve(false);
  const raw = JSON.stringify({ key, directions, savedAt: now });
  if (raw.length > CACHE_MAX_BYTES) return Promise.resolve(false);
  const write = cacheWrite.then(() => AsyncStorage.setItem(CACHE_KEY, raw)).then(() => true, () => false);
  cacheWrite = write.then(() => {});
  return write;
}

export function beginRouteRequest(last, key, position, now, force = false) {
  if (!key || !validCoordinate(position)) return null;
  const previous = last?.key === key ? last : null;
  // An explicit retry bypasses backoff, but cannot create a second in-flight
  // request for the same route. Movement never bypasses an offline backoff.
  if (previous?.pending) return null;
  if (!force && previous) {
    if (now < previous.retryAt || now - previous.startedAt < 8000) return null;
    if (!previous.failures && now - previous.startedAt < 60000 &&
        distanceMeters(position, previous.position) < 25) return null;
  }
  return { key, position, startedAt: now, pending: true, failures: previous?.failures || 0, retryAt: 0 };
}

export function finishRouteRequest(request, error, now = Date.now()) {
  request.pending = false;
  if (!error) {
    request.failures = 0;
    request.retryAt = 0;
    return;
  }
  request.failures += 1;
  const status = error.response?.status;
  const retryable = !status || status === 408 || status === 429 || status >= 500;
  request.retryAt = retryable
    ? now + Math.min(300000, 30000 * 2 ** Math.min(request.failures - 1, 4))
    : Infinity;
}
