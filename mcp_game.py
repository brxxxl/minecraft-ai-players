"""MCP server of the model's turns: hands every tool request to the bridge's socket, with the turn's token."""
import json
import os
import socket
import sys


def ask(**req):
    with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as s:
        s.connect(os.environ.get("GAME_SOCK", "/run/ai-player/tools.sock"))
        s.sendall((json.dumps({**req, "turn": os.environ.get("GAME_TURN")}) + "\n").encode())
        return json.loads(s.makefile("rb").readline())


for line in sys.stdin:
    msg = json.loads(line)
    method, params = msg.get("method"), msg.get("params") or {}
    if "id" not in msg:
        continue
    if method == "initialize":
        result = {"protocolVersion": params["protocolVersion"], "capabilities": {"tools": {}}, "serverInfo": {"name": "game", "version": "1"}}
    elif method == "tools/list":
        result = ask(op="list")
    elif method == "tools/call":
        try:
            out = ask(op="call", name=params.get("name"), args=params.get("arguments"))
        except (OSError, ValueError) as e:
            out = {"ok": False, "error": f"sem resposta do jogo: {e}"}
        result = {"content": [{"type": "text", "text": json.dumps(out, ensure_ascii=False)}], "isError": out.get("ok") is False}
    else:
        result = {}
    print(json.dumps({"jsonrpc": "2.0", "id": msg["id"], "result": result}), flush=True)
