import { useMemo, useState } from "react";
import { CircleMarker, LayersControl, MapContainer, Marker, Polyline, TileLayer, Tooltip, useMapEvents } from "react-leaflet";
import L from "leaflet";
import "leaflet/dist/leaflet.css";
import { useStore } from "../state/store";
import MissionLayer from "./MissionLayer";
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

export default function MapView() {
  const vehicle = useStore((s) => s.vehicle);
  const trail = useStore((s) => s.trail);

  const pos = vehicle?.position ? ([vehicle.position.lat, vehicle.position.lon] as [number, number]) : null;
  const home = vehicle?.home ? ([vehicle.home.lat, vehicle.home.lon] as [number, number]) : null;
  const icon = useMemo(() => planeIcon(vehicle?.heading ?? 0), [vehicle?.heading]);

  return (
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
      <MissionLayer />
      <PlannedPathLayer />
      <FlyHereLayer />
      <AutolandLayer />
      <KamikazeAimLayer />
      <CursorCoords />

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
  );
}
