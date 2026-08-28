import { useEffect, useMemo, useRef, useState } from "react";
import { CircleMarker, LayersControl, MapContainer, Marker, Polyline, TileLayer, Tooltip, useMapEvents } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { useStore } from "../state/store";
import MissionLayer from "./MissionLayer";
import GeofenceLayer from "./GeofenceLayer";
import MeasureLayer, { formatDistance, pathLength } from "./MeasureLayer";
import ServerLayers from "./ServerLayers";
import FlyHereLayer from "./FlyHereLayer";
import AutolandLayer from "./AutolandLayer";
import KamikazeAimLayer from "./KamikazeAimLayer";
import PlannedPathLayer from "./PlannedPathLayer";

// Sim home (also the sensible default map center for the competition field).
const DEFAULT_CENTER: [number, number] = [-7.6180182, 112.846064];

function planeIcon(headingDeg: number): L.DivIcon {
  const rot = Number.isFinite(headingDeg) ? headingDeg : 0;
  return L.divIcon({
    className: "plane-marker",
    html: `<svg width="34" height="34" viewBox="0 0 24 24"
             style="transform: rotate(${rot}deg); transform-origin: 50% 50%; filter: drop-shadow(0 1px 2px rgba(0,0,0,0.5));">
             <path d="M12 2 L19 21 L12 17 L5 21 Z" fill="#1e7bff" stroke="#ffffff" stroke-width="1.5"/>
           </svg>`,
    iconSize: [34, 34],
    iconAnchor: [17, 17],
  });
}

function CursorCoords() {
  const [pos, setPos] = useState<{ lat: number; lng: number } | null>(null);

  useMapEvents({
    mousemove: (e) => setPos(e.latlng),
    mouseout: () => setPos(null),
  });

  if (!pos) return null;

  return (
    <div className="cursor-coords">
      {pos.lat.toFixed(6)}, {pos.lng.toFixed(6)}
    </div>
  );
}

// Keeps the map on the aircraft. Two separate behaviours on purpose:
//
//   * The FIRST fix always centres the map, whether or not follow is on. Until
//     the GPS reports a position the map is sitting on a hardcoded default,
//     which is almost never where the aircraft is; jumping there once as soon
//     as it is known is what the operator wants every time. It re-arms if the
//     position is lost entirely, so a fix regained after a dropout re-centres.
//
//   * Follow then keeps it centred on every telemetry tick, and is released
//     the moment the operator drags the map — otherwise a 5 Hz re-centre
//     fights the drag and the map cannot be moved at all while it is on.
function PlaneFollower(
  { lat, lon, follow, onRelease }:
  { lat: number | null; lon: number | null; follow: boolean; onRelease: () => void },
) {
  const map = useMapEvents({ dragstart: onRelease });
  const centred = useRef(false);

  useEffect(() => {
    if (lat == null || lon == null) {
      centred.current = false;   // re-arm for the next fix
      return;
    }
    if (!centred.current) {
      centred.current = true;
      map.setView([lat, lon], map.getZoom());
      return;
    }
    // animate:false — at 5 Hz an animated pan never finishes before the next
    // one starts, which reads as the map sliding around behind the aircraft.
    if (follow) map.panTo([lat, lon], { animate: false });
  }, [lat, lon, follow, map]);

  return null;
}

export default function MapView() {
  const vehicle = useStore((s) => s.vehicle);
  const trail = useStore((s) => s.trail);
  const measure = useStore((s) => s.measure);
  const toggleMeasure = useStore((s) => s.toggleMeasure);
  const undoMeasurePoint = useStore((s) => s.undoMeasurePoint);
  const clearMeasure = useStore((s) => s.clearMeasure);

  const [follow, setFollow] = useState(true);

  // 0/0 is what a GPS reports before it locks, not a place the aircraft is.
  // The backend already withholds a position without a fix; this guard means a
  // frontend running against an older backend still refuses to fly the map to
  // Null Island, where the satellite layer has no imagery.
  const fix = vehicle?.position && !(vehicle.position.lat === 0 && vehicle.position.lon === 0)
    ? vehicle.position : null;
  const lat = fix?.lat ?? null;
  const lon = fix?.lon ?? null;

  const pos = fix ? ([fix.lat, fix.lon] as [number, number]) : null;
  const home = vehicle?.home ? ([vehicle.home.lat, vehicle.home.lon] as [number, number]) : null;
  const icon = useMemo(() => planeIcon(vehicle?.heading ?? 0), [vehicle?.heading]);

  return (
    <>
    <label className="map-follow" title="Keep the map centred on the aircraft. Dragging the map turns this off.">
      <input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} />
      Auto-pan
      {follow && lat == null && <span className="mf-wait">waiting for GPS</span>}
    </label>
    <div className="map-tools">
      <button
        className={measure.active ? "map-tool on" : "map-tool"}
        onClick={toggleMeasure}
        title="Measure distance: click points on the map to lay out a path"
      >
        Measure
      </button>
      {measure.active && (
        <div className="measure-box">
          <div className="measure-total">
            {measure.points.length < 2
              ? "click two or more points"
              : formatDistance(pathLength(measure.points))}
          </div>
          {measure.points.length > 1 && (
            <div className="measure-sub">
              {measure.points.length} points · direct{" "}
              {formatDistance(
                pathLength([measure.points[0], measure.points[measure.points.length - 1]]),
              )}
            </div>
          )}
          <div className="measure-actions">
            <button disabled={measure.points.length === 0} onClick={undoMeasurePoint}>Undo</button>
            <button disabled={measure.points.length === 0} onClick={clearMeasure}>Clear</button>
          </div>
        </div>
      )}
    </div>
    <MapContainer center={pos ?? DEFAULT_CENTER} zoom={16} className="map">
      <LayersControl position="topright">
        {/* Tiles go through the backend cache proxy so they work offline once
            cached / prefetched (menara_prefetch). */}
        <LayersControl.BaseLayer checked name="Satellite (Esri)">
          <TileLayer attribution="Tiles &copy; Esri" url="/tiles/sat/{z}/{x}/{y}.png" maxZoom={19} />
        </LayersControl.BaseLayer>
        <LayersControl.BaseLayer name="Streets (OSM)">
          <TileLayer attribution="&copy; OpenStreetMap contributors" url="/tiles/osm/{z}/{x}/{y}.png" maxZoom={19} />
        </LayersControl.BaseLayer>
      </LayersControl>

      <ServerLayers />
      <GeofenceLayer />
      <MeasureLayer />
      <MissionLayer />
      <PlannedPathLayer />
      <FlyHereLayer />
      <AutolandLayer />
      <KamikazeAimLayer />
      <CursorCoords />
      <PlaneFollower lat={lat} lon={lon} follow={follow} onRelease={() => setFollow(false)} />

      {trail.length > 1 && <Polyline positions={trail} pathOptions={{ color: "#1e7bff", weight: 2, opacity: 0.75 }} />}

      {home && (
        <CircleMarker center={home} radius={6} pathOptions={{ color: "#ffffff", fillColor: "#147d4e", fillOpacity: 1, weight: 2 }}>
          <Tooltip>Home</Tooltip>
        </CircleMarker>
      )}

      {pos && (
        <Marker position={pos} icon={icon}>
          <Tooltip direction="top" offset={[0, -14]}>
            {vehicle?.mode} · {vehicle?.position?.rel_alt?.toFixed(0) ?? "?"} m
          </Tooltip>
        </Marker>
      )}
    </MapContainer>
    </>
  );
}
