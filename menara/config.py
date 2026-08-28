"""Runtime configuration for menara.

Layering, lowest priority first:
  1. Built-in DEFAULTS below.
  2. The package's config/menara.yaml (seed values, may be overridden by launch).
  3. The user copy at ~/.config/menara/menara.yaml (what the dashboard writes).

Anything the operator edits from the UI (server URL, camera RTSP URL, poll
rates, plane host) is persisted to the user copy so it survives restarts.
"""
from __future__ import annotations

import copy
import os
import threading
from pathlib import Path
from typing import Any

import yaml

DEFAULTS: dict[str, Any] = {
    "prefix": "plane1",
    "team_number": 1,
    "host": "0.0.0.0",
    "port": 8000,
    "server_url": "http://localhost:3000",
    "poll": {"jamming": 3.0, "qr": 3.0, "telemetry": 2.0, "servertime": 5.0},
    # source: "rtsp" (real plane) or "topic" (sim; menara bridges the ROS image
    # topic into go2rtc via ffmpeg). topic/fps are only used in "topic" mode.
    # player: browser transport for the go2rtc iframe. "webrtc" (default) = low-
    # latency WebRTC/UDP, needs an H.264/etc WebRTC-capable stream. "mjpeg" = the
    # go2rtc mode=mjpeg player, for MJPEG-only sources (e.g. rpicam-vid on a Pi 5
    # with no H.264 encoder) that WebRTC/MSE can't play.
    "camera": {"source": "rtsp", "rtsp_url": "", "topic": "/plane1/camera", "fps": 15,
               "go2rtc_url": "http://localhost:1984", "stream_name": "cam",
               "player": "webrtc"},
    "plane_host": "",
    "tiles": {"cache_dir": ""},
    # Session recording (see recorder.py). Starts with the backend so a flight
    # is never lost to a forgotten button. Empty dir => the default under
    # ~/.local/share/menara/recordings.
    "recording": {"enabled": True, "dir": "", "max_mb": 512},
    # Parameter-editor metadata. Empty paths fall back to the files installed
    # with the package (config/params/); lua_dirs likewise falls back to the
    # bacok package's scripts, which is where this airframe's script params are
    # defined. Set them to point elsewhere when flying a different build.
    "params": {"pdef_path": "", "defaults_path": "", "lua_dirs": []},
}


def _deep_merge(base: dict, overlay: dict) -> dict:
    out = copy.deepcopy(base)
    for key, val in overlay.items():
        if isinstance(val, dict) and isinstance(out.get(key), dict):
            out[key] = _deep_merge(out[key], val)
        else:
            out[key] = val
    return out


def _package_share(package: str) -> str | None:
    """Installed share directory of a ROS package, or None when it isn't on the
    ament path (e.g. running the backend straight from a source checkout)."""
    try:
        from ament_index_python.packages import get_package_share_directory
        return get_package_share_directory(package)
    except Exception:
        return None


def user_config_path() -> Path:
    root = os.environ.get("XDG_CONFIG_HOME") or os.path.expanduser("~/.config")
    return Path(root) / "menara" / "menara.yaml"


class Config:
    """Thread-safe settings store. ROS callbacks and the asyncio loop both read
    it, and the API layer writes it, so every access holds the lock."""

    def __init__(self, seed_path: str | os.PathLike | None = None,
                 overrides: dict | None = None):
        self._lock = threading.RLock()
        # Persisted layer: defaults ⊕ package seed ⊕ user file. This is what
        # gets written back to disk on update().
        persisted = copy.deepcopy(DEFAULTS)
        if seed_path and Path(seed_path).is_file():
            with open(seed_path, "r", encoding="utf-8") as fh:
                persisted = _deep_merge(persisted, yaml.safe_load(fh) or {})
        upath = user_config_path()
        if upath.is_file():
            with open(upath, "r", encoding="utf-8") as fh:
                persisted = _deep_merge(persisted, yaml.safe_load(fh) or {})
        self._persisted = persisted
        # Ephemeral launch/CLI overrides: shadow the persisted layer for this
        # session only, never written to disk.
        self._overrides = copy.deepcopy(overrides) if overrides else {}
        self._recompute()

    def _recompute(self) -> None:
        self._data = _deep_merge(self._persisted, self._overrides)

    def snapshot(self) -> dict:
        with self._lock:
            return copy.deepcopy(self._data)

    def get(self, *keys, default=None):
        with self._lock:
            node: Any = self._data
            for key in keys:
                if not isinstance(node, dict) or key not in node:
                    return default
                node = node[key]
            return copy.deepcopy(node)

    def update(self, patch: dict) -> dict:
        """Deep-merge a patch into the persisted layer, write it to the user
        config, and return the new effective snapshot (overrides still on top)."""
        with self._lock:
            self._persisted = _deep_merge(self._persisted, patch)
            to_write = copy.deepcopy(self._persisted)
            self._recompute()
            snap = copy.deepcopy(self._data)
        self._persist(to_write)
        return snap

    def _persist(self, snap: dict) -> None:
        upath = user_config_path()
        upath.parent.mkdir(parents=True, exist_ok=True)
        tmp = upath.with_suffix(".yaml.tmp")
        with open(tmp, "w", encoding="utf-8") as fh:
            yaml.safe_dump(snap, fh, sort_keys=False)
        os.replace(tmp, upath)

    # Convenience accessors used across the backend.
    @property
    def prefix(self) -> str:
        return self.get("prefix", default="plane1")

    @property
    def mavros_ns(self) -> str:
        # This deployment's mavros node lives at the bare vehicle namespace
        # (/plane1), not /plane1/mavros. All telemetry topics, the mission
        # services, and cmd/*, set_mode are under here. (/plane1/mavros/* is a
        # partial relay and lacks the command/mode services.)
        return f"/{self.prefix}"

    def param_meta_paths(self) -> dict:
        """Where the parameter editor's metadata comes from, with the packaged
        files as the fallback for anything not configured."""
        cfg = self.get("params", default={}) or {}
        # src/menara/menara/config.py -> src/, the sibling of the source checkouts.
        src_root = Path(__file__).resolve().parents[2]
        packaged = _package_share("menara") or str(src_root / "menara")
        lua_dirs = cfg.get("lua_dirs") or [
            str(Path(_package_share("bacok") or str(src_root / "bacok")) / "lua")]
        return {
            "pdef_path": cfg.get("pdef_path")
                or str(Path(packaged) / "config" / "params" / "apm.pdef.xml.gz"),
            "defaults_path": cfg.get("defaults_path")
                or str(Path(packaged) / "config" / "params" / "plane_defaults.parm"),
            "lua_dirs": lua_dirs,
        }

    def tiles_cache_dir(self) -> Path:
        configured = self.get("tiles", "cache_dir")
        if configured:
            return Path(configured)
        return Path(os.path.expanduser("~/.cache/menara/tiles"))
