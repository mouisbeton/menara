import { useState } from "react";
import { api } from "../api/client";
import { useStore } from "../state/store";

// Shared camera source form: pick RTSP (real plane) or ROS topic (simulation),
// then the fields that source needs. Used in the camera panel's ⚙ popover and
// in the Setup tab.
export default function CameraSettings({ onDone }: { onDone?: () => void }) {
  const cam = useStore((s) => s.config?.camera);
  const health = useStore((s) => s.camera);
  const setConfig = useStore((s) => s.setConfig);

  const [source, setSource] = useState<"rtsp" | "topic">(cam?.source ?? "rtsp");
  const [rtsp, setRtsp] = useState(cam?.rtsp_url ?? "");
  const [topic, setTopic] = useState(cam?.topic ?? "/plane1/camera");
  const [fps, setFps] = useState(cam?.fps ?? 15);
  const [go2rtc, setGo2rtc] = useState(cam?.go2rtc_url ?? "");
  const [stream, setStream] = useState(cam?.stream_name ?? "cam");
  const [player, setPlayer] = useState<"webrtc" | "mjpeg">(cam?.player ?? "webrtc");
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const save = async () => {
    setBusy(true);
    setMsg(null);
    try {
      await api.camera.setConfig({
        source,
        rtsp_url: rtsp.trim(),
        topic: topic.trim(),
        fps: Number(fps),
        go2rtc_url: go2rtc.trim(),
        stream_name: stream.trim(),
        player,
      });
      const cfg = await api.config();
      setConfig(cfg);
      setMsg("Saved.");
      onDone?.();
    } catch (e) {
      setMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="camera-editor">
      <div className="seg">
        <button className={source === "rtsp" ? "seg-btn active" : "seg-btn"} onClick={() => setSource("rtsp")}>
          RTSP (plane)
        </button>
        <button className={source === "topic" ? "seg-btn active" : "seg-btn"} onClick={() => setSource("topic")}>
          ROS topic (sim)
        </button>
      </div>

      {source === "rtsp" ? (
        <label className="field-row"><span>RTSP URL</span>
          <input value={rtsp} onChange={(e) => setRtsp(e.target.value)} placeholder="rtsp://host:8554/cam" />
        </label>
      ) : (
        <>
          <label className="field-row"><span>Image topic</span>
            <input value={topic} onChange={(e) => setTopic(e.target.value)} placeholder="/plane1/camera" />
          </label>
          <label className="field-row"><span>FPS</span>
            <input type="number" value={fps} onChange={(e) => setFps(Number(e.target.value))} />
          </label>
          <div className="note">menara bridges this ROS image topic into go2rtc via ffmpeg.</div>
        </>
      )}

      <label className="field-row"><span>go2rtc URL</span>
        <input value={go2rtc} onChange={(e) => setGo2rtc(e.target.value)} placeholder="http://localhost:1984" />
      </label>
      <label className="field-row"><span>Stream name</span>
        <input value={stream} onChange={(e) => setStream(e.target.value)} placeholder="cam" />
      </label>

      <label className="field-row"><span>Player</span>
        <div className="seg">
          <button className={player === "webrtc" ? "seg-btn active" : "seg-btn"} onClick={() => setPlayer("webrtc")}>
            WebRTC
          </button>
          <button className={player === "mjpeg" ? "seg-btn active" : "seg-btn"} onClick={() => setPlayer("mjpeg")}>
            MJPEG
          </button>
        </div>
      </label>
      <div className="note">
        {player === "webrtc"
          ? "Low-latency WebRTC/UDP. Needs an H.264 (WebRTC-capable) stream."
          : "For MJPEG-only sources (e.g. rpicam-vid on a Pi 5, no H.264 encoder). Higher latency/bandwidth — best on LAN."}
      </div>

      <div className="toolbar">
        <button className="primary" disabled={busy} onClick={save}>Save</button>
        {onDone && <button disabled={busy} onClick={onDone}>Close</button>}
      </div>
      {source === "topic" && (
        <div className="note">bridge: {health?.bridge ? "running" : "stopped"}</div>
      )}
      {msg && <div className={msg === "Saved." ? "note note-ok" : "note note-bad"}>{msg}</div>}
      {health?.error && <div className="note note-bad">go2rtc: {health.error}</div>}
    </div>
  );
}
