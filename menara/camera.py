"""Live camera integration via go2rtc.

Browsers can't play RTSP, so go2rtc (a single static binary, run on the plane's
mini PC by tools/plane_link.sh, or locally in bench mode) ingests the feed and
serves WebRTC/MSE to the browser. This module does NOT spawn go2rtc; it talks to
go2rtc's REST API to report health, and — depending on the selected source —
either registers an RTSP URL as a named stream or runs the ROS→RTSP bridge.

Two input sources, switchable from the dashboard:
  * "rtsp"  — real plane: go2rtc pulls the configured rtsp_url (PUT /api/streams).
  * "topic" — simulation: menara runs menara.ros_cam_to_rtsp, which subscribes to
              a ROS sensor_msgs/Image topic and pushes it into go2rtc's RTSP
              server (rtsp://<host>:8554/<stream>); go2rtc then serves it just
              like a real camera. The browser plays the same /stream.html?src=.
"""
from __future__ import annotations

import asyncio
import subprocess
import sys
from urllib.parse import urlparse

import httpx


class CameraManager:
    def __init__(self, cfg, hub):
        self.cfg = cfg
        self.hub = hub
        self._client = httpx.AsyncClient(timeout=4.0)
        self._task: asyncio.Task | None = None
        self._running = False
        # ROS→RTSP bridge subprocess (topic mode only).
        self._bridge: subprocess.Popen | None = None
        self._bridge_key: tuple | None = None
        self._bridge_error: str | None = None
        self._health = self._blank_health()

    def _cam(self) -> dict:
        return self.cfg.get("camera", default={}) or {}

    def _go2rtc(self) -> str:
        return (self._cam().get("go2rtc_url") or "").rstrip("/")

    def _stream(self) -> str:
        return self._cam().get("stream_name") or "cam"

    def _rtsp(self) -> str:
        return self._cam().get("rtsp_url") or ""

    def _source(self) -> str:
        return (self._cam().get("source") or "rtsp").lower()

    def _topic(self) -> str:
        return self._cam().get("topic") or "/plane1/camera"

    def _fps(self) -> int:
        try:
            return int(self._cam().get("fps") or 15)
        except (TypeError, ValueError):
            return 15

    def _go2rtc_host(self) -> str:
        return urlparse(self._go2rtc()).hostname or "127.0.0.1"

    def _blank_health(self) -> dict:
        return {"ok": False, "configured": False, "online": False,
                "go2rtc_url": self._go2rtc(), "stream": self._stream(),
                "source": self._source(), "rtsp_set": bool(self._rtsp()),
                "topic": self._topic(), "bridge": self._bridge_running(),
                "error": None}

    # --- lifecycle ---
    async def start(self) -> None:
        self._running = True
        self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        self._running = False
        if self._task:
            self._task.cancel()
        self._stop_bridge()
        await self._client.aclose()

    async def _loop(self) -> None:
        while self._running:
            await self._tick()
            await asyncio.sleep(5.0)

    # --- ROS→RTSP bridge (topic mode) ---
    def _bridge_running(self) -> bool:
        return self._bridge is not None and self._bridge.poll() is None

    def _start_bridge(self, topic: str, stream: str, host: str, fps: int) -> None:
        # Run the bridge as its own process (own rclpy context) so a busy image
        # topic never stalls the backend. It inherits menara's sourced ROS env.
        cmd = [sys.executable, "-m", "menara.ros_cam_to_rtsp",
               "--topic", topic, "--name", stream, "--host", host, "--fps", str(fps)]
        self._bridge = subprocess.Popen(cmd)
        self._bridge_key = (topic, stream, host, fps)

    def _stop_bridge(self) -> None:
        if self._bridge is not None:
            if self._bridge.poll() is None:
                self._bridge.terminate()
                try:
                    self._bridge.wait(timeout=3)
                except Exception:
                    self._bridge.kill()
            self._bridge = None
            self._bridge_key = None

    def _reconcile_bridge(self) -> None:
        """Start/stop/restart the bridge so it matches the current config."""
        self._bridge_error = None
        if self._source() == "topic" and self._go2rtc():
            key = (self._topic(), self._stream(), self._go2rtc_host(), self._fps())
            if self._bridge_running() and self._bridge_key == key:
                return
            self._stop_bridge()
            try:
                self._start_bridge(*key)
            except Exception as exc:
                self._bridge_error = f"bridge failed to start: {exc}"
        else:
            self._stop_bridge()

    # --- health tick ---
    async def _tick(self) -> None:
        base, stream, source = self._go2rtc(), self._stream(), self._source()
        self._reconcile_bridge()
        health = self._blank_health()
        if self._bridge_error:
            health["error"] = self._bridge_error
        if base:
            try:
                # rtsp mode: make sure go2rtc is pulling the configured URL.
                if source == "rtsp" and self._rtsp():
                    await self._ensure_stream(base, stream, self._rtsp(), overwrite=False)
                resp = await self._client.get(base + "/api/streams")
                resp.raise_for_status()
                streams = resp.json() or {}
                info = streams.get(stream)
                health["ok"] = True
                health["configured"] = info is not None
                health["online"] = bool(info and info.get("producers"))
                # topic mode needs the stream declared (empty) in go2rtc's config
                # so it accepts the bridge's push — the API can't create an empty
                # stream, and a self-referencing source crashes go2rtc.
                if source == "topic" and info is None and not health["error"]:
                    health["error"] = (
                        f"go2rtc has no '{stream}' stream — add it (empty) to your "
                        f"go2rtc config (see config/go2rtc.sim.yaml) so it accepts the push")
            except Exception as exc:
                health["error"] = str(exc)
        self._health = health
        self.hub.publish({"type": "camera", "data": health})

    async def _ensure_stream(self, base: str, stream: str, src: str, overwrite: bool) -> None:
        try:
            if not overwrite:
                resp = await self._client.get(base + "/api/streams")
                streams = resp.json() if resp.status_code == 200 else {}
                if stream in (streams or {}):
                    return
            # go2rtc: PUT /api/streams?name=<stream>&src=<rtsp> registers a source.
            await self._client.put(base + "/api/streams", params={"name": stream, "src": src})
        except Exception:
            pass

    # --- config update from the dashboard ---
    async def update_config(self, patch: dict) -> dict:
        self.cfg.update({"camera": patch})
        base, stream = self._go2rtc(), self._stream()
        # rtsp mode: point go2rtc at the URL. topic mode: nothing to declare here
        # — the `cam` stream is defined (empty) in go2rtc's config and the bridge
        # pushes into it; declaring a source via the API would break that.
        if base and self._source() == "rtsp" and self._rtsp():
            await self._ensure_stream(base, stream, self._rtsp(), overwrite=True)
        await self._tick()
        return self._cam()

    def health(self) -> dict:
        return dict(self._health)
