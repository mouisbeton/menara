import { useEffect } from "react";
import { Polyline, Tooltip, useMapEvents } from "react-leaflet";
import { api } from "../api/client";
import { useStore } from "../state/store";
import { bearingDeg, destination, distanceM, type LatLon } from "../mission/geo";

// Below this the bearing from cursor to QR is dominated by pixel jitter.
const MIN_AIM_SPAN_M = 25;

// Length of the drawn run-in. Purely indicative: bacok derives the real standoff
// from its own dive geometry (dive_start_alt_m / tan(dive_angle_deg), plus the
// approach leg), so this must not be read as the actual entry point.
const RUN_IN_PREVIEW_M = 500;

/**
 * Kamikaze run-in aiming. The QR is static and comes from the competition server,
 * so unlike autoland there is no point to place — one click picks the side the
 * aircraft approaches from, and the behaviour starts with that run-in heading
 * forced. Rendered inside the MapContainer.
 */
export default function KamikazeAimLayer() {
  const aim = useStore((s) => s.kamikazeAim);
  const setKamikazeAim = useStore((s) => s.setKamikazeAim);
  const cancelKamikazeAim = useStore((s) => s.cancelKamikazeAim);
  const qr = useStore((s) => s.server.qr);

  const target: LatLon | null = qr ? [qr.lat, qr.lon] : null;

  const commit = async (heading: number) => {
    setKamikazeAim({ busy: true });
    try {
      await api.actions.behavior("kamikaze", heading);
      setKamikazeAim({
        status: { ok: true, text: `Kamikaze started, run-in ${heading.toFixed(0)}°` },
      });
    } catch (e) {
      setKamikazeAim({
        status: { ok: false, text: `Kamikaze failed: ${e instanceof Error ? e.message : String(e)}` },
      });
    } finally {
      cancelKamikazeAim();
    }
  };

  const map = useMapEvents({
    click(e) {
      if (!aim.armed || aim.busy || !target) return;
      const at: LatLon = [e.latlng.lat, e.latlng.lng];
      if (distanceM(target, at) < MIN_AIM_SPAN_M) return;
      // The run-in heading is the bearing the aircraft flies: from the side we
      // picked, onto the QR.
      void commit(bearingDeg(at, target));
    },
    mousemove(e) {
      if (aim.armed && !aim.busy) setKamikazeAim({ cursor: [e.latlng.lat, e.latlng.lng] });
    },
  });

  useEffect(() => {
    const el = map.getContainer();
    el.style.cursor = aim.armed ? "crosshair" : "";
    return () => {
      el.style.cursor = "";
    };
  }, [aim.armed, map]);

  useEffect(() => {
    if (!aim.armed) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") cancelKamikazeAim();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [aim.armed, cancelKamikazeAim]);

  if (!aim.armed || !target || !aim.cursor) return null;
  if (distanceM(target, aim.cursor) < MIN_AIM_SPAN_M) return null;

  const heading = bearingDeg(aim.cursor, target);
  const back = (heading + 180) % 360;
  const tail = destination(target, back, RUN_IN_PREVIEW_M);
  // Arrowhead drawn as two barbs swept back from the QR along the run-in.
  const barb = (side: number): LatLon =>
    destination(target, (back + side + 360) % 360, RUN_IN_PREVIEW_M * 0.09);

  return (
    <>
      {/* Where the cursor is, relative to the fixed-length run-in we will fly. */}
      <Polyline
        positions={[target, aim.cursor]}
        pathOptions={{ color: "#c62f22", weight: 1, opacity: 0.45, dashArray: "3 7" }}
      />
      <Polyline positions={[tail, target]} pathOptions={{ color: "#c62f22", weight: 3, opacity: 0.9 }}>
        <Tooltip sticky>run-in {heading.toFixed(0)}°</Tooltip>
      </Polyline>
      <Polyline
        positions={[barb(-22), target, barb(22)]}
        pathOptions={{ color: "#c62f22", weight: 3, opacity: 0.9 }}
      />
    </>
  );
}
