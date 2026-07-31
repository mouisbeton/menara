"""Launch the menara ground-station backend.

Ground side only. On the plane, the zenoh bridge + go2rtc are started by
tools/plane_link.sh (added in a later step). In bench mode (sim + GCS on one
machine) no bridge is needed — this launch is all you run.

Example:
  ros2 launch menara menara.launch.py prefix:=plane1 port:=8000
  ros2 launch menara menara.launch.py plane_host:=10.147.20.5 \
       server_url:=http://10.147.20.10:3000
"""
import os

from ament_index_python.packages import get_package_share_directory
from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument
from launch.substitutions import LaunchConfiguration
from launch_ros.actions import Node


def generate_launch_description():
    # Default CycloneDDS config: loopback-only, installed alongside the package.
    default_cyclonedds_uri = "file://" + os.path.join(
        get_package_share_directory("menara"),
        "config", "cyclonedds", "ground_localhost.xml")

    args = {
        "prefix": "plane1",
        "host": "0.0.0.0",
        "port": "8000",
        "server_url": "",
        "plane_host": "",
        "camera_rtsp": "",
        "go2rtc_url": "",
        # DDS vendor. Default rmw_cyclonedds_cpp: zenoh-bridge-ros2dds embeds
        # CycloneDDS and hardcodes its request-header wire format when routing
        # ROS2 services, so fastrtps-framed requests are silently dropped
        # (mission pull/push, arm, set_mode all time out — the MISSION "Read"
        # button fails). menara therefore must match the bridge's vendor, and
        # mavros on the plane side must launch with the same RMW_IMPLEMENTATION
        # (see CYCLONE_MIGRATION_PI_TASK.md).
        #   All-on-one-PC bench mode (SITL + GCS, no zenoh bridge): either run
        #   SITL/mavros on CycloneDDS too, or override rmw:="" here to fall back
        #   to the ROS default vendor for a same-vendor local graph.
        "rmw": "rmw_cyclonedds_cpp",
        # CycloneDDS config for the menara process (loopback-only). Ignored when
        # rmw is not CycloneDDS. Point the ground zenoh-bridge at the same file.
        "cyclonedds_uri": default_cyclonedds_uri,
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
        # Empty value = unset for rmw, i.e. the ROS default vendor. Setting it
        # here (instead of inheriting) also shields menara from a stale
        # RMW_IMPLEMENTATION exported in the launching shell. CYCLONEDDS_URI is
        # harmlessly ignored when rmw is not CycloneDDS.
        additional_env={
            "RMW_IMPLEMENTATION": LaunchConfiguration("rmw"),
            "CYCLONEDDS_URI": LaunchConfiguration("cyclonedds_uri"),
        },
    )
    return LaunchDescription(decls + [node])
