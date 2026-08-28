import { useEffect, useState } from "react";
import { api } from "../api/client";
import { useStore } from "../state/store";

export default function ServerPanel() {
  const server = useStore((s) => s.server);
  const link = useStore((s) => s.link);
  const [url, setUrl] = useState("");
  // What the backend actually has, as opposed to what is being typed into the
  // field — the plane/GCS URL comparison below must not fire mid-edit.
  const [savedUrl, setSavedUrl] = useState("");
  const [poll, setPoll] = useState<Record<string, number>>({});
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);

  useEffect(() => {
    api.server.getConfig().then((c) => {
      setUrl(c.server_url);
      setSavedUrl(c.server_url);
      setPoll(c.poll || {});
    }).catch(() => undefined);
  }, []);

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await api.server.setConfig({ server_url: url.trim(), poll });
      setSavedUrl(url.trim());
      setMsg({ text: "Saved. New URL/intervals take effect on the next poll.", ok: true });
    } catch (e) {
      setMsg({ text: e instanceof Error ? e.message : String(e), ok: false });
    } finally {
      setBusy(false);
    }
  };

  const h = server.health;

  // What matters in flight is the plane's round trip to the referee server, not
  // this laptop's: the judged packets leave from the pi. server_comm times its
  // own GET and publishes it, so prefer that and fall back to the GCS's own
  // measurement (labelled) when the plane is not reporting.
  const plane = server.planeLink;
  // server_comm probes every poll_interval_s (5 s by default); three missed
  // reports means it is gone, not slow. The panel re-renders on the GCS health
  // event, which keeps arriving, so this goes stale on its own.
  const planeFresh = plane != null && Date.now() - plane.at < 15_000;
  const planeMs = planeFresh && plane?.ok ? plane.latency_ms : null;
  // ONLINE/OFFLINE follows whoever is closest to the question the operator is
  // asking — can the *plane* reach the referee server. The GCS's own view is
  // the fallback, and stays visible as a note when the two disagree.
  const online = planeFresh ? plane!.ok : h?.ok ?? null;
  const healthClass = online ? "chip chip-ok" : "chip chip-bad";
  const urlMismatch =
    planeFresh && plane?.url != null && savedUrl !== "" &&
    plane.url.replace(/\/$/, "") !== savedUrl.replace(/\/$/, "");

  return (
    <div className="server-panel">
      <div className="section-label">Referee server</div>
      <div className="toolbar" style={{ alignItems: "center" }}>
        <span
          className={healthClass}
          title={planeFresh ? "as the plane sees it" : "as this GCS sees it"}
        >
          {online == null ? "—" : online ? "ONLINE" : "OFFLINE"}
        </span>
        {planeMs != null ? (
          <span className="muted" title="plane → referee server, timed by server_comm on the pi">
            {planeMs} ms
          </span>
        ) : (
          h?.ok && h.latency_ms != null && (
            <span className="muted" title="this GCS → referee server; the plane is not reporting its own">
              {h.latency_ms} ms (ground)
            </span>
          )
        )}
      </div>
      {h && !h.ok && h.error && <div className="note note-bad">GCS: {h.error}</div>}
      {planeFresh && plane && !plane.ok && (
        <div className="note note-bad">plane cannot reach the server{plane.error ? `: ${plane.error}` : ""}</div>
      )}
      {planeFresh && plane?.ok && h && !h.ok && (
        <div className="note">
          the plane is through, but this GCS is not — the panel's own fetches will fail
        </div>
      )}
      {urlMismatch && (
        <div className="note note-bad">plane is talking to {plane?.url} — change it with server_comm's server_url parameter, not here</div>
      )}

      <div className="section-label">Plane link</div>
      <div className="toolbar" style={{ alignItems: "center" }}>
        <span className="muted" title="ICMP round trip, GCS → plane → GCS">
          {link?.rtt_ms != null ? `${link.rtt_ms} ms` : "—"}
        </span>
      </div>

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
