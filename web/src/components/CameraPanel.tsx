import { useState } from "react";
import { useStore } from "../state/store";
import CameraSettings from "./CameraSettings";

// go2rtc serves a player page at /stream.html?src=<name>. We embed it in an
// iframe so the browser plays the feed directly from go2rtc (on the plane host
// over the WireGuard link). The `player` setting picks the transport:
//   * "webrtc" — prefer WebRTC (SRTP over UDP, port :8555) for a real low-latency
//     live feed, but list MSE after it as a fallback. Do NOT pin bare
//     "mode=webrtc": go2rtc's player then has no fallback, and if WebRTC media
//     never arrives the iframe sits on "loading" forever with no error shown
//     (divMode only flips to "RTC" once a video track actually decodes).
//     That is exactly what a low path-MTU link does — ICE/DTLS are small enough
//     to pass, so the connection *establishes*, but the ~1400 B SRTP packets
//     carrying H.264 keyframe fragments get silently dropped, so no frame ever
//     decodes. MSE runs over the same TCP WebSocket as the API, which segments
//     to the path MTU, so it always gets through (at the cost of ~1-2 s of lag).
//     Once the tunnel MTU is sane, WebRTC wins the race and we get low latency
//     back automatically — no config change needed.
//   * "mjpeg"  — go2rtc's MJPEG player, for MJPEG-only sources (e.g. rpicam-vid
//     on a Pi 5 with no H.264 encoder) that WebRTC/MSE can't play at all.
// RTSP is only the internal loopback hop into go2rtc; the browser never touches it.
function streamUrl(
  go2rtc: string | undefined,
  stream: string | undefined,
  player: "webrtc" | "mjpeg" = "webrtc",
): string | null {
  if (!go2rtc || !stream) return null;
  const mode = player === "webrtc" ? "webrtc,mse" : player;
  return `${go2rtc.replace(/\/$/, "")}/stream.html?src=${encodeURIComponent(stream)}&mode=${mode}`;
}

export default function CameraPanel({ compact = false }: { compact?: boolean }) {
  const cam = useStore((s) => s.config?.camera);
  const health = useStore((s) => s.camera);
  const v = useStore((s) => s.vehicle);

  const [editing, setEditing] = useState(false);

  const url = streamUrl(cam?.go2rtc_url, cam?.stream_name, cam?.player);
  const source = cam?.source ?? "rtsp";
  // Enough is configured to expect a feed: RTSP needs a URL; topic needs a topic.
  // But if go2rtc already reports the stream (e.g. a pre-declared exec: source with
  // no rtsp_url, like rpicam-vid on the Pi), that's a valid feed too — show it.
  const configured =
    !!health?.configured ||
    (source === "topic" ? !!cam?.topic : !!cam?.rtsp_url);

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
