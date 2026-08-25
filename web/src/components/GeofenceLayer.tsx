import { memo, useEffect } from "react";
import { Circle, CircleMarker, Marker, Polygon, Polyline, Tooltip, useMapEvents } from "react-leaflet";
import L from "leaflet";
import { useStore } from "../state/store";
import type { FenceShape } from "../api/types";

// Inclusion = stay inside (green), exclusion = stay out (red). Same colour
// language as the rest of the map: green is where the aircraft may be.
const INCLUSION = "#147d4e";
const EXCLUSION = "#c62f22";

function shapeColor(inclusion: boolean): string {
  return inclusion ? INCLUSION : EXCLUSION;
}

// The live fence on the aircraft is drawn thin and hollow; the draft is drawn
// solid on top. When they agree that reads as one fence, and when they differ
// the operator can see exactly what a Write would change.
function liveStyle(inclusion: boolean) {
  return { color: shapeColor(inclusion), weight: 1.5, opacity: 0.55, fill: false, dashArray: "4 4" };
}

function draftStyle(inclusion: boolean) {
  return {
    color: shapeColor(inclusion),
    weight: 2,
    fillColor: shapeColor(inclusion),
    fillOpacity: inclusion ? 0.06 : 0.16,
  };
}

function vertexIcon(color: string): L.DivIcon {
  return L.divIcon({
    className: "fence-vertex",
    html: `<div style="width:10px;height:10px;background:${color};border:2px solid #fff;
             border-radius:50%;box-shadow:0 1px 2px rgba(0,0,0,0.45);"></div>`,
    iconSize: [14, 14],
    iconAnchor: [7, 7],
  });
}

const returnIcon = L.divIcon({
  className: "fence-return",
  html: `<div style="width:20px;height:20px;background:#8b4dc4;border:2px solid #fff;border-radius:50%;
           display:flex;align-items:center;justify-content:center;font-family:'IBM Plex Mono',monospace;
           font-size:9px;font-weight:600;color:#fff;box-shadow:0 1px 3px rgba(0,0,0,0.4);">RP</div>`,
  iconSize: [20, 20],
  iconAnchor: [10, 10],
});

function label(shape: FenceShape): string {
  if (shape.kind === "polygon") return shape.inclusion ? "Inclusion polygon" : "Exclusion polygon";
  if (shape.kind === "circle") return shape.inclusion ? "Inclusion circle" : "Exclusion circle";
  if (shape.kind === "return_point") return "Fence return point";
  return `Unsupported fence item (MAV_CMD ${shape.command})`;
}

/** One shape, drawn either as the aircraft's copy or as the editable draft. */
function ShapeShell({ shape, draft, index }: { shape: FenceShape; draft: boolean; index: number }) {
  const moveFenceVertex = useStore((s) => s.moveFenceVertex);
  const key = draft ? "d" : "l";

  if (shape.kind === "polygon") {
    const inc = shape.inclusion;
    return (
      <>
        <Polygon positions={shape.points} pathOptions={draft ? draftStyle(inc) : liveStyle(inc)}>
          <Tooltip sticky>{label(shape)} · {shape.points.length} pts</Tooltip>
        </Polygon>
        {/* Draggable handles only on the draft — the aircraft's copy is a readout. */}
        {draft &&
          shape.points.map(([lat, lon], j) => (
            <Marker
              key={`${key}${index}-${j}`}
              position={[lat, lon]}
              icon={vertexIcon(shapeColor(inc))}
              draggable
              eventHandlers={{
                dragend: (e) => {
                  const ll = (e.target as L.Marker).getLatLng();
                  moveFenceVertex(index, j, ll.lat, ll.lng);
                },
              }}
            >
              <Tooltip direction="top" offset={[0, -8]}>#{index + 1}.{j + 1}</Tooltip>
            </Marker>
          ))}
      </>
    );
  }

  if (shape.kind === "circle") {
    return (
      <Circle
        center={[shape.lat, shape.lon]}
        radius={shape.radius}
        pathOptions={draft ? draftStyle(shape.inclusion) : liveStyle(shape.inclusion)}
      >
        <Tooltip sticky>{label(shape)} · {shape.radius.toFixed(0)} m</Tooltip>
      </Circle>
    );
  }

  if (shape.kind === "return_point") {
    return (
      <Marker position={[shape.lat, shape.lon]} icon={returnIcon} opacity={draft ? 1 : 0.6}>
        <Tooltip direction="top" offset={[0, -10]}>{label(shape)} · {shape.alt.toFixed(0)} m</Tooltip>
      </Marker>
    );
  }

  // Unknown item: a plain dot at whatever coordinate it carries, so it is at
  // least visible. An item with no coordinate is not drawn — the panel lists it.
  if (shape.lat === 0 && shape.lon === 0) return null;
  return (
    <CircleMarker
      center={[shape.lat, shape.lon]}
      radius={5}
      pathOptions={{ color: "#9aa5b1", weight: 2, fillOpacity: 0.4 }}
    >
      <Tooltip>{label(shape)}</Tooltip>
    </CircleMarker>
  );
}

// Memoized for the same reason MissionLayer is: MapView re-renders at the 5 Hz
// telemetry rate, and re-rendering mid-drag would snap a vertex back.
function GeofenceLayerInner() {
  const live = useStore((s) => s.geofence.shapes);
  const draftShapes = useStore((s) => s.fenceDraft);
  const draw = useStore((s) => s.fenceDraw);
  const addFenceDrawPoint = useStore((s) => s.addFenceDrawPoint);

  const map = useMapEvents({
    click(e) {
      if (draw.active) addFenceDrawPoint(e.latlng.lat, e.latlng.lng);
    },
  });

  // Crosshair while a polygon is being tapped out, matching "fly here".
  useEffect(() => {
    const el = map.getContainer();
    el.style.cursor = draw.active ? "crosshair" : "";
    return () => {
      el.style.cursor = "";
    };
  }, [draw.active, map]);

  const drawColor = shapeColor(draw.inclusion);

  return (
    <>
      {live.map((sh, i) => <ShapeShell key={`l${i}`} shape={sh} draft={false} index={i} />)}
      {draftShapes.map((sh, i) => <ShapeShell key={`d${i}`} shape={sh} draft index={i} />)}

      {/* Polygon under construction: an open chain until it has an interior,
          then the closed shape it is about to become. */}
      {draw.points.length > 1 &&
        (draw.points.length < 3 ? (
          <Polyline positions={draw.points} pathOptions={{ color: drawColor, weight: 2, dashArray: "5 4" }} />
        ) : (
          <Polygon
            positions={draw.points}
            pathOptions={{ ...draftStyle(draw.inclusion), dashArray: "5 4" }}
          />
        ))}
      {draw.points.map(([lat, lon], i) => (
        <Marker key={`w${i}`} position={[lat, lon]} icon={vertexIcon(drawColor)}>
          <Tooltip direction="top" offset={[0, -8]}>{i + 1}</Tooltip>
        </Marker>
      ))}
    </>
  );
}

const GeofenceLayer = memo(GeofenceLayerInner);
export default GeofenceLayer;
