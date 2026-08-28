import { memo, useEffect } from "react";
import { CircleMarker, Polyline, Tooltip, useMapEvents } from "react-leaflet";
import { useStore } from "../state/store";
import { bearingDeg, distanceM, type LatLon } from "../mission/geo";

/** Metres below 1 km, kilometres above it — two decimals either way is noise. */
export function formatDistance(m: number): string {
  return m < 1000 ? `${m.toFixed(0)} m` : `${(m / 1000).toFixed(2)} km`;
}

/** Cumulative length of a polyline, in metres. */
export function pathLength(points: LatLon[]): number {
  let total = 0;
  for (let i = 1; i < points.length; i += 1) total += distanceM(points[i - 1], points[i]);
  return total;
}

const RULER = "#8b4dc4";

function midpoint(a: LatLon, b: LatLon): LatLon {
  return [(a[0] + b[0]) / 2, (a[1] + b[1]) / 2];
}

// Memoized: MapView re-renders at the 5 Hz telemetry rate and the ruler must not
// follow it — same reason MissionLayer and GeofenceLayer are memoized.
function MeasureLayerInner() {
  const measure = useStore((s) => s.measure);
  const addMeasurePoint = useStore((s) => s.addMeasurePoint);

  const map = useMapEvents({
    click(e) {
      if (measure.active) addMeasurePoint(e.latlng.lat, e.latlng.lng);
    },
  });

  useEffect(() => {
    if (!measure.active) return;
    const el = map.getContainer();
    const prev = el.style.cursor;
    el.style.cursor = "crosshair";
    return () => {
      el.style.cursor = prev;
    };
  }, [measure.active, map]);

  const pts = measure.points;
  if (pts.length === 0) return null;

  return (
    <>
      {pts.length > 1 && (
        <Polyline positions={pts} pathOptions={{ color: RULER, weight: 2.5, dashArray: "6 4" }} />
      )}

      {/* Per-leg length and bearing, pinned to each segment's midpoint. The
          bearing rides along because on this map a distance is almost always
          being read together with a heading. */}
      {pts.slice(1).map((p, i) => {
        const a = pts[i];
        const seg = distanceM(a, p);
        return (
          <CircleMarker
            key={`seg${i}`}
            center={midpoint(a, p)}
            radius={0}
            pathOptions={{ opacity: 0, fillOpacity: 0 }}
          >
            <Tooltip permanent direction="center" className="measure-label">
              {formatDistance(seg)} · {bearingDeg(a, p).toFixed(0)}°
            </Tooltip>
          </CircleMarker>
        );
      })}

      {pts.map((p, i) => (
        <CircleMarker
          key={`pt${i}`}
          center={p}
          radius={4}
          pathOptions={{ color: "#ffffff", weight: 2, fillColor: RULER, fillOpacity: 1 }}
        >
          <Tooltip direction="top" offset={[0, -6]}>
            {i === 0 ? "start" : `${formatDistance(pathLength(pts.slice(0, i + 1)))} from start`}
          </Tooltip>
        </CircleMarker>
      ))}
    </>
  );
}

const MeasureLayer = memo(MeasureLayerInner);
export default MeasureLayer;
