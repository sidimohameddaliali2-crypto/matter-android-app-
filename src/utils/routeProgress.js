// Pure geometry helpers for the Route Navigator screen. Ported from the
// Claude Design "Route Navigator.html" prototype's own <script> (dist/
// bearing/cumulate were plain math there too, no Leaflet dependency) — the
// one addition here is nearestPointOnPolyline, needed because progress now
// comes from the driver's real GPS position instead of a simulated scalar.

const EARTH_RADIUS_M = 6371000;
const toRad = (d) => (d * Math.PI) / 180;

// Haversine distance in meters between two {latitude,longitude} points.
export function distanceMeters(a, b) {
  const dLat = toRad(b.latitude - a.latitude);
  const dLng = toRad(b.longitude - a.longitude);
  const x =
    Math.sin(dLat / 2) ** 2 +
    Math.cos(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.sin(dLng / 2) ** 2;
  return 2 * EARTH_RADIUS_M * Math.asin(Math.sqrt(Math.min(1, x)));
}

// Compass bearing in degrees [0, 360) from point a to point b.
export function bearing(a, b) {
  const y = Math.sin(toRad(b.longitude - a.longitude)) * Math.cos(toRad(b.latitude));
  const x =
    Math.cos(toRad(a.latitude)) * Math.sin(toRad(b.latitude)) -
    Math.sin(toRad(a.latitude)) * Math.cos(toRad(b.latitude)) * Math.cos(toRad(b.longitude - a.longitude));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

// Cumulative distance (meters) at each point of a polyline, cumulative[0] = 0.
export function cumulativeDistances(points) {
  const cum = [0];
  for (let i = 1; i < points.length; i++) {
    cum.push(cum[i - 1] + distanceMeters(points[i - 1], points[i]));
  }
  return cum;
}

// Route geometry stays constant between directions responses. Compute its
// trigonometry and cumulative distances once, not again for every GPS fix.
export function preparePolyline(polyline) {
  if (!Array.isArray(polyline) || polyline.length < 2) return null;
  let distance = 0;
  const segments = [];
  for (let i = 1; i < polyline.length; i++) {
    const a = polyline[i - 1];
    const b = polyline[i];
    const length = distanceMeters(a, b);
    const lngScale = (Math.PI / 180) * Math.cos(toRad(a.latitude)) * EARTH_RADIUS_M;
    const latScale = (Math.PI / 180) * EARTH_RADIUS_M;
    const x = (b.longitude - a.longitude) * lngScale;
    const y = (b.latitude - a.latitude) * latScale;
    segments.push({ a, b, length, startDistance: distance, lngScale, latScale, x, y, lengthSquared: x * x + y * y });
    distance += length;
  }
  return { polyline, segments };
}

/**
 * Finds the point on `polyline` (array of {latitude,longitude}) nearest to
 * `position`, and how far that point is along the whole polyline.
 * Returns { point, distanceTravelled, distanceOffRoute } in meters, or null
 * for a polyline with fewer than 2 points.
 */
export function nearestPointOnPolyline(position, polyline, prepared) {
  if (!Array.isArray(polyline) || polyline.length < 2) return null;
  const geometry = prepared?.polyline === polyline ? prepared : preparePolyline(polyline);
  let best = null;
  for (const segment of geometry.segments) {
    const { a, b, length, startDistance, lngScale, latScale, x, y, lengthSquared } = segment;
    const px = (position.longitude - a.longitude) * lngScale;
    const py = (position.latitude - a.latitude) * latScale;
    const t = lengthSquared ? Math.max(0, Math.min(1, (px * x + py * y) / lengthSquared)) : 0;
    const distanceToPolyline = length === 0 ? distanceMeters(position, a) : Math.hypot(px - x * t, py - y * t);
    if (!best || distanceToPolyline < best.distanceOffRoute) {
      best = {
        point: { latitude: a.latitude + (b.latitude - a.latitude) * t, longitude: a.longitude + (b.longitude - a.longitude) * t },
        distanceTravelled: startDistance + length * t,
        distanceOffRoute: distanceToPolyline
      };
    }
  }

  return best;
}

export const formatDistance = (m) => (m >= 1000 ? `${(m / 1000).toFixed(1)} km` : `${Math.round(m / 10) * 10} m`);
export const formatMinutes = (s) => `${Math.max(1, Math.round(s / 60))} min`;
