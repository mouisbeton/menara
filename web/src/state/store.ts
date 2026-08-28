import { create } from "zustand";
import type {
  ActionEventData,
  ActionState,
  Adversary,
  AppConfig,
  CameraHealth,
  FenceShape,
  GeofenceData,
  JammingArea,
  KamikazeStatus,
  LinkState,
  PlaneServerLink,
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
  // How this backend sees the referee server (ground link).
  health: ServerHealth | null;
  // How the plane sees it, measured by server_comm. Preferred by the UI.
  planeLink: PlaneServerLink | null;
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

// Autoland placement is a two-click gesture on the map:
//   idle -> touchdown (click the aim point) -> direction (click the side the
//   approach comes from) -> pushed.
export type LandStage = "idle" | "touchdown" | "direction";

export interface LandPlan {
  stage: LandStage;
  touchdown: [number, number] | null;
  cursor: [number, number] | null;
  busy: boolean;
  status: { ok: boolean; text: string } | null;
}

const LAND_PLAN_IDLE: LandPlan = {
  stage: "idle",
  touchdown: null,
  cursor: null,
  busy: false,
  status: null,
};

// Kamikaze run-in aiming. Unlike autoland there is no point to pick — the QR is
// static and comes from the competition server — so this is one click for the
// direction alone: click the side the aircraft should approach from.
export interface KamikazeAim {
  armed: boolean;
  cursor: [number, number] | null;
  busy: boolean;
  status: { ok: boolean; text: string } | null;
}

const KAMIKAZE_AIM_IDLE: KamikazeAim = { armed: false, cursor: null, busy: false, status: null };

// Drawing a fence polygon: armed by the Fence panel, then fed by map taps or by
// typed lat/lon — both land in the same `points` buffer, so a polygon can mix
// tapped and typed vertices. Committing moves it into the draft as one shape.
export interface FenceDraw {
  active: boolean;
  inclusion: boolean;
  points: [number, number][];
}

const FENCE_DRAW_IDLE: FenceDraw = { active: false, inclusion: true, points: [] };

// A fence polygon needs an interior; the FC rejects fewer than three vertices.
export const MIN_FENCE_POINTS = 3;

// Ruler: click points on the map to measure along a path. Purely a display
// aid — it never touches the mission, the fence, or the aircraft.
export interface MeasureState {
  active: boolean;
  points: [number, number][];
}

const MEASURE_IDLE: MeasureState = { active: false, points: [] };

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

  // Geofence as the aircraft currently holds it (latched by mavros, pushed on
  // the "geofence" event). Read-only — the editable copy is fenceDraft.
  geofence: GeofenceData;

  // Fence editor: the draft the panel edits and Write uploads, plus the
  // in-progress polygon being tapped/typed. Separate from `geofence` for the
  // same reason missionDraft is separate from the live mission — editing must
  // not be clobbered by the next push from the FC.
  fenceDraft: FenceShape[];
  fenceDraw: FenceDraw;

  // Map ruler (see MeasureState).
  measure: MeasureState;

  // "Fly here": when armed, the next map click sends a GUIDED navigate goal.
  // throttle: cruise throttle % for the GUIDED goto; <= 0 = keep current.
  flyHere: { armed: boolean; alt: number; throttle: number };
  // The last GUIDED target sent from the map, shown as a marker until the
  // navigate action finishes.
  navTarget: [number, number] | null;
  // Result of the last "fly here" goto, shown beside the button so a
  // rejected/failed request isn't silently discarded.
  flyHereStatus: { ok: boolean; text: string } | null;

  // Autoland placement: "Land" arms it, then two map clicks (touchdown, then a
  // point on the side the aircraft approaches from) define the approach.
  // `cursor` is the live mouse position that the rubber-band line follows while
  // picking the direction.
  landPlan: LandPlan;

  // Kamikaze run-in aiming: "Kamikaze" arms it, one map click sets the side the
  // dive approaches the QR from and starts the behaviour with that heading.
  kamikazeAim: KamikazeAim;

  // Chase Dubins jamming-avoidance path (lat/lon). Empty when no chase is
  // actively routing around a jamming zone.
  plannedPath: [number, number][];

  // Live kamikaze QR-dive status (from mripat, streamed while diving). null
  // until the first status arrives / after the mission ends.
  kamikaze: KamikazeStatus | null;

  setWsConnected: (v: boolean) => void;
  setConfig: (c: AppConfig) => void;
  ingest: (event: WsEvent) => void;
  // Drop everything the event stream produced, keeping what the operator is
  // editing. Playback rewinds with this, then re-folds from the recording's
  // start; leaving playback uses it to clear the replay off the live view.
  resetLive: () => void;
  clearTrail: () => void;

  setMissionDraft: (wps: Waypoint[]) => void;
  addWaypoint: (lat: number, lon: number) => void;
  updateWaypoint: (index: number, patch: Partial<Waypoint>) => void;
  removeWaypoint: (index: number) => void;
  setMissionEdit: (v: boolean) => void;
  setFlyHere: (patch: Partial<{ armed: boolean; alt: number; throttle: number }>) => void;
  setNavTarget: (t: [number, number] | null) => void;
  setFlyHereStatus: (s: { ok: boolean; text: string } | null) => void;
  setLandPlan: (patch: Partial<LandPlan>) => void;
  // Back to idle but keeping `status`, so the result of the push it just made
  // stays on screen after the gesture ends.
  cancelLandPlan: () => void;
  setKamikazeAim: (patch: Partial<KamikazeAim>) => void;
  cancelKamikazeAim: () => void;

  setFenceDraft: (shapes: FenceShape[]) => void;
  removeFenceShape: (index: number) => void;
  // The inclusion <-> exclusion conversion. Only polygons and circles carry the
  // distinction; anything else is left alone.
  setFenceInclusion: (index: number, inclusion: boolean) => void;
  moveFenceVertex: (shape: number, vertex: number, lat: number, lon: number) => void;
  startFenceDraw: (inclusion: boolean) => void;
  addFenceDrawPoint: (lat: number, lon: number) => void;
  undoFenceDrawPoint: () => void;
  commitFenceDraw: () => void;
  cancelFenceDraw: () => void;

  toggleMeasure: () => void;
  addMeasurePoint: (lat: number, lon: number) => void;
  undoMeasurePoint: () => void;
  clearMeasure: () => void;
}

// Everything `ingest` writes, and nothing else: the mission/fence drafts and
// the map gestures are the operator's work and a rewind must not throw them
// away. A factory rather than a constant so no two resets share nested objects.
type LiveState = Pick<
  AppState,
  | "vehicle"
  | "mission"
  | "trail"
  | "log"
  | "actions"
  | "lastActionName"
  | "server"
  | "camera"
  | "link"
  | "geofence"
  | "plannedPath"
  | "kamikaze"
>;

const liveInitial = (): LiveState => ({
  vehicle: null,
  mission: { current_seq: 0, count: 0 },
  trail: [],
  log: [],
  actions: {},
  lastActionName: null,
  server: { jamming: [], qr: null, adversaries: [], health: null, planeLink: null },
  camera: null,
  link: null,
  geofence: { shapes: [], count: 0 },
  plannedPath: [],
  kamikaze: null,
});

export const useStore = create<AppState>((set) => ({
  ...liveInitial(),
  wsConnected: false,
  config: null,
  missionDraft: [],
  missionEdit: false,
  fenceDraft: [],
  fenceDraw: FENCE_DRAW_IDLE,
  measure: MEASURE_IDLE,
  flyHere: { armed: false, alt: 50, throttle: 0 },
  navTarget: null,
  flyHereStatus: null,
  landPlan: LAND_PLAN_IDLE,
  kamikazeAim: KAMIKAZE_AIM_IDLE,

  setWsConnected: (v) => set({ wsConnected: v }),
  setConfig: (c) => set({ config: c }),
  resetLive: () => set(liveInitial()),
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
  setFlyHereStatus: (s) => set({ flyHereStatus: s }),
  setLandPlan: (patch) => set((s) => ({ landPlan: { ...s.landPlan, ...patch } })),
  cancelLandPlan: () =>
    set((s) => ({ landPlan: { ...LAND_PLAN_IDLE, status: s.landPlan.status } })),
  setKamikazeAim: (patch) => set((s) => ({ kamikazeAim: { ...s.kamikazeAim, ...patch } })),
  cancelKamikazeAim: () =>
    set((s) => ({ kamikazeAim: { ...KAMIKAZE_AIM_IDLE, status: s.kamikazeAim.status } })),

  setFenceDraft: (shapes) => set({ fenceDraft: shapes }),
  removeFenceShape: (index) =>
    set((s) => ({ fenceDraft: s.fenceDraft.filter((_, i) => i !== index) })),
  setFenceInclusion: (index, inclusion) =>
    set((s) => ({
      fenceDraft: s.fenceDraft.map((sh, i) =>
        i === index && (sh.kind === "polygon" || sh.kind === "circle")
          ? { ...sh, inclusion }
          : sh,
      ),
    })),
  moveFenceVertex: (shape, vertex, lat, lon) =>
    set((s) => ({
      fenceDraft: s.fenceDraft.map((sh, i) =>
        i === shape && sh.kind === "polygon"
          ? { ...sh, points: sh.points.map((p, j) => (j === vertex ? [lat, lon] : p)) }
          : sh,
      ),
    })),
  // Switching type mid-draw is a conversion, not a restart: the vertices placed
  // so far are kept, so an exclusion polygon can become an inclusion one (and
  // back) without re-tapping it.
  startFenceDraw: (inclusion) =>
    set((s) => ({
      fenceDraw: {
        active: true,
        inclusion,
        points: s.fenceDraw.active ? s.fenceDraw.points : [],
      },
      // Mirror of toggleMeasure: the ruler also eats map clicks, so only one of
      // the two can be armed at a time.
      measure: s.measure.active ? MEASURE_IDLE : s.measure,
    })),
  addFenceDrawPoint: (lat, lon) =>
    set((s) => ({ fenceDraw: { ...s.fenceDraw, points: [...s.fenceDraw.points, [lat, lon]] } })),
  undoFenceDrawPoint: () =>
    set((s) => ({ fenceDraw: { ...s.fenceDraw, points: s.fenceDraw.points.slice(0, -1) } })),
  commitFenceDraw: () =>
    set((s) => {
      if (s.fenceDraw.points.length < MIN_FENCE_POINTS) return {};
      const shape: FenceShape = {
        kind: "polygon",
        inclusion: s.fenceDraw.inclusion,
        points: s.fenceDraw.points,
      };
      return { fenceDraft: [...s.fenceDraft, shape], fenceDraw: FENCE_DRAW_IDLE };
    }),
  cancelFenceDraw: () => set({ fenceDraw: FENCE_DRAW_IDLE }),

  // Arming the ruler disarms fence drawing: both consume map clicks, and a
  // click that did two things at once is never what was meant.
  toggleMeasure: () =>
    set((s) => {
      const active = !s.measure.active;
      return {
        measure: active ? { active: true, points: [] } : MEASURE_IDLE,
        fenceDraw: active ? FENCE_DRAW_IDLE : s.fenceDraw,
      };
    }),
  addMeasurePoint: (lat, lon) =>
    set((s) => ({ measure: { ...s.measure, points: [...s.measure.points, [lat, lon]] } })),
  undoMeasurePoint: () =>
    set((s) => ({ measure: { ...s.measure, points: s.measure.points.slice(0, -1) } })),
  clearMeasure: () => set((s) => ({ measure: { ...s.measure, points: [] } })),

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
        case "geofence":
          return { geofence: event.data };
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
            case "plane_link":
              return {
                server: {
                  ...s.server,
                  planeLink: {
                    ok: d.ok, latency_ms: d.latency_ms, url: d.url,
                    error: d.error, at: Date.now(),
                  },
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
