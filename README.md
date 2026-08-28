# menara — Web Ground Control Station

Web-based GCS for the ws_miraksa fighter UAV. Mission Planner–style planning and
control over **mavros**, integrated with the competition server, the behavior
actions (fighter/kamikaze/chase/navigate), and a live camera. See `PLAN.md` for
the full design.

## Architecture (short version)

A single Python process runs an **rclpy node** (mavros subs + service/action
clients) and a **FastAPI** server (REST + WebSocket + static frontend + tile
proxy). The React frontend talks to it over one origin. Over the internet, a
`zenoh-bridge-ros2dds` pair over ZeroTier makes the plane's ROS graph appear
locally on the ground, so the backend code is identical on the bench and in the
field. Camera video goes separately via **go2rtc** (RTSP → WebRTC).

## Dependencies

Python (pip — not all are in rosdep):

```bash
pip3 install "fastapi>=0.110" "uvicorn[standard]>=0.29" "httpx>=0.27" pyyaml
```

Frontend (Node 18+):

```bash
cd src/menara/web && npm install
```

## Build & run — bench mode (sim + GCS on one machine)

```bash
# 1. Build the frontend (production bundle served by the backend)
cd src/menara/web && npm run build && cd -

# 2. Build the ROS package
colcon build --packages-select menara
source install/setup.bash

# 3. Run the backend (serves UI + API on :8000)
ros2 launch menara menara.launch.py prefix:=plane1 port:=8000
#   → open http://localhost:8000
```

Bring up the sim separately (`ros2 launch bacok single_sim.launch.py`) and the
dashboard will populate.

### Frontend dev loop (hot reload)

Instead of building each time, run the Vite dev server and let it proxy to the
backend:

```bash
# terminal A — backend
ros2 run menara menara --prefix plane1 --port 8000
# terminal B — frontend (opens on :5173, proxies /api + /ws → :8000)
cd src/menara/web && npm run dev
```

## Live camera (go2rtc)

Browsers can't play RTSP, so [go2rtc](https://github.com/AlexxIT/go2rtc) ingests
the camera and serves WebRTC/MSE. Install the single binary (download from the
go2rtc releases page onto the plane's mini PC, or locally for bench testing) and
`ffmpeg` for the sim bridge.

**Real camera:** run go2rtc on the plane (`tools/plane_link.sh` does this), then
in the dashboard's camera **⚙** set go2rtc URL to `http://<plane-host>:1984` and
the RTSP URL to the camera's stream. The backend registers it with go2rtc and the
Fly tab plays it.

**Bench test with the sim camera** (ROS image topic → RTSP → go2rtc):

```bash
go2rtc -config src/menara/config/go2rtc.example.yaml   # terminal 1 (RTSP server on :8554)
ros2 run menara ros_cam_to_rtsp --topic /plane1/camera --name cam   # terminal 2 (needs ffmpeg)
# In the dashboard ⚙: go2rtc URL http://localhost:1984, RTSP rtsp://localhost:8554/cam
```

**No camera at all** — set the RTSP URL to go2rtc's synthetic source
`ffmpeg:virtual?video=testsrc#video=h264` to verify the player end-to-end.

## Recording & playback

Every websocket event the dashboard receives, plus every operator command, is
appended to a JSONL file — one JSON object per line — that the dashboard can
replay. Recording taps `Hub.publish`, the single point all UI-visible state
already flows through, so a recording is by construction what the operator saw;
playback feeds the same events back into the frontend store, which is a pure
fold over that stream, so there is no second rendering path to keep in step.

Recording **starts with the backend** (a flight where somebody forgot to press
Record is a flight nobody can review). Files land in
`~/.local/share/menara/recordings/`, about 15 MB per flight hour. Stop, list and
open them from *Setup → Recording*.

```yaml
recording:
  enabled: true
  dir: ""          # empty => ~/.local/share/menara/recordings
  max_mb: 512      # roll to a new file past this size
```

Playback runs **entirely in the browser**: open a recording from the Setup panel
and a transport bar appears above the tabs (play/pause, scrub, 0.5×–16×, wall
clock at the cursor). *Open a .jsonl file…* takes a recording copied off the
GCS, so a flight can be reviewed on a laptop that was never connected to the
aircraft — map tiles come from the on-disk cache, so it works offline. Nothing
in the replay path can reach the aircraft.

Scrubbing backwards re-folds the recording from the start, which costs about
160 ms on an hour-long flight and is coalesced to one re-fold per frame while
dragging. Forward seeks just continue the fold and are instant.

What is **not** in a recording: camera video (the stream only carries camera
health — record it separately with go2rtc and line it up on the header's
`started` wall clock), and the FC parameter table except as snapshotted whenever
someone opens the Params tab.

The format is deliberately uncompressed. One object per line means a recording
cut off by a power loss still replays right up to the last flushed second, which
a truncated gzip stream does not; `gzip` the archives afterwards if you like.

```
{"type":"header","v":1,"started":1756112233.4,"config":{...}}
{"t":0.0,"wall":1756112233.4,"e":{"type":"snapshot","name":"geofence","data":{...}}}
{"t":12.34,"wall":1756112245.7,"e":{"type":"telemetry","data":{...}}}
{"t":19.02,"wall":1756112252.4,"e":{"type":"command","method":"POST",
  "path":"/api/vehicle/mode","body":{"mode":"GUIDED"},"status":200,"ms":41.2}}
```

REST endpoints: `GET/POST /api/recording{,/start,/stop}`, `GET /api/recordings`,
`GET /api/recordings/{name}` (the in-progress file downloads too — it is flushed
every second, so a review can start while the aircraft is still up).

## Field mode

See `PLAN.md` → *Remote link*. On the mini PC run `tools/plane_link.sh` (zenoh
bridge + go2rtc); on the ground run the backend with `plane_host:=<ZeroTier IP>`.
Set ArduPilot `FS_GCS_ENABL` deliberately — link loss over LTE is expected and
onboard autonomy keeps running regardless.
