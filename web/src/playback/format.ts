// Reading side of the recorder's JSONL format (see menara/recorder.py).
//
// One JSON object per line. The first is a header; the rest are timestamped
// wrappers around either a websocket event (exactly the shapes the live stream
// carries), a snapshot of state the stream never carries, or an operator
// command.
import type { WsEvent } from "../api/types";

export const SCHEMA_VERSION = 1;

export interface RecordingHeader {
  type: "header";
  v: number;
  started: number; // unix seconds
  config: Record<string, unknown> & { prefix?: string; team_number?: number };
}

export interface SnapshotPayload {
  type: "snapshot";
  name: string;
  data: unknown;
}

export interface CommandPayload {
  type: "command";
  method: string;
  path: string;
  body: unknown;
  status: number;
  ms: number;
}

export type RecordedPayload = WsEvent | SnapshotPayload | CommandPayload;

export interface RecordedLine {
  t: number; // seconds since the header's `started`, monotonic
  wall: number; // unix seconds, for lining a replay up against the tlog
  e: RecordedPayload;
}

export interface Recording {
  name: string;
  header: RecordingHeader;
  lines: RecordedLine[];
  duration: number;
  /** Lines that could not be parsed — see the note in `parseRecording`. */
  skipped: number;
}

export function parseRecording(name: string, text: string): Recording {
  let header: RecordingHeader | null = null;
  const lines: RecordedLine[] = [];
  let skipped = 0;

  for (const row of text.split("\n")) {
    if (!row) continue;
    let obj: unknown;
    try {
      obj = JSON.parse(row);
    } catch {
      // A recording ended by a power loss has a torn final line, and everything
      // before it is still good. Tolerating that is the whole reason the format
      // is one object per line rather than one JSON document.
      skipped += 1;
      continue;
    }
    const rec = obj as Partial<RecordedLine> & Partial<RecordingHeader>;
    if (rec.type === "header") {
      header = obj as RecordingHeader;
    } else if (typeof rec.t === "number" && rec.e) {
      lines.push(obj as RecordedLine);
    } else {
      skipped += 1;
    }
  }

  if (!header) throw new Error("not a menara recording: no header line");
  if (header.v > SCHEMA_VERSION) {
    throw new Error(`recording is schema v${header.v}, this GCS reads v${SCHEMA_VERSION}`);
  }
  if (lines.length === 0) throw new Error("recording contains no events");

  return { name, header, lines, duration: lines[lines.length - 1].t, skipped };
}

/** One operator command as a message-log line: `vehicle/mode {"mode":"GUIDED"}`. */
export function commandText(c: CommandPayload): string {
  const target = c.path.replace(/^\/api\//, "");
  const arg = c.body == null ? "" : ` ${JSON.stringify(c.body)}`;
  const failed = c.status >= 400 ? ` → ${c.status}` : "";
  return `${target}${arg}${failed}`;
}

/** mm:ss for the transport readout. Recordings are minutes-to-hours long. */
export function clock(seconds: number): string {
  const s = Math.max(0, Math.floor(seconds));
  const h = Math.floor(s / 3600);
  const mm = String(Math.floor((s % 3600) / 60)).padStart(2, "0");
  const ss = String(s % 60).padStart(2, "0");
  return h > 0 ? `${h}:${mm}:${ss}` : `${mm}:${ss}`;
}
