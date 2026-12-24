#!/usr/bin/env python3
"""A pretend model behind an OpenAI-compatible API, to try the connector and the door without spending anything:

    python3 test/fake_model.py 8399     and in config.json: "engine": "openai", "base_url": "http://127.0.0.1:8399/v1", "model": "fake"

Asked by the operator, it orders a diamond through a server command, then tries `op`, which has to be refused.
"""
import json
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer


def call(name, args):
    return {"role": "assistant", "content": None, "tool_calls": [{"id": name, "type": "function", "function": {"name": name, "arguments": json.dumps(args)}}]}


def reply(*lines):
    return call("reply", {"messages": list(lines), "remember": [], "plan": "test"})


def answer(messages, tools):
    done = [m for m in messages if m["role"] == "tool"]
    if "run_command" in tools:  # the operator's turn
        steps = [call("run_command", {"command": "minecraft:give @a diamond 1"}), call("run_command", {"command": "minecraft:op Nobody"})]
        return steps[len(done)] if len(done) < len(steps) else reply("commands: " + " | ".join(m["content"][:90] for m in done))
    if "server_command" in tools:
        return reply("done: " + done[0]["content"][:200]) if done else call("server_command", {})
    if "Mensagens novas" in messages[1]["content"]:
        return reply("only the operator may ask for that")
    return reply() if done else call("status", {})


class Handler(BaseHTTPRequestHandler):
    def do_POST(self):
        req = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
        said = answer(req["messages"], {t["function"]["name"] for t in req["tools"]})
        raw = json.dumps({"choices": [{"message": said}], "usage": {"total_tokens": 100}}).encode()
        self.send_response(200)
        self.send_header("Content-Length", str(len(raw)))
        self.end_headers()
        self.wfile.write(raw)

    def log_message(self, *_):
        pass


ThreadingHTTPServer(("127.0.0.1", int(sys.argv[1])), Handler).serve_forever()
