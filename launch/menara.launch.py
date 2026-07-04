"""Launch the menara ground-station backend.

Ground side only. On the plane, the zenoh bridge + go2rtc are started by
tools/plane_link.sh (added in a later step). In bench mode (sim + GCS on one
machine) no bridge is needed — this launch is all you run.

Example:
  ros2 launch menara menara.launch.py prefix:=plane1 port:=8000
  ros2 launch menara menara.launch.py plane_host:=10.147.20.5 \
       server_url:=http://10.147.20.10:3000
"""
from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument
from launch.substitutions import LaunchConfiguration
from launch_ros.actions import Node


def generate_launch_description():
    args = {
        "prefix": "plane1",
        "host": "0.0.0.0",
        "port": "8000",
        "server_url": "",
        "plane_host": "",
        "camera_rtsp": "",
        "go2rtc_url": "",
    }
    decls = [DeclareLaunchArgument(k, default_value=v) for k, v in args.items()]

    # Only forward flags whose value is non-empty; empty ones fall back to the
    # YAML config defaults inside the process.
    cli = [
        "--prefix", LaunchConfiguration("prefix"),
        "--host", LaunchConfiguration("host"),
        "--port", LaunchConfiguration("port"),
    ]

    node = Node(
        package="menara",
        executable="menara",
        name="menara",
        output="screen",
        arguments=cli + [
            "--server-url", LaunchConfiguration("server_url"),
            "--plane-host", LaunchConfiguration("plane_host"),
            "--camera-rtsp", LaunchConfiguration("camera_rtsp"),
            "--go2rtc-url", LaunchConfiguration("go2rtc_url"),
        ],
    )
    return LaunchDescription(decls + [node])
