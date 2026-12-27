# Thrown off the server in the middle of a walk: the action ends, and the next one works once the body is back.
X, Z = 3400, 400
rcon(f"forceload add {X - 4} {Z - 4} {X + 90} {Z + 4}")
rcon(f"fill {X - 4} -60 {Z - 4} {X + 90} -57 {Z + 4} air")
rcon("difficulty peaceful"); rcon("time set day"); rcon(f"gamemode survival {ME}")
rcon(f"minecraft:tp {ME} {X} -60 {Z}")
time.sleep(3)
threading.Timer(4, lambda: rcon(f"minecraft:kick {ME}")).start()
try:
    r = call("go_to", _t=40, x=X + 80, z=Z)
    check("the walk ends with the connection", r.get("ok") is False, r)
except TimeoutError:
    check("the walk ends with the connection", False, "still walking")
for _ in range(20):  # it joins again by itself after 15 s
    time.sleep(2)
    if call("status").get("ok"):
        break
time.sleep(2)
r = call("go_to", _t=40, x=X + 10, z=Z)
check("walks again once back", r.get("ok"), r)
