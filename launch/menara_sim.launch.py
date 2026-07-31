"""Launch the menara ground-station backend for BENCH / SIM mode (FastDDS).

Use this instead of menara.launch.py when everything runs on ONE PC against
SITL + gz (`ros2 launch bacok single_sim.launch.py` / `multi_sim` / `sim_only`).

Why a separate entry point — DDS vendors do not interoperate for discovery:

  * menara.launch.py defaults to rmw_cyclonedds_cpp because the REAL deployment
    needs to match the vendor embedded in zenoh-bridge-ros2dds, which hardcodes
    CycloneDDS's request-header wire format when routing ROS 2 services (a
    FastDDS-framed request is silently dropped, so mission pull/push, arm and
    set_mode all time out). See CYCLONE_MIGRATION_PI_TASK.md.

  * The sim stack (mavros, bacok, gece_es, mripat, the ros_gz bridges) runs on
    the ROS default rmw_fastrtps_cpp. Point a CycloneDDS menara at it and the
    ROS graph looks completely EMPTY: no telemetry, no HUD, no map marker, and
    no video either — the ros_cam_to_rtsp bridge is a child of this process, so
    it inherits the vendor, subscribes to nothing, never pushes RTSP into
    go2rtc, and the camera tab stays black with `producers: null`.

So: Cyclone for the plane, FastDDS for the sim. This file pins the vendor
explicitly rather than inheriting it, so a stray `RMW_IMPLEMENTATION` exported
in the shell (very easy to have lying around after working on the plane) cannot
silently break bench mode. CYCLONEDDS_URI is forced empty for the same reason —
it is unused under FastDDS, but leaving a stale one set is just noise.

Everything else (prefix, port, server_url, camera settings) behaves exactly as
in menara.launch.py; args are forwarded straight through.

Example:
  ros2 launch menara menara_sim.launch.py
  ros2 launch menara menara_sim.launch.py prefix:=plane1 port:=8000 \
       server_url:=http://localhost:3000

If you ever DO want a Cyclone bench graph (to exercise the same vendor you
fly), don't use this file — run the sim itself on CycloneDDS instead, and note
that the shipped ground_localhost.xml will not survive it as-is: a ~25-node sim
blows past Cyclone's default MaxAutoParticipantIndex of 9 and every new
participant dies with "Failed to find a free participant index for domain 0".
"""
from launch import LaunchDescription
from launch.actions import DeclareLaunchArgument, IncludeLaunchDescription
from launch.launch_description_sources import PythonLaunchDescriptionSource
from launch.substitutions import LaunchConfiguration, PathJoinSubstitution
from launch_ros.substitutions import FindPackageShare

# Forwarded verbatim to menara.launch.py. Deliberately excludes `rmw` and
# `cyclonedds_uri` — pinning those is the entire point of this file.
PASSTHROUGH = {
    "prefix": "plane1",
    "host": "0.0.0.0",
    "port": "8000",
    "server_url": "",
    "plane_host": "",
    "camera_rtsp": "",
    "go2rtc_url": "",
}


def generate_launch_description():
    base_launch = PathJoinSubstitution([
        FindPackageShare("menara"), "launch", "menara.launch.py",
    ])

    decls = [DeclareLaunchArgument(k, default_value=v)
             for k, v in PASSTHROUGH.items()]

    forwarded = {k: LaunchConfiguration(k) for k in PASSTHROUGH}
    # Empty cyclonedds_uri: harmlessly ignored by FastDDS, and stops a stale
    # CYCLONEDDS_URI from the launching shell reaching the process.
    forwarded["rmw"] = "rmw_fastrtps_cpp"
    forwarded["cyclonedds_uri"] = ""

    return LaunchDescription(decls + [
        IncludeLaunchDescription(
            PythonLaunchDescriptionSource(base_launch),
            launch_arguments=forwarded.items(),
        ),
    ])
