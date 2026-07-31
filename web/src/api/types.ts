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

export type ServerEvent =
  | { kind: "jamming"; areas: JammingArea[] }
  | { kind: "qr"; qr: QrCoord | null }
  | { kind: "adversaries"; list: Adversary[] }
  | ({ kind: "health" } & ServerHealth);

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
export type WsEvent =
  | { type: "telemetry"; data: VehicleStatus }
  | { type: "mission"; data: { current_seq: number; count: number } }
  | { type: "statustext"; severity: number; level: string; text: string; stamp: number }
  | { type: "server"; data: ServerEvent }
  | { type: "camera"; data: CameraHealth }
  | { type: "link"; data: LinkState }
  | { type: "action"; data: ActionEventData }
  | { type: "path"; data: { points: [number, number][] } }
  | { type: "kamikaze"; data: KamikazeStatus };
