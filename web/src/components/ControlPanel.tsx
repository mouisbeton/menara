import { useState } from "react";
import { api } from "../api/client";
import { useStore } from "../state/store";

// ArduPlane flight modes commonly used for this vehicle.
const MODES = ["MANUAL", "FBWA", "FBWB", "CRUISE", "AUTO", "GUIDED", "LOITER", "RTL", "TAKEOFF"];
const QUICK = ["GUIDED", "AUTO", "LOITER", "RTL"];

export default function ControlPanel({ compact = false }: { compact?: boolean }) {
  const v = useStore((s) => s.vehicle);
  const wsConnected = useStore((s) => s.wsConnected);
  const linkLost = useStore((s) => s.link?.lost ?? false);
  const blocked = !wsConnected || linkLost;
  const [mode, setMode] = useState("GUIDED");
  const [alt, setAlt] = useState(50);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const [jumpTo, setJumpTo] = useState("");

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

  const onArm = () => {
    const arm = !(v?.armed ?? false);
    if (!window.confirm(`${arm ? "ARM" : "DISARM"} the vehicle?`)) return;
    run(arm ? "Arm" : "Disarm", () => api.vehicle.arm(arm));
  };

  const missionCount = v?.mission.count ?? 0;
  const jumpSeq = Number(jumpTo);
  const jumpValid = Number.isInteger(jumpSeq) && jumpSeq >= 1 && jumpSeq <= missionCount;
  const onJump = () => {
    if (!jumpValid) return;
    run(`Jump to #${jumpSeq}`, () => api.mission.setCurrent(jumpSeq - 1));
  };

  return (
    <div className={compact ? "control compact" : "control"}>
      <div className="section-label">Control</div>
      <div className="ctl-row">
        <button disabled={busy || blocked} className={v?.armed ? "danger" : "primary"} onClick={onArm}>
          {v?.armed ? "DISARM" : "ARM"}
        </button>
        <span className="ctl-div" />
        {QUICK.map((m) => (
          <button key={m} className="mini" disabled={busy || blocked}
            onClick={() => run(`Mode ${m}`, () => api.vehicle.mode(m))}>{m}</button>
        ))}
      </div>
      <div className="ctl-row">
        <select value={mode} onChange={(e) => setMode(e.target.value)}>
          {MODES.map((m) => <option key={m} value={m}>{m}</option>)}
        </select>
        <button className="mini" disabled={busy || blocked} onClick={() => run(`Mode ${mode}`, () => api.vehicle.mode(mode))}>Set</button>
        <span className="ctl-div" />
        <input className="alt-in" type="number" title="Takeoff altitude (m)"
          value={alt} onChange={(e) => setAlt(Number(e.target.value))} />
        <button className="mini" disabled={busy || blocked} onClick={() => run("Takeoff", () => api.vehicle.takeoff(alt))}>Takeoff</button>
        <button className="mini" disabled={busy || blocked} onClick={() => run("Land", () => api.vehicle.land())}>Land</button>
      </div>
      <div className="ctl-row">
        <input className="alt-in" type="number" title="Mission item # to jump to"
          min={1} max={missionCount || undefined} placeholder="WP #"
          value={jumpTo} onChange={(e) => setJumpTo(e.target.value)}
          onKeyDown={(e) => e.key === "Enter" && onJump()} />
        <button className="mini" disabled={busy || blocked || !jumpValid} onClick={onJump}>Jump to WP</button>
      </div>

      {msg && <div className={msg.ok ? "note note-ok" : "note note-bad"}>{msg.text}</div>}
    </div>
  );
}
