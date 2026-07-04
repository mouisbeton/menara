#!/usr/bin/env python3
"""Bridge a ROS sensor_msgs/Image topic to an RTSP stream via ffmpeg, so the
menara camera tab works in simulation (where the camera is a ROS topic, not a
real RTSP camera).

Pipeline: subscribe to the image topic -> pipe raw frames into ffmpeg ->
ffmpeg publishes RTSP into go2rtc's built-in RTSP server (rtsp://<host>:8554/<name>).
Then in the dashboard set go2rtc URL to http://<host>:1984 and RTSP URL to
rtsp://<host>:8554/<name> (or just leave the go2rtc config pointing at it).

Usage:
  ros2 run menara ros_cam_to_rtsp   # if installed as an entry point, or:
  python3 ros_cam_to_rtsp.py --topic /plane1/camera --name cam --host 127.0.0.1 --fps 15

Requires: ffmpeg on PATH, go2rtc running (its RTSP server listens on :8554).
"""
from __future__ import annotations

import argparse
import subprocess
import sys

import rclpy
from rclpy.node import Node
from rclpy.qos import qos_profile_sensor_data
from sensor_msgs.msg import Image

# ROS image encoding -> ffmpeg input pixel format.
_PIXFMT = {"rgb8": "rgb24", "bgr8": "bgr24", "mono8": "gray", "8UC1": "gray", "8UC3": "bgr24"}


class CamBridge(Node):
    def __init__(self, topic: str, name: str, host: str, fps: int):
        super().__init__("ros_cam_to_rtsp")
        self.name = name
        self.host = host
        self.fps = fps
        self.proc: subprocess.Popen | None = None
        self.dims: tuple[int, int, str] | None = None
        self.create_subscription(Image, topic, self._on_image, qos_profile_sensor_data)
        self.get_logger().info(f"bridging {topic} -> rtsp://{host}:8554/{name} (start a viewer to see it)")

    def _start_ffmpeg(self, w: int, h: int, encoding: str) -> None:
        pix = _PIXFMT.get(encoding)
        if pix is None:
            self.get_logger().error(f"unsupported encoding '{encoding}'; supported: {list(_PIXFMT)}")
            raise SystemExit(1)
        cmd = [
            "ffmpeg", "-loglevel", "warning",
            "-f", "rawvideo", "-pixel_format", pix, "-video_size", f"{w}x{h}",
            "-framerate", str(self.fps),
            # ROS image topics are often slow/irregular (the sim camera runs ~1 Hz).
            # Timestamp each frame by its real arrival time instead of assuming a
            # fixed rate, so the stream plays at the right speed and stays live
            # rather than racing ahead and then starving (which shows as a spinner).
            "-use_wallclock_as_timestamps", "1",
            "-i", "-",
            "-vsync", "0",
            "-c:v", "libx264", "-preset", "ultrafast", "-tune", "zerolatency",
            "-pix_fmt", "yuv420p",
            # Force a keyframe every second (real time). Without this, libx264's
            # 250-frame GOP means an IDR only every few minutes at ~1 Hz, so the
            # browser's MSE player buffers forever waiting for one to start decoding.
            "-force_key_frames", "expr:gte(t,n_forced)",
            "-f", "rtsp", "-rtsp_transport", "tcp", f"rtsp://{self.host}:8554/{self.name}",
        ]
        self.get_logger().info("starting ffmpeg: " + " ".join(cmd))
        self.proc = subprocess.Popen(cmd, stdin=subprocess.PIPE)
        self.dims = (w, h, encoding)

    def _on_image(self, msg: Image) -> None:
        if self.dims is None:
            self._start_ffmpeg(msg.width, msg.height, msg.encoding)
        elif self.dims != (msg.width, msg.height, msg.encoding):
            self.get_logger().warn("image geometry changed; restarting ffmpeg")
            if self.proc:
                self.proc.terminate()
            self._start_ffmpeg(msg.width, msg.height, msg.encoding)
        if self.proc and self.proc.stdin:
            try:
                self.proc.stdin.write(bytes(msg.data))
            except BrokenPipeError:
                self.get_logger().error("ffmpeg pipe closed (is go2rtc's RTSP server up on :8554?)")
                raise SystemExit(1)


def main() -> None:
    p = argparse.ArgumentParser()
    p.add_argument("--topic", default="/plane1/camera")
    p.add_argument("--name", default="cam")
    p.add_argument("--host", default="127.0.0.1")
    p.add_argument("--fps", type=int, default=15)
    args, _ = p.parse_known_args(sys.argv[1:])

    rclpy.init()
    node = CamBridge(args.topic, args.name, args.host, args.fps)
    try:
        rclpy.spin(node)
    except KeyboardInterrupt:
        pass
    finally:
        if node.proc:
            node.proc.terminate()
        node.destroy_node()
        if rclpy.ok():
            rclpy.shutdown()


if __name__ == "__main__":
    main()
