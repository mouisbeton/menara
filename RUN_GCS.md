# Running the menara GCS — full scheme (mini PC + ground station)

How to bring up the whole ground-control stack: the plane-side mini PC (flight
controller link, behavior nodes, camera, ROS-over-air bridge) and the ground-side
GCS (ROS bridge + menara backend + browser). Also covers the all-on-one-PC bench
mode for testing.

> TL;DR of the design: **ROS data** and **video** travel over the wireless link on
> two separate channels. ROS goes over a bandwidth-filtered **zenoh bridge**; video
> goes over **go2rtc → WebRTC (UDP)**. The raw camera image topic is deliberately
> *never* bridged (it would saturate the link). This is why go2rtc must run on the
> plane, not the ground.

---

## Topology

```
          ┌──────────────────── MINI PC (on the plane) ────────────────────┐
          │                                                                │
 camera ──┼─RTSP(local)─► go2rtc ═══════════ WebRTC / UDP ══════════════════╪══► browser
          │                                                                │    (ground)
 Pixhawk ─┼─serial/USB──► mavros ─┐                                         │      ▲
          │               bacok / biti / gece_es / mripat (behavior)       │      │ HTTP
          │                        └─ ROS graph ─► zenoh-bridge ───────────╪──┐   │ (local)
          │                                        (plane.json5, connect)  │  │   │
          └────────────────────────────────────────────────────────────────┘  │   │
                                        ZeroTier (LTE/wifi)                     │   │
                                        only allow-listed topics/svcs/actions;  │   │
                                        /plane1/camera.* is DENIED              │   │
          ┌──────────────────── GROUND PC (GCS) ───────────────────────────┐   │   │
          │  zenoh-bridge (ground.json5, listen) ◄─────────────────────────╪───┘   │
          │        │ makes /plane1/* look local                            │       │
          │        ▼                                                       │       │
          │  menara backend (rclpy + FastAPI) ─────────────────────────────╪───────┘
          │        serves the web UI on :8000                              │
          └────────────────────────────────────────────────────────────────┘
```

Two independent links across the air:
- **ROS** — zenoh bridge (TCP 7447 over ZeroTier). Small: telemetry, mission
  services, action servers. Filtered by `config/zenoh/plane.json5`.
- **Video** — go2rtc WebRTC (UDP, port 8555 over ZeroTier). The camera RTSP pull is
  *local on the plane*; only the WebRTC/UDP feed crosses the air.

---

## 0. One-time setup (do this once per machine)

### Both machines
- **ZeroTier**: install, join the same network, note each machine's ZeroTier IP
  (`zerotier-cli listnetworks` → the `10.147.x.x`-style address). Below:
  - `PLANE_ZT_IP` = mini PC's ZeroTier IP
  - `GROUND_ZT_IP` = ground PC's ZeroTier IP
- **ROS 2 Humble** + this workspace built:
  ```bash
  cd ~/ws_miraksa
  colcon build --packages-select menara bacok biti gece_es mripat
  source install/setup.bash
  ```
  > ⚠️ menara's `setup.py` does **not** support `--symlink-install` (it errors
  > `option --editable not recognized`). Always plain `colcon build`. If a symlink
  > build left `build/menara` broken: `rm -rf build/menara install/menara` then
  > rebuild.
- **zenoh-bridge-ros2dds**: install the binary (matches your ROS distro). Verify:
  `zenoh-bridge-ros2dds --version`.

### Mini PC only
- **go2rtc** binary on `PATH` (`/usr/local/bin/go2rtc`). Verify: `go2rtc --version`.
- **ffmpeg** on `PATH` (only needed if you use the ROS-topic camera bridge; a real
  RTSP camera doesn't need it).
- Flight-controller access: the Pixhawk on serial/USB (e.g. `/dev/ttyACM0`) or a
  MAVLink UDP endpoint.

### Fill in the config files (once)
1. **`config/zenoh/plane.json5`** — replace `GROUND_ZT_IP` with the ground PC's
   ZeroTier IP. (The plane dials out to the ground; NAT-friendly.)
2. **Plane go2rtc config** — copy `config/go2rtc.example.yaml` → `config/go2rtc.yaml`,
   set the real camera URL, **and add the WebRTC ICE candidate** so the browser can
   reach the feed over ZeroTier (required — the player is pinned to WebRTC-only, no
   MSE fallback):
   ```yaml
   api:    { listen: ":1984" }
   rtsp:   { listen: ":8554" }
   webrtc:
     listen: ":8555"
     candidates:
       - PLANE_ZT_IP:8555        # <-- the mini PC's ZeroTier IP
   streams:
     cam: rtsp://192.168.1.50:554/stream1   # <-- your real camera RTSP URL
   ```

---

## A. Bench / sim mode (everything on ONE PC — for testing)

No wireless link, no zenoh, no plane. Uses SITL + gz and the ROS-topic camera.

```bash
cd ~/ws_miraksa && source install/setup.bash

# Terminal 1 — SITL + gz + mavros + server_comm + behavior nodes
ros2 launch bacok single_sim.launch.py          # (multi_sim.launch.py for 2 planes)

# Terminal 2 — go2rtc for the simulated camera (empty `cam` stream, bridge pushes in)
go2rtc -config src/menara/config/go2rtc.sim.yaml

# Terminal 3 — menara backend (also serves the web UI)
ros2 launch menara menara.launch.py prefix:=plane1 port:=8000
```

- Open **http://localhost:8000**.
- Camera ⚙ settings: source **"ROS topic (sim)"**, go2rtc URL `http://localhost:1984`,
  stream `cam`, topic `/plane1/camera`. menara auto-starts the `ros_cam_to_rtsp`
  bridge. (The sim camera is only ~1 Hz, so the feed looks choppy — that's the
  source, not the transport.)

---

## B. Real deployment (mini PC + ground station)

### B1. On the MINI PC (plane)

Run these on the plane's companion computer. Keep them under tmux/systemd so they
survive a disconnect.

```bash
cd ~/ws_miraksa && source install/setup.bash

# 1) Flight-controller link — mavros against the REAL Pixhawk.
#    NOTE: the repo's run_vehicle.launch.py currently starts SITL (sim_vehicle.py).
#    For a real FC, run mavros pointed at the flight controller instead, e.g.:
ros2 run mavros mavros_node --ros-args -r __ns:=/plane1 \
     -p fcu_url:=/dev/ttyACM0:921600 \
     --params-file src/bacok/config/apm_config.yaml
#    (or fcu_url:=udp://:14550@  if MAVLink comes over UDP)

# 2) Behavior / control nodes (chase, controller, fighter/kamikaze BT, etc.)
ros2 launch bacok control_nodes.launch.py plane.topic_namespace:=plane1

# 3) Competition server bridge (posts telemetry, publishes jamming/QR/adversaries)
ros2 run gece_es server_comm.py --ros-args \
     -p prefix:=plane1 -p team_number:=<N> -p server_url:=http://<referee-ip>:3000

# 4) go2rtc + zenoh bridge (camera + ROS-over-air). plane_link.sh does BOTH:
tools/plane_link.sh config/go2rtc.yaml
#    (starts go2rtc with your real-camera config AND the zenoh bridge from
#     config/zenoh/plane.json5 — make sure you filled in GROUND_ZT_IP there)
```

> The exact set of behavior nodes depends on your competition config. The essentials
> the GCS needs are: **mavros** (telemetry + mission + control services), the **action
> servers** (`execute_behavior`, `start_chase`, `control/navigate_to_coordinate`,
> `start_kamikaze`), and **server_comm** (jamming/QR/adversary topics). All are on the
> `plane.json5` allow-list.

### B2. On the GROUND PC (GCS)

```bash
cd ~/ws_miraksa && source install/setup.bash

# 1) zenoh bridge (listen mode) — receives the plane's ROS graph over ZeroTier
zenoh-bridge-ros2dds -c config/zenoh/ground.json5

# 2) menara backend — rclpy now sees /plane1/* as if local
ros2 launch menara menara.launch.py prefix:=plane1 port:=8000 \
     plane_host:=PLANE_ZT_IP \
     server_url:=http://<referee-ip>:3000
```

- Open **http://localhost:8000** on the ground PC.
- **Camera ⚙ settings:** source **"RTSP (real camera)"**, and set the go2rtc URL to
  the **plane's** address: `http://PLANE_ZT_IP:1984`. The browser fetches video
  straight from the plane's go2rtc over ZeroTier (WebRTC/UDP). The stream name is
  `cam` (matches the plane's go2rtc.yaml).

---

## Verification checklist

Bring up in this order and check each step before the next:

1. **ZeroTier**: `ping PLANE_ZT_IP` from the ground succeeds.
2. **zenoh**: after both bridges are up, on the ground run
   `ros2 topic list` → you see `/plane1/state`, `/plane1/global_position/global`,
   etc. `ros2 topic echo /plane1/state --once` shows live data.
3. **menara**: http://localhost:8000 loads; HUD shows mode/alt/battery; the plane
   marker sits on the map and moves.
4. **Control path**: change mode / arm from the UI → reflected in `/plane1/state`
   (the mavros services are bridged, so this proves the round-trip).
5. **Camera**: the camera tab shows **LIVE** and real video. If it's black, see
   troubleshooting (almost always the WebRTC candidate).
6. **Server**: jamming circles / QR / adversary markers appear (referee or dummy
   server reachable from wherever menara/`server_comm` points).

---

## Troubleshooting

| Symptom | Cause / fix |
|---|---|
| Camera tab **black**, no error | WebRTC can't reach the plane. Add `candidates: [PLANE_ZT_IP:8555]` to the plane's go2rtc.yaml (required — player is WebRTC-only). Confirm UDP :8555 passes over ZeroTier. |
| Camera **LIVE but laggy** | You're likely on a real 720p feed — good. If it buffers, WebRTC fell through; check :8555. Sim feed is choppy because the source is ~1 Hz, not the transport. |
| Ground sees **no `/plane1/*` topics** | zenoh not connected. Check `GROUND_ZT_IP` in `plane.json5`, both bridges running, TCP 7447 open over ZeroTier, ROS_DOMAIN_ID matches on each side. |
| Topics appear but **UI shows NO FCU** | mavros not linked to the FC. Check `fcu_url`, cable/baud; `ros2 topic echo /plane1/state` should show `connected: true`. |
| **Camera works, but topics laggy** or vice-versa | They're independent channels — that's expected. Video = go2rtc/WebRTC; ROS = zenoh. Debug each separately. |
| `colcon build` errors on menara | Don't use `--symlink-install`. `rm -rf build/menara install/menara` and plain rebuild. |
| Behavior node rejects a 2nd goal | The action servers accept one goal at a time; cancel the running one first (UI cancel button). |

---

## Quick reference — who runs what

| Machine | Command | Purpose |
|---|---|---|
| **Plane** | `ros2 run mavros mavros_node … fcu_url:=…` | FC link (real Pixhawk) |
| **Plane** | `ros2 launch bacok control_nodes.launch.py` | Behavior / chase / control |
| **Plane** | `ros2 run gece_es server_comm.py …` | Referee-server bridge |
| **Plane** | `tools/plane_link.sh config/go2rtc.yaml` | go2rtc (camera/UDP) + zenoh (ROS) |
| **Ground** | `zenoh-bridge-ros2dds -c config/zenoh/ground.json5` | Receive plane's ROS graph |
| **Ground** | `ros2 launch menara menara.launch.py plane_host:=PLANE_ZT_IP …` | GCS backend + web UI |
| **Ground** | browser → `http://localhost:8000` | The GCS |

Ports over ZeroTier: **7447/tcp** (zenoh ROS), **1984/tcp** (go2rtc API/player),
**8555/udp** (WebRTC video). Camera go2rtc URL in the dashboard = `http://PLANE_ZT_IP:1984`.

---

## Placeholders to fill in

| Placeholder | Where | What |
|---|---|---|
| `GROUND_ZT_IP` | `config/zenoh/plane.json5` | Ground PC's ZeroTier IP (plane dials this) |
| `PLANE_ZT_IP` | plane `config/go2rtc.yaml` `candidates:`, and the dashboard go2rtc URL | Mini PC's ZeroTier IP |
| camera RTSP URL | plane `config/go2rtc.yaml` `streams.cam` | Your onboard camera's RTSP address |
| `<N>` / `<referee-ip>` | server_comm + menara launch | Team number, competition server URL |
| `fcu_url` | plane mavros command | Serial/UDP endpoint of the flight controller |
