"""Geofence helpers: conversion between the flat fence-item list mavros carries
and the grouped shape JSON the GCS draws and edits.

The FC stores a geofence as a flat sequence of mission items of MAV_MISSION_TYPE
FENCE, exactly like a mission. A polygon is not one item: it is N consecutive
vertex items that all carry the same command and the same vertex count in
param1. Circles and the return point are single items. The map wants shapes, so
this module does the grouping in one place, on the way out, and undoes it on the
way in.
"""
from __future__ import annotations

# MAV_CMD ids for MAV_MISSION_TYPE_FENCE items.
CMD_RETURN_POINT = 5000
CMD_POLY_INCLUSION = 5001
CMD_POLY_EXCLUSION = 5002
CMD_CIRCLE_INCLUSION = 5003
CMD_CIRCLE_EXCLUSION = 5004

# Fence items are absolute-position items: MAV_FRAME_GLOBAL, which is also the
# frame whose encode factor (1e7) keeps lat/lon in degrees across mavros.
FRAME_GLOBAL = 0

_POLY_CMDS = {CMD_POLY_INCLUSION: True, CMD_POLY_EXCLUSION: False}
_CIRCLE_CMDS = {CMD_CIRCLE_INCLUSION: True, CMD_CIRCLE_EXCLUSION: False}

# A polygon fence with fewer than three vertices has no interior; ArduPilot
# rejects the upload rather than storing it.
MIN_POLYGON_POINTS = 3


def items_to_shapes(waypoints) -> list[dict]:
    """Flat mavros_msgs/Waypoint fence items -> grouped shapes.

    Vertices are grouped by the count each item declares in param1, which is how
    the firmware itself reads them back: consecutive vertex items of one command
    belong to the same polygon until that many have been seen, then the next one
    opens a new polygon. A count the FC never filled in (0) would group every
    vertex into one polygon, so it falls back to "consecutive run of the same
    command" instead.

    Anything unrecognised is passed through as {"kind": "unknown"} rather than
    dropped: the operator must be able to see that the fence on the aircraft has
    something in it the GCS did not draw, before a write replaces it.
    """
    shapes: list[dict] = []
    open_poly: dict | None = None
    open_cmd: int | None = None
    open_count = 0
    for wp in waypoints:
        cmd = int(wp.command)
        lat, lon = float(wp.x_lat), float(wp.y_long)

        if cmd in _POLY_CMDS:
            count = int(wp.param1)
            # The open polygon is finished when it holds the number of vertices
            # it declared, or when this vertex declares a different count — two
            # adjacent polygons of the same kind are only told apart by that.
            full = (open_poly is not None and open_count > 0
                    and (len(open_poly["points"]) >= open_count or count != open_count))
            if open_poly is None or open_cmd != cmd or full:
                open_poly = {"kind": "polygon", "inclusion": _POLY_CMDS[cmd],
                             "points": []}
                open_cmd, open_count = cmd, count
                shapes.append(open_poly)
            open_poly["points"].append([lat, lon])
            continue

        open_poly, open_cmd, open_count = None, None, 0
        if cmd in _CIRCLE_CMDS:
            shapes.append({"kind": "circle", "inclusion": _CIRCLE_CMDS[cmd],
                           "lat": lat, "lon": lon, "radius": float(wp.param1)})
        elif cmd == CMD_RETURN_POINT:
            # ArduPilot stores only the return point's lat/lon — the altitude it
            # returns is always 0 regardless of what was uploaded (the fence
            # return altitude lives in the FENCE_RET_ALT parameter instead).
            # Verified against SITL: written 60 m, read back 0 m.
            shapes.append({"kind": "return_point", "lat": lat, "lon": lon,
                           "alt": float(wp.z_alt)})
        else:
            shapes.append({"kind": "unknown", "command": cmd,
                           "lat": lat, "lon": lon, "param1": float(wp.param1)})

    return shapes


def shapes_to_items(shapes) -> list[dict]:
    """Grouped shapes -> flat waypoint dicts for missions.dict_to_wp.

    Raises ValueError on a shape the FC would reject, so the write fails here
    with a message the operator can act on instead of half-uploading a fence.
    """
    items: list[dict] = []
    for i, s in enumerate(shapes):
        kind = str(s.get("kind", ""))
        inclusion = bool(s.get("inclusion", True))
        if kind == "polygon":
            points = list(s.get("points") or [])
            if len(points) < MIN_POLYGON_POINTS:
                raise ValueError(
                    f"shape {i + 1}: a polygon fence needs at least "
                    f"{MIN_POLYGON_POINTS} points, got {len(points)}")
            cmd = CMD_POLY_INCLUSION if inclusion else CMD_POLY_EXCLUSION
            for lat, lon in points:
                items.append(_item(cmd, float(lat), float(lon), param1=len(points)))
        elif kind == "circle":
            radius = float(s.get("radius", 0.0))
            if radius <= 0:
                raise ValueError(f"shape {i + 1}: a circle fence needs a radius > 0")
            cmd = CMD_CIRCLE_INCLUSION if inclusion else CMD_CIRCLE_EXCLUSION
            items.append(_item(cmd, float(s.get("lat", 0.0)), float(s.get("lon", 0.0)),
                               param1=radius))
        elif kind == "return_point":
            items.append(_item(CMD_RETURN_POINT, float(s.get("lat", 0.0)),
                               float(s.get("lon", 0.0)), alt=float(s.get("alt", 0.0))))
        else:
            raise ValueError(f"shape {i + 1}: cannot write shape of kind {kind!r}")
    return items


def _item(command: int, lat: float, lon: float, param1: float = 0.0,
          alt: float = 0.0) -> dict:
    return {
        "frame": FRAME_GLOBAL,
        "command": command,
        "is_current": False,
        "autocontinue": True,
        "param1": param1,
        "param2": 0.0,
        "param3": 0.0,
        "param4": 0.0,
        "lat": lat,
        "lon": lon,
        "alt": alt,
    }
