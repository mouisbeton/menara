#!/usr/bin/env bash
# Start the plane-side services on the mini PC:
#   - go2rtc: camera RTSP -> WebRTC/MSE for the ground station
#   - zenoh-bridge-ros2dds (connect mode): bridges the ROS graph to the ground
#     over ZeroTier (added when the remote-link step lands; started here if the
#     config exists)
#
# Usage: tools/plane_link.sh [go2rtc_config] [ground_zenoh_ip]
# Meant to be run under systemd or tmux on the companion computer.
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
GO2RTC_CONFIG="${1:-$HERE/../config/go2rtc.yaml}"
ZENOH_CONFIG="$HERE/../config/zenoh/plane.json5"

pids=()
cleanup() { for p in "${pids[@]:-}"; do kill "$p" 2>/dev/null || true; done; }
trap cleanup EXIT INT TERM

if command -v go2rtc >/dev/null 2>&1; then
  if [[ -f "$GO2RTC_CONFIG" ]]; then
    echo "[plane_link] starting go2rtc with $GO2RTC_CONFIG"
    go2rtc -config "$GO2RTC_CONFIG" & pids+=("$!")
  else
    echo "[plane_link] starting go2rtc (no config file at $GO2RTC_CONFIG; using API config)"
    go2rtc & pids+=("$!")
  fi
else
  echo "[plane_link] WARNING: go2rtc not found on PATH — camera will be unavailable" >&2
fi

# The bridge embeds CycloneDDS and must join the plane's Cyclone group (mavros +
# bacok) to route their services. Bind it to the real NIC + multicast (NOT
# loopback) so it also discovers the FastDDS camera group — see
# config/cyclonedds/plane.xml. An externally-exported CYCLONEDDS_URI wins, so a
# host-specific config overrides the shipped template without editing this file.
export CYCLONEDDS_URI="${CYCLONEDDS_URI:-file://$HERE/../config/cyclonedds/plane.xml}"

if command -v zenoh-bridge-ros2dds >/dev/null 2>&1 && [[ -f "$ZENOH_CONFIG" ]]; then
  echo "[plane_link] starting zenoh-bridge-ros2dds (connect mode) with $ZENOH_CONFIG"
  echo "[plane_link] CYCLONEDDS_URI=$CYCLONEDDS_URI"
  zenoh-bridge-ros2dds -c "$ZENOH_CONFIG" & pids+=("$!")
else
  echo "[plane_link] zenoh bridge not started (binary or config missing — remote-link step pending)"
fi

echo "[plane_link] running; Ctrl+C to stop."
wait
