import { memo, useMemo } from "react";
import { Marker, Polyline, Tooltip, useMapEvents } from "react-leaflet";
import L from "leaflet";
import { useStore } from "../state/store";
import { hasCoordinate } from "../mission/commandSpec";

function wpIcon(index: number, current: boolean): L.DivIcon {
  const bg = current ? "#f2b705" : "#e8951a";
  return L.divIcon({
    className: "wp-marker",
    html: `<div style="background:${bg};color:#16212c;border:2px solid #ffffff;border-radius:50%;
             width:22px;height:22px;display:flex;align-items:center;justify-content:center;
             font-family:'IBM Plex Mono',monospace;font-size:11px;font-weight:600;
             box-shadow:0 1px 3px rgba(0,0,0,0.4);">${index}</div>`,
    iconSize: [22, 22],
    iconAnchor: [11, 11],
  });
}

// Memoized: MapView re-renders ~5 Hz for telemetry, but this layer must NOT —
// re-rendering mid-drag resets each marker to its stored position and cancels
// the drag. It re-renders only when its own store slices (draft/edit) change.
function MissionLayerInner() {
  const draft = useStore((s) => s.missionDraft);
  const edit = useStore((s) => s.missionEdit);
  const addWaypoint = useStore((s) => s.addWaypoint);
  const updateWaypoint = useStore((s) => s.updateWaypoint);
  const flyHereArmed = useStore((s) => s.flyHere.armed);
  const landing = useStore((s) => s.landPlan.stage !== "idle");
  const aiming = useStore((s) => s.kamikazeAim.armed);
  const fencing = useStore((s) => s.fenceDraw.active);
  const measuring = useStore((s) => s.measure.active);

  useMapEvents({
    click(e) {
      // "Fly here", autoland placement, kamikaze aiming, fence drawing and the
      // ruler take the click when active, so a click meant for them never also
      // adds a waypoint.
      if (edit && !flyHereArmed && !landing && !aiming && !fencing && !measuring)
        addWaypoint(e.latlng.lat, e.latlng.lng);
    },
  });

  // Only NAV_* items with a real coordinate go on the map. Non-coordinate
  // commands (DO_JUMP, RTL, DO_CHANGE_SPEED) keep their mission sequence number
  // but are not plotted, so no phantom (0,0) markers or route legs. `seq` is
  // the original mission index so labels match the table.
  const navWps = useMemo(
    () =>
      draft
        .map((w, i) => ({ w, seq: i }))
        .filter(({ w }) => hasCoordinate(w.command) && !(w.lat === 0 && w.lon === 0)),
    [draft],
  );
  const line = useMemo(() => navWps.map(({ w }) => [w.lat, w.lon] as [number, number]), [navWps]);

  return (
    <>
      {line.length > 1 && (
        <Polyline positions={line} pathOptions={{ color: "#e8951a", weight: 2, dashArray: "6 4" }} />
      )}
      {navWps.map(({ w, seq }) => (
        <Marker
          key={seq}
          position={[w.lat, w.lon]}
          icon={wpIcon(seq + 1, w.is_current)}
          draggable={edit}
          eventHandlers={{
            dragend: (e) => {
              const ll = (e.target as L.Marker).getLatLng();
              updateWaypoint(seq, { lat: ll.lat, lon: ll.lng });
            },
          }}
        >
          <Tooltip direction="top" offset={[0, -12]}>
            #{seq + 1} · {w.alt} m
          </Tooltip>
        </Marker>
      ))}
    </>
  );
}

const MissionLayer = memo(MissionLayerInner);
export default MissionLayer;
