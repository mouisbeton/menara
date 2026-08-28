"""ROS-side interface for menara.

MenaraNode subscribes to the mavros telemetry topics, keeps the latest sample of
each, and exposes a single curated `status()` snapshot — the "only what the GCS
needs" surface. A wall timer pushes that snapshot to the web layer at ~5 Hz;
status text and (later) action feedback are pushed immediately as events.

Everything the browser touches goes through the curated snapshot / event stream,
never raw ROS messages. Service clients and action clients are added in later
steps; the node is structured so they slot in here.
"""
from __future__ import annotations

import json
import math
import threading
import time
from typing import Any, Callable, Optional

import rclpy
from rclpy.action import ActionClient
from rclpy.callback_groups import ReentrantCallbackGroup
from rclpy.node import Node
from rclpy.qos import qos_profile_sensor_data, QoSProfile, QoSDurabilityPolicy, QoSReliabilityPolicy

from std_msgs.msg import Float64, String
from sensor_msgs.msg import NavSatFix, BatteryState
from geographic_msgs.msg import GeoPoint, GeoPath
from mavros_msgs.msg import (State, VfrHud, StatusText, HomePosition, WaypointList,
                             Waypoint, RCOut)
from mavros_msgs.srv import (WaypointPull, WaypointPush, WaypointClear, WaypointSetCurrent,
                             CommandBool, SetMode, CommandTOL, CommandInt, CommandLong,
                             ParamPull, ParamSetV2)

from biti.action import Command
from gece_es.action import StartChase, StartKamikaze
from gece_es.msg import (KamikazeStatus, TelemetryList, WaypointArray,
                         Waypoint as GeceWaypoint)  # NOT mavros_msgs.Waypoint
from action_msgs.srv import CancelGoal
from std_srvs.srv import Trigger
from rcl_interfaces.srv import SetParameters, ListParameters, GetParameters
from rcl_interfaces.msg import Parameter as RclParameter, ParameterValue, ParameterType

from menara import geofence, missions

EventSink = Callable[[dict], None]

# Names the behavior/chase servers register under (verified with `ros2 action
# list`). execute_behavior/start_chase are global; the others are wired but may
# be absent until their servers launch (handled gracefully).
ACTION_BEHAVIOR = "execute_behavior"
ACTION_CHASE = "start_chase"
ACTION_KAMIKAZE = "start_kamikaze"

# bacok's kamikaze action server. The GCS forces its dive run-in heading through
# this node's parameters: the heading cannot ride the StartKamikaze goal, because
# on the Kamikaze-behaviour path it is biti's behaviour tree — not this backend —
# that builds the goal.
KAMIKAZE_NODE = "kamikaze_node"
# Lock-timer reset (std_srvs/Trigger). NOT called on mripat directly: mripat
# owns the 4 s timer but runs on FastDDS, and services do not cross DDS vendors
# (see RUN_GCS.md — topics cross, services don't). bacok's chase_node is on
# CycloneDDS like the zenoh bridge, so the reset is called there and relayed to
# mripat as a topic publish. Must be in the bridge's service_servers allowlist.
LOCK_RESET_SERVICE = "/chase/reset_lock"
KAMIKAZE_HEADING_PARAM = "kamikaze.approach_heading_deg"

# Latched (transient-local) QoS: mavros publishes the mission list this way so a
# late subscriber still receives the current waypoints.
_LATCHED = QoSProfile(depth=1)
_LATCHED.durability = QoSDurabilityPolicy.TRANSIENT_LOCAL
_LATCHED.reliability = QoSReliabilityPolicy.RELIABLE

# action_msgs/GoalStatus terminal codes.
_GOAL_STATUS = {2: "executing", 4: "succeeded", 5: "canceled", 6: "aborted"}


def _has_fix(nav) -> bool:
    """True when a NavSatFix carries a position worth believing.

    Deliberately judged on the COORDINATE, not on status.status. In
    mavros' global_position plugin the two halves of this message come from
    different MAVLink messages: the latitude/longitude are the EKF's fused
    solution from GLOBAL_POSITION_INT, while status is copied from the last
    GPS_RAW_INT (global_position.cpp: `fix.status.status = raw_fix.status.status`).

    Those describe different things, and on a real aircraft they disagree: seen
    on the Pixhawk 6C with GPS_RAW_INT reporting instance 0 as absent
    (fix_type<=2, 0 satellites, lat/lon 0) while GLOBAL_POSITION_INT carried a
    good position and Mission Planner showed a 3D fix. Gating the EKF position
    on a raw-GPS status field withheld a perfectly good position from the map.

    What is still rejected is a coordinate that cannot be real: NaN (no message
    content) and exactly 0/0, the sentinel a GPS reports before it locks — a
    real place in the Gulf of Guinea that would fly the map to Null Island.

    The raw fix state is not discarded, only demoted: status() still reports it
    under `gps`, and the HUD shows it, so a degraded GPS stays visible instead of
    silently blanking the aircraft.
    """
    if math.isnan(nav.latitude) or math.isnan(nav.longitude):
        return False
    return not (nav.latitude == 0.0 and nav.longitude == 0.0)


def _param_value_json(value) -> dict:
    """rcl_interfaces/ParameterValue -> {"value": <number>, "type": "int"|"float"}.

    Only the types an FC parameter can hold are handled; anything else comes
    back as a null value, which the editor renders read-only rather than
    offering a field that cannot be written.
    """
    if value.type == ParameterType.PARAMETER_INTEGER:
        return {"value": int(value.integer_value), "type": "int"}
    if value.type == ParameterType.PARAMETER_DOUBLE:
        return {"value": float(value.double_value), "type": "float"}
    if value.type == ParameterType.PARAMETER_BOOL:
        return {"value": int(value.bool_value), "type": "int"}
    return {"value": None, "type": "unknown"}


def _stamp_to_sec(stamp) -> Optional[float]:
    """builtin_interfaces/Time -> float seconds (None when unset/zero)."""
    if stamp is None:
        return None
    secs = float(stamp.sec) + float(stamp.nanosec) / 1e9
    return round(secs, 3) if secs > 0 else None

# Severity threshold (MAV_SEVERITY): <=4 is warning/error/critical/alert/emergency.
_STATUSTEXT_LABELS = {
    0: "emergency", 1: "alert", 2: "critical", 3: "error",
    4: "warning", 5: "notice", 6: "info", 7: "debug",
}


class MenaraNode(Node):
    def __init__(self, config, event_sink: Optional[EventSink] = None):
        super().__init__("menara")
        self.cfg = config
        self._event_sink = event_sink
        self._lock = threading.Lock()

        # Latest samples, keyed by short name. None until first message.
        self._state: Optional[State] = None
        self._navsat: Optional[NavSatFix] = None
        self._rel_alt: Optional[float] = None
        self._heading: Optional[float] = None
        self._vfr: Optional[VfrHud] = None
        self._battery: Optional[BatteryState] = None
        self._home: Optional[HomePosition] = None
        self._waypoints: Optional[WaypointList] = None
        # Fence items from the FC (MAV_MISSION_TYPE_FENCE), flat as mavros
        # carries them; grouped into polygons/circles on the way to the GCS.
        self._fences: Optional[WaypointList] = None
        # Live servo outputs (SERVO_OUTPUT_RAW), for the parameter editor's
        # Servo page. Rides the existing 5 Hz telemetry snapshot rather than a
        # feed of its own — the bars do not need to be faster than the HUD.
        self._rc_out: Optional[RCOut] = None
        self._last_telemetry_stamp: float = 0.0
        # Latest kamikaze QR-dive status (from mripat, via bacok's mission). Kept
        # for the snapshot; a rate-limited event stream carries live transitions.
        self._kamikaze_status: Optional[KamikazeStatus] = None
        self._kamikaze_emit_stamp: float = 0.0

        ns = config.mavros_ns
        self.create_subscription(State, f"{ns}/state", self._on_state, 10)
        self.create_subscription(NavSatFix, f"{ns}/global_position/global",
                                 self._on_navsat, qos_profile_sensor_data)
        self.create_subscription(Float64, f"{ns}/global_position/rel_alt",
                                 self._on_rel_alt, qos_profile_sensor_data)
        self.create_subscription(Float64, f"{ns}/global_position/compass_hdg",
                                 self._on_heading, qos_profile_sensor_data)
        self.create_subscription(VfrHud, f"{ns}/vfr_hud",
                                 self._on_vfr, qos_profile_sensor_data)
        self.create_subscription(BatteryState, f"{ns}/battery",
                                 self._on_battery, qos_profile_sensor_data)
        self.create_subscription(HomePosition, f"{ns}/home_position/home",
                                 self._on_home, qos_profile_sensor_data)
        self.create_subscription(StatusText, f"{ns}/statustext/recv",
                                 self._on_statustext, qos_profile_sensor_data)
        self.create_subscription(RCOut, f"{ns}/rc/out",
                                 self._on_rc_out, qos_profile_sensor_data)
        self.create_subscription(WaypointList, f"{ns}/mission/waypoints",
                                 self._on_waypoints, _LATCHED)
        # Geofence items, published by mavros' geofence plugin on the same
        # latched QoS as the mission — the plugin pulls the fence from the FC on
        # connect, so a late GCS gets the aircraft's fence without asking.
        self.create_subscription(WaypointList, f"{ns}/geofence/fences",
                                 self._on_fences, _LATCHED)
        # The chase node's Dubins jamming-avoidance path, in lat/lon, so the map
        # can draw where the plane is planning to fly around jamming zones. Topic
        # is global (no namespace), like the chase node's /chase/planned_path.
        self.create_subscription(GeoPath, "/chase/planned_path_geo",
                                 self._on_planned_path, 10)
        # Kamikaze QR-dive status: mripat publishes per processed frame while the
        # dive is running (detected / in-hit-area / decoded + pixel error). Lets
        # the GCS show the operator whether the QR is being read during the dive.
        self.create_subscription(KamikazeStatus, f"{ns}/kamikaze_status",
                                 self._on_kamikaze_status, qos_profile_sensor_data)

        # Service clients. A reentrant group lets a service response be handled
        # while other callbacks run, so blocking calls from the API thread don't
        # deadlock the executor.
        self._svc_group = ReentrantCallbackGroup()
        self.cli_pull = self.create_client(WaypointPull, f"{ns}/mission/pull",
                                           callback_group=self._svc_group)
        self.cli_push = self.create_client(WaypointPush, f"{ns}/mission/push",
                                           callback_group=self._svc_group)
        self.cli_clear = self.create_client(WaypointClear, f"{ns}/mission/clear",
                                            callback_group=self._svc_group)
        self.cli_set_current = self.create_client(WaypointSetCurrent, f"{ns}/mission/set_current",
                                                  callback_group=self._svc_group)
        # Geofence transfer. Same three services as the mission protocol, on the
        # geofence plugin's sub-node; push is whole-list only (the plugin
        # refuses a non-zero start_index for fences).
        self.cli_fence_pull = self.create_client(WaypointPull, f"{ns}/geofence/pull",
                                                 callback_group=self._svc_group)
        self.cli_fence_push = self.create_client(WaypointPush, f"{ns}/geofence/push",
                                                 callback_group=self._svc_group)
        self.cli_fence_clear = self.create_client(WaypointClear, f"{ns}/geofence/clear",
                                                  callback_group=self._svc_group)
        # Command / mode services live at the bare vehicle namespace.
        self.cli_arming = self.create_client(CommandBool, f"{ns}/cmd/arming",
                                             callback_group=self._svc_group)
        self.cli_set_mode = self.create_client(SetMode, f"{ns}/set_mode",
                                               callback_group=self._svc_group)
        self.cli_takeoff = self.create_client(CommandTOL, f"{ns}/cmd/takeoff",
                                              callback_group=self._svc_group)
        self.cli_land = self.create_client(CommandTOL, f"{ns}/cmd/land",
                                           callback_group=self._svc_group)
        # "Fly here": MAV_CMD_DO_REPOSITION via COMMAND_INT (ArduPilot guided goto).
        self.cli_command_int = self.create_client(CommandInt, f"{ns}/cmd/command_int",
                                                  callback_group=self._svc_group)
        # COMMAND_LONG, used for MAV_CMD_DO_CHANGE_SPEED (throttle-% speed control).
        self.cli_command = self.create_client(CommandLong, f"{ns}/cmd/command",
                                              callback_group=self._svc_group)

        # FC parameters. mavros' param plugin is a sub-node, so its services sit
        # one level down from the vehicle namespace, alongside mission/ and cmd/.
        # It keeps its own mirror of the FC's table (filled by a PARAM_REQUEST_LIST
        # at connect), which is what list/get read; ~/pull re-fetches it from the
        # aircraft and ~/set writes a single param back.
        self.cli_param_pull = self.create_client(ParamPull, f"{ns}/param/pull",
                                                 callback_group=self._svc_group)
        self.cli_param_list = self.create_client(ListParameters, f"{ns}/param/list_parameters",
                                                 callback_group=self._svc_group)
        self.cli_param_get = self.create_client(GetParameters, f"{ns}/param/get_parameters",
                                                callback_group=self._svc_group)
        self.cli_param_set = self.create_client(ParamSetV2, f"{ns}/param/set",
                                                callback_group=self._svc_group)

        # Action clients (behavior / chase / navigate / kamikaze).
        self._act_group = ReentrantCallbackGroup()
        self.act_behavior = ActionClient(self, Command, ACTION_BEHAVIOR, callback_group=self._act_group)
        self.act_chase = ActionClient(self, StartChase, ACTION_CHASE, callback_group=self._act_group)
        self.act_kamikaze = ActionClient(self, StartKamikaze, ACTION_KAMIKAZE, callback_group=self._act_group)
        # Direct clients to each action server's cancel service. The Cancel button
        # uses these to cancel ALL goals on a server even when this backend holds
        # no handle for the goal — e.g. the backend was restarted mid-chase, or a
        # behavior tree (Fighter) issued start_chase itself. Without this, cancel
        # only stops goals this process started and tracked.
        self._cancel_clients = {
            name: self.create_client(CancelGoal, f"{name}/_action/cancel_goal",
                                     callback_group=self._act_group)
            for name in (ACTION_BEHAVIOR, ACTION_CHASE, ACTION_KAMIKAZE)
        }
        self.cli_kamikaze_params = self.create_client(
            SetParameters, f"/{KAMIKAZE_NODE}/set_parameters",
            callback_group=self._svc_group)
        # Zeroes mripat's accumulated 4 s lock progress so a streak started on the
        # wrong target does not ripen into a false lock. Relayed via chase_node —
        # see LOCK_RESET_SERVICE for why it is not called on mripat directly.
        self.cli_lock_reset = self.create_client(
            Trigger, LOCK_RESET_SERVICE, callback_group=self._svc_group)

        # Actions tracked per name so independent servers (a running behavior +
        # a chase goal) coexist instead of blocking each other.
        self._action_lock = threading.Lock()
        self._actions: dict[str, dict] = {}
        # Monotonic token stamped on each goal so a stale result/feedback callback
        # (e.g. from a preempted goal) can't clobber a newer goal in the same slot.
        self._action_seq = 0

        # Autoland revert: latched once the aircraft reaches a generated approach
        # while armed, acted on when it disarms. See _autoland_watch().
        self._autoland_reached = False
        self._autoland_restoring = False

        # --- competition-server feeds, via ROS ---
        # These used to be polled over HTTP by server_client.py. They cannot be:
        # adversary positions come back ONLY in the telemetry POST response, and
        # only server_comm may send that (one IP per team, 2 Hz cap). The
        # endpoints the GCS polled — /api/combined_telemetry, /api/jamming_area,
        # /api/qr_coordinate — do not exist on the real server at all.
        gece_ns = "/" + config.prefix
        self.create_subscription(WaypointArray, f"{gece_ns}/jamming_area",
                                 self._on_jamming, 10)
        self.create_subscription(TelemetryList,
                                 f"{gece_ns}/adversary_telemetry_list",
                                 self._on_adversaries, 10)
        # Latched by server_comm, so a late-starting GCS gets the QR immediately.
        self.create_subscription(GeceWaypoint, f"{gece_ns}/kamikaze_coordinate",
                                 self._on_qr, _LATCHED)
        # server_comm's own round trip to the referee server. Also latched.
        self.create_subscription(String, f"{gece_ns}/server_link",
                                 self._on_server_link, _LATCHED)

        # ~5 Hz telemetry push to the web layer.
        self.create_timer(0.2, self._push_telemetry)
        self.get_logger().info(f"menara node up; watching mavros namespace {ns}")

    def _call(self, client, req, timeout: float):
        """Call a service and block the *calling* thread until the response
        arrives (the executor thread completes the future). Raises TimeoutError
        on unavailability or timeout — the API layer maps that to HTTP 504."""
        if not client.wait_for_service(timeout_sec=1.0):
            raise TimeoutError(f"service {client.srv_name} unavailable")
        future = client.call_async(req)
        done = threading.Event()
        future.add_done_callback(lambda _f: done.set())
        if not done.wait(timeout):
            raise TimeoutError(f"service {client.srv_name} timed out after {timeout}s")
        return future.result()

    # --- mission service wrappers ---
    def mission_json(self) -> dict:
        with self._lock:
            wps = self._waypoints
        if wps is None:
            return {"current_seq": 0, "waypoints": []}
        return {
            "current_seq": int(wps.current_seq),
            "waypoints": [missions.wp_to_dict(w) for w in wps.waypoints],
        }

    def mission_pull(self, timeout: float = 8.0) -> dict:
        res = self._call(self.cli_pull, WaypointPull.Request(), timeout)
        return {"success": bool(res.success), "wp_received": int(res.wp_received)}

    def mission_push(self, waypoints: list, start_index: int = 0, timeout: float = 10.0) -> dict:
        req = WaypointPush.Request()
        req.start_index = int(start_index)
        req.waypoints = [missions.dict_to_wp(Waypoint, d) for d in waypoints]
        res = self._call(self.cli_push, req, timeout)
        return {"success": bool(res.success), "wp_transfered": int(res.wp_transfered)}

    def mission_clear(self, timeout: float = 5.0) -> dict:
        res = self._call(self.cli_clear, WaypointClear.Request(), timeout)
        return {"success": bool(res.success)}

    def mission_set_current(self, seq: int, timeout: float = 5.0) -> dict:
        req = WaypointSetCurrent.Request()
        req.wp_seq = int(seq)
        res = self._call(self.cli_set_current, req, timeout)
        return {"success": bool(res.success)}

    # --- geofence service wrappers ---
    # Reads come from the latched topic, not a service call: mavros keeps its
    # mirror of the fence current, so only an explicit "Read" needs the pull.
    def geofence_json(self) -> dict:
        with self._lock:
            fences = self._fences
        items = list(fences.waypoints) if fences is not None else []
        return {"shapes": geofence.items_to_shapes(items), "count": len(items)}

    def geofence_pull(self, timeout: float = 30.0) -> dict:
        # 30 s: the fence protocol shares the mission plugin's 25 s transfer
        # timeout, so a shorter deadline here would report failure while mavros
        # was still legitimately retrying.
        res = self._call(self.cli_fence_pull, WaypointPull.Request(), timeout)
        return {"success": bool(res.success), "wp_received": int(res.wp_received)}

    def geofence_push(self, items: list, timeout: float = 30.0) -> dict:
        req = WaypointPush.Request()
        req.start_index = 0     # fences are whole-list only
        req.waypoints = [missions.dict_to_wp(Waypoint, d) for d in items]
        res = self._call(self.cli_fence_push, req, timeout)
        return {"success": bool(res.success), "wp_transfered": int(res.wp_transfered)}

    def geofence_clear(self, timeout: float = 10.0) -> dict:
        res = self._call(self.cli_fence_clear, WaypointClear.Request(), timeout)
        return {"success": bool(res.success)}

    # --- FC parameter wrappers ---
    # Reading is two calls: list_parameters for the names the plugin mirrors,
    # then get_parameters for their values. Names are fetched in chunks so a
    # ~1400-param aircraft doesn't ride in one oversized service request.
    _PARAM_CHUNK = 400

    def param_list(self, timeout: float = 15.0) -> list[dict]:
        names_res = self._call(self.cli_param_list, ListParameters.Request(), timeout)
        names = sorted(names_res.result.names)
        out: list[dict] = []
        for start in range(0, len(names), self._PARAM_CHUNK):
            chunk = names[start:start + self._PARAM_CHUNK]
            req = GetParameters.Request()
            req.names = chunk
            res = self._call(self.cli_param_get, req, timeout)
            for name, value in zip(chunk, res.values):
                out.append({"name": name, **_param_value_json(value)})
        return out

    def param_pull(self, force: bool = True, timeout: float = 100.0) -> dict:
        """Re-fetch the whole table from the aircraft. Slow (a full
        PARAM_REQUEST_LIST over the FC link), hence the long default timeout.

        Kept just under the zenoh bridge's 120 s allowance for this service
        (config/zenoh/*.json5), so a genuinely stuck pull surfaces here as a
        readable timeout rather than as the bridge dropping the query."""
        req = ParamPull.Request()
        req.force_pull = bool(force)
        res = self._call(self.cli_param_pull, req, timeout)
        return {"success": bool(res.success), "param_received": int(res.param_received)}

    def param_set(self, name: str, value: float, timeout: float = 5.0) -> dict:
        """Write one parameter, sending it as the type the FC already holds it as.

        The type is read back rather than inferred from the value: writing 1.0 to
        an int param as a double, or 2.5 to a float param as an int, is how a
        param write silently lands on the wrong number.
        """
        get_req = GetParameters.Request()
        get_req.names = [name]
        current = self._call(self.cli_param_get, get_req, timeout)
        if not current.values or current.values[0].type == ParameterType.PARAMETER_NOT_SET:
            raise ValueError(f"unknown parameter '{name}'")
        ptype = current.values[0].type

        req = ParamSetV2.Request()
        req.force_set = False
        req.param_id = str(name)
        if ptype == ParameterType.PARAMETER_INTEGER:
            req.value = ParameterValue(type=ParameterType.PARAMETER_INTEGER,
                                       integer_value=int(round(float(value))))
        elif ptype == ParameterType.PARAMETER_BOOL:
            req.value = ParameterValue(type=ParameterType.PARAMETER_BOOL,
                                       bool_value=bool(value))
        else:
            req.value = ParameterValue(type=ParameterType.PARAMETER_DOUBLE,
                                       double_value=float(value))
        res = self._call(self.cli_param_set, req, timeout)
        return {"name": name, "success": bool(res.success), **_param_value_json(res.value)}

    # --- vehicle command / mode wrappers ---
    def set_arming(self, arm: bool, timeout: float = 5.0) -> dict:
        req = CommandBool.Request()
        req.value = bool(arm)
        res = self._call(self.cli_arming, req, timeout)
        return {"success": bool(res.success), "result": int(res.result)}

    def set_mode(self, mode: str, timeout: float = 5.0) -> dict:
        req = SetMode.Request()
        req.base_mode = 0
        req.custom_mode = str(mode)  # ArduPilot mode name, e.g. GUIDED, AUTO, RTL
        res = self._call(self.cli_set_mode, req, timeout)
        return {"mode_sent": bool(res.mode_sent)}

    def takeoff(self, altitude: float, min_pitch: float = 0.0, yaw: float = 0.0,
                lat: float = 0.0, lon: float = 0.0, timeout: float = 5.0) -> dict:
        req = CommandTOL.Request()
        req.min_pitch = float(min_pitch)
        req.yaw = float(yaw)
        req.latitude = float(lat)
        req.longitude = float(lon)
        req.altitude = float(altitude)
        res = self._call(self.cli_takeoff, req, timeout)
        return {"success": bool(res.success), "result": int(res.result)}

    def land(self, lat: float = 0.0, lon: float = 0.0, altitude: float = 0.0,
             yaw: float = 0.0, timeout: float = 5.0) -> dict:
        req = CommandTOL.Request()
        req.min_pitch = 0.0
        req.yaw = float(yaw)
        req.latitude = float(lat)
        req.longitude = float(lon)
        req.altitude = float(altitude)
        res = self._call(self.cli_land, req, timeout)
        return {"success": bool(res.success), "result": int(res.result)}

    # --- action management (behavior / chase / navigate / kamikaze) ---
    def _wait_future(self, future, timeout: float):
        done = threading.Event()
        future.add_done_callback(lambda _f: done.set())
        if not done.wait(timeout):
            raise TimeoutError("timed out waiting for action response")
        return future.result()

    def _emit_action(self, name: str, state: str, **extra) -> None:
        payload = {"name": name, "state": state}
        payload.update(extra)
        self._emit({"type": "action", "data": payload})

    def action_status(self) -> dict:
        with self._action_lock:
            actions = [{"name": a["name"], "state": a["state"], "feedback": a.get("feedback")}
                       for a in self._actions.values()]
        return {"active": bool(actions), "actions": actions}

    def _start_action(self, name, client, goal_msg, fb_extractor, res_extractor,
                      accept_timeout: float = 6.0) -> dict:
        # Only re-starting the *same* action while it's still pending is blocked;
        # different actions run concurrently.
        with self._action_lock:
            ca = self._actions.get(name)
            if ca is not None and ca["state"] in ("sending", "accepted"):
                raise RuntimeError(
                    f"action '{name}' already running; cancel it first")
        if not client.wait_for_server(timeout_sec=2.0):
            raise TimeoutError(f"action server '{name}' unavailable")

        with self._action_lock:
            self._action_seq += 1
            token = self._action_seq
            self._actions[name] = {"name": name, "state": "sending", "handle": None,
                                   "feedback": None, "token": token}
        self._emit_action(name, "sending")

        send_future = client.send_goal_async(
            goal_msg, feedback_callback=lambda fb: self._on_action_feedback(name, token, fb, fb_extractor))
        goal_handle = self._wait_future(send_future, accept_timeout)

        if not goal_handle.accepted:
            with self._action_lock:
                if self._actions.get(name, {}).get("token") == token:
                    self._actions.pop(name, None)
            self._emit_action(name, "rejected")
            return {"accepted": False}

        with self._action_lock:
            # Only claim the slot if a newer goal hasn't already taken it.
            if self._actions.get(name, {}).get("token") == token:
                self._actions[name] = {"name": name, "state": "accepted",
                                       "handle": goal_handle, "feedback": None, "token": token}
        self._emit_action(name, "accepted")

        result_future = goal_handle.get_result_async()
        result_future.add_done_callback(lambda f: self._on_action_result(name, token, f, res_extractor))
        return {"accepted": True}

    def _slot_is(self, name, token) -> bool:
        """True if the tracked goal in `name`'s slot is still this token — i.e. a
        newer goal hasn't superseded it. Caller must hold _action_lock."""
        a = self._actions.get(name)
        return a is not None and a.get("token") == token

    def _on_action_feedback(self, name, token, fb_wrapper, extractor) -> None:
        try:
            data = extractor(fb_wrapper.feedback)
        except Exception as exc:
            self.get_logger().warn(f"feedback extract error: {exc}")
            return
        with self._action_lock:
            if not self._slot_is(name, token):
                return  # stale: a newer goal owns this slot
            self._actions[name]["feedback"] = data
        self._emit_action(name, "feedback", feedback=data)

    def _on_action_result(self, name, token, future, extractor) -> None:
        try:
            result = future.result()
            state = _GOAL_STATUS.get(int(result.status), "finished")
            res_data = extractor(result.result)
        except Exception as exc:
            with self._action_lock:
                if not self._slot_is(name, token):
                    return
                self._actions.pop(name, None)
            self._emit_action(name, "error", error=str(exc))
            return
        with self._action_lock:
            if not self._slot_is(name, token):
                return  # superseded by a newer goal; don't clobber it
            self._actions.pop(name, None)
        self._emit_action(name, state, result=res_data)

    def cancel_action(self, name: Optional[str] = None) -> dict:
        """Cancel one named action, or every action when name is None (the UI's
        single Cancel button). Cancels both goals this backend is tracking AND —
        crucially — sends a "cancel all goals" request straight to each action
        server, so a chase/behavior that is running but untracked here (backend
        restarted, or issued by a behavior tree) is still stopped."""
        with self._action_lock:
            if name is not None:
                items = [self._actions[name]] if name in self._actions else []
            else:
                items = list(self._actions.values())
        targets = [name] if name is not None else list(self._cancel_clients.keys())

        canceled: list[str] = []
        # 1) Cancel goals we hold a handle for (immediate, cleans up local state).
        for a in items:
            handle = a.get("handle")
            if handle is not None:
                handle.cancel_goal_async()
                self._emit_action(a["name"], "canceling")
                canceled.append(a["name"])

        # 2) Tell each target server to cancel ALL its goals. A default-constructed
        #    CancelGoal request (zero goal_id + zero stamp) means "cancel all".
        for tname in targets:
            client = self._cancel_clients.get(tname)
            if client is None:
                continue
            try:
                if not client.wait_for_service(timeout_sec=1.0):
                    continue
                res = self._call(client, CancelGoal.Request(), 3.0)
                if res is not None and len(res.goals_canceling) > 0:
                    if tname not in canceled:
                        self._emit_action(tname, "canceling")
                        canceled.append(tname)
            except Exception as exc:
                self.get_logger().warn(f"cancel-all on '{tname}' failed: {exc}")

        if not canceled:
            return {"canceled": False, "reason": "no active action"}
        return {"canceled": True, "names": canceled}

    def _preempt(self, name: str, timeout: float = 3.0) -> None:
        """Cancel a running same-named goal and wait for it to clear so a new goal
        can take its place — used to let a button swap behaviors instantly instead
        of erroring with "already running; cancel it first". If the action server
        doesn't confirm the cancel within `timeout`, we drop our local tracking
        anyway so the new goal isn't blocked (the fresh goal supersedes the stale
        one server-side)."""
        with self._action_lock:
            ca = self._actions.get(name)
            handle = ca.get("handle") if ca else None
        if ca is None:
            return
        if handle is not None:
            try:
                handle.cancel_goal_async()
            except Exception as exc:
                self.get_logger().warn(f"preempt cancel on '{name}' failed: {exc}")
        self._emit_action(name, "canceling")
        # The result callback (_on_action_result) pops the entry once the goal
        # reaches a terminal state; poll for that, then force-clear on timeout.
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            with self._action_lock:
                if name not in self._actions:
                    return
            time.sleep(0.05)
        with self._action_lock:
            self._actions.pop(name, None)

    def _make_exclusive(self, keep: str) -> None:
        """Stop every mission action EXCEPT `keep`.

        execute_behavior, start_chase and start_kamikaze all command the same
        aircraft, but they live on different servers, so `_preempt` — which only
        cancels a goal of the SAME name — never saw across them. Pressing
        Kamikaze and then Chase left kamikaze_node holding the mission in AUTO
        while chase_node flew GUIDED, and the reverse left a dive running under a
        chase. Cancel-all is used rather than the tracked handle because the
        Fighter tree issues start_chase itself, so the backend often holds no
        handle for the goal it needs to stop.

        Called BEFORE the new goal is sent, so a behavior tree that starts its
        own chase moments later is unaffected.
        """
        for name in self._cancel_clients:
            if name == keep:
                continue
            client = self._cancel_clients[name]
            try:
                if not client.wait_for_service(timeout_sec=0.5):
                    continue
                res = self._call(client, CancelGoal.Request(), 2.0)
                if res is not None and len(res.goals_canceling) > 0:
                    self.get_logger().info(
                        f"starting '{keep}': canceled {len(res.goals_canceling)} "
                        f"goal(s) on '{name}'")
                    self._emit_action(name, "canceling")
            except Exception as exc:
                self.get_logger().warn(f"exclusive cancel on '{name}' failed: {exc}")
        with self._action_lock:
            for name in list(self._actions):
                if name != keep:
                    self._actions.pop(name, None)

    def set_kamikaze_heading(self, heading_deg: float, timeout: float = 5.0) -> dict:
        """Force the dive run-in heading (entry->QR compass bearing) on bacok's
        kamikaze node, or hand it back to the automatic jamming-aware search with
        a negative value. Written immediately before the goal; the node re-reads
        this parameter at goal time rather than on its 5 s refresh timer, so the
        write cannot be raced by the start that follows it."""
        req = SetParameters.Request()
        req.parameters = [RclParameter(
            name=KAMIKAZE_HEADING_PARAM,
            value=ParameterValue(type=ParameterType.PARAMETER_DOUBLE,
                                 double_value=float(heading_deg)))]
        res = self._call(self.cli_kamikaze_params, req, timeout)
        ok = bool(res.results and res.results[0].successful)
        return {"success": ok, "heading_deg": float(heading_deg),
                "reason": (res.results[0].reason if res.results else "no result")}

    def reset_lock(self, timeout: float = 5.0) -> dict:
        """Zero mripat's 4 s lock timer. The accumulated streak is discarded and
        the next valid frame starts a fresh one — used when the timer is ripening
        on the wrong target, or after a lock the operator wants to re-run.

        Success here means chase_node relayed the reset, not that mripat applied
        it: the relay is one-way (see LOCK_RESET_SERVICE). The operator confirms
        on the video HUD, where the lock timer visibly drops to zero."""
        res = self._call(self.cli_lock_reset, Trigger.Request(), timeout)
        return {"success": bool(res.success), "message": res.message}

    def start_behavior(self, command: str, approach_heading_deg: Optional[float] = None,
                       target_team_number: int = 0) -> dict:
        if command not in ("fighter", "kamikaze"):
            raise ValueError("command must be 'fighter' or 'kamikaze'")
        # Fighter needs a target. biti rejects team 0, but catching it here gives
        # the operator a readable error instead of a bare "goal rejected".
        if command == "fighter" and int(target_team_number) <= 0:
            raise ValueError("fighter needs a target_team_number")
        # The run-in heading is set BEFORE the goal, and always when starting
        # kamikaze — passing None writes -1 (auto) so a heading chosen for an
        # earlier dive can never silently steer this one.
        if command == "kamikaze":
            self.set_kamikaze_heading(-1.0 if approach_heading_deg is None
                                      else float(approach_heading_deg))
        # Fighter and Kamikaze are the same action (execute_behavior) with a
        # different command, so switching between them must preempt the running
        # one first — the dashboard buttons should swap instantly. A bare Chase
        # started from the button lives on another server, so stop that too.
        self._make_exclusive(ACTION_BEHAVIOR)
        self._preempt(ACTION_BEHAVIOR)
        goal = Command.Goal()
        goal.command = command
        goal.target_team_number = int(target_team_number)
        return self._start_action(
            ACTION_BEHAVIOR, self.act_behavior, goal,
            lambda fb: {"status": fb.status},
            lambda res: {"success": bool(res.success), "message": res.message})

    def start_chase(self, target_team_number: int) -> dict:
        # Preempt any chase we're still tracking so a re-press swaps target
        # instantly and a slot left dangling by a slow/never-arriving cancel
        # result can't wedge on "already running; cancel it first". Also stop a
        # running Fighter/Kamikaze behavior: a bare chase under a dive fought
        # kamikaze_node for the same aircraft.
        self._make_exclusive(ACTION_CHASE)
        self._preempt(ACTION_CHASE)
        goal = StartChase.Goal()
        goal.target_team_number = int(target_team_number)
        return self._start_action(
            ACTION_CHASE, self.act_chase, goal,
            lambda fb: {"distance_to_target_m": round(fb.distance_to_target_m, 1),
                        "bearing_to_target_deg": round(fb.bearing_to_target_deg, 1)},
            lambda res: {"success": bool(res.success), "message": res.message})

    # MAV_FRAME_GLOBAL_RELATIVE_ALT_INT / MAV_CMD_DO_REPOSITION / DO_CHANGE_SPEED.
    _FRAME_GLOBAL_REL_ALT_INT = 6
    _MAV_CMD_DO_REPOSITION = 192
    _MAV_CMD_DO_CHANGE_SPEED = 178

    def goto_reposition(self, lat: float, lon: float, alt: float,
                        throttle: float = -1.0, groundspeed: float = -1.0,
                        timeout: float = 5.0, override: bool = False) -> dict:
        """"Fly here": send the plane to (lat, lon, alt) in GUIDED via
        MAV_CMD_DO_REPOSITION (COMMAND_INT). This is ArduPilot's "fly to here" —
        it commands the FCU directly (unlike the demo NavigateToCoordinate action,
        which never touches mavros).

        If `throttle` is > 0, a follow-up MAV_CMD_DO_CHANGE_SPEED sets the cruise
        throttle to that percentage so the plane's speed is driven by throttle
        rather than the default airspeed target (see set_throttle_pct).

        `override` is the map-click path: the operator is steering the plane off a
        border or out of a jamming zone, so a running chase/behavior is stopped
        first instead of the goto being refused. Cancel-all is used rather than
        the tracked handles because the Fighter tree issues start_chase itself,
        so `self._actions` can be empty while a chase is very much running."""
        # bacok streams DO_REPOSITION at ~3.6 Hz while a behavior is active; a
        # one-shot goto is overwritten within ~0.3 s. Refuse rather than lie —
        # unless the caller asked to override, in which case stop it first.
        if override:
            self.cancel_action()
        else:
            with self._action_lock:
                running = list(self._actions.keys())
            if running:
                raise RuntimeError(
                    f"a behavior is running ({', '.join(running)}); cancel it before "
                    "using Fly here, or it will be overwritten in ~0.3 s")
        req = CommandInt.Request()
        req.broadcast = False
        req.frame = self._FRAME_GLOBAL_REL_ALT_INT
        req.command = self._MAV_CMD_DO_REPOSITION
        req.current = 0
        req.autocontinue = 0
        req.param1 = float(groundspeed)   # ground speed (m/s); -1 = keep current
        req.param2 = 1.0                  # MAV_DO_REPOSITION_FLAGS: bit0 = switch to guided
        req.param3 = 0.0                  # loiter radius (0 = default)
        req.param4 = float("nan")         # yaw (NaN = default)
        req.x = int(round(float(lat) * 1e7))
        req.y = int(round(float(lon) * 1e7))
        req.z = float(alt)
        res = self._call(self.cli_command_int, req, timeout)
        out = {"success": bool(res.success), "lat": float(lat), "lon": float(lon),
               "alt": float(alt)}
        # Optional throttle-% speed control, applied after the goto so the plane is
        # already switching to GUIDED when the throttle change lands.
        if throttle is not None and float(throttle) > 0:
            out["throttle_pct"] = float(throttle)
            out["throttle_set"] = self.set_throttle_pct(float(throttle), timeout)
        return out

    def set_throttle_pct(self, throttle_pct: float, timeout: float = 5.0) -> bool:
        """Set the cruise throttle to a percentage via MAV_CMD_DO_CHANGE_SPEED
        (COMMAND_LONG). ArduPlane's do_change_speed sets throttle_cruise
        (TRIM_THROTTLE) at runtime when param3 is in (0, 100]. We use speed type
        Airspeed with speed=-1 so the airspeed branch is skipped (out of range)
        and only the throttle field is applied. Runtime-only (not saved to
        params), so it reverts on reboot."""
        req = CommandLong.Request()
        req.broadcast = False
        req.command = self._MAV_CMD_DO_CHANGE_SPEED
        req.confirmation = 0
        req.param1 = 0.0                          # speed type: 0 = Airspeed
        req.param2 = -1.0                         # speed (m/s): -1 = no airspeed change
        req.param3 = float(max(0.0, min(100.0, throttle_pct)))  # throttle %
        req.param4 = 0.0
        req.param5 = 0.0
        req.param6 = 0.0
        req.param7 = 0.0
        res = self._call(self.cli_command, req, timeout)
        return bool(res.success)

    def start_kamikaze(self, lat: float, lon: float, alt: float = 0.0) -> dict:
        # Same instant-swap / anti-wedge preempt as chase (see start_chase).
        self._preempt(ACTION_KAMIKAZE)
        goal = StartKamikaze.Goal()
        goal.coordinate = GeoPoint(latitude=float(lat), longitude=float(lon), altitude=float(alt))
        return self._start_action(
            ACTION_KAMIKAZE, self.act_kamikaze, goal,
            lambda fb: {"distance_to_target_m": round(fb.distance_to_target_m, 1),
                        "bearing_to_target_deg": round(fb.bearing_to_target_deg, 1)},
            lambda res: {"success": bool(res.success), "qr_message": res.qr_message,
                         "track_start": _stamp_to_sec(res.track_start),
                         "track_end": _stamp_to_sec(res.track_end)})

    def set_event_sink(self, sink: EventSink) -> None:
        self._event_sink = sink

    # --- subscription callbacks (ROS executor thread) ---
    def _touch(self):
        self._last_telemetry_stamp = time.time()

    def _on_rc_out(self, msg: RCOut):
        with self._lock:
            self._rc_out = msg
            self._touch()

    def _on_state(self, msg: State):
        with self._lock:
            self._state = msg
            self._touch()

    def _on_navsat(self, msg: NavSatFix):
        with self._lock:
            self._navsat = msg
            self._touch()

    def _on_rel_alt(self, msg: Float64):
        with self._lock:
            self._rel_alt = float(msg.data)

    def _on_heading(self, msg: Float64):
        with self._lock:
            self._heading = float(msg.data)

    def _on_vfr(self, msg: VfrHud):
        with self._lock:
            self._vfr = msg

    def _on_battery(self, msg: BatteryState):
        with self._lock:
            self._battery = msg

    def _on_home(self, msg: HomePosition):
        with self._lock:
            self._home = msg

    def _on_waypoints(self, msg: WaypointList):
        with self._lock:
            self._waypoints = msg
        self._emit({"type": "mission", "data": self._mission_dict(msg)})

    def _on_fences(self, msg: WaypointList):
        with self._lock:
            self._fences = msg
        # The whole fence rides the event, not just a count: it is small (a
        # handful of shapes), it changes rarely, and the map needs the geometry
        # to draw anything at all.
        self._emit({"type": "geofence", "data": self.geofence_json()})

    # --- competition-server feeds (from server_comm, not HTTP) ---

    def _on_jamming(self, msg: WaypointArray):
        # Wire name is HSS (air defence); the GCS vocabulary is "jamming".
        areas = [{"id": int(w.id), "lat": float(w.latitude),
                  "lon": float(w.longitude), "radius": float(w.radius)}
                 for w in msg.waypoints]
        self._emit({"type": "server", "data": {"kind": "jamming", "areas": areas}})

    def _on_qr(self, msg: GeceWaypoint):
        qr = None
        if msg.latitude or msg.longitude:
            qr = {"lat": float(msg.latitude), "lon": float(msg.longitude)}
        self._emit({"type": "server", "data": {"kind": "qr", "qr": qr}})

    def _on_server_link(self, msg: String):
        # server_comm times a GET to the referee server from the plane. That is
        # the hop the judged packets take; this backend's own ping to the server
        # only measures the ground network, so the dashboard prefers this one.
        try:
            d = json.loads(msg.data)
        except ValueError:
            self.get_logger().warn(f"unparseable server_link: {msg.data[:80]}")
            return
        self._emit({"type": "server", "data": {
            "kind": "plane_link",
            "ok": bool(d.get("ok")),
            "latency_ms": d.get("latency_ms"),
            "url": d.get("url"),
            "error": d.get("error"),
        }})

    def _on_adversaries(self, msg: TelemetryList):
        # EVERY contact is forwarded, including stale ones, with its age. The
        # chase planner filters on staleness because flying at a 6-hour-old fix
        # (or at 0,0) is dangerous — but blanking a contact on the operator's map
        # is worse than showing it greyed out, so the filtering decision belongs
        # to the display, not to this bridge.
        adversaries = [{
            "team": int(t.team_number),
            "lat": float(t.position.latitude),
            "lon": float(t.position.longitude),
            "alt": float(t.position.altitude),
            "yaw": float(t.orientation.yaw),
            "speed": float(t.speed),
            "locking": False,          # peers do not report their lock state
            "age_ms": int(t.time_difference),
        } for t in msg.telemetries]
        self._emit({"type": "server",
                    "data": {"kind": "adversaries", "list": adversaries}})

    def _on_planned_path(self, msg: GeoPath):
        # An empty path means "clear" (chase disengaged or ended) — the frontend
        # drops the line when points is empty.
        points = [[p.pose.position.latitude, p.pose.position.longitude]
                  for p in msg.poses]
        self._emit({"type": "path", "data": {"points": points}})

    def _on_kamikaze_status(self, msg: KamikazeStatus):
        # mripat publishes this per frame (~tens of Hz) while diving. Rate-limit
        # the event stream to ~5 Hz, but always emit immediately on a flag
        # transition (detected/in_hit_area/decoded) so the operator never misses
        # the moment the QR enters the hit area or is read.
        with self._lock:
            prev = self._kamikaze_status
            self._kamikaze_status = msg
        changed = (prev is None
                   or prev.detected != msg.detected
                   or prev.in_hit_area != msg.in_hit_area
                   or prev.decoded != msg.decoded)
        now = time.time()
        if changed or (now - self._kamikaze_emit_stamp) >= 0.2:
            self._kamikaze_emit_stamp = now
            self._emit({"type": "kamikaze", "data": self._kamikaze_dict(msg)})

    @staticmethod
    def _kamikaze_dict(msg: Optional[KamikazeStatus]) -> Optional[dict]:
        if msg is None:
            return None
        return {
            "detected": bool(msg.detected),
            "in_hit_area": bool(msg.in_hit_area),
            "decoded": bool(msg.decoded),
            "qr_text": msg.qr_text,
            "error_x": round(msg.error_x, 3),
            "error_y": round(msg.error_y, 3),
            "frame_width": int(msg.frame_width),
            "frame_height": int(msg.frame_height),
            "stamp": time.time(),
        }

    def _on_statustext(self, msg: StatusText):
        self._emit({
            "type": "statustext",
            "severity": int(msg.severity),
            "level": _STATUSTEXT_LABELS.get(int(msg.severity), "info"),
            "text": msg.text,
            "stamp": time.time(),
        })

    # --- snapshot / events ---
    def _emit(self, event: dict) -> None:
        sink = self._event_sink
        if sink is not None:
            try:
                sink(event)
            except Exception as exc:  # never let a bad sink kill a ROS callback
                self.get_logger().warn(f"event sink error: {exc}")

    def _push_telemetry(self):
        self._emit({"type": "telemetry", "data": self.status()})
        self._autoland_watch()

    # --- autoland revert ------------------------------------------------------
    def _autoland_watch(self) -> None:
        """Once a generated autoland approach has been flown and the aircraft is
        down, put the mission back the way it was by stripping the appended tail.

        Deliberately gated on DISARM: rewriting the mission while the aircraft is
        still flying the approach in AUTO is the one moment this must never
        happen. The latch also requires having actually reached the approach, so
        pushing a landing and then disarming on the ramp does not silently undo
        it.
        """
        with self._lock:
            wps, state = self._waypoints, self._state
        if wps is None or state is None:
            return

        items = list(wps.waypoints)
        if not missions.ends_with_generated_approach(items):
            # No tail: already reverted, or never placed. Disarm the latch so a
            # later approach starts from a clean slate.
            self._autoland_reached = False
            return

        approach_start = len(items) - missions.AUTOLAND_LENGTH
        if state.armed:
            if int(wps.current_seq) >= approach_start:
                self._autoland_reached = True
            return

        if self._autoland_reached and not self._autoland_restoring:
            self._autoland_restoring = True
            # Off the executor thread: _call() blocks until the executor
            # completes the future, which would deadlock inside a timer callback.
            threading.Thread(target=self._restore_after_autoland, daemon=True,
                             name="autoland-restore").start()

    def _restore_after_autoland(self) -> None:
        try:
            with self._lock:
                wps = self._waypoints
            items = list(wps.waypoints) if wps is not None else []
            # Re-check on this thread: the mission may have changed since the
            # watcher decided, and stripping the wrong six items is destructive.
            if not missions.ends_with_generated_approach(items):
                return
            base = items[:-missions.AUTOLAND_LENGTH]
            if base:
                res = self.mission_push([missions.wp_to_dict(w) for w in base])
                ok = bool(res.get("success"))
            else:
                # The approach was the whole mission; "original" was empty.
                ok = bool(self.mission_clear().get("success"))
            text = (f"Autoland done: mission reverted to {len(base)} items"
                    if ok else "Autoland done: mission revert FAILED")
            self.get_logger().info(text) if ok else self.get_logger().error(text)
            self._emit({"type": "statustext", "severity": 6 if ok else 3,
                        "level": "info" if ok else "error",
                        "text": text, "stamp": time.time()})
        except Exception as exc:                     # noqa: BLE001 — never kill the thread
            self.get_logger().error(f"autoland revert failed: {exc}")
        finally:
            self._autoland_reached = False
            self._autoland_restoring = False

    @staticmethod
    def _mission_dict(msg: Optional[WaypointList]) -> dict:
        if msg is None:
            return {"current_seq": 0, "count": 0}
        return {"current_seq": int(msg.current_seq), "count": len(msg.waypoints)}

    def status(self) -> dict:
        """Curated telemetry snapshot — the only vehicle data the GCS consumes."""
        with self._lock:
            st, nav, vfr, bat, home, wps = (
                self._state, self._navsat, self._vfr, self._battery,
                self._home, self._waypoints)
            rel_alt, heading, last = self._rel_alt, self._heading, self._last_telemetry_stamp
            kamikaze = self._kamikaze_status
            rc_out = self._rc_out

        now = time.time()
        position = None
        gps = None
        if nav is not None:
            gps = {"fix_type": int(nav.status.status), "service": int(nav.status.service)}
        # A GPS with no fix does not report "nothing" — mavros passes on lat/lon
        # 0/0, a real coordinate in the Gulf of Guinea. Reported as a position it
        # puts the aircraft marker, the trail and the map itself on Null Island,
        # where the satellite layer has no imagery ("Map data not yet available").
        # No fix means no position, so that is what the snapshot says; `gps`
        # above still carries the fix state for the UI to show.
        if nav is not None and _has_fix(nav):
            position = {
                "lat": nav.latitude,
                "lon": nav.longitude,
                "alt_amsl": nav.altitude,
                "rel_alt": rel_alt,
            }

        battery = None
        if bat is not None:
            pct = bat.percentage
            battery = {
                "voltage": round(bat.voltage, 2),
                "percentage": round(pct * 100.0, 1) if pct >= 0 else None,
                "current": round(bat.current, 2),
            }

        home_d = None
        if home is not None:
            home_d = {"lat": home.geo.latitude, "lon": home.geo.longitude, "alt": home.geo.altitude}

        return {
            "connected": bool(st.connected) if st else False,
            "armed": bool(st.armed) if st else False,
            "guided": bool(st.guided) if st else False,
            "mode": st.mode if st else "",
            "system_status": int(st.system_status) if st else 0,
            "position": position,
            "gps": gps,
            "heading": heading,
            "airspeed": round(vfr.airspeed, 2) if vfr else None,
            "groundspeed": round(vfr.groundspeed, 2) if vfr else None,
            "throttle": round(vfr.throttle, 3) if vfr else None,
            "climb": round(vfr.climb, 2) if vfr else None,
            "battery": battery,
            "home": home_d,
            "mission": self._mission_dict(wps),
            "kamikaze": self._kamikaze_dict(kamikaze),
            # Trailing zero channels are outputs the board does not drive; they
            # are kept rather than trimmed so a channel's index still matches its
            # SERVOn_ parameter number.
            "servo_output": [int(c) for c in rc_out.channels] if rc_out else None,
            "telemetry_age": round(now - last, 2) if last else None,
            "stamp": now,
        }
