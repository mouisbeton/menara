import { useEffect, useRef } from "react";
import { Marker, Tooltip, useMapEvents } from "react-leaflet";
import L from "leaflet";
import { api } from "../api/client";
import { useStore } from "../state/store";

// Crosshair marker for the last GUIDED "fly here" target.
function targetIcon(): L.DivIcon {
  return L.divIcon({
    className: "navtarget-marker",
    html: `<svg width="30" height="30" viewBox="0 0 30 30"
             style="filter: drop-shadow(0 1px 2px rgba(0,0,0,0.5));">
             <circle cx="15" cy="15" r="9" fill="none" stroke="#0a5cd6" stroke-width="2.5"/>
             <line x1="15" y1="1" x2="15" y2="8" stroke="#0a5cd6" stroke-width="2.5"/>
             <line x1="15" y1="22" x2="15" y2="29" stroke="#0a5cd6" stroke-width="2.5"/>
             <line x1="1" y1="15" x2="8" y2="15" stroke="#0a5cd6" stroke-width="2.5"/>
             <line x1="22" y1="15" x2="29" y2="15" stroke="#0a5cd6" stroke-width="2.5"/>
           </svg>`,
    iconSize: [30, 30],
    iconAnchor: [15, 15],
  });
}

// "Fly here" is a latching map tool: arm it once and every map click retargets
// the plane, until it is toggled off (or Esc). Each click sends the goto with
// override set, so a click also preempts a running chase — that is how the
// operator pulls the aircraft off a border or out of a jamming zone without
// first hunting for the Cancel button. Rendered inside the MapContainer.
export default function FlyHereLayer() {
  const flyHere = useStore((s) => s.flyHere);
  const setFlyHere = useStore((s) => s.setFlyHere);
  const navTarget = useStore((s) => s.navTarget);
  const setNavTarget = useStore((s) => s.setNavTarget);
  const setFlyHereStatus = useStore((s) => s.setFlyHereStatus);
  // An override goto cancels the running behaviour first, so it is a multi-call
  // round trip. Ignore clicks while one is in flight: overlapping requests can
  // land out of order and leave the plane flying to the earlier point.
  const sending = useRef(false);

  const map = useMapEvents({
    click(e) {
      if (!flyHere.armed || sending.current) return;
      const { lat, lng } = e.latlng;
      const prev = navTarget;
      sending.current = true;
      setNavTarget([lat, lng]);
      setFlyHereStatus({ ok: true, text: `goto sending: ${lat.toFixed(6)}, ${lng.toFixed(6)} @ ${flyHere.alt} m…` });
      // Fall back to the previous target if the command errors or the FCU
      // rejects it. A throttle of 0 means "keep current" — send -1 so the
      // backend skips DO_CHANGE_SPEED.
      api.actions
        .navigate(lat, lng, flyHere.alt, flyHere.throttle > 0 ? flyHere.throttle : -1, true)
        .then((res) => {
          const ok = !(res && typeof res === "object" &&
                       (res as { success?: boolean }).success === false);
          if (!ok) {
            setNavTarget(prev);
            setFlyHereStatus({ ok: false, text: "FCU rejected the goto (success=false)" });
          } else {
            setFlyHereStatus({ ok: true, text: `goto sent: ${lat.toFixed(6)}, ${lng.toFixed(6)} @ ${flyHere.alt} m` });
          }
        })
        .catch((e) => {
          setNavTarget(prev);
          setFlyHereStatus({ ok: false, text: `goto FAILED: ${e instanceof Error ? e.message : String(e)}` });
        })
        .finally(() => {
          sending.current = false;
        });
    },
  });

  // Crosshair cursor while armed so it's clear a click is "live".
  useEffect(() => {
    const el = map.getContainer();
    el.style.cursor = flyHere.armed ? "crosshair" : "";
    return () => {
      el.style.cursor = "";
    };
  }, [flyHere.armed, map]);

  // Esc leaves the tool, matching the autoland and kamikaze aim gestures. It
  // matters more here: the tool now stays armed, so there has to be a way out
  // that is not the button.
  useEffect(() => {
    if (!flyHere.armed) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setFlyHere({ armed: false });
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [flyHere.armed, setFlyHere]);

  if (!navTarget) return null;
  return (
    <Marker position={navTarget} icon={targetIcon()}>
      <Tooltip direction="top" offset={[0, -12]}>
        GUIDED target
      </Tooltip>
    </Marker>
  );
}
