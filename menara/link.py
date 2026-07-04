"""Plane-link health monitor.

Tracks three hops so the operator knows *where* a problem is:
  - FCU ↔ miniPC : mavros `state.connected`
  - miniPC ↔ ground : telemetry freshness + ICMP RTT to the plane's ZeroTier IP
  - (server health is tracked separately by ServerClient)

Runs on the FastAPI loop. In bench mode (no plane_host configured) it reports
mode "local" and never raises a link-lost alarm.
"""
from __future__ import annotations

import asyncio
import re

_PING_RE = re.compile(r"time[=<]([\d.]+)\s*ms")
STALE_SEC = 3.0


class LinkMonitor:
    def __init__(self, cfg, hub, node):
        self.cfg = cfg
        self.hub = hub
        self.node = node
        self._task: asyncio.Task | None = None
        self._running = False

    async def start(self) -> None:
        self._running = True
        self._task = asyncio.create_task(self._loop())

    async def stop(self) -> None:
        self._running = False
        if self._task:
            self._task.cancel()

    async def _loop(self) -> None:
        while self._running:
            await self._tick()
            await asyncio.sleep(2.0)

    async def _ping(self, host: str) -> float | None:
        try:
            proc = await asyncio.create_subprocess_exec(
                "ping", "-c", "1", "-W", "1", host,
                stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL)
            out, _ = await proc.communicate()
            m = _PING_RE.search(out.decode(errors="replace"))
            return float(m.group(1)) if m else None
        except Exception:
            return None

    async def _tick(self) -> None:
        plane_host = (self.cfg.get("plane_host", default="") or "").strip()
        status = self.node.status()
        tel_age = status.get("telemetry_age")
        fcu = bool(status.get("connected"))
        telemetry_fresh = tel_age is not None and tel_age < STALE_SEC

        rtt = await self._ping(plane_host) if plane_host else None

        data = {
            "mode": "remote" if plane_host else "local",
            "plane_host": plane_host or None,
            "rtt_ms": rtt,
            # ground link is "up" if telemetry is flowing; in remote mode we also
            # want the host reachable.
            "ground_link": {
                "ok": telemetry_fresh and (rtt is not None if plane_host else True),
                "telemetry_age": tel_age,
            },
            "fcu_link": {"ok": fcu},
            "lost": bool(plane_host) and not telemetry_fresh,
        }
        self.hub.publish({"type": "link", "data": data})
