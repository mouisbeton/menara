import { memo } from "react";
import { Circle, Marker, Tooltip } from "react-leaflet";
import L from "leaflet";
import { useStore } from "../state/store";

function adversaryIcon(team: number, yawDeg: number, locking: boolean): L.DivIcon {
  const rot = Number.isFinite(yawDeg) ? yawDeg : 0;
  const color = locking ? "#c62f22" : "#e5484d";
  return L.divIcon({
    className: "adv-marker",
    html: `<div style="position:relative;width:34px;height:34px;">
             <svg width="34" height="34" viewBox="0 0 24 24"
                  style="transform: rotate(${rot}deg); transform-origin:50% 50%; filter: drop-shadow(0 1px 2px rgba(0,0,0,0.5));">
               <path d="M12 2 L19 21 L12 17 L5 21 Z" fill="${color}" stroke="#ffffff" stroke-width="1.5"/>
             </svg>
             <span style="position:absolute;top:-7px;right:-7px;background:${color};color:#fff;
                    border:1px solid #fff;border-radius:8px;padding:0 4px;font-family:'IBM Plex Mono',monospace;
                    font-size:10px;font-weight:600;">T${team}</span>
           </div>`,
    iconSize: [34, 34],
    iconAnchor: [17, 17],
  });
}

const qrIcon = L.divIcon({
  className: "qr-marker",
  html: `<div style="width:22px;height:22px;background:#8b4dc4;border:2px solid #ffffff;border-radius:3px;
           display:flex;align-items:center;justify-content:center;font-family:'IBM Plex Mono',monospace;
           font-size:10px;font-weight:600;color:#fff;box-shadow:0 1px 3px rgba(0,0,0,0.4);">QR</div>`,
  iconSize: [22, 22],
  iconAnchor: [11, 11],
});

function ServerLayersInner() {
  const jamming = useStore((s) => s.server.jamming);
  const adversaries = useStore((s) => s.server.adversaries);
  const qr = useStore((s) => s.server.qr);

  return (
    <>
      {jamming.map((a) => (
        <Circle
          key={a.id}
          center={[a.lat, a.lon]}
          radius={a.radius}
          pathOptions={{ color: "red", weight: 1, fillColor: "red", fillOpacity: 0.2 }}
        >
          <Tooltip>Jamming #{a.id} · {a.radius} m</Tooltip>
        </Circle>
      ))}

      {adversaries.map((adv) => (
        <Marker key={adv.team} position={[adv.lat, adv.lon]} icon={adversaryIcon(adv.team, adv.yaw, adv.locking)}>
          <Tooltip direction="top" offset={[0, -14]}>
            Team {adv.team} · {adv.speed.toFixed(0)} m/s · {adv.alt.toFixed(0)} m{adv.locking ? " · LOCKING" : ""}
          </Tooltip>
        </Marker>
      ))}

      {qr && (
        <Marker position={[qr.lat, qr.lon]} icon={qrIcon}>
          <Tooltip>QR target</Tooltip>
        </Marker>
      )}
    </>
  );
}

const ServerLayers = memo(ServerLayersInner);
export default ServerLayers;
