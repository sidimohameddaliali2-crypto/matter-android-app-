import * as Location from 'expo-location';

const validId = value => typeof value === 'string' && /^[a-f0-9]{24}$/.test(value);
const fixTimeout = 8000;
const maxCameraDistance = 60000;

export const canBindCamera = (orderId, actorId) => validId(orderId) && validId(actorId);

// The completion endpoint binds a top-level point to any camera-source
// receipt, including one without a handsetFix. Keep the local binding for
// queue ownership, and send the camera clock alone alongside a later point.
export function completionRequestForServer(data) {
  const proof = data.proof;
  if (!proof?.cameraBinding || proof.handsetFix || !data.location) return data;
  const { cameraBinding, photoSource, ...clockOnlyProof } = proof;
  return { ...data, proof: clockOnlyProof };
}

// The original JPEG carries a local camera clock. Resolve its zone against
// the actual capture interval. An absent or inconsistent clock stays unknown.
function originalCameraTime(exif, started, finished) {
  const match = /^(\d{4}):(\d{2}):(\d{2}) (\d{2}):(\d{2}):(\d{2})$/.exec(exif?.DateTimeOriginal);
  if (!match || finished < started) return null;
  const [, year, month, day, hour, minute, second] = match;
  const subsecond = exif.SubSecTimeOriginal ?? exif.SubsecTimeOriginal;
  const fraction = typeof subsecond === 'string' && /^\d+$/.test(subsecond) ? subsecond : '';
  const wall = `${year}-${month}-${day}T${hour}:${minute}:${second}.${fraction.slice(0, 3).padEnd(3, '0')}`;
  const wallTime = Date.parse(wall + 'Z');
  if (!Number.isFinite(wallTime) || new Date(wallTime).toISOString() !== wall + 'Z') return null;
  let candidates;
  if (exif.OffsetTimeOriginal != null) {
    if (!/^[+-](?:0\d|1[0-3]):[0-5]\d$|^[+-]14:00$/.test(exif.OffsetTimeOriginal)) return null;
    candidates = [Date.parse(wall + exif.OffsetTimeOriginal)];
  } else {
    const offsets = new Set([started, finished].map(time => new Date(time).getTimezoneOffset()));
    candidates = Array.from(offsets, minutes => wallTime + minutes * 60000);
  }
  // EXIF can omit fractional seconds. Account for the actual precision.
  const precision = 10 ** (3 - Math.min(3, fraction.length));
  const matches = candidates.filter(time => Number.isFinite(time) && time + precision > started && time <= finished);
  return matches.length === 1 ? new Date(matches[0]).toISOString() : null;
}

// Bound the permission check as well as the provider call. A late permission
// result must not start a new acquisition after this capture has expired.
export async function foregroundPosition(permission, accuracy) {
  let timer;
  let expired = false;
  try {
    const read = async () => {
      if ((await permission)?.status !== 'granted' || expired) return null;
      return await Location.getCurrentPositionAsync({ accuracy });
    };
    return await Promise.race([read(), new Promise(resolve => {
      timer = setTimeout(() => { expired = true; resolve(null); }, fixTimeout);
    })]);
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

export function doorVisitTime(proof, orderId, actorId) {
  if (!orderId || !actorId || proof?.photoSource !== 'camera') return null;
  const interval = proof.cameraCaptureInterval;
  const zoned = value => typeof value === 'string' && /(?:Z|[+-]\d{2}:\d{2})$/.test(value) && Number.isFinite(Date.parse(value));
  if (interval) {
    const { startedAt, finishedAt } = interval;
    if (interval.orderId !== orderId || interval.actorId !== actorId || proof.cameraBinding || proof.photoCapturedAt ||
        proof.location || proof.handsetFix || !zoned(startedAt) || !zoned(finishedAt)) return null;
    const elapsed = Date.parse(finishedAt) - Date.parse(startedAt);
    return elapsed >= 0 && elapsed <= 60000 ? finishedAt : null;
  }
  const binding = proof.cameraBinding;
  return binding?.orderId === orderId && binding.actorId === actorId && binding.capturedAt === proof.photoCapturedAt &&
    zoned(binding.capturedAt) ? binding.capturedAt : null;
}

export function cameraEvidence({ orderId, actorId, exif, started, finished, position, collectionDoor = false }) {
  if (!canBindCamera(orderId, actorId)) return {};
  const capturedAt = originalCameraTime(exif, started, finished);
  if (!capturedAt) {
    if (!collectionDoor || !Number.isFinite(started) || !Number.isFinite(finished) ||
        finished < started || finished - started > 60000) return {};
    return { photoSource: 'camera', cameraCaptureInterval: {
      orderId, actorId, startedAt: new Date(started).toISOString(), finishedAt: new Date(finished).toISOString(),
    } };
  }
  const proof = { photoSource: 'camera', photoCapturedAt: capturedAt, cameraBinding: { orderId, actorId, capturedAt } };
  const { latitude: lat, longitude: lng, accuracy } = position?.coords || {};
  const observed = position?.timestamp;
  if (position?.mocked || !Number.isFinite(observed) || !Number.isFinite(lat) || Math.abs(lat) > 90 ||
      !Number.isFinite(lng) || Math.abs(lng) > 180 || (lat === 0 && lng === 0) ||
      !Number.isFinite(accuracy) || accuracy <= 0 || observed > Date.now() ||
      Math.abs(observed - Date.parse(capturedAt)) > maxCameraDistance) return proof;
  return { ...proof, location: { lat, lng }, handsetFix: { version: 1, observedAt: new Date(observed).toISOString(), accuracyMetres: accuracy } };
}
