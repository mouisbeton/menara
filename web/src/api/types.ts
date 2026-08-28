// Shapes mirrored from the backend curated snapshot (ros_iface.MenaraNode.status)
// and the WebSocket event stream (api.Hub).

export interface LatLon {
  lat: number;
  lon: number;
}

export interface VehicleStatus {
  connected: boolean;
  armed: boolean;
  guided: boolean;
  mode: string;
  system_status: number;
  position: { lat: number; lon: number; alt_amsl: number; rel_alt: number | null } | null;
  gps: { fix_type: number; service: number } | null;
  heading: number | null;
  airspeed: number | null;
  groundspeed: number | null;
  throttle: number | null;
  climb: number | null;
  battery: { voltage: number; percentage: number | null; current: number } | null;
  home: { lat: number; lon: number; alt: number } | null;
  mission: { current_seq: number; count: number };
  kamikaze: KamikazeStatus | null;
  // Live SERVO_OUTPUT_RAW, index 0 = SERVO1. Trailing zeros are outputs the
  // board does not drive, kept so an index still matches its SERVOn_ param.
  servo_output: number[] | null;
  telemetry_age: number | null;
  stamp: number;
}

// Live QR-dive status from mripat (via bacok's kamikaze mission). Present while
// the dive is running; null otherwise.
export interface KamikazeStatus {
  detected: boolean;
  in_hit_area: boolean;
  decoded: boolean;
  qr_text: string;
  error_x: number;
  error_y: number;
  frame_width: number;
  frame_height: number;
  stamp: number;
}

export interface AppConfig {
  prefix: string;
  team_number: number;
  server_url: string;
  poll: Record<string, number>;
  camera: {
    source: "rtsp" | "topic";
    rtsp_url: string;
    topic: string;
    fps: number;
    go2rtc_url: string;
    stream_name: string;
    player: "webrtc" | "mjpeg";
  };
  plane_host: string;
}

export interface Waypoint {
  frame: number;
  command: number;
  is_current: boolean;
  autocontinue: boolean;
  param1: number;
  param2: number;
  param3: number;
  param4: number;
  lat: number;
  lon: number;
  alt: number;
}

export interface MissionData {
  current_seq: number;
  waypoints: Waypoint[];
}

// --- geofence ---------------------------------------------------------------
// A shape, not a raw fence item: the FC stores a polygon as N consecutive
// vertex items, and menara's backend groups/ungroups them (menara/geofence.py).
// `inclusion` is the whole inclusion-vs-exclusion distinction — true means the
// aircraft must stay INSIDE the shape, false means it must stay OUT of it.
export type FenceShape =
  | { kind: "polygon"; inclusion: boolean; points: [number, number][] }
  | { kind: "circle"; inclusion: boolean; lat: number; lon: number; radius: number }
  // alt always reads back 0 from ArduPilot: it keeps only the return point's
  // lat/lon, and the return altitude in the FENCE_RET_ALT parameter.
  | { kind: "return_point"; lat: number; lon: number; alt: number }
  // Something on the aircraft that this GCS does not know how to draw. Shown so
  // the operator can see the fence is not empty before a write replaces it, but
  // it cannot be written back.
  | { kind: "unknown"; command: number; lat: number; lon: number; param1: number };

export interface GeofenceData {
  shapes: FenceShape[];
  count: number;   // flat fence items on the aircraft, not shapes
}

export interface MissionMeta {
  commands: Record<string, string>;
  frames: Record<string, string>;
}

export interface StatusTextEvent {
  severity: number;
  level: string;
  text: string;
  stamp: number;
}

export interface JammingArea {
  id: number;
  lat: number;
  lon: number;
  radius: number; // meters
}

export interface Adversary {
  team: number;
  lat: number;
  lon: number;
  alt: number;
  yaw: number;
  speed: number;
  locking: boolean;
}

export interface QrCoord {
  lat: number;
  lon: number;
}

export interface ServerHealth {
  ok: boolean;
  url: string;
  latency_ms: number | null;
  servertime: unknown;
  error: string | null;
}

// Measured by server_comm on the plane, not by the GCS: the round trip the
// judged packets actually take.
export interface PlaneServerLink {
  ok: boolean;
  latency_ms: number | null;
  url: string | null;
  error: string | null;
  at: number;                     // Date.now() when the GCS received it
}

export type ServerEvent =
  | { kind: "jamming"; areas: JammingArea[] }
  | { kind: "qr"; qr: QrCoord | null }
  | { kind: "adversaries"; list: Adversary[] }
  | ({ kind: "health" } & ServerHealth)
  | { kind: "plane_link"; ok: boolean; latency_ms: number | null; url: string | null; error: string | null };

export interface CameraHealth {
  ok: boolean;
  configured: boolean;
  online: boolean;
  go2rtc_url: string;
  stream: string;
  source: "rtsp" | "topic";
  rtsp_set: boolean;
  topic: string;
  bridge: boolean;
  error: string | null;
}

export interface LinkState {
  mode: "local" | "remote";
  plane_host: string | null;
  rtt_ms: number | null;
  ground_link: { ok: boolean; telemetry_age: number | null };
  fcu_link: { ok: boolean };
  lost: boolean;
}

export type ActionState =
  | "sending"
  | "accepted"
  | "rejected"
  | "feedback"
  | "executing"
  | "succeeded"
  | "canceled"
  | "canceling"
  | "aborted"
  | "finished"
  | "error";

export interface ActionEventData {
  name: string;
  state: ActionState;
  feedback?: Record<string, number | string>;
  result?: Record<string, unknown>;
  error?: string;
}

// Discriminated union of everything the backend pushes over /ws.
// --- session recording (see menara/recorder.py) ----------------------------
export interface RecordingStatus {
  recording: boolean;
  file: string | null;
  dir: string;
  started: number | null;
  seconds: number | null;
  events: number;
  dropped: number;
  bytes: number | null;
  error: string | null;
}

export interface RecordingFile {
  name: string;
  bytes: number;
  modified: number;
}

export interface RecordingsList {
  dir: string;
  recordings: RecordingFile[];
  current: RecordingStatus;
}

export type WsEvent =
  | { type: "telemetry"; data: VehicleStatus }
  | { type: "mission"; data: { current_seq: number; count: number } }
  | { type: "geofence"; data: GeofenceData }
  | { type: "statustext"; severity: number; level: string; text: string; stamp: number }
  | { type: "server"; data: ServerEvent }
  | { type: "camera"; data: CameraHealth }
  | { type: "link"; data: LinkState }
  | { type: "action"; data: ActionEventData }
  | { type: "path"; data: { points: [number, number][] } }
  | { type: "kamikaze"; data: KamikazeStatus };

// --- FC parameters ---------------------------------------------------------
// One row of the parameter editor: the live reading from the flight controller
// (name/value/type, always present) merged with whatever metadata menara could
// find for it. Everything optional is genuinely absent for some params — a Lua
// script param nobody has documented yet has only name, value, type and default.
export interface ParamInfo {
  name: string;
  value: number | null;
  type: "int" | "float" | "unknown";
  default?: number;
  description?: string;
  display_name?: string;
  units?: string;
  unit_text?: string;
  range?: [number, number];
  increment?: number;
  values?: Record<string, string>;   // enum: code -> label
  bitmask?: Record<string, string>;  // bit index -> label
  read_only?: boolean;
  reboot_required?: boolean;
  user?: string;                     // Standard | Advanced
  source?: "ardupilot" | "lua";
  script?: string;                   // lua source file, when source === "lua"
}

export interface ParamsData {
  params: ParamInfo[];
  meta: { ardupilot?: number; defaults?: number; lua?: number };
  pull?: { success: boolean; param_received: number } | null;
}

export interface ParamWriteResult {
  name: string;
  success: boolean;
  value?: number;
  type?: string;
  error?: string;
}
