import { CircleMarker, Polyline, Tooltip } from "react-leaflet";
import { useStore } from "../state/store";

// The chase node's Dubins jamming-avoidance path — where the plane plans to fly
// to route around the red jamming circles. Published (in lat/lon) on
// /chase/planned_path_geo and cleared (empty) when avoidance disengages or the
// chase ends. Drawn as a dashed cyan line so it's distinct from the solid blue
// flight trail and the mission polyline.
export default function PlannedPathLayer() {
  const path = useStore((s) => s.plannedPath);
  if (!path || path.length < 2) return null;
  const end = path[path.length - 1];
  return (
    <>
      <Polyline
        positions={path}
        pathOptions={{ color: "#00e5ff", weight: 3, opacity: 0.9, dashArray: "8 6" }}
      />
      {/* Endpoint = the carrot goal / boundary-hold point the plane routes toward. */}
      <CircleMarker
        center={end}
        radius={5}
        pathOptions={{ color: "#00e5ff", fillColor: "#00e5ff", fillOpacity: 0.9, weight: 2 }}
      >
        <Tooltip direction="top" offset={[0, -6]}>
          avoidance path
        </Tooltip>
      </CircleMarker>
    </>
  );
}
