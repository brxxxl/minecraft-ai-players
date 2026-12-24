#!/usr/bin/env python3
"""Talks to a player whose connector is running on this machine.

    python3 tools/ask.py robin status                          any action or look, with its arguments as JSON
    python3 tools/ask.py robin rail '{"action": "tirar"}'
    python3 tools/ask.py robin nudge "build a bridge over the river"   an idea for its next free turn

An action started from here cuts what the player is doing, and the other way round: for anything long, nudge.
"""
import json
import os
import socket
import sys

if len(sys.argv) < 3:
    sys.exit(__doc__)
who, op = sys.argv[1:3]
rest = sys.argv[3] if len(sys.argv) > 3 else ""
state = os.environ.get("STATE", os.path.join(os.path.dirname(os.path.dirname(os.path.abspath(__file__))), "connector", "state"))
with open(os.path.join(state, who, "control.json"), encoding="utf-8") as f:
    control = json.load(f)
req = {"op": "nudge", "msg": rest} if op == "nudge" else {"op": "test_tool", "name": op, "args": json.loads(rest or "{}")}
host, port = control["address"].rsplit(":", 1)
with socket.create_connection((host, int(port)), timeout=90) as s:
    s.sendall((json.dumps({**req, "turn": control["token"]}) + "\n").encode())
    print(json.dumps(json.loads(s.makefile(encoding="utf-8").readline()), ensure_ascii=False, indent=1))
