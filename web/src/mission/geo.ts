// Small-scale geodesy shared by the map gestures (autoland placement, kamikaze
// run-in aiming). Equirectangular projection throughout: at the few-hundred-metre
// scale these are used at, the error against a proper geodesic is well under a
// centimetre, and it keeps bearings and offsets exactly inverse to each other.

export type LatLon = [number, number];

const EARTH_R = 6378137; // WGS-84 equatorial radius, m
const D2R = Math.PI / 180;

/** Compass bearing (deg, 0 = north, clockwise) from one point to another. */
export function bearingDeg(from: LatLon, to: LatLon): number {
  const north = (to[0] - from[0]) * D2R * EARTH_R;
  const east = (to[1] - from[1]) * D2R * EARTH_R * Math.cos(((from[0] + to[0]) / 2) * D2R);
  return (Math.atan2(east, north) * (180 / Math.PI) + 360) % 360;
}

/** The point `distanceM` away from `from` along `bearing`. */
export function destination(from: LatLon, bearing: number, distanceM: number): LatLon {
  const b = bearing * D2R;
  const dLat = (distanceM * Math.cos(b)) / EARTH_R / D2R;
  const dLon = (distanceM * Math.sin(b)) / (EARTH_R * Math.cos(from[0] * D2R)) / D2R;
  return [from[0] + dLat, from[1] + dLon];
}

export function distanceM(from: LatLon, to: LatLon): number {
  const north = (to[0] - from[0]) * D2R * EARTH_R;
  const east = (to[1] - from[1]) * D2R * EARTH_R * Math.cos(((from[0] + to[0]) / 2) * D2R);
  return Math.hypot(north, east);
}
