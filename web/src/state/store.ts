import { create } from "zustand";
import type {
  ActionEventData,
  ActionState,
  Adversary,
  AppConfig,
  CameraHealth,
  JammingArea,
  KamikazeStatus,
  LinkState,
  QrCoord,
  ServerHealth,
  StatusTextEvent,
  VehicleStatus,
  Waypoint,
  WsEvent,
} from "../api/types";

export const RUNNING_ACTION_STATES: ActionState[] = [
  "sending",
  "accepted",
  "executing",
  "feedback",
  "canceling",
];

// Actions currently in flight (multiple can run concurrently).
export function runningActions(actions: Record<string, ActionEventData>): ActionEventData[] {
  return Object.values(actions).filter((a) => RUNNING_ACTION_STATES.includes(a.state));
}

// The running action carrying live target geometry (distance/bearing). This is
// what the HUD chip and the TARGET instrument cell read, so a sibling action's
// feedback (e.g. execute_behavior's "Distance remaining") can't blank it out.
export function targetAction(actions: Record<string, ActionEventData>): ActionEventData | null {
  return runningActions(actions).find((a) => a.feedback?.distance_to_target_m != null) ?? null;
}

// What the Behavior panel lists: every running action, or the most recent
// finished one (so its result/error stays visible) when nothing is running.
export function displayActions(
  actions: Record<string, ActionEventData>,
  lastActionName: string | null,
): ActionEventData[] {
  const running = runningActions(actions);
  if (running.length > 0) return running;
  const last = lastActionName ? actions[lastActionName] : null;
  return last ? [last] : [];
}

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

  // Live actions keyed by name (behavior/chase/navigate/kamikaze). Multiple can
  // run at once (e.g. execute_behavior + start_chase), so each keeps its own
  // slot instead of clobbering a single field. lastActionName tracks the most
  // recently updated one so a finished action can still show its result.
  actions: Record<string, ActionEventData>;
  lastActionName: string | null;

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

  // Live kamikaze QR-dive status (from mripat, streamed while diving). null
  // until the first status arrives / after the mission ends.
  kamikaze: KamikazeStatus | null;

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
  actions: {},
  lastActionName: null,
  server: { jamming: [], qr: null, adversaries: [], health: null },
  camera: null,
  link: null,
  missionDraft: [],
  missionEdit: false,
  flyHere: { armed: false, alt: 50, throttle: 0 },
  navTarget: null,
  plannedPath: [],
  kamikaze: null,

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
          // The snapshot carries the latest kamikaze status; a null in the
          // snapshot means "no fresher dedicated event", so keep the live one.
          return {
            vehicle: v,
            mission: v.mission ?? s.mission,
            trail,
            kamikaze: v.kamikaze ?? s.kamikaze,
          };
        }
        case "mission":
          return { mission: event.data };
        case "kamikaze":
          return { kamikaze: event.data };
        case "action": {
          const a = event.data;
          const prev = s.actions[a.name];
          // A bare "feedback" event keeps the action's prior state and just
          // refreshes its feedback payload; anything else replaces the entry.
          const next: ActionEventData =
            a.state === "feedback"
              ? {
                  name: a.name,
                  state: prev ? prev.state : "executing",
                  feedback: a.feedback,
                  result: prev?.result,
                  error: prev?.error,
                }
              : a;
          return {
            actions: { ...s.actions, [a.name]: next },
            lastActionName: a.name,
          };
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
