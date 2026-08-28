#!/usr/bin/env bash
# Start the GROUND-side zenoh bridge (listen mode).
#
# Exists because the invocation has two easy-to-miss requirements, and getting
# either wrong fails in a way that looks like a flight-controller fault:
#
#   * The config path is resolved relative to the CWD if given relatively, so
#     running from the workspace root silently finds nothing. Paths here are
#     absolute, derived from this script's own location.
#   * CYCLONEDDS_URI must match what the menara backend uses. Without it the
#     bridge joins a different DDS configuration: topics still flow, so
#     telemetry looks healthy, but SERVICES never match and every Mission /
#     Fence / param call times out.
#
# No sudo. Run it in its own terminal (or tmux/systemd) and leave it up.
#
# Usage: tools/ground_link.sh [zenoh_config]
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
MENARA="$(cd "$HERE/.." && pwd)"
WS="$(cd "$MENARA/../.." && pwd)"

ZENOH_CONFIG="${1:-$MENARA/config/zenoh/ground.json5}"
# Prefer the installed CycloneDDS config (what menara.launch.py passes); fall
# back to the source tree when the package has not been built yet.
CYCLONE_INSTALLED="$WS/install/menara/share/menara/config/cyclonedds/ground_localhost.xml"
CYCLONE_SRC="$MENARA/config/cyclonedds/ground_localhost.xml"

if [[ ! -f "$ZENOH_CONFIG" ]]; then
  echo "[ground_link] ERROR: zenoh config not found: $ZENOH_CONFIG" >&2
  exit 1
fi

if [[ -z "${CYCLONEDDS_URI:-}" ]]; then
  if   [[ -f "$CYCLONE_INSTALLED" ]]; then export CYCLONEDDS_URI="file://$CYCLONE_INSTALLED"
  elif [[ -f "$CYCLONE_SRC"       ]]; then export CYCLONEDDS_URI="file://$CYCLONE_SRC"
  else
    echo "[ground_link] WARNING: no ground_localhost.xml found; services may not match" >&2
  fi
fi
export ROS_LOCALHOST_ONLY="${ROS_LOCALHOST_ONLY:-0}"

if ! command -v zenoh-bridge-ros2dds >/dev/null 2>&1; then
  echo "[ground_link] ERROR: zenoh-bridge-ros2dds not on PATH" >&2
  exit 1
fi

echo "[ground_link] config        $ZENOH_CONFIG"
echo "[ground_link] CYCLONEDDS_URI=${CYCLONEDDS_URI:-<unset>}"
echo "[ground_link] starting bridge; Ctrl+C to stop."
exec zenoh-bridge-ros2dds -c "$ZENOH_CONFIG"
