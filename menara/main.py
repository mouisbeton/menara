"""menara entrypoint: run an rclpy node in a background thread and uvicorn in
the foreground, bridged by the Hub.

Launch/CLI overrides (e.g. --port, --server-url) are applied on top of the YAML
config in memory only; they do not overwrite what the dashboard persists.
"""
from __future__ import annotations

import argparse
import sys
import threading

import rclpy
from rclpy.executors import MultiThreadedExecutor
from rclpy.utilities import remove_ros_args

from menara.api import Hub, create_app
from menara.config import Config
from menara.ros_iface import MenaraNode


def _seed_config_path() -> str | None:
    try:
        from ament_index_python.packages import get_package_share_directory
        import os
        return os.path.join(get_package_share_directory("menara"), "config", "menara.yaml")
    except Exception:
        return None


def _web_dir() -> str | None:
    try:
        from ament_index_python.packages import get_package_share_directory
        import os
        return os.path.join(get_package_share_directory("menara"), "web")
    except Exception:
        return None


def _parse_overrides(argv: list[str]) -> dict:
    p = argparse.ArgumentParser(prog="menara", add_help=False)
    p.add_argument("--config")
    p.add_argument("--prefix")
    p.add_argument("--host")
    p.add_argument("--port", type=int)
    p.add_argument("--server-url", dest="server_url")
    p.add_argument("--plane-host", dest="plane_host")
    p.add_argument("--camera-rtsp", dest="camera_rtsp")
    p.add_argument("--go2rtc-url", dest="go2rtc_url")
    args, _ = p.parse_known_args(argv[1:])

    overrides: dict = {}
    if args.prefix:
        overrides["prefix"] = args.prefix
    if args.host:
        overrides["host"] = args.host
    if args.port:
        overrides["port"] = args.port
    if args.server_url:
        overrides["server_url"] = args.server_url
    if args.plane_host:
        overrides["plane_host"] = args.plane_host
    cam = {}
    if args.camera_rtsp:
        cam["rtsp_url"] = args.camera_rtsp
    if args.go2rtc_url:
        cam["go2rtc_url"] = args.go2rtc_url
    if cam:
        overrides["camera"] = cam
    return overrides, args.config


def main():
    import uvicorn

    argv = remove_ros_args(sys.argv)
    overrides, config_override = _parse_overrides(argv)
    cfg = Config(seed_path=config_override or _seed_config_path(), overrides=overrides)

    rclpy.init(args=sys.argv)
    hub = Hub()
    node = MenaraNode(cfg, event_sink=hub.publish)

    executor = MultiThreadedExecutor()
    executor.add_node(node)
    spin_thread = threading.Thread(target=executor.spin, daemon=True, name="rclpy-spin")
    spin_thread.start()

    app = create_app(node, cfg, hub, web_dir=_web_dir())

    host = cfg.get("host", default="0.0.0.0")
    port = int(cfg.get("port", default=8000))
    node.get_logger().info(f"menara web GCS serving on http://{host}:{port}")

    try:
        uvicorn.run(app, host=host, port=port, log_level="info")
    finally:
        executor.shutdown()
        node.destroy_node()
        if rclpy.ok():
            rclpy.shutdown()


if __name__ == "__main__":
    main()
