# A tunnel out of the stairs of the mine, eight blocks under a hillside that climbs, up into the open at its end; and a ride through it.
import re
X, Z = 2700, 700
FAR = X - 62
for a in (f"{X - 90} {Z - 12} {X + 12} {Z + 28}",):
    rcon(f"forceload add {a}")
time.sleep(2)
rcon("difficulty peaceful"); rcon("time set day"); rcon(f"gamemode survival {ME}"); rcon(f"minecraft:clear {ME}")
for x in range(X - 90, X + 12, 20):
    for y in range(-60, 10, 20):
        rcon(f"fill {x} {y} {Z - 12} {x + 19} {y + 19} {Z + 28} air")
top = lambda x: -41 + max(0, X - 4 - x) // 3
for x0 in range(X + 10, X - 90, -1):
    if x0 == X + 10 or top(x0) != top(x0 + 1) or x0 == X - 89:
        lo = x0
        while lo - 1 > X - 90 and top(lo - 1) == top(x0):
            lo -= 1
        rcon(f"fill {lo} -60 {Z - 12} {x0} {top(x0) - 1} {Z + 28} stone")
        rcon(f"fill {lo} {top(x0)} {Z - 12} {x0} {top(x0)} {Z + 28} grass_block")
for k in range(13):
    rcon(f"fill {X} {-40 - k} {Z + k} {X} {-38 - k} {Z + k} air")
for item in ("diamond_pickaxe", "iron_shovel", "bread 32", "torch 64", "iron_ingot 64", "gold_ingot 24", "redstone 16", "stick 32", "crafting_table", "cobblestone 64", "minecart"):
    rcon(f"minecraft:give {ME} {item}")
rcon(f"minecraft:tp {ME} {X + 4} -40 {Z - 4}")
time.sleep(4)


def is_(x, y, z, *names):
    return any("passed" in rcon(f"execute if block {x} {y} {z} {n}") for n in names)


call("neighbors", boxes=[[X - 20, Z, X - 6, Z + 16]])  # the other player's farm is on top of it
r = call("rail_tunnel", _t=420, x=FAR, z=Z + 8, depth=8)
check("dug and railed", r.get("finished"), r)
y, line = -48, []
for x in range(X - 2, FAR - 1, -1):
    y = next((v for v in (y, y + 1, y - 1) if is_(x, v, Z + 8, "rail", "powered_rail")), None)
    if y is None:
        break
    line.append((x, y))
print("line", line[0], line[-1], len(line))
under = [top(x) - v + 1 for x, v in line]
print("under the ground", under)
check("one line of rails, no gap", len(line) >= 55, line[-3:])
check("follows the hill", all(6 <= u <= 11 for u in under[:-14]), under)
check("comes out in the open", under[-1] <= 1, under[-14:])
wide = [(x, v) for x, v in line if under[line.index((x, v))] > 4 and not all(is_(x, v + h, Z + 8 + b, "air", "torch", "wall_torch", "redstone_torch") for b in (-1, 1) for h in (0, 1, 2) if (b, h) != (-1, 0))]
check("three by three", len(wide) <= 2, wide)
check("the stairs of the mine are still free", all(is_(X, -40 - k + h, Z + k, "air", "torch", "wall_torch") for k in range(13) for h in (0, 1)) and all(not is_(X, -41 - k, Z + k, "air") for k in range(12)))
r = call("rail_tunnel", _t=120)
check("nothing to mend", "inteir" in str(r), r)
r = call("rail", _t=90, action="andar")
check("rides it", r.get("rode", 0) > 40, r)
