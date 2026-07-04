"""Mission helpers: conversion between mavros_msgs/Waypoint and the plain-dict
JSON shape the frontend uses. WPL 110 file I/O lives in the frontend (browser
download/upload); this module is the ROS-facing half.
"""
from __future__ import annotations

# MAV_CMD ids exposed in the mission editor, with human labels.
COMMANDS = {
    16: "WAYPOINT",
    17: "LOITER_UNLIM",
    18: "LOITER_TURNS",
    19: "LOITER_TIME",
    20: "RETURN_TO_LAUNCH",
    21: "LAND",
    22: "TAKEOFF",
    177: "DO_JUMP",
    178: "DO_CHANGE_SPEED",
}

# MAV_FRAME ids. GLOBAL_REL_ALT (3) is the sensible default for plane missions.
FRAMES = {
    0: "GLOBAL",
    3: "GLOBAL_REL_ALT",
    6: "GLOBAL_REL_ALT_INT",
    10: "GLOBAL_TERRAIN_ALT",
}


def wp_to_dict(wp) -> dict:
    return {
        "frame": int(wp.frame),
        "command": int(wp.command),
        "is_current": bool(wp.is_current),
        "autocontinue": bool(wp.autocontinue),
        "param1": float(wp.param1),
        "param2": float(wp.param2),
        "param3": float(wp.param3),
        "param4": float(wp.param4),
        "lat": float(wp.x_lat),
        "lon": float(wp.y_long),
        "alt": float(wp.z_alt),
    }


def dict_to_wp(waypoint_cls, d: dict):
    wp = waypoint_cls()
    wp.frame = int(d.get("frame", 3))
    wp.command = int(d.get("command", 16))
    wp.is_current = bool(d.get("is_current", False))
    wp.autocontinue = bool(d.get("autocontinue", True))
    wp.param1 = float(d.get("param1", 0.0))
    wp.param2 = float(d.get("param2", 0.0))
    wp.param3 = float(d.get("param3", 0.0))
    wp.param4 = float(d.get("param4", 0.0))
    wp.x_lat = float(d.get("lat", 0.0))
    wp.y_long = float(d.get("lon", 0.0))
    wp.z_alt = float(d.get("alt", 0.0))
    return wp
