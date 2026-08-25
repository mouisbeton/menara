import { useState } from "react";
import { api } from "../api/client";
import type { FenceShape } from "../api/types";
import { MIN_FENCE_POINTS, useStore } from "../state/store";

// Fence upload is whole-list only, so Write replaces everything on the aircraft
// with the draft. That is the FC's protocol, not a shortcut: MAV_MISSION_TYPE
// FENCE has no partial update.
export default function GeofencePanel() {
  const live = useStore((s) => s.geofence);
  const draft = useStore((s) => s.fenceDraft);
  const draw = useStore((s) => s.fenceDraw);
  const setFenceDraft = useStore((s) => s.setFenceDraft);
  const removeFenceShape = useStore((s) => s.removeFenceShape);
  const setFenceInclusion = useStore((s) => s.setFenceInclusion);
  const moveFenceVertex = useStore((s) => s.moveFenceVertex);
  const startFenceDraw = useStore((s) => s.startFenceDraw);
  const addFenceDrawPoint = useStore((s) => s.addFenceDrawPoint);
  const undoFenceDrawPoint = useStore((s) => s.undoFenceDrawPoint);
  const commitFenceDraw = useStore((s) => s.commitFenceDraw);
  const cancelFenceDraw = useStore((s) => s.cancelFenceDraw);

  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<{ text: string; ok: boolean } | null>(null);
  // Typed vertex entry, the keyboard half of the same gesture the map taps feed.
  const [typed, setTyped] = useState({ lat: "", lon: "" });

  const run = async (labelText: string, fn: () => Promise<unknown>) => {
    setBusy(true);
    setMsg(null);
    try {
      const res = await fn();
      setMsg({ text: `${labelText}: ${JSON.stringify(res)}`, ok: true });
    } catch (e) {
      setMsg({ text: `${labelText} failed: ${e instanceof Error ? e.message : String(e)}`, ok: false });
    } finally {
      setBusy(false);
    }
  };

  const onRead = () =>
    run("Read", async () => {
      const g = await api.geofence.get(true);
      setFenceDraft(g.shapes);
      return { shapes: g.shapes.length, items: g.count };
    });

  const onWrite = () => run("Write", () => api.geofence.push(draft));
  const onClear = () => run("Clear", () => api.geofence.clear());

  const onAddTyped = () => {
    const lat = Number(typed.lat);
    const lon = Number(typed.lon);
    if (!Number.isFinite(lat) || !Number.isFinite(lon) || (typed.lat === "" && typed.lon === "")) {
      setMsg({ text: "Enter a numeric lat and lon before adding a point", ok: false });
      return;
    }
    addFenceDrawPoint(lat, lon);
    setTyped({ lat: "", lon: "" });
  };

  const canCommit = draw.points.length >= MIN_FENCE_POINTS;
  // Items read off the aircraft that this GCS cannot re-encode. Writing the
  // draft would silently drop them, so Write is blocked until they are deleted
  // — an explicit decision by the operator rather than a quiet data loss.
  const unsupported = draft.filter((s) => s.kind === "unknown").length;

  return (
    <div className="mission fence">
      <div className="toolbar">
        <button disabled={busy} onClick={onRead}>Read</button>
        <button disabled={busy || draft.length === 0 || unsupported > 0} onClick={onWrite}>Write</button>
        <button disabled={busy} onClick={onClear}>Clear</button>
        <button disabled={draft.length === 0} onClick={() => setFenceDraft([])}>Clear draft</button>
      </div>

      <div className="toolbar">
        <button
          className={draw.active && draw.inclusion ? "toggle on" : "toggle"}
          onClick={() => (draw.active && draw.inclusion ? cancelFenceDraw() : startFenceDraw(true))}
        >
          Draw inclusion
        </button>
        <button
          className={draw.active && !draw.inclusion ? "toggle on" : "toggle"}
          onClick={() => (draw.active && !draw.inclusion ? cancelFenceDraw() : startFenceDraw(false))}
        >
          Draw exclusion
        </button>
      </div>

      {draw.active && (
        <div className="fence-draw">
          <div className="fence-draw-head">
            Tap the map or type coordinates to add vertices — {draw.points.length} placed
            {!canCommit && <span className="muted"> (need {MIN_FENCE_POINTS})</span>}
          </div>
          <div className="ctl-row">
            <input
              className="coord-in"
              type="number"
              step="0.0000001"
              placeholder="lat"
              value={typed.lat}
              onChange={(e) => setTyped((t) => ({ ...t, lat: e.target.value }))}
            />
            <input
              className="coord-in"
              type="number"
              step="0.0000001"
              placeholder="lon"
              value={typed.lon}
              onChange={(e) => setTyped((t) => ({ ...t, lon: e.target.value }))}
              onKeyDown={(e) => {
                if (e.key === "Enter") onAddTyped();
              }}
            />
            <button className="mini" onClick={onAddTyped}>Add point</button>
          </div>
          <div className="toolbar">
            <button disabled={draw.points.length === 0} onClick={undoFenceDrawPoint}>Undo point</button>
            <button className="primary" disabled={!canCommit} onClick={commitFenceDraw}>Finish polygon</button>
            <button onClick={cancelFenceDraw}>Cancel</button>
          </div>
        </div>
      )}

      {msg && <div className={msg.ok ? "note note-ok" : "note note-bad"}>{msg.text}</div>}

      <div className="fence-stats">
        On aircraft: <b>{live.shapes.length}</b> shapes / <b>{live.count}</b> items ·
        {" "}Draft: <b>{draft.length}</b> shapes
        {unsupported > 0 && (
          <span className="fence-warn"> · {unsupported} unsupported item(s) block Write</span>
        )}
      </div>

      <table className="wp-table">
        <thead>
          <tr>
            <th>#</th>
            <th>Type</th>
            <th>Shape</th>
            <th></th>
          </tr>
        </thead>
        <tbody>
          {draft.map((shape, i) => (
            <tr key={i}>
              <td>{i + 1}</td>
              <td>
                {shape.kind === "polygon" || shape.kind === "circle" ? (
                  <select
                    value={shape.inclusion ? "in" : "ex"}
                    onChange={(e) => setFenceInclusion(i, e.target.value === "in")}
                  >
                    <option value="in">Inclusion</option>
                    <option value="ex">Exclusion</option>
                  </select>
                ) : (
                  <span className="muted">—</span>
                )}
              </td>
              <td>
                <ShapeCell shape={shape} index={i} onMoveVertex={moveFenceVertex} />
              </td>
              <td className="row-actions">
                <button className="icon-btn del" title="Delete" onClick={() => removeFenceShape(i)}>✕</button>
              </td>
            </tr>
          ))}
          {draft.length === 0 && (
            <tr>
              <td colSpan={4} className="muted">
                No fence in the draft. Read pulls the aircraft's fence; Draw inclusion / Draw
                exclusion starts a new polygon.
              </td>
            </tr>
          )}
        </tbody>
      </table>
    </div>
  );
}

function ShapeCell({
  shape,
  index,
  onMoveVertex,
}: {
  shape: FenceShape;
  index: number;
  onMoveVertex: (shape: number, vertex: number, lat: number, lon: number) => void;
}) {
  if (shape.kind === "polygon") {
    return (
      <details className="more">
        <summary>Polygon · {shape.points.length} points</summary>
        <table className="fence-pts">
          <tbody>
            {shape.points.map(([lat, lon], j) => (
              <tr key={j}>
                <td className="muted">{j + 1}</td>
                <td>
                  <input
                    type="number"
                    step="0.0000001"
                    value={lat}
                    onChange={(e) => onMoveVertex(index, j, Number(e.target.value), lon)}
                  />
                </td>
                <td>
                  <input
                    type="number"
                    step="0.0000001"
                    value={lon}
                    onChange={(e) => onMoveVertex(index, j, lat, Number(e.target.value))}
                  />
                </td>
              </tr>
            ))}
          </tbody>
        </table>
      </details>
    );
  }
  if (shape.kind === "circle") {
    return (
      <span className="fence-desc">
        Circle · {shape.radius.toFixed(0)} m @ {shape.lat.toFixed(6)}, {shape.lon.toFixed(6)}
      </span>
    );
  }
  if (shape.kind === "return_point") {
    return (
      <span className="fence-desc">
        Return point · {shape.lat.toFixed(6)}, {shape.lon.toFixed(6)} @ {shape.alt.toFixed(0)} m
      </span>
    );
  }
  return (
    <span className="fence-desc fence-warn">
      Unsupported item (MAV_CMD {shape.command}) — delete it to enable Write
    </span>
  );
}
