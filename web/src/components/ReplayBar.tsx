import { useState } from "react";
import { clock } from "../playback/format";
import { SPEEDS, usePlayback } from "../state/playback";

// Transport for a loaded recording. It rides above the tabs rather than living
// in a panel because reviewing a flight means moving between the map, the
// mission and the fence with the scrubber still in reach.
export default function ReplayBar() {
  const recording = usePlayback((s) => s.recording);
  const playing = usePlayback((s) => s.playing);
  const time = usePlayback((s) => s.time);
  const speed = usePlayback((s) => s.speed);
  const play = usePlayback((s) => s.play);
  const pause = usePlayback((s) => s.pause);
  const scrub = usePlayback((s) => s.scrub);
  const setSpeed = usePlayback((s) => s.setSpeed);
  const exit = usePlayback((s) => s.exit);
  // Where the thumb has been dragged to, which leads the folded position: the
  // re-fold behind a backward seek cannot keep up with a 60 Hz drag, and a
  // thumb that snapped back to the folded position would fight the pointer.
  const [dragging, setDragging] = useState<number | null>(null);

  if (!recording) return null;

  // Wall clock at the cursor: what makes a replay line up against the referee
  // server's log and the tlog.
  const wall = new Date((recording.header.started + (dragging ?? time)) * 1000);

  return (
    <div className="replay-bar">
      <span className="chip chip-replay">REPLAY</span>
      <span className="replay-name" title={recording.name}>{recording.name}</span>

      <button className="replay-play" onClick={playing ? pause : play}
              title={playing ? "Pause" : "Play"}>
        {playing ? "❚❚" : "▶"}
      </button>

      <span className="replay-time">{clock(dragging ?? time)}</span>
      {/* step="any" rather than a fixed step, which snaps short of `duration`
          and leaves the last moments of a flight — usually the interesting
          ones — unreachable by dragging. */}
      <input
        className="replay-scrub"
        type="range"
        min={0}
        max={recording.duration}
        step="any"
        value={dragging ?? time}
        onChange={(e) => {
          const t = Number(e.target.value);
          setDragging(t);
          scrub(t);
        }}
        onPointerUp={() => setDragging(null)}
        onKeyUp={() => setDragging(null)}
        onBlur={() => setDragging(null)}
      />
      <span className="replay-time muted">{clock(recording.duration)}</span>

      <span className="replay-wall" title="Wall clock at the cursor">
        {wall.toLocaleTimeString()}
      </span>

      <select className="replay-speed" value={speed}
              onChange={(e) => setSpeed(Number(e.target.value))} title="Playback speed">
        {SPEEDS.map((s) => <option key={s} value={s}>{s}×</option>)}
      </select>

      <button className="txt-btn" onClick={exit} title="Back to the live aircraft">
        exit
      </button>
    </div>
  );
}
