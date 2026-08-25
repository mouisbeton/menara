import type { ParamInfo } from "../api/types";

// Curated Mission Planner-style views over the live parameter list.
//
// These name parameters explicitly, which is the one place in the editor that
// does. It stays honest by filtering every name against what the aircraft
// actually reported: a param the firmware does not have simply does not appear,
// rather than showing an empty row. That matters across firmware versions —
// ArduPlane 4.6 renamed LIM_ROLL_CD to ROLL_LIMIT_DEG and LIM_PITCH_MAX to
// PTCH_LIM_MAX_DEG, so a fixed list written against either one alone would show
// half a page of nothing on the other.

export interface ParamGroup {
  label: string;
  names: string[];
}

// --- Basic tuning ------------------------------------------------------------
// The handful an operator actually touches between flights, grouped the way
// they are reasoned about rather than alphabetically. Both the pre-4.6 and
// post-4.6 spellings are listed; only the ones present survive the filter.
const TUNING_GROUPS: ParamGroup[] = [
  {
    label: "Speed",
    names: ["AIRSPEED_CRUISE", "TRIM_ARSPD_CM", "AIRSPEED_MIN", "ARSPD_FBW_MIN",
            "AIRSPEED_MAX", "ARSPD_FBW_MAX", "AIRSPEED_STALL"],
  },
  {
    label: "Throttle",
    names: ["TRIM_THROTTLE", "THR_MIN", "THR_MAX", "THR_SLEWRATE"],
  },
  {
    label: "Attitude limits",
    names: ["ROLL_LIMIT_DEG", "LIM_ROLL_CD",
            "PTCH_LIM_MAX_DEG", "LIM_PITCH_MAX",
            "PTCH_LIM_MIN_DEG", "LIM_PITCH_MIN"],
  },
  {
    label: "Navigation",
    names: ["WP_RADIUS", "WP_LOITER_RAD", "NAVL1_PERIOD", "NAVL1_DAMPING",
            "RTL_ALTITUDE", "RTL_AUTOLAND"],
  },
  {
    label: "Energy (TECS)",
    names: ["TECS_CLMB_MAX", "TECS_SINK_MIN", "TECS_SINK_MAX", "TECS_TIME_CONST"],
  },
  {
    label: "Failsafe",
    names: ["FS_SHORT_ACTN", "FS_SHORT_TIMEOUT", "FS_LONG_ACTN", "FS_LONG_TIMEOUT",
            "BATT_LOW_VOLT", "BATT_CRT_VOLT", "BATT_FS_LOW_ACT", "BATT_FS_CRT_ACT"],
  },
];

export function tuningGroups(params: ParamInfo[]): ParamGroup[] {
  const have = new Set(params.map((p) => p.name));
  return TUNING_GROUPS
    .map((g) => ({ label: g.label, names: g.names.filter((n) => have.has(n)) }))
    .filter((g) => g.names.length > 0);
}

// --- Servo output ------------------------------------------------------------
// One row per output channel, the columns Mission Planner's Servo Output page
// shows. Channels are discovered from the live list rather than assumed to run
// 1..16, so a board reporting more (or fewer) is rendered correctly.

export const SERVO_FIELDS = ["FUNCTION", "MIN", "MAX", "TRIM", "REVERSED"] as const;
export type ServoField = (typeof SERVO_FIELDS)[number];

export interface ServoChannel {
  channel: number;
  params: Partial<Record<ServoField, ParamInfo>>;
}

const SERVO_RE = /^SERVO(\d+)_(FUNCTION|MIN|MAX|TRIM|REVERSED)$/;

export function servoChannels(params: ParamInfo[]): ServoChannel[] {
  const byChannel = new Map<number, ServoChannel>();
  for (const p of params) {
    const m = SERVO_RE.exec(p.name);
    if (!m) continue;
    const channel = Number(m[1]);
    let entry = byChannel.get(channel);
    if (!entry) {
      entry = { channel, params: {} };
      byChannel.set(channel, entry);
    }
    entry.params[m[2] as ServoField] = p;
  }
  return [...byChannel.values()].sort((a, b) => a.channel - b.channel);
}

// --- Script tables -----------------------------------------------------------
// Lua params grouped by the script that registered them, so KAM_* and KBN_*
// read as the two tables they are instead of one alphabetical run.

export function scriptGroups(params: ParamInfo[]): ParamGroup[] {
  const byScript = new Map<string, string[]>();
  for (const p of params) {
    if (p.source !== "lua") continue;
    const key = p.script ?? "unknown script";
    const names = byScript.get(key) ?? [];
    names.push(p.name);
    byScript.set(key, names);
  }
  return [...byScript.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([label, names]) => ({ label, names }));
}
