#!/usr/bin/env python3
"""Regenerate config/params/plane_defaults.parm from an ArduPilot SITL binary.

WHY THIS EXISTS: apm.pdef.xml documents every parameter but carries no default
values (checked against the generated file: 0 of 5977 entries have one). The
only authority on what a parameter defaults to is the firmware itself, so this
boots SITL with a WIPED parameter store and records what it comes up with.

    ./gen_param_defaults.py --binary ~/ardupilot/build/sitl/bin/arduplane \
        --out ../config/params/plane_defaults.parm

Run it again after a firmware upgrade; a param the file doesn't mention simply
shows no default in the editor, which is also what happens for the params a
Lua script adds (those get their default from the script source instead).

Needs pymavlink. Nothing else in menara depends on this script at runtime.
"""
from __future__ import annotations

import argparse
import os
import shutil
import subprocess
import sys
import tempfile
import time

DEFAULT_PORT = 14561


def dump(port: int, settle: float) -> dict[str, float]:
    from pymavlink import mavutil

    conn = mavutil.mavlink_connection(f"udpin:127.0.0.1:{port}")
    conn.wait_heartbeat(timeout=60)
    conn.mav.param_request_list_send(conn.target_system, conn.target_component)

    params: dict[str, float] = {}
    total, last = None, time.time()
    while time.time() - last < settle:
        msg = conn.recv_match(type="PARAM_VALUE", blocking=True, timeout=2)
        if msg is None:
            continue
        last = time.time()
        total = msg.param_count
        params[msg.param_id] = msg.param_value
        if total and len(params) >= total:
            break
    if total and len(params) < total:
        print(f"warning: got {len(params)} of {total} params", file=sys.stderr)
    return params


def main() -> int:
    ap = argparse.ArgumentParser(description=__doc__,
                                 formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("--binary", required=True, help="SITL binary, e.g. build/sitl/bin/arduplane")
    ap.add_argument("--out", required=True, help="where to write the .parm file")
    ap.add_argument("--port", type=int, default=DEFAULT_PORT)
    ap.add_argument("--instance", type=int, default=3,
                    help="SITL instance number; offsets the SERIAL1/2 TCP ports so "
                         "this can run alongside an already-running SITL")
    ap.add_argument("--settle", type=float, default=8.0,
                    help="seconds of silence that ends the download")
    args = ap.parse_args()

    workdir = tempfile.mkdtemp(prefix="menara-defaults-")
    logpath = os.path.join(workdir, "sitl.log")
    # -w wipes the parameter store: what comes back is the firmware's own idea
    # of every default, not whatever the last flight left in EEPROM.
    with open(logpath, "wb") as logfh:
        proc = subprocess.Popen(
            [os.path.abspath(args.binary), "-w", "-I", str(args.instance),
             "--model", "plane", "--speedup", "5",
             "--serial0", f"udpclient:127.0.0.1:{args.port}"],
            cwd=workdir, stdout=logfh, stderr=subprocess.STDOUT)
    try:
        time.sleep(8)
        params = dump(args.port, args.settle) if proc.poll() is None else {}
    finally:
        if proc.poll() is None:
            proc.terminate()
            proc.wait(timeout=10)
        tail = ""
        try:
            with open(logpath, "r", encoding="utf-8", errors="replace") as fh:
                tail = "".join(fh.readlines()[-8:])
        except OSError:
            pass
        shutil.rmtree(workdir, ignore_errors=True)

    if not params:
        # Almost always a port clash with a SITL that is already up; --instance
        # moves this one out of its way.
        print("no parameters received. SITL said:\n" + tail, file=sys.stderr)
        return 1
    with open(args.out, "w", encoding="utf-8") as fh:
        for name in sorted(params):
            fh.write(f"{name}\t{params[name]:.10g}\n")
    print(f"wrote {len(params)} defaults to {args.out}")
    return 0


if __name__ == "__main__":
    sys.exit(main())
