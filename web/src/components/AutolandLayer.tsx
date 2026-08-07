import { useEffect } from "react";
import { CircleMarker, Marker, Polyline, Tooltip, useMapEvents } from "react-leaflet";
import L from "leaflet";
import { api } from "../api/client";
import { useStore } from "../state/store";
import {
  APPROACH_LENGTH_M,
  AUTOLAND_LENGTH,
  approachCourse,
  buildAutoland,
  endsWithGeneratedApproach,
} from "../mission/autoland";
import { destination, distanceM, type LatLon } from "../mission/geo";
import { hasCoordinate } from "../mission/commandSpec";

// Two clicks that are almost the same point give a meaningless bearing, so the
// second click is ignored until the cursor is a sensible distance away.
const MIN_DIRECTION_SPAN_M = 15;

const CMD_LAND = 21;
const CMD_WAYPOINT = 16;

function touchdownIcon(): L.DivIcon {
  return L.divIcon({
    className: "autoland-marker",
    html: `<svg width="28" height="28" viewBox="0 0 28 28"
             style="filter: drop-shadow(0 1px 2px rgba(0,0,0,0.5));">
             <circle cx="14" cy="14" r="9" fill="none" stroke="#147d4e" stroke-width="2.5"/>
             <path d="M14 5 L14 23 M5 14 L23 14" stroke="#147d4e" stroke-width="2.5"/>
           </svg>`,
    iconSize: [28, 28],
    iconAnchor: [14, 14],
  });
}

/**
 * "Land" places an autoland approach with two map clicks: first the touchdown
 * point, then a point on the side the aircraft approaches from. The second click
 * only sets the bearing — the descent ladder's length is fixed by the profile in
 * mission/autoland.ts. On the second click the approach is appended to the live
 * mission and made current. Rendered inside the MapContainer.
 */
export default function AutolandLayer() {
  const plan = useStore((s) => s.landPlan);
  const setLandPlan = useStore((s) => s.setLandPlan);
  const cancelLandPlan = useStore((s) => s.cancelLandPlan);
  const setMissionDraft = useStore((s) => s.setMissionDraft);
  const home = useStore((s) => s.vehicle?.home ?? null);

  const active = plan.stage !== "idle";

  const commit = async (touchdown: LatLon, from: LatLon) => {
    setLandPlan({ busy: true });
    try {
      const live = await api.mission.get(true);
      let base = live.waypoints;

      // Replace an approach we generated earlier instead of stacking a second
      // one behind it. A mission ending in a hand-built NAV_LAND is left alone,
      // but flagged, since appending puts two landings in one mission.
      const replaced = endsWithGeneratedApproach(base);
      if (replaced) base = base.slice(0, base.length - AUTOLAND_LENGTH);

      // Mission item 0 is the home slot; a mission that starts with a real
      // approach waypoint would lose it. Seed the slot the way the reference
      // .waypoints files do.
      let seeded = false;
      if (base.length === 0) {
        if (!home) throw new Error("mission is empty and home is unknown — cannot seed item 0");
        base = [{
          frame: 3, command: CMD_WAYPOINT, is_current: true, autocontinue: true,
          param1: 0, param2: 0, param3: 0, param4: 0,
          lat: home.lat, lon: home.lon, alt: home.alt,
        }];
        seeded = true;
      }

      const trailingLand = !replaced && base[base.length - 1]?.command === CMD_LAND;
      const merged = [...base, ...buildAutoland(touchdown, from)];
      const approachSeq = base.length; // the first descent gate

      const push = await api.mission.push(merged);
      if (!push.success) throw new Error("FCU rejected the mission push");
      const cur = await api.mission.setCurrent(approachSeq);
      if (!cur.success) throw new Error(`mission written (${merged.length} items) but set-current failed`);

      setMissionDraft(merged);
      const notes = [
        replaced ? "replaced previous approach" : null,
        seeded ? "seeded home as item 1" : null,
        trailingLand ? "WARNING: mission already ended in NAV_LAND" : null,
      ].filter(Boolean);
      setLandPlan({
        status: {
          ok: !trailingLand,
          text: `Autoland: course ${approachCourse(touchdown, from).toFixed(0)}°, ` +
                `${merged.length} items, current → #${approachSeq + 1}` +
                (notes.length ? ` (${notes.join("; ")})` : ""),
        },
      });
    } catch (e) {
      setLandPlan({
        status: { ok: false, text: `Autoland failed: ${e instanceof Error ? e.message : String(e)}` },
      });
    } finally {
      cancelLandPlan();
    }
  };

  const map = useMapEvents({
    click(e) {
      if (!active || plan.busy) return;
      const at: LatLon = [e.latlng.lat, e.latlng.lng];
      if (plan.stage === "touchdown") {
        setLandPlan({ stage: "direction", touchdown: at, cursor: at, status: null });
      } else if (plan.touchdown && distanceM(plan.touchdown, at) >= MIN_DIRECTION_SPAN_M) {
        void commit(plan.touchdown, at);
      }
    },
    mousemove(e) {
      if (plan.stage === "direction" && !plan.busy) {
        setLandPlan({ cursor: [e.latlng.lat, e.latlng.lng] });
      }
    },
  });

  // Crosshair only while picking the aim point; the direction stage keeps the
  // normal arrow, which is the cue that the rubber band is following it.
  useEffect(() => {
    const el = map.getContainer();
    el.style.cursor = plan.stage === "touchdown" ? "crosshair" : "";
    return () => {
      el.style.cursor = "";
    };
  }, [plan.stage, map]);

  // Escape backs out of a half-placed approach.
  useEffect(() => {
    if (!active) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancelLandPlan();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [active, cancelLandPlan]);

  if (!plan.touchdown) return null;

  // Live preview of where the ladder will land once the bearing is committed.
  const span = plan.cursor ? distanceM(plan.touchdown, plan.cursor) : 0;
  const aiming = plan.stage === "direction" && plan.cursor && span >= MIN_DIRECTION_SPAN_M;
  // DO_CHANGE_SPEED carries no coordinate; plotting it would drop a marker at
  // (0, 0) off the coast of Africa.
  const gates = aiming
    ? buildAutoland(plan.touchdown, plan.cursor!).filter((w) => hasCoordinate(w.command))
    : [];
  const entry = aiming
    ? destination(plan.touchdown, (approachCourse(plan.touchdown, plan.cursor!) + 180) % 360, APPROACH_LENGTH_M)
    : null;

  return (
    <>
      <Marker position={plan.touchdown} icon={touchdownIcon()}>
        <Tooltip direction="top" offset={[0, -12]}>Touchdown</Tooltip>
      </Marker>

      {/* Rubber band from the aim point to the cursor: the side we come from. */}
      {plan.stage === "direction" && plan.cursor && (
        <Polyline
          positions={[plan.touchdown, plan.cursor]}
          pathOptions={{ color: "#147d4e", weight: 1.5, opacity: 0.7, dashArray: "4 6" }}
        />
      )}

      {entry && (
        <Polyline
          positions={[entry, plan.touchdown]}
          pathOptions={{ color: "#147d4e", weight: 3, opacity: 0.9 }}
        />
      )}
      {gates.map((w, i) => (
        <CircleMarker
          key={i}
          center={[w.lat, w.lon]}
          radius={5}
          pathOptions={{ color: "#ffffff", fillColor: "#147d4e", fillOpacity: 1, weight: 2 }}
        >
          <Tooltip direction="top" offset={[0, -6]}>
            {w.command === CMD_LAND ? "LAND" : `${w.alt} m`}
          </Tooltip>
        </CircleMarker>
      ))}
    </>
  );
}
