import { useState } from "react";
import { useStore } from "../state/store";
import CameraSettings from "./CameraSettings";

// go2rtc serves a player page at /stream.html?src=<name>. We embed it in an
// iframe so the browser plays the feed directly from go2rtc (on the plane host
// over ZeroTier). We pin mode=webrtc so it uses the WebRTC (UDP/SRTP, port
// :8555) transport for a real low-latency live feed, instead of auto-negotiating
// and silently falling back to MSE — which is HLS-like buffering over a TCP
// WebSocket and adds seconds of lag. RTSP is only the internal loopback hop from
// the ffmpeg bridge into go2rtc; the browser never touches it.
function streamUrl(go2rtc: string | undefined, stream: string | undefined): string | null {
  if (!go2rtc || !stream) return null;
  return `${go2rtc.replace(/\/$/, "")}/stream.html?src=${encodeURIComponent(stream)}&mode=webrtc`;
}

export default function CameraPanel({ compact = false }: { compact?: boolean }) {
  const cam = useStore((s) => s.config?.camera);
  const health = useStore((s) => s.camera);
  const v = useStore((s) => s.vehicle);

  const [editing, setEditing] = useState(false);

  const url = streamUrl(cam?.go2rtc_url, cam?.stream_name);
  const source = cam?.source ?? "rtsp";
  // Enough is configured to expect a feed: RTSP needs a URL; topic needs a topic.
  const configured = source === "topic" ? !!cam?.topic : !!cam?.rtsp_url;

  const state = health?.online ? "LIVE" : health?.configured ? "READY" : health?.ok ? "NO STREAM" : "OFFLINE";
  const stateClass = health?.online ? "chip-ok" : health?.ok ? "chip-warn" : "chip-bad";

  return (
    <div className={compact ? "camera camera-compact" : "camera"}>
      <div className="camera-head">
        <span className={`chip ${stateClass}`}>{state}</span>
        <span className="chip chip-mode">{source === "topic" ? "TOPIC" : "RTSP"}</span>
        {v?.mode && <span className="chip chip-mode">{v.mode}</span>}
        <div className="spacer" />
        {url && <button className="icon-btn" title="Pop out" onClick={() => window.open(url, "_blank", "width=960,height=540")}>⧉</button>}
        <button className="icon-btn" title="Camera settings" onClick={() => setEditing((e) => !e)}>⚙</button>
      </div>

      <div className="camera-frame">
        {url && configured ? (
          <iframe title="camera" src={url} allow="autoplay" className="camera-iframe" />
        ) : (
          <div className="camera-placeholder">
            <div className="cam-dot" />
            {!configured
              ? "No camera source configured — click ⚙"
              : "go2rtc URL not set"}
          </div>
        )}
      </div>

      {editing && <CameraSettings onDone={() => setEditing(false)} />}
    </div>
  );
}
