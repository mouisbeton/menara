import { useState } from "react";
import { api } from "../api/client";
import type { ActionState } from "../api/types";
import { useStore } from "../state/store";

const RUNNING: ActionState[] = ["sending", "accepted", "executing", "feedback", "canceling"];
const GOOD: ActionState[] = ["succeeded"];
const BAD: ActionState[] = ["aborted", "rejected", "error", "canceled"];

function ActionStatus() {
  const action = useStore((s) => s.action);
  if (!action) return <div className="note">No action running.</div>;

  const cls = RUNNING.includes(action.state)
    ? "note note-run"
    : GOOD.includes(action.state)
      ? "note note-ok"
      : BAD.includes(action.state)
        ? "note note-bad"
        : "note";

  return (
    <div className={cls}>
      <b>{action.name}</b> · {action.state}
      {action.feedback && (
        <div className="fb">
          {Object.entries(action.feedback).map(([k, val]) => (
            <span key={k}>{k}={typeof val === "number" ? val : String(val)}</span>
          ))}
        </div>
      )}
      {action.result && <div className="fb">result: {JSON.stringify(action.result)}</div>}
      {action.error && <div className="fb">error: {action.error}</div>}
    </div>
  );
}

export default function BehaviorPanel({ compact = false }: { compact?: boolean }) {
  const v = useStore((s) => s.vehicle);
  const wsConnected = useStore((s) => s.wsConnected);
  const linkLost = useStore((s) => s.link?.lost ?? false);
  const blocked = !wsConnected || linkLost;
  const flyHere = useStore((s) => s.flyHere);
  const setFlyHere = useStore((s) => s.setFlyHere);
  const [team, setTeam] = useState(2);
  const [navLat, setNavLat] = useState(0);
  const [navLon, setNavLon] = useState(0);
  const [navAlt, setNavAlt] = useState(50);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);

  const run = async (label: string, fn: () => Promise<unknown>) => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fn();
      setMsg({ text: `${label}: ${JSON.stringify(res)}`, ok: true });
    } catch (e) {
      setMsg({ text: `${label} failed: ${e instanceof Error ? e.message : String(e)}`, ok: false });
    } finally {
      setBusy(false);
    }
  };

  const fillFromVehicle = () => {
    if (v?.position) {
      setNavLat(v.position.lat);
      setNavLon(v.position.lon);
    }
  };

  return (
    <div className={compact ? "behavior compact" : "behavior"}>
      <div className="section-label">Behavior</div>
      <ActionStatus />
      <div className="ctl-row">
        <button className="mini" disabled={busy || blocked} onClick={() => run("Fighter", () => api.actions.behavior("fighter"))}>Fighter</button>
        <button className="mini" disabled={busy || blocked} onClick={() => run("Kamikaze BT", () => api.actions.behavior("kamikaze"))}>Kamikaze</button>
        <span className="ctl-div" />
        <input className="team-in" type="number" title="Chase target team #"
          value={team} onChange={(e) => setTeam(Number(e.target.value))} />
        <button className="mini" disabled={busy || blocked} onClick={() => run(`Chase team ${team}`, () => api.actions.chase(team))}>Chase</button>
        <span className="ctl-div" />
        <button className="mini danger" disabled={busy || blocked} onClick={() => run("Cancel", () => api.actions.cancel())}>Cancel</button>
      </div>

      <div className="ctl-row">
        <button className={flyHere.armed ? "mini primary" : "mini"} disabled={blocked}
          title="Arm, then click the map to send a GUIDED goal there"
          onClick={() => setFlyHere({ armed: !flyHere.armed })}>
          {flyHere.armed ? "Click map…" : "Fly here"}
        </button>
        <input className="alt-in" type="number" title="GUIDED target altitude (m)"
          value={flyHere.alt} onChange={(e) => setFlyHere({ alt: Number(e.target.value) })} />
        <span className="unit">m</span>
        <input className="alt-in" type="number" min={0} max={100} step={5}
          title="Cruise throttle % (0 = keep current speed)"
          value={flyHere.throttle}
          onChange={(e) => setFlyHere({ throttle: Math.max(0, Math.min(100, Number(e.target.value))) })} />
        <span className="unit">% thr</span>
        {flyHere.armed && <span className="hint">click a point on the map</span>}
      </div>

      <details className="more">
        <summary>Navigate / kamikaze coordinate</summary>
        <div className="toolbar">
          <label className="param-field"><span>Lat</span>
            <input type="number" step="0.0000001" value={navLat} onChange={(e) => setNavLat(Number(e.target.value))} />
          </label>
          <label className="param-field"><span>Lon</span>
            <input type="number" step="0.0000001" value={navLon} onChange={(e) => setNavLon(Number(e.target.value))} />
          </label>
          <label className="param-field"><span>Alt</span>
            <input type="number" value={navAlt} onChange={(e) => setNavAlt(Number(e.target.value))} />
          </label>
        </div>
        <div className="toolbar">
          <button onClick={fillFromVehicle}>Use current pos</button>
          <button disabled={busy || blocked || (navLat === 0 && navLon === 0)}
            onClick={() => run("Navigate", () => api.actions.navigate(navLat, navLon, navAlt))}>Navigate</button>
          <button disabled={busy || blocked || (navLat === 0 && navLon === 0)}
            onClick={() => run("Kamikaze coord", () => api.actions.kamikaze(navLat, navLon))}>Kamikaze here</button>
        </div>
      </details>

      {msg && <div className={msg.ok ? "note note-ok" : "note note-bad"}>{msg.text}</div>}
    </div>
  );
}
