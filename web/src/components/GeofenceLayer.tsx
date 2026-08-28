import { memo, useEffect } from "react";
import { Circle, CircleMarker, Marker, Polygon, Polyline, Tooltip, useMapEvents } from "react-leaflet";
import L from "leaflet";
import { useStore } from "../state/store";
import type { FenceShape } from "../api/types";
import { destination } from "../mission/geo";

// One rule, both directions: RED IS WHERE THE AIRCRAFT MAY NOT BE. For an
// exclusion that is the inside of the shape; for an inclusion it is everything
// OUTSIDE it. Shading the forbidden side rather than the permitted one is what
// makes the two kinds readable at a glance without consulting a legend.
const INCLUSION = "#147d4e";
const EXCLUSION = "#c62f22";

function shapeColor(inclusion: boolean): string {
  return inclusion ? INCLUSION : EXCLUSION;
}

// A ring big enough to cover any view, used as the outer ring of the
// inclusion shading so the fence itself can be punched out of it as a hole.
// Latitude stops at Web Mercator's limit (~85.05) — beyond that the projection
// diverges and Leaflet renders the ring badly.
const WORLD_RING: [number, number][] = [
  [-85, -180],
  [-85, 180],
  [85, 180],
  [85, -180],
];

// Leaflet paths render with fill-rule evenodd, so [outer, inner] is a hole
// regardless of which way either ring winds — no need to reverse anything.
function outsideOf(ring: [number, number][]): [number, number][][] {
  return [WORLD_RING, ring];
}

// A circle as a polygon ring, so an inclusion circle can be punched out of the
// shading the same way a polygon is (L.Circle cannot carry a hole).
function circleRing(lat: number, lon: number, radiusM: number, steps = 64): [number, number][] {
  const out: [number, number][] = [];
  for (let i = 0; i < steps; i += 1) {
    out.push(destination([lat, lon], (360 * i) / steps, radiusM));
  }
  return out;
}

// Inclusion boundaries are drawn heavier: with the forbidden side shaded, the
// boundary is the thing the operator actually flies to, not just a fill edge.
const INCLUSION_WEIGHT = 4;
const EXCLUSION_WEIGHT = 2;

const SHADE_OPACITY = 0.16;

// The live fence on the aircraft is drawn thin, dashed and hollow; the draft is
// drawn solid on top. When they agree that reads as one fence, and when they
// differ the operator can see exactly what a Write would change.
function liveStyle(inclusion: boolean) {
  return {
    color: shapeColor(inclusion),
    weight: inclusion ? 2.5 : 1.5,
    opacity: 0.55,
    fill: false,
    dashArray: "4 4",
  };
}

// Inclusion carries no fill of its own — the red shading outside it is drawn as
// a separate path (see InclusionShade), so filling the interior too would just
// mute the boundary.
function draftStyle(inclusion: boolean) {
  return inclusion
    ? { color: INCLUSION, weight: INCLUSION_WEIGHT, fill: false }
    : {
        color: EXCLUSION,
        weight: EXCLUSION_WEIGHT,
        fillColor: EXCLUSION,
        fillOpacity: SHADE_OPACITY,
      };
}

/** Red everywhere except inside `ring` — the forbidden side of an inclusion. */
function InclusionShade({ ring }: { ring: [number, number][] }) {
  return (
    <Polygon
      positions={outsideOf(ring)}
      // stroke:false — the outer ring is a rendering device, not a boundary;
      // stroking it would draw a box around the world.
      pathOptions={{ stroke: false, fillColor: EXCLUSION, fillOpacity: SHADE_OPACITY }}
      interactive={false}
    />
  );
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
        {/* Only the draft shades: with both the live copy and the draft shading
            the same area the reds would stack into a darker, meaningless tone. */}
        {draft && inc && shape.points.length >= 3 && <InclusionShade ring={shape.points} />}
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
      <>
        {draft && shape.inclusion && shape.radius > 0 && (
          <InclusionShade ring={circleRing(shape.lat, shape.lon, shape.radius)} />
        )}
        <Circle
          center={[shape.lat, shape.lon]}
          radius={shape.radius}
          pathOptions={draft ? draftStyle(shape.inclusion) : liveStyle(shape.inclusion)}
        >
          <Tooltip sticky>{label(shape)} · {shape.radius.toFixed(0)} m</Tooltip>
        </Circle>
      </>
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
