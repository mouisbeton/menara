# menara — Session Handoff

Last updated: 2026-07-04. Web GCS for ws_miraksa (ArduPlane SITL/real + mavros,
ROS2 Humble). This doc tracks completed work + open items so the next session can
resume cold. Full original design: `src/menara/PLAN.md`. Deployment runbook:
`src/menara/RUN_GCS.md`.

> Build gotcha (applies throughout): menara's `setup.py` does **NOT** support
> `colcon build --symlink-install` (errors `option --editable not recognized`).
> Always plain `colcon build --packages-select menara`. If a symlink attempt left
> `build/menara` broken: `rm -rf build/menara install/menara` then rebuild.
> **Backend + bridge edits need a rebuild + menara restart; frontend hot-reloads.**
> bacok (C++) edits need `colcon build --packages-select bacok`.

---

## ✅ Completed

### 1. Camera pipeline (sim + real) — go2rtc
- **Source switch (RTSP ⇄ ROS topic)** in the dashboard ⚙. Topic mode (sim) makes
  menara auto-run the `ros_cam_to_rtsp` bridge; RTSP mode (real) registers the URL
  with go2rtc. Files: `camera.py`, `config.py`, `api.py`, `CameraSettings.tsx`
  (new), `CameraPanel.tsx`, `App.tsx`, `api/types.ts`, `api/client.ts`, `styles.css`.
- **Bridge fps/keyframes** — sim camera is ~0.75–2 Hz but the bridge told ffmpeg
  15 fps → MSE player spun forever. Fixed in `ros_cam_to_rtsp.py`:
  `-use_wallclock_as_timestamps 1 -vsync 0 -force_key_frames expr:gte(t,n_forced)`.
- **go2rtc panic fix** — go2rtc 1.9.14 rejects a push to an *undeclared* stream, and
  a self-referencing source panics (`index out of range` in `AddConsumer`). Fix:
  `config/go2rtc.sim.yaml` declares `cam` with an **EMPTY source**; `camera.py` no
  longer declares the self-loop via the API.
- **720p fit** — `styles.css` `.fly-camera .camera-frame` locked to `aspect-ratio: 16/9`.
- **"NO BACKEND" flicker** — StrictMode double-mount race; `api/client.ts` `stop()`
  now detaches socket handlers before `close()`.

### 2. Camera latency: force WebRTC/UDP  (this session)
- `CameraPanel.tsx` `streamUrl()` now appends **`&mode=webrtc`** to
  `stream.html?src=…`. go2rtc's player defaults to `webrtc,mse,hls` and silently
  falls back to **MSE (TCP over WebSocket)** when WebRTC doesn't connect — that
  fallback is the laggy path. Pinning `mode=webrtc` guarantees the WebRTC/UDP
  transport (SRTP on :8555) or a black frame (so you can *see* WebRTC is broken
  instead of being fooled by laggy MSE).
- **Tradeoff:** no MSE fallback. Over the real ZeroTier link this REQUIRES go2rtc to
  advertise a reachable ICE candidate — add to the plane's `config/go2rtc.yaml`:
  ```yaml
  webrtc:
    listen: ":8555"
    candidates: [ PLANE_ZT_IP:8555 ]
  ```
- Deleted the stray `config/go2rtc.ya` (truncated filename from the panic incident).
- **Key framing** (came up in Q&A): RTSP is only the *internal loopback* hop
  (camera → go2rtc, both on the plane). The air link is go2rtc→browser = WebRTC/UDP
  already. "Raw UDP" is NOT better than WebRTC over a lossy link — WebRTC *is* UDP +
  NACK/FEC/congestion-control. So there's nothing to "switch to UDP"; it's already
  optimal on the leg that matters. If you ever see RTSP crossing the air, the fix is
  to move go2rtc onto the plane, not to drop to raw UDP.

### 3. Deployment runbook — `RUN_GCS.md`  (this session)
New doc: full mini-PC + ground bring-up. Topology (ROS via zenoh bridge, video via
go2rtc/WebRTC, raw `/plane1/camera` DENIED over the link), one-time setup, bench/sim
mode, real-plane mode (plane-side: mavros + `control_nodes.launch.py` + `server_comm`
+ `plane_link.sh`; ground: `zenoh-bridge-ros2dds -c config/zenoh/ground.json5` +
menara), verification + troubleshooting tables. Placeholders: `GROUND_ZT_IP` in
`config/zenoh/plane.json5`, `PLANE_ZT_IP` in plane go2rtc + dashboard URL.
- ⚠️ Noted caveat: `bacok/run_vehicle.launch.py` currently starts **SITL**
  (`sim_vehicle.py`), so there's no ready real-FC launch — the runbook gives a raw
  `mavros_node … fcu_url:=…` command instead. **Offered but NOT built:** a proper
  `run_vehicle_real.launch.py`.

### 4. Dubins avoidance path on the GCS map  (this session)
Chase node publishes its Dubins avoidance path in lat/lon; the map draws a dashed
cyan line that clears on disengage/chase-end. Builds clean (bacok + menara + tsc).
- **bacok** — `chase.hpp`: `#include geographic_msgs/msg/geo_path.hpp` + member
  `planned_path_geo_pub_`. `chase_node.cpp`: `setup_publishers()` creates it on
  **`/chase/planned_path_geo`** (`geographic_msgs/GeoPath`); `publish_planned_path()`
  rewritten to publish **both** the local-ENU nav Path (RViz) and the GeoPath (GCS),
  **empty when no active path** (clears both). `execute_chase()` publishes every
  cycle (after `update_avoidance`) and on every exit (completion / cancel-invalid /
  no-adversary) with `active_path_.reset()`.
- **menara** — `ros_iface.py`: import `GeoPath`; subscribe global
  `/chase/planned_path_geo`; `_on_planned_path` emits `{"type":"path","data":
  {"points":[[lat,lon],…]}}` (empty = clear).
- **frontend** — `"path"` in `WsEvent` (`api/types.ts`); `plannedPath` in
  `state/store.ts`; new `components/PlannedPathLayer.tsx` (dashed cyan Polyline +
  endpoint CircleMarker); rendered in `MapView.tsx`.
- **Behaviour to know (asked about):** it's an **avoidance** path — only drawn while
  a chase is running AND jamming areas exist AND the straight line to the target
  would cross a circle (or the plane is inside one). A clear straight shot → no line.
  So it appears/disappears as geometry changes; that's by design, not a bug.
  - 🟡 **Offered, awaiting user:** make it *always* show the intended route during a
    chase (publish the straight plane→goal segment when disengaged, bending into the
    arc when avoiding) so the line is always visible and just curves when dodging.

### 5. Fly here: throttle-% speed control  (this session)
A **throttle %** input next to the Fly-here altitude field. When set (1–100), the
GUIDED goto is followed by `MAV_CMD_DO_CHANGE_SPEED` (throttle in param3); 0 = keep
current (no command sent). Verified against `~/ardupilot/ArduPlane/commands_logic.cpp:975`
— `do_change_speed` sets `throttle_cruise` (TRIM_THROTTLE) at runtime (`.set()`, not
saved → reverts on reboot) when param3 ∈ (0,100]. We send speed-type Airspeed with
speed=-1 so only the throttle field applies.
- Files: `ros_iface.py` (`CommandLong` client on `cmd/command`; `set_throttle_pct()`;
  `goto_reposition(… throttle …)`), `api.py` (`/api/actions/navigate` forwards
  `throttle`), `client.ts` (`navigate(…, throttle)`), `store.ts` (`flyHere.throttle`,
  default 0), `FlyHereLayer.tsx` (passes throttle on click), `BehaviorPanel.tsx` (input).
- 🟡 **Caveat to verify in SITL:** `throttle_cruise` is a TECS feed-forward; TECS
  still regulates airspeed, so throttle % *nudges* speed rather than pinning it. If
  a hard **airspeed** target is wanted instead, it's a one-line swap to param2.

### 6. Behavior "Cancel" fix  (this session)
Cancel used to do nothing if menara held no goal handle (`{"canceled":false,
"reason":"no active action"}`) — which happens when the backend restarted mid-chase
or the chase was started by the Fighter **behavior tree** (it calls `start_chase`
itself). `ros_iface.py` `cancel_action` now ALSO sends a **"cancel all goals"**
request (`action_msgs/srv/CancelGoal`, default all-zero req) directly to each action
server's `_action/cancel_goal` service (`start_chase`, `execute_behavior`,
`start_kamikaze`) — so a running-but-untracked goal is stopped. Chase node side was
always fine (accepts cancel `chase_node.cpp:750`, RTLs on loop exit).
- Note: Cancel now stops chase + fighter + kamikaze together (single "stop" button).
  If per-action cancel is wanted, wire the `name` arg to individual buttons.

---

## 🔜 Open / pending

1. **"Use the Dubins path for Fly here"** (from the original ask; DESIGN DECISION —
   confirm before building). Today Fly here = `goto_reposition()` →
   `MAV_CMD_DO_REPOSITION` (straight line, no avoidance). To avoid jamming it needs a
   node/loop that plans a Dubins path to the **static** clicked point and
   carrot-follows it in GUIDED — the chase node's `update_avoidance` + carrot loop but
   with a fixed goal. Planner (`ChasePathPlanner`) is already reusable; the missing
   piece is a driver. Recommended: a new bacok action that reuses `ChasePathPlanner` +
   `JammingAreas` + the carrot→`DO_REPOSITION` loop (factor that loop out of
   `chase_node.cpp` so both share it), publishing `/chase/planned_path_geo` so the
   same GCS layer shows it. **Open questions:** (a) new action vs extend chase;
   (b) keep the direct non-avoiding Fly here too, or replace it; (c) clicked point
   inside a jamming circle → `clamp_goal` holds at boundary (same as chase).
2. **Always-show planned route** (offered under §4) — awaiting yes/no.
3. **`run_vehicle_real.launch.py`** (offered under §3) — mavros against a real FC +
   behavior nodes, no SITL. Awaiting yes/no.
4. **Live SITL verification** still owed for: Dubins GCS path (§4), throttle-%
   behavior (§5), and Cancel (§6) — all build/static-check clean but weren't run in a
   live sim this session.

---

## Run commands (bench / sim, 3 terminals)
```bash
# 1. sim (SITL + gz + mavros + behavior nodes)
ros2 launch bacok single_sim.launch.py            # or multi_sim.launch.py
# 2. go2rtc (camera) — NOTE full config filename
cd ~/ws_miraksa && go2rtc -config src/menara/config/go2rtc.sim.yaml
# 3. menara backend (rebuild first if backend/bridge changed)
ros2 launch menara menara.launch.py prefix:=plane1 port:=8000
```
Dashboard ⚙ (sim): source "ROS topic (sim)", go2rtc `http://localhost:1984`, stream
`cam`, topic `/plane1/camera`. To see the Dubins path: publish a jamming circle
(`python3 src/bacok/test/smoke_jamming_pub.py`) then chase a target across it.

## Repo / process notes
- Branch: `main`. Assistant made **no git commits** this session (user commits).
- go2rtc install: single binary `/usr/local/bin/go2rtc`; kill strays with
  `pkill -x go2rtc`. Configs: `config/go2rtc.sim.yaml` (sim, empty `cam`),
  `config/go2rtc.example.yaml` (real camera, add `webrtc.candidates`).
- Bacok Dubins design/status: `src/bacok/dubins_avoidance_progress.md`.
