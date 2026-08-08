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
        # Only the health ping remains. The three data polls are gone:
        #
        #   /api/combined_telemetry  never existed on the real server (404). It
        #       was a dummy-server convenience. Adversary positions come back
        #       ONLY in the telemetry POST response, and only server_comm may
        #       send that -- section 2 gives each team a single IP and section 7
        #       caps telemetry at 2 Hz, so a second HTTP client here would mean
        #       two sessions and a doubled rate.
        #   /api/jamming_area        -> /api/hss_koordinatlari, already fetched
        #   /api/qr_coordinate       -> /api/qr_koordinati,     by server_comm
        #
        # MenaraNode now subscribes to the ROS topics server_comm publishes and
        # emits the same websocket events, so the frontend is unchanged.
        self._tasks = [
            asyncio.create_task(self._poll_health()),
        ]

    async def stop(self) -> None:
        self._running = False
        for t in self._tasks:
            t.cancel()
        await self._client.aclose()

    # --- health ping ---
    async def _poll_health(self) -> None:
        while self._running:
            url = self.base_url()
            t0 = time.perf_counter()
            try:
                resp = await self._client.get(url + "/api/sunucusaati")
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
    # --- on-demand proxy fetches (for REST endpoints) ---
    async def fetch(self, path: str):
        resp = await self._client.get(self.base_url() + path)
        resp.raise_for_status()
        return resp.json()

    def health(self) -> dict:
        return dict(self._health)
