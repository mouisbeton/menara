import { useEffect, useMemo, useState } from "react";
import { api } from "../api/client";
import type { ActionEventData, ActionState } from "../api/types";
import { displayActions, RUNNING_ACTION_STATES, useStore } from "../state/store";

const GOOD: ActionState[] = ["succeeded"];
const BAD: ActionState[] = ["aborted", "rejected", "error", "canceled"];

function ActionRow({ action }: { action: ActionEventData }) {
  const cls = RUNNING_ACTION_STATES.includes(action.state)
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

function ActionStatus() {
  const actions = useStore((s) => s.actions);
  const lastActionName = useStore((s) => s.lastActionName);
  const shown = useMemo(() => displayActions(actions, lastActionName), [actions, lastActionName]);
  if (shown.length === 0) return <div className="note">No action running.</div>;
  return (
    <>
      {shown.map((a) => (
        <ActionRow key={a.name} action={a} />
      ))}
    </>
  );
}

// Live QR-dive readout: mripat streams this while a kamikaze dive runs. The
// three pills track the rulebook gates — the QR must be DETECTED, entirely
// IN HIT AREA (zero tolerance), and DECODED — and the payload/aim show once read.
function KamikazeStatus() {
  const k = useStore((s) => s.kamikaze);
  if (!k) return null;
  const stale = Date.now() / 1000 - k.stamp > 3;
  const pill = (on: boolean, label: string) => (
    <span className={`kmk-pill ${on ? "kmk-on" : "kmk-off"}`}>{label}</span>
  );
  return (
    <div className={`note kmk ${stale ? "kmk-stale" : ""}`}>
      <div className="kmk-pills">
        {pill(k.detected, "DETECTED")}
        {pill(k.in_hit_area, "IN HIT AREA")}
        {pill(k.decoded, "DECODED")}
      </div>
      <div className="fb">
        {k.decoded && k.qr_text && <span>qr=&quot;{k.qr_text}&quot;</span>}
        <span>ex={k.error_x.toFixed(2)}</span>
        <span>ey={k.error_y.toFixed(2)}</span>
        {stale && <span>(stale)</span>}
      </div>
    </div>
  );
}

export default function BehaviorPanel({ compact = false }: { compact?: boolean }) {
  const v = useStore((s) => s.vehicle);
  const wsConnected = useStore((s) => s.wsConnected);
  const blocked = !wsConnected;
  const flyHere = useStore((s) => s.flyHere);
  const setFlyHere = useStore((s) => s.setFlyHere);
  const flyHereStatus = useStore((s) => s.flyHereStatus);
  const kamikazeAim = useStore((s) => s.kamikazeAim);
  const setKamikazeAim = useStore((s) => s.setKamikazeAim);
  const cancelKamikazeAim = useStore((s) => s.cancelKamikazeAim);
  const qr = useStore((s) => s.server.qr);
  // Chase targets come from the live server feed, not a typed number: bacok
  // chases on the adversary's telemetry, so a team absent from this list cannot
  // be chased at all. Empty list = nobody to chase, and both buttons say so.
  const adversaries = useStore((s) => s.server.adversaries);
  const [team, setTeam] = useState(0);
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

  // Keep the selection valid as teams come and go: adopt the only contact when
  // there is exactly one, and drop a selection whose team has left the feed so
  // the buttons disable instead of aiming at someone no longer transmitting.
  const teamsKey = adversaries.map((a) => a.team).join(",");
  useEffect(() => {
    const live = adversaries.map((a) => a.team);
    if (team !== 0 && !live.includes(team)) setTeam(live.length === 1 ? live[0] : 0);
    else if (team === 0 && live.length === 1) setTeam(live[0]);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [teamsKey]);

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
      <KamikazeStatus />
      <div className="ctl-row">
        <button className="mini" disabled={busy || blocked || team === 0}
          title={team === 0
            ? (adversaries.length === 0
                ? "No adversary telemetry from the server yet"
                : "Pick the team to chase first")
            : `Chase team ${team} (GUIDED, object detection, hold until locked)`}
          onClick={() => run(`Fighter vs team ${team}`,
            () => api.actions.behavior("fighter", undefined, team))}>Fighter</button>
        {/* Kamikaze arms a one-click aim on the map: the QR is static, so only
            the run-in direction is chosen. KamikazeAimLayer sends the goal. */}
        <button className={kamikazeAim.armed ? "mini toggle on" : "mini"}
          disabled={busy || blocked || kamikazeAim.busy || !qr}
          title={qr ? "Arm, then click the side the dive should approach the QR from"
                    : "No QR position from the competition server yet"}
          onClick={() => (kamikazeAim.armed
            ? cancelKamikazeAim()
            : setKamikazeAim({ armed: true, cursor: null, status: null }))}>
          {kamikazeAim.armed ? "Click side…" : "Kamikaze"}
        </button>
        <span className="ctl-div" />
        <select className="team-in" title="Chase target team"
          value={team} onChange={(e) => setTeam(Number(e.target.value))}>
          <option value={0}>
            {adversaries.length === 0 ? "no contacts" : "select team…"}
          </option>
          {adversaries.map((a) => (
            <option key={a.team} value={a.team}>team {a.team}</option>
          ))}
        </select>
        <button className="mini" disabled={busy || blocked || team === 0}
          onClick={() => run(`Chase team ${team}`, () => api.actions.chase(team))}>Chase</button>
        <span className="ctl-div" />
        <button className="mini danger" disabled={busy || blocked} onClick={() => run("Cancel", () => api.actions.cancel())}>Cancel</button>
        {/* mripat owns the 4 s lock timer and shows its progress on the video
            HUD. This throws the accumulated streak away, so one ripening on the
            wrong target cannot turn into a lock; counting restarts from zero on
            the next valid frame. */}
        <button className="mini" disabled={busy || blocked}
          title="Zero the 4 s lock timer; the next valid frame starts a fresh streak"
          onClick={() => run("Reset lock", () => api.lock.reset())}>Reset lock</button>
      </div>

      <div className="ctl-row">
        {/* Latches on: every map click retargets, so rerouting is one click, not
            a re-arm each time. No GUIDED gate — DO_REPOSITION carries the
            "switch to guided" flag, so the click takes the plane out of a chase
            (which the goto cancels) or out of AUTO/RTL by itself. */}
        <button className={flyHere.armed ? "mini toggle on" : "mini"} disabled={blocked}
          title="Latch on, then click the map to fly there. Each click retargets and overrides a running chase. Esc or click again to stop."
          onClick={() => setFlyHere({ armed: !flyHere.armed })}>
          {flyHere.armed ? "Fly here ON" : "Fly here"}
        </button>
        <input className="alt-in" type="number" title="GUIDED target altitude (m)"
          value={flyHere.alt} onChange={(e) => setFlyHere({ alt: Number(e.target.value) })} />
        <span className="unit">m</span>
        <input className="alt-in" type="number" min={0} max={100} step={5}
          title="Cruise throttle % (0 = keep current speed)"
          value={flyHere.throttle}
          onChange={(e) => setFlyHere({ throttle: Math.max(0, Math.min(100, Number(e.target.value))) })} />
        <span className="unit">% thr</span>
        {flyHere.armed && <span className="hint">click the map to (re)target · Esc to stop</span>}
      </div>
      {flyHereStatus && (
        <div className={flyHereStatus.ok ? "note note-ok" : "note note-bad"}>{flyHereStatus.text}</div>
      )}
      {kamikazeAim.armed && (
        <div className="note note-run">
          Kamikaze: click the side the dive should approach the QR from (Esc cancels)
        </div>
      )}
      {kamikazeAim.status && (
        <div className={kamikazeAim.status.ok ? "note note-ok" : "note note-bad"}>
          {kamikazeAim.status.text}
        </div>
      )}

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
