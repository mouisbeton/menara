import type {
  AppConfig,
  FenceShape,
  GeofenceData,
  MissionData,
  MissionMeta,
  ParamsData,
  ParamWriteResult,
  RecordingsList,
  RecordingStatus,
  ServerHealth,
  Waypoint,
  WsEvent,
} from "./types";

export interface ServerConfig {
  server_url: string;
  poll: Record<string, number>;
  team_number?: number;
  health?: ServerHealth;
}

// REST helpers -------------------------------------------------------------

async function jsonFetch<T>(url: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    headers: { "Content-Type": "application/json" },
    ...init,
  });
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    throw new Error(`${res.status} ${res.statusText}: ${body}`);
  }
  return (await res.json()) as T;
}

export const api = {
  status: () => jsonFetch<{ vehicle: unknown; config: AppConfig }>("/api/status"),
  config: () => jsonFetch<AppConfig>("/api/config"),
  mission: {
    meta: () => jsonFetch<MissionMeta>("/api/mission/meta"),
    get: (refresh = false) => jsonFetch<MissionData>(`/api/mission?refresh=${refresh}`),
    push: (waypoints: Waypoint[]) =>
      jsonFetch<{ success: boolean; wp_transfered: number }>("/api/mission", {
        method: "POST",
        body: JSON.stringify({ waypoints }),
      }),
    clear: () => jsonFetch<{ success: boolean }>("/api/mission", { method: "DELETE" }),
    setCurrent: (seq: number) =>
      jsonFetch<{ success: boolean }>("/api/mission/current", {
        method: "POST",
        body: JSON.stringify({ seq }),
      }),
    pull: () => jsonFetch<{ success: boolean; wp_received: number }>("/api/mission/pull", { method: "POST" }),
  },
  geofence: {
    // refresh=true pulls the fence from the aircraft first; the default reads
    // mavros' latched mirror of it, which the plugin fills on connect.
    get: (refresh = false) => jsonFetch<GeofenceData>(`/api/geofence?refresh=${refresh}`),
    // Whole-list write: the fence protocol has no partial update, so this
    // replaces everything on the aircraft.
    push: (shapes: FenceShape[]) =>
      jsonFetch<{ success: boolean; wp_transfered: number }>("/api/geofence", {
        method: "POST",
        body: JSON.stringify({ shapes }),
      }),
    clear: () => jsonFetch<{ success: boolean }>("/api/geofence", { method: "DELETE" }),
    pull: () => jsonFetch<{ success: boolean; wp_received: number }>("/api/geofence/pull", { method: "POST" }),
  },
  params: {
    // refresh=true forces a full re-read from the aircraft and takes ~30 s;
    // the default reads mavros' live mirror of the table instead.
    list: (refresh = false) => jsonFetch<ParamsData>(`/api/params?refresh=${refresh}`),
    write: (values: Record<string, number>) =>
      jsonFetch<{ results: ParamWriteResult[]; written: number }>("/api/params/write", {
        method: "POST",
        body: JSON.stringify({ values }),
      }),
  },
  vehicle: {
    arm: (arm: boolean) =>
      jsonFetch("/api/vehicle/arm", { method: "POST", body: JSON.stringify({ arm }) }),
    mode: (mode: string) =>
      jsonFetch("/api/vehicle/mode", { method: "POST", body: JSON.stringify({ mode }) }),
    takeoff: (altitude: number) =>
      jsonFetch("/api/vehicle/takeoff", { method: "POST", body: JSON.stringify({ altitude }) }),
    land: () => jsonFetch("/api/vehicle/land", { method: "POST" }),
  },
  actions: {
    // approach_heading_deg (kamikaze only) forces the dive run-in heading, i.e.
    // the compass bearing the aircraft flies from the entry point onto the QR.
    // Omit it to let bacok pick the heading itself.
    // target_team_number is required for "fighter" and ignored by "kamikaze":
    // biti rejects a fighter goal without one rather than chasing a default.
    behavior: (command: "fighter" | "kamikaze", approach_heading_deg?: number,
               target_team_number?: number) =>
      jsonFetch("/api/actions/behavior", {
        method: "POST",
        body: JSON.stringify({ command, approach_heading_deg, target_team_number }),
      }),
    chase: (target_team_number: number) =>
      jsonFetch("/api/actions/chase", { method: "POST", body: JSON.stringify({ target_team_number }) }),
    // override: stop a running chase/behaviour first rather than being refused.
    // The map click sets it — rerouting away from a border must not need the
    // operator to hit Cancel and then click again.
    navigate: (lat: number, lon: number, alt: number, throttle = -1, override = false) =>
      jsonFetch("/api/actions/navigate", {
        method: "POST",
        body: JSON.stringify({ lat, lon, alt, throttle, override }),
      }),
    kamikaze: (lat: number, lon: number, alt = 0) =>
      jsonFetch("/api/actions/kamikaze", { method: "POST", body: JSON.stringify({ lat, lon, alt }) }),
    cancel: () => jsonFetch("/api/actions/current", { method: "DELETE" }),
  },
  // mripat's 4 s lock timer: zero the accumulated progress so a streak ripening
  // on the wrong target cannot turn into a lock.
  lock: {
    reset: () => jsonFetch<{ success: boolean; message: string }>("/api/lock/reset", { method: "POST" }),
  },
  server: {
    getConfig: () => jsonFetch<ServerConfig>("/api/server-config"),
    setConfig: (patch: { server_url?: string; poll?: Record<string, number> }) =>
      jsonFetch<ServerConfig>("/api/server-config", { method: "PUT", body: JSON.stringify(patch) }),
    health: () => jsonFetch<ServerHealth>("/api/server/health"),
  },
  camera: {
    getConfig: () => jsonFetch<Record<string, unknown>>("/api/camera-config"),
    setConfig: (patch: {
      source?: "rtsp" | "topic";
      rtsp_url?: string;
      topic?: string;
      fps?: number;
      go2rtc_url?: string;
      stream_name?: string;
      player?: "webrtc" | "mjpeg";
    }) => jsonFetch("/api/camera-config", { method: "PUT", body: JSON.stringify(patch) }),
  },
  recording: {
    status: () => jsonFetch<RecordingStatus>("/api/recording"),
    start: () => jsonFetch<RecordingStatus>("/api/recording/start", { method: "POST" }),
    stop: () => jsonFetch<RecordingStatus>("/api/recording/stop", { method: "POST" }),
    list: () => jsonFetch<RecordingsList>("/api/recordings"),
    // Not jsonFetch: the body is JSONL, and an hour of flight is tens of MB.
    download: async (name: string): Promise<string> => {
      const res = await fetch(`/api/recordings/${encodeURIComponent(name)}`);
      if (!res.ok) throw new Error(`${res.status} ${res.statusText}`);
      return res.text();
    },
  },
};

// WebSocket client with auto-reconnect ------------------------------------

export type WsHandler = (event: WsEvent) => void;
export type WsStateHandler = (connected: boolean) => void;

export class WsClient {
  private ws: WebSocket | null = null;
  private closed = false;
  private retry = 0;

  constructor(
    private onEvent: WsHandler,
    private onState: WsStateHandler,
  ) {}

  start() {
    this.closed = false;
    this.connect();
  }

  stop() {
    this.closed = true;
    if (this.ws) {
      // Detach handlers first: otherwise this (now-dead) socket's late onclose
      // fires onState(false) and clobbers the state of the fresh client that
      // replaced us — e.g. React StrictMode's mount→unmount→remount in dev, or
      // any reconnect — showing "NO BACKEND" while data still streams.
      this.ws.onopen = this.ws.onmessage = this.ws.onclose = this.ws.onerror = null;
      this.ws.close();
    }
    this.ws = null;
  }

  private connect() {
    const proto = location.protocol === "https:" ? "wss" : "ws";
    const url = `${proto}://${location.host}/ws`;
    const ws = new WebSocket(url);
    this.ws = ws;

    ws.onopen = () => {
      this.retry = 0;
      this.onState(true);
    };
    ws.onmessage = (ev) => {
      try {
        this.onEvent(JSON.parse(ev.data) as WsEvent);
      } catch {
        /* ignore malformed frames */
      }
    };
    ws.onclose = () => {
      this.onState(false);
      if (!this.closed) this.scheduleReconnect();
    };
    ws.onerror = () => ws.close();
  }

  private scheduleReconnect() {
    const delay = Math.min(1000 * 2 ** this.retry, 10000);
    this.retry += 1;
    setTimeout(() => {
      if (!this.closed) this.connect();
    }, delay);
  }
}
