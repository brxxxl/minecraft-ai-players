# A finished line that climbs 25 blocks with too few powered rails: rail_tunnel adds them, and the cart gets to the top.
import os
with open(os.path.join("test", "scenarios", "uphill.json"), encoding="utf-8") as f:
    cells = json.load(f)["tunnels"][0]["cells"]
(x0, y0, z), (x1, y1, _) = cells[0], cells[-1]
rcon(f"forceload add {x1 - 8} {z - 6} {x0 + 8} {z + 6}")
rcon("difficulty peaceful"); rcon("time set day"); rcon(f"gamemode survival {ME}"); rcon(f"minecraft:clear {ME}")
time.sleep(1)
for y in range(-60, -28, 10):
    rcon(f"fill {x1 - 8} {y} {z - 6} {x0 + 8} {y + 9} {z + 6} air")
rcon(f"fill {x1 - 8} -61 {z - 6} {x0 + 8} -61 {z + 6} stone")
for x, y, _ in cells:
    rcon(f"fill {x} -61 {z - 1} {x} {y - 1} {z + 1} stone")
for i, (x, y, _) in enumerate(cells):
    if i in (2, 14, 26, 38):
        rcon(f"setblock {x} {y} {z + 1} redstone_torch")
    rcon(f"setblock {x} {y} {z} {'powered_rail' if i in (2, 14, 26, 38) else 'rail'}")
for item in ("diamond_pickaxe", "bread 16", "torch 32", "gold_ingot 14", "redstone 32", "stick 32", "powered_rail 5", "crafting_table", "cobblestone 64", "minecart"):
    rcon(f"minecraft:give {ME} {item}")
rcon(f"minecraft:tp {ME} {x0 + 2} -60 {z + 1}")
time.sleep(3)
rcon(f"minecraft:tp {ME} {cells[45][0]} {cells[45][1]} {z + 1}")  # on the slope
time.sleep(1)
r = call("rail_tunnel", _t=150)
check("powered rails for the climb", "powered_rail a mais" in str(r) and "ainda faltam" not in str(r), r)
r = call("rail_tunnel", _t=60)
check("then nothing more", "powered_rail" not in str(r), r)
rcon(f"minecraft:tp {ME} {x0 + 2} -60 {z + 1}")
time.sleep(1)
r = call("rail", _t=120, action="andar")
check("up to the top", r.get("rode", 0) > 75 and r["at"]["y"] >= y1 - 2 and not r.get("stopped_halfway"), r)
