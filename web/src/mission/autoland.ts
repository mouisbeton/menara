// Autoland approach generator.
//
// The profile is lifted from missions/autoland_example2.mission items 11-16,
// the revised known-good straight-in approach for this airframe: a single
// constant bearing onto the touchdown point, stepping down 45 -> 25 -> 10 -> 5
// before NAV_LAND. Only the bearing is chosen at run time; the ladder itself is
// fixed so every generated approach flies the profile already known to work.
//
// The revision lengthened the upper half against the first autoland_example
// (45 m gate 352 -> 517 m, 25 m gate 263 -> 304 m) while leaving the 10 m and
// 5 m gates exactly where they were. That trades the old ~12.5 deg height-bleed
// for a much gentler 5.4 / 7.8 deg, keeping the 3.3 deg and 2.1 deg final legs.
import type { Waypoint } from "../api/types";
import { bearingDeg, destination, type LatLon } from "./geo";

// Descent gates, as (metres back from touchdown, relative altitude).
const LADDER: ReadonlyArray<readonly [number, number]> = [
  [517, 45],
  [304, 25],
  [194, 10],
  [107, 5],
];

const LAND_ALT = 1; // matches the example file's NAV_LAND z

const FRAME_GLOBAL_REL_ALT = 3;
const CMD_WAYPOINT = 16;
const CMD_LAND = 21;
const CMD_CHANGE_SPEED = 178;

// Total items a generated approach adds to the mission: the ladder, the
// DO_CHANGE_SPEED, and NAV_LAND.
export const AUTOLAND_LENGTH = LADDER.length + 2;

// How far back from touchdown the approach begins — used to draw the preview.
export const APPROACH_LENGTH_M = LADDER[0][0];

function wp(command: number, at: LatLon, alt: number): Waypoint {
  return {
    frame: FRAME_GLOBAL_REL_ALT,
    command,
    is_current: false,
    autocontinue: true,
    param1: 0,
    param2: 0,
    param3: 0,
    param4: 0,
    lat: at[0],
    lon: at[1],
    alt,
  };
}

/** Bearing the aircraft flies on final, given the point it approaches from. */
export function approachCourse(touchdown: LatLon, from: LatLon): number {
  return bearingDeg(from, touchdown);
}

/**
 * The descent ladder plus NAV_LAND, laid out along `course` onto `touchdown`.
 * `from` only sets the direction — its distance is ignored, because the ladder
 * length is fixed by the known-good profile.
 */
export function buildAutoland(touchdown: LatLon, from: LatLon): Waypoint[] {
  const course = approachCourse(touchdown, from);
  const back = (course + 180) % 360;
  const gates = LADDER.map(([d, alt]) => wp(CMD_WAYPOINT, destination(touchdown, back, d), alt));
  // DO_CHANGE_SPEED with every param zero, exactly as the reference files emit
  // it between the last gate and NAV_LAND. Carries no coordinate.
  const changeSpeed = wp(CMD_CHANGE_SPEED, [0, 0], 0);
  return [...gates, changeSpeed, wp(CMD_LAND, touchdown, LAND_ALT)];
}

/**
 * True when `mission` ends with a block this module generated: NAV_LAND preceded
 * by the ladder, matching command and altitude exactly. Used to replace a
 * previous approach instead of stacking a second one behind it. Deliberately an
 * exact-shape test rather than a heuristic — a hand-built approach that happens
 * to end in NAV_LAND is left alone.
 */
export function endsWithGeneratedApproach(mission: Waypoint[]): boolean {
  if (mission.length < AUTOLAND_LENGTH) return false;
  const tail = mission.slice(mission.length - AUTOLAND_LENGTH);
  const land = tail[tail.length - 1];
  if (land.command !== CMD_LAND || land.alt !== LAND_ALT) return false;
  if (tail[tail.length - 2].command !== CMD_CHANGE_SPEED) return false;
  return LADDER.every(
    ([, alt], i) => tail[i].command === CMD_WAYPOINT && tail[i].alt === alt,
  );
}
