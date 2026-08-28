"""Session recorder: every websocket event and operator command, appended to a
JSONL file the dashboard can replay.

Recording taps `Hub.publish`, the one choke point every UI-visible fact already
flows through, so a recording is by construction exactly what the dashboard
saw. Playback feeds the same lines back into the frontend store, which is a
pure fold over that stream -- there is no second code path re-deriving UI state
from raw sources.

Line format, one JSON object per line, the first being the header:

    {"type":"header","v":1,"started":<unix>,"config":{...}}
    {"t":<s since start>,"wall":<unix>,"e":{...websocket event...}}

`t` is monotonic so an NTP step mid-flight cannot corrupt the timeline; `wall`
rides along so a recording can be lined up against the tlog, the referee
server's logs, and camera recordings.

The file is deliberately left uncompressed: an hour of flight is ~15 MB, which
is nothing, and a plain file cut off by a power loss still replays right up to
the last flushed line. A truncated gzip stream does not.
"""
from __future__ import annotations

import json
import logging
import os
import queue
import threading
import time
from pathlib import Path
from typing import Any, Optional

LOG = logging.getLogger("menara.recorder")

SCHEMA_VERSION = 1
SUFFIX = ".jsonl"

# Bounded so a wedged disk costs memory that is capped rather than unbounded.
# At the ~10 Hz the event stream actually runs, this is half an hour of slack.
_QUEUE_MAX = 20000
# Bounds what a power loss costs to one second of flight.
_FLUSH_INTERVAL = 1.0

_STOP = object()


def default_dir() -> Path:
    root = os.environ.get("XDG_DATA_HOME") or os.path.expanduser("~/.local/share")
    return Path(root) / "menara" / "recordings"


class Recorder:
    """Append-only writer for one session.

    `write` is called from the rclpy executor thread (via the Hub) and from the
    asyncio loop (via the command middleware), so it only ever enqueues; a
    single writer thread owns the file handle.
    """

    def __init__(self, cfg):
        self.cfg = cfg
        self._q: queue.Queue = queue.Queue(maxsize=_QUEUE_MAX)
        self._thread: Optional[threading.Thread] = None
        self._lock = threading.Lock()
        self._running = False
        self._fh = None
        self._path: Optional[Path] = None
        self._t0 = 0.0
        self._started = 0.0
        self._events = 0
        self._dropped = 0
        self._error: Optional[str] = None

    # --- config ---
    def dir(self) -> Path:
        configured = self.cfg.get("recording", "dir")
        return Path(configured).expanduser() if configured else default_dir()

    def _max_bytes(self) -> int:
        try:
            return int(float(self.cfg.get("recording", "max_mb", default=512)) * 1024 * 1024)
        except (TypeError, ValueError):
            return 512 * 1024 * 1024

    def enabled(self) -> bool:
        return bool(self.cfg.get("recording", "enabled", default=True))

    # --- lifecycle ---
    def start(self) -> dict:
        """Open a new session file. Starting while already recording is a no-op
        so an accidental second call cannot silently orphan the running file."""
        with self._lock:
            if self._running:
                return self.status()
            path = self._open()
            self._running = True
            self._thread = threading.Thread(target=self._run, name="menara-recorder",
                                            daemon=True)
            self._thread.start()
        LOG.info("recording to %s", path)
        return self.status()

    def stop(self) -> dict:
        with self._lock:
            if not self._running:
                return self.status()
            self._running = False
            thread = self._thread
            self._thread = None
        self._q.put(_STOP)
        if thread:
            thread.join(timeout=5.0)
        status = self.status()
        LOG.info("recording stopped: %s (%d events, %d dropped)",
                 status.get("file"), status.get("events"), status.get("dropped"))
        return status

    def _open(self) -> Path:
        directory = self.dir()
        directory.mkdir(parents=True, exist_ok=True)
        self._started = time.time()
        self._t0 = time.monotonic()
        self._events = 0
        self._dropped = 0
        self._error = None
        stamp = time.strftime("%Y%m%d_%H%M%S", time.localtime(self._started))
        path = directory / f"{stamp}{SUFFIX}"
        # A restart inside the same second must not append to the previous run.
        n = 1
        while path.exists():
            path = directory / f"{stamp}_{n}{SUFFIX}"
            n += 1
        self._fh = open(path, "w", encoding="utf-8")
        self._path = path
        self._write_line({"type": "header", "v": SCHEMA_VERSION,
                          "started": round(self._started, 3),
                          "config": self.cfg.snapshot()})
        self._fh.flush()
        return path

    # --- input ---
    def write(self, event: dict, t: Optional[float] = None) -> None:
        """Append one websocket event. Safe from any thread, and never blocks:
        the rclpy executor thread reaches this through Hub.publish, and a disk
        stall must not hitch telemetry.

        `t` overrides the timestamp; only the session seed uses it.
        """
        if not self._running:
            return
        stamp = (time.monotonic() - self._t0) if t is None else t
        try:
            self._q.put_nowait({"t": round(stamp, 4),
                                "wall": round(time.time(), 3), "e": event})
        except queue.Full:
            self._dropped += 1

    def snapshot(self, name: str, data: Any, seed: bool = False) -> None:
        """Record a piece of state the websocket stream never carries (the
        parameter table, the mission, the geofence), so a replay is
        self-contained rather than depending on a live backend.

        `seed` marks state the session opened in and stamps it at t=0. Without
        it these land a fraction of a millisecond in, and a player parked at
        the start of the recording shows a blank map until the clock moves.
        """
        self.write({"type": "snapshot", "name": name, "data": data},
                   t=0.0 if seed else None)

    def command(self, method: str, path: str, body: Any, status: int, ms: float) -> None:
        """Record an operator command. Arm, mode, mission push, fly-here and
        param writes are REST POSTs that never touch the Hub, and post-flight
        "who commanded that, and when" is half of what a recording is for."""
        self.write({"type": "command", "method": method, "path": path,
                    "body": body, "status": status, "ms": round(ms, 1)})

    # --- writer thread ---
    def _run(self) -> None:
        last_flush = time.monotonic()
        try:
            while True:
                try:
                    item = self._q.get(timeout=0.25)
                except queue.Empty:
                    item = None
                if item is _STOP:
                    break
                if item is not None:
                    self._write_line(item)
                    self._events += 1
                now = time.monotonic()
                if now - last_flush >= _FLUSH_INTERVAL:
                    self._fh.flush()
                    last_flush = now
                    self._roll_if_large()
        except Exception as exc:  # a dead recorder must not take the GCS with it
            self._error = str(exc)
            LOG.exception("recorder writer thread died")
        finally:
            fh, self._fh = self._fh, None
            if fh:
                try:
                    fh.flush()
                    fh.close()
                except Exception:
                    pass

    def _write_line(self, obj: dict) -> None:
        # default=str so one unexpected value (a numpy scalar, a ROS enum)
        # degrades to its repr instead of aborting the recording.
        self._fh.write(json.dumps(obj, separators=(",", ":"), default=str))
        self._fh.write("\n")

    def _roll_if_large(self) -> None:
        """Cap one file's size. Bench runs live for days; a flight never comes
        close to the limit, so in the field this never fires."""
        limit = self._max_bytes()
        if limit <= 0 or self._fh.tell() < limit:
            return
        old = self._path
        self._fh.close()
        self._open()
        LOG.info("recording rolled: %s -> %s", old, self._path)

    # --- introspection ---
    def status(self) -> dict:
        path = self._path
        size = None
        if path is not None:
            try:
                size = path.stat().st_size
            except OSError:
                size = None
        return {
            "recording": self._running,
            "file": path.name if path else None,
            "dir": str(self.dir()),
            "started": round(self._started, 3) if self._started else None,
            "seconds": round(time.monotonic() - self._t0, 1) if self._running else None,
            "events": self._events,
            "dropped": self._dropped,
            "bytes": size,
            "error": self._error,
        }


# --- listing / download support -------------------------------------------

def list_recordings(directory: Path) -> list[dict]:
    """Newest first. Sorted by name, which is the start timestamp, so the order
    holds even if files are copied around and lose their mtimes."""
    try:
        entries = [p for p in directory.iterdir() if p.is_file() and p.suffix == SUFFIX]
    except OSError:
        return []
    out = []
    for p in sorted(entries, key=lambda p: p.name, reverse=True):
        try:
            st = p.stat()
        except OSError:
            continue
        out.append({"name": p.name, "bytes": st.st_size, "modified": round(st.st_mtime, 3)})
    return out


def resolve(directory: Path, name: str) -> Optional[Path]:
    """Map a requested name onto a file inside the recordings directory, or
    None. Rejects anything with a path separator rather than trying to sanitise
    it, so `../` can never escape the directory."""
    if not name or "/" in name or "\\" in name or not name.endswith(SUFFIX):
        return None
    path = directory / name
    if not path.is_file():
        return None
    return path
