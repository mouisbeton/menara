#!/usr/bin/env python3
"""Ground-side telemetry failover for the TEKNOFEST competition server.

The plane's Pi (`gece_es/server_comm`) is the normal telemetry publisher and
stays that way. This script runs on the GCS laptop and does nothing at all while
the plane is alive. If the plane's telemetry feed goes silent — radio cut,
ZeroTier down, Pi dead — it starts re-sending the LAST TELEMETRY IT SAW, at the
protocol rate, so the gap does not cost points. The moment the feed comes back
it stops, and the Pi is the only publisher again.

Why the plane's own telemetry topic is the signal
-------------------------------------------------
`/{prefix}/telemetry` (gece_es/TelemetryDetailed) is the exact message
`server_comm` encodes and POSTs. Watching it means the staleness test and the
stale payload come from one source: if it stopped arriving, the plane is not
reporting, and the last one that arrived is precisely what to re-send.

The one-publisher rule
----------------------
Section 2 gives each team a single IP and section 7 caps telemetry at 2 Hz, so
two live HTTP sessions is a real hazard, not a style point. Three things keep
this script on the right side of it:

  * It does not log in, or make any request whatsoever, until failover actually
    fires. While the plane is healthy this process is invisible to the server.
  * Failover ARMS slowly (--stale-sec, default 5 s) and DISARMS instantly, on
    the first fresh sample. The asymmetry is deliberate: a brief gap in cover
    costs nothing, a brief double-send can trip the rate limiter.
  * Its own send rate is gated by protocol.TELEMETRY_MIN_INTERVAL_S, the same
    constant server_comm uses.

Where the position comes from
-----------------------------
With --elrs-listen, the ELRS radio downlink (elrs-telem/) is used in preference
to the frozen sample. That link does not use LTE at all, so during exactly the
outage this script exists for it is usually still delivering a LIVE position. It
only changes WHAT is sent, never WHEN: the trigger above is unchanged, so the
plane stays the only publisher while its own link is up.

    1. live ELRS   position fresher than --elrs-stale-sec, GPS fix 3D or better
    2. frozen ROS  the last /{prefix}/telemetry seen (the behaviour without the flag)
    3. nothing     neither was ever seen

Run it (needs the ROS environment the GCS already uses):

    export MIRAKSA_SERVER_USER=... MIRAKSA_SERVER_PASS=...
    python3 telemetry_failover.py --server-url https://savasaniha.teknofest.org

    # With the ELRS backup link as the position source:
    python3 telemetry_failover.py --elrs-listen 127.0.0.1:14550

    # See what it WOULD send, without touching the server:
    python3 telemetry_failover.py --dry-run
"""
from __future__ import annotations

import argparse
import os
import sys
import threading
import time

import rclpy
import requests
from rclpy.executors import ExternalShutdownException
from rclpy.node import Node
from rclpy.qos import QoSDurabilityPolicy, QoSProfile
from std_msgs.msg import Float64

from gece_es import protocol
from gece_es.msg import TelemetryDetailed

# elrs-telem/ is a plain directory at the workspace root, not a ROS package --
# same sys.path idiom its own listener.py uses.
sys.path.insert(0, os.path.join(
    os.path.dirname(os.path.dirname(os.path.dirname(
        os.path.dirname(os.path.abspath(__file__))))), "elrs-telem"))
import elrs_source  # noqa: E402

# GPS_FIX_TYPE_3D_FIX. Below this the position is not worth a scoring packet,
# and the ELRS README makes the fix a gate on sending at all.
MIN_GPS_FIX = 3


def _offset_from(server_secs_into_day: float, local_epoch: float) -> float:
    """(server clock - our clock), in seconds. Same math as
    server_comm._adopt_servertime: the wire carries no date, so this is a
    within-day figure, wrapped so straddling midnight is not a 24 h jump."""
    offset = server_secs_into_day - (local_epoch % 86400.0)
    if offset > 43200.0:
        offset -= 86400.0
    elif offset < -43200.0:
        offset += 86400.0
    return offset


def _or_zero(value):
    """MAVLink reports "unknown" as an absent message or a sentinel; either way
    the packet needs a number. protocol.encode_telemetry clamps from there."""
    return 0.0 if value is None else value


def load_credentials(user_env: str, pass_env: str, path: str):
    """Environment first, then a YAML outside the repo. Same contract as
    server_comm._load_credentials — never a tracked config file."""
    user, password = os.environ.get(user_env), os.environ.get(pass_env)
    if user and password:
        return user, password
    if path:
        import yaml
        with open(os.path.expanduser(path)) as fh:
            data = yaml.safe_load(fh) or {}
        user = user or data.get("username") or data.get("kadi")
        password = password or data.get("password") or data.get("sifre")
        if user and password:
            return user, password
    return None, None


class TelemetryFailover(Node):
    def __init__(self, args):
        super().__init__("telemetry_failover")
        self.args = args
        self.session = requests.Session()
        self.logged_in = False
        self.team_number = 0

        # Newest telemetry seen, and when. `_last_rx` is monotonic: the wall
        # clock can step (NTP) and that must not read as a link loss.
        self._lock = threading.Lock()
        self._latest: TelemetryDetailed | None = None
        self._last_rx: float | None = None

        # (server_epoch - local_epoch). Published latched by server_comm while
        # the link is up, and re-corrected from our own POST responses once we
        # are the one sending.
        self._servertime_offset = 0.0

        self._failing_over = False
        self._sent = 0
        self._last_source = None

        # Optional second position source. Bound before the ROS subscriptions so
        # a port clash fails the node outright: a backup link that silently did
        # not come up is the one failure nothing later would tell you about.
        self._elrs = None
        if args.elrs_listen:
            host, port = elrs_source.parse_endpoint(args.elrs_listen)
            self._elrs = elrs_source.ElrsSource(
                host, port, logger=self.get_logger().info)
            self._elrs.start()

        ns = "/" + args.prefix.strip("/")
        self.create_subscription(TelemetryDetailed, f"{ns}/telemetry",
                                 self._on_telemetry, 10)
        latched = QoSProfile(depth=1)
        latched.durability = QoSDurabilityPolicy.TRANSIENT_LOCAL
        self.create_subscription(Float64, f"{ns}/servertime_offset",
                                 self._on_offset, latched)

        self._stop = threading.Event()
        self._worker = threading.Thread(target=self._run, name="failover",
                                        daemon=True)
        self._worker.start()

        mode = "DRY RUN — nothing will be sent" if args.dry_run else args.server_url
        via = (f"live ELRS on {args.elrs_listen}, frozen sample as the floor"
               if self._elrs is not None else "frozen sample only")
        self.get_logger().info(
            f"telemetry failover armed: watching {ns}/telemetry, "
            f"stale after {args.stale_sec:.1f}s -> {mode} ({via})")

    # --- ROS callbacks --------------------------------------------------------

    def _on_telemetry(self, msg: TelemetryDetailed):
        with self._lock:
            self._latest = msg
            self._last_rx = time.monotonic()

    def _on_offset(self, msg: Float64):
        self._servertime_offset = float(msg.data)

    # --- HTTP -----------------------------------------------------------------

    def _login(self) -> bool:
        user, password = self.args.username, self.args.password
        if not user or not password:
            self.get_logger().error(
                "no credentials — cannot fail over. Set the env vars or pass "
                "--credentials-file.")
            return False
        try:
            r = self.session.post(self.args.server_url + protocol.EP_LOGIN,
                                  json=protocol.encode_login(user, password),
                                  timeout=self.args.timeout)
        except requests.RequestException as exc:
            self.get_logger().error(f"login failed: {exc}")
            return False
        if r.status_code != 200:
            self.get_logger().error(
                f"login rejected: {protocol.describe_status(r.status_code)}")
            return False
        try:
            self.team_number = protocol.decode_login(r.json())
        except (ValueError, protocol.ProtocolError) as exc:
            self.get_logger().error(f"login body unreadable: {exc}")
            return False
        self.logged_in = True
        self.get_logger().info(f"logged in as team {self.team_number}")
        return True

    def _post_telemetry(self, packet: dict) -> None:
        """Post one packet. The caller guarantees a session — see _run()."""
        try:
            r = self.session.post(self.args.server_url + protocol.EP_TELEMETRY,
                                  json=packet, timeout=self.args.timeout)
        except requests.RequestException as exc:
            self.get_logger().warning(f"telemetry POST failed: {exc}")
            return
        if r.status_code == 401:
            # Expected the first time the plane's session and ours collide.
            self.logged_in = False
            self.get_logger().warning("session lost; will log in again")
            return
        if r.status_code != 200:
            body = r.text[:120]
            code = protocol.error_code_of(body)
            detail = f" (error code {code})" if code is not None else ""
            self.get_logger().warning(
                f"telemetry rejected: {protocol.describe_status(r.status_code)}{detail}")
            return
        # The response carries the server clock; keep our offset fresh from it
        # so gps_saati stays right for as long as the failover lasts.
        try:
            servertime, _ = protocol.decode_telemetry_response(r.json())
            if servertime is not None:
                self._servertime_offset = _offset_from(servertime, time.time())
        except (ValueError, protocol.ProtocolError):
            pass

    # --- packet ---------------------------------------------------------------

    def _build_packet(self, msg: TelemetryDetailed) -> dict:
        """The last known position, re-stamped with the current time.

        Everything describing WHERE the aircraft was is sent exactly as last
        received — that is the whole point. Two fields are deliberately not
        frozen:

        `gps_saati` advances, because it is the packet's clock rather than part
        of the position: section 7.1 asks for a real timestamp, and a frozen one
        would go on aging until the packet is worthless.

        The lock claim is dropped. A lock is a momentary event with a target box
        attached; re-asserting a stale one for the length of an outage is a
        scoring claim we cannot stand behind, and section 7.1 invalidates a
        packet whose lock has no live box behind it anyway.
        """
        return protocol.encode_telemetry(
            team_number=self.team_number,
            lat=msg.telemetry.position.latitude,
            lon=msg.telemetry.position.longitude,
            alt_agl_m=msg.telemetry.position.altitude,
            pitch_deg=msg.telemetry.orientation.pitch,
            yaw_deg=msg.telemetry.orientation.yaw,
            roll_deg=msg.telemetry.orientation.roll,
            speed_mps=msg.telemetry.speed,
            battery_pct=msg.battery,
            autonomous=msg.autonomous,
            locking=False,
            gps_time=protocol.encode_time_from_seconds(
                (time.time() + self._servertime_offset) % 86400.0),
        )

    def _elrs_fields(self):
        """Live ELRS position, or None when it is absent, stale or GPS-gated.

        The GPS gate is not defensive decoration: the capture this was built
        against sits at fix_type 0 with lat/lon still populated, so an ungated
        read would happily report a bench position as a flight position.
        """
        if self._elrs is None:
            return None
        f = self._elrs.latest()
        if f.lat is None or f.position_age_s is None:
            return None
        if f.position_age_s > self.args.elrs_stale_sec:
            return None
        if f.gps_fix is None or f.gps_fix < MIN_GPS_FIX:
            return None
        return f

    def _build_elrs_packet(self, f):
        """A LIVE packet from the radio downlink.

        Same two exceptions as the frozen path, for the same reasons: the lock
        claim is dropped, and gps_saati is a real clock. Here gps_saati comes
        from SYSTEM_TIME, the GPS receiver's own UTC -- not this laptop's clock,
        and not GPS_RAW_INT.time_usec, which is time-since-boot on ArduPilot.

        `iha_irtifa` is GLOBAL_POSITION_INT.relative_alt, altitude above HOME,
        which is AGL only over flat terrain at home elevation. That is the same
        approximation the ROS path already makes, so failing over does not change
        what the number means.
        """
        gps_time = (protocol.encode_time(*f.gps_time_hms) if f.gps_time_hms
                    else protocol.encode_time_from_seconds(
                        (time.time() + self._servertime_offset) % 86400.0))
        return protocol.encode_telemetry(
            team_number=self.team_number,
            lat=f.lat,
            lon=f.lon,
            alt_agl_m=f.alt_agl_m,
            pitch_deg=_or_zero(f.pitch_deg),
            yaw_deg=_or_zero(f.yaw_deg),
            roll_deg=_or_zero(f.roll_deg),
            speed_mps=_or_zero(f.speed_mps),
            battery_pct=_or_zero(f.battery_pct),
            autonomous=bool(f.autonomous),
            locking=False,
            gps_time=gps_time,
        )

    def _next_packet(self, latest):
        """(packet, source) for this tick. Live ELRS wins; frozen is the floor."""
        f = self._elrs_fields()
        if f is not None:
            return self._build_elrs_packet(f), "ELRS"
        return self._build_packet(latest), "frozen"

    # --- worker ---------------------------------------------------------------

    def _run(self) -> None:
        next_send = 0.0
        while not self._stop.is_set():
            with self._lock:
                latest, last_rx = self._latest, self._last_rx

            now = time.monotonic()
            # Never seen the plane at all: nothing to re-send, and claiming a
            # position we never had would be worse than the gap.
            stale = last_rx is not None and (now - last_rx) >= self.args.stale_sec

            if stale and not self._failing_over:
                self._failing_over = True
                self._sent = 0
                self.get_logger().warning(
                    f"PLANE LINK LOST — no telemetry for {now - last_rx:.1f}s; "
                    f"taking over telemetry to the server")
            elif not stale and self._failing_over:
                self._failing_over = False
                self._last_source = None
                self.get_logger().info(
                    f"plane link back — stopping after {self._sent} failover "
                    f"packet(s); the Pi is publishing again")

            if self._failing_over and latest is not None and now >= next_send:
                # Deliberately no catch-up: the next deadline is measured from
                # NOW, not from the missed one. Section 7 rejects anything above
                # 2 Hz outright, so drifting a little under the target rate is
                # free while bursting to catch up is not.
                next_send = now + protocol.TELEMETRY_MIN_INTERVAL_S
                packet = source = None
                if self.args.dry_run:
                    packet, source = self._next_packet(latest)
                elif self.logged_in or self._login():
                    # Built only AFTER the session exists: login is what tells
                    # us our team number, and the server rejects a packet whose
                    # takim_numarasi is not the session's (error code 10).
                    packet, source = self._next_packet(latest)
                    self._post_telemetry(packet)
                # packet is None only when we could not get a session at all;
                # the next tick retries the login.
                if packet is not None:
                    self._sent += 1
                    if self.args.dry_run:
                        self.get_logger().info(f"[dry-run] would send {packet}")
                    # A source change mid-outage is worth saying immediately:
                    # it is the difference between cover that tracks the aircraft
                    # and cover that is a pin on its last known position.
                    changed = source != self._last_source
                    self._last_source = source
                    if changed or self._sent == 1 or self._sent % 15 == 0:
                        age = ("live" if source == "ELRS"
                               else f"frozen {now - last_rx:.0f}s ago")
                        self.get_logger().warning(
                            f"{source} telemetry #{self._sent}: "
                            f"{packet['iha_enlem']:.6f},{packet['iha_boylam']:.6f} "
                            f"alt {packet['iha_irtifa']:.0f} m ({age})")

            # 10 Hz: fast enough that the send deadline above is not coarsely
            # quantised, and that a returning plane disarms failover promptly.
            self._stop.wait(0.1)

    def shutdown(self) -> None:
        self._stop.set()
        self._worker.join(timeout=2.0)
        if self._elrs is not None:
            self._elrs.stop()


def parse_args(argv):
    p = argparse.ArgumentParser(
        description="Send the last known telemetry to the competition server "
                    "while the plane's own link is down.")
    p.add_argument("--prefix", default="plane1",
                   help="vehicle ROS namespace (default: plane1)")
    p.add_argument("--server-url", default="http://localhost:3000",
                   help="competition server base URL")
    p.add_argument("--stale-sec", type=float, default=5.0,
                   help="silence on the telemetry topic before failing over "
                        "(default: 5)")
    p.add_argument("--timeout", type=float, default=3.0,
                   help="HTTP request timeout, seconds (default: 3)")
    p.add_argument("--elrs-listen", default="", metavar="HOST:PORT",
                   help="accept the elrs-telem relay here (e.g. 127.0.0.1:14550) "
                        "and prefer its live position over the frozen one. "
                        "Off by default")
    p.add_argument("--elrs-stale-sec", type=float, default=3.0,
                   help="age past which an ELRS position is not used "
                        "(default: 3)")
    p.add_argument("--username-env", default="MIRAKSA_SERVER_USER")
    p.add_argument("--password-env", default="MIRAKSA_SERVER_PASS")
    p.add_argument("--credentials-file", default="",
                   help="YAML with username/password, outside the repo")
    p.add_argument("--dry-run", action="store_true",
                   help="log the packets instead of sending them. No login is "
                        "made, so takim_numarasi reads 0 — the real value comes "
                        "from the login response")
    args = p.parse_args(argv)
    args.server_url = args.server_url.rstrip("/")
    args.username, args.password = load_credentials(
        args.username_env, args.password_env, args.credentials_file)
    if not args.dry_run and not args.username:
        p.error(f"no credentials: set ${args.username_env} and "
                f"${args.password_env}, or pass --credentials-file")
    return args


def main(argv=None):
    argv = sys.argv[1:] if argv is None else argv
    args = parse_args(argv)
    rclpy.init()
    node = TelemetryFailover(args)
    try:
        rclpy.spin(node)
    except (KeyboardInterrupt, ExternalShutdownException):
        pass
    finally:
        node.shutdown()
        node.destroy_node()
        if rclpy.ok():
            rclpy.shutdown()


if __name__ == "__main__":
    main()
