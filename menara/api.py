"""FastAPI application: REST + WebSocket + static frontend.

The Hub is the bridge between the ROS executor thread (which produces events via
MenaraNode's event sink) and the asyncio event loop that owns the WebSocket
connections. `Hub.publish` is safe to call from any thread; it schedules the
broadcast onto the captured loop with run_coroutine_threadsafe.
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
from pathlib import Path
from typing import Optional

from fastapi import Body, FastAPI, Response, WebSocket, WebSocketDisconnect
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from menara import geofence, missions
from menara.params_meta import MetaStore
from menara.recorder import Recorder, list_recordings, resolve
from menara.server_client import ServerClient
from menara.camera import CameraManager
from menara.tiles import TileCache
from menara.link import LinkMonitor


async def _svc(fn, *args, **kwargs):
    """Run a blocking ROS service wrapper off the event loop; map failures to
    a 504 JSON response instead of a 500 stack trace."""
    try:
        return await asyncio.to_thread(lambda: fn(*args, **kwargs))
    except Exception as exc:  # TimeoutError and anything the call raises
        logging.getLogger("menara").warning("service call %s failed: %s", getattr(fn, "__name__", fn), exc)
        return JSONResponse({"error": str(exc)}, status_code=504)


async def _act(fn, *args):
    """Like _svc but with action-specific status codes: 400 bad arg, 409 an
    action is already running, 503 server unavailable."""
    try:
        return await asyncio.to_thread(fn, *args)
    except ValueError as exc:
        return JSONResponse({"error": str(exc)}, status_code=400)
    except RuntimeError as exc:
        return JSONResponse({"error": str(exc)}, status_code=409)
    except TimeoutError as exc:
        return JSONResponse({"error": str(exc)}, status_code=503)
    except Exception as exc:
        return JSONResponse({"error": str(exc)}, status_code=500)


class Hub:
    def __init__(self):
        self.loop: Optional[asyncio.AbstractEventLoop] = None
        self._clients: set[WebSocket] = set()
        # Set by create_app. Every event the dashboard is about to be sent is
        # teed here, so a recording is by construction what the operator saw.
        self.recorder = None
        # Retain the latest of these event types so a fresh client gets state
        # immediately instead of waiting for the next tick.
        self._retained: dict[str, dict] = {}

    def bind_loop(self, loop: asyncio.AbstractEventLoop) -> None:
        self.loop = loop

    def publish(self, event: dict) -> None:
        """Thread-safe. Called from the ROS executor thread and the server poller."""
        # Tee first, before retention or the no-clients early return: what gets
        # recorded must not depend on whether a browser happened to be open.
        rec = self.recorder
        if rec is not None:
            rec.write(event)
        etype = event.get("type")
        if etype == "server":
            # Retain each server sub-feed separately so a fresh client gets
            # jamming + qr + adversaries + health, not just the last one.
            kind = (event.get("data") or {}).get("kind")
            if kind:
                self._retained[f"server:{kind}"] = event
        elif etype in ("telemetry", "mission", "geofence", "camera", "link", "action", "kamikaze"):
            self._retained[etype] = event
        loop = self.loop
        if loop is None:
            return
        asyncio.run_coroutine_threadsafe(self._broadcast(event), loop)

    async def _broadcast(self, event: dict) -> None:
        if not self._clients:
            return
        payload = json.dumps(event)
        dead = []
        for ws in list(self._clients):
            try:
                await ws.send_text(payload)
            except Exception:
                dead.append(ws)
        for ws in dead:
            self._clients.discard(ws)

    async def register(self, ws: WebSocket) -> None:
        await ws.accept()
        self._clients.add(ws)
        # Replay retained state to the newcomer.
        for event in self._retained.values():
            try:
                await ws.send_text(json.dumps(event))
            except Exception:
                self._clients.discard(ws)
                return

    def unregister(self, ws: WebSocket) -> None:
        self._clients.discard(ws)


def create_app(node, cfg, hub: Hub, web_dir: Optional[str] = None) -> FastAPI:
    app = FastAPI(title="menara GCS", version="0.0.0")
    server = ServerClient(cfg, hub)
    camera = CameraManager(cfg, hub)
    tiles = TileCache(cfg.tiles_cache_dir())
    link = LinkMonitor(cfg, hub, node)
    recorder = Recorder(cfg)
    hub.recorder = recorder
    meta_paths = cfg.param_meta_paths()
    param_meta = MetaStore(meta_paths["pdef_path"], meta_paths["defaults_path"],
                           meta_paths["lua_dirs"])

    @app.on_event("startup")
    async def _startup():
        hub.bind_loop(asyncio.get_running_loop())
        # Parse the 2.7 MB metadata XML now, off the loop. Left lazy it would
        # land on whichever request opened the parameter tab and stall the
        # event loop — including the telemetry websocket — for about a second.
        await asyncio.to_thread(param_meta.load)
        await server.start()
        await camera.start()
        await link.start()
        # Recording starts with the backend rather than on a button: a flight
        # where somebody forgot to press Record is a flight nobody can review.
        if recorder.enabled():
            recorder.start()
            _record_state()

    @app.on_event("shutdown")
    async def _shutdown():
        await server.stop()
        await camera.stop()
        await link.stop()
        await tiles.close()
        await asyncio.to_thread(recorder.stop)

    def _record_state() -> None:
        """Seed a fresh recording with the state the event stream never
        carries, so a replay stands on its own instead of needing a live
        backend. All cheap in-process reads -- no service calls, which at
        startup would block on an FCU that is not connected yet."""
        recorder.snapshot("config", _public_config(cfg), seed=True)
        recorder.snapshot("vehicle", node.status(), seed=True)
        recorder.snapshot("mission", node.mission_json(), seed=True)
        recorder.snapshot("geofence", node.geofence_json(), seed=True)

    # Operator commands never reach the Hub -- arm, mode, mission push, fly-here
    # and param writes are REST POSTs. Post-flight "who commanded that, when" is
    # half of what a recording is for, so they go into the same file.
    @app.middleware("http")
    async def _record_commands(request, call_next):
        # Reads are skipped: dashboard polling would bury the commands.
        if request.method == "GET" or not request.url.path.startswith("/api/"):
            return await call_next(request)
        raw = await request.body()
        started = time.perf_counter()
        response = await call_next(request)
        try:
            body = json.loads(raw) if raw else None
        except ValueError:
            body = raw[:512].decode("utf-8", "replace")
        recorder.command(request.method, request.url.path, body,
                         response.status_code, (time.perf_counter() - started) * 1000)
        return response

    @app.get("/api/status")
    async def status():
        return {
            "vehicle": node.status(),
            "action": node.action_status(),
            "config": _public_config(cfg),
        }

    @app.get("/api/config")
    async def get_config():
        return _public_config(cfg)

    # --- mission ---
    @app.get("/api/mission/meta")
    async def mission_meta():
        return {"commands": missions.COMMANDS, "frames": missions.FRAMES}

    @app.get("/api/mission")
    async def get_mission(refresh: bool = False):
        if refresh:
            res = await _svc(node.mission_pull)
            if isinstance(res, JSONResponse):
                return res
        return node.mission_json()

    @app.post("/api/mission")
    async def push_mission(payload: dict = Body(...)):
        return await _svc(node.mission_push, payload.get("waypoints", []))

    @app.delete("/api/mission")
    async def clear_mission():
        return await _svc(node.mission_clear)

    @app.post("/api/mission/current")
    async def set_current(payload: dict = Body(...)):
        return await _svc(node.mission_set_current, int(payload.get("seq", 0)))

    @app.post("/api/mission/pull")
    async def pull_mission():
        return await _svc(node.mission_pull)

    # --- geofence ---
    # Shapes, not raw fence items: the FC stores a polygon as N separate vertex
    # items, and the map draws polygons. geofence.py owns that translation, and
    # it runs here (not in a thread) so a fence the FC would reject fails with a
    # 400 before any of it is uploaded.
    @app.get("/api/geofence")
    async def get_geofence(refresh: bool = False):
        if refresh:
            res = await _svc(node.geofence_pull)
            if isinstance(res, JSONResponse):
                return res
        return node.geofence_json()

    @app.post("/api/geofence")
    async def push_geofence(payload: dict = Body(...)):
        try:
            items = geofence.shapes_to_items(payload.get("shapes") or [])
        except ValueError as exc:
            return JSONResponse({"error": str(exc)}, status_code=400)
        return await _svc(node.geofence_push, items)

    @app.delete("/api/geofence")
    async def clear_geofence():
        return await _svc(node.geofence_clear)

    @app.post("/api/geofence/pull")
    async def pull_geofence():
        return await _svc(node.geofence_pull)

    # --- FC parameters ---
    # The list is whatever the aircraft reports, never a hardcoded table: script
    # params (KAM_*, KBN_*) arrive the same way any firmware param does. The
    # metadata (description / default / units / options) is merged in here so
    # the frontend gets one row per param with everything it needs to render it.
    @app.get("/api/params")
    async def get_params(refresh: bool = False):
        # refresh=false reads mavros' mirror of the table, which the FC keeps
        # current by broadcasting PARAM_VALUE on every change — fast, and right
        # in the normal case. refresh=true re-requests the whole table from the
        # aircraft (~30 s on a good link) for when mavros missed changes, e.g.
        # it connected before a Lua script registered its params.
        pull = None
        if refresh:
            pull = await _svc(node.param_pull, True)
            if isinstance(pull, JSONResponse):
                return pull
        params = await _svc(node.param_list)
        if isinstance(params, JSONResponse):
            return params
        payload = {
            # Live reading last: metadata must never shadow name/value/type.
            "params": [{**param_meta.get(p["name"]), **p} for p in params],
            "meta": param_meta.stats(),
            # A re-pull that drops packets leaves mavros' mirror short, so the
            # count it received is reported rather than the shortfall passing
            # for "the aircraft no longer has those params".
            "pull": pull,
        }
        # The table is only known when somebody asks for it, so the recording
        # captures it as of the moment the operator looked.
        recorder.snapshot("params", payload)
        return payload

    @app.post("/api/params/refresh")
    async def refresh_params():
        """Re-read the table from the aircraft (PARAM_REQUEST_LIST), not just
        mavros' mirror of it."""
        return await _svc(node.param_pull, True)

    @app.post("/api/params/write")
    async def write_params(payload: dict = Body(...)):
        """Write the edited params, one at a time, reporting each result.

        One failure does not abort the rest: a param the FC refuses (out of
        range, or read-only while armed) should not silently drop the writes
        queued behind it.
        """
        values = payload.get("values") or {}
        if not isinstance(values, dict) or not values:
            return JSONResponse({"error": "no values to write"}, status_code=400)
        results = []
        for name, value in values.items():
            try:
                results.append(await asyncio.to_thread(node.param_set, str(name), float(value)))
            except Exception as exc:
                results.append({"name": str(name), "success": False, "error": str(exc)})
        return {"results": results,
                "written": sum(1 for r in results if r.get("success"))}

    # --- vehicle control ---
    @app.post("/api/vehicle/arm")
    async def arm(payload: dict = Body(...)):
        return await _svc(node.set_arming, bool(payload.get("arm", False)))

    @app.post("/api/vehicle/mode")
    async def mode(payload: dict = Body(...)):
        return await _svc(node.set_mode, str(payload.get("mode", "")))

    @app.post("/api/vehicle/takeoff")
    async def takeoff(payload: dict = Body(...)):
        return await _svc(node.takeoff, float(payload.get("altitude", 30.0)))

    @app.post("/api/vehicle/land")
    async def land():
        return await _svc(node.land)

    # --- behavior / chase / navigate / kamikaze actions ---
    @app.get("/api/actions/status")
    async def action_status():
        return node.action_status()

    @app.post("/api/actions/behavior")
    async def action_behavior(payload: dict = Body(...)):
        # approach_heading_deg (kamikaze only): forces the dive run-in heading.
        # Absent/null hands it back to the node's automatic choice.
        heading = payload.get("approach_heading_deg")
        # target_team_number (fighter only): which adversary to chase. Required —
        # biti rejects a fighter goal with 0 rather than falling back to a
        # hardcoded team.
        return await _act(node.start_behavior, str(payload.get("command", "")),
                          None if heading is None else float(heading),
                          int(payload.get("target_team_number", 0)))

    @app.post("/api/actions/chase")
    async def action_chase(payload: dict = Body(...)):
        return await _act(node.start_chase, int(payload.get("target_team_number", 0)))

    @app.post("/api/actions/navigate")
    async def action_navigate(payload: dict = Body(...)):
        # "Fly here" = ArduPilot guided goto via MAV_CMD_DO_REPOSITION, with an
        # optional throttle-% (DO_CHANGE_SPEED); throttle <= 0 = keep current.
        # override=true (the map-click path) cancels a running chase/behaviour
        # first instead of refusing, so a click can steer the plane off a border.
        return await _svc(node.goto_reposition, float(payload["lat"]), float(payload["lon"]),
                          float(payload.get("alt", 50.0)),
                          float(payload.get("throttle", -1.0)),
                          override=bool(payload.get("override", False)))

    @app.post("/api/actions/kamikaze")
    async def action_kamikaze(payload: dict = Body(...)):
        return await _act(node.start_kamikaze, float(payload["lat"]), float(payload["lon"]),
                          float(payload.get("alt", 0.0)))

    @app.delete("/api/actions/current")
    async def cancel_action():
        return await _act(node.cancel_action)

    # --- vision lock timer (mripat) ---
    @app.post("/api/lock/reset")
    async def reset_lock():
        return await _svc(node.reset_lock)

    # --- competition server integration ---
    @app.get("/api/server-config")
    async def get_server_config():
        snap = cfg.snapshot()
        return {"server_url": snap.get("server_url"), "poll": snap.get("poll"),
                "team_number": snap.get("team_number"), "health": server.health()}

    @app.put("/api/server-config")
    async def put_server_config(payload: dict = Body(...)):
        patch: dict = {}
        if "server_url" in payload:
            patch["server_url"] = str(payload["server_url"]).strip()
        if "poll" in payload and isinstance(payload["poll"], dict):
            patch["poll"] = {k: float(v) for k, v in payload["poll"].items()}
        cfg.update(patch)
        return {"server_url": cfg.get("server_url"), "poll": cfg.get("poll")}

    @app.get("/api/server/health")
    async def server_health():
        return server.health()

    async def _proxy(path: str):
        try:
            return await server.fetch(path)
        except Exception as exc:
            return JSONResponse({"error": str(exc)}, status_code=502)

    @app.get("/api/server/jamming")
    async def proxy_jamming():
        return await _proxy("/api/jamming_area")

    @app.get("/api/server/qr")
    async def proxy_qr():
        return await _proxy("/api/qr_coordinate")

    @app.get("/api/server/telemetry")
    async def proxy_telemetry():
        return await _proxy("/api/combined_telemetry")

    @app.get("/api/server/time")
    async def proxy_time():
        return await _proxy("/api/servertime")

    # --- camera ---
    @app.get("/api/camera-config")
    async def get_camera_config():
        return {**cfg.get("camera", default={}), "health": camera.health()}

    @app.put("/api/camera-config")
    async def put_camera_config(payload: dict = Body(...)):
        patch = {k: payload[k] for k in
                 ("source", "rtsp_url", "topic", "fps", "go2rtc_url", "stream_name", "player") if k in payload}
        try:
            return await camera.update_config(patch)
        except Exception as exc:
            return JSONResponse({"error": str(exc)}, status_code=502)

    @app.get("/api/camera/health")
    async def camera_health():
        return camera.health()

    # --- session recording ---
    @app.get("/api/recording")
    async def recording_status():
        return recorder.status()

    @app.post("/api/recording/start")
    async def recording_start():
        status = recorder.start()
        _record_state()
        return status

    @app.post("/api/recording/stop")
    async def recording_stop():
        return await asyncio.to_thread(recorder.stop)

    @app.get("/api/recordings")
    async def recordings_list():
        return {"dir": str(recorder.dir()),
                "recordings": await asyncio.to_thread(list_recordings, recorder.dir()),
                "current": recorder.status()}

    @app.get("/api/recordings/{name}")
    async def recording_download(name: str):
        # The in-progress file is downloadable too: it is flushed every second,
        # so a review can start while the aircraft is still flying.
        path = resolve(recorder.dir(), name)
        if path is None:
            return JSONResponse({"error": "no such recording"}, status_code=404)
        return FileResponse(path, media_type="application/x-ndjson", filename=name)

    # --- map tiles (cache proxy) ---
    @app.get("/tiles/{layer}/{z}/{x}/{y}.png")
    async def tile(layer: str, z: int, x: int, y: int):
        data = await tiles.get(layer, z, x, y)
        if data is None:
            return Response(status_code=404)
        # Long cache: tiles are immutable for a given z/x/y.
        return Response(content=data, media_type="image/png",
                        headers={"Cache-Control": "public, max-age=604800"})

    @app.websocket("/ws")
    async def ws_endpoint(ws: WebSocket):
        await hub.register(ws)
        try:
            while True:
                # We don't expect client->server messages yet; this keeps the
                # socket open and drains any pings/keepalives.
                await ws.receive_text()
        except WebSocketDisconnect:
            pass
        except Exception:
            pass
        finally:
            hub.unregister(ws)

    # Serve the built frontend if present (production). In dev, Vite serves the
    # UI and proxies /api + /ws here, so a missing dist is fine.
    if web_dir and Path(web_dir).is_dir() and (Path(web_dir) / "index.html").exists():
        app.mount("/", StaticFiles(directory=web_dir, html=True), name="web")
    else:
        @app.get("/")
        async def _placeholder():
            return JSONResponse({
                "menara": "backend up",
                "note": "frontend not built yet; run the Vite dev server or build web/dist",
                "endpoints": ["/api/status", "/api/config", "/ws"],
            })

    return app


def _public_config(cfg) -> dict:
    snap = cfg.snapshot()
    return {
        "prefix": snap.get("prefix"),
        "team_number": snap.get("team_number"),
        "server_url": snap.get("server_url"),
        "poll": snap.get("poll"),
        "camera": snap.get("camera"),
        "plane_host": snap.get("plane_host"),
    }
