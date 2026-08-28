import { useMemo } from "react";
import { usePlayback } from "../state/playback";
import { runningActions, targetAction, useStore } from "../state/store";

function num(v: number | string | undefined): number | null {
  return typeof v === "number" ? v : null;
}

// sensor_msgs/NavSatStatus, as mavros copies it from GPS_RAW_INT. This is the
// RAW GPS receiver's state, not whether the aircraft knows where it is — the
// position on the map is the EKF solution and can be good while this is not
// (see ros_iface._has_fix). Shown so a degraded receiver is still visible.
function gpsChip(fixType: number | undefined): { text: string; cls: string } | null {
  if (fixType == null) return null;
  if (fixType < 0) return { text: "GPS NO FIX", cls: "chip chip-warn" };
  if (fixType === 0) return { text: "GPS UNAUG", cls: "chip chip-ok" };
  if (fixType === 1) return { text: "GPS SBAS", cls: "chip chip-ok" };
  if (fixType === 2) return { text: "GPS GBAS", cls: "chip chip-ok" };
  return { text: `GPS ${fixType}`, cls: "chip chip-ok" };
}

// Top status strip: safety-critical annunciators only. Numeric telemetry lives
// large in the Fly tab's instrument grid.
export default function HudBar() {
  const v = useStore((s) => s.vehicle);
  const wsConnected = useStore((s) => s.wsConnected);
  const replaying = usePlayback((s) => s.recording !== null);
  const link = useStore((s) => s.link);
  const actionsMap = useStore((s) => s.actions);
  const running = useMemo(() => runningActions(actionsMap), [actionsMap]);
  const tgtAction = useMemo(() => targetAction(actionsMap), [actionsMap]);
  const actionRunning = running.length > 0;
  // Prefer the action carrying target geometry for the headline chip so the
  // strip stays stable when several actions run at once.
  const primary = tgtAction ?? running[0] ?? null;

  const stale = v?.telemetry_age != null && v.telemetry_age > 3;
  // A replay has no backend socket by design, so the annunciator reports the
  // link the recording captured rather than flagging our own absent one.
  const backend = wsConnected || replaying;
  const linkClass = !backend || stale ? "chip chip-bad" : v?.connected ? "chip chip-ok" : "chip chip-bad";
  const linkText = !backend ? "NO BACKEND" : stale ? `STALE ${v?.telemetry_age?.toFixed(0)}s` : v?.connected ? "FCU LINK" : "NO FCU";

  // Only worth a chip when the receiver is unhappy; a healthy GPS is the normal
  // case and does not need to spend space on the strip.
  const gps = gpsChip(v?.gps?.fix_type);
  const showGps = gps != null && (v?.gps?.fix_type ?? 0) < 0;

  const tgt = num(tgtAction?.feedback?.distance_to_target_m);
  const brg = num(tgtAction?.feedback?.bearing_to_target_deg);

  return (
    <div className="statusbar">
      <span className={linkClass}>{linkText}</span>
      {link?.mode === "remote" && (
        <span className={`chip ${link.ground_link.ok ? "chip-ok" : "chip-bad"}`} title="miniPC ↔ ground">
          {link.rtt_ms != null ? `${link.rtt_ms} ms` : "LINK?"}
        </span>
      )}
      <span className={`chip ${v?.armed ? "chip-bad" : "chip-ok"}`}>{v?.armed ? "ARMED" : "DISARMED"}</span>
      <span className="chip chip-mode">{v?.mode || "—"}</span>
      {showGps && gps && (
        <span
          className={gps.cls}
          title="Raw GPS receiver reports no fix. The map position comes from the EKF (GLOBAL_POSITION_INT) and may still be good."
        >
          {gps.text}
        </span>
      )}

      {actionRunning && primary && (
        <span className="status-action">
          <span className="chip chip-run">{primary.name}</span>
          {tgt != null && <span className="status-metric">TGT {tgt.toFixed(0)}<i>m</i></span>}
          {brg != null && <span className="status-metric">BRG {brg.toFixed(0)}<i>°</i></span>}
          {typeof primary.feedback?.status === "string" && <span className="status-metric">{primary.feedback.status}</span>}
        </span>
      )}
    </div>
  );
}
