import { useCallback, useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import type { RecordingFile, RecordingStatus } from "../api/types";
import { usePlayback } from "../state/playback";

function mb(bytes: number | null): string {
  if (bytes == null) return "—";
  return bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(0)} kB`
    : `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

// Recording control and the session list. Playback itself is driven from the
// bar at the top of the window once a recording is open.
export default function ReplayPanel() {
  const [status, setStatus] = useState<RecordingStatus | null>(null);
  const [files, setFiles] = useState<RecordingFile[]>([]);
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);
  const filePicker = useRef<HTMLInputElement>(null);

  const openRemote = usePlayback((s) => s.openRemote);
  const openFile = usePlayback((s) => s.openFile);
  const loading = usePlayback((s) => s.loading);
  const error = usePlayback((s) => s.error);
  const current = usePlayback((s) => s.recording);

  const refresh = useCallback(async () => {
    try {
      const list = await api.recording.list();
      setFiles(list.recordings);
      setStatus(list.current);
      setMsg(null);
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    }
  }, []);

  // The live session's size and event count move while the panel is open.
  useEffect(() => {
    refresh();
    const id = window.setInterval(refresh, 3000);
    return () => window.clearInterval(id);
  }, [refresh]);

  const toggle = async () => {
    setBusy(true);
    try {
      setStatus(status?.recording ? await api.recording.stop() : await api.recording.start());
      await refresh();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="replay-panel">
      <div className="section-label">Recording</div>
      <div className="toolbar" style={{ alignItems: "center" }}>
        <span className={status?.recording ? "chip chip-bad" : "chip"}>
          {status?.recording ? "● REC" : "STOPPED"}
        </span>
        {status?.file && <span className="muted">{status.file}</span>}
      </div>
      {status && (
        <div className="feed-stats">
          <span>Events: <b>{status.events}</b></span>
          <span>Size: <b>{mb(status.bytes)}</b></span>
          {status.dropped > 0 && <span className="note-bad">Dropped: <b>{status.dropped}</b></span>}
        </div>
      )}
      {status?.error && <div className="note note-bad">{status.error}</div>}
      <div className="toolbar">
        <button disabled={busy} onClick={toggle}>
          {status?.recording ? "Stop recording" : "Start recording"}
        </button>
      </div>

      <div className="section-label">
        Sessions <span className="muted">{files.length}</span>
      </div>
      {msg && <div className="note note-bad">{msg}</div>}
      {error && <div className="note note-bad">{error}</div>}
      {files.length === 0 && <div className="muted">No recordings yet.</div>}
      <div className="replay-list">
        {files.map((f) => (
          <div key={f.name} className={f.name === current?.name ? "replay-row open" : "replay-row"}>
            <span className="replay-row-name">{f.name.replace(/\.jsonl$/, "")}</span>
            <span className="muted">{mb(f.bytes)}</span>
            {f.name === status?.file && status.recording && <span className="chip chip-bad">● REC</span>}
            <button className="txt-btn" disabled={loading} onClick={() => openRemote(f.name)}>
              replay
            </button>
            <a className="txt-btn" href={`/api/recordings/${encodeURIComponent(f.name)}`} download>
              save
            </a>
          </div>
        ))}
      </div>

      {/* A recording copied off the GCS opens the same way, so a flight can be
          reviewed on a laptop that was never connected to the aircraft. */}
      <div className="toolbar">
        <button onClick={() => filePicker.current?.click()} disabled={loading}>
          Open a .jsonl file…
        </button>
        <input
          ref={filePicker}
          type="file"
          accept=".jsonl,application/x-ndjson"
          style={{ display: "none" }}
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) openFile(file);
            e.target.value = "";
          }}
        />
      </div>
    </div>
  );
}
