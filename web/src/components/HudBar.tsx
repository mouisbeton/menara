import type { ActionState } from "../api/types";
import { useStore } from "../state/store";

const RUNNING: ActionState[] = ["sending", "accepted", "executing", "feedback", "canceling"];

function num(v: number | string | undefined): number | null {
  return typeof v === "number" ? v : null;
}

// Top status strip: safety-critical annunciators only. Numeric telemetry lives
// large in the Fly tab's instrument grid.
export default function HudBar() {
  const v = useStore((s) => s.vehicle);
  const wsConnected = useStore((s) => s.wsConnected);
  const link = useStore((s) => s.link);
  const action = useStore((s) => s.action);
  const actionRunning = action != null && RUNNING.includes(action.state);
  const fb = action?.feedback;

  const stale = v?.telemetry_age != null && v.telemetry_age > 3;
  const linkClass = !wsConnected || stale ? "chip chip-bad" : v?.connected ? "chip chip-ok" : "chip chip-bad";
  const linkText = !wsConnected ? "NO BACKEND" : stale ? `STALE ${v?.telemetry_age?.toFixed(0)}s` : v?.connected ? "FCU LINK" : "NO FCU";

  const tgt = num(fb?.distance_to_target_m);
  const brg = num(fb?.bearing_to_target_deg);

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

      {actionRunning && (
        <span className="status-action">
          <span className="chip chip-run">{action!.name}</span>
          {tgt != null && <span className="status-metric">TGT {tgt.toFixed(0)}<i>m</i></span>}
          {brg != null && <span className="status-metric">BRG {brg.toFixed(0)}<i>°</i></span>}
          {typeof fb?.status === "string" && <span className="status-metric">{fb.status}</span>}
        </span>
      )}
    </div>
  );
}
