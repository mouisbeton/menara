"""Competition (referee) server integration.

Runs on the FastAPI asyncio loop (not the ROS thread). Polls the referee server
for jamming areas, the QR coordinate, and combined telemetry, pushing each over
the WebSocket as it arrives. The base URL is read from config on every request,
so changing it from the dashboard takes effect on the next poll — no restart.

All browser traffic goes through here (the referee server's CORS only allows
its own origin), so the dashboard never talks to it directly.
"""
from __future__ import annotations

import asyncio
import time

import httpx


class ServerClient:
    def __init__(self, cfg, hub):
        self.cfg = cfg
        self.hub = hub
        self._client = httpx.AsyncClient(timeout=4.0)
        self._tasks: list[asyncio.Task] = []
        self._running = False
        self._health = {"ok": False, "url": self.base_url(), "latency_ms": None,
                        "servertime": None, "error": None}

    def base_url(self) -> str:
        return (self.cfg.get("server_url", default="") or "").rstrip("/")

    def _interval(self, key: str, default: float) -> float:
        try:
            return float(self.cfg.get("poll", key, default=default))
        except (TypeError, ValueError):
            return default

    # --- lifecycle ---
    async def start(self) -> None:
        self._running = True
        self._tasks = [
            asyncio.create_task(self._poll("/api/jamming_area", self._emit_jamming, "jamming")),
            asyncio.create_task(self._poll("/api/qr_coordinate", self._emit_qr, "qr")),
            asyncio.create_task(self._poll("/api/combined_telemetry", self._emit_adversaries, "telemetry")),
            asyncio.create_task(self._poll_health()),
        ]

    async def stop(self) -> None:
        self._running = False
        for t in self._tasks:
            t.cancel()
        await self._client.aclose()

    # --- polling loops ---
    async def _poll(self, path: str, emit, interval_key: str) -> None:
        while self._running:
            try:
                resp = await self._client.get(self.base_url() + path)
                resp.raise_for_status()
                emit(resp.json())
            except Exception:
                # Connectivity is reported by the health loop; a single feed
                # failure shouldn't spam errors.
                pass
            await asyncio.sleep(self._interval(interval_key, 3.0))

    async def _poll_health(self) -> None:
        while self._running:
            url = self.base_url()
            t0 = time.perf_counter()
            try:
                resp = await self._client.get(url + "/api/servertime")
                resp.raise_for_status()
                self._health = {
                    "ok": True, "url": url,
                    "latency_ms": round((time.perf_counter() - t0) * 1000, 1),
                    "servertime": resp.json(), "error": None,
                }
            except Exception as exc:
                self._health = {"ok": False, "url": url, "latency_ms": None,
                                "servertime": None, "error": str(exc)}
            self.hub.publish({"type": "server", "data": {"kind": "health", **self._health}})
            await asyncio.sleep(self._interval("servertime", 5.0))

    # --- emit helpers (normalize referee shapes → GCS shapes) ---
    def _emit_jamming(self, data) -> None:
        areas = []
        for a in data or []:
            try:
                areas.append({
                    "id": int(a.get("id", 0)),
                    "lat": float(a["latitude"]),
                    "lon": float(a["longitude"]),
                    "radius": float(a.get("radius", 0)),
                })
            except (KeyError, TypeError, ValueError):
                continue
        self.hub.publish({"type": "server", "data": {"kind": "jamming", "areas": areas}})

    def _emit_qr(self, data) -> None:
        qr = None
        if data and data.get("qrLatitude") is not None and data.get("qrLongitude") is not None:
            qr = {"lat": float(data["qrLatitude"]), "lon": float(data["qrLongitude"])}
        self.hub.publish({"type": "server", "data": {"kind": "qr", "qr": qr}})

    def _emit_adversaries(self, data) -> None:
        own = int(self.cfg.get("team_number", default=1))
        adversaries = []
        for t in data or []:
            if not t or t.get("team_number") in (None, own):
                continue
            try:
                adversaries.append({
                    "team": int(t.get("team_number")),
                    "lat": float(t.get("uav_latitude", 0.0)),
                    "lon": float(t.get("uav_longitude", 0.0)),
                    "alt": float(t.get("uav_altitude", 0.0)),
                    "yaw": float(t.get("uav_orientation", 0.0)),
                    "speed": float(t.get("uav_speed", 0.0)),
                    "locking": bool(t.get("uav_locking", False)),
                })
            except (TypeError, ValueError):
                continue
        self.hub.publish({"type": "server", "data": {"kind": "adversaries", "list": adversaries}})

    # --- on-demand proxy fetches (for REST endpoints) ---
    async def fetch(self, path: str):
        resp = await self._client.get(self.base_url() + path)
        resp.raise_for_status()
        return resp.json()

    def health(self) -> dict:
        return dict(self._health)
