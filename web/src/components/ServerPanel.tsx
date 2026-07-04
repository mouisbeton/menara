import { useEffect, useState } from "react";
import { api } from "../api/client";
import { useStore } from "../state/store";

export default function ServerPanel() {
  const server = useStore((s) => s.server);
  const [url, setUrl] = useState("");
  const [poll, setPoll] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);

  useEffect(() => {
    api.server.getConfig().then((c) => {
      setUrl(c.server_url);
      setPoll(c.poll || {});
    }).catch(() => undefined);
  }, []);

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await api.server.setConfig({ server_url: url.trim(), poll });
      setMsg({ text: "Saved. New URL/intervals take effect on the next poll.", ok: true });
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : String(e), ok: false });
    } finally {
      setBusy(false);
    }
  };

  const h = server.health;
  const healthClass = h?.ok ? "chip chip-ok" : "chip chip-bad";

  return (
    <div className="server-panel">
      <div className="section-label">Referee server</div>
      <div className="toolbar" style={{ alignItems: "center" }}>
        <span className={healthClass}>{h ? (h.ok ? "ONLINE" : "OFFLINE") : "—"}</span>
        {h?.ok && h.latency_ms != null && <span className="muted">{h.latency_ms} ms</span>}
      </div>
      {h && !h.ok && h.error && <div className="note note-bad">{h.error}</div>}

      <label className="field-row">
        <span>Server URL</span>
        <input value={url} onChange={(e) => setUrl(e.target.value)} placeholder="http://host:3000" />
      </label>

      <div className="section-label">Poll intervals (s)</div>
      <div className="toolbar">
        {["jamming", "qr", "telemetry"].map((k) => (
          <label key={k} className="param-field">
            <span>{k}</span>
            <input
              type="number"
              step="0.5"
              value={poll[k] ?? 3}
              onChange={(e) => setPoll({ ...poll, [k]: Number(e.target.value) })}
            />
          </label>
        ))}
      </div>

      <div className="toolbar">
        <button disabled={busy} className="primary" onClick={save}>Save</button>
      </div>
      {msg && <div className={msg.ok ? "note note-ok" : "note note-bad"}>{msg.text}</div>}

      <div className="section-label">Live feeds</div>
      <div className="feed-stats">
        <span>Jamming areas: <b>{server.jamming.length}</b></span>
        <span>Adversaries: <b>{server.adversaries.length}</b></span>
        <span>QR: <b>{server.qr ? `${server.qr.lat.toFixed(5)}, ${server.qr.lon.toFixed(5)}` : "none"}</b></span>
      </div>
    </div>
  );
}
