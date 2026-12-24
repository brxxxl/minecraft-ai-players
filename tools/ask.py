#!/usr/bin/env python3
"""Talks to a running player, as root on its machine.

    sudo python3 tools/ask.py robin status                          any action or look, with its arguments as JSON
    sudo python3 tools/ask.py robin rail '{"action": "tirar"}'
    sudo python3 tools/ask.py robin nudge "build a bridge over the river"   an idea for its next free turn
"""
import json
import socket
import sys

who, op = sys.argv[1:3]
rest = sys.argv[3] if len(sys.argv) > 3 else ""
req = {"op": "nudge", "msg": rest} if op == "nudge" else {"op": "test_tool", "name": op, "args": json.loads(rest or "{}")}
with socket.socket(socket.AF_UNIX) as s:
    s.settimeout(90)
    s.connect(f"/run/ai-player-{who}/tools.sock")
    s.sendall((json.dumps(req) + "\n").encode())
    print(json.dumps(json.loads(s.makefile().readline()), ensure_ascii=False, indent=1))
