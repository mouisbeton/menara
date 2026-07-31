import { useMemo } from "react";
import { runningActions, targetAction, useStore } from "../state/store";

function num(v: number | string | undefined): number | null {
  return typeof v === "number" ? v : null;
}

// Top status strip: safety-critical annunciators only. Numeric telemetry lives
// large in the Fly tab's instrument grid.
export default function HudBar() {
  const v = useStore((s) => s.vehicle);
  const wsConnected = useStore((s) => s.wsConnected);
  const link = useStore((s) => s.link);
  const actionsMap = useStore((s) => s.actions);
  const running = useMemo(() => runningActions(actionsMap), [actionsMap]);
  const tgtAction = useMemo(() => targetAction(actionsMap), [actionsMap]);
  const actionRunning = running.length > 0;
  // Prefer the action carrying target geometry for the headline chip so the
  // strip stays stable when several actions run at once.
  const primary = tgtAction ?? running[0] ?? null;

  const stale = v?.telemetry_age != null && v.telemetry_age > 3;
  const linkClass = !wsConnected || stale ? "chip chip-bad" : v?.connected ? "chip chip-ok" : "chip chip-bad";
  const linkText = !wsConnected ? "NO BACKEND" : stale ? `STALE ${v?.telemetry_age?.toFixed(0)}s` : v?.connected ? "FCU LINK" : "NO FCU";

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
