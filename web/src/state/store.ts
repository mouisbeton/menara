import { create } from "zustand";
import type {
  ActionEventData,
  Adversary,
  AppConfig,
  CameraHealth,
  JammingArea,
  LinkState,
  QrCoord,
  ServerHealth,
  StatusTextEvent,
  VehicleStatus,
  Waypoint,
  WsEvent,
} from "../api/types";

interface ServerState {
  jamming: JammingArea[];
  qr: QrCoord | null;
  adversaries: Adversary[];
  health: ServerHealth | null;
}

// A fresh waypoint dropped on the map: plain WAYPOINT, rel-alt frame, 50 m.
export function newWaypoint(lat: number, lon: number, alt = 50): Waypoint {
  return {
    frame: 3,
    command: 16,
    is_current: false,
    autocontinue: true,
    param1: 0,
    param2: 0,
    param3: 0,
    param4: 0,
    lat,
    lon,
    alt,
  };
}

const TRAIL_MAX = 600; // ~2 min of 5 Hz points
const LOG_MAX = 300;

interface AppState {
  wsConnected: boolean;
  vehicle: VehicleStatus | null;
  mission: { current_seq: number; count: number };
  trail: [number, number][];
  log: StatusTextEvent[];
  config: AppConfig | null;

  // Latest action event (behavior/chase/navigate/kamikaze status + feedback).
  action: ActionEventData | null;

  // Competition server feeds.
  server: ServerState;

  // Camera (go2rtc) health.
  camera: CameraHealth | null;

  // Plane-link health (FCU/miniPC/ground hops).
  link: LinkState | null;

  // Mission editor (draft is separate from the vehicle's live mission).
  missionDraft: Waypoint[];
  missionEdit: boolean;

  // "Fly here": when armed, the next map click sends a GUIDED navigate goal.
  // throttle: cruise throttle % for the GUIDED goto; <= 0 = keep current.
  flyHere: { armed: boolean; alt: number; throttle: number };
  // The last GUIDED target sent from the map, shown as a marker until the
  // navigate action finishes.
  navTarget: [number, number] | null;

  // Chase Dubins jamming-avoidance path (lat/lon). Empty when no chase is
  // actively routing around a jamming zone.
  plannedPath: [number, number][];

  setWsConnected: (v: boolean) => void;
  setConfig: (c: AppConfig) => void;
  ingest: (event: WsEvent) => void;
  clearTrail: () => void;

  setMissionDraft: (wps: Waypoint[]) => void;
  addWaypoint: (lat: number, lon: number) => void;
  updateWaypoint: (index: number, patch: Partial<Waypoint>) => void;
  removeWaypoint: (index: number) => void;
  setMissionEdit: (v: boolean) => void;
  setFlyHere: (patch: Partial<{ armed: boolean; alt: number; throttle: number }>) => void;
  setNavTarget: (t: [number, number] | null) => void;
}

export const useStore = create<AppState>((set) => ({
  wsConnected: false,
  vehicle: null,
  mission: { current_seq: 0, count: 0 },
  trail: [],
  log: [],
  config: null,
  action: null,
  server: { jamming: [], qr: null, adversaries: [], health: null },
  camera: null,
  link: null,
  missionDraft: [],
  missionEdit: false,
  flyHere: { armed: false, alt: 50, throttle: 0 },
  navTarget: null,
  plannedPath: [],

  setWsConnected: (v) => set({ wsConnected: v }),
  setConfig: (c) => set({ config: c }),
  clearTrail: () => set({ trail: [] }),

  setMissionDraft: (wps) => set({ missionDraft: wps }),
  addWaypoint: (lat, lon) =>
    set((s) => {
      const alt = s.missionDraft.length ? s.missionDraft[s.missionDraft.length - 1].alt : 50;
      return { missionDraft: [...s.missionDraft, newWaypoint(lat, lon, alt)] };
    }),
  updateWaypoint: (index, patch) =>
    set((s) => ({
      missionDraft: s.missionDraft.map((w, i) => (i === index ? { ...w, ...patch } : w)),
    })),
  removeWaypoint: (index) =>
    set((s) => ({ missionDraft: s.missionDraft.filter((_, i) => i !== index) })),
  setMissionEdit: (v) => set({ missionEdit: v }),
  setFlyHere: (patch) => set((s) => ({ flyHere: { ...s.flyHere, ...patch } })),
  setNavTarget: (t) => set({ navTarget: t }),

  ingest: (event) =>
    set((s) => {
      switch (event.type) {
        case "telemetry": {
          const v = event.data;
          let trail = s.trail;
          if (v.position) {
            const last = trail[trail.length - 1];
            const p: [number, number] = [v.position.lat, v.position.lon];
            // Append only on meaningful movement to keep the polyline light.
            if (!last || Math.abs(last[0] - p[0]) > 1e-6 || Math.abs(last[1] - p[1]) > 1e-6) {
              trail = [...trail, p];
              if (trail.length > TRAIL_MAX) trail = trail.slice(trail.length - TRAIL_MAX);
            }
          }
          return { vehicle: v, mission: v.mission ?? s.mission, trail };
        }
        case "mission":
          return { mission: event.data };
        case "action": {
          const a = event.data;
          // Feedback keeps the running action; just refresh its feedback.
          if (a.state === "feedback") {
            const prev = s.action;
            return {
              action: {
                name: a.name,
                state: prev && prev.name === a.name ? prev.state : "executing",
                feedback: a.feedback,
              },
            };
          }
          return { action: a };
        }
        case "statustext": {
          const entry: StatusTextEvent = {
            severity: event.severity,
            level: event.level,
            text: event.text,
            stamp: event.stamp,
          };
          const log = [entry, ...s.log].slice(0, LOG_MAX);
          return { log };
        }
        case "server": {
          const d = event.data;
          switch (d.kind) {
            case "jamming":
              return { server: { ...s.server, jamming: d.areas } };
            case "qr":
              return { server: { ...s.server, qr: d.qr } };
            case "adversaries":
              return { server: { ...s.server, adversaries: d.list } };
            case "health":
              return {
                server: {
                  ...s.server,
                  health: { ok: d.ok, url: d.url, latency_ms: d.latency_ms, servertime: d.servertime, error: d.error },
                },
              };
            default:
              return {};
          }
        }
        case "camera":
          return { camera: event.data };
        case "link":
          return { link: event.data };
        case "path":
          return { plannedPath: event.data.points };
        default:
          return {};
      }
    }),
}));
