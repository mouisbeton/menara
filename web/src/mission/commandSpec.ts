// Per-MAV_CMD parameter semantics. Only NAV_* commands carry a navigational
// coordinate (x=lat, y=lon, z=alt); DO_*/CONDITION_* and RETURN_TO_LAUNCH use
// param1..4 for other purposes and must NOT be plotted at their (0,0) x/y.
// Field meanings follow the MAVLink MAV_CMD spec / ArduPilot mission docs.

// `lat` and `lon` are in here because NAV_SCRIPT_TIME carries two small INTEGERS
// in the MAVLink x/y fields (AP_Mission.cpp:1384), not a position. They are the
// only way to reach arg3/arg4 from the params table.
export type ParamKey =
  | "param1" | "param2" | "param3" | "param4" | "alt" | "lat" | "lon";

export interface ParamField {
  key: ParamKey;
  label: string;
}

export interface CommandSpec {
  hasCoord: boolean;
  // Extra editable params shown in the table. For coordinate commands these
  // are optional NAV params; for non-coordinate commands these are the only
  // meaningful fields.
  params: ParamField[];
}

export const COMMAND_SPECS: Record<number, CommandSpec> = {
  16: { hasCoord: true, params: [{ key: "param1", label: "Hold s" }] }, // WAYPOINT
  17: { hasCoord: true, params: [{ key: "param3", label: "Radius m" }] }, // LOITER_UNLIM
  18: { hasCoord: true, params: [{ key: "param1", label: "Turns" }, { key: "param3", label: "Radius m" }] }, // LOITER_TURNS
  19: { hasCoord: true, params: [{ key: "param1", label: "Time s" }, { key: "param3", label: "Radius m" }] }, // LOITER_TIME
  20: { hasCoord: false, params: [] }, // RETURN_TO_LAUNCH
  21: { hasCoord: true, params: [] }, // LAND
  22: { hasCoord: true, params: [{ key: "param1", label: "Pitch °" }] }, // TAKEOFF
  177: { hasCoord: false, params: [{ key: "param1", label: "Target #" }, { key: "param2", label: "Repeat" }] }, // DO_JUMP
  178: {
    hasCoord: false,
    params: [
      { key: "param1", label: "Type (0=AS,1=GS)" },
      { key: "param2", label: "Speed m/s" },
      { key: "param3", label: "Throttle %" },
    ],
  }, // DO_CHANGE_SPEED

  // NAV_SCRIPT_TIME. hasCoord is false and that is the load-bearing part: with
  // the default spec this item gets plotted at (arg3, arg4) as if those were
  // degrees, and one drag on that marker overwrites arg3.
  42702: {
    hasCoord: false,
    params: [
      { key: "param1", label: "Script cmd #" },
      { key: "param2", label: "Timeout s" },
      { key: "lat", label: "arg3 (target WP #)" },
      { key: "lon", label: "arg4" },
    ],
  },
};

// Frame the item must carry, when the command constrains it. NAV_SCRIPT_TIME
// needs MAV_FRAME_MISSION (2): mavros scales x/y by encode_factor(frame), which
// is 1.0 only for that frame — under GLOBAL_REL_ALT arg3 transmits as
// arg3 * 1e7 and truncates to garbage in the firmware's int16_t.
export const REQUIRED_FRAME: Record<number, number> = { 42702: 2 };

const DEFAULT_SPEC: CommandSpec = { hasCoord: true, params: [] };

export function specFor(command: number): CommandSpec {
  return COMMAND_SPECS[command] ?? DEFAULT_SPEC;
}

export function hasCoordinate(command: number): boolean {
  return specFor(command).hasCoord;
}
