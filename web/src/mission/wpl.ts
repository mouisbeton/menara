// QGC WPL 110 — the tab-separated waypoint file format Mission Planner and
// QGroundControl read/write. Column order per line:
//   index  current  frame  command  p1  p2  p3  p4  x(lat)  y(lon)  z(alt)  autocontinue
import type { Waypoint } from "../api/types";

const HEADER = "QGC WPL 110";

export function toWPL(waypoints: Waypoint[]): string {
  const lines = [HEADER];
  waypoints.forEach((w, i) => {
    lines.push(
      [
        i,
        w.is_current ? 1 : 0,
        w.frame,
        w.command,
        w.param1,
        w.param2,
        w.param3,
        w.param4,
        w.lat,
        w.lon,
        w.alt,
        w.autocontinue ? 1 : 0,
      ].join("\t"),
    );
  });
  return lines.join("\n") + "\n";
}

export function fromWPL(text: string): Waypoint[] {
  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  if (lines.length === 0 || !lines[0].startsWith("QGC WPL")) {
    throw new Error("Not a QGC WPL file (missing header)");
  }
  const out: Waypoint[] = [];
  for (const line of lines.slice(1)) {
    const c = line.split(/\s+/).map(Number);
    if (c.length < 12 || c.some((n) => Number.isNaN(n))) {
      throw new Error(`Malformed waypoint line: ${line}`);
    }
    out.push({
      is_current: c[1] === 1,
      frame: c[2],
      command: c[3],
      param1: c[4],
      param2: c[5],
      param3: c[6],
      param4: c[7],
      lat: c[8],
      lon: c[9],
      alt: c[10],
      autocontinue: c[11] === 1,
    });
  }
  return out;
}

export function downloadWPL(waypoints: Waypoint[], filename = "mission.waypoints"): void {
  const blob = new Blob([toWPL(waypoints)], { type: "text/plain" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  URL.revokeObjectURL(url);
}
