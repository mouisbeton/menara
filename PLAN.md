# menara — Web Ground Control Station for ws_miraksa

## Context

ws_miraksa is a fighter-UAV competition workspace (ArduPlane SITL + mavros, chase/kamikaze behaviors). Today the team flies with Mission Planner, but it can't talk to the ROS side: the behavior actions, the competition (referee) server, jamming areas, adversary telemetry. The goal is a web-based GCS — Mission Planner–style mission planning and vehicle control, but built on **mavros** and integrated with the **competition server API**, the existing **ROS actions** (fighter/kamikaze behavior, chase target team, navigate-to-coordinate), and a **live RTSP camera view**.

The plane carries a mini PC (companion computer) running ROS2 + mavros + the behavior nodes; the ground station talks to it **over the internet** (LTE on the plane side). Plain DDS does not survive that link, so a bridge carries the ROS graph across (see *Remote link*).

### Decisions already made (with user)
- **Location**: a ROS2 package **inside ws_miraksa** at `src/menara` — it must link against `biti`/`gece_es` action types and `mavros_msgs`, so colcon/rosdep integration is the natural fit (an external app would need rosbridge + hand-copied type definitions).
- **Name**: `menara` ("tower" — control tower, fits the bacok/mripat/bohoso naming theme).
- **Map**: Leaflet (react-leaflet) with OSM streets + Esri World Imagery satellite layer toggle. No API key.
- **Offline maps**: yes — backend tile-cache proxy + area prefetch command (Mission Planner–style prefetch).
- **Frontend**: React + TypeScript + Vite.
- **Backend**: single Python process combining an rclpy node and FastAPI (REST + WebSocket), which also serves the built frontend and **proxies the competition server** (required anyway: the dummy server's CORS only allows origin `http://localhost:3000` — `src/dummy_server/src/app.js:8` — so the browser can't call it directly; a proxy also makes the runtime-changeable server URL trivial).
- **Camera**: browsers cannot play RTSP natively → a **go2rtc** stream gateway on the mini PC ingests the RTSP feed and serves **WebRTC (MSE fallback)** to the browser for sub-second latency. ffmpeg→MJPEG kept as a documented fallback.
- **Plane↔ground link**: **ZeroTier** overlay network (already in use — stable virtual IPs, NAT traversal handled) + **`zenoh-bridge-ros2dds`** on each side as the ROS transport. Chosen over a custom gRPC wrapper: the bridge carries topics, **services, and actions** natively over one TCP connection with a bandwidth allowlist, so no protobuf mirrors of mavros/`gece_es`/`biti` types and no re-implementation of action goal/feedback/cancel semantics. Raw DDS over ZeroTier was rejected (chatty discovery, reliable-QoS retransmit storms on LTE loss).

## Existing interfaces to build on (verified in repo)

### Competition server API (dummy server live at `http://localhost:3000`, routes mounted at `/api/` — `src/dummy_server/src/routes.js`)
| Endpoint | Shape |
|---|---|
| `GET /api/jamming_area` | `[{id, latitude, longitude, radius}]` (radius in meters) |
| `GET /api/qr_coordinate` | `{qrLatitude, qrLongitude}` |
| `POST /api/send_telemetry_data` | body = team telemetry; **response = combined telemetry of all teams** |
| `GET /api/combined_telemetry` | array of `{team_number, uav_latitude, uav_longitude, uav_altitude, uav_orientation (yaw), uav_speed, ...}` (may contain `null` entries) |
| `GET /api/team_telemetry/:n`, `GET /api/servertime`, `POST /api/set_jamming_area`, `POST /api/set_qr_coordinate` | admin/test helpers |

`gece_es/gece_es/server_comm.py` already does the ROS-side bridging (posts telemetry, publishes `{prefix}/jamming_area`, `{prefix}/kamikaze_coordinate`, `{prefix}/adversary_telemetry_list`); note its `server_url` param is read once at startup, so the GCS does its own server fetching through the backend proxy (primary), with the ROS topics available as fallback display sources. Because zenoh bridges topics both ways, `server_comm` can run on **either** machine — whichever has referee-network access on competition day.

### ROS actions (the "take control" surface)
- `execute_behavior` — `biti/action/Command` `{string command}` → success/message, feedback `{string status}`. Only `"fighter"` and `"kamikaze"` accepted; loads the matching BT XML (`src/biti/src/main_fighter.cpp:76`). Cancelable.
- `start_chase` — `gece_es/action/StartChase` `{uint32 target_team_number}` → this is "change goal from team 1 to team 2" (server: `src/bacok/src/chase_node.cpp:459`).
- `control/navigate_to_coordinate` — `biti/action/NavigateToCoordinate` `{geographic_msgs/GeoPoseStamped}`, feedback includes distance remaining (`src/biti/src/navigate_to_pose_server.cpp`).
- (`gece_es/action/StartKamikaze` `{GeoPoint}` exists as an interface; wire a button for it too, target defaults to the QR coordinate.)

### mavros (namespace = launch arg `prefix`, default `plane1`; ArduPilot — `src/bacok/launch/run_vehicle.launch.py`, `src/bacok/config/apm_config.yaml`)
- Telemetry topics: `~/state`, `~/global_position/global|rel_alt|compass_hdg`, `~/vfr_hud`, `~/battery`, `~/home_position/home`, `~/statustext/recv`, `~/mission/waypoints`.
- Services (Mission Planner equivalents): `~/cmd/arming`, `~/cmd/takeoff`, `~/set_mode`, `~/mission/push`, `~/mission/pull`, `~/mission/clear`, `~/mission/set_current`.
- Sim home / default map center: `-7.6180182, 112.8460640`.
- Sim camera arrives as a ROS topic (`/{prefix}/camera` via ros_gz_bridge); a helper script republishes it as RTSP so the camera tab works in sim too.

## Architecture

```
PLANE (mini PC, LTE)                          GROUND (GCS PC)
├─ ArduPilot ── mavros (ns /plane1)           ├─ zenoh-bridge-ros2dds  ── listen tcp/<zt-ip>:7447
├─ bacok / biti / gece_es nodes               ├─ menara backend (one process)
├─ zenoh-bridge-ros2dds ── connects out ──────┤   ├─ rclpy node (background thread): sees bridged
│    (allowlist: telemetry topics, mavros     │   │   /plane1/mavros/* + actions as if local
│     services, the 4 actions; camera topic   │   ├─ FastAPI/uvicorn: REST, /ws push, static
│     and other bulk topics denied)           │   │   frontend, tile cache proxy
├─ go2rtc: camera RTSP → WebRTC/MSE ──────────┤   ├─ server client (httpx): competition server
│    (played by the browser over the tunnel)  │   │   proxy, runtime-changeable URL
└─ [server_comm — here or on ground]          │   └─ link monitor: ping + telemetry staleness
                                              └─ Browser (React+TS, Leaflet)  ← REST/WS :8000
        └────────── ZeroTier overlay ──────────────┘
```

- The two zenoh bridges peer directly over ZeroTier (plane dials the ground's ZeroTier IP; one TCP connection, no separate router daemon needed). The bridge config allowlist is the bandwidth valve for the LTE link.
- **menara's rclpy code is transport-agnostic**: on the bench (sim + GCS on one machine) it works against local DDS with no bridges running; at the field the same code sees the bridged graph. No code path differences.
- rclpy runs in a dedicated thread; events are handed to FastAPI's asyncio loop via `asyncio.run_coroutine_threadsafe` onto the WS broadcast queue.
- WebSocket `/ws` pushes: telemetry (~5 Hz), mission list changes, action status/feedback, `statustext`, server data (jamming/QR/adversaries), server/camera/**plane-link** health.
- Tile cache, competition-server polling, and frontend serving all live on the ground — nothing map- or referee-related crosses the plane's LTE link.

## Package layout

```
src/menara/
├── package.xml  setup.py  setup.cfg  resource/menara   # ament_python
├── PLAN.md                                             # this document
├── config/
│   ├── menara.yaml               # prefix, team_number, server_url, camera_rtsp_url,
│   │                             # plane_host (ZeroTier IP), port, poll rates
│   └── zenoh/
│       ├── plane.json5           # connect-mode bridge + topic/service/action allowlist
│       └── ground.json5          # listen-mode bridge
├── launch/menara.launch.py       # ground side: bridge (optional) + backend
├── tools/
│   ├── plane_link.sh             # mini PC: start zenoh bridge + go2rtc (systemd-friendly)
│   └── ros_cam_to_rtsp.sh        # sim helper: ROS image topic → RTSP (ffmpeg/gst)
├── menara/
│   ├── main.py                   # entrypoint: rclpy thread + uvicorn
│   ├── ros_iface.py              # subs, service clients, action clients, state cache
│   ├── missions.py               # mavros_msgs/Waypoint ↔ QGC WPL 110 (.waypoints) ↔ JSON
│   ├── server_client.py          # competition server proxy, runtime URL, health poll
│   ├── camera.py                 # go2rtc config/lifecycle, stream health, MJPEG fallback
│   ├── link.py                   # plane-link monitor: RTT to plane_host + topic staleness
│   ├── tiles.py                  # tile cache proxy + prefetch(bbox, zooms) CLI
│   ├── config.py                 # persisted settings (yaml)
│   └── api.py                    # FastAPI app: REST routes + /ws + static mount
└── web/                          # Vite + React + TS (built dist/ served by FastAPI)
    ├── vite.config.ts            # dev proxy /api,/ws,/tiles → :8000
    └── src/
        ├── state/                # zustand store fed by the WS client
        ├── api/                  # REST + WS client, shared TS types
        └── components/
            MapView.tsx           # layers: vehicle, trail, adversaries, jamming, QR, mission, home
            HudBar.tsx            # mode, armed, alt, speeds, hdg, battery, GPS, link status
            MissionPanel.tsx      # waypoint table + editing
            ControlPanel.tsx      # arm/disarm, mode, takeoff, RTL
            BehaviorPanel.tsx     # fighter/kamikaze, chase team, navigate, cancel
            ServerPanel.tsx       # server URL input, health, poll toggles
            CameraPanel.tsx       # live video tab (WebRTC/MSE player) + pop-out window
            Console.tsx           # statustext + action feedback + server events
```

## Feature spec

### Remote link (plane ↔ ground)
- ZeroTier is assumed up (both machines joined to the network); `plane_host` in `menara.yaml` is the plane's ZeroTier IP.
- `config/zenoh/plane.json5`: connect mode → `tcp/<ground-zt-ip>:7447`; **allowlist** bridges only: the mavros telemetry topics listed above, mavros command/mission services, the four actions (`execute_behavior`, `start_chase`, `control/navigate_to_coordinate`, `start_kamikaze`), and the `gece_es` topics (`telemetry`, `adversary_telemetry_list`, `jamming_area`, `kamikaze_coordinate`, `server_response`). Everything else — above all `/plane1/camera` raw images — is denied; video travels only via go2rtc/WebRTC.
- `link.py` monitors: ICMP/TCP RTT to `plane_host`, staleness of the telemetry stream, and mavros `~/state.connected` (FCU link). HUD shows three health chips: **FCU ↔ miniPC**, **miniPC ↔ ground**, **server** — plus a full-width "PLANE LINK LOST (Xs)" banner when telemetry goes stale; controls grey out while lost and recover automatically.
- Onboard autonomy is unaffected by link loss (the BT + chase nodes run on the mini PC); document the ArduPilot GCS-failsafe setting (`FS_GCS_ENABL`) choice in the README so link loss behavior is a deliberate decision, not an accident.
- Bench mode: with sim + GCS on one machine, skip the bridges entirely — identical code, local DDS.

### Map (Leaflet)
- Layer toggle OSM / Esri satellite, tiles via backend `/tiles/{layer}/{z}/{x}/{y}.png` (disk cache under `~/.cache/menara/tiles`; `ros2 run menara prefetch --bbox ... --zoom 12-19` pre-downloads the field).
- Own vehicle: heading-rotated plane icon + fading trail polyline; home marker.
- **Jamming areas: `L.circle` with `color: red, fillColor: red, fillOpacity ≈ 0.2`**, radius from server (meters), refreshed on poll.
- Adversary planes from combined telemetry (distinct icons labeled by team number, own team filtered out); QR/kamikaze coordinate marker.
- Mission waypoints: numbered markers + connecting polyline; click-to-add in edit mode; drag to move.
- Right-click context menu: "Fly here (guided)" → NavigateToCoordinate action; "Set chase target" when clicking an adversary.

### Mission planning (Mission Planner parity, via mavros)
- Waypoint table: seq, command dropdown (WAYPOINT 16, TAKEOFF 22, RTL 20, LAND 21, LOITER_UNLIM 17, LOITER_TIME 19, LOITER_TURNS 18, DO_JUMP 177, DO_CHANGE_SPEED 178), param1–4, lat/lon/alt, frame (default GLOBAL_REL_ALT = 3).
- **Read** = `mission/pull` + `~/mission/waypoints` topic; **Write** = `mission/push` (`mavros_msgs/Waypoint[]`); Clear; Set-current row.
- Save/Load `.waypoints` files in **QGC WPL 110** format (`seq⇥current⇥frame⇥command⇥p1..p4⇥lat⇥lon⇥alt⇥autocontinue`) — interchangeable with Mission Planner.
- Show `is_current` waypoint highlighted live during AUTO.
- Service calls over the internet link get explicit timeouts + result toasts (a mission push over LTE can take a second or two — the UI must show pending/ok/failed, never hang silently).

### Vehicle control
- Arm/Disarm (confirm dialog), mode select (ArduPlane: MANUAL, FBWA, FBWB, CRUISE, AUTO, GUIDED, LOITER, RTL, TAKEOFF), Takeoff(alt), RTL shortcut.

### Behavior control (competition)
- Fighter / Kamikaze buttons → `execute_behavior` goal, live feedback string, cancel button (server rejects a second goal while one runs — surface that clearly).
- Chase target selector (team number from adversary list) → `start_chase`, feedback shows distance/bearing to target.
- Kamikaze-to-QR button → `StartKamikaze` with current QR coordinate.
- Action status chip: idle / running (which action + feedback) / succeeded / aborted.

### Live camera (RTSP)
- **Camera tab** in the dashboard plus a **pop-out** (opens the player alone in a second browser window, for a dual-monitor GCS).
- Pipeline: camera RTSP URL → **go2rtc on the mini PC** (started by `tools/plane_link.sh`; `camera.py` on the ground talks to its HTTP API at `plane_host` for health/config) → browser plays via **WebRTC** over the ZeroTier tunnel, falling back to **MSE** automatically (go2rtc's `video-stream` web component handles both). WebRTC's loss tolerance + adaptive bitrate is exactly right for LTE.
- RTSP URL editable in the Camera tab at runtime (persisted like the server URL); changing it updates go2rtc's stream config over its API without touching the rest of the app.
- Overlay chips on the video: stream state (connecting/live/lost), resolution/bitrate, plus current mode/locking state so the operator can watch the feed full-screen without losing situational awareness.
- Fallback path (documented, behind a config flag): ffmpeg RTSP → MJPEG multipart served at `/api/camera/mjpeg` — higher bandwidth, still ~0.5 s latency.
- Sim support: `tools/ros_cam_to_rtsp.sh` republishes `/{prefix}/camera` (ros_gz_bridge image topic) as a local RTSP stream so the tab works end-to-end in simulation.

### Server integration
- Server panel: base URL text field (default from `menara.yaml`, editable at runtime, persisted via `PUT /api/server-config`), health indicator (`/servertime` poll), per-feed poll intervals (jamming/QR/combined telemetry, default 2–5 s).
- All server traffic goes browser → menara backend (ground) → competition server (CORS-proof; URL swap for the real referee server is one field; nothing crosses the plane link).

## Backend REST surface (browser-facing)

`GET /api/status` (vehicle + link + server + camera health) · `POST /api/vehicle/arm|mode|takeoff` · `GET/POST/DELETE /api/mission` + `POST /api/mission/current` · `POST /api/actions/behavior|chase|kamikaze|navigate` + `DELETE /api/actions/current` (cancel) · `GET/PUT /api/server-config` · `GET/PUT /api/camera-config` (+ optional `GET /api/camera/mjpeg` fallback) · proxied `GET /api/server/jamming|qr|telemetry|time` · `GET /tiles/...` · `WS /ws` · video via go2rtc's WebRTC/MSE endpoint on `plane_host`.

## Dependencies
- **package.xml/pip**: rclpy, mavros_msgs, geographic_msgs, biti, gece_es; fastapi, uvicorn, httpx, pyyaml (pip — document in README; rosdep has python3-fastapi/uvicorn on recent distros).
- **binaries**: `zenoh-bridge-ros2dds` (both machines — version must match the ROS distro / be identical on both sides; pinned in README); go2rtc (mini PC); ffmpeg (sim RTSP helper + MJPEG fallback). ZeroTier assumed already installed/joined.
- **web**: react, react-dom, leaflet, react-leaflet, zustand, vite, typescript.

## Implementation steps
1. **Plan doc**: `src/menara/PLAN.md` (this document). ✅
2. **Scaffold**: ament_python package + `main.py` (rclpy thread + uvicorn), `/api/status`, `/ws` streaming mavros telemetry from `{prefix}/mavros/*`; launch file. (Developed against local sim — bench mode.)
3. **Frontend scaffold**: Vite React TS app, WS client + zustand store, MapView with vehicle marker/trail + HudBar; FastAPI serves `web/dist`.
4. **Mission module**: `missions.py` (Waypoint ↔ WPL 110 ↔ JSON), REST endpoints, MissionPanel with table + map editing + file save/load.
5. **Controls**: arm/mode/takeoff services + ControlPanel; then action clients + BehaviorPanel (feedback over WS).
6. **Server integration**: `server_client.py` polling + proxy routes + runtime URL config; jamming red circles, adversary markers, QR marker; ServerPanel.
7. **Remote link**: zenoh configs (plane connect + allowlist, ground listen), `tools/plane_link.sh`, `link.py` monitor + HUD link chips + link-lost banner + control disabling; service-call timeouts/toasts.
8. **Camera**: `camera.py` (go2rtc API client + config), CameraPanel with WebRTC/MSE player + pop-out, `tools/ros_cam_to_rtsp.sh`, MJPEG fallback route.
9. **Tiles**: cache proxy + prefetch command; layer toggle.
10. **Polish**: Console, settings persistence, README (build/run for bench + field topologies, `FS_GCS_ENABL` note).

## Verification (end-to-end)

### Bench (single machine, no bridges)
1. Dummy server up (already running; otherwise `src/dummy_server/docker-compose.yml`).
2. Sim: `ros2 launch bacok single_sim.launch.py` (SITL + mavros + server_comm + control nodes).
3. `colcon build --packages-select menara && ros2 launch menara menara.launch.py prefix:=plane1` → open `http://localhost:8000`.
4. Checks:
   - Vehicle moves on map, HUD matches MAVProxy console values.
   - `curl -X POST localhost:3000/api/set_jamming_area -H 'Content-Type: application/json' -d '[{"id":1,"latitude":-7.617,"longitude":112.847,"radius":150}]'` → transparent red circle appears within one poll.
   - Write a 4-WP mission from the UI → `wp list` in MAVProxy shows it; switch AUTO → plane flies it; save `.waypoints` and open in Mission Planner.
   - Mode change + arm from UI reflected in `~/state`.
   - Fighter behavior button → `execute_behavior` feedback streams to Console; chase team 2 → `start_chase` feedback shows distance.
   - Change server URL to a wrong port → health goes red, no crash; change back → recovers.
   - Camera: `ffmpeg -re -f lavfi -i testsrc=size=1280x720:rate=30 -c:v libx264 -f rtsp rtsp://127.0.0.1:8554/cam` (or `tools/ros_cam_to_rtsp.sh` against the sim camera) → live video in the Camera tab within ~1 s; kill the stream → status flips to "lost", restart → auto-recovers.

### Remote link (two machines over ZeroTier — mini PC or a second laptop running the sim)
1. Plane side: sim + `tools/plane_link.sh` (zenoh bridge connect-mode + go2rtc). Ground side: zenoh bridge listen-mode + menara backend.
2. `ros2 topic hz /plane1/mavros/vfr_hud` on the ground shows the bridged stream; `ros2 topic list` must **not** show `/plane1/camera` (allowlist working).
3. All bench checks repeated over the link — actions (fighter/chase) must deliver feedback and cancel correctly through the bridge.
4. Impairment test: `tc qdisc add dev <zt-iface> root netem delay 150ms loss 5%` → UI stays usable, mission push shows pending→ok, video degrades but recovers.
5. Kill the tunnel (`zerotier-cli leave`) → "PLANE LINK LOST" banner within ~2 s, controls grey out, onboard behavior keeps running; rejoin → everything recovers without restarting anything.
