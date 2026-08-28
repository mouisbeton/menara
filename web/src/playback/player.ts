// Transport for a recorded session.
//
// The frontend store is a pure fold over the websocket event stream, so
// playback is just that stream again, on a clock: no second rendering path, no
// playback-aware panels. Rewinding clears the folded state and re-folds from
// the start, which at menara's event rates costs a few milliseconds — cheap
// enough that keyframes would be dead weight.
import type { WsEvent } from "../api/types";
import { commandText, type RecordedLine, type Recording } from "./format";

// 4x the 5 Hz telemetry push. Finer buys nothing the eye can see.
const TICK_MS = 50;

export interface PlayerHandlers {
  event: (e: WsEvent) => void;
  /** Clear the folded state, for a rewind. */
  reset: () => void;
  time: (t: number, playing: boolean) => void;
}

export class Player {
  private timer: number | null = null;
  private cursor = 0; // index of the next line to dispatch
  private t = 0;
  private speed = 1;
  // Wall/recording time the current run of the clock started from.
  private anchorWall = 0;
  private anchorT = 0;
  private scrubTo: number | null = null;
  private scrubFrame: number | null = null;

  constructor(
    private rec: Recording,
    private on: PlayerHandlers,
  ) {
    // Dispatch the seeded snapshots so the map, mission and fence are populated
    // before the first frame instead of popping in at the first event.
    this.advanceTo(0);
    this.on.time(0, false);
  }

  get duration(): number {
    return this.rec.duration;
  }

  play(): void {
    if (this.timer !== null) return;
    if (this.t >= this.rec.duration) this.seek(0); // finished: start over
    this.anchorT = this.t;
    this.anchorWall = performance.now();
    this.timer = window.setInterval(this.tick, TICK_MS);
    this.on.time(this.t, true);
  }

  pause(): void {
    if (this.timer === null) return;
    window.clearInterval(this.timer);
    this.timer = null;
    this.on.time(this.t, false);
  }

  stop(): void {
    this.pause();
    if (this.scrubFrame !== null) window.cancelAnimationFrame(this.scrubFrame);
    this.scrubFrame = null;
  }

  setSpeed(speed: number): void {
    // Re-anchor, or the elapsed real time already on the clock gets rescaled
    // and the position jumps.
    this.anchorT = this.t;
    this.anchorWall = performance.now();
    this.speed = speed;
  }

  seek(t: number): void {
    const target = Math.max(0, Math.min(t, this.rec.duration));
    if (target < this.t) {
      this.on.reset();
      this.cursor = 0;
      this.t = 0;
    }
    this.advanceTo(target);
    this.anchorT = target;
    this.anchorWall = performance.now();
    this.on.time(this.t, this.timer !== null);
  }

  /**
   * Seek for a scrubber drag, coalesced to one per frame. A backward seek
   * re-folds the recording from the start — a few hundred milliseconds on an
   * hour-long flight — and a dragged range input fires an event per pixel, so
   * without this the drag would queue up re-folds it can never catch up with.
   */
  scrub(t: number): void {
    this.scrubTo = t;
    if (this.scrubFrame !== null) return;
    this.scrubFrame = window.requestAnimationFrame(() => {
      this.scrubFrame = null;
      const target = this.scrubTo;
      this.scrubTo = null;
      if (target !== null) this.seek(target);
    });
  }

  private tick = (): void => {
    const elapsed = ((performance.now() - this.anchorWall) / 1000) * this.speed;
    const target = this.anchorT + elapsed;
    if (target >= this.rec.duration) {
      this.advanceTo(this.rec.duration);
      this.pause();
      return;
    }
    this.advanceTo(target);
    this.on.time(this.t, true);
  };

  private advanceTo(target: number): void {
    const lines = this.rec.lines;
    while (this.cursor < lines.length && lines[this.cursor].t <= target) {
      this.dispatch(lines[this.cursor]);
      this.cursor += 1;
    }
    this.t = target;
  }

  private dispatch(line: RecordedLine): void {
    const e = line.e;
    switch (e.type) {
      case "snapshot":
        // Feed the snapshot in as the event it stands in for, so `ingest`
        // handles it with no special case. `config` and `params` are skipped:
        // the parameter editor is REST-driven and is not part of a telemetry
        // replay, and config is read from the header instead.
        if (e.name === "vehicle") this.on.event({ type: "telemetry", data: e.data as never });
        else if (e.name === "mission") this.on.event({ type: "mission", data: e.data as never });
        else if (e.name === "geofence") this.on.event({ type: "geofence", data: e.data as never });
        return;
      case "command":
        // Surfaced through the existing message log rather than a panel of its
        // own: on review, what we commanded belongs in the same timeline as
        // what the aircraft said back.
        this.on.event({
          type: "statustext",
          severity: e.status >= 400 ? 4 : 6,
          level: "cmd",
          text: commandText(e),
          stamp: line.wall,
        });
        return;
      default:
        this.on.event(e as WsEvent);
    }
  }
}
