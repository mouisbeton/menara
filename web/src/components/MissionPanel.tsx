import { useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import type { MissionMeta, Waypoint } from "../api/types";
import { useStore } from "../state/store";
import { downloadWPL, fromWPL } from "../mission/wpl";
import { REQUIRED_FRAME, specFor } from "../mission/commandSpec";

export default function MissionPanel() {
  const draft = useStore((s) => s.missionDraft);
  const edit = useStore((s) => s.missionEdit);
  const setMissionDraft = useStore((s) => s.setMissionDraft);
  const updateWaypoint = useStore((s) => s.updateWaypoint);
  const removeWaypoint = useStore((s) => s.removeWaypoint);
  const setMissionEdit = useStore((s) => s.setMissionEdit);

  const [meta, setMeta] = useState<MissionMeta | null>(null);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    api.mission.meta().then(setMeta).catch(() => undefined);
  }, []);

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

  const onRead = () =>
    run("Read", async () => {
      const m = await api.mission.get(true);
      setMissionDraft(m.waypoints);
      return { waypoints: m.waypoints.length };
    });

  const onWrite = () => run("Write", () => api.mission.push(draft));
  const onClear = () => run("Clear", () => api.mission.clear());
  const onSetCurrent = (seq: number) => run(`Set current #${seq + 1}`, () => api.mission.setCurrent(seq));

  const onLoadFile = async (file: File) => {
    try {
      const wps = fromWPL(await file.text());
      setMissionDraft(wps);
      setMsg({ text: `Loaded ${wps.length} waypoints from ${file.name}`, ok: true });
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : String(e), ok: false });
    }
  };

  return (
    <div className="mission">
      <div className="toolbar">
        <button disabled={busy} onClick={onRead}>Read</button>
        <button disabled={busy || draft.length === 0} onClick={onWrite}>Write</button>
        <button disabled={busy} onClick={onClear}>Clear</button>
        <button className={edit ? "toggle on" : "toggle"} onClick={() => setMissionEdit(!edit)}>
          {edit ? "Editing map" : "Add on map"}
        </button>
      </div>
      <div className="toolbar">
        <button disabled={draft.length === 0} onClick={() => downloadWPL(draft)}>Save .waypoints</button>
        <button onClick={() => fileRef.current?.click()}>Load .waypoints</button>
        <button disabled={draft.length === 0} onClick={() => setMissionDraft([])}>Clear draft</button>
        <input
          ref={fileRef}
          type="file"
          accept=".waypoints,.txt"
          style={{ display: "none" }}
          onChange={(e) => {
            const f = e.target.files?.[0];
            if (f) onLoadFile(f);
            e.target.value = "";
          }}
        />
      </div>

      {msg && <div className={msg.ok ? "note note-ok" : "note note-bad"}>{msg.text}</div>}

      <table className="wp-table">
        <thead>
          <tr>
            <th>#</th>
            <th>Command</th>
            <th>Lat</th>
            <th>Lon</th>
            <th>Alt</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {draft.map((w, i) => {
            const spec = specFor(w.command);
            return (
              <tr key={i} className={w.is_current ? "wp-current" : ""}>
                <td>{i + 1}</td>
                <td>
                  <select
                    value={w.command}
                    onChange={(e) => {
                      // Some commands only encode correctly under a specific
                      // frame (NAV_SCRIPT_TIME needs MAV_FRAME_MISSION), so the
                      // frame follows the command instead of being left stale.
                      const command = Number(e.target.value);
                      const frame = REQUIRED_FRAME[command];
                      updateWaypoint(i, frame != null ? { command, frame } : { command });
                    }}
                  >
                    {meta
                      ? Object.entries(meta.commands).map(([id, name]) => (
                          <option key={id} value={id}>{name}</option>
                        ))
                      : <option value={w.command}>{w.command}</option>}
                  </select>
                </td>
                {spec.hasCoord ? (
                  <>
                    <td>
                      <input type="number" step="0.0000001" value={w.lat}
                        onChange={(e) => updateWaypoint(i, { lat: Number(e.target.value) })} />
                    </td>
                    <td>
                      <input type="number" step="0.0000001" value={w.lon}
                        onChange={(e) => updateWaypoint(i, { lon: Number(e.target.value) })} />
                    </td>
                    <td>
                      <input type="number" step="1" value={w.alt}
                        onChange={(e) => updateWaypoint(i, { alt: Number(e.target.value) })} />
                    </td>
                  </>
                ) : (
                  <td colSpan={3} className="param-cell">
                    {spec.params.length === 0 ? (
                      <span className="muted">no coordinate / params</span>
                    ) : (
                      spec.params.map((p) => (
                        <label key={p.key} className="param-field">
                          <span>{p.label}</span>
                          <input
                            type="number"
                            value={w[p.key]}
                            onChange={(e) =>
                              updateWaypoint(i, { [p.key]: Number(e.target.value) } as Partial<Waypoint>)
                            }
                          />
                        </label>
                      ))
                    )}
                  </td>
                )}
                <td className="row-actions">
                  <button className="icon-btn" title="Fly to this waypoint (set current)"
                    onClick={() => onSetCurrent(i)}>◎</button>
                  <button className="icon-btn del" title="Delete" onClick={() => removeWaypoint(i)}>✕</button>
                </td>
              </tr>
            );
          })}
          {draft.length === 0 && (
            <tr><td colSpan={6} className="muted">No waypoints. Enable "Add on map" and click the map, or Load a file.</td></tr>
          )}
        </tbody>
      </table>
    </div>
  );
}
