#!/usr/bin/env python3
"""Runs one scenario with the real body against a TEST server, never the one people play on.

    TEST_SERVER=/srv/minecraft-test TEST_PORT=25566 TEST_RCON_PORT=25576 python3 test/run.py tunnel

TEST_SERVER is the server's folder: its server.properties holds the RCON password. The server must be flat (superflat,
ground at y -61), in offline mode and without a login plugin. Scenarios are plain Python files in test/scenarios, with
these at hand: ME (the player), call(op, _t=seconds, **args) -> result, rcon(command), check(what, ok, detail=""), json, time.
Several may run at once, each in its own terminal: every run is a player of its own.
"""
import json
import os
import queue
import re
import shutil
import socket
import struct
import subprocess
import sys
import tempfile
import threading
import time

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
PORT = int(os.environ.get("TEST_PORT", 25566))
RCON_PORT = int(os.environ.get("TEST_RCON_PORT", 25576))
HOST = os.environ.get("TEST_HOST", "127.0.0.1")
if PORT == 25565 and "--yes-this-is-a-test-server" not in sys.argv:
    sys.exit("port 25565 is usually the server people play on: use another one for tests")
with open(os.path.join(os.environ["TEST_SERVER"], "server.properties"), encoding="utf-8") as f:
    PASSWORD = re.search(r"^rcon\.password=(.*)$", f.read(), re.M).group(1).strip()
name = sys.argv[1]
ME = f"T_{name}"[:16]


def rcon(command):
    def recv():
        data = b""
        while len(data) < 4:
            data += s.recv(4 - len(data))
        n, data = struct.unpack("<i", data)[0], b""
        while len(data) < n:
            data += s.recv(n - len(data))
        return struct.unpack("<i", data[:4])[0], data[8:-2].decode("utf-8", "replace")

    with socket.create_connection((HOST, RCON_PORT), timeout=10) as s:
        for kind, body in ((3, PASSWORD), (2, command)):
            data = struct.pack("<ii", kind, kind) + body.encode() + b"\0\0"
            s.sendall(struct.pack("<i", len(data)) + data)
            rid, out = recv()
            if rid == -1:
                sys.exit("rcon: wrong password")
    return re.sub(r"\x1b\[[0-9;]*m|§.", "", out).strip()


home = tempfile.mkdtemp(prefix="ai-player-test-")
state = os.path.join(ROOT, "test", "scenarios", f"{name}.json")  # what the player already knows when it comes in
if os.path.exists(state):
    shutil.copy(state, os.path.join(home, "body.json"))
body = subprocess.Popen(["node", os.path.join(ROOT, "connector", "body", "body.js")], stdin=subprocess.PIPE, stdout=subprocess.PIPE, text=True, bufsize=1,
                        env={**os.environ, "HOME": home, "MC_HOST": HOST, "MC_NAME": ME, "MC_PORT": str(PORT), "DEBUG": "1"})
answers, events, last, failed = {}, queue.Queue(), 0, []


def read():
    for line in body.stdout:
        if not line.startswith("{"):  # a library printing
            continue
        msg = json.loads(line)
        (answers[msg["id"]] if "id" in msg else events).put(msg)


def write(msg):
    body.stdin.write(json.dumps(msg) + "\n")


def ask(op, args, timeout):
    global last
    last += 1
    answers[last] = queue.Queue()
    write({"id": last, "op": op, "args": args})
    out = answers[last].get(timeout=timeout)
    out.pop("id")
    return out


def call(op, _t=60, **args):
    """The result of an action, waited for to its end. Every 8 s, where the player is and what it is on."""
    began = time.time()
    out = ask(op, args, _t)
    while out.get("running"):
        try:
            e = events.get(timeout=8)
        except queue.Empty:
            at = ask("status", {}, 20)
            print("  ..", at.get("x"), at.get("y"), at.get("z"), at.get("doing"), flush=True)
            if time.time() - began > _t:
                raise TimeoutError(op) from None
            continue
        if e.get("event") == "job":
            out = e["result"]
    print(f"{op} {json.dumps(args, ensure_ascii=False)[:160]} => {json.dumps(out, ensure_ascii=False)[:600]} ({time.time() - began:.0f} s)", flush=True)
    return out


def check(what, ok, detail=""):
    print("PASS" if ok else "FAIL", what, "" if ok else detail, flush=True)
    if not ok:
        failed.append(what)


rcon(f"minecraft:whitelist add {ME}")
threading.Thread(target=read, daemon=True).start()
write({"password": "test"})
write({"op": "join"})
try:
    while events.get(timeout=40).get("event") != "spawn":
        pass
    path = os.path.join(ROOT, "test", "scenarios", f"{name}.py")
    with open(path, encoding="utf-8") as f:
        exec(compile(f.read(), path, "exec"), {"ME": ME, "call": call, "rcon": rcon, "check": check, "json": json, "time": time, "threading": threading})
finally:
    write({"op": "leave"})
    time.sleep(1)
    body.kill()
sys.exit(f"failed: {', '.join(failed)}" if failed else 0)
